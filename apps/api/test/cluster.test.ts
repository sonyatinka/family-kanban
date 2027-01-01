import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import type { CreatedInvite, FamilyChange } from '@family/shared';
import {
  boardSetup,
  call,
  childSession,
  expectStatus,
  joinFamily,
  register,
  type TestUser,
} from './helpers';
import { closeAll, ear, heardDuring, listen, within, type Ear } from './sockets';

// Several API processes are one Socket.IO server through Redis. The shared test API is process
// A; this file starts process B on a port of its own, against the same databases, and the tests
// connect sockets to B while the requests go to A. Its output goes to test-results/api-3004.log.
const PORT = 3004;
const B = `http://localhost:${PORT}`;
const STARTUP_MS = 30_000;
// How many times a check is repeated, and how long it waits in between: B sets a socket's rooms
// once it has read the memberships, a moment after the request that changed them has answered
const ROUNDS = 20;
const PAUSE_MS = 100;
// How long the stopped API may take to shut down before it is killed outright
const STOP_MS = 5_000;

let api: ChildProcess | undefined;
let log: WriteStream | undefined;

beforeAll(async () => {
  // A server left on the port by an interrupted run would be tested instead of this one
  if (await answers()) throw new Error(`Port ${PORT} is taken: stop the server running there`);
  const { main, env } = inject('testApi');
  const root = path.dirname(path.dirname(main)); // apps/api, where the API finds the root .env
  await mkdir(path.join(root, 'test-results'), { recursive: true });
  log = createWriteStream(path.join(root, 'test-results', `api-${PORT}.log`));
  const child = spawn(process.execPath, ['--enable-source-maps', main], {
    cwd: root,
    env: { ...process.env, ...env, PORT: String(PORT), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // end: false, or the stream that ends first closes the file under the other one (see
  // global-setup.ts); afterAll closes it
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  api = child;
  await waitUntilUp(child);
  // /health answers before B's subscription in Redis is sure to be made: wait until a socket on B
  // hears a change made through A
  const family = await boardSetup();
  const parent = await ear(family.parent, { origin: B });
  await until('B hears what A sends', async () => {
    try {
      const [heard] = await heardDuring(() => renameBoard(family), parent);
      return heard.some((c) => c.familyId === family.familyId);
    } catch {
      // The marker never came: B wasn't subscribed yet
      return false;
    }
  });
  closeAll();
}, STARTUP_MS + 10_000);

afterEach(closeAll);

// A graceful stop first; if the API hangs in its shutdown, a kill that can't be ignored, so it
// never stays on the port (as in environment.test.ts)
afterAll(async () => {
  const child = api;
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'close');
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
    await done;
    clearTimeout(timer);
  }
  if (log) {
    log.end();
    await once(log, 'finish');
  }
});

async function answers(): Promise<boolean> {
  try {
    await fetch(`${B}/api/health`);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilUp(child: ChildProcess) {
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`API ${PORT} exited at startup, see its log`);
    if (await answers()) return;
    await pause();
  }
  throw new Error(`API ${PORT} didn't answer within ${STARTUP_MS} ms`);
}

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS));

// Repeats the check until it holds: what is tested is that the rooms end up right
async function until(what: string, check: () => Promise<boolean>) {
  for (let round = 0; round < ROUNDS; round++) {
    if (await check()) return;
    await pause();
  }
  throw new Error(`Not after ${ROUNDS} tries: ${what}`);
}

type Family = Awaited<ReturnType<typeof boardSetup>>;

function renameBoard(family: Family, socketId?: string) {
  return call('PATCH', `/boards/${family.boardId}`, {
    token: family.parent.token,
    body: { name: 'Renamed' },
    socketId,
  }).then((reply) => expectStatus(reply, 200));
}

async function invite(family: Family): Promise<string> {
  const created = expectStatus(
    await call<CreatedInvite>('POST', `/families/${family.familyId}/invites`, {
      token: family.parent.token,
      body: { role: 'guest', expiresInDays: 1 },
    }),
    201,
  );
  return created.token;
}

async function accept(token: string, user: TestUser) {
  expectStatus(await call('POST', `/invites/${token}/accept`, { token: user.token }), 200);
}

// base: the process the request goes to (A unless given)
async function remove(family: Family, user: TestUser, base?: string) {
  expectStatus(
    await call('DELETE', `/families/${family.familyId}/members/${user.id}`, {
      token: family.parent.token,
      base,
    }),
    204,
  );
}

// What the socket hears of the family while the family changes (and then its marker)
async function hearsFamily(family: Family, listener: Ear): Promise<FamilyChange[]> {
  const [heard] = await heardDuring(() => renameBoard(family), listener);
  return heard.filter((c) => c.familyId === family.familyId);
}

describe('several API processes', () => {
  it('a change made through one process reaches the sockets of another, but not the tab that made it', async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const member = await ear(guest, { origin: B });
    const tab = await ear(family.parent, { origin: B });
    const [memberHeard, tabHeard] = await heardDuring(
      () => renameBoard(family, tab.listener.socket.id),
      member,
      tab,
    );
    expect(memberHeard).toContainEqual({
      familyId: family.familyId,
      what: 'board',
      boardId: family.boardId,
    });
    expect(tabHeard).toEqual([]);
  });

  it('a person who joins through one process starts hearing the family on another', async () => {
    const family = await boardSetup();
    const user = await register('Newcomer');
    const listener = await ear(user, { origin: B });
    await accept(await invite(family), user);
    await until('the socket on B hears the family', async () => {
      return (await hearsFamily(family, listener)).length > 0;
    });
  });

  it('a person removed through one process stops hearing the family on another', async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const listener = await ear(guest, { origin: B });
    expect(await hearsFamily(family, listener)).not.toEqual([]);
    await remove(family, guest);
    await until('the socket on B no longer hears the family', async () => {
      return (await hearsFamily(family, listener)).length === 0;
    });
  });

  // The removal goes through B and the invite is accepted through A, where the socket is: A joins
  // the room at once, and B's signal about the removal may arrive after that. A reads the
  // memberships instead of replaying the removal, so the socket ends up in the room either way.
  // The reordering depends on timing: the test states the contract
  it('removed through one process and invited back through another: the socket hears the family', async () => {
    const family = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const listener = await ear(guest);
    const again = await invite(family);
    await remove(family, guest, `${B}/api`);
    await accept(again, guest);
    await until('the socket on A hears the family', async () => {
      return (await hearsFamily(family, listener)).length > 0;
    });
  });

  // When B has run its repair is not observable: one more round after the tab stopped hearing the
  // family gives it time, and the test states the contract. The same tab then joins another
  // family, and hears "members" about that one: only the family it left is silent
  it('the tab that left hears no "members" about it from another process; the other tabs do', async () => {
    const family = await boardSetup();
    const other = await boardSetup();
    const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
    const tab = await ear(guest, { origin: B });
    const otherTab = await ear(guest, { marker: tab.marker, origin: B });
    const from = tab.listener.events.length;
    const otherFrom = otherTab.listener.events.length;
    expectStatus(
      await call('POST', `/families/${family.familyId}/leave`, {
        token: guest.token,
        socketId: tab.listener.socket.id,
      }),
      204,
    );
    await until('the tab on B no longer hears the family', async () => {
      return (await hearsFamily(family, tab)).length === 0;
    });
    expect(await hearsFamily(family, tab)).toEqual([]);
    const members = { familyId: family.familyId, what: 'members' };
    expect(tab.listener.events.slice(from)).not.toContainEqual(members);
    await otherTab.listener.next(
      (c) => c.familyId === family.familyId && c.what === 'members',
      otherFrom,
    );
    await accept(await invite(other), guest);
    await tab.listener.next((c) => c.familyId === other.familyId && c.what === 'members', from);
  });

  it("a new PIN set through one process disconnects the child's socket on another", async () => {
    const family = await boardSetup();
    const child = await childSession(family.parent.token, family.familyId);
    const { disconnected } = await listen(child.token, B);
    expectStatus(
      await call('PUT', `/families/${family.familyId}/children/${child.id}/pin`, {
        token: family.parent.token,
        body: { pin: '5678' },
      }),
      204,
    );
    expect(await within(disconnected, 'disconnect')).toBe('io server disconnect');
  });
});
