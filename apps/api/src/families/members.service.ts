import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { PERMISSIONS, type FamilyMemberInfo, type FamilyRole } from '@family/shared';
import type { FamilyResource } from '../access/resources';
import { DB, type Database, type Tx } from '../db/db.module';
import {
  boardColumns,
  boards,
  cards,
  families,
  familyInvites,
  familyMembers,
  users,
} from '../db/schema';
import { lockFamilyAs } from './membership-locks';

const LAST_PARENT = 'A family needs a parent: make someone else a parent first';

// Changing roles, removing members and leaving. Rules:
// - a family always has a parent while anyone is in it (409 otherwise);
// - the last member leaving deletes the family with its boards, cards and invites;
// - a person who leaves or is removed is no longer the assignee of the family's cards;
// - a parent who stops being one (removed, left, or made a child or a guest) loses the invites
//   they created and nobody has used yet: a "parent" link would let them back in as a parent.
// Each change runs in one transaction under lockFamily, so changes to one family's members run
// one at a time and the "another parent" check can't be outrun.
@Injectable()
export class MembersService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async changeRole(
    family: FamilyResource,
    callerId: string,
    userId: string,
    role: FamilyRole,
  ): Promise<FamilyMemberInfo> {
    return this.db.transaction(async (tx) => {
      await this.lock(tx, family.familyId, callerId);
      const current = await this.roleOf(tx, family.familyId, userId);
      if (current === 'parent' && role !== 'parent') {
        await this.requireAnotherParent(tx, family.familyId, userId);
        await this.revokeInvites(tx, family.familyId, userId);
      }
      if (current !== role) {
        await tx
          .update(familyMembers)
          .set({ role })
          .where(
            and(eq(familyMembers.familyId, family.familyId), eq(familyMembers.userId, userId)),
          );
      }
      return this.info(tx, family.familyId, userId);
    });
  }

  // A parent removes a member; removing oneself is the same as leaving
  async remove(family: FamilyResource, callerId: string, userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lock(tx, family.familyId, callerId);
      await this.removeMember(tx, family.familyId, userId);
    });
  }

  async leave(family: FamilyResource, userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Anyone may leave, so no role to check, only that the caller is still in the family
      await lockFamilyAs(tx, family.familyId, userId);
      await this.removeMember(tx, family.familyId, userId);
    });
  }

  private async removeMember(tx: Tx, familyId: string, userId: string): Promise<void> {
    const role = await this.roleOf(tx, familyId, userId);
    const others = await tx
      .select({ role: familyMembers.role })
      .from(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), ne(familyMembers.userId, userId)));

    // The last one out: nobody could see the family again. ON DELETE CASCADE removes the
    // members, invites, boards, columns and cards
    if (others.length === 0) {
      await tx.delete(families).where(eq(families.id, familyId));
      return;
    }
    if (role === 'parent' && !others.some((m) => m.role === 'parent')) {
      throw new ConflictException(LAST_PARENT);
    }

    // The membership row first: its delete waits for card writes that hold lockMember on it,
    // and then the UPDATE below (a new statement, so a new snapshot in READ COMMITTED) also sees
    // the cards they have just assigned to this person
    await tx
      .delete(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
    await tx
      .update(cards)
      .set({ assigneeId: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(cards.assigneeId, userId),
          inArray(cards.columnId, this.familyColumns(tx, familyId)),
        ),
      );
    if (role === 'parent') await this.revokeInvites(tx, familyId, userId);
  }

  // The family's lock, then the caller's role again: the guard checked it before the lock, and
  // a change that ran in between may have removed the caller or made them a child
  private async lock(tx: Tx, familyId: string, callerId: string): Promise<void> {
    if ((await lockFamilyAs(tx, familyId, callerId)) !== 'parent') {
      throw new ForbiddenException(PERMISSIONS['member.manage'].denied);
    }
  }

  private async roleOf(tx: Tx, familyId: string, userId: string): Promise<FamilyRole> {
    const [member] = await tx
      .select({ role: familyMembers.role })
      .from(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
    if (!member) throw new NotFoundException('Member not found');
    return member.role;
  }

  private async requireAnotherParent(tx: Tx, familyId: string, userId: string): Promise<void> {
    const [other] = await tx
      .select({ userId: familyMembers.userId })
      .from(familyMembers)
      .where(
        and(
          eq(familyMembers.familyId, familyId),
          eq(familyMembers.role, 'parent'),
          ne(familyMembers.userId, userId),
        ),
      )
      .limit(1);
    if (!other) throw new ConflictException(LAST_PARENT);
  }

  // The person's invites to this family that nobody has used or revoked yet
  private async revokeInvites(tx: Tx, familyId: string, userId: string): Promise<void> {
    await tx
      .update(familyInvites)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(familyInvites.familyId, familyId),
          eq(familyInvites.createdBy, userId),
          isNull(familyInvites.usedAt),
          isNull(familyInvites.revokedAt),
        ),
      );
  }

  // The ids of all columns of the family's boards, as a subquery
  private familyColumns(tx: Tx, familyId: string) {
    return tx
      .select({ id: boardColumns.id })
      .from(boardColumns)
      .innerJoin(boards, eq(boards.id, boardColumns.boardId))
      .where(eq(boards.familyId, familyId));
  }

  private async info(tx: Tx, familyId: string, userId: string): Promise<FamilyMemberInfo> {
    const [member] = await tx
      .select({
        userId: users.id,
        name: users.name,
        email: users.email,
        role: familyMembers.role,
        joinedAt: familyMembers.joinedAt,
      })
      .from(familyMembers)
      .innerJoin(users, eq(users.id, familyMembers.userId))
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
    return { ...member, joinedAt: member.joinedAt.toISOString() };
  }
}
