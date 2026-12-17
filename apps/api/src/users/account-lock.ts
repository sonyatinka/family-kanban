import { eq } from 'drizzle-orm';
import type { Tx } from '../db/db.module';
import { users, type User } from '../db/schema';

// Every transaction that changes an account's sessions locks the account's users row FIRST,
// before any refresh_tokens row. One order for all of them means they can't deadlock, and the
// two modes make them wait for each other where it matters:
// - starting or renewing a session (a PIN login, /auth/refresh) takes FOR KEY SHARE: sessions
//   of one account don't wait for each other, and a PIN is checked against the hash as it is
//   under the lock, in the same transaction as the new token;
// - a new PIN and deleting the account take FOR UPDATE, which conflicts with FOR KEY SHARE: they
//   wait until a session being started has its token, and then revoke or delete it too. A
//   session that starts after them sees the new PIN, or no account.
// Without the first lock a new PIN's "revoke every token" missed a token that a refresh in
// flight inserted just after that statement had started (it reads a snapshot), and the device
// the parent wanted to lock out stayed logged in. Locking the users row only when the new token
// is inserted (the foreign key check does that) is too late, and deleting the account in the
// other order deadlocked with a refresh (see deleteAccount in MembersService).
// Returns undefined if the account is gone.
export async function lockAccount(
  tx: Tx,
  userId: string,
  mode: 'key share' | 'update',
): Promise<User | undefined> {
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for(mode);
  return user;
}
