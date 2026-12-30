import { describe, expect, it } from 'vitest';
import { CARD_CHANGED, type BoardDetails, type CardConflict, type CardInfo } from '@family/shared';
import { boardSetup, call, expectStatus, fieldErrors, joinFamily, type TestUser } from './helpers';

// The version of a card: every edit names the version it was made on, and the API writes it
// only if the card still has that version. Otherwise 409 with the card as it is now

// How many cards race at once in the race test: enough for the requests to really overlap
const ROUNDS = 8;

async function cardOnBoard(token: string, boardId: string, cardId: string): Promise<CardInfo> {
  const board = expectStatus(await call<BoardDetails>('GET', `/boards/${boardId}`, { token }), 200);
  const found = board.columns.flatMap((c) => c.cards).find((c) => c.id === cardId);
  if (!found) throw new Error(`card ${cardId} is not on the board`);
  return found;
}

function edit(user: TestUser, cardId: string, body: Record<string, unknown>) {
  return call<CardInfo & CardConflict>('PATCH', `/cards/${cardId}`, { token: user.token, body });
}

describe('the version of a card', () => {
  it('starts at 1 and grows with every change, not with a move or an edit that changes nothing', async () => {
    const { parent, boardId, cardId } = await boardSetup();
    const created = await cardOnBoard(parent.token, boardId, cardId);
    expect(created.version).toBe(1);

    const renamed = expectStatus(await edit(parent, cardId, { version: 1, title: 'Dishes' }), 200);
    expect(renamed.version).toBe(2);

    const board = expectStatus(
      await call<BoardDetails>('GET', `/boards/${boardId}`, { token: parent.token }),
      200,
    );
    const moved = expectStatus(
      await call<CardInfo>('POST', `/cards/${cardId}/move`, {
        token: parent.token,
        body: { columnId: board.columns[1].id, afterCardId: null },
      }),
      200,
    );
    expect(moved.version).toBe(2);

    // Only the version: nothing to change, and the card stays as it is
    const nothing = expectStatus(await edit(parent, cardId, { version: 2 }), 200);
    expect(nothing).toEqual(moved);
  });

  it('an edit made on an old version gets 409 with the card as it is now, and changes nothing', async () => {
    const { parent, boardId, cardId } = await boardSetup();
    expectStatus(await edit(parent, cardId, { version: 1, title: 'Dishes and pans' }), 200);
    const now = await cardOnBoard(parent.token, boardId, cardId);

    const late = await edit(parent, cardId, { version: 1, description: 'With hot water' });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ statusCode: 409, message: CARD_CHANGED, card: now });
    expect(await cardOnBoard(parent.token, boardId, cardId)).toEqual(now);

    // A version the card never had yet is just as wrong
    expect((await edit(parent, cardId, { version: 5, description: 'x' })).status).toBe(409);
  });

  it('the same edit sent again on the version from the 409 goes through and keeps both', async () => {
    const { parent, familyId, cardId } = await boardSetup();
    const child = await joinFamily(parent.token, familyId, 'child');
    // The parent gives the card to the child, then renames it: two versions on
    const given = expectStatus(
      await edit(parent, cardId, { version: 1, assigneeId: child.id }),
      200,
    );
    expectStatus(await edit(parent, cardId, { version: given.version, title: 'Dishes' }), 200);

    // The child edited the card it saw at version 2 (assigned to it, old title)
    const late = await edit(child, cardId, { version: 2, description: 'After dinner' });
    expect(late.status).toBe(409);
    const current = late.body.card;
    expect(current).toMatchObject({ version: 3, title: 'Dishes', assigneeId: child.id });

    const saved = expectStatus(
      await edit(child, cardId, { version: current.version, description: 'After dinner' }),
      200,
    );
    expect(saved).toMatchObject({ version: 4, title: 'Dishes', description: 'After dinner' });
  });

  it('is required with every edit and must be a whole number Postgres can hold', async () => {
    const { parent, cardId } = await boardSetup();
    const cases: [unknown, string][] = [
      [undefined, 'Send the version of the card you edited'],
      ['1', 'Send the version of the card you edited'],
      [1.5, 'Send the version of the card you edited'],
      [0, 'Invalid version'],
      [2 ** 31, 'Invalid version'],
    ];
    for (const [version, message] of cases) {
      const reply = await edit(parent, cardId, { version, title: 'Dishes' });
      expect(fieldErrors(reply), String(version)).toEqual({
        status: 400,
        errors: { version: [message] },
      });
    }
  });

  it('two edits made on the same version at once: exactly one is written', async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const { parent, boardId, cardId } = await boardSetup();
        const replies = await Promise.all(
          ['First', 'Second'].map((title) => edit(parent, cardId, { version: 1, title })),
        );
        return { replies, after: await cardOnBoard(parent.token, boardId, cardId) };
      }),
    );
    for (const { replies, after } of results) {
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      const won = replies.find((r) => r.status === 200)!.body;
      const lost = replies.find((r) => r.status === 409)!.body;
      // The loser hears about the winner's version, which is what the card has now
      expect(lost.card).toEqual(won);
      expect(after).toEqual(won);
      expect(after.version).toBe(2);
    }
  });
  // What a failed edit says, in short: the status, the message, and whether a card came with it
  const outcome = (r: { status: number; body: { message?: unknown; card?: unknown } }) =>
    r.status === 200
      ? '200'
      : `${r.status} ${String(r.body.message)}${r.body.card ? ' +card' : ''}`;

  it('an edit racing a delete: written before it, or 404, never a 409 with a card', async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const { parent, cardId } = await boardSetup();
        const [edited, deleted] = await Promise.all([
          edit(parent, cardId, { version: 1, title: 'Dishes' }),
          call('DELETE', `/cards/${cardId}`, { token: parent.token }),
        ]);
        return { edited: outcome(edited), deleted: deleted.status };
      }),
    );
    for (const { edited, deleted } of results) {
      expect(deleted).toBe(204);
      expect(['200', '404 Card not found']).toContain(edited);
    }
  });

  it("a child's edit racing a reassignment: one of them wins, the child never gets the card in a 409", async () => {
    const results = await Promise.all(
      Array.from({ length: ROUNDS }, async () => {
        const { parent, familyId, cardId } = await boardSetup();
        const child = await joinFamily(parent.token, familyId, 'child');
        const given = expectStatus(
          await edit(parent, cardId, { version: 1, assigneeId: child.id }),
          200,
        );
        const [childs, parents] = await Promise.all([
          edit(child, cardId, { version: given.version, title: 'Dishes' }),
          edit(parent, cardId, { version: given.version, assigneeId: null }),
        ]);
        return { child: outcome(childs), parent: outcome(parents) };
      }),
    );
    for (const result of results) {
      // The child first: the parent's edit was made on the version before it. The parent first:
      // the card is no longer the child's, found by the guard (403) or by the write (409)
      expect([
        { child: '200', parent: `409 ${CARD_CHANGED} +card` },
        {
          child: '403 You can only change cards you created or that are assigned to you',
          parent: '200',
        },
        { child: '409 The board has changed, reload it', parent: '200' },
      ]).toContainEqual(result);
    }
  });
});
