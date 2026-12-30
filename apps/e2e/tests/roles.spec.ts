import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import {
  addCard,
  addCardViaApi,
  addMemberViaApi,
  anotherPerson,
  apiLogin,
  cardIdViaApi,
  createBoard,
  createInviteLink,
  familyIdOf,
  liveConnected,
  logInAs,
  newUser,
  signUp,
  signUpWithFamily,
  tile,
  tileButton,
  UUID,
  withoutLiveUpdates,
} from './helpers';

// Controls by role (stage 3, step 5). Scenario numbers 73-78. A child and a guest have the same
// rights, so each test runs for both. The adult with the role joins through an invite.

const ROLES = ['child', 'guest'] as const;
const READ_ONLY_NOTE = 'You can only change cards you created or that are assigned to you.';

const cardDialog = (page: Page) => page.getByRole('dialog', { name: 'Card', exact: true });

// A parent (on `page`) with a family, a board "Chores" and two cards, and a second person with
// the role in their own browser context, already logged in. "Parent card" is the parent's,
// "Assigned card" is assigned to the member.
async function boardWithMember(
  page: Page,
  browser: Browser,
  baseURL: string | undefined,
  request: APIRequestContext,
  role: 'child' | 'guest',
  // false: the member's page gets no live updates (a test of what it does without them)
  live = true,
) {
  const { user: parent, familyPath } = await signUpWithFamily(page, 'The Testers');
  const familyId = familyIdOf(familyPath);
  const board = await createBoard(page, 'Chores');
  await addCard(page, 'To do', 'Parent card');
  const { accessToken } = await apiLogin(request, parent);
  const member = await addMemberViaApi(request, accessToken, familyId, role, 'Mia Member');
  await addCardViaApi(request, accessToken, board.columns[0].id, {
    title: 'Assigned card',
    assigneeId: member.id,
  });
  await page.reload();
  await expect(tile(page, 'Assigned card')).toBeVisible();

  const memberPage = await anotherPerson(browser, baseURL);
  if (!live) await withoutLiveUpdates(memberPage);
  await logInAs(memberPage, member);
  return { parent, familyPath, board, member, memberPage, token: accessToken };
}

for (const role of ROLES) {
  test(`73. a ${role} sees the family's boards but no "New board" form and no invites`, async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    const { familyPath, memberPage } = await boardWithMember(page, browser, baseURL, request, role);

    await memberPage.goto(familyPath);

    await expect(
      memberPage.getByText(`Your role: ${role === 'child' ? 'Child' : 'Guest'}`),
    ).toBeVisible();
    await expect(memberPage.getByRole('link', { name: 'Chores', exact: true })).toBeVisible();
    await expect(memberPage.getByLabel('New board')).toBeHidden();
    await expect(memberPage.getByRole('button', { name: 'Create board' })).toBeHidden();
    await expect(memberPage.getByRole('heading', { name: 'Invite to the family' })).toBeHidden();
    await expect(memberPage.getByRole('link', { name: 'Members page' })).toBeVisible();
    await memberPage.context().close();
  });

  test(`74. a ${role} gets no board or column controls on the board page`, async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    const { board, memberPage } = await boardWithMember(page, browser, baseURL, request, role);

    await memberPage.goto(`/boards/${board.id}`);

    await expect(memberPage.getByRole('heading', { name: 'Chores', level: 1 })).toBeVisible();
    await expect(memberPage.getByRole('region', { name: 'To do' })).toBeVisible();
    // Until the family (and with it my role) is loaded, the board hides every control from
    // everyone: wait for one that needs the role, or the checks below would pass at once
    await expect(memberPage.getByRole('button', { name: 'Move card Assigned card' })).toBeVisible();
    await expect(memberPage.getByRole('button', { name: 'Delete board' })).toBeHidden();
    await expect(memberPage.getByRole('button', { name: 'Rename board' })).toBeHidden();
    await expect(memberPage.getByRole('button', { name: /^Rename column/ })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: /^Delete column/ })).toHaveCount(0);
    await expect(memberPage.getByRole('button', { name: /^Move column/ })).toHaveCount(0);
    await expect(memberPage.getByLabel('New column')).toBeHidden();
    await expect(memberPage.getByRole('button', { name: '+ Add a card' }).first()).toBeVisible();
    await memberPage.context().close();
  });

  test(`75. a ${role} adds a card and may edit and delete it, and the card assigned to them`, async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    const { board, memberPage } = await boardWithMember(page, browser, baseURL, request, role);
    await memberPage.goto(`/boards/${board.id}`);

    await addCard(memberPage, 'To do', 'My card');
    await expect(memberPage.getByRole('button', { name: 'Move card My card' })).toBeVisible();
    await expect(memberPage.getByRole('button', { name: 'Move card Assigned card' })).toBeVisible();

    // Edit my own card
    await tileButton(memberPage, 'My card').click();
    const dialog = cardDialog(memberPage);
    // Editable, not only enabled: a read-only field is enabled too (test 76)
    await expect(dialog.getByLabel('Title')).toBeEditable();
    await dialog.getByLabel('Description').fill('Made by me');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();

    // The assigned card has the same controls
    await tileButton(memberPage, 'Assigned card').click();
    await expect(dialog.getByLabel('Title')).toBeEditable();
    await expect(dialog.getByLabel('Assignee')).toBeEditable();
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete card' })).toBeVisible();
    await expect(dialog.getByText(READ_ONLY_NOTE)).toBeHidden();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    // Delete my own card
    await tileButton(memberPage, 'My card').click();
    memberPage.once('dialog', (d) => void d.accept());
    await dialog.getByRole('button', { name: 'Delete card' }).click();
    await expect(tile(memberPage, 'My card')).toBeHidden();
    await memberPage.context().close();
  });

  test(`76. a ${role} cannot move someone else's card, and its dialog is read-only`, async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    const { board, memberPage } = await boardWithMember(page, browser, baseURL, request, role);
    await memberPage.goto(`/boards/${board.id}`);
    await expect(tile(memberPage, 'Parent card')).toBeVisible();
    // The role is known once my own card has its handle (see test 74)
    await expect(memberPage.getByRole('button', { name: 'Move card Assigned card' })).toBeVisible();

    await expect(memberPage.getByRole('button', { name: 'Move card Parent card' })).toHaveCount(0);

    await tileButton(memberPage, 'Parent card').click();
    const dialog = cardDialog(memberPage);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(READ_ONLY_NOTE)).toBeVisible();
    // Read-only, not disabled: the fields stay in the Tab order, so a keyboard user can read them
    for (const label of ['Title', 'Description', 'Assignee', 'Due date']) {
      await expect(dialog.getByLabel(label)).toBeEnabled();
      await expect(dialog.getByLabel(label)).not.toBeEditable();
    }
    await expect(dialog.getByLabel('Title')).toHaveValue('Parent card');
    await expect(dialog.getByLabel('Assignee')).toHaveValue('Nobody');
    await dialog.getByLabel('Title').focus();
    await memberPage.keyboard.press('Tab');
    await expect(dialog.getByLabel('Description')).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Save' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Delete card' })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    await memberPage.context().close();
  });
}

test('77. a parent sees every control on the board page', async ({ page }) => {
  await signUpWithFamily(page, 'The Testers');
  await createBoard(page, 'Chores');
  await addCard(page, 'To do', 'Parent card');

  await expect(page.getByRole('button', { name: 'Delete board' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rename board' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rename column To do' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete column To do' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Move column To do' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Move card Parent card' })).toBeVisible();
});

test('77a. if the family fails to load, the board says so, offers "Try again", and makes no claim about whose cards I may change', async ({
  page,
}) => {
  await signUpWithFamily(page, 'The Testers');
  const board = await createBoard(page, 'Chores');
  await addCard(page, 'To do', 'Parent card');

  // Open the board directly with the family request failing (the page has no family cached)
  await page.route(/\/api\/families\/[0-9a-f-]{36}$/, (route) =>
    route.fulfill({ status: 500, body: '{"message":"Internal server error"}' }),
  );
  await page.goto(`/boards/${board.id}`);
  const alert = page.getByRole('alert').filter({ hasText: 'Could not load the family' });
  // The client retries a 5xx a few times before giving up
  await expect(alert).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Delete board' })).toBeHidden();

  await tileButton(page, 'Parent card').click();
  const dialog = cardDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(READ_ONLY_NOTE)).toBeHidden();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.unroute(/\/api\/families\/[0-9a-f-]{36}$/);
  await alert.getByRole('button', { name: 'Try again' }).click();
  await expect(alert).toBeHidden();
  await expect(page.getByRole('button', { name: 'Delete board' })).toBeVisible();
});

test('77b. a member removed while the board is open gets "Board not found" once the family answers 404', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  // Without live updates: the event would reload the board itself (test 91). This is the page
  // that missed it and finds out from the family's 404
  const { board, familyPath, member, memberPage, token } = await boardWithMember(
    page,
    browser,
    baseURL,
    request,
    'guest',
    false,
  );
  // Cached data is fresh for 30 s: the test moves the page's clock instead of waiting
  await memberPage.clock.install();
  // The family is loaded at 0 s (the family page), the board at 25 s: both fresh
  await memberPage.goto(familyPath);
  await expect(memberPage.getByRole('link', { name: 'Chores', exact: true })).toBeVisible();
  await memberPage.clock.fastForward(25_000);
  await memberPage.getByRole('link', { name: 'Chores', exact: true }).click();
  await expect(memberPage).toHaveURL(`/boards/${board.id}`);
  await expect(memberPage.getByRole('button', { name: 'Move card Assigned card' })).toBeVisible();

  // A parent removes the guest. At 35 s the family is stale and the board still fresh: coming
  // back to the tab refetches only the family, which answers 404 now (its old data stays in
  // the cache). The board page then asks for the board again, which answers 404 too
  const res = await request.delete(`/api/families/${familyIdOf(familyPath)}/members/${member.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(204);
  await memberPage.clock.fastForward(10_000);
  const boardAgain = memberPage.waitForResponse(
    (r) => r.request().method() === 'GET' && r.url().endsWith(`/api/boards/${board.id}`),
  );
  await memberPage.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  expect((await boardAgain).status()).toBe(404);
  await expect(memberPage.getByText('Board not found.')).toBeVisible();
  await memberPage.context().close();
});

test('77c. a card a parent takes away while its dialog is open turns read-only, shows the card, not my text, and "Close" gets the focus', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { board, memberPage, token } = await boardWithMember(
    page,
    browser,
    baseURL,
    request,
    'child',
  );
  await memberPage.goto(`/boards/${board.id}`);
  await expect(memberPage.getByRole('button', { name: 'Move card Assigned card' })).toBeVisible();
  await liveConnected(memberPage);

  // The child edits the card assigned to them, without saving yet; the focus is on Save
  await tileButton(memberPage, 'Assigned card').click();
  const dialog = cardDialog(memberPage);
  await dialog.getByLabel('Title').fill('My unsaved title');
  await dialog.getByRole('button', { name: 'Save' }).focus();

  // A parent takes the card away (nobody is assigned now): the live update reloads the board
  const cardId = await cardIdViaApi(request, token, board.id, 'Assigned card');
  const res = await request.patch(`/api/cards/${cardId}`, {
    headers: { Authorization: `Bearer ${token}` },
    // The card was created with its assignee and not changed since: version 1
    data: { version: 1, assigneeId: null },
  });
  expect(res.status()).toBe(200);

  await expect(dialog.getByText(READ_ONLY_NOTE)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Save' })).toHaveCount(0);
  // The card as it is, not the text I typed
  await expect(dialog.getByLabel('Title')).toHaveValue('Assigned card');
  await expect(dialog.getByLabel('Title')).not.toBeEditable();
  await expect(dialog.getByLabel('Assignee')).toHaveValue('Nobody');
  // Save had the focus and went away: "Close" takes it
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  await memberPage.context().close();
});

test('78. a parent sees the "New board" form on the family page, a member who joined as child does not', async ({
  page,
  browser,
  baseURL,
}) => {
  await signUpWithFamily(page, 'The Testers');
  await expect(page.getByLabel('New board')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create board' })).toBeVisible();

  // Joined through the invite screen, not the API: the page refreshes its role by itself
  const link = await createInviteLink(page, 'child');
  const kidPage = await anotherPerson(browser, baseURL);
  await signUp(kidPage, newUser('Test Kid'));
  await kidPage.goto(link);
  await kidPage.getByRole('button', { name: 'Join family' }).click();
  await expect(kidPage).toHaveURL(new RegExp(`/families/${UUID}$`));
  await expect(kidPage.getByText('Your role: Child')).toBeVisible();
  await expect(kidPage.getByLabel('New board')).toBeHidden();
  await kidPage.context().close();
});
