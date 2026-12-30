import {
  REFRESH_ROTATED,
  SOCKET_ID_HEADER,
  type AuthResponse,
  type LoginRequest,
  type PinLoginRequest,
  type PublicUser,
  type RegisterRequest,
  type ValidationErrorResponse,
} from '@family/shared';

// The session lives in module memory, not in localStorage: a script injected through XSS
// can't read it with one line, and a page reload drops it. After a reload the session is
// restored from the httpOnly refresh cookie (see refreshSession).
let session: AuthResponse | null = null;
const listeners = new Set<() => void>();

export function getUser(): PublicUser | null {
  return session?.user ?? null;
}

// For the socket's handshake (api/realtime.ts), which reads it again on every reconnect
export function getAccessToken(): string | null {
  return session?.accessToken ?? null;
}

// The id of this tab's socket while it is connected (api/realtime.ts). Every change sends it,
// so the API leaves this tab out of the event about that change: the tab reloads what it
// changed by itself (the mutation's own invalidation)
let socketId: string | null = null;

export function setSocketId(id: string | null): void {
  socketId = id;
}

// For useSyncExternalStore: React re-renders when the session changes
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// True after the user pressed "Log out", until the next login. The route guard reads it: a
// user who left on purpose is not sent back to their last page, because the next person to
// log in on this tab may be someone else.
let leftOnPurpose = false;

export function hasLoggedOut(): boolean {
  return leftOnPurpose;
}

// Changes when the person using this tab changes: a logout, an expired session, another user
// taking over. Not on a token refresh of the same user. Work started for one person and
// finished later (a move waiting for its turn) checks it, so it is never done as someone else
let sessionNumber = 0;

export function currentSession(): number {
  return sessionNumber;
}

function setSession(next: AuthResponse | null) {
  // A session that starts (a login, or a restore after a reload) ends "left on purpose"; a
  // refresh of the running one doesn't, so a refresh that ends during a logout can't undo it
  if (next && !session) leftOnPurpose = false;
  if ((next?.user.id ?? null) !== (session?.user.id ?? null)) sessionNumber++;
  session = next;
  listeners.forEach((l) => l());
}

// An API error with the status, for a 400 the errors by field, and the whole JSON body (null
// when there was none), for answers that carry more: a card's 409 carries the card as it is now
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fieldErrors: ValidationErrorResponse['errors'] = {},
    readonly body: unknown = null,
  ) {
    super(message);
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as {
    message?: unknown;
    errors?: ValidationErrorResponse['errors'];
  } | null;
  // No message of ours: a 5xx without JSON comes from the Vite proxy while the API is down or
  // restarting. A form shows this text, so it says what happened instead of "HTTP 502"
  const fallback =
    res.status >= 500 ? 'The server is unavailable. Try again later.' : `HTTP ${res.status}`;
  const message = typeof body?.message === 'string' ? body.message : fallback;
  return new ApiError(res.status, message, body?.errors, body);
}

// One shared refresh for all callers. Several requests can get a 401 at the same time, and
// React StrictMode runs the startup effect twice in development. Without sharing, each would
// send its own refresh with the same token, and the server would see a reused token.
let refreshing: Promise<AuthResponse | null> | null = null;
// The logout in progress (see logout)
let loggingOut: Promise<void> | null = null;
// See refreshSession: how often to ask again after a 401 that says the cookie was just
// replaced, and the random pause before each try (long enough for the other tab's answer to
// set the new cookie; random, so tabs that collided don't collide again)
const ROTATED_RETRIES = 3;
const ROTATED_PAUSE_MS = [200, 800] as const;

// A 401 from /auth/refresh whose reason says another refresh has just replaced the cookie
async function justRotated(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  try {
    const body = (await res.clone().json()) as { reason?: unknown };
    return body.reason === REFRESH_ROTATED;
  } catch {
    return false;
  }
}

// Exchanges the refresh cookie for a new session. Resolves to null if there is no valid
// session (a 401: the user has to log in). Rejects on a network error or any other status:
// a 5xx while the API restarts (the Vite proxy answers 502/500 then) says nothing about the
// session, so the session is kept and the caller shows an error instead of the login page.
export function refreshSession(): Promise<AuthResponse | null> {
  // A refresh during a logout would bring the session back (see logout). It waits for the
  // logout instead: no session if it worked, a normal refresh if it failed
  if (loggingOut) return loggingOut.then(() => null, refreshSession);
  refreshing ??= (async () => {
    try {
      // Same origin through the Vite proxy, so the browser sends the cookie by itself
      let res = await fetch('/api/auth/refresh', { method: 'POST' });
      // Another tab may have refreshed with the same cookie at the same moment: tokens issued in
      // one second expire together, and every tab's socket refreshes at its token's expiry
      // (realtime.ts); two tabs restored at startup refresh together too. The server rotated the
      // cookie for that tab and says so in this 401 (REFRESH_ROTATED); a moment later the
      // browser has the new cookie. So the tab asks again, a few times (a third tab may collide
      // with the retry). The server says the same after a logout or a "log out everywhere"
      // (it only knows the token was revoked a moment ago): then the retry gets a plain 401 or
      // the tries run out, and the session ends. Any other 401 ends the session at once
      for (let i = 0; i < ROTATED_RETRIES && (await justRotated(res)); i++) {
        const [min, max] = ROTATED_PAUSE_MS;
        await new Promise((resolve) => setTimeout(resolve, min + Math.random() * (max - min)));
        res = await fetch('/api/auth/refresh', { method: 'POST' });
      }
      if (!res.ok && res.status !== 401) throw await toApiError(res);
      const next = res.ok ? ((await res.json()) as AuthResponse) : null;
      setSession(next);
      return next;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
}

// fetch for our API: adds the access token, and on a 401 refreshes the session once and
// repeats the request. The user doesn't notice that the 15-minute token expired.
export async function api<T>(path: string, { method = 'GET', body }: RequestOptions = {}) {
  const send = () =>
    fetch(`/api${path}`, {
      method,
      headers: {
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(session && { Authorization: `Bearer ${session.accessToken}` }),
        ...(socketId && method !== 'GET' && { [SOCKET_ID_HEADER]: socketId }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const userId = session?.user.id;
  let res = await send();
  // Auth endpoints answer 401 for a wrong password, which a refresh can't fix
  if (res.status === 401 && !path.startsWith('/auth/')) {
    const next = await refreshSession();
    // The refresh cookie is shared between tabs, so it can bring another user's session.
    // The request was made for the previous user and must not be repeated as the new one.
    if (next && next.user.id === userId) res = await send();
  }
  if (!res.ok) throw await toApiError(res);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export async function login(data: LoginRequest): Promise<void> {
  setSession(await api<AuthResponse>('/auth/login', { method: 'POST', body: data }));
}

// A child account on a trusted device. The browser sends the device's httpOnly cookie by
// itself (same origin, path /api/auth); the page never sees it
export async function pinLogin(data: PinLoginRequest): Promise<void> {
  setSession(await api<AuthResponse>('/auth/pin-login', { method: 'POST', body: data }));
}

export async function register(data: RegisterRequest): Promise<void> {
  setSession(await api<AuthResponse>('/auth/register', { method: 'POST', body: data }));
}

// Logs out on the server first. If that fails (network, 5xx), the session stays and the
// promise rejects: the httpOnly refresh cookie can only be revoked by the server, so forgetting
// the session here would only look like a logout, and a reload (or the next person at a shared
// computer) would be logged in again.
export function logout(): Promise<void> {
  loggingOut ??= (async () => {
    // Set first: if the refresh awaited below ends the session (a 401), the guard must still
    // treat it as a deliberate logout, with no ?redirect= to this user's page
    leftOnPurpose = true;
    try {
      // A refresh in flight rotates the cookie: wait for it, so the logout carries the newest
      // cookie, and its answer can't bring the session back after the logout
      await refreshing?.catch(() => null);
      await api<void>('/auth/logout', { method: 'POST' });
      setSession(null);
    } catch (err) {
      // Still logged in: a later expiry of this session is not a deliberate logout
      if (session) leftOnPurpose = false;
      throw err;
    } finally {
      loggingOut = null;
    }
  })();
  return loggingOut;
}
