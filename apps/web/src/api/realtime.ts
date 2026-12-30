import { CHANGE_EVENT, SOCKET_PATH, type FamilyChange } from '@family/shared';
import { useSyncExternalStore } from 'react';
import { io, type Socket } from 'socket.io-client';
import { boardQuery, boardsQuery } from './boards';
import { getAccessToken, getUser, refreshSession, setSocketId, subscribe } from './client';
import { devicesQuery } from './devices';
import { familiesQuery, familyQuery } from './families';
import { invitesQuery } from './invites';
import { isPrivateQuery, queryClient } from './queryClient';

// Live updates: one socket per tab while someone is logged in. The API tells it what changed in
// the user's families (FamilyChange: a signal, never data), and the screens read that again
// through the usual routes. A missed event is repaired by reading everything on screen again
// after every (re)connect.

// Delays before connecting again after the server refused the socket or ended it. socket.io-client
// retries a lost connection by itself, but not these two: it waits for connect() (see open)
const RETRY_DELAYS_MS = [0, 1_000, 2_000, 5_000, 10_000, 30_000];
// A connection that lasted this long was fine: the next time the server ends one, the delays
// start from the first again (a token expires every 15 minutes, and that reconnect is immediate)
const STABLE_MS = 30_000;
// The top bar says "Live updates paused" once the socket has been down this long. A reconnect
// with a fresh token takes far less, so the routine ones are never shown
const PAUSED_AFTER_MS = 5_000;

let socket: Socket | null = null;
// Whose socket it is: a token refresh keeps it, another user taking over the tab replaces it
let ownerId: string | null = null;
let retries = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let connectedAt = 0;

// Follows the session: a socket for the logged-in user, none after a logout, a new one when
// another user takes over the tab (the API never moves a socket to another user; its rooms are
// the old user's families). Returns the cleanup for App's effect
export function startRealtime(): () => void {
  const follow = () => {
    const userId = getUser()?.id ?? null;
    if (userId === ownerId) return;
    close();
    if (userId) open(userId);
  };
  follow();
  const unsubscribe = subscribe(follow);
  return () => {
    unsubscribe();
    close();
  };
}

function open(userId: string) {
  ownerId = userId;
  retries = 0;
  const s = io({
    path: SOCKET_PATH,
    // A function, so every connect sends the current token: it changes every 15 minutes
    auth: (send) => send({ token: getAccessToken() }),
  });
  socket = s;
  wentDown();
  // Every handler first checks that this is still the tab's socket: close() drops it before
  // disconnecting, so its own "disconnect" and anything late from it change nothing

  s.on('connect', () => {
    if (socket !== s) return;
    connectedAt = Date.now();
    setSocketId(s.id ?? null);
    cameUp();
    // Events sent while the socket was down (or before it first connected) are lost: read again
    // everything on screen. Pages not on screen are only marked stale and read when shown
    void queryClient.invalidateQueries({ predicate: isPrivateQuery });
    setConnected(true);
  });

  s.on('disconnect', (reason) => {
    if (socket !== s) return;
    setSocketId(null);
    setConnected(false);
    wentDown();
    // A connection that lasted was fine, however it ended (a laptop waking up after the token
    // expired reconnects by itself, and the server refuses the old token)
    if (Date.now() - connectedAt >= STABLE_MS) retries = 0;
    // The server ended it: the token expired, or one of the API's own reasons (the user's
    // sessions ended, see RealtimeGateway). socket.io-client won't reconnect by itself
    if (reason === 'io server disconnect') retryLater(s);
  });

  // The server's middleware refused it (no valid token, a database error): the socket is
  // inactive, socket.io-client has given up. A network error leaves it active, and it retries
  s.on('connect_error', () => {
    if (socket === s && !s.active) retryLater(s);
  });

  s.on(CHANGE_EVENT, (change: FamilyChange) => {
    if (socket === s) readAgain(change);
  });
}

function retryLater(s: Socket) {
  clearTimeout(retryTimer);
  // ±30 %: tabs that went down together (an API restart) don't come back in step, every round
  const delay =
    RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)] * (0.7 + Math.random() * 0.6);
  retries++;
  retryTimer = setTimeout(() => void reconnect(s), delay);
}

// Connects again with a fresh access token. Every refusal and every end by the server is
// treated alike: most are an expired token, and a refresh costs one request
async function reconnect(s: Socket) {
  if (socket !== s) return;
  try {
    // Shared with the API client's refreshes (one request at a time, see refreshSession).
    // null: the session is over (a new PIN, a stolen refresh token): setSession(null) has
    // already closed this socket, and the route guard sends the tab to the login page
    const next = await refreshSession();
    // Closed meanwhile, or the shared refresh cookie brought another user's session: follow()
    // has replaced the socket
    if (socket !== s || next?.user.id !== ownerId) return;
    s.connect();
  } catch {
    // The API is down or restarting (a network error or a 5xx): the session stands, try later
    if (socket === s) retryLater(s);
  }
}

function close() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  const s = socket;
  socket = null;
  ownerId = null;
  setSocketId(null);
  setConnected(false);
  s?.disconnect();
  // Nobody is logged in: nothing to report (the top bar shows the status only with a user)
  cameUp();
}

// What each change makes out of date. Active queries (on screen) are fetched again at once, the
// others only marked stale. An in-flight fetch is restarted: it may have read before the change
function readAgain(change: FamilyChange) {
  const invalidate = (queryKey: readonly unknown[], exact = false) =>
    void queryClient.invalidateQueries({ queryKey, exact });
  switch (change.what) {
    case 'board':
      invalidate(boardQuery(change.boardId).queryKey);
      break;
    case 'boards':
      invalidate(boardsQuery(change.familyId).queryKey);
      break;
    case 'invites':
      invalidate(invitesQuery(change.familyId).queryKey);
      break;
    case 'devices':
      invalidate(devicesQuery(change.familyId).queryKey);
      break;
    case 'members':
      // The list of my families (one created, joined or left elsewhere); the family with my
      // role and everything under its key (boards, invites, devices: a parent who stops being
      // one loses theirs); and the boards (a person who left is no longer an assignee). A page
      // of a family I was removed from gets its 404 this way
      invalidate(familiesQuery.queryKey, true);
      invalidate(familyQuery(change.familyId).queryKey);
      invalidate(['boards']);
      // An invite page open in another tab: "Join" once I am in the family
      invalidate(['invites']);
      break;
    default: {
      // A new kind of change in shared fails to compile here until it is handled
      const unhandled: never = change;
      return unhandled;
    }
  }
}

// ---- The connection's state for the top bar: "Live updates paused", and data-connected ----

let paused = false;
// Connected and the reload after connecting started. Shown as data-connected on the status
// element: the e2e tests wait for it before a change that must arrive as an event
let connected = false;
let pausedTimer: ReturnType<typeof setTimeout> | undefined;
const statusListeners = new Set<() => void>();

function setPaused(next: boolean) {
  if (paused === next) return;
  paused = next;
  statusListeners.forEach((listener) => listener());
}

function setConnected(next: boolean) {
  if (connected === next) return;
  connected = next;
  statusListeners.forEach((listener) => listener());
}

function wentDown() {
  if (paused || pausedTimer !== undefined) return;
  pausedTimer = setTimeout(() => {
    pausedTimer = undefined;
    setPaused(true);
  }, PAUSED_AFTER_MS);
}

function cameUp() {
  clearTimeout(pausedTimer);
  pausedTimer = undefined;
  setPaused(false);
}

function subscribeStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

// True while the socket has been down for more than PAUSED_AFTER_MS
export function useLiveUpdatesPaused(): boolean {
  return useSyncExternalStore(subscribeStatus, () => paused);
}

export function useSocketConnected(): boolean {
  return useSyncExternalStore(subscribeStatus, () => connected);
}
