import {
  Catch,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import type Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';

// Five failed attempts per account in a 15-minute window, then 429 until the window ends.
// A 4-digit PIN has 10,000 values: at 5 tries per 15 minutes, guessing half of them takes about
// 10 days of nonstop trying, and a parent notices or changes the PIN long before
export const LOGIN_ATTEMPTS = 5;
export const LOGIN_WINDOW_SECONDS = 15 * 60;

// Fail closed: without Redis we can't count attempts, so nobody logs in rather than everybody
// guessing without a limit
const UNAVAILABLE = 'Logging in is temporarily unavailable, try again in a minute';

// 429 with the seconds left in the window; TooManyAttemptsFilter puts them into Retry-After
export class TooManyAttemptsException extends HttpException {
  constructor(readonly retryAfter: number) {
    const minutes = Math.ceil(retryAfter / 60);
    super(
      `Too many attempts, try again in ${minutes} minute${minutes === 1 ? '' : 's'}`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

// Counts login attempts per key in Redis: `login:email:<email>` for passwords,
// `login:pin:<userId>` for PINs. Keyed by the account, not by the IP address: an attacker has
// many addresses, an account has one counter. The price: anyone who knows an email can lock its
// owner out for 15 minutes by failing on purpose
@Injectable()
export class LoginLimiter {
  private readonly logger = new Logger(LoginLimiter.name);

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  // Call BEFORE checking the password. The counter goes up first, atomically, so ten parallel
  // attempts get numbers 1..10 and only five of them are checked. "Read the count, check the
  // password, then add one" would let all ten through: each would read the same old count
  async hit(key: string): Promise<void> {
    let results: [Error | null, unknown][] | null;
    try {
      // MULTI: the three commands run together, no other client's command runs in between.
      // EXPIRE ... NX sets the lifetime only if the key has none, that is on the first attempt:
      // the window is counted from the first failure and later attempts don't extend it
      results = await this.redis
        .multi()
        .incr(key)
        .expire(key, LOGIN_WINDOW_SECONDS, 'NX')
        .ttl(key)
        .exec();
    } catch {
      throw new ServiceUnavailableException(UNAVAILABLE);
    }
    if (!results || results.some(([err]) => err)) {
      throw new ServiceUnavailableException(UNAVAILABLE);
    }
    const count = results[0][1] as number;
    const ttl = results[2][1] as number;
    if (count > LOGIN_ATTEMPTS) {
      throw new TooManyAttemptsException(ttl > 0 ? ttl : LOGIN_WINDOW_SECONDS);
    }
  }

  // A successful login forgets the failures. If Redis fails here, the login still succeeds:
  // the counter simply expires with its window
  async reset(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch {
      this.logger.warn('Could not reset a login attempt counter');
    }
  }
}

export const passwordKey = (email: string) => `login:email:${email}`;
export const pinKey = (userId: string) => `login:pin:${userId}`;

// Adds the Retry-After header (seconds) to the 429, so a client knows when to try again
@Catch(TooManyAttemptsException)
export class TooManyAttemptsFilter implements ExceptionFilter {
  catch(err: TooManyAttemptsException, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    res
      .status(err.getStatus())
      .setHeader('Retry-After', String(err.retryAfter))
      .json({ statusCode: err.getStatus(), message: err.message, error: 'Too Many Requests' });
  }
}
