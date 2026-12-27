import type {
  AuthResponse,
  LoginRequest,
  PinLoginRequest,
  PublicUser,
  RegisterRequest,
  ValidationErrorResponse,
} from '@family/shared';

// The session lives in module memory, not in localStorage: a script injected through XSS
// can't read it with one line, and a page reload drops it. After a reload the session is
// restored from the httpOnly refresh cookie (see refreshSession).
let session: AuthResponse | null = null;
const listeners = new Set<() => void>();

export function getUser(): PublicUser | null {
  return session?.user ?? null;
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

// An API error with the status and, for a 400, the errors by field
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fieldErrors: ValidationErrorResponse['errors'] = {},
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
  return new ApiError(res.status, message, body?.errors);
}

// One shared refresh for all callers. Several requests can get a 401 at the same time, and
// React StrictMode runs the startup effect twice in development. Without sharing, each would
// send its own refresh with the same token, and the server would see a reused token.
let refreshing: Promise<AuthResponse | null> | null = null;
// The logout in progress (see logout)
let loggingOut: Promise<void> | null = null;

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
      const res = await fetch('/api/auth/refresh', { method: 'POST' });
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
