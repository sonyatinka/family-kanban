import { Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { isForeignKeyViolation } from '../common/pg-errors';
import { randomToken, sha256 } from '../common/tokens';
import { DB, type Database, type Tx } from '../db/db.module';
import { refreshTokens, type User } from '../db/schema';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { lockAccount } from '../users/account-lock';

// How long a refresh token lives. Every refresh issues a new one, so an active user is never
// logged out, while a forgotten device is logged out after 30 days. Counted in hours: in SQL
// "N days" are calendar days of the session time zone, 23 or 25 hours across a DST change.
export const REFRESH_TTL_HOURS = 30 * 24;

// Window in which reuse of a just-revoked token counts as a race, not theft: two tabs
// (or React StrictMode's double effect) refresh at the same time, one request wins, and the
// others arrive with the old token milliseconds later.
const REUSE_GRACE_SECONDS = 10;

const TOKEN_USER_FK = 'refresh_tokens_user_id_users_id_fk';

// The cookie's lifetime is REFRESH_TTL_HOURS too, as a Max-Age, so no expiry date is returned
export interface IssuedRefreshToken {
  token: string;
}

// Times in refresh_tokens are set and compared by the database's clock only (now()). The API's
// Date.now() is another clock: Postgres in Docker (a WSL2 VM on Windows) drifts from the host,
// for example after sleep, and mixing the two would shift the expiry and the reuse window.
@Injectable()
export class RefreshTokensService {
  private readonly logger = new Logger(RefreshTokensService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly realtime: RealtimeGateway,
  ) {}

  issue(userId: string): Promise<IssuedRefreshToken> {
    return this.insert(this.db, userId);
  }

  // A session for an account whose state is checked again under the account's lock, in the same
  // transaction as the token (see lockAccount): a new PIN set at the same moment either comes
  // first (the check sees the new hash) or waits and then deletes this token. The check must be
  // quick (compare, don't hash): the transaction holds the lock and a pool connection meanwhile.
  // Returns null if the account is gone or the check fails
  async issueChecked(
    userId: string,
    check: (user: User) => boolean,
  ): Promise<IssuedRefreshToken | null> {
    return this.db.transaction(async (tx) => {
      const user = await lockAccount(tx, userId, 'key share');
      if (!user || !check(user)) return null;
      return this.insert(tx, userId);
    });
  }

  // Exchanges a refresh token for a new one (rotation). The old one is revoked and can't be reused.
  // Returns null if the token is unknown, expired or already used, and 'rotated' if it was
  // revoked less than 10 s ago (usually by a parallel refresh with the same cookie, possibly by a
  // logout; see handleReuse).
  async rotate(
    token: string,
  ): Promise<{ userId: string; next: IssuedRefreshToken } | 'rotated' | null> {
    const hash = sha256(token);

    const result = await this.db.transaction(async (tx) => {
      // The account's lock first, before the token row (see lockAccount). A token whose account
      // is gone needs no lock: the UPDATE below finds no row
      const [owner] = await tx
        .select({ userId: refreshTokens.userId })
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, hash));
      if (!owner || !(await lockAccount(tx, owner.userId, 'key share'))) return null;

      // Check and revoke in one atomic UPDATE: of two concurrent requests with the same
      // token, only one gets the row
      const [used] = await tx
        .update(refreshTokens)
        .set({ revokedAt: sql`now()` })
        .where(
          and(
            eq(refreshTokens.tokenHash, hash),
            isNull(refreshTokens.revokedAt),
            gt(refreshTokens.expiresAt, sql`now()`),
          ),
        )
        .returning({ userId: refreshTokens.userId });
      if (!used) return null;

      return { userId: used.userId, next: await this.insert(tx, used.userId) };
    });
    if (result) return result;

    // Outside the transaction: an exception must not roll back the revocation
    return (await this.handleReuse(hash)) ? 'rotated' : null;
  }

  // Log out on one device. An unknown or already revoked token is not an error
  async revoke(token: string): Promise<void> {
    await this.db
      .update(refreshTokens)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(refreshTokens.tokenHash, sha256(token)), isNull(refreshTokens.revokedAt)));
  }

  // Log out on all devices. The account's row first, like every transaction that touches its
  // sessions (lockAccount): a refresh holding FOR KEY SHARE on it has inserted its new token by
  // the time this gets the lock, and the UPDATE (whose snapshot starts after the lock) revokes
  // that token too. Without the lock a token inserted a moment after the UPDATE started would
  // survive the "log out everywhere"
  async revokeAll(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockAccount(tx, userId, 'update');
      await tx
        .update(refreshTokens)
        .set({ revokedAt: sql`now()` })
        .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
    });
    // Its sockets too: they would keep hearing the families until their access tokens expire
    this.realtime.disconnectUser(userId);
  }

  // The token was in the database but already revoked: it was used a second time. So someone
  // else has a copy (a stolen cookie). We can't tell who of the two is the attacker, so we revoke
  // all of the user's tokens: both have to log in again, and only the owner can. Returns true
  // for a token revoked less than 10 s ago, which the 401 tells the client. That is usually the
  // parallel request below, but revoke() and revokeAll() set revoked_at too, and nothing here
  // records why: after a logout the client's retries end in a plain 401 or run out.
  private async handleReuse(hash: string): Promise<boolean> {
    const [row] = await this.db
      .select({
        userId: refreshTokens.userId,
        justRevoked: sql<boolean>`${refreshTokens.revokedAt} > now() - make_interval(secs => ${REUSE_GRACE_SECONDS})`,
      })
      .from(refreshTokens)
      .where(and(eq(refreshTokens.tokenHash, hash), isNotNull(refreshTokens.revokedAt)));
    if (!row) return false; // unknown or simply expired token
    // Revoked just now: most likely a parallel request from the same client. The request still
    // gets a 401 (the token is used up); the window grants no access, it only avoids logging the
    // user out everywhere. Saying so in the 401 gives nothing away: whoever sends this cookie
    // again gets the same answer, and after 10 s the theft check
    if (row.justRevoked) return true;
    this.logger.warn(`Refresh token reuse detected, user ${row.userId}`);
    await this.revokeAll(row.userId);
    return false;
  }

  private async insert(db: Database | Tx, userId: string): Promise<IssuedRefreshToken> {
    const token = randomToken();
    try {
      await db.insert(refreshTokens).values({
        userId,
        tokenHash: sha256(token),
        expiresAt: sql`now() + make_interval(hours => ${REFRESH_TTL_HOURS})`,
      });
    } catch (err) {
      // The account was deleted while it was logging in or refreshing (a parent removed a child
      // account): no session to start, the same 401 as for an expired one
      if (isForeignKeyViolation(err, TOKEN_USER_FK)) {
        throw new UnauthorizedException('Session expired, please log in again');
      }
      throw err;
    }
    return { token };
  }
}
