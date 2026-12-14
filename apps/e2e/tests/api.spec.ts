import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { newUser, TEST_EMAIL_DOMAIN } from './helpers';

// Requests straight to the API, for answers the web app never provokes. Stage 3 brings real
// API integration tests; until then such cases live here.

test('A1. a body that is not an object gets a 400 that says why', async ({ request }) => {
  const res = await request.post('/api/auth/register', { data: ['not', 'an', 'object'] });
  expect(res.status()).toBe(400);
  const body = (await res.json()) as { message: string; errors: Record<string, string[]> };
  // The issue belongs to the body as a whole, not to a field, so it is in the message
  expect(body.message).toMatch(/^Validation failed: .*expected object/);
  expect(body.errors).toEqual({});
});

interface Answer {
  status: number;
  errors: Record<string, string[]> | undefined;
}

// Sends a request and returns its status with the field errors of a 400
async function send(
  request: APIRequestContext,
  method: 'post' | 'patch',
  url: string,
  data: unknown,
  accessToken?: string,
): Promise<Answer> {
  const res = await request[method](url, {
    data,
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
  });
  const body = (await res.json().catch(() => ({}))) as { errors?: Record<string, string[]> };
  return { status: res.status(), errors: body.errors };
}

// A user with a family, a board and its first column, made through the API
async function boardSetup(request: APIRequestContext) {
  const user = newUser();
  const reg = await request.post('/api/auth/register', { data: user });
  expect(reg.status()).toBe(201);
  const { accessToken } = (await reg.json()) as { accessToken: string };
  const auth = { Authorization: `Bearer ${accessToken}` };
  const family = await request.post('/api/families', { headers: auth, data: { name: 'API' } });
  const { id: familyId } = (await family.json()) as { id: string };
  const board = await request.post(`/api/families/${familyId}/boards`, {
    headers: auth,
    data: { name: 'Board' },
  });
  const { id: boardId } = (await board.json()) as { id: string };
  const details = await request.get(`/api/boards/${boardId}`, { headers: auth });
  const { columns } = (await details.json()) as { columns: { id: string }[] };
  return { accessToken, familyId, boardId, columnId: columns[0].id };
}

// U+200B (zero-width space) and friends: trim() keeps them, so they used to pass as a name
const INVISIBLE = ['\u200b', '\u2060\ufeff', ' \u3164 '];

test('A2. a name made only of invisible characters gets a 400', async ({ request }) => {
  for (const name of INVISIBLE) {
    const user = { ...newUser(), name };
    expect(await send(request, 'post', '/api/auth/register', user)).toEqual({
      status: 400,
      errors: { name: ['Enter your name'] },
    });
  }

  const { accessToken, familyId, boardId, columnId } = await boardSetup(request);
  const cases: ['post' | 'patch', string, string, string][] = [
    ['post', '/api/families', 'name', 'Enter a family name'],
    ['post', `/api/families/${familyId}/boards`, 'name', 'Enter a board name'],
    ['patch', `/api/boards/${boardId}`, 'name', 'Enter a board name'],
    ['post', `/api/boards/${boardId}/columns`, 'name', 'Enter a column name'],
    ['patch', `/api/columns/${columnId}`, 'name', 'Enter a column name'],
    ['post', `/api/columns/${columnId}/cards`, 'title', 'Enter a title'],
  ];
  for (const [method, url, field, message] of cases) {
    for (const value of INVISIBLE) {
      const answer = await send(request, method, url, { [field]: value }, accessToken);
      expect(answer, `${method} ${url} ${JSON.stringify(value)}`).toEqual({
        status: 400,
        errors: { [field]: [message] },
      });
    }
  }

  // An invisible character inside a visible name is allowed: there is something to see
  const ok = await send(request, 'post', '/api/families', { name: 'Ma\u200bma' }, accessToken);
  expect(ok.status).toBe(201);
});

test('A3. an email longer than 254 characters gets a 400, not a 500', async ({ request }) => {
  // Over the size limit of a btree index entry (about 2700 bytes), and random: Postgres
  // compresses a long value first, and 3000 times 'a' compresses small enough to fit the index
  const local = Array.from({ length: 100 }, () => randomUUID().replaceAll('-', '')).join('');
  const email = `${local.slice(0, 3000)}@${TEST_EMAIL_DOMAIN}`;
  const message = { status: 400, errors: { email: ['Email must be at most 254 characters'] } };
  expect(await send(request, 'post', '/api/auth/register', { ...newUser(), email })).toEqual(
    message,
  );
  expect(
    await send(request, 'post', '/api/auth/login', { email, password: 'test-password-123' }),
  ).toEqual(message);
});

test('A4. a due date outside 2000-2099 gets a 400', async ({ request }) => {
  const { accessToken, columnId } = await boardSetup(request);
  const cardUrl = `/api/columns/${columnId}/cards`;
  const created = await request.post(cardUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: { title: 'Card', dueDate: '2000-01-01' },
  });
  expect(created.status()).toBe(201);
  const { id: cardId } = (await created.json()) as { id: string };

  // 0000-05-05 passed Zod, and Postgres (which has no year 0) answered with a 500
  const rangeError = { status: 400, errors: { dueDate: ['Enter a date between 2000 and 2099'] } };
  for (const dueDate of ['0000-05-05', '0026-12-14', '1999-12-31', '2100-01-01']) {
    const create = await send(request, 'post', cardUrl, { title: 'x', dueDate }, accessToken);
    expect(create, `create ${dueDate}`).toEqual(rangeError);
    const update = await send(request, 'patch', `/api/cards/${cardId}`, { dueDate }, accessToken);
    expect(update, `update ${dueDate}`).toEqual(rangeError);
  }

  // A malformed date gets one message: the range check doesn't run on it
  expect(
    await send(request, 'patch', `/api/cards/${cardId}`, { dueDate: 'abc' }, accessToken),
  ).toEqual({ status: 400, errors: { dueDate: ['Enter a date as YYYY-MM-DD'] } });

  // Both ends of the range are allowed
  const last = await send(
    request,
    'patch',
    `/api/cards/${cardId}`,
    { dueDate: '2099-12-31' },
    accessToken,
  );
  expect(last.status).toBe(200);
});

test('A5. a control character in text gets a 400, not a 500', async ({ request }) => {
  // Postgres can't store U+0000 in text at all: the insert failed and the API answered 500
  // '\u0000' alone breaks two rules (a control character, nothing visible), but gets one
  // message: the first failed rule stops the checks
  for (const name of ['A\u0000B', '\u0000']) {
    const user = { ...newUser(), name };
    expect(await send(request, 'post', '/api/auth/register', user)).toEqual({
      status: 400,
      errors: { name: ['Name contains characters that are not allowed'] },
    });
  }

  const { accessToken, columnId } = await boardSetup(request);
  expect(await send(request, 'post', '/api/families', { name: 'F\u0000' }, accessToken)).toEqual({
    status: 400,
    errors: { name: ['Family name contains characters that are not allowed'] },
  });
  const cardUrl = `/api/columns/${columnId}/cards`;
  for (const description of ['a\u0000b', 'a\u0007b']) {
    expect(await send(request, 'post', cardUrl, { title: 'x', description }, accessToken)).toEqual({
      status: 400,
      errors: { description: ['Description contains characters that are not allowed'] },
    });
  }

  // Tabs and line breaks stay allowed in a description
  const ok = await send(
    request,
    'post',
    cardUrl,
    { title: 'x', description: 'Buy:\n\t- milk\r\n\t- bread' },
    accessToken,
  );
  expect(ok.status).toBe(201);
});
