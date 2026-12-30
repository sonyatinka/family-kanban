import { describe, expect, it } from 'vitest';
import type {
  BoardDetails,
  CardInfo,
  CreatedInvite,
  FamilyDetails,
  FamilyMemberInfo,
  FamilyRole,
  FamilySummary,
} from '@family/shared';
import {
  boardSetup,
  call,
  expectStatus,
  fieldErrors,
  joinFamily,
  register,
  statusAndMessage,
  type ErrorBody,
  type TestUser,
} from './helpers';

// Changing roles, removing members and leaving a family, with the rules that come with them:
// a family keeps a parent while anyone is in it, a person who is gone is no longer anyone's
// assignee, and a parent who stops being one loses their unused invites

const LAST_PARENT = {
  status: 409,
  message: 'A family needs a parent: make someone else a parent first',
};

type Family = Awaited<ReturnType<typeof boardSetup>>;

const memberUrl = (family: Family, user: TestUser) =>
  `/families/${family.familyId}/members/${user.id}`;

function setRole(family: Family, user: TestUser, role: FamilyRole, token = family.parent.token) {
  // The member on success, an error body otherwise
  return call<FamilyMemberInfo & ErrorBody>('PATCH', memberUrl(family, user), {
    token,
    body: { role },
  });
}

function leave(family: Family, user: TestUser) {
  return call('POST', `/families/${family.familyId}/leave`, { token: user.token });
}

// A parent removes the member; by default the family's first parent
function remove(family: Family, user: TestUser, by: TestUser = family.parent) {
  return call('DELETE', memberUrl(family, user), { token: by.token });
}

// The family's members by name → role, as a parent sees them
async function roles(family: Family, token = family.parent.token) {
  const details = expectStatus(
    await call<FamilyDetails>('GET', `/families/${family.familyId}`, { token }),
    200,
  );
  return Object.fromEntries(details.members.map((m) => [m.userId, m.role]));
}

async function familiesOf(user: TestUser): Promise<FamilySummary[]> {
  return expectStatus(await call<FamilySummary[]>('GET', '/families', { token: user.token }), 200);
}

async function addCard(token: string, columnId: string, assigneeId?: string): Promise<CardInfo> {
  return expectStatus(
    await call<CardInfo>('POST', `/columns/${columnId}/cards`, {
      token,
      body: { title: 'A task', assigneeId },
    }),
    201,
  );
}

async function card(token: string, family: Family, cardId: string): Promise<CardInfo> {
  const board = expectStatus(
    await call<BoardDetails>('GET', `/boards/${family.boardId}`, { token }),
    200,
  );
  const found = board.columns.flatMap((c) => c.cards).find((c) => c.id === cardId);
  if (!found) throw new Error(`card ${cardId} is not on the board`);
  return found;
}

async function invite(family: Family, token: string, role: FamilyRole = 'guest') {
  return expectStatus(
    await call<CreatedInvite>('POST', `/families/${family.familyId}/invites`, {
      token,
      body: { role, expiresInDays: 1 },
    }),
    201,
  );
}

async function accept(token: string, user: TestUser) {
  return call('POST', `/invites/${token}/accept`, { token: user.token });
}

describe('a parent', () => {
  it("changes a member's role, and the new role applies at once", async () => {
    const family = await boardSetup();
    const child = await joinFamily(family.parent.token, family.familyId, 'child');

    const promoted = expectStatus(await setRole(family, child, 'parent'), 200);
    expect(promoted).toMatchObject({ userId: child.id, name: child.name, role: 'parent' });
    const invites = `/families/${family.familyId}/invites`;
    // The new parent may manage invites now
    expectStatus(await call('GET', invites, { token: child.token }), 200);

    expectStatus(await setRole(family, child, 'guest'), 200);
    const denied = await call('GET', invites, { token: child.token });
    expect(statusAndMessage(denied)).toEqual({
      status: 403,
      message: 'Only parents can manage invites',
    });

    // The same role again changes nothing and is not an error
    expect(expectStatus(await setRole(family, child, 'guest'), 200).role).toBe('guest');
    expect(await roles(family)).toEqual({ [family.parent.id]: 'parent', [child.id]: 'guest' });
  });

  it('gets a 404 for someone who is not in the family, and a 400 for a bad id or role', async () => {
    const family = await boardSetup();
    const stranger = await register('Stranger');
    const token = family.parent.token;

    expect(statusAndMessage(await setRole(family, stranger, 'child'))).toEqual({
      status: 404,
      message: 'Member not found',
    });
    expect(statusAndMessage(await remove(family, stranger))).toEqual({
      status: 404,
      message: 'Member not found',
    });

    const badId = await call('DELETE', `/families/${family.familyId}/members/abc`, { token });
    expect(statusAndMessage(badId)).toEqual({ status: 400, message: 'Invalid user id' });
    const badRole = await call('PATCH', memberUrl(family, family.parent), {
      token,
      body: { role: 'admin' },
    });
    expect(fieldErrors(badRole)).toEqual({ status: 400, errors: { role: ['Choose a role'] } });
  });

  it('removes a member, who then loses the family and their assignments in it', async () => {
    const family = await boardSetup();
    const other = await boardSetup();
    const child = await joinFamily(family.parent.token, family.familyId, 'child');
    // The child is in a second family too: their card there must stay theirs
    const link = await invite(other, other.parent.token, 'child');
    expectStatus(await accept(link.token, child), 200);

    const assigned = await addCard(family.parent.token, family.columnId, child.id);
    const created = await addCard(child.token, family.columnId);
    const otherFamilysCard = await addCard(other.parent.token, other.columnId, child.id);

    expectStatus(await remove(family, child), 204);

    // The child no longer sees the family or its boards
    const gone = await call('GET', `/families/${family.familyId}`, { token: child.token });
    expect(statusAndMessage(gone)).toEqual({ status: 404, message: 'Family not found' });
    const board = await call('GET', `/boards/${family.boardId}`, { token: child.token });
    expect(statusAndMessage(board)).toEqual({ status: 404, message: 'Board not found' });

    // Their assignment is cleared (and the card counts as changed); the card they created
    // still says who created it
    const after = await card(family.parent.token, family, assigned.id);
    expect(after.assigneeId).toBeNull();
    expect(after.updatedAt > assigned.updatedAt).toBe(true);
    // A new version, like any change of the assignee
    expect(after.version).toBe(assigned.version + 1);
    expect((await card(family.parent.token, family, created.id)).createdBy).toBe(child.id);
    // Only this family's cards: the other family is untouched
    expect((await card(other.parent.token, other, otherFamilysCard.id)).assigneeId).toBe(child.id);

    // Assigning the card to them again is refused: they are not a member any more
    const reassign = await call('PATCH', `/cards/${assigned.id}`, {
      token: family.parent.token,
      body: { version: after.version, assigneeId: child.id },
    });
    expect(fieldErrors(reassign)).toEqual({
      status: 400,
      errors: { assigneeId: ['Choose a member of this family'] },
    });
  });
});

describe('a member', () => {
  it('leaves the family and loses their assignments in it', async () => {
    const family = await boardSetup();
    for (const role of ['child', 'guest', 'parent'] as const) {
      const member = await joinFamily(family.parent.token, family.familyId, role);
      const assigned = await addCard(family.parent.token, family.columnId, member.id);

      expectStatus(await leave(family, member), 204);

      expect(await familiesOf(member), role).toEqual([]);
      expect((await card(family.parent.token, family, assigned.id)).assigneeId, role).toBeNull();
    }
    expect(await roles(family)).toEqual({ [family.parent.id]: 'parent' });
  });
});

describe('the last parent', () => {
  it("can't leave, be removed or stop being a parent while others stay", async () => {
    const family = await boardSetup();
    const child = await joinFamily(family.parent.token, family.familyId, 'child');
    const { parent } = family;

    expect(statusAndMessage(await setRole(family, parent, 'child'))).toEqual(LAST_PARENT);
    expect(statusAndMessage(await leave(family, parent))).toEqual(LAST_PARENT);
    expect(statusAndMessage(await remove(family, parent))).toEqual(LAST_PARENT);
    expect(await roles(family)).toEqual({ [parent.id]: 'parent', [child.id]: 'child' });

    // With a second parent, the first one may step down and then leave
    expectStatus(await setRole(family, child, 'parent'), 200);
    expectStatus(await setRole(family, parent, 'guest'), 200);
    expectStatus(await leave(family, parent), 204);
    expect(await roles(family, child.token)).toEqual({ [child.id]: 'parent' });
  });

  it('leaving as the last member deletes the family with its boards and invites', async () => {
    const family = await boardSetup();
    const link = await invite(family, family.parent.token);

    expectStatus(await leave(family, family.parent), 204);

    expect(await familiesOf(family.parent)).toEqual([]);
    // The family's invite went with it
    const late = await accept(link.token, await register('Late'));
    expect(late.status).toBe(404);
  });
});

describe('invites of a parent who stops being one', () => {
  it('stop working; the invites of other parents keep working', async () => {
    const family = await boardSetup();
    const second = await joinFamily(family.parent.token, family.familyId, 'parent');
    const third = await joinFamily(family.parent.token, family.familyId, 'parent');
    const fromSecond = await invite(family, second.token, 'parent');
    const fromThird = await invite(family, third.token, 'parent');
    const fromFirst = await invite(family, family.parent.token);

    // One made a guest, the other removed
    expectStatus(await setRole(family, second, 'guest'), 200);
    expectStatus(await remove(family, third), 204);

    for (const link of [fromSecond, fromThird]) {
      const reply = await accept(link.token, await register('Newcomer'));
      expect(statusAndMessage(reply)).toEqual({
        status: 404,
        message: 'Invite not found or no longer valid',
      });
    }
    expectStatus(await accept(fromFirst.token, await register('Newcomer')), 200);
  });
});

// Requests that run at the same time. Each case is repeated in several families at once, so the
// requests really overlap inside the API and the database
const ROUNDS = 8;

describe('at the same time', () => {
  it('two parents stepping down leave the family with one parent', async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const family = await boardSetup();
        const second = await joinFamily(family.parent.token, family.familyId, 'parent');
        const [a, b] = await Promise.all([
          setRole(family, family.parent, 'child', family.parent.token),
          setRole(family, second, 'child', second.token),
        ]);
        // The second parent can read the family whatever their role is now
        const after = Object.values(await roles(family, second.token));
        return { statuses: [a.status, b.status].sort(), roles: after };
      }),
    );
    for (const { statuses, roles: after } of results) {
      expect(statuses).toEqual([200, 409]);
      expect(after.filter((r) => r === 'parent')).toHaveLength(1);
    }
  });

  it('a card assigned while its assignee is removed ends up with nobody', async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const family = await boardSetup();
        const child = await joinFamily(family.parent.token, family.familyId, 'child');
        const cards = await Promise.all(
          Array.from({ length: 3 }, () => addCard(family.parent.token, family.columnId)),
        );
        // Assign the cards and remove the child at the same moment
        const [removed, ...assigned] = await Promise.all([
          remove(family, child),
          ...cards.map((c) =>
            call('PATCH', `/cards/${c.id}`, {
              token: family.parent.token,
              body: { version: c.version, assigneeId: child.id },
            }),
          ),
        ]);
        const after = await Promise.all(cards.map((c) => card(family.parent.token, family, c.id)));
        return {
          removed: removed.status,
          // A 400 only counts as the refusal of a non-member: any other one (a body the route no
          // longer accepts) would make every round pass without testing the race
          assigned: assigned.map((r) =>
            r.status === 400 ? JSON.stringify((r.body as { errors?: unknown }).errors) : r.status,
          ),
          assignees: after.map((c) => c.assigneeId),
        };
      }),
    );
    for (const { removed, assigned, assignees } of results) {
      expect(removed).toBe(204);
      // Each assignment came either before the removal (then the removal cleared it) or after
      // it (then it was refused): no card is left with someone outside the family
      for (const outcome of assigned) {
        expect([200, JSON.stringify({ assigneeId: ['Choose a member of this family'] })]).toContain(
          outcome,
        );
      }
      expect(assignees).toEqual([null, null, null]);
    }
  });

  it('joining while the last member leaves either keeps the family or finds no family', async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const family = await boardSetup();
        const link = await invite(family, family.parent.token);
        const newcomer = await register('Newcomer');
        const [left, joined] = await Promise.all([
          leave(family, family.parent),
          accept(link.token, newcomer),
        ]);
        const families = (await familiesOf(newcomer)).length;
        return { left: left.status, joined: joined.status, families };
      }),
    );
    for (const result of results) {
      // Joined first: the parent is no longer the last member, and the last parent can't leave
      // the newcomer alone. Left first: the family and its invite are gone
      expect([
        { left: 409, joined: 200, families: 1 },
        { left: 204, joined: 404, families: 0 },
      ]).toContainEqual(result);
    }
  });

  it("an invite created while its parent is demoted doesn't outlive the demotion", async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const family = await boardSetup();
        const second = await joinFamily(family.parent.token, family.familyId, 'parent');
        const [created, demoted] = await Promise.all([
          call<CreatedInvite & ErrorBody>('POST', `/families/${family.familyId}/invites`, {
            token: second.token,
            body: { role: 'parent', expiresInDays: 1 },
          }),
          setRole(family, second, 'guest'),
        ]);
        // Does the link still let someone in?
        const works =
          created.status === 201
            ? (await accept(created.body.token, await register('Newcomer'))).status
            : null;
        return { demoted: demoted.status, created: created.status, works };
      }),
    );
    for (const result of results) {
      // Created first: revoked by the demotion. Demoted first: the creation finds a guest
      expect([
        { demoted: 200, created: 201, works: 404 },
        { demoted: 200, created: 403, works: null },
      ]).toContainEqual(result);
    }
  });

  it('a board or an invite created while the last member leaves gets a 201 or a 404', async () => {
    // A weak check: the window between the access check and the insert is so short that the
    // test rarely hits it (it caught a 500 once before the fix, and passed several runs without
    // the fix). It states the contract; the foreign key handling in the services is the fix
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const family = await boardSetup();
        const token = family.parent.token;
        const [left, board, link] = await Promise.all([
          leave(family, family.parent),
          call('POST', `/families/${family.familyId}/boards`, { token, body: { name: 'Late' } }),
          call('POST', `/families/${family.familyId}/invites`, {
            token,
            body: { role: 'guest', expiresInDays: 1 },
          }),
        ]);
        return { left: left.status, created: [board.status, link.status] };
      }),
    );
    for (const { left, created } of results) {
      expect(left).toBe(204);
      // Created before the family was deleted (and deleted with it), or found no family: the
      // access check, or the foreign key if the family went between the check and the insert
      for (const status of created) expect([201, 404]).toContain(status);
    }
  });
});
