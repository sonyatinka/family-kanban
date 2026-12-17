import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { isForeignKeyViolation } from '../common/pg-errors';
import type { Database } from '../db/db.module';
import { users } from '../db/schema';

// The answer for an access token whose account was deleted meanwhile (a removed child account):
// the token still passes the signature check for up to 15 minutes. As GET /auth/me says
export const USER_NOT_FOUND = 'User not found';

// Foreign keys to users that a request of a just-deleted account can break: joining a family
// (the invite's used_by, then the membership) and creating a card (created_by). The access
// token outlives the account by up to 15 minutes, and a request that passed its checks before
// the delete reaches its insert after it
const USER_FKS = [
  'family_members_user_id_users_id_fk',
  'family_invites_used_by_users_id_fk',
  'cards_created_by_users_id_fk',
];

// Creating a family or joining one is for adult accounts. A child account lives in the one
// family that created it: a 4-digit PIN guards it, it is always a child, and removing it from
// that family deletes it, which would leave a family it had made on its own without a parent.
// Checked outside the transaction: an account never changes its kind
export async function requireAdultAccount(
  db: Database,
  userId: string,
  childMessage: string,
): Promise<void> {
  const [account] = await db
    .select({ pinHash: users.pinHash })
    .from(users)
    .where(eq(users.id, userId));
  if (!account) throw new UnauthorizedException(USER_NOT_FOUND);
  if (account.pinHash) throw new ConflictException(childMessage);
}

// The caller's account was deleted after the checks, before the write: 401, not a 500
export function isDeletedUser(err: unknown): boolean {
  return USER_FKS.some((fk) => isForeignKeyViolation(err, fk));
}
