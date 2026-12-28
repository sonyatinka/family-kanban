import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import {
  PERMISSIONS,
  type CreatedInvite,
  type CreateInviteRequest,
  type FamilyDetails,
  type InvitePreview,
  type InviteSummary,
} from '@family/shared';
import type { FamilyResource } from '../access/resources';
import { isUniqueViolation, pgError } from '../common/pg-errors';
import { randomToken, sha256 } from '../common/tokens';
import { DB, type Database } from '../db/db.module';
import { families, familyInvites, familyMembers, users } from '../db/schema';
import { FamiliesService } from '../families/families.service';
import { lockFamily, lockFamilyAs } from '../families/membership-locks';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { isDeletedUser, requireAdultAccount, USER_NOT_FOUND } from '../users/adult-account';

// Every wrong token gets the same answer: unknown, used, revoked and expired invites can't be
// told apart, so a token tells nothing unless it is a working one
const INVITE_NOT_FOUND = 'Invite not found or no longer valid';

// An invite that still works: not accepted, not revoked, not expired. now() is the
// database's clock, the same one that filled created_at and expires_at (create() computes the
// expiry in SQL, not with the API's Date.now(): the two clocks can drift apart)
function isActive() {
  return and(
    isNull(familyInvites.usedAt),
    isNull(familyInvites.revokedAt),
    gt(familyInvites.expiresAt, sql`now()`),
  );
}

@Injectable()
export class InvitesService {
  private readonly logger = new Logger(InvitesService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly families: FamiliesService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // Creating, listing and revoking invites is for parents only: @Requires('invite.manage') in the
  // controller checks it and passes the family in

  // A parent creates a one-time link. The token is returned once and stored only as a hash
  async create(
    family: FamilyResource,
    userId: string,
    data: CreateInviteRequest,
  ): Promise<CreatedInvite> {
    const token = randomToken();
    const invite = await this.db.transaction(async (tx) => {
      // Under the family's lock, like the member changes: demoting or removing this parent
      // revokes their unused invites under the same lock, so an invite created while that runs
      // either comes first (and is revoked with the others) or finds the caller no longer a
      // parent. The lock also keeps the family from being deleted until the insert is done
      if ((await lockFamilyAs(tx, family.familyId, userId)) !== 'parent') {
        throw new ForbiddenException(PERMISSIONS['invite.manage'].denied);
      }
      const [row] = await tx
        .insert(familyInvites)
        .values({
          familyId: family.familyId,
          tokenHash: sha256(token),
          role: data.role,
          createdBy: userId,
          // Hours, not days: in SQL "N days" are calendar days, 23 or 25 hours across a DST change
          expiresAt: sql`now() + make_interval(hours => ${data.expiresInDays * 24})`,
        })
        .returning({ id: familyInvites.id, expiresAt: familyInvites.expiresAt });
      return row;
    });
    return {
      id: invite.id,
      token,
      role: data.role,
      expiresAt: invite.expiresAt.toISOString(),
    };
  }

  // The family's invites that still work, newest first
  async list(family: FamilyResource): Promise<InviteSummary[]> {
    const rows = await this.db
      .select({
        id: familyInvites.id,
        role: familyInvites.role,
        createdByName: users.name,
        createdAt: familyInvites.createdAt,
        expiresAt: familyInvites.expiresAt,
      })
      .from(familyInvites)
      .innerJoin(users, eq(users.id, familyInvites.createdBy))
      .where(and(eq(familyInvites.familyId, family.familyId), isActive()))
      .orderBy(desc(familyInvites.createdAt));
    return rows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
    }));
  }

  // The link stops working. A used invite can't be revoked: the person is already in the family
  async revoke(family: FamilyResource, inviteId: string): Promise<void> {
    const revoked = await this.db
      .update(familyInvites)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(familyInvites.id, inviteId),
          // The invite must belong to this family: a parent can't revoke other families' invites
          eq(familyInvites.familyId, family.familyId),
          isNull(familyInvites.usedAt),
          isNull(familyInvites.revokedAt),
        ),
      )
      .returning({ id: familyInvites.id });
    if (revoked.length === 0) throw new NotFoundException('Invite not found');
  }

  // What the invited person sees before joining
  async preview(token: string, userId: string): Promise<InvitePreview> {
    const [row] = await this.db
      .select({
        familyId: familyInvites.familyId,
        familyName: families.name,
        invitedByName: users.name,
        role: familyInvites.role,
        expiresAt: familyInvites.expiresAt,
      })
      .from(familyInvites)
      .innerJoin(families, eq(families.id, familyInvites.familyId))
      .innerJoin(users, eq(users.id, familyInvites.createdBy))
      .where(and(eq(familyInvites.tokenHash, sha256(token)), isActive()));
    if (!row) throw new NotFoundException(INVITE_NOT_FOUND);
    // A member of this family can't use the link (accept would answer 409): say so up front
    const alreadyMember = (await this.families.getRole(row.familyId, userId)) !== null;
    return { ...row, alreadyMember, expiresAt: row.expiresAt.toISOString() };
  }

  // Joins the family. Marking the invite as used and adding the member happen in one
  // transaction, and the UPDATE itself checks that the invite still works. Two people
  // accepting the same link at once: the second UPDATE waits for the first one's row lock,
  // then finds used_at set and matches nothing. No check-then-act race.
  async accept(token: string, userId: string): Promise<FamilyDetails> {
    await requireAdultAccount(this.db, userId, "A child account can't join other families");
    const tokenHash = sha256(token);
    let familyId: string;
    try {
      familyId = await this.db.transaction(async (tx) => {
        // Joining changes the family's members, so it takes the family's lock like the other
        // member changes (lockFamily): the last member leaving can't delete the family while
        // someone is joining it. The family first, then the invite, in the same order as that
        // delete (family, then its invites by cascade), so the two can't deadlock
        const [found] = await tx
          .select({ familyId: familyInvites.familyId })
          .from(familyInvites)
          .where(and(eq(familyInvites.tokenHash, tokenHash), isActive()));
        if (!found || !(await lockFamily(tx, found.familyId))) {
          throw new NotFoundException(INVITE_NOT_FOUND);
        }
        const [invite] = await tx
          .update(familyInvites)
          .set({ usedAt: sql`now()`, usedBy: userId })
          .where(and(eq(familyInvites.tokenHash, tokenHash), isActive()))
          .returning({ familyId: familyInvites.familyId, role: familyInvites.role });
        if (!invite) throw new NotFoundException(INVITE_NOT_FOUND);
        await tx
          .insert(familyMembers)
          .values({ familyId: invite.familyId, userId, role: invite.role });
        return invite.familyId;
      });
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      // The account was deleted after the check above; the rollback leaves the invite unused
      if (isDeletedUser(err)) throw new UnauthorizedException(USER_NOT_FOUND);
      // Already a member of this family: the primary key (family_id, user_id) rejects the row.
      // The transaction is rolled back, so the invite stays unused for the person it was for
      if (isUniqueViolation(err)) throw new ConflictException('You are already in this family');
      this.logger.error(`Failed to accept an invite: ${pgError(err).code ?? 'unknown error'}`);
      throw new InternalServerErrorException();
    }
    // After the commit: the new member's tabs start hearing the family
    this.realtime.joinFamily(userId, familyId);
    return this.families.getForMember(familyId, userId);
  }
}
