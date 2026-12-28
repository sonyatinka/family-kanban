import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import type {
  CreateFamilyRequest,
  FamilyDetails,
  FamilyMemberInfo,
  FamilyRole,
  FamilySummary,
} from '@family/shared';
import { pgError } from '../common/pg-errors';
import { DB, type Database, type Tx } from '../db/db.module';
import { families, familyMembers, users } from '../db/schema';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { isDeletedUser, requireAdultAccount, USER_NOT_FOUND } from '../users/adult-account';

@Injectable()
export class FamiliesService {
  private readonly logger = new Logger(FamiliesService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly realtime: RealtimeGateway,
  ) {}

  // The creator of a family becomes a parent in it
  async create(userId: string, data: CreateFamilyRequest): Promise<FamilyDetails> {
    await requireAdultAccount(this.db, userId, "A child account can't create families");
    let familyId: string;
    try {
      // The family and its first member in one transaction: if the member insert fails,
      // no family without members is left in the database
      familyId = await this.db.transaction(async (tx) => {
        const [family] = await tx
          .insert(families)
          .values({ name: data.name })
          .returning({ id: families.id });
        await tx.insert(familyMembers).values({ familyId: family.id, userId, role: 'parent' });
        return family.id;
      });
    } catch (err) {
      if (isDeletedUser(err)) throw new UnauthorizedException(USER_NOT_FOUND);
      // A new family can't conflict with anything: a person may be in several families
      this.logger.error(`Failed to create a family: ${pgError(err).code ?? 'unknown error'}`);
      throw new InternalServerErrorException();
    }
    // After the commit: the creator's tabs start hearing the family
    this.realtime.joinFamily(userId, familyId);
    return this.getForMember(familyId, userId);
  }

  // All of the user's families with the user's role in each, oldest membership first
  async listForUser(userId: string): Promise<FamilySummary[]> {
    const rows = await this.db
      .select({
        id: families.id,
        name: families.name,
        createdAt: families.createdAt,
        myRole: familyMembers.role,
      })
      .from(familyMembers)
      .innerJoin(families, eq(families.id, familyMembers.familyId))
      .where(eq(familyMembers.userId, userId))
      .orderBy(asc(familyMembers.joinedAt));

    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  // The user's role in the family, or null if they are not a member
  async getRole(familyId: string, userId: string): Promise<FamilyRole | null> {
    const [row] = await this.db
      .select({ role: familyMembers.role })
      .from(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
    return row?.role ?? null;
  }

  // A family with its members, for members of that family only. Both queries read one snapshot
  // (REPEATABLE READ): in READ COMMITTED a role change committed between them would give a
  // myRole that disagrees with my own row in the list, and the web app hides controls by myRole
  async getForMember(familyId: string, userId: string): Promise<FamilyDetails> {
    return this.db.transaction((tx) => this.readFamily(tx, familyId, userId), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    });
  }

  private async readFamily(tx: Tx, familyId: string, userId: string): Promise<FamilyDetails> {
    const [membership] = await tx
      .select({
        id: families.id,
        name: families.name,
        createdAt: families.createdAt,
        myRole: familyMembers.role,
      })
      .from(familyMembers)
      .innerJoin(families, eq(families.id, familyMembers.familyId))
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));

    // Someone else's family and a missing family get the same 404. A 403 would confirm
    // that a family with this id exists
    if (!membership) throw new NotFoundException('Family not found');

    const members = await tx
      .select({
        userId: users.id,
        name: users.name,
        email: users.email,
        role: familyMembers.role,
        joinedAt: familyMembers.joinedAt,
      })
      .from(familyMembers)
      .innerJoin(users, eq(users.id, familyMembers.userId))
      .where(eq(familyMembers.familyId, familyId))
      .orderBy(asc(familyMembers.joinedAt));

    return {
      ...membership,
      createdAt: membership.createdAt.toISOString(),
      members: members.map((m): FamilyMemberInfo => ({ ...m, joinedAt: m.joinedAt.toISOString() })),
    };
  }
}
