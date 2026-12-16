import { NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { FamilyRole } from '@family/shared';
import type { Tx } from '../db/db.module';
import { families, familyMembers } from '../db/schema';

// Row locks that keep the rules about members true when requests run at the same time.
// A lock lasts until the transaction ends, so these functions take the transaction, not the
// database.

// Every change to who is in a family, and with which role, takes this lock first: changing a
// role, removing a member, leaving, accepting an invite; so does creating an invite, which must
// not slip past the revocation of a parent's invites when that parent is demoted or removed.
// They run one at a time per family, and each one sees the members as the one before left them.
// Without it two parents demoting themselves at once would each see the other one as "another
// parent", and both would pass: the family would end up with no parent (write skew).
//
// FOR NO KEY UPDATE rather than FOR UPDATE: it doesn't conflict with the FOR KEY SHARE that a
// foreign key check takes, so creating a board (boards.family_id → families) doesn't wait for
// a member change. Returns false if the family is gone (deleted by its last member leaving).
export async function lockFamily(tx: Tx, familyId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: families.id })
    .from(families)
    .where(eq(families.id, familyId))
    .for('no key update');
  return rows.length > 0;
}

// lockFamily, then the caller's role read under the lock. The access guard checked the role
// before the lock; a change that ran in between may have removed the caller or made them a
// child, so code that depends on the role (managing members, creating invites) reads it again
// here. A family that is gone and a caller who is no longer in it get the guard's 404, so the
// answer doesn't depend on the timing
export async function lockFamilyAs(tx: Tx, familyId: string, userId: string): Promise<FamilyRole> {
  if (!(await lockFamily(tx, familyId))) throw new NotFoundException('Family not found');
  const [caller] = await tx
    .select({ role: familyMembers.role })
    .from(familyMembers)
    .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
  if (!caller) throw new NotFoundException('Family not found');
  return caller.role;
}

// The person's role in the family, or null if they aren't in it, with a FOR KEY SHARE lock on
// their membership row until the transaction ends. A card is assigned under this lock: removing
// the person deletes that row, so it waits for the assignment to commit and then clears it with
// the person's other cards. Without it the check "is the assignee a member?" and the write
// could have the removal in between, and the card would stay with someone outside the family.
// Changing a role doesn't conflict with it (an UPDATE of a non-key column takes FOR NO KEY
// UPDATE), so a role change never waits for card writes.
export async function lockMember(
  tx: Tx,
  familyId: string,
  userId: string,
): Promise<FamilyRole | null> {
  const [row] = await tx
    .select({ role: familyMembers.role })
    .from(familyMembers)
    .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)))
    .for('key share');
  return row?.role ?? null;
}
