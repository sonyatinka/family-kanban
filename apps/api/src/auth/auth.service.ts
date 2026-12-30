import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import type {
  AuthResponse,
  LoginRequest,
  PinLoginRequest,
  PublicUser,
  RegisterRequest,
  TrustedDevice,
} from '@family/shared';
import { REFRESH_ROTATED } from '@family/shared';
import { isUniqueViolation, pgError } from '../common/pg-errors';
import type { User } from '../db/schema';
import { DevicesService } from '../devices/devices.service';
import { toPublicUser, UsersService } from '../users/users.service';
import type { AccessTokenPayload } from './jwt-auth.guard';
import { LoginLimiter, passwordKey, pinKey } from './login-limiter';
import { RefreshTokensService, type IssuedRefreshToken } from './refresh-tokens.service';

const DEVICE_NOT_TRUSTED = 'This device is not trusted by a family: ask a parent to trust it';
const WRONG_PIN = 'Wrong PIN';

// What the service hands to the controller: the response body and the refresh token
// that the controller puts into a cookie
export interface AuthResult {
  body: AuthResponse;
  refreshToken: IssuedRefreshToken;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  // Dummy hash for logins with an unknown email (see login)
  private dummyHash = '';

  constructor(
    private readonly users: UsersService,
    private readonly refreshTokens: RefreshTokensService,
    private readonly jwt: JwtService,
    private readonly limiter: LoginLimiter,
    private readonly devices: DevicesService,
  ) {}

  async onModuleInit() {
    this.dummyHash = await argon2.hash('dummy-password-for-timing');
  }

  // After sign-up the user is logged in, no separate login call needed
  async register(data: RegisterRequest): Promise<AuthResult> {
    // argon2id with default parameters (64 MB of memory, 3 passes). The salt is generated
    // automatically and stored inside the hash string with the parameters, so no salt column
    const passwordHash = await argon2.hash(data.password);

    let user: User;
    try {
      user = await this.users.create({ email: data.email, name: data.name, passwordHash });
    } catch (err) {
      // Not "check, then insert" (two concurrent requests would race),
      // but insert right away and handle the database's rejection
      if (isUniqueViolation(err)) {
        throw new ConflictException('A user with this email already exists');
      }
      // A Drizzle error message contains the query params, including the password hash: don't log it
      this.logger.error(`Failed to create a user: ${pgError(err).code ?? 'unknown error'}`);
      throw new InternalServerErrorException();
    }
    return this.startSession(user);
  }

  async login(data: LoginRequest): Promise<AuthResult> {
    // Counted for unknown emails too: a 429 only for registered ones would reveal who is
    const key = passwordKey(data.email);
    await this.limiter.hit(key);

    const user = await this.users.findByEmail(data.email);

    // Even without a user, verify the password against the dummy hash. Otherwise "no such email"
    // would answer much faster, and the timing would reveal who is registered
    const ok = await argon2.verify(user?.passwordHash ?? this.dummyHash, data.password);

    // The same message for "no user" and "wrong password", for the same reason
    if (!user || !ok) throw new UnauthorizedException('Invalid email or password');

    await this.limiter.reset(key);
    return this.startSession(user);
  }

  // A child logs in on a trusted device: the profile picked on the device's page and the PIN
  async pinLogin(deviceToken: string | undefined, data: PinLoginRequest): Promise<AuthResult> {
    const device = deviceToken ? await this.devices.findTrusted(deviceToken) : undefined;
    if (!device) throw new UnauthorizedException(DEVICE_NOT_TRUSTED);

    const child = await this.users.findChildAccount(data.userId, device.familyId);
    if (!child) {
      // Not a child of the device's family: nothing to guess here, so nothing is counted.
      // Counting it would let any family's device lock out another family's child. The dummy
      // hash keeps the answer as slow as a wrong PIN
      await argon2.verify(this.dummyHash, data.pin);
      throw new UnauthorizedException(WRONG_PIN);
    }

    // Only a device of the child's own family spends the child's attempts
    const key = pinKey(child.id);
    await this.limiter.hit(key);
    // findChildAccount returns only accounts with a PIN; the fallback only satisfies the type
    const pinHash = child.pinHash ?? this.dummyHash;
    if (!(await argon2.verify(pinHash, data.pin))) throw new UnauthorizedException(WRONG_PIN);
    // The session is issued under the account's lock, and only if the PIN it was checked against
    // is still the account's PIN (lockAccount): a parent setting a new PIN at this moment either
    // waits and then deletes this session, or wins, and the old PIN starts nothing. The slow
    // argon2 check stays outside the transaction
    const refreshToken = await this.refreshTokens.issueChecked(
      child.id,
      (account) => account.pinHash === pinHash,
    );
    if (!refreshToken) throw new UnauthorizedException(WRONG_PIN);

    await this.limiter.reset(key);
    return {
      body: { accessToken: await this.signAccessToken(child), user: toPublicUser(child) },
      refreshToken,
    };
  }

  // What a trusted device's login page shows
  async device(deviceToken: string | undefined): Promise<TrustedDevice> {
    const device = deviceToken ? await this.devices.findTrusted(deviceToken) : undefined;
    if (!device) throw new NotFoundException(DEVICE_NOT_TRUSTED);
    return {
      familyName: device.familyName,
      profiles: await this.devices.profiles(device.familyId),
    };
  }

  // A new access token for the refresh token from the cookie. The refresh token changes too (rotation)
  async refresh(token: string | undefined): Promise<AuthResult> {
    const rotated = token ? await this.refreshTokens.rotate(token) : null;
    if (rotated === 'rotated') {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Session expired, please log in again',
        reason: REFRESH_ROTATED,
      });
    }
    if (!rotated) throw new UnauthorizedException('Session expired, please log in again');

    const user = await this.users.findById(rotated.userId);
    if (!user) throw new UnauthorizedException('Session expired, please log in again');

    return {
      body: { accessToken: await this.signAccessToken(user), user: toPublicUser(user) },
      refreshToken: rotated.next,
    };
  }

  async logout(token: string | undefined): Promise<void> {
    if (token) await this.refreshTokens.revoke(token);
  }

  async me(userId: string): Promise<PublicUser> {
    // The token is still valid but the user was deleted: possible, a JWT doesn't ask the database
    const user = await this.users.findById(userId);
    if (!user) throw new UnauthorizedException('User not found');
    return toPublicUser(user);
  }

  private async startSession(user: User): Promise<AuthResult> {
    const [accessToken, refreshToken] = await Promise.all([
      this.signAccessToken(user),
      this.refreshTokens.issue(user.id),
    ]);
    return { body: { accessToken, user: toPublicUser(user) }, refreshToken };
  }

  // Only the id goes into the token. A name or a role would go stale while the token lives 15 more minutes
  private signAccessToken(user: User): Promise<string> {
    const payload: AccessTokenPayload = { sub: user.id };
    return this.jwt.signAsync(payload);
  }
}
