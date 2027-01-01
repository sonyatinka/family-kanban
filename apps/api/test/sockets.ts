import { createHmac } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { inject } from 'vitest';
import { CHANGE_EVENT, SOCKET_PATH, type FamilyChange, type FamilyDetails } from '@family/shared';
import { API_ORIGIN, call, expectStatus, type TestUser } from './helpers';

const WAIT_MS = 5000;

// A socket of one tab: it records every event it hears, in order
export interface Listener {
  socket: Socket;
  events: FamilyChange[];
  // Resolves with the first event that matches, among those heard from index from on (heard
  // already or later)
  next(match: (change: FamilyChange) => boolean, from?: number): Promise<FamilyChange>;
  // Resolves with the reason Socket.IO gives when the connection ends
  disconnected: Promise<string>;
}

// origin: another API process than the shared test one (cluster.test.ts)
function open(token: string | undefined, origin = API_ORIGIN): Socket {
  return io(origin, {
    path: SOCKET_PATH,
    auth: token === undefined ? {} : { token },
    // The handshake over HTTP long-polling is fine too, but one transport keeps the tests simple
    transports: ['websocket'],
    // A test sees every disconnect; nothing connects again by itself
    reconnection: false,
    // A new connection every time, even for the same URL
    forceNew: true,
  });
}

// Connects with an access token and waits until the API has let the socket in: from then on it
// is in the rooms of the person's families (the API joins them before the connect event)
export async function listen(token: string, origin?: string): Promise<Listener> {
  const socket = open(token, origin);
  const events: FamilyChange[] = [];
  const waiting: Array<{
    match: (c: FamilyChange) => boolean;
    resolve: (c: FamilyChange) => void;
  }> = [];
  socket.on(CHANGE_EVENT, (change: FamilyChange) => {
    events.push(change);
    for (const w of waiting.filter((w) => w.match(change))) {
      waiting.splice(waiting.indexOf(w), 1);
      w.resolve(change);
    }
  });
  const disconnected = new Promise<string>((resolve) => socket.on('disconnect', resolve));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  listeners.push(socket);
  return {
    socket,
    events,
    disconnected,
    next(match, from = 0) {
      const heard = events.slice(from).find(match);
      if (heard) return Promise.resolve(heard);
      return within(new Promise((resolve) => waiting.push({ match, resolve })), 'an event');
    },
  };
}

// The message the API refuses a connection with (connect_error)
export async function refusal(token: string | undefined): Promise<string> {
  const socket = open(token);
  try {
    return await within(
      new Promise<string>((resolve, reject) => {
        socket.once('connect_error', (err: Error) => resolve(err.message));
        socket.once('connect', () => reject(new Error('The API let the socket in')));
      }),
      'connect_error',
    );
  } finally {
    socket.close();
  }
}

const listeners: Socket[] = [];

// For afterEach: closes the sockets the test opened
export function closeAll(): void {
  for (const socket of listeners.splice(0)) socket.close();
}

export function within<T>(promise: Promise<T>, what: string, ms = WAIT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No ${what} within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// An access token signed with the test API's secret, as the API itself signs them (HS256,
// payload { sub, iat, exp }), with any lifetime: one that expires in a few seconds, or already has
export function signToken(userId: string, lifetimeSeconds: number, secret?: string): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({
    sub: userId,
    iat: now,
    exp: now + lifetimeSeconds,
  })}`;
  const key = secret ?? inject('testApi').env.JWT_ACCESS_SECRET;
  const signature = createHmac('sha256', key).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

// A test proves that a socket heard nothing (or only what it should) with a marker: after the
// requests, the listener's own second family changes, and the test waits for that event. One
// socket gets its events in the order the API sent them (through Redis too: one process
// publishes on one connection, another reads on one), and a request sends its events before it
// answers, so whatever the requests sent has arrived by the time the marker does. No waiting for
// a timeout. Not covered: what another process sends by itself after a signal (it sets the rooms
// once it has read the memberships), which cluster.test.ts waits for with until.
export interface Marker {
  token: string;
  familyId: string;
}

// A socket of the user, with the family its markers change. Two tabs of one person share one
// marker (pass the first tab's), so neither hears the other's marker before its own
export interface Ear {
  listener: Listener;
  marker: Marker;
}

export async function ear(
  user: TestUser,
  { marker, origin }: { marker?: Marker; origin?: string } = {},
): Promise<Ear> {
  if (!marker) {
    const family = expectStatus(
      await call<FamilyDetails>('POST', '/families', {
        token: user.token,
        body: { name: 'Marker family' },
      }),
      201,
    );
    marker = { token: user.token, familyId: family.id };
  }
  return { listener: await listen(user.token, origin), marker };
}

// Runs the action, then the markers, and returns what each socket heard in between
export async function heardDuring(action: () => Promise<unknown>, ...ears: Ear[]) {
  const starts = ears.map((e) => e.listener.events.length);
  await action();
  const markers = new Map(ears.map((e) => [e.marker.familyId, e.marker]));
  for (const marker of markers.values()) {
    expectStatus(
      await call('POST', `/families/${marker.familyId}/boards`, {
        token: marker.token,
        body: { name: 'Marker' },
      }),
      201,
    );
  }
  return Promise.all(
    ears.map(async ({ listener, marker }, i) => {
      const seen = await listener.next(
        (c) => c.familyId === marker.familyId && c.what === 'boards',
        starts[i],
      );
      return listener.events.slice(starts[i], listener.events.indexOf(seen));
    }),
  );
}
