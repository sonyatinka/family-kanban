import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type {
  AuthResponse,
  BoardDetails,
  CardInfo,
  CreatedInvite,
  FamilyDetails,
  FamilyRole,
} from '@family/shared';
import { API_PORT } from './config';

const BASE_URL = `http://localhost:${API_PORT}/api`;

// The test database is created anew for every run, but the domain still marks test users,
// as in the Playwright tests
export const TEST_EMAIL_DOMAIN = 'claude-test.local';
export const PASSWORD = 'test-password-123';

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

// Nest's error body; a validation error (400) also has the messages by field
export interface ErrorBody {
  message?: string;
  errors?: Record<string, string[]>;
}

export interface Reply<T> {
  status: number;
  body: T;
}

// One request to the API. The body is sent as JSON; the answer is parsed if it has one
export async function call<T = ErrorBody>(
  method: Method,
  path: string,
  { token, body }: { token?: string; body?: unknown } = {},
): Promise<Reply<T>> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE_URL + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: parseBody(text) as T };
}

// JSON, or the text as is: Express answers an unknown route with HTML, and the test should
// fail on the status ("expected 200, got 404"), not on a JSON parse error
function parseBody(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// The status with the field errors: compares a validation answer in one toEqual
export function fieldErrors(reply: Reply<ErrorBody>) {
  return { status: reply.status, errors: reply.body?.errors };
}

// The status with the message: compares a 403, 404 or 409 in one toEqual
export function statusAndMessage(reply: Reply<ErrorBody>) {
  return { status: reply.status, message: reply.body?.message };
}

// Fails the test with the answer's body when the status is not the expected one
export function expectStatus<T>(reply: Reply<T>, status: number): T {
  expect(reply.status, JSON.stringify(reply.body)).toBe(status);
  return reply.body;
}

export function newUser(name = 'Test Parent') {
  return { name, email: `api-${randomUUID()}@${TEST_EMAIL_DOMAIN}`, password: PASSWORD };
}

export interface TestUser {
  id: string;
  name: string;
  token: string;
}

export async function register(name?: string): Promise<TestUser> {
  const body = expectStatus(
    await call<AuthResponse>('POST', '/auth/register', { body: newUser(name) }),
    201,
  );
  return { id: body.user.id, name: body.user.name, token: body.accessToken };
}

// A parent with a family, a board (with its three default columns) and one card in the first
// column, all made through the API
export async function boardSetup() {
  const parent = await register('Parent');
  const family = expectStatus(
    await call<FamilyDetails>('POST', '/families', {
      token: parent.token,
      body: { name: 'Test family' },
    }),
    201,
  );
  const created = expectStatus(
    await call<{ id: string }>('POST', `/families/${family.id}/boards`, {
      token: parent.token,
      body: { name: 'Home' },
    }),
    201,
  );
  const board = expectStatus(
    await call<BoardDetails>('GET', `/boards/${created.id}`, { token: parent.token }),
    200,
  );
  const columnId = board.columns[0].id;
  const card = expectStatus(
    await call<CardInfo>('POST', `/columns/${columnId}/cards`, {
      token: parent.token,
      body: { title: 'Wash the dishes' },
    }),
    201,
  );
  return { parent, familyId: family.id, boardId: board.id, columnId, cardId: card.id };
}

// A new user who joins the family with the given role through an invite from a parent
export async function joinFamily(
  parentToken: string,
  familyId: string,
  role: FamilyRole,
): Promise<TestUser> {
  const invite = expectStatus(
    await call<CreatedInvite>('POST', `/families/${familyId}/invites`, {
      token: parentToken,
      body: { role, expiresInDays: 1 },
    }),
    201,
  );
  const user = await register(`Test ${role}`);
  expectStatus(await call('POST', `/invites/${invite.token}/accept`, { token: user.token }), 200);
  return user;
}

// Everything a request in a family could change, as the parent sees it: the family with its
// members, its boards (a board created by someone who shouldn't could show only here), the
// board with its columns and cards, and the invites. Compare it before and after requests
// that must change nothing
export async function familyState(family: {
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
