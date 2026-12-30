import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  boardSetup,
  call,
  expectStatus,
  fieldErrors,
  newUser,
  PASSWORD,
  TEST_EMAIL_DOMAIN,
  type Method,
} from './helpers';

// Request validation: answers a client gets for bodies the web app never sends

describe('request validation', () => {
  it('answers a body that is not an object with a 400 that says why', async () => {
    const reply = await call('POST', '/auth/register', { body: ['not', 'an', 'object'] });
    expect(reply.status).toBe(400);
    // The issue belongs to the body as a whole, not to a field, so it is in the message
    expect(reply.body.message).toMatch(/^Validation failed: .*expected object/);
    expect(reply.body.errors).toEqual({});
  });

  // U+200B (zero-width space) and friends: trim() keeps them, so they used to pass as a name
  const INVISIBLE = ['​', '⁠﻿', ' ㅤ '];

  it('rejects a name made only of invisible characters', async () => {
    for (const name of INVISIBLE) {
      const reply = await call('POST', '/auth/register', { body: { ...newUser(), name } });
      expect(fieldErrors(reply)).toEqual({ status: 400, errors: { name: ['Enter your name'] } });
    }

    const { parent, familyId, boardId, columnId } = await boardSetup();
    const cases: [Method, string, string, string][] = [
      ['POST', '/families', 'name', 'Enter a family name'],
      ['POST', `/families/${familyId}/boards`, 'name', 'Enter a board name'],
      ['PATCH', `/boards/${boardId}`, 'name', 'Enter a board name'],
      ['POST', `/boards/${boardId}/columns`, 'name', 'Enter a column name'],
      ['PATCH', `/columns/${columnId}`, 'name', 'Enter a column name'],
      ['POST', `/columns/${columnId}/cards`, 'title', 'Enter a title'],
    ];
    for (const [method, url, field, message] of cases) {
      for (const value of INVISIBLE) {
        const reply = await call(method, url, { token: parent.token, body: { [field]: value } });
        expect(fieldErrors(reply), `${method} ${url} ${JSON.stringify(value)}`).toEqual({
          status: 400,
          errors: { [field]: [message] },
        });
      }
    }

    // An invisible character inside a visible name is allowed: there is something to see
    const ok = await call('POST', '/families', {
      token: parent.token,
      body: { name: 'Ma​ma' },
    });
    expectStatus(ok, 201);
  });

  it('answers an email longer than 254 characters with a 400, not a 500', async () => {
    // Over the size limit of a btree index entry (about 2700 bytes), and random: Postgres
    // compresses a long value first, and 3000 times 'a' compresses small enough to fit the index
    const local = Array.from({ length: 100 }, () => randomUUID().replaceAll('-', '')).join('');
    const email = `${local.slice(0, 3000)}@${TEST_EMAIL_DOMAIN}`;
    const tooLong = { status: 400, errors: { email: ['Email must be at most 254 characters'] } };
    const register = await call('POST', '/auth/register', { body: { ...newUser(), email } });
    expect(fieldErrors(register)).toEqual(tooLong);
    const login = await call('POST', '/auth/login', { body: { email, password: PASSWORD } });
    expect(fieldErrors(login)).toEqual(tooLong);
  });

  it('rejects a due date outside 2000-2099', async () => {
    const { parent, columnId, cardId } = await boardSetup();
    const token = parent.token;
    const cardsUrl = `/columns/${columnId}/cards`;
    const cardUrl = `/cards/${cardId}`;

    // 0000-05-05 passed Zod, and Postgres (which has no year 0) answered with a 500
    const rangeError = { status: 400, errors: { dueDate: ['Enter a date between 2000 and 2099'] } };
    for (const dueDate of ['0000-05-05', '0026-12-14', '1999-12-31', '2100-01-01']) {
      const create = await call('POST', cardsUrl, { token, body: { title: 'x', dueDate } });
      expect(fieldErrors(create), `create ${dueDate}`).toEqual(rangeError);
      const update = await call('PATCH', cardUrl, { token, body: { version: 1, dueDate } });
      expect(fieldErrors(update), `update ${dueDate}`).toEqual(rangeError);
    }

    // A malformed date gets one message: the range check doesn't run on it
    const malformed = await call('PATCH', cardUrl, { token, body: { version: 1, dueDate: 'abc' } });
    expect(fieldErrors(malformed)).toEqual({
      status: 400,
      errors: { dueDate: ['Enter a date as YYYY-MM-DD'] },
    });

    // Both ends of the range are allowed
    const first = await call('POST', cardsUrl, {
      token,
      body: { title: 'x', dueDate: '2000-01-01' },
    });
    expectStatus(first, 201);
    expectStatus(
      await call('PATCH', cardUrl, { token, body: { version: 1, dueDate: '2099-12-31' } }),
      200,
    );
  });

  it('answers a control character in text with a 400, not a 500', async () => {
    // Postgres can't store U+0000 in text at all: the insert failed and the API answered 500.
    // '\u0000' alone breaks two rules (a control character, nothing visible), but gets one
    // message: the first failed rule stops the checks
    for (const name of ['A\u0000B', '\u0000']) {
      const reply = await call('POST', '/auth/register', { body: { ...newUser(), name } });
      expect(fieldErrors(reply)).toEqual({
        status: 400,
        errors: { name: ['Name contains characters that are not allowed'] },
      });
    }

    const { parent, columnId } = await boardSetup();
    const token = parent.token;
    const family = await call('POST', '/families', { token, body: { name: 'F\u0000' } });
    expect(fieldErrors(family)).toEqual({
      status: 400,
      errors: { name: ['Family name contains characters that are not allowed'] },
    });
    const cardsUrl = `/columns/${columnId}/cards`;
    for (const description of ['a\u0000b', 'a\u0007b']) {
      const reply = await call('POST', cardsUrl, { token, body: { title: 'x', description } });
      expect(fieldErrors(reply)).toEqual({
        status: 400,
        errors: { description: ['Description contains characters that are not allowed'] },
      });
    }

    // Tabs and line breaks stay allowed in a description
    const ok = await call('POST', cardsUrl, {
      token,
      body: { title: 'x', description: 'Buy:\n\t- milk\r\n\t- bread' },
    });
    expectStatus(ok, 201);
  });
});
