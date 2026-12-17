import type { CookieOptions, Request } from 'express';

// The cookie that makes a browser a trusted device of a family (see DevicesService)
export const DEVICE_COOKIE = 'family_device';

// A year. Browsers cap a cookie's lifetime at 400 days anyway. Every PIN login sets the cookie
// again, so a device the children use keeps its trust; the server side has no expiry, a parent
// revokes a device in the list
const DEVICE_COOKIE_DAYS = 365;

export function deviceCookieOptions(secure: boolean): CookieOptions {
  return {
    // As the refresh cookie: JavaScript can't read it, other sites can't send it,
    // and it goes only to /api/auth/* (the device's login page and the PIN login)
    httpOnly: true,
    secure,
    sameSite: 'strict',
    path: '/api/auth',
    maxAge: DEVICE_COOKIE_DAYS * 24 * 60 * 60 * 1000,
  };
}

export function readDeviceCookie(req: Request): string | undefined {
  const value: unknown = req.cookies?.[DEVICE_COOKIE];
  return typeof value === 'string' && value ? value : undefined;
}
