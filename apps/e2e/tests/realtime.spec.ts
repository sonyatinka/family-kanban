import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
  type WebSocketRoute,
} from '@playwright/test';
import {
  addCard,
  addCardViaApi,
  addMemberViaApi,
  anotherPerson,
  apiLogin,
  cardIdViaApi,
  changeRoleViaApi,
  columnHeading,
  createBoard,
  createChildViaApi,
  createFamily,
  createInviteLink,
  liveConnected,
  familyIdOf,
  logIn,
  logOut,
  sectionOf,
  signUpWithFamily,
  tile,
  tileButton,
  trustThisBrowser,
} from './helpers';

// Live updates (stage 4, step 2). Scenario numbers 86-100. None of these tests moves the clock,
// reloads a page or changes the focus: a change made by someone else must show up by itself,
// so every check is a plain `expect(...)` with the default timeout.

const NOT_FOUND_BOARD = 'Board not found.';
const NOT_FOUND_FAMILY = 'Family not found.';
const PAUSED = 'Live updates paused, reconnecting…';

const bearer = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });

// The page's WebSocket to /api/socket.io (test 95 checks that logout closes it). Start watching
// BEFORE the navigation or login that opens it. It opens as Engine.IO's probe, before the socket
// is connected: wait for that with liveConnected.
function watchSocket(page: Page) {
  return page.waitForEvent('websocket', (ws) => {
    const url = ws.url();
    return url.includes('/api/socket.io/') && url.includes('transport=websocket');
  });
}

// A parent (on `page`) with a family "The Testers" and a board "Chores" (columns To do,
// In progress, Done), and a second adult with `role`. The parent's token is returned for API
// calls made "by the parent".
async function familyWithMember(
  page: Page,
  request: APIRequestContext,
  role: 'parent' | 'child' | 'guest',
  withCard?: string,
) {
  const { user: parent, familyPath } = await signUpWithFamily(page, 'The Testers');
  const familyId = familyIdOf(familyPath);
  const board = await createBoard(page, 'Chores');
  if (withCard) await addCard(page, 'To do', withCard);
  const { accessToken: token } = await apiLogin(request, parent);
  const member = await addMemberViaApi(request, token, familyId, role, 'Mia Member');
  return { parent, familyPath, familyId, board, member, token };
}

// Logs the member in on a page of their own, which opens `path` through the login redirect
// (not a second page load, so the socket opened by the login stays the one in use), and waits
// until their socket is up.
async function memberOn(
  browser: Browser,
  baseURL: string | undefined,
  member: Parameters<typeof logIn>[1],
  path: string,
) {
  const page = await anotherPerson(browser, baseURL);
  await page.goto(`/login?redirect=${encodeURIComponent(path)}`);
  await logIn(page, member);
  await liveConnected(page);
  return page;
}

const invitesCard = (page: Page) => sectionOf(page, 'Invite to the family');

test("86. another member's new card appears on my board", async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { board, member } = await familyWithMember(page, request, 'child');
  const memberPage = await memberOn(browser, baseURL, member, `/boards/${board.id}`);
  await expect(memberPage.getByRole('heading', { name: 'Chores', level: 1 })).toBeVisible();
  await expect(columnHeading(memberPage, 'To do', 0)).toBeVisible();

  await addCard(page, 'To do', 'Buy milk');

  await expect(tile(memberPage, 'Buy milk')).toBeVisible();
  await expect(columnHeading(memberPage, 'To do', 1)).toBeVisible();
  await memberPage.context().close();
});

test("87. a card moved to another column moves on the other member's board", async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { board, member, token } = await familyWithMember(page, request, 'guest', 'Buy milk');
  const memberPage = await memberOn(browser, baseURL, member, `/boards/${board.id}`);
  await expect(columnHeading(memberPage, 'To do', 1)).toBeVisible();
  const cardId = await cardIdViaApi(request, token, board.id, 'Buy milk');

  const moved = await request.post(`/api/cards/${cardId}/move`, {
    headers: bearer(token),
    data: { columnId: board.columns[1].id, afterCardId: null },
  });
  expect(moved.ok()).toBe(true);

  await expect(columnHeading(memberPage, 'To do', 0)).toBeVisible();
  await expect(columnHeading(memberPage, 'In progress', 1)).toBeVisible();
  await expect(
    memberPage.getByRole('region', { name: 'In progress' }).getByText('Buy milk'),
  ).toBeVisible();
  await memberPage.context().close();
});

test('88. a renamed board shows the new name, a deleted board shows "Board not found"', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { board, member } = await familyWithMember(page, request, 'child');
  const memberPage = await memberOn(browser, baseURL, member, `/boards/${board.id}`);
  await expect(memberPage.getByRole('heading', { name: 'Chores', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'Rename board' }).click();
  await page.getByLabel('Board name').fill('Weekend jobs');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'Weekend jobs', level: 1 })).toBeVisible();
  await expect(memberPage.getByRole('heading', { name: 'Weekend jobs', level: 1 })).toBeVisible();

  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Delete board' }).click();
  await expect(page).toHaveURL(/\/families\//);
  await expect(memberPage.getByText(NOT_FOUND_BOARD)).toBeVisible();
  await memberPage.context().close();
});

test("89. a new board shows in the other member's list on the family page", async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { familyPath, member } = await familyWithMember(page, request, 'child');
  const memberPage = await memberOn(browser, baseURL, member, familyPath);
  await expect(memberPage.getByRole('link', { name: 'Chores', exact: true })).toBeVisible();

  await page.goto(familyPath);
  await createBoard(page, 'Holiday plans');

  await expect(memberPage.getByRole('link', { name: 'Holiday plans', exact: true })).toBeVisible();
  await memberPage.context().close();
});

test('90. a parent made a child loses the "New board" form without a reload', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { familyPath, familyId, member, token } = await familyWithMember(page, request, 'parent');
  const memberPage = await memberOn(browser, baseURL, member, familyPath);
  await expect(memberPage.getByText('Your role: Parent')).toBeVisible();
  await expect(memberPage.getByLabel('New board')).toBeVisible();

  await changeRoleViaApi(request, token, familyId, member.id, 'child');

  await expect(memberPage.getByText('Your role: Child')).toBeVisible();
  await expect(memberPage.getByLabel('New board')).toBeHidden();
  await expect(memberPage.getByRole('button', { name: 'Create board' })).toBeHidden();
  await memberPage.context().close();
});

test('91. a member removed from the family sees "Board not found" on the open board', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { board, familyId, member, token } = await familyWithMember(page, request, 'child');
  const memberPage = await memberOn(browser, baseURL, member, `/boards/${board.id}`);
  await expect(memberPage.getByRole('heading', { name: 'Chores', level: 1 })).toBeVisible();

  const removed = await request.delete(`/api/families/${familyId}/members/${member.id}`, {
    headers: bearer(token),
  });
  expect(removed.status()).toBe(204);

  await expect(memberPage.getByText(NOT_FOUND_BOARD)).toBeVisible();
  await expect(memberPage.getByRole('heading', { name: 'Chores', level: 1 })).toBeHidden();
  await memberPage.context().close();
});

test("92. an invite made in one tab appears in the same person's other tab", async ({
  page,
  context,
}) => {
  const { familyPath } = await signUpWithFamily(page, 'The Testers');
  await liveConnected(page);

  const tab2 = await context.newPage();
  await tab2.goto(familyPath);
  await expect(tab2.getByRole('heading', { name: 'Invite to the family' })).toBeVisible();
  await liveConnected(tab2);
  await expect(invitesCard(tab2).getByRole('listitem')).toHaveCount(0);

  await createInviteLink(page, 'child');

  // The tab that made it still shows it (its own mutation reloads the list), and the other
  // tab hears about it
  await expect(invitesCard(page).getByRole('listitem')).toHaveCount(1);
  await expect(invitesCard(tab2).getByRole('listitem')).toHaveCount(1);
});

test('93. a change request carries the socket id', async ({ page }) => {
  await signUpWithFamily(page, 'The Testers');
  await createBoard(page, 'Chores');
  await liveConnected(page);

  const sent = page.waitForRequest(
    (r) => r.method() === 'POST' && /\/columns\/[^/]+\/cards$/.test(r.url()),
  );
  await addCard(page, 'To do', 'Buy milk');

  const headers = await (await sent).allHeaders();
  expect(headers['x-socket-id']).toBeTruthy();
});

test('94. a paused connection shows a notice; after reconnecting the board is read again', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  // 5 s until the notice, then the reconnect with its back-off
  test.setTimeout(90_000);
  const { board, member, token } = await familyWithMember(page, request, 'child');
  // The member's socket goes through the test, which can cut it: while `cut`, its long-polling
  // requests fail and a new WebSocket is closed at once, and the open one is closed on both sides
  // here. Not context.setOffline: on localhost engine.io-client ignores the browser's "offline"
  // event, and going back online fires "online", on which TanStack Query reloads stale data by
  // itself, so the test couldn't tell that from the reload after reconnecting
  const memberPage = await anotherPerson(browser, baseURL);
  let cut = false;
  await memberPage.route('**/api/socket.io/**', (route) =>
    cut ? route.abort() : route.continue(),
  );
  const routes: Array<{ page: WebSocketRoute; server: WebSocketRoute }> = [];
  let upgraded!: () => void;
  const switched = new Promise<void>((resolve) => (upgraded = resolve));
  await memberPage.routeWebSocket(/\/api\/socket\.io\//, (ws) => {
    if (cut) return void ws.close();
    const server = ws.connectToServer();
    routes.push({ page: ws, server });
    server.onMessage((message) => ws.send(message));
    ws.onMessage((message) => {
      server.send(message);
      // Engine.IO starts with long-polling and probes the WebSocket before it switches: "5" is
      // the switch. A WebSocket cut during the probe is only a failed upgrade, after which the
      // client carries on with long-polling and notices nothing
      if (message === '5') upgraded();
    });
  });
  await memberPage.goto(`/login?redirect=${encodeURIComponent(`/boards/${board.id}`)}`);
  await logIn(memberPage, member);
  await switched;
  await expect(memberPage.getByRole('heading', { name: 'Chores', level: 1 })).toBeVisible();
  const paused = memberPage
    .locator('header.topbar')
    .getByRole('status')
    .filter({ hasText: PAUSED });
  await expect(paused).toBeHidden();

  // Cut off: no new connections, and the open one closed on both sides
  cut = true;
  for (const route of routes.splice(0)) {
    await route.page.close();
    await route.server.close();
  }
  await expect(paused).toBeVisible({ timeout: 15_000 });

  // A card added while the member is cut off: no event reaches them, only the reload after the
  // reconnect can bring it
  await addCardViaApi(request, token, board.columns[0].id, { title: 'Missed card' });

  cut = false;
  await expect(paused).toBeHidden({ timeout: 30_000 });
  await expect(tile(memberPage, 'Missed card')).toBeVisible();
  await memberPage.context().close();
});

test('95. logging out closes the socket', async ({ page }) => {
  const socket = watchSocket(page);
  await signUpWithFamily(page, 'The Testers');
  const ws = await socket;
  expect(ws.isClosed()).toBe(false);

  await logOut(page);

  await expect.poll(() => ws.isClosed()).toBe(true);
});

test("96. a new PIN ends the child's session on the child's open page", async ({
  page,
  request,
}) => {
  // The parent trusts this browser and logs out; the child logs in with the PIN (test 80)
  const { user, familyPath } = await signUpWithFamily(page, 'The Testers');
  const familyId = familyIdOf(familyPath);
  const { accessToken } = await apiLogin(request, user);
  const child = await createChildViaApi(request, accessToken, familyId, 'Kiddo', '1234');
  await page.goto(`${familyPath}/members`);
  await trustThisBrowser(page, 'Kitchen tablet');
  await logOut(page);

  await page.getByRole('button', { name: 'Kiddo' }).click();
  await page.getByLabel('PIN').fill('1234');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByRole('heading', { name: 'Hi, Kiddo' })).toBeVisible();
  await liveConnected(page);

  // The parent (through the API, a session of its own) sets a new PIN: the child's sessions end
  const changed = await request.put(`/api/families/${familyId}/children/${child.userId}/pin`, {
    headers: bearer(accessToken),
    data: { pin: '654321' },
  });
  expect(changed.ok()).toBe(true);

  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('heading', { name: 'Log in', level: 1 })).toBeVisible();
});

test("97. a family made in another tab of the same person appears in the first tab's list", async ({
  page,
  context,
}) => {
  await signUpWithFamily(page, 'The Testers');
  // Load the home page again (a new socket), and wait until that socket is up
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'The Testers', exact: true })).toBeVisible();
  await liveConnected(page);

  const tab2 = await context.newPage();
  await tab2.goto('/');
  await tab2.getByRole('button', { name: 'Create another family' }).click();
  await createFamily(tab2, 'The Second Family');

  await expect(page.getByRole('link', { name: 'The Second Family', exact: true })).toBeVisible();
});

test('98. a member removed while on the family page sees "Family not found"', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { familyPath, familyId, member, token } = await familyWithMember(page, request, 'guest');
  const memberPage = await memberOn(browser, baseURL, member, familyPath);
  await expect(memberPage.getByRole('heading', { name: 'The Testers', level: 1 })).toBeVisible();

  const removed = await request.delete(`/api/families/${familyId}/members/${member.id}`, {
    headers: bearer(token),
  });
  expect(removed.status()).toBe(204);

  await expect(memberPage.getByText(NOT_FOUND_FAMILY)).toBeVisible();
  await memberPage.context().close();
});

test('99. a card deleted elsewhere while its dialog is open says so at once and keeps my text', async ({
  page,
  request,
}) => {
  const { user } = await signUpWithFamily(page, 'The Testers');
  const board = await createBoard(page, 'Chores');
  await liveConnected(page);
  await addCard(page, 'To do', 'Wash the car');
  await tileButton(page, 'Wash the car').click();
  const dialog = page.getByRole('dialog', { name: 'Card', exact: true });
  await dialog.getByLabel('Title').fill('Wash the red car');

  // Deleted by someone else (here: the same person through the API, which sends no socket id,
  // so this tab hears it like another member's change)
  const { accessToken } = await apiLogin(request, user);
  const cardId = await cardIdViaApi(request, accessToken, board.id, 'Wash the car');
  const deleted = await request.delete(`/api/cards/${cardId}`, { headers: bearer(accessToken) });
  expect(deleted.status()).toBe(204);

  // Without a Save: the board was read again on the event (C13 is the page that missed it)
  await expect(dialog.getByText('This card was deleted by someone else.')).toBeVisible();
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the red car');
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  await expect(tile(page, 'Wash the car')).toBeHidden();
});

test("100. a member who leaves is no longer the assignee on the others' open board", async ({
  page,
  request,
}) => {
  const { familyId, board, member, token } = await familyWithMember(page, request, 'guest');
  await addCardViaApi(request, token, board.columns[0].id, {
    title: 'Walk the dog',
    assigneeId: member.id,
  });
  const card = tile(page, 'Walk the dog');
  await expect(card).toContainText('Mia Member');

  const left = await request.post(`/api/families/${familyId}/leave`, {
    headers: bearer(member.accessToken),
  });
  expect(left.status()).toBe(204);

  // The API cleared the assignee: the board is read again, not only the family (whose member
  // list alone would turn the name into "Assigned")
  await expect(card).toBeVisible();
  await expect(card).not.toContainText('Mia Member');
  await expect(card).not.toContainText('Assigned');
});
