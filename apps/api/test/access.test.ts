import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CreatedInvite } from '@family/shared';
import {
  boardSetup,
  call,
  expectStatus,
  fieldErrors,
  joinFamily,
  register,
  statusAndMessage,
  type Method,
} from './helpers';

// Who may reach what. Stage 3 step 2 adds the role rules to these tests

type Case = [Method, string, unknown, string];

// Every route that takes a family, board, column or card id, with a body that would pass
// validation, so the answer comes from the access check
function routes(ids: {
  familyId: string;
  boardId: string;
  columnId: string;
  cardId: string;
  inviteId: string;
}): Case[] {
  const { familyId, boardId, columnId, cardId, inviteId } = ids;
  return [
    ['GET', `/families/${familyId}`, undefined, 'Family not found'],
    ['GET', `/families/${familyId}/boards`, undefined, 'Family not found'],
    ['POST', `/families/${familyId}/boards`, { name: 'X' }, 'Family not found'],
    ['GET', `/families/${familyId}/invites`, undefined, 'Family not found'],
    [
      'POST',
      `/families/${familyId}/invites`,
      { role: 'guest', expiresInDays: 1 },
      'Family not found',
    ],
    ['DELETE', `/families/${familyId}/invites/${inviteId}`, undefined, 'Family not found'],
    ['GET', `/boards/${boardId}`, undefined, 'Board not found'],
    ['PATCH', `/boards/${boardId}`, { name: 'X' }, 'Board not found'],
    ['DELETE', `/boards/${boardId}`, undefined, 'Board not found'],
    ['POST', `/boards/${boardId}/columns`, { name: 'X' }, 'Board not found'],
    ['PATCH', `/columns/${columnId}`, { name: 'X' }, 'Column not found'],
    ['POST', `/columns/${columnId}/move`, { afterColumnId: null }, 'Column not found'],
    ['DELETE', `/columns/${columnId}`, undefined, 'Column not found'],
    ['POST', `/columns/${columnId}/cards`, { title: 'X' }, 'Column not found'],
    ['PATCH', `/cards/${cardId}`, { title: 'X' }, 'Card not found'],
    ['POST', `/cards/${cardId}/move`, { columnId, afterCardId: null }, 'Card not found'],
    ['DELETE', `/cards/${cardId}`, undefined, 'Card not found'],
  ];
}

async function familySetup() {
  const setup = await boardSetup();
  const invite = expectStatus(
    await call<CreatedInvite>('POST', `/families/${setup.familyId}/invites`, {
      token: setup.parent.token,
      body: { role: 'guest', expiresInDays: 1 },
    }),
    201,
  );
  return { ...setup, inviteId: invite.id };
}

// Everything the routes above could change, as the parent sees it: the family with its
// members, its boards (a board created by an outsider would show here, not in the board
// below), the board with its columns and cards, and the invites
async function familyState(family: {
  parent: { token: string };
  familyId: string;
  boardId: string;
}) {
  const token = family.parent.token;
  const urls = [
    `/families/${family.familyId}`,
    `/families/${family.familyId}/boards`,
    `/boards/${family.boardId}`,
    `/families/${family.familyId}/invites`,
  ];
  return Promise.all(urls.map(async (url) => expectStatus(await call('GET', url, { token }), 200)));
}

describe('a user outside the family', () => {
  it('gets a 404 on every route of the family, and nothing changes', async () => {
    const family = await familySetup();
    const outsider = await register('Outsider');
    const before = await familyState(family);

    for (const [method, url, body, message] of routes(family)) {
      const reply = await call(method, url, { token: outsider.token, body });
      expect(statusAndMessage(reply), `${method} ${url}`).toEqual({ status: 404, message });
    }

    // The creates, deletes, renames and moves above changed nothing
    expect(await familyState(family)).toEqual(before);
  });

  it("gets the same answer for someone else's id as for an id that doesn't exist", async () => {
    // A 403 for an existing family would tell an outsider that the id is real
    const family = await familySetup();
    const outsider = await register('Outsider');
    const missing = {
      familyId: randomUUID(),
      boardId: randomUUID(),
      columnId: randomUUID(),
      cardId: randomUUID(),
      inviteId: randomUUID(),
    };
    const real = routes(family);
    const fake = routes(missing);
    for (let i = 0; i < real.length; i++) {
      const [method, url, body] = real[i];
      const [, fakeUrl, fakeBody] = fake[i];
      const someoneElses = await call(method, url, { token: outsider.token, body });
      const nonexistent = await call(method, fakeUrl, { token: outsider.token, body: fakeBody });
      expect(someoneElses, `${method} ${url}`).toEqual(nonexistent);
    }
  });

  it("can't be assigned a card, and a card can't move to another family's board", async () => {
    const family = await boardSetup();
    const other = await boardSetup();
    const token = family.parent.token;

    const assign = await call('PATCH', `/cards/${family.cardId}`, {
      token,
      body: { assigneeId: other.parent.id },
    });
    expect(fieldErrors(assign)).toEqual({
      status: 400,
      errors: { assigneeId: ['Choose a member of this family'] },
    });

    // The parent of the first family is not in the other one: the column is as good as missing
    const move = await call('POST', `/cards/${family.cardId}/move`, {
      token,
      body: { columnId: other.columnId, afterCardId: null },
    });
    expect(statusAndMessage(move)).toEqual({ status: 404, message: 'Column not found' });
  });
});

describe('invites', () => {
  it('are managed by parents only: a child and a guest get a 403', async () => {
    const family = await familySetup();
    const base = `/families/${family.familyId}/invites`;
    for (const role of ['child', 'guest'] as const) {
      const member = await joinFamily(family.parent.token, family.familyId, role);
      const forbidden = { status: 403, message: 'Only parents can manage invites' };
      const list = await call('GET', base, { token: member.token });
      expect(statusAndMessage(list), `${role} lists`).toEqual(forbidden);
      const create = await call('POST', base, {
        token: member.token,
        body: { role: 'parent', expiresInDays: 30 },
      });
      expect(statusAndMessage(create), `${role} creates`).toEqual(forbidden);
      const revoke = await call('DELETE', `${base}/${family.inviteId}`, { token: member.token });
      expect(statusAndMessage(revoke), `${role} revokes`).toEqual(forbidden);
    }

    // The 403s created and revoked nothing: the parent still sees exactly the first invite
    // (the ones used by joinFamily are no longer listed)
    const invites = await call<{ id: string }[]>('GET', base, { token: family.parent.token });
    expect(expectStatus(invites, 200).map((i) => i.id)).toEqual([family.inviteId]);

    // A parent who joined through an invite may manage them like the family's creator
    const parent = await joinFamily(family.parent.token, family.familyId, 'parent');
    expectStatus(await call('GET', base, { token: parent.token }), 200);
  });
});
