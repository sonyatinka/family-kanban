import { Controller, Get, HttpCode, HttpStatus, Post, Req, Res, UseFilters } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Request, Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import {
  authResponseSchema,
  loginSchema,
  pinLoginSchema,
  publicUserSchema,
  registerSchema,
  trustedDeviceSchema,
  type AuthResponse,
  type LoginRequest,
  type PinLoginRequest,
  type PublicUser,
  type RegisterRequest,
  type TrustedDevice,
} from '@family/shared';
import { ZodBody } from '../common/zod-body.decorator';
import { secureCookies } from '../config/environment';
import { DEVICE_COOKIE, deviceCookieOptions, readDeviceCookie } from '../devices/device-cookie';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { CurrentUser, Public, type AuthUser } from './auth.decorators';
import { AuthService, type AuthResult } from './auth.service';
import { LOGIN_ATTEMPTS, TooManyAttemptsFilter } from './login-limiter';
import { REFRESH_TTL_HOURS } from './refresh-tokens.service';

const REFRESH_COOKIE = 'refresh_token';
const TOO_MANY = `${LOGIN_ATTEMPTS} failed attempts in 15 minutes; Retry-After says when to try again`;
const NO_REDIS = 'Redis is down, so attempts can not be counted';

@ApiTags('auth')
@Controller('auth')
@UseFilters(TooManyAttemptsFilter)
export class AuthController {
  private readonly cookieOptions: CookieOptions;
  private readonly secure: boolean;

  constructor(
    private readonly auth: AuthService,
    config: ConfigService,
  ) {
    // HTTPS only, everywhere but development (see secureCookies)
    this.secure = secureCookies(config);
    this.cookieOptions = {
      // Page JavaScript can't see the cookie, so XSS can't steal it
      httpOnly: true,
      secure: this.secure,
      // The browser won't send the cookie with a request started from another site: CSRF protection
      sameSite: 'strict',
      // The cookie goes only to /api/auth/*, not with every API request
      path: '/api/auth',
    };
  }

  // POST /api/auth/register → 201, access token and user; the refresh token goes into a cookie
  @Public()
  @Post('register')
  @ApiDoc({
    summary: 'Sign up',
    description: 'Also sets the refresh_token cookie (httpOnly, path /api/auth).',
    status: 201,
    returns: authResponseSchema,
    errors: { 400: 'Invalid email, password or name', 409: 'This email is already registered' },
  })
  async register(
    @ZodBody(registerSchema) body: RegisterRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    return this.withCookie(res, await this.auth.register(body));
  }

  // POST /api/auth/login → 200 (Nest answers POST with 201 by default)
  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiDoc({
    summary: 'Log in',
    description: 'Also sets the refresh_token cookie (httpOnly, path /api/auth).',
    status: 200,
    returns: authResponseSchema,
    errors: {
      400: 'Malformed email, or an empty or too long password',
      401: 'Invalid email or password',
      429: TOO_MANY,
      503: NO_REDIS,
    },
  })
  async login(
    @ZodBody(loginSchema) body: LoginRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    return this.withCookie(res, await this.auth.login(body));
  }

  // GET /api/auth/device → the family and its children's profiles, on a trusted device
  @Public()
  @Get('device')
  @ApiDoc({
    summary: "A trusted device's login page",
    description: 'Reads the family_device cookie, set when a parent trusted this browser.',
    status: 200,
    returns: trustedDeviceSchema,
    errors: { 404: 'No cookie, or the device was revoked' },
  })
  device(@Req() req: Request): Promise<TrustedDevice> {
    return this.auth.device(readDeviceCookie(req));
  }

  // POST /api/auth/pin-login → 200, as login; only on a trusted device
  @Public()
  @Post('pin-login')
  @HttpCode(HttpStatus.OK)
  @ApiDoc({
    summary: 'Log in to a child account with a PIN',
    description:
      'Needs the family_device cookie. Sets the refresh_token cookie and renews the device cookie.',
    status: 200,
    returns: authResponseSchema,
    errors: {
      400: 'Invalid profile id, or an empty or too long PIN',
      401: 'The device is not trusted, or a wrong PIN or profile',
      429: TOO_MANY,
      503: NO_REDIS,
    },
  })
  async pinLogin(
    @ZodBody(pinLoginSchema) body: PinLoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const deviceToken = readDeviceCookie(req);
    const result = await this.auth.pinLogin(deviceToken, body);
    // Renew the cookie's lifetime: a device the children use doesn't lose its trust
    if (deviceToken) res.cookie(DEVICE_COOKIE, deviceToken, deviceCookieOptions(this.secure));
    return this.withCookie(res, result);
  }

  // POST /api/auth/refresh → 200 and a new access token. Public: the access token has already
  // expired, so the user is identified by the refresh token from the cookie.
  // On a 401 the cookie is NOT cleared on purpose: if a parallel request has just set a new
  // cookie, our later clearCookie would erase it. A stale cookie is harmless; login overwrites it.
  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiDoc({
    summary: 'Get a new access token',
    description:
      'Reads the refresh_token cookie, no body. Every call replaces the cookie with a new one.',
    status: 200,
    returns: authResponseSchema,
    errors: {
      401: 'No cookie, or the session has expired or was revoked. reason "rotated": the token was revoked less than 10 s ago, usually by a parallel refresh (possibly by a logout); ask again a few times',
    },
  })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    return this.withCookie(res, await this.auth.refresh(readRefreshCookie(req)));
  }

  // POST /api/auth/logout → 204. Public: logging out must work with an expired access token too
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiDoc({
    summary: 'Log out',
    description: 'Revokes the session of the refresh_token cookie and clears the cookie.',
    status: 204,
  })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(readRefreshCookie(req));
    res.clearCookie(REFRESH_COOKIE, this.cookieOptions);
  }

  // GET /api/auth/me → the current user. No @Public(): needs an access token
  @Get('me')
  @ApiDoc({ summary: 'The current user', status: 200, returns: publicUserSchema })
  me(@CurrentUser() user: AuthUser): Promise<PublicUser> {
    return this.auth.me(user.id);
  }

  // passthrough: true means Nest still sends the returned value; we only add the cookie
  private withCookie(res: Response, result: AuthResult): AuthResponse {
    // A lifetime (Max-Age): the browser counts it from when it got the cookie. Express also adds
    // an Expires date from the API's clock, but browsers that know Max-Age ignore it (RFC 6265)
    res.cookie(REFRESH_COOKIE, result.refreshToken.token, {
      ...this.cookieOptions,
      maxAge: REFRESH_TTL_HOURS * 60 * 60 * 1000,
    });
    return result.body;
  }
}

function readRefreshCookie(req: Request): string | undefined {
  // req.cookies is filled by cookie-parser (main.ts)
  const value: unknown = req.cookies?.[REFRESH_COOKIE];
  return typeof value === 'string' && value ? value : undefined;
}
