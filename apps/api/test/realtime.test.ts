import { afterEach, describe, expect, it } from 'vitest';
import type {
  CreatedInvite,
  DeviceInfo,
  FamilyChange,
  FamilyDetails,
  FamilyMemberInfo,
} from '@family/shared';
import {
  boardSetup,
  call,
  childSession,
  expectStatus,
  joinFamily,
  register,
  type Reply,
  type TestUser,
} from './helpers';
import { closeAll, listen, refusal, signToken, within, type Listener } from './sockets';

// Socket.IO: who hears which change. A test proves that a socket heard nothing (or only what
// it should) with a marker: after the requests, the listener's own second family changes, and
// the test waits for that event. One socket gets its events in the order the API sent them, and
// a request sends its events before it answers, so whatever the requests sent has arrived by
// the time the marker does. No waiting for a timeout.

afterEach(closeAll);

interface Marker {
  token: string;
  familyId: string;
}

// A socket of the user, with the family its markers change. Two tabs of one person share one
// marker (pass the first tab's), so neither hears the other's marker before its own
interface Ear {
  listener: Listener;
  marker: Marker;
}

async function ear(user: TestUser, marker?: Marker): Promise<Ear> {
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
  return { listener: await listen(user.token), marker };
}

// Runs the action, then the markers, and returns what each socket heard in between
async function heardDuring(action: () => Promise<unknown>, ...ears: Ear[]) {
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

const boardChanged = (familyId: string, boardId: string): FamilyChange => ({
  familyId,
  what: 'board',
  boardId,
});

describe('connecting', () => {
  it('lets a socket in with the access token of a login', async () => {
    const user = await register();
    const { socket } = await listen(user.token);
    expect(socket.connected).toBe(true);
  });

  it('refuses a socket without a token, with a forged one and with an expired one', async () => {
    const user = await register();
    expect(await refusal(undefined)).toBe('Access token required');
    expect(await refusal('not-a-token')).toBe('Access token is invalid or expired');
    // Signed with another secret
    expect(await refusal(signToken(user.id, 60, 'not-the-secret'))).toBe(
      'Access token is invalid or expired',
    );
    // Expired 10 seconds ago
    expect(await refusal(signToken(user.id, -10))).toBe('Access token is invalid or expired');
  });

  it('disconnects a socket when its access token expires', async () => {
    const user = await register();
    const started = Date.now();
    // exp is in whole seconds: the token expires between 2 and 3 seconds from now, which leaves
    // a slow machine 2 seconds to connect before the token is refused instead
    const { disconnected } = await listen(signToken(user.id, 3));
    expect(await within(disconnected, 'disconnect')).toBe('io server disconnect');
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
  });
});

describe('who hears a change', () => {
  it("the family's members hear it; members of other families don't", async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const member = await ear(guest);
    const stranger = await ear(await register('Outsider'));

    const [heardByMember, heardByStranger] = await heardDuring(
      () =>
        call('POST', `/columns/${family.columnId}/cards`, {
          token: family.parent.token,
          body: { title: 'Feed the cat' },
        }),
      member,
      stranger,
    );
    expect(heardByMember).toEqual([boardChanged(family.familyId, family.boardId)]);
    expect(heardByStranger).toEqual([]);
  });

  it("the tab that made the change doesn't hear it; the same person's other tab does", async () => {
    const family = await boardSetup();
    const tab = await ear(family.parent);
    const otherTab = await ear(family.parent, tab.marker);

    const [heardByTab, heardByOtherTab] = await heardDuring(
      () =>
        call('POST', `/columns/${family.columnId}/cards`, {
          token: family.parent.token,
          body: { title: 'Feed the cat' },
          socketId: tab.listener.socket.id,
        }),
      tab,
      otherTab,
    );
    expect(heardByTab).toEqual([]);
    expect(heardByOtherTab).toEqual([boardChanged(family.familyId, family.boardId)]);
  });

  it('a request that fails sends nothing, and neither does a read', async () => {
    const family = await boardSetup();
    const parent = await ear(family.parent);
    const token = family.parent.token;
    const [heard] = await heardDuring(async () => {
      // 400: an empty title
      expectStatus(
        await call('PATCH', `/cards/${family.cardId}`, { token, body: { version: 1, title: '' } }),
        400,
      );
      // 409: a column with a card can't be deleted
      expectStatus(await call('DELETE', `/columns/${family.columnId}`, { token }), 409);
      // 409: an edit made on another version than the card has
      expectStatus(
        await call('PATCH', `/cards/${family.cardId}`, { token, body: { version: 2, title: 'x' } }),
        409,
      );
      expectStatus(await call('GET', `/boards/${family.boardId}`, { token }), 200);
    }, parent);
    expect(heard).toEqual([]);
  });
});

describe('every route that changes something tells the family', () => {
  it('with the change it made', async () => {
    const family = await boardSetup();
    const { familyId, boardId } = family;
    const token = family.parent.token;
    // A guest hears everything a parent does: the events don't depend on the role
    const listener = await ear(await joinFamily(token, familyId, 'guest'));
    const board = (id = boardId) => boardChanged(familyId, id);
    const only = (what: Exclude<FamilyChange['what'], 'board'>): FamilyChange => ({
      familyId,
      what,
    });

    // One request, its status, and what the listener must have heard from it
    async function step<T>(
      request: () => Promise<Reply<T>>,
      status: number,
      expected: FamilyChange[],
    ): Promise<T> {
      let reply: Reply<T> | undefined;
      const [heard] = await heardDuring(async () => {
        reply = await request();
      }, listener);
      const body = expectStatus(reply!, status);
      expect(heard).toEqual(expected);
      return body;
    }
    const send = <T>(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
      call<T>(method, path, { token, body });

    // Boards
    const garden = await step(
      () => send<{ id: string }>('POST', `/families/${familyId}/boards`, { name: 'Garden' }),
      201,
      [only('boards')],
    );
    await step(() => send('PATCH', `/boards/${garden.id}`, { name: 'Yard' }), 200, [
      board(garden.id),
      only('boards'),
    ]);

    // Columns
    const column = await step(
      () => send<{ id: string }>('POST', `/boards/${boardId}/columns`, { name: 'Later' }),
      201,
      [board()],
    );
    await step(() => send('PATCH', `/columns/${column.id}`, { name: 'Someday' }), 200, [board()]);
    await step(() => send('POST', `/columns/${column.id}/move`, { afterColumnId: null }), 200, [
      board(),
    ]);

    // Cards
    const card = await step(
      () => send<{ id: string }>('POST', `/columns/${family.columnId}/cards`, { title: 'Dust' }),
      201,
      [board()],
    );
    await step(
      () => send('PATCH', `/cards/${card.id}`, { version: 1, title: 'Dust the shelves' }),
      200,
      [board()],
    );
    await step(
      () => send('POST', `/cards/${card.id}/move`, { columnId: column.id, afterCardId: null }),
      200,
      [board()],
    );
    await step(() => send('DELETE', `/cards/${card.id}`), 204, [board()]);
    await step(() => send('DELETE', `/columns/${column.id}`), 204, [board()]);

    // Invites and devices
    const invite = await step(
      () =>
        send<CreatedInvite>('POST', `/families/${familyId}/invites`, {
          role: 'guest',
          expiresInDays: 1,
        }),
      201,
      [only('invites')],
    );
    await step(() => send('DELETE', `/families/${familyId}/invites/${invite.id}`), 204, [
      only('invites'),
    ]);
    const device = await step(
      () => send<DeviceInfo>('POST', `/families/${familyId}/devices`, { name: 'Tablet' }),
      201,
      [only('devices')],
    );
    await step(() => send('DELETE', `/families/${familyId}/devices/${device.id}`), 204, [
      only('devices'),
    ]);

    // Members: a child account, a new PIN (nothing anyone sees changes), a new member through
    // an invite, a role change, leaving, removing
    const child = await step(
      () =>
        send<FamilyMemberInfo>('POST', `/families/${familyId}/children`, {
          name: 'Kiddo',
          pin: '1234',
        }),
      201,
      [only('members')],
    );
    await step(
      () => send('PUT', `/families/${familyId}/children/${child.userId}/pin`, { pin: '5678' }),
      204,
      [],
    );
    const nextInvite = await step(
      () =>
        send<CreatedInvite>('POST', `/families/${familyId}/invites`, {
          role: 'child',
          expiresInDays: 1,
        }),
      201,
      [only('invites')],
    );
    const newcomer = await register('Newcomer');
    await step(
      () => call('POST', `/invites/${nextInvite.token}/accept`, { token: newcomer.token }),
      200,
      [only('members'), only('invites')],
    );
    await step(
      () => send('PATCH', `/families/${familyId}/members/${newcomer.id}`, { role: 'guest' }),
      200,
      [only('members')],
    );
    await step(() => call('POST', `/families/${familyId}/leave`, { token: newcomer.token }), 204, [
      only('members'),
    ]);
    await step(() => send('DELETE', `/families/${familyId}/members/${child.userId}`), 204, [
      only('members'),
    ]);

    // Deleting a board: its screen and the list
    await step(() => send('DELETE', `/boards/${garden.id}`), 204, [
      board(garden.id),
      only('boards'),
    ]);
  });
});

describe('who is in the family room', () => {
  it("a family's creator hears it from the start, in every tab", async () => {
    const user = await register();
    const tab = await ear(user);
    const otherTab = await ear(user, tab.marker);
    let familyId = '';
    const [heardByTab, heardByOtherTab] = await heardDuring(
      async () => {
        const family = expectStatus(
          await call<FamilyDetails>('POST', '/families', {
            token: user.token,
            body: { name: 'New family' },
            socketId: tab.listener.socket.id,
          }),
          201,
        );
        familyId = family.id;
      },
      tab,
      otherTab,
    );
    expect(heardByTab).toEqual([]);
    expect(heardByOtherTab).toEqual([{ familyId, what: 'members' }]);

    const [heardLater] = await heardDuring(
      () =>
        call('POST', `/families/${familyId}/boards`, { token: user.token, body: { name: 'B' } }),
      tab,
    );
    expect(heardLater).toEqual([{ familyId, what: 'boards' }]);
  });

  it('a person who accepts an invite hears the family from then on', async () => {
    const family = await boardSetup();
    const invite = expectStatus(
      await call<CreatedInvite>('POST', `/families/${family.familyId}/invites`, {
        token: family.parent.token,
        body: { role: 'guest', expiresInDays: 1 },
      }),
      201,
    );
    // Connected before joining: the API adds the socket to the family's room
    const newcomer = await register('Newcomer');
    const listener = await ear(newcomer);
    const [heardWhileJoining] = await heardDuring(
      () => call('POST', `/invites/${invite.token}/accept`, { token: newcomer.token }),
      listener,
    );
    expect(heardWhileJoining).toEqual([
      { familyId: family.familyId, what: 'members' },
      { familyId: family.familyId, what: 'invites' },
    ]);

    const [heardLater] = await heardDuring(
      () =>
        call('POST', `/columns/${family.columnId}/cards`, {
          token: family.parent.token,
          body: { title: 'Feed the cat' },
        }),
      listener,
    );
    expect(heardLater).toEqual([boardChanged(family.familyId, family.boardId)]);
  });

  it('a removed member hears the removal, then nothing of the family', async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const removed = await ear(guest);
    const parent = await ear(family.parent);
    const members = { familyId: family.familyId, what: 'members' };

    const [heardByRemoved, heardByParent] = await heardDuring(
      () =>
        call('DELETE', `/families/${family.familyId}/members/${guest.id}`, {
          token: family.parent.token,
        }),
      removed,
      parent,
    );
    expect(heardByRemoved).toEqual([members]);
    expect(heardByParent).toEqual([members]);

    const [heardLater] = await heardDuring(
      () =>
        call('POST', `/columns/${family.columnId}/cards`, {
          token: family.parent.token,
          body: { title: 'Feed the cat' },
        }),
      removed,
    );
    expect(heardLater).toEqual([]);
  });

  it('a member who leaves hears it, then nothing of the family', async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const leaving = await ear(guest);
    const parent = await ear(family.parent);
    const members = { familyId: family.familyId, what: 'members' };

    const [heardByLeaving, heardByParent] = await heardDuring(
      () => call('POST', `/families/${family.familyId}/leave`, { token: guest.token }),
      leaving,
      parent,
    );
    expect(heardByLeaving).toEqual([members]);
    expect(heardByParent).toEqual([members]);

    const [heardLater] = await heardDuring(
      () =>
        call('POST', `/columns/${family.columnId}/cards`, {
          token: family.parent.token,
          body: { title: 'Feed the cat' },
        }),
      leaving,
    );
    expect(heardLater).toEqual([]);
  });

  it("the tab that leaves doesn't hear it; the same person's other tab does", async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const tab = await ear(guest);
    const otherTab = await ear(guest, tab.marker);

    const [heardByTab, heardByOtherTab] = await heardDuring(
      () =>
        call('POST', `/families/${family.familyId}/leave`, {
          token: guest.token,
          socketId: tab.listener.socket.id,
        }),
      tab,
      otherTab,
    );
    expect(heardByTab).toEqual([]);
    expect(heardByOtherTab).toEqual([{ familyId: family.familyId, what: 'members' }]);
  });
});

describe('sessions that end', () => {
  it("a new PIN disconnects the child's sockets, and so does removing the child", async () => {
    const family = await boardSetup();
    const child = await childSession(family.parent.token, family.familyId);

    const first = await listen(child.token);
    expectStatus(
      await call('PUT', `/families/${family.familyId}/children/${child.id}/pin`, {
        token: family.parent.token,
        body: { pin: '5678' },
      }),
      204,
    );
    expect(await within(first.disconnected, 'disconnect')).toBe('io server disconnect');

    // The access token lives on for up to 15 minutes (it can't be revoked), so a socket can
    // connect again; removing the child deletes the account and disconnects it for good
    const second = await listen(child.token);
    expectStatus(
      await call('DELETE', `/families/${family.familyId}/members/${child.id}`, {
        token: family.parent.token,
      }),
      204,
    );
    expect(await within(second.disconnected, 'disconnect')).toBe('io server disconnect');
  });
});
