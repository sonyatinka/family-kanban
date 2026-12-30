import { z } from 'zod';
import { requiredText } from './text';

// Schemas are the shared contract: the API validates request bodies with them, the web app
// (step 6) validates forms. The type is inferred from the schema (z.infer), so the check
// and the type can't drift apart.

// Normalize the email before checking it: ' Anna@Mail.ru ' and 'anna@mail.ru' are one user.
// 254 characters is the longest address mail can deliver to (RFC 5321). The limit also keeps
// the value small enough for the unique index: Postgres rejects a btree entry of more than
// about 2700 bytes, and an email can't hold multi-byte characters, so 254 characters are
// 254 bytes. It is checked before the format, so a huge string never reaches the regex.
// Login uses the same rule: no account has a longer email, since the limit came before the
// first release
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters')
  .pipe(z.email('Invalid email'));

// The upper limit is a sane bound for a form, not an argon2 requirement: argon2 first
// compresses the password with Blake2b, so length barely affects the cost. (bcrypt is
// different: it silently drops everything after 72 bytes.) Express also rejects bodies over 100 KB
const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters');

export const registerSchema = z.object({
  email,
  password,
  name: requiredText('Name', 100, 'Enter your name'),
});

// No minimum length on login: the rules may have changed since the user signed up
export const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Enter your password').max(128, 'Password is too long'),
});

export type RegisterRequest = z.infer<typeof registerSchema>;
export type LoginRequest = z.infer<typeof loginSchema>;

// A child's PIN: 4 to 6 digits, the parent picks the length (4 for a small child, 6 is harder
// to guess). A PIN alone is weak, so the API also limits attempts and accepts a PIN only from
// a device a parent has trusted
export const pinSchema = z.string().regex(/^\d{4,6}$/, 'The PIN must be 4 to 6 digits');

// A child logs in on a trusted device: picks their profile (the id) and types the PIN.
// No format rule on the PIN here, like the password on login: a wrong one is just wrong
export const pinLoginSchema = z.object({
  userId: z.uuid('Choose a profile'),
  pin: z.string().min(1, 'Enter the PIN').max(6, 'The PIN is too long'),
});

export type PinLoginRequest = z.infer<typeof pinLoginSchema>;

// Response schemas describe what the API sends back. The types are inferred from them, and the
// API builds its Swagger docs from them. Nothing parses responses with them yet (API tests will)

// A user in API responses: no password or PIN hash
export const publicUserSchema = z.object({
  id: z.uuid(),
  email: z.email().nullable().describe('null for a child account, which logs in with a PIN'),
  name: z.string(),
  createdAt: z.iso.datetime(),
});

export type PublicUser = z.infer<typeof publicUserSchema>;

// Response of register, login and refresh. The web app keeps the access token in memory and
// sends it as Authorization: Bearer <token>. The refresh token is not in the body: it is in
// an httpOnly cookie that page JavaScript can't read.
export const authResponseSchema = z.object({
  accessToken: z.string().describe('JWT, valid for 15 minutes. Send it as Authorization: Bearer'),
  user: publicUserSchema,
});

export type AuthResponse = z.infer<typeof authResponseSchema>;

// Body of a 400 response on a validation error
export const validationErrorResponseSchema = z.object({
  statusCode: z.literal(400),
  message: z.string(),
  errors: z
    .record(z.string(), z.array(z.string()).optional())
    .describe('Error messages by field name'),
});

export type ValidationErrorResponse = z.infer<typeof validationErrorResponseSchema>;

// The 401 of /auth/refresh carries this reason when the cookie's token was revoked less than
// 10 s ago. Usually another tab (or a parallel request) has just refreshed with the same cookie,
// and the browser already holds, or is about to get, the new one; but a logout or a "log out
// everywhere" revokes tokens too, and the server can't tell them apart. So the client asks again
// a few times: after a rotation the retry succeeds, after a logout it gets a plain 401 or runs
// out of tries. Any other 401 means the session is over
export const REFRESH_ROTATED = 'rotated';
