import { describe, expect, it } from 'vitest';
import {
  boardSetup,
  call,
  createChild,
  expectStatus,
  newUser,
  PASSWORD,
  pinLogin,
  statusAndMessage,
  trustDevice,
  type Reply,
} from './helpers';

// Five failed logins per account in 15 minutes, then 429 with Retry-After until the window ends.
// Counted in Redis (database 1 for the tests, emptied before the run). Waiting out the window
// would take 15 minutes, so the tests check the counting, not the expiry

const LIMIT = 5;
const TOO_MANY = 'Too many attempts, try again in 15 minutes';

async function registered() {
  const user = newUser();
  expectStatus(await call('POST', '/auth/register', { body: user }), 201);
  return user;
}

function login(email: string, password: string) {
  return call('POST', '/auth/login', { body: { email, password } });
}

function expectLocked(reply: Reply<unknown>) {
  expect(statusAndMessage(reply as Reply<{ message?: string }>)).toEqual({
    status: 429,
    message: TOO_MANY,
  });
  const retryAfter = Number(reply.headers.get('Retry-After'));
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(15 * 60);
}

describe('logging in with a password', () => {
  it('stops after five failures, even for the right password', async () => {
    const user = await registered();
    for (let i = 1; i <= LIMIT; i++) {
      expect((await login(user.email, 'wrong-password')).status, `attempt ${i}`).toBe(401);
    }
    expectLocked(await login(user.email, 'wrong-password'));
    expectLocked(await login(user.email, PASSWORD));
  });

  it('counts an unknown email the same way, so the 429 reveals nobody', async () => {
    const { email } = newUser();
    for (let i = 1; i <= LIMIT; i++) {
      expect((await login(email, 'wrong-password')).status, `attempt ${i}`).toBe(401);
    }
    expectLocked(await login(email, 'wrong-password'));
  });

  it('forgets the failures after a successful login', async () => {
    const user = await registered();
    for (let i = 1; i < LIMIT; i++) await login(user.email, 'wrong-password');
    expectStatus(await login(user.email, PASSWORD), 200);
    for (let i = 1; i <= LIMIT; i++) {
      expect((await login(user.email, 'wrong-password')).status, `attempt ${i}`).toBe(401);
    }
  });

  it('lets exactly five of ten parallel attempts through to the password check', async () => {
    // Several accounts at once, so the requests really overlap on a busy machine
    const users = await Promise.all([registered(), registered(), registered()]);
    await Promise.all(
      users.map(async (user) => {
        const replies = await Promise.all(
          Array.from({ length: 10 }, () => login(user.email, 'wrong-password')),
        );
        const statuses = replies.map((r) => r.status).sort();
        expect(statuses).toEqual([...Array(LIMIT).fill(401), ...Array(LIMIT).fill(429)]);
      }),
    );
  });
});

describe('logging in with a PIN', () => {
  it('stops after five failures for that child only, until a parent sets a new PIN', async () => {
    const { parent, familyId } = await boardSetup();
    const masha = await createChild(parent.token, familyId, '1234', 'Masha');
    const anton = await createChild(parent.token, familyId, '5678', 'Anton');
    const device = await trustDevice(parent.token, familyId);

    for (let i = 1; i <= LIMIT; i++) {
      expect((await pinLogin(device, masha.userId, '0000')).status, `attempt ${i}`).toBe(401);
    }
    expectLocked(await pinLogin(device, masha.userId, '1234'));
    // Another child on the same device has a counter of its own
    expectStatus(await pinLogin(device, anton.userId, '5678'), 200);

    expectStatus(
      await call('PUT', `/families/${familyId}/children/${masha.userId}/pin`, {
        token: parent.token,
        body: { pin: '4321' },
      }),
      204,
    );
    expectStatus(await pinLogin(device, masha.userId, '4321'), 200);
  });

  it("doesn't count attempts from a device the family doesn't trust", async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId);
    const device = await trustDevice(parent.token, familyId);

    // A stranger without the device can't lock the child out
    for (let i = 1; i <= LIMIT * 2; i++) {
      expect((await pinLogin(undefined, child.userId, '0000')).status).toBe(401);
    }
    expectStatus(await pinLogin(device, child.userId, '1234'), 200);
  });

  it("doesn't count attempts from another family's device", async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId);
    const device = await trustDevice(parent.token, familyId);
    // Anyone can make a family and trust their own browser; the child's id is no secret
    const stranger = await boardSetup();
    const strangersDevice = await trustDevice(stranger.parent.token, stranger.familyId);

    for (let i = 1; i <= LIMIT * 2; i++) {
      expect(statusAndMessage(await pinLogin(strangersDevice, child.userId, '0000'))).toEqual({
        status: 401,
        message: 'Wrong PIN',
      });
    }
    expectStatus(await pinLogin(device, child.userId, '1234'), 200);
  });
});
