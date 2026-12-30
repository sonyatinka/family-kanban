import { describe, expect, it } from 'vitest';
import type { BoardDetails, CardInfo, CreatedInvite, FamilyRole } from '@family/shared';
import {
  boardSetup,
  call,
  childSession,
  expectStatus,
  familyState,
  joinFamily,
  register,
  statusAndMessage,
  type Method,
  type TestUser,
} from './helpers';

// What each role may do inside its family (PERMISSIONS in @family/shared): a parent everything;
// a child and a guest see the boards, add cards, and change, move and delete only the cards
// they created or that are assigned to them. The child role is checked twice: as an adult who
// joined with a child invite, and as a child account logged in with a PIN on a trusted device

const BOARDS = 'Only parents can manage boards';
const COLUMNS = 'Only parents can manage columns';
const INVITES = 'Only parents can manage invites';
const MEMBERS_ONLY_PARENTS = 'Only parents can manage members';
const DEVICES = 'Only parents can manage devices';
const NOT_MINE = 'You can only change cards you created or that are assigned to you';

const MEMBERS = ['child', 'guest', 'childAccount'] as const;

// A family with a board, a parent's card nobody is assigned to, an invite, a child and a guest
// who joined through invites, and a child account logged in on a trusted device
async function familyWithMembers() {
  const family = await boardSetup();
  const invite = expectStatus(
    await call<CreatedInvite>('POST', `/families/${family.familyId}/invites`, {
      token: family.parent.token,
      body: { role: 'guest', expiresInDays: 1 },
    }),
    201,
  );
  const child = await joinFamily(family.parent.token, family.familyId, 'child');
  const guest = await joinFamily(family.parent.token, family.familyId, 'guest');
  const childAccount = await childSession(family.parent.token, family.familyId);
  const [device] = expectStatus(
    await call<{ id: string }[]>('GET', `/families/${family.familyId}/devices`, {
      token: family.parent.token,
    }),
    200,
  );
  return {
    ...family,
    inviteId: invite.id,
    deviceId: device.id,
    members: { child, guest, childAccount },
  };
}

type Family = Awaited<ReturnType<typeof familyWithMembers>>;

async function addCard(
  token: string,
  columnId: string,
  body: { title: string; assigneeId?: string },
): Promise<CardInfo> {
  return expectStatus(
    await call<CardInfo>('POST', `/columns/${columnId}/cards`, { token, body }),
    201,
  );
}

async function getBoard(token: string, boardId: string): Promise<BoardDetails> {
  return expectStatus(await call<BoardDetails>('GET', `/boards/${boardId}`, { token }), 200);
}

// The routes only parents may use, with bodies that would pass validation
function parentRoutes(family: Family): [Method, string, unknown, string][] {
  const { familyId, boardId, columnId, inviteId, deviceId } = family;
  // The guest: a member who could really be promoted or removed if the check let it through
  const guest = `/families/${familyId}/members/${family.members.guest.id}`;
  const pin = `/families/${familyId}/children/${family.members.childAccount.id}/pin`;
  const devices = `/families/${familyId}/devices`;
  return [
    ['PATCH', guest, { role: 'parent' }, MEMBERS_ONLY_PARENTS],
    ['DELETE', guest, undefined, MEMBERS_ONLY_PARENTS],
    ['POST', `/families/${familyId}/children`, { name: 'Mine', pin: '1111' }, MEMBERS_ONLY_PARENTS],
    ['PUT', pin, { pin: '1111' }, MEMBERS_ONLY_PARENTS],
    ['GET', devices, undefined, DEVICES],
    ['POST', devices, { name: 'Mine' }, DEVICES],
    ['DELETE', `${devices}/${deviceId}`, undefined, DEVICES],
    ['POST', `/families/${familyId}/boards`, { name: 'Mine' }, BOARDS],
    ['PATCH', `/boards/${boardId}`, { name: 'Mine' }, BOARDS],
    ['DELETE', `/boards/${boardId}`, undefined, BOARDS],
    ['POST', `/boards/${boardId}/columns`, { name: 'Mine' }, COLUMNS],
    ['PATCH', `/columns/${columnId}`, { name: 'Mine' }, COLUMNS],
    ['POST', `/columns/${columnId}/move`, { afterColumnId: null }, COLUMNS],
    ['DELETE', `/columns/${columnId}`, undefined, COLUMNS],
    ['GET', `/families/${familyId}/invites`, undefined, INVITES],
    ['POST', `/families/${familyId}/invites`, { role: 'parent', expiresInDays: 30 }, INVITES],
    ['DELETE', `/families/${familyId}/invites/${inviteId}`, undefined, INVITES],
  ];
}

// The three card routes, each with a body that would pass validation. The PATCH is made on
// version 1: every caller passes a card nobody has edited yet (a move keeps the version)
function cardRoutes(cardId: string, columnId: string): [Method, string, unknown][] {
  return [
    ['PATCH', `/cards/${cardId}`, { version: 1, title: 'Changed' }],
    ['POST', `/cards/${cardId}/move`, { columnId, afterCardId: null }],
    ['DELETE', `/cards/${cardId}`, undefined],
  ];
}

describe('a child and a guest', () => {
  it("can't manage boards, columns, invites, members or devices; the 403s change nothing", async () => {
    const family = await familyWithMembers();
    const before = await familyState(family);

    for (const role of MEMBERS) {
      const token = family.members[role].token;
      for (const [method, url, body, message] of parentRoutes(family)) {
        const reply = await call(method, url, { token, body });
        expect(statusAndMessage(reply), `${role}: ${method} ${url}`).toEqual({
          status: 403,
          message,
        });
      }
    }

    expect(await familyState(family)).toEqual(before);
  });

  it("see the family's boards and a board as the parent sees them", async () => {
    const family = await familyWithMembers();
    const boardsUrl = `/families/${family.familyId}/boards`;
    const parentsList = expectStatus(
      await call('GET', boardsUrl, { token: family.parent.token }),
      200,
    );
    const parentsBoard = await getBoard(family.parent.token, family.boardId);

    for (const role of MEMBERS) {
      const token = family.members[role].token;
      expect(expectStatus(await call('GET', boardsUrl, { token }), 200), role).toEqual(parentsList);
      expect(await getBoard(token, family.boardId), role).toEqual(parentsBoard);
    }
  });

  it('add cards, then change, move and delete them', async () => {
    const family = await familyWithMembers();
    const target = (await getBoard(family.parent.token, family.boardId)).columns[1].id;

    for (const role of MEMBERS) {
      const member = family.members[role];
      const card = await addCard(member.token, family.columnId, { title: `${role}'s card` });
      expect(card.createdBy, role).toBe(member.id);

      const [[, patchUrl, patch], [, moveUrl, move], [, deleteUrl]] = cardRoutes(card.id, target);
      const changed = expectStatus(
        await call<CardInfo>('PATCH', patchUrl, { token: member.token, body: patch }),
        200,
      );
      expect(changed.title).toBe('Changed');
      const moved = expectStatus(
        await call<CardInfo>('POST', moveUrl, { token: member.token, body: move }),
        200,
      );
      expect(moved.columnId).toBe(target);
      expectStatus(await call('DELETE', deleteUrl, { token: member.token }), 204);
    }
  });

  it('change, move and delete a card assigned to them', async () => {
    const family = await familyWithMembers();
    const target = (await getBoard(family.parent.token, family.boardId)).columns[1].id;

    for (const role of MEMBERS) {
      const member = family.members[role];
      const card = await addCard(family.parent.token, family.columnId, {
        title: `For the ${role}`,
        assigneeId: member.id,
      });
      for (const [method, url, body] of cardRoutes(card.id, target)) {
        const reply = await call(method, url, { token: member.token, body });
        expect(reply.status, `${role}: ${method} ${url}`).toBe(method === 'DELETE' ? 204 : 200);
      }
    }
  });

  it("get a 403 on anyone else's card, and the card stays as it was", async () => {
    const family = await familyWithMembers();
    const { child, guest } = family.members;
    const target = (await getBoard(family.parent.token, family.boardId)).columns[1].id;
    // The parent's card nobody is assigned to, the other member's own card, and a card the
    // other member created and assigned to the parent
    const childsCard = await addCard(child.token, family.columnId, { title: "Child's" });
    const guestsCard = await addCard(guest.token, family.columnId, {
      title: "Guest's",
      assigneeId: family.parent.id,
    });
    const others: Record<(typeof MEMBERS)[number], string[]> = {
      child: [family.cardId, guestsCard.id],
      guest: [family.cardId, childsCard.id],
      childAccount: [family.cardId, childsCard.id, guestsCard.id],
    };
    const before = await familyState(family);

    for (const role of MEMBERS) {
      for (const cardId of others[role]) {
        for (const [method, url, body] of cardRoutes(cardId, target)) {
          const reply = await call(method, url, { token: family.members[role].token, body });
          expect(statusAndMessage(reply), `${role}: ${method} ${url}`).toEqual({
            status: 403,
            message: NOT_MINE,
          });
        }
      }
    }

    expect(await familyState(family)).toEqual(before);
  });

  it('lose a card once it is assigned to someone else, unless they created it', async () => {
    const family = await familyWithMembers();
    const { child } = family.members;
    const assigned = await addCard(family.parent.token, family.columnId, {
      title: 'Assigned',
      assigneeId: child.id,
    });
    const created = await addCard(child.token, family.columnId, { title: 'Created' });

    // The child may pass both cards on: they are the child's when the request comes
    for (const card of [assigned, created]) {
      expectStatus(
        await call('PATCH', `/cards/${card.id}`, {
          token: child.token,
          body: { version: 1, assigneeId: family.parent.id },
        }),
        200,
      );
    }

    // The assigned card is now the parent's alone; the one the child created stays the child's
    const lost = await call('PATCH', `/cards/${assigned.id}`, {
      token: child.token,
      body: { version: 2, title: 'Mine again' },
    });
    expect(statusAndMessage(lost)).toEqual({ status: 403, message: NOT_MINE });
    expectStatus(
      await call('PATCH', `/cards/${created.id}`, {
        token: child.token,
        body: { version: 2, title: 'Still mine' },
      }),
      200,
    );
  });
});

describe('a parent', () => {
  it('may do everything, also as a parent who joined through an invite', async () => {
    const family = await familyWithMembers();
    const parent = await joinFamily(family.parent.token, family.familyId, 'parent');
    const { token } = parent;
    const as = (method: Method, url: string, body?: unknown) => call(method, url, { token, body });

    expectStatus(await as('PATCH', `/boards/${family.boardId}`, { name: 'Renamed' }), 200);
    const column = expectStatus(
      await call<{ id: string }>('POST', `/boards/${family.boardId}/columns`, {
        token,
        body: { name: 'Later' },
      }),
      201,
    );
    expectStatus(await as('PATCH', `/columns/${column.id}`, { name: 'Someday' }), 200);
    expectStatus(await as('POST', `/columns/${column.id}/move`, { afterColumnId: null }), 200);

    // A child's card: change it, move it into the new column, delete it
    const childsCard = await addCard(family.members.child.token, family.columnId, {
      title: "Child's",
    });
    for (const [method, url, body] of cardRoutes(childsCard.id, column.id)) {
      const reply = await as(method, url, body);
      expect(reply.status, `${method} ${url}`).toBe(method === 'DELETE' ? 204 : 200);
    }
    expectStatus(await as('DELETE', `/columns/${column.id}`), 204);

    expectStatus(await as('GET', `/families/${family.familyId}/invites`), 200);
    expectStatus(
      await as('DELETE', `/families/${family.familyId}/invites/${family.inviteId}`),
      204,
    );
    const board = expectStatus(
      await call<{ id: string }>('POST', `/families/${family.familyId}/boards`, {
        token,
        body: { name: 'Second' },
      }),
      201,
    );
    expectStatus(await as('DELETE', `/boards/${board.id}`), 204);
    expectStatus(await as('DELETE', `/boards/${family.boardId}`), 204);
  });
});

describe('the checks', () => {
  it('come in this order: the id, membership, the role, then the body', async () => {
    const family = await familyWithMembers();
    const outsider = await register('Outsider');
    const tokens: Record<FamilyRole | 'outsider', TestUser> = {
      parent: family.parent,
      child: family.members.child,
      guest: family.members.guest,
      outsider,
    };
    const rename = (who: keyof typeof tokens, boardId: string) =>
      call('PATCH', `/boards/${boardId}`, { token: tokens[who].token, body: { name: '' } });

    // Not a UUID: 400 before any database query, for anyone
    expect(statusAndMessage(await rename('outsider', 'abc'))).toEqual({
      status: 400,
      message: 'Invalid board id',
    });
    // Someone else's board: 404, the invalid name doesn't matter
    expect(statusAndMessage(await rename('outsider', family.boardId))).toEqual({
      status: 404,
      message: 'Board not found',
    });
    // A child may not rename boards at all, so it isn't told what is wrong with the name
    expect(statusAndMessage(await rename('child', family.boardId))).toEqual({
      status: 403,
      message: BOARDS,
    });
    // Only a parent gets as far as the body
    const parents = await rename('parent', family.boardId);
    expect(parents.status).toBe(400);
    expect(Object.keys(parents.body.errors ?? {})).toEqual(['name']);
  });
});
