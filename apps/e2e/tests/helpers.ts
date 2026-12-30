import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { Client } from 'pg';

// Every test user gets an email at this domain. global-teardown.ts deletes the users with
// such emails (and their families) after the run, so real accounts are never touched.
export const TEST_EMAIL_DOMAIN = 'claude-test.local';

export interface TestUser {
  name: string;
  email: string;
  password: string;
}

// A new user for each test: tests don't depend on each other and can run in any order.
// The random part keeps emails unique between tests and between runs.
export function newUser(name = 'Test Parent'): TestUser {
  return {
    name,
    email: `e2e-${randomUUID()}@${TEST_EMAIL_DOMAIN}`,
    password: 'test-password-123',
  };
}

// Signs up through the form. The API logs the new user in, and the router opens the home page.
export async function signUp(page: Page, user: TestUser) {
  await page.goto('/register');
  await page.getByLabel('Name').fill(user.name);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign up' }).click();
  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
}

// Fills the login form. The page must already be on /login (with or without ?redirect=).
export async function logIn(page: Page, user: TestUser) {
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Log in' }).click();
}

// Creates a family with the form on the home page and returns the path of its page,
// such as /families/6f0c…
export async function createFamily(page: Page, name: string): Promise<string> {
  await page.getByLabel('Family name').fill(name);
  await page.getByRole('button', { name: 'Create family' }).click();
  await page.waitForURL(/\/families\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

// On a parent's family page: creates an invite link for the role and returns the full link.
// The token is taken from the API response: the field on screen may still show the previous
// link for a moment, and the test must not pick that one up.
export async function createInviteLink(
  page: Page,
  role: 'parent' | 'child' | 'guest',
): Promise<string> {
  await page.getByLabel('Role').selectOption(role);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && /\/invites$/.test(r.url())),
    page.getByRole('button', { name: 'Create invite link' }).click(),
  ]);
  const { token } = (await response.json()) as { token: string };
  const link = new URL(`/invite/${token}`, page.url()).href;
  await expect(page.getByLabel('Invite link')).toHaveValue(link);
  return link;
}

// Sign up and create a family in one step, for the tests that start on the family page
export async function signUpWithFamily(page: Page, familyName: string) {
  const user = newUser();
  await signUp(page, user);
  const familyPath = await createFamily(page, familyName);
  return { user, familyPath };
}

// ---- Boards (stage 2) ----

// A UUID inside a URL pattern
export const UUID = '[0-9a-f-]{36}';

export interface CreatedBoard {
  id: string;
  name: string;
  columns: { id: string; name: string }[];
}

// On a family page: creates a board with the form and returns the API's answer. The board's
// id and column ids are read from the response, not guessed from the screen. The app opens
// the board screen afterwards, so the helper waits for it.
export async function createBoard(page: Page, name: string): Promise<CreatedBoard> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/families\/[^/]+\/boards$/.test(r.url()),
    ),
    (async () => {
      await page.getByLabel('New board').fill(name);
      await page.getByRole('button', { name: 'Create board' }).click();
    })(),
  ]);
  const board = (await response.json()) as CreatedBoard;
  await page.waitForURL(new RegExp(`/boards/${UUID}$`));
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  return board;
}

// The column's heading reads "To do 2": the name and the number of cards, or "To do 1 of 2"
// while a filter is on
export function columnHeading(page: Page, name: string, count: string | number) {
  return page
    .getByRole('region', { name })
    .getByRole('heading', { name: `${name} ${count}`, exact: true });
}

// Adds a card with the "+ Add a card" form and waits until it is on the board. The form stays
// open afterwards, so it is closed with Cancel to leave the column tidy for the next call
export async function addCard(page: Page, column: string, title: string) {
  const region = page.getByRole('region', { name: column });
  await region.getByRole('button', { name: '+ Add a card' }).click();
  await region.getByLabel('Card title').fill(title);
  await region.getByRole('button', { name: 'Add card' }).click();
  await expect(region.getByRole('listitem').filter({ hasText: title })).toBeVisible();
  await region.getByRole('button', { name: 'Cancel' }).click();
}

// A card tile on the board (the <li> that holds the buttons)
export function tile(page: Page, title: string) {
  return page.getByRole('listitem').filter({ hasText: title });
}

// The tile's button that opens the card dialog, for the card with exactly this title ("Milk"
// does not find "Milk bread"). The <li> also has the drag handle, a button without text (its
// dots come from CSS), so the button with the title in its text is the tile
export function tileButton(page: Page, title: string) {
  return page
    .getByRole('listitem')
    .filter({ has: page.getByText(title, { exact: true }) })
    .getByRole('button')
    .filter({ hasText: title });
}

// For data the UI cannot make or check, the test calls the API itself. The access token lives
// only in the page's memory, so the test logs in with the `request` fixture. It has its own
// cookie jar, so it neither reads nor rotates the page's refresh cookie. Reload the page
// afterwards to see what changed.
export async function apiLogin(request: APIRequestContext, user: TestUser) {
  const res = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { accessToken: string; user: { id: string } };
  return { accessToken: body.accessToken, userId: body.user.id };
}

// Writes straight into the database, for data the API no longer accepts but an older release
// may have saved (a rule that got stricter). Only for rows of the test's own users
export async function sqlLikeAnOldRelease(query: string, params: unknown[]) {
  process.loadEnvFile(path.resolve(__dirname, '../../../.env'));
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(query, params);
  } finally {
    await client.end();
  }
}

export async function addCardViaApi(
  request: APIRequestContext,
  accessToken: string,
  columnId: string,
  data: { title: string; assigneeId?: string; dueDate?: string },
) {
  const res = await request.post(`/api/columns/${columnId}/cards`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data,
  });
  expect(res.status()).toBe(201);
}

// Holds the matching requests until the returned release() is called, to check what the page
// does while a request is running. Then they go on to the server ('continue') or get a 500
// ('fail'). Requests with another method pass through at once.
export async function holdRequests(
  page: Page,
  url: string,
  method: string,
  answer: 'continue' | 'fail',
): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.continue();
    await held;
    if (answer === 'continue') await route.continue();
    else await route.fulfill({ status: 500, json: { message: 'Simulated server failure' } });
  });
  return release;
}

// Waits until the page's socket is connected and the reload after connecting has started
// (data-connected on the top bar's status element, set by the connect handler). A change made
// after this reaches the page as an event; the socket's id goes with its requests. Not the
// page's "websocket" event: Engine.IO opens its WebSocket probe before the connection is set up
export async function liveConnected(page: Page) {
  await expect(page.locator('header.topbar [data-connected="true"]')).toBeAttached();
}

// For a test of what the page does when it doesn't know about a change yet, as when the live
// update about it was lost: the page's socket never reaches the API (Socket.IO starts with
// long-polling, which this blocks), so no event and no reload after a connect. Call it before the
// page logs in
export async function withoutLiveUpdates(page: Page) {
  await page.route('**/api/socket.io/**', (route) => route.abort());
}

// One board as the server keeps it, through the API (the shape tests need from it)
export interface BoardViaApi {
  columns: { name: string; cards: { id: string; title: string }[] }[];
}

export async function boardViaApi(
  request: APIRequestContext,
  accessToken: string,
  boardId: string,
): Promise<BoardViaApi> {
  const res = await request.get(`/api/boards/${boardId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  expect(res.ok()).toBe(true);
  return (await res.json()) as BoardViaApi;
}

// The id of a card on a board, found by its title through the API (the screen doesn't show ids)
export async function cardIdViaApi(
  request: APIRequestContext,
  accessToken: string,
  boardId: string,
  title: string,
): Promise<string> {
  const board = await boardViaApi(request, accessToken, boardId);
  const card = board.columns.flatMap((c) => c.cards).find((c) => c.title === title);
  expect(card, `card "${title}"`).toBeDefined();
  return card!.id;
}

// A card as the API returns it (the fields tests read). `version` is what a PATCH must send
export interface CardViaApi {
  id: string;
  columnId: string;
  title: string;
  description: string;
  assigneeId: string | null;
  dueDate: string | null;
  version: number;
}

// One card of a board with all its fields, found by its title through the API
export async function cardViaApi(
  request: APIRequestContext,
  accessToken: string,
  boardId: string,
  title: string,
): Promise<CardViaApi> {
  const board = await boardViaApi(request, accessToken, boardId);
  const cards = board.columns.flatMap((c) => c.cards) as CardViaApi[];
  const card = cards.find((c) => c.title === title);
  expect(card, `card "${title}"`).toBeDefined();
  return card!;
}

// Another person's edit of a card, through the API: no X-Socket-Id, so an open page hears it as a
// live update. `version` is the version the edit is made on; the answer is the saved card
export async function patchCardViaApi(
  request: APIRequestContext,
  accessToken: string,
  cardId: string,
  data: {
    version: number;
    title?: string;
    description?: string;
    assigneeId?: string | null;
    dueDate?: string | null;
  },
): Promise<CardViaApi> {
  const res = await request.patch(`/api/cards/${cardId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data,
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as CardViaApi;
}

// ---- Drag and drop (stage 2, step 5) ----

// The board as the server keeps it: column names with the card titles in their order. Keyed by
// name, so it is for boards whose columns have different names (two columns may share one)
export async function boardOrderViaApi(
  request: APIRequestContext,
  accessToken: string,
  boardId: string,
): Promise<Record<string, string[]>> {
  const board = await boardViaApi(request, accessToken, boardId);
  return Object.fromEntries(board.columns.map((c) => [c.name, c.cards.map((card) => card.title)]));
}

// ---- Roles, members and child login (stage 3, step 5) ----

// The id in a family path such as /families/6f0c…
export function familyIdOf(familyPath: string): string {
  return familyPath.split('/').pop()!;
}

const bearer = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });

// A new adult who joins the family through an invite with the given role. The invite is made
// by the parent (the token is the parent's access token) and the person signs up through the
// API. The test then logs them in on a page with `logInAs`.
export async function addMemberViaApi(
  request: APIRequestContext,
  parentToken: string,
  familyId: string,
  role: 'parent' | 'child' | 'guest',
  name: string,
): Promise<TestUser & { id: string; accessToken: string }> {
  const invite = await request.post(`/api/families/${familyId}/invites`, {
    headers: bearer(parentToken),
    data: { role, expiresInDays: 1 },
  });
  expect(invite.status()).toBe(201);
  const { token } = (await invite.json()) as { token: string };

  const user = newUser(name);
  const registered = await request.post('/api/auth/register', {
    data: { name: user.name, email: user.email, password: user.password },
  });
  expect(registered.status()).toBe(201);
  const { accessToken, user: me } = (await registered.json()) as {
    accessToken: string;
    user: { id: string };
  };

  const accepted = await request.post(`/api/invites/${token}/accept`, {
    headers: bearer(accessToken),
  });
  expect(accepted.status()).toBe(200);
  return { ...user, id: me.id, accessToken };
}

// A child account made by a parent, through the API
export async function createChildViaApi(
  request: APIRequestContext,
  parentToken: string,
  familyId: string,
  name: string,
  pin: string,
): Promise<{ userId: string }> {
  const res = await request.post(`/api/families/${familyId}/children`, {
    headers: bearer(parentToken),
    data: { name, pin },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { userId: string };
}

// A parent changes a member's role through the API
export async function changeRoleViaApi(
  request: APIRequestContext,
  parentToken: string,
  familyId: string,
  userId: string,
  role: 'parent' | 'child' | 'guest',
) {
  const res = await request.patch(`/api/families/${familyId}/members/${userId}`, {
    headers: bearer(parentToken),
    data: { role },
  });
  expect(res.status()).toBe(200);
}

// Logs a person in on a page that is on no session yet (a new browser context) and waits for
// the home page
export async function logInAs(page: Page, user: TestUser) {
  await page.goto('/login');
  await logIn(page, user);
  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
}

// A second person in their own browser context, as in invites.spec.ts. The caller closes
// the context when done (`page.context().close()`)
export async function anotherPerson(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const context = await browser.newContext({ baseURL });
  return context.newPage();
}

// The section of a page with this heading
export function sectionOf(page: Page, heading: string) {
  return page.locator('section', { has: page.getByRole('heading', { name: heading }) });
}

// On the members page of a parent: trusts this browser through the form. The API answer sets
// the httpOnly cookie, so the test waits for it and for the new row in the list.
export async function trustThisBrowser(page: Page, deviceName: string) {
  const devices = sectionOf(page, 'Trusted devices');
  await devices.getByLabel('Device name').fill(deviceName);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && /\/devices$/.test(r.url())),
    devices.getByRole('button', { name: 'Trust this browser' }).click(),
  ]);
  expect(response.status()).toBe(201);
  await expect(devices.getByRole('button', { name: `Revoke ${deviceName}` })).toBeVisible();
}

// Logs out with the top bar button and waits for the login page
export async function logOut(page: Page) {
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/login/);
}
