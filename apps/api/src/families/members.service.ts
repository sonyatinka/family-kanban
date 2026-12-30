import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  PERMISSIONS,
  type CreateChildRequest,
  type FamilyMemberInfo,
  type FamilyRole,
} from '@family/shared';
import type { FamilyResource } from '../access/resources';
import { LoginLimiter, pinKey } from '../auth/login-limiter';
import { DB, type Database, type Tx } from '../db/db.module';
import {
  boardColumns,
  boards,
  cards,
  families,
  familyDevices,
  familyInvites,
  familyMembers,
  refreshTokens,
  users,
} from '../db/schema';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { lockAccount } from '../users/account-lock';
import { lockFamilyAs } from './membership-locks';

const LAST_PARENT = 'A family needs a parent: make someone else a parent first';
const CHILD_ACCOUNT_ROLE = 'A child account can only have the child role';
const CHILD_CANT_LEAVE = "A child account can't leave by itself: ask a parent to remove it";
const NOT_A_CHILD_ACCOUNT = 'This member logs in with a password, not a PIN';

// What a removal did beyond the membership: a child account is deleted with it
interface Removal {
  accountDeleted: boolean;
}

// Changing roles, removing members and leaving; child accounts. Rules:
// - a family always has a parent while anyone is in it (409 otherwise);
// - the last member leaving deletes the family with its boards, cards and invites;
// - a person who leaves or is removed is no longer the assignee of the family's cards;
// - a parent who stops being one (removed, left, or made a child or a guest) loses the invites
//   they created and nobody has used yet: a "parent" link would let them back in as a parent;
// - a child account (PIN, no email) is created by a parent, always has the child role, can't
//   leave by itself, and is deleted when it is removed from the family.
// Each change runs in one transaction under lockFamily, so changes to one family's members run
// one at a time and the "another parent" check can't be outrun.
@Injectable()
export class MembersService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly limiter: LoginLimiter,
    private readonly realtime: RealtimeGateway,
  ) {}

  // A child account: a person without an email who logs in with a PIN on a trusted device. The
  // argon2 hash is computed before the transaction: it takes a moment and needs no lock
  async createChild(
    family: FamilyResource,
    callerId: string,
    data: CreateChildRequest,
  ): Promise<FamilyMemberInfo> {
    const pinHash = await argon2.hash(data.pin);
    return this.db.transaction(async (tx) => {
      // A new member, so the family's lock like every member change; it also keeps the family
      // from being deleted under the inserts
      await this.lock(tx, family.familyId, callerId);
      const [child] = await tx
        .insert(users)
        .values({ name: data.name, pinHash })
        .returning({ id: users.id });
      await tx
        .insert(familyMembers)
        .values({ familyId: family.familyId, userId: child.id, role: 'child' });
      return this.info(tx, family.familyId, child.id);
    });
  }

  // A new PIN for a child account: it logs the child out everywhere and clears the failed
  // attempts, so a parent can let a locked-out child in at once
  async setPin(
    family: FamilyResource,
    callerId: string,
    userId: string,
    pin: string,
  ): Promise<void> {
    const pinHash = await argon2.hash(pin);
    await this.db.transaction(async (tx) => {
      await this.lock(tx, family.familyId, callerId);
      const member = await this.memberOf(tx, family.familyId, userId);
      if (!member.childAccount) throw new ConflictException(NOT_A_CHILD_ACCOUNT);
      // Waits for a PIN login or a refresh in flight (lockAccount), so the DELETE of the tokens
      // below sees the token it has just inserted; one that starts later sees the new PIN
      await lockAccount(tx, userId, 'update');
      await tx.update(users).set({ pinHash }).where(eq(users.id, userId));
      // Deleted, not revoked: a revoked token used again more than 10 s later counts as theft
      // and logs the account out everywhere (handleReuse), so every device the new PIN locked
      // out would end the child's new session the next time it opened. A deleted token is just
      // unknown: 401, nothing else
      await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
    });
    // After the commit: if the transaction failed, the old PIN's lockout stays, and the
    // child's sockets stay connected
    this.realtime.disconnectUser(userId);
    await this.limiter.reset(pinKey(userId));
  }

  async changeRole(
    family: FamilyResource,
    callerId: string,
    userId: string,
    role: FamilyRole,
  ): Promise<FamilyMemberInfo> {
    return this.db.transaction(async (tx) => {
      await this.lock(tx, family.familyId, callerId);
      const { role: current, childAccount } = await this.memberOf(tx, family.familyId, userId);
      // A PIN of 4 digits guards the account: it must not manage the family or join others
      if (childAccount && role !== 'child') throw new ConflictException(CHILD_ACCOUNT_ROLE);
      if (current === 'parent' && role !== 'parent') {
        await this.requireAnotherParent(tx, family.familyId, userId);
        await this.revokeParentGrants(tx, family.familyId, userId);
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
  async remove(
    family: FamilyResource,
    callerId: string,
    userId: string,
    except?: string,
  ): Promise<void> {
    const gone = await this.db.transaction(async (tx) => {
      await this.lock(tx, family.familyId, callerId);
      return this.removeMember(tx, family.familyId, userId);
    });
    this.afterRemoval(family.familyId, userId, gone, except);
  }

  async leave(family: FamilyResource, userId: string, except?: string): Promise<void> {
    const gone = await this.db.transaction(async (tx) => {
      // Anyone may leave, so no role to check, only that the caller is still in the family
      await lockFamilyAs(tx, family.familyId, userId);
      // Leaving would delete the account (see removeMember): that is a parent's decision
      if ((await this.memberOf(tx, family.familyId, userId)).childAccount) {
        throw new ConflictException(CHILD_CANT_LEAVE);
      }
      return this.removeMember(tx, family.familyId, userId);
    });
    this.afterRemoval(family.familyId, userId, gone, except);
  }

  // After the commit, so the person's screens find the change when they read the family again.
  // The remaining members hear it from @Broadcast on the route
  private afterRemoval(familyId: string, userId: string, gone: Removal, except?: string): void {
    this.realtime.leaveFamily(userId, familyId, except);
    if (gone.accountDeleted) this.realtime.disconnectUser(userId);
  }

  private async removeMember(tx: Tx, familyId: string, userId: string): Promise<Removal> {
    const { role, childAccount } = await this.memberOf(tx, familyId, userId);
    const others = await tx
      .select({ role: familyMembers.role })
      .from(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), ne(familyMembers.userId, userId)));

    // The last one out: nobody could see the family again. ON DELETE CASCADE removes the
    // members, invites, boards, columns and cards
    if (others.length === 0) {
      await tx.delete(families).where(eq(families.id, familyId));
      return { accountDeleted: false };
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
    // A new version too, like any change of the assignee: an open card dialog without edits
    // then shows "Nobody", and an edit made on the old version is asked about, not written over
    await tx
      .update(cards)
      .set({ assigneeId: null, version: sql`${cards.version} + 1`, updatedAt: sql`now()` })
      .where(
        and(
          eq(cards.assigneeId, userId),
          inArray(cards.columnId, this.familyColumns(tx, familyId)),
        ),
      );
    if (role === 'parent') await this.revokeParentGrants(tx, familyId, userId);
    // A child account belongs to this one family and can't log in outside it: removed from the
    // family, it goes away; cards it created keep created_by NULL (SET NULL)
    if (childAccount) await this.deleteAccount(tx, userId);
    return { accountDeleted: childAccount };
  }

  // The account's row first, as every transaction that touches its sessions does (lockAccount).
  // A session refresh in flight holds FOR KEY SHARE on it: this waits until the refresh has
  // inserted its new token, and the cascade then deletes that token too. The DELETE would lock
  // the row first by itself; the explicit lock only makes the order visible. What deadlocked
  // (40P01, a 500) was the old refresh, which locked its token row before the users row
  private async deleteAccount(tx: Tx, userId: string): Promise<void> {
    await lockAccount(tx, userId, 'update');
    await tx.delete(users).where(eq(users.id, userId));
  }

  // The family's lock, then the caller's role again: the guard checked it before the lock, and
  // a change that ran in between may have removed the caller or made them a child
  private async lock(tx: Tx, familyId: string, callerId: string): Promise<void> {
    if ((await lockFamilyAs(tx, familyId, callerId)) !== 'parent') {
      throw new ForbiddenException(PERMISSIONS['member.manage'].denied);
    }
  }

  // The member's role, and whether it is a child account (it has a PIN, no email)
  private async memberOf(
    tx: Tx,
    familyId: string,
    userId: string,
  ): Promise<{ role: FamilyRole; childAccount: boolean }> {
    const [member] = await tx
      .select({ role: familyMembers.role, pinHash: users.pinHash })
      .from(familyMembers)
      .innerJoin(users, eq(users.id, familyMembers.userId))
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
    if (!member) throw new NotFoundException('Member not found');
    return { role: member.role, childAccount: member.pinHash !== null };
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

  // What a parent leaves behind that would let them back in: their invites to this family that
  // nobody has used, and the devices they trusted (often their own phone or laptop, and a parent
  // knows the children's PINs, having set them). Both are created under the family's lock, so
  // none can appear between this and the commit. A shared tablet trusted by this parent has to
  // be trusted again by another one
  private async revokeParentGrants(tx: Tx, familyId: string, userId: string): Promise<void> {
    await tx
      .update(familyDevices)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(familyDevices.familyId, familyId),
          eq(familyDevices.createdBy, userId),
          isNull(familyDevices.revokedAt),
        ),
      );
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
