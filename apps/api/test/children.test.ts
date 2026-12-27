import { describe, expect, it } from 'vitest';
import type {
  AuthResponse,
  BoardDetails,
  CardInfo,
  CreatedInvite,
  DeviceInfo,
  FamilyDetails,
  PublicUser,
  TrustedDevice,
} from '@family/shared';
import {
  boardSetup,
  call,
  childSession,
  createChild,
  expectStatus,
  fieldErrors,
  joinFamily,
  pinLogin,
  register,
  statusAndMessage,
  trustDevice,
  type DeviceCookie,
} from './helpers';

// Child accounts: created by a parent, no email or password, a PIN; they log in on a device the
// family trusts. The limits on attempts are in login-limit.test.ts

const NOT_TRUSTED = 'This device is not trusted by a family: ask a parent to trust it';
const WRONG_PIN = 'Wrong PIN';

function devicePage(device?: DeviceCookie) {
  return call<TrustedDevice & { message?: string }>('GET', '/auth/device', { cookies: device });
}

function familyOf(token: string, familyId: string) {
  return call<FamilyDetails>('GET', `/families/${familyId}`, { token });
}

describe('a child account', () => {
  it('is created by a parent, without an email, and is a child of the family', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId, '1234', 'Masha');
    expect(child).toMatchObject({ name: 'Masha', email: null, role: 'child' });

    const family = expectStatus(await familyOf(parent.token, familyId), 200);
    expect(family.members.find((m) => m.userId === child.userId)).toEqual(child);
  });

  it('needs a name and a PIN of 4 to 6 digits', async () => {
    const { parent, familyId } = await boardSetup();
    const create = (body: unknown) =>
      call('POST', `/families/${familyId}/children`, { token: parent.token, body });
    const PIN = ['The PIN must be 4 to 6 digits'];

    for (const pin of ['123', '1234567', '12a4', ' 1234', '१२३४']) {
      expect(fieldErrors(await create({ name: 'Masha', pin })), pin).toEqual({
        status: 400,
        errors: { pin: PIN },
      });
    }
    expect(fieldErrors(await create({ name: ' ', pin: '1234' }))).toEqual({
      status: 400,
      errors: { name: ["Enter the child's name"] },
    });
    for (const pin of ['1234', '123456']) {
      expectStatus(await create({ name: 'Masha', pin }), 201);
    }
  });

  it('logs in with the PIN on a trusted device and works as a child', async () => {
    const { parent, familyId, boardId } = await boardSetup();
    const child = await createChild(parent.token, familyId, '4321');
    const device = await trustDevice(parent.token, familyId);

    const reply = await pinLogin(device, child.userId, '4321');
    const body = expectStatus(reply, 200);
    expect(body.user).toMatchObject({ id: child.userId, email: null });
    // A session like an adult's, and the device's cookie renewed
    expect(reply.cookies.refresh_token).toBeTruthy();
    expect(reply.cookies.family_device).toBe(device.family_device);
    const deviceCookie = reply.headers.getSetCookie().find((c) => c.startsWith('family_device='));
    for (const attribute of ['Path=/api/auth', 'HttpOnly', 'SameSite=Strict', 'Max-Age=31536000']) {
      expect(deviceCookie?.split('; ')).toContain(attribute);
    }

    const me = expectStatus(
      await call<PublicUser>('GET', '/auth/me', { token: body.accessToken }),
      200,
    );
    expect(me.email).toBeNull();
    expectStatus(await call('GET', `/boards/${boardId}`, { token: body.accessToken }), 200);

    // The session goes on with the refresh cookie, as for an adult
    const refreshed = await call<AuthResponse>('POST', '/auth/refresh', {
      cookies: { refresh_token: reply.cookies.refresh_token },
    });
    expect(expectStatus(refreshed, 200).user.id).toBe(child.userId);
  });

  it("gets the same 401 for a wrong PIN, a wrong profile and another family's child", async () => {
    const { parent, familyId } = await boardSetup();
    const other = await boardSetup();
    const child = await createChild(parent.token, familyId);
    const othersChild = await createChild(other.parent.token, other.familyId);
    const device = await trustDevice(parent.token, familyId);

    // An adult member has no PIN, so its id is as good as an unknown one
    for (const [userId, pin] of [
      [child.userId, '9999'],
      [othersChild.userId, '1234'],
      [parent.id, '1234'],
      ['00000000-0000-4000-8000-000000000000', '1234'],
    ]) {
      expect(statusAndMessage(await pinLogin(device, userId, pin)), userId).toEqual({
        status: 401,
        message: WRONG_PIN,
      });
    }
  });

  it('logs in only on a device the family trusts', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId);

    expect(statusAndMessage(await pinLogin(undefined, child.userId, '1234'))).toEqual({
      status: 401,
      message: NOT_TRUSTED,
    });
    const forged = { family_device: 'not-a-real-token' };
    expect(statusAndMessage(await pinLogin(forged, child.userId, '1234'))).toEqual({
      status: 401,
      message: NOT_TRUSTED,
    });
  });

  it('can only be a child, and does not leave, make or join other families', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId);
    const device = await trustDevice(parent.token, familyId);
    const { accessToken } = expectStatus(await pinLogin(device, child.userId, '1234'), 200);
    const member = `/families/${familyId}/members/${child.userId}`;

    for (const role of ['parent', 'guest']) {
      const reply = await call('PATCH', member, { token: parent.token, body: { role } });
      expect(statusAndMessage(reply), role).toEqual({
        status: 409,
        message: 'A child account can only have the child role',
      });
    }
    expectStatus(
      await call('PATCH', member, { token: parent.token, body: { role: 'child' } }),
      200,
    );

    const leave = await call('POST', `/families/${familyId}/leave`, { token: accessToken });
    expect(statusAndMessage(leave)).toEqual({
      status: 409,
      message: "A child account can't leave by itself: ask a parent to remove it",
    });

    // A family of its own would make it a parent, and removing it from this family would then
    // leave that one without a parent
    const own = await call('POST', '/families', { token: accessToken, body: { name: 'Mine' } });
    expect(statusAndMessage(own)).toEqual({
      status: 409,
      message: "A child account can't create families",
    });

    const otherParent = await register('Other parent');
    const otherFamily = expectStatus(
      await call<FamilyDetails>('POST', '/families', {
        token: otherParent.token,
        body: { name: 'Other' },
      }),
      201,
    );
    const invite = expectStatus(
      await call<CreatedInvite>('POST', `/families/${otherFamily.id}/invites`, {
        token: otherParent.token,
        body: { role: 'child', expiresInDays: 1 },
      }),
      201,
    );
    const accept = await call('POST', `/invites/${invite.token}/accept`, { token: accessToken });
    expect(statusAndMessage(accept)).toEqual({
      status: 409,
      message: "A child account can't join other families",
    });
    // The invite stays unused for someone else
    const adult = await register('Adult');
    expectStatus(
      await call('POST', `/invites/${invite.token}/accept`, { token: adult.token }),
      200,
    );
  });

  it('is deleted when a parent removes it; its cards stay', async () => {
    const { parent, familyId, boardId, columnId } = await boardSetup();
    const child = await createChild(parent.token, familyId);
    const device = await trustDevice(parent.token, familyId);
    const login = await pinLogin(device, child.userId, '1234');
    const { accessToken } = expectStatus(login, 200);
    const card = expectStatus(
      await call<CardInfo>('POST', `/columns/${columnId}/cards`, {
        token: accessToken,
        body: { title: "Child's card", assigneeId: child.userId },
      }),
      201,
    );

    expectStatus(
      await call('DELETE', `/families/${familyId}/members/${child.userId}`, {
        token: parent.token,
      }),
      204,
    );

    // The access token still passes the signature check, but the account is gone
    const gone = { status: 401, message: 'User not found' };
    expect(statusAndMessage(await call('GET', '/auth/me', { token: accessToken }))).toEqual(gone);
    // Routes that would insert a row pointing to the account answer the same, not a 500
    const create = await call('POST', '/families', { token: accessToken, body: { name: 'X' } });
    expect(statusAndMessage(create)).toEqual(gone);
    const invite = expectStatus(
      await call<CreatedInvite>('POST', `/families/${familyId}/invites`, {
        token: parent.token,
        body: { role: 'guest', expiresInDays: 1 },
      }),
      201,
    );
    const accept = await call('POST', `/invites/${invite.token}/accept`, { token: accessToken });
    expect(statusAndMessage(accept)).toEqual(gone);
    const refresh = await call('POST', '/auth/refresh', {
      cookies: { refresh_token: login.cookies.refresh_token },
    });
    expect(refresh.status).toBe(401);
    expect(statusAndMessage(await pinLogin(device, child.userId, '1234'))).toEqual({
      status: 401,
      message: WRONG_PIN,
    });
    expect(expectStatus(await devicePage(device), 200).profiles).toEqual([]);

    const board = expectStatus(
      await call<BoardDetails>('GET', `/boards/${boardId}`, { token: parent.token }),
      200,
    );
    const kept = board.columns.flatMap((c) => c.cards).find((c) => c.id === card.id);
    expect(kept).toMatchObject({ createdBy: null, assigneeId: null });
  });
});

describe('a new PIN', () => {
  it('replaces the old one and logs the child out', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId, '1111');
    const device = await trustDevice(parent.token, familyId);
    const login = await pinLogin(device, child.userId, '1111');
    expectStatus(login, 200);

    expectStatus(
      await call('PUT', `/families/${familyId}/children/${child.userId}/pin`, {
        token: parent.token,
        body: { pin: '222222' },
      }),
      204,
    );

    expect(statusAndMessage(await pinLogin(device, child.userId, '1111'))).toEqual({
      status: 401,
      message: WRONG_PIN,
    });
    expectStatus(await pinLogin(device, child.userId, '222222'), 200);
    const refresh = await call('POST', '/auth/refresh', {
      cookies: { refresh_token: login.cookies.refresh_token },
    });
    expect(refresh.status).toBe(401);
  });

  // A device the new PIN locked out comes back later with its old cookie. Reusing a revoked
  // token more than 10 s after its revocation counts as theft and logs the account out
  // everywhere, so the new PIN deletes the old tokens instead: the old cookie is just unknown.
  // The test has to wait past that window
  it('does not let a locked-out device end the new session later', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId, '1111');
    const device = await trustDevice(parent.token, familyId);
    const oldLogin = await pinLogin(device, child.userId, '1111');
    expectStatus(oldLogin, 200);

    expectStatus(
      await call('PUT', `/families/${familyId}/children/${child.userId}/pin`, {
        token: parent.token,
        body: { pin: '222222' },
      }),
      204,
    );
    const fresh = await pinLogin(device, child.userId, '222222');
    expectStatus(fresh, 200);

    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const stale = await call('POST', '/auth/refresh', {
      cookies: { refresh_token: oldLogin.cookies.refresh_token },
    });
    expect(stale.status).toBe(401);
    const stillIn = await call('POST', '/auth/refresh', {
      cookies: { refresh_token: fresh.cookies.refresh_token },
    });
    expect(stillIn.status).toBe(200);
  }, 30_000);

  it('is only for child accounts of the family', async () => {
    const { parent, familyId } = await boardSetup();
    const adultChild = await joinFamily(parent.token, familyId, 'child');
    const setPin = (userId: string, pin = '1234') =>
      call('PUT', `/families/${familyId}/children/${userId}/pin`, {
        token: parent.token,
        body: { pin },
      });

    expect(statusAndMessage(await setPin(adultChild.id))).toEqual({
      status: 409,
      message: 'This member logs in with a password, not a PIN',
    });
    const other = await boardSetup();
    const othersChild = await createChild(other.parent.token, other.familyId);
    expect(statusAndMessage(await setPin(othersChild.userId))).toEqual({
      status: 404,
      message: 'Member not found',
    });
    expect(fieldErrors(await setPin(othersChild.userId, '12'))).toEqual({
      status: 400,
      errors: { pin: ['The PIN must be 4 to 6 digits'] },
    });
  });
});

describe('a trusted device', () => {
  it("shows the family's child accounts by name, not its adults", async () => {
    const { parent, familyId } = await boardSetup();
    await joinFamily(parent.token, familyId, 'child');
    const masha = await createChild(parent.token, familyId, '1234', 'Masha');
    const anton = await createChild(parent.token, familyId, '1234', 'Anton');
    const device = await trustDevice(parent.token, familyId);

    expect(expectStatus(await devicePage(device), 200)).toEqual({
      familyName: 'Test family',
      profiles: [
        { userId: anton.userId, name: 'Anton' },
        { userId: masha.userId, name: 'Masha' },
      ],
    });
  });

  it('is unknown without the cookie or with a forged one', async () => {
    for (const device of [undefined, { family_device: 'forged' }]) {
      expect(statusAndMessage(await devicePage(device))).toEqual({
        status: 404,
        message: NOT_TRUSTED,
      });
    }
  });

  it('is listed for parents and stops working once revoked', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId);
    const device = await trustDevice(parent.token, familyId);
    const list = () =>
      call<DeviceInfo[]>('GET', `/families/${familyId}/devices`, { token: parent.token });

    const [listed] = expectStatus(await list(), 200);
    expect(listed).toMatchObject({ name: 'Kitchen tablet', createdByName: 'Parent' });

    const revoke = (deviceId: string, inFamily = familyId, token = parent.token) =>
      call('DELETE', `/families/${inFamily}/devices/${deviceId}`, { token });
    // Another family's parent can't revoke it through their own family
    const other = await boardSetup();
    expect(statusAndMessage(await revoke(listed.id, other.familyId, other.parent.token))).toEqual({
      status: 404,
      message: 'Device not found',
    });

    expectStatus(await revoke(listed.id), 204);
    expect(expectStatus(await list(), 200)).toEqual([]);
    expect(statusAndMessage(await revoke(listed.id))).toEqual({
      status: 404,
      message: 'Device not found',
    });
    expect(statusAndMessage(await pinLogin(device, child.userId, '1234'))).toEqual({
      status: 401,
      message: NOT_TRUSTED,
    });
    expect((await devicePage(device)).status).toBe(404);
  });

  it('stops working when the parent who trusted it stops being one', async () => {
    const { parent, familyId } = await boardSetup();
    const child = await createChild(parent.token, familyId);
    // Three more parents: one is demoted, one is removed, one leaves; each trusted a browser
    const demoted = await joinFamily(parent.token, familyId, 'parent');
    const removed = await joinFamily(parent.token, familyId, 'parent');
    const leaving = await joinFamily(parent.token, familyId, 'parent');
    const demotedDevice = await trustDevice(demoted.token, familyId);
    const removedDevice = await trustDevice(removed.token, familyId);
    const leavingDevice = await trustDevice(leaving.token, familyId);
    const keptDevice = await trustDevice(parent.token, familyId);

    expectStatus(
      await call('PATCH', `/families/${familyId}/members/${demoted.id}`, {
        token: parent.token,
        body: { role: 'guest' },
      }),
      200,
    );
    expectStatus(
      await call('DELETE', `/families/${familyId}/members/${removed.id}`, { token: parent.token }),
      204,
    );
    expectStatus(await call('POST', `/families/${familyId}/leave`, { token: leaving.token }), 204);

    for (const device of [demotedDevice, removedDevice, leavingDevice]) {
      expect(statusAndMessage(await pinLogin(device, child.userId, '1234'))).toEqual({
        status: 401,
        message: NOT_TRUSTED,
      });
      expect((await devicePage(device)).status).toBe(404);
    }
    // The devices other parents trusted keep working
    expectStatus(await pinLogin(keptDevice, child.userId, '1234'), 200);
    const listed = expectStatus(
      await call<DeviceInfo[]>('GET', `/families/${familyId}/devices`, { token: parent.token }),
      200,
    );
    expect(listed.map((d) => d.createdByName)).toEqual(['Parent']);
  });

  it('gets its cookie only from a parent, with a name', async () => {
    const { parent, familyId } = await boardSetup();
    const reply = await call('POST', `/families/${familyId}/devices`, {
      token: parent.token,
      body: { name: '' },
    });
    expect(fieldErrors(reply).status).toBe(400);
    expect(reply.cookies.family_device).toBeUndefined();
  });
});

describe('removing a child account', () => {
  // A removal and the child's session refresh at the same moment. Both touch the account's
  // users row and its refresh token rows; in the wrong order they deadlocked and one answered
  // 500. Several families at once, so the requests really overlap
  it('while the child refreshes its session: never a 500', async () => {
    const ROUNDS = 8;
    await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const { parent, familyId } = await boardSetup();
        const child = await createChild(parent.token, familyId);
        const device = await trustDevice(parent.token, familyId);
        const login = await pinLogin(device, child.userId, '1234');
        expectStatus(login, 200);

        const [removed, refreshed] = await Promise.all([
          call('DELETE', `/families/${familyId}/members/${child.userId}`, {
            token: parent.token,
          }),
          call('POST', '/auth/refresh', {
            cookies: { refresh_token: login.cookies.refresh_token },
          }),
        ]);
        expect(removed.status).toBe(204);
        // Either order is correct: refreshed just before the removal, or too late
        expect([200, 401]).toContain(refreshed.status);
        // Whatever the order, the account and every session of it are gone
        if (refreshed.status === 200) {
          const again = await call('POST', '/auth/refresh', {
            cookies: { refresh_token: refreshed.cookies.refresh_token },
          });
          expect(again.status).toBe(401);
        }
      }),
    );
  });

  // The child's request passed the access check just before the removal and inserts its card
  // just after it: the card's created_by points to a deleted user
  it('while the child creates a card: never a 500', async () => {
    const ROUNDS = 8;
    await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const { parent, familyId, columnId } = await boardSetup();
        const child = await childSession(parent.token, familyId);

        const [removed, created] = await Promise.all([
          call('DELETE', `/families/${familyId}/members/${child.id}`, { token: parent.token }),
          call('POST', `/columns/${columnId}/cards`, {
            token: child.token,
            body: { title: 'Feed the cat' },
          }),
        ]);
        expect(removed.status).toBe(204);
        // Created just before the removal, refused by the access check (no longer a member:
        // the column is not found), or refused at the insert (the account is gone)
        expect([201, 404, 401]).toContain(created.status);
      }),
    );
  });
});

describe('a new PIN set while the child logs in or refreshes', () => {
  // The parent sets a new PIN to lock a device out. At the same moment the child refreshes its
  // session and logs in again with the old PIN. Whatever the order, no session started with
  // the old PIN may outlive the new one: before the fix, the new PIN's "revoke every token"
  // missed a token that a refresh in flight inserted just after it
  it('leaves no working session of the old PIN', async () => {
    const ROUNDS = 8;
    await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const { parent, familyId } = await boardSetup();
        const child = await createChild(parent.token, familyId);
        const device = await trustDevice(parent.token, familyId);
        const first = await pinLogin(device, child.userId, '1234');
        expectStatus(first, 200);

        const [changed, refreshed, again] = await Promise.all([
          call('PUT', `/families/${familyId}/children/${child.userId}/pin`, {
            token: parent.token,
            body: { pin: '5678' },
          }),
          call('POST', '/auth/refresh', {
            cookies: { refresh_token: first.cookies.refresh_token },
          }),
          pinLogin(device, child.userId, '1234'),
        ]);
        expect(changed.status).toBe(204);
        expect([200, 401]).toContain(refreshed.status);
        expect([200, 401]).toContain(again.status);

        // Every session the race gave out is dead now
        for (const reply of [refreshed, again]) {
          if (reply.status !== 200) continue;
          const next = await call('POST', '/auth/refresh', {
            cookies: { refresh_token: reply.cookies.refresh_token },
          });
          expect(next.status).toBe(401);
        }
        // And the new PIN works
        expectStatus(await pinLogin(device, child.userId, '5678'), 200);
      }),
    );
  });
});
