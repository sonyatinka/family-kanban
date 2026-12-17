import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { PERMISSIONS, type ChildProfile, type DeviceInfo } from '@family/shared';
import type { FamilyResource } from '../access/resources';
import { randomToken, sha256 } from '../common/tokens';
import { DB, type Database } from '../db/db.module';
import { families, familyDevices, familyMembers, users } from '../db/schema';
import { lockFamilyAs } from '../families/membership-locks';

// The device a cookie belongs to, if a family still trusts it
export interface TrustedDeviceRow {
  id: string;
  familyId: string;
  familyName: string;
}

// Trusted devices. A child account has no email, so its login page can't ask "who are you?" the
// way the adult one does. Instead a parent trusts a browser once (the family tablet, a child's
// phone): it gets a random token in an httpOnly cookie, and the database keeps only its SHA-256,
// as with invites and refresh tokens. That browser then lists the family's children, and a child
// picks a profile and types the PIN. A PIN can't be tried from any other browser, so guessing it
// needs the device as well as the PIN.
@Injectable()
export class DevicesService {
  constructor(@Inject(DB) private readonly db: Database) {}

  // Returns the token once, for the cookie; it is never shown again
  async trust(
    family: FamilyResource,
    callerId: string,
    name: string,
  ): Promise<{ device: DeviceInfo; token: string }> {
    const token = randomToken();
    const device = await this.db.transaction(async (tx) => {
      // As creating an invite: a device keeps working after the request, so it is created under
      // the family's lock with the role read again (a parent demoted meanwhile gets 403), and
      // the family can't be deleted under the insert
      if ((await lockFamilyAs(tx, family.familyId, callerId)) !== 'parent') {
        throw new ForbiddenException(PERMISSIONS['device.manage'].denied);
      }
      const [row] = await tx
        .insert(familyDevices)
        .values({ familyId: family.familyId, tokenHash: sha256(token), name, createdBy: callerId })
        .returning();
      const [caller] = await tx
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, callerId));
      return {
        id: row.id,
        name: row.name,
        createdByName: caller.name,
        createdAt: row.createdAt.toISOString(),
      };
    });
    return { device, token };
  }

  // The family's devices that still work, oldest first
  async list(family: FamilyResource): Promise<DeviceInfo[]> {
    const rows = await this.db
      .select({
        id: familyDevices.id,
        name: familyDevices.name,
        createdByName: users.name,
        createdAt: familyDevices.createdAt,
      })
      .from(familyDevices)
      .leftJoin(users, eq(users.id, familyDevices.createdBy))
      .where(and(eq(familyDevices.familyId, family.familyId), isNull(familyDevices.revokedAt)))
      .orderBy(asc(familyDevices.createdAt));
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  // The device stops working at once: its next PIN login gets 401. Children already logged in
  // on it keep their sessions until they log out (sessions aren't tied to the device)
  async revoke(family: FamilyResource, deviceId: string): Promise<void> {
    const [row] = await this.db
      .update(familyDevices)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(familyDevices.id, deviceId),
          eq(familyDevices.familyId, family.familyId),
          isNull(familyDevices.revokedAt),
        ),
      )
      .returning({ id: familyDevices.id });
    if (!row) throw new NotFoundException('Device not found');
  }

  async findTrusted(token: string): Promise<TrustedDeviceRow | undefined> {
    const [row] = await this.db
      .select({
        id: familyDevices.id,
        familyId: familyDevices.familyId,
        familyName: families.name,
      })
      .from(familyDevices)
      .innerJoin(families, eq(families.id, familyDevices.familyId))
      .where(and(eq(familyDevices.tokenHash, sha256(token)), isNull(familyDevices.revokedAt)));
    return row;
  }

  // The family's child accounts, by name: the profiles on the device's login page
  profiles(familyId: string): Promise<ChildProfile[]> {
    return this.db
      .select({ userId: users.id, name: users.name })
      .from(familyMembers)
      .innerJoin(users, eq(users.id, familyMembers.userId))
      .where(and(eq(familyMembers.familyId, familyId), isNotNull(users.pinHash)))
      .orderBy(asc(users.name), asc(users.id));
  }
}
