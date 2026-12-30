import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  addCard,
  apiLogin,
  cardViaApi,
  createBoard,
  holdRequests,
  liveConnected,
  patchCardViaApi,
  signUpWithFamily,
  tile,
  tileButton,
  withoutLiveUpdates,
} from './helpers';

// Two people editing one card (stage 4, step 3). Scenario numbers 104-112. Every card has a
// version; an edit names the version it was made on, and the card dialog asks "save mine or take
// theirs" when someone saved a newer one while I was typing. "Someone else" is the same person
// through the API: a request without X-Socket-Id, so the page's own socket hears it like another
// member's change.

const NOTICE = 'Someone changed this card while you were editing it';

const cardDialog = (page: Page) => page.getByRole('dialog', { name: 'Card', exact: true });
// "Save" also matches "Save mine" as a substring: the plain button needs an exact name
const saveButton = (dialog: Locator) => dialog.getByRole('button', { name: 'Save', exact: true });
const noticeHeading = (dialog: Locator) => dialog.getByRole('heading', { name: NOTICE });
const noticeSection = (dialog: Locator) => dialog.getByRole('alert', { name: NOTICE });

async function openCard(page: Page, title: string) {
  await tileButton(page, title).click();
  await expect(cardDialog(page)).toBeVisible();
}

// The JSON body of every card PATCH the page sends, in order (the array fills as they go out)
function trackPatchBodies(page: Page): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && /\/api\/cards\/[^/]+$/.test(r.url())) {
      bodies.push(r.postDataJSON() as Record<string, unknown>);
    }
  });
  return bodies;
}

// Runs the action and returns the JSON body of the card PATCH it caused
async function patchBody(page: Page, action: () => Promise<void>) {
  const [request] = await Promise.all([
    page.waitForRequest((r) => r.method() === 'PATCH' && /\/api\/cards\/[^/]+$/.test(r.url())),
    action(),
  ]);
  return request.postDataJSON() as Record<string, unknown>;
}

// A user with a family, a board "Chores" and the card "Wash the car" (version 1), whose dialog is
// open. With live updates (the default) the page's socket is connected before the dialog opens;
// without them the page never hears about a change made elsewhere.
async function openedCard(page: Page, request: APIRequestContext, live = true) {
  if (!live) await withoutLiveUpdates(page);
  const { user } = await signUpWithFamily(page, 'The Testers');
  const board = await createBoard(page, 'Chores');
  await addCard(page, 'To do', 'Wash the car');
  if (live) await liveConnected(page);
  await openCard(page, 'Wash the car');
  const { accessToken } = await apiLogin(request, user);
  const card = await cardViaApi(request, accessToken, board.id, 'Wash the car');
  expect(card.version).toBe(1);
  return { user, board, accessToken, card, dialog: cardDialog(page) };
}

test('104. a change by someone else while I edit another field shows a notice; "Save mine" keeps both', async ({
  page,
  request,
}) => {
  const { dialog, accessToken, card } = await openedCard(page, request);
  const title = dialog.getByLabel('Title');
  await title.fill('Wash the red car');

  await patchCardViaApi(request, accessToken, card.id, {
    version: 1,
    description: 'Use the soft sponge',
  });

  // Only what they changed, and my text stays; the notice doesn't pull the focus away from
  // the field I am typing in
  await expect(noticeHeading(dialog)).toBeVisible();
  const notice = noticeSection(dialog);
  await expect(notice.getByRole('term')).toHaveText(['Description']);
  await expect(notice.getByRole('definition')).toHaveText(['Use the soft sponge']);
  await expect(title).toHaveValue('Wash the red car');
  await expect(title).toBeFocused();

  // Only my field goes, on their version
  const body = await patchBody(page, () =>
    notice.getByRole('button', { name: 'Save mine' }).click(),
  );
  expect(body).toEqual({ version: 2, title: 'Wash the red car' });
  await expect(dialog).toBeHidden();
  await expect(tile(page, 'Wash the red car')).toBeVisible();

  // The card has both: my title and their description
  await openCard(page, 'Wash the red car');
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the red car');
  await expect(dialog.getByLabel('Description')).toHaveValue('Use the soft sponge');
});

test('105. "Take theirs" shows their version, sends nothing and focuses the title; a later save goes through', async ({
  page,
  request,
}) => {
  const { dialog, accessToken, card } = await openedCard(page, request);
  const bodies = trackPatchBodies(page);
  await dialog.getByLabel('Title').fill('Wash the red car');

  await patchCardViaApi(request, accessToken, card.id, {
    version: 1,
    description: 'Use the soft sponge',
  });
  await expect(noticeHeading(dialog)).toBeVisible();

  // Focus is elsewhere, so the move to the title is the button's doing
  await dialog.getByRole('button', { name: 'Take theirs' }).click();
  await expect(noticeHeading(dialog)).toBeHidden();
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the car');
  await expect(dialog.getByLabel('Description')).toHaveValue('Use the soft sponge');
  await expect(dialog.getByLabel('Title')).toBeFocused();
  await expect(dialog).toBeVisible();

  // A new edit is made on their version: no conflict. (bodies also proves that "Take theirs"
  // itself sent nothing: it holds the one PATCH of this test)
  await dialog.getByLabel('Due date').fill('2030-11-30');
  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();
  expect(bodies).toEqual([{ version: 2, dueDate: '2030-11-30' }]);
  await expect(tile(page, 'Wash the car')).toContainText('Due Sat, 30 Nov 2030');
  await expect(tile(page, 'Wash the red car')).toBeHidden();
});

test('106. a change by someone else while I changed nothing just shows in the form, with no notice', async ({
  page,
  request,
}) => {
  const { dialog, accessToken, card } = await openedCard(page, request);
  const bodies = trackPatchBodies(page);

  await patchCardViaApi(request, accessToken, card.id, { version: 1, title: 'Wash the blue car' });

  // The new title in the field is the sign that the board was read again
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the blue car');
  await expect(noticeHeading(dialog)).toHaveCount(0);

  // Nothing of mine to save, even though the card changed: the dialog just closes
  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();
  expect(bodies).toEqual([]);
  await expect(tile(page, 'Wash the blue car')).toBeVisible();
});

test('107. a lost event: Save gets 409, the notice appears with the focus on it, "Save mine" succeeds', async ({
  page,
  request,
}) => {
  const { dialog, board, accessToken, card } = await openedCard(page, request, false);
  const bodies = trackPatchBodies(page);
  await dialog.getByLabel('Title').fill('Wash the red car');

  // The page doesn't hear about this one: the notice can only come from the answer to Save
  await patchCardViaApi(request, accessToken, card.id, { version: 1, dueDate: '2030-11-30' });

  // The failed save reloads the board in the background, which would bring their version too:
  // held back, the notice can only come from the body of the 409
  const releaseReload = await holdRequests(page, `**/api/boards/${board.id}`, 'GET', 'continue');
  const answered = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && /\/api\/cards\/[^/]+$/.test(r.url()),
  );
  await saveButton(dialog).click();
  expect((await answered).status()).toBe(409);

  await expect(noticeHeading(dialog)).toBeVisible();
  await expect(noticeHeading(dialog)).toBeFocused();
  const notice = noticeSection(dialog);
  await expect(notice.getByRole('term')).toHaveText(['Due date']);
  await expect(notice.getByRole('definition')).toHaveText([/30 Nov 2030/]);
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the red car');
  await expect(dialog).toBeVisible();
  // The board behind the dialog hasn't been read again yet: no due date on the tile
  await expect(tile(page, 'Wash the car')).not.toContainText('Due');
  releaseReload();

  await notice.getByRole('button', { name: 'Save mine' }).click();
  await expect(dialog).toBeHidden();
  expect(bodies).toEqual([
    { version: 1, title: 'Wash the red car' },
    { version: 2, title: 'Wash the red car' },
  ]);
  // Mine and theirs together
  await expect(tile(page, 'Wash the red car')).toContainText('Due Sat, 30 Nov 2030');
});

test('108. while the notice is shown, Save sends nothing and moves the focus to the notice', async ({
  page,
  request,
}) => {
  const { dialog, accessToken, card } = await openedCard(page, request);
  const bodies = trackPatchBodies(page);
  await dialog.getByLabel('Title').fill('Wash the red car');
  await patchCardViaApi(request, accessToken, card.id, {
    version: 1,
    description: 'Use the soft sponge',
  });
  await expect(noticeHeading(dialog)).toBeVisible();
  await expect(noticeHeading(dialog)).not.toBeFocused();

  await saveButton(dialog).click();

  await expect(noticeHeading(dialog)).toBeFocused();
  await expect(dialog).toBeVisible();
  // The click has been handled (the focus moved), and nothing went out
  expect(bodies).toEqual([]);
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the red car');
});

test('109. a move by someone else is not a change of the card: no notice, my save goes through', async ({
  page,
  request,
}) => {
  const { dialog, board, accessToken, card } = await openedCard(page, request);
  const bodies = trackPatchBodies(page);
  await dialog.getByLabel('Title').fill('Wash the red car');

  const moved = await request.post(`/api/cards/${card.id}/move`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: { columnId: board.columns[1].id, afterCardId: null },
  });
  expect(moved.ok()).toBe(true);

  // The dialog says where the card is now: the board was read again
  await expect(dialog.getByText(/^In In progress/)).toBeVisible();
  await expect(noticeHeading(dialog)).toHaveCount(0);
  await expect(dialog.getByLabel('Title')).toHaveValue('Wash the red car');

  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();
  // Still version 1: the move didn't change it
  expect(bodies).toEqual([{ version: 1, title: 'Wash the red car' }]);
  await expect(
    page.getByRole('region', { name: 'In progress' }).getByText('Wash the red car'),
  ).toBeVisible();
  const saved = await cardViaApi(request, accessToken, board.id, 'Wash the red car');
  expect(saved.columnId).toBe(board.columns[1].id);
  expect(saved.version).toBe(2);
});

test('110. both changed the same field: their title is in the notice, "Save mine" saves mine', async ({
  page,
  request,
}) => {
  const { dialog, board, accessToken, card } = await openedCard(page, request);
  await dialog.getByLabel('Title').fill('My title');

  await patchCardViaApi(request, accessToken, card.id, { version: 1, title: 'Their title' });

  await expect(noticeHeading(dialog)).toBeVisible();
  const notice = noticeSection(dialog);
  await expect(notice.getByRole('term')).toHaveText(['Title']);
  await expect(notice.getByRole('definition')).toHaveText(['Their title']);
  await expect(dialog.getByLabel('Title')).toHaveValue('My title');
  // Behind the dialog the board already shows theirs
  await expect(tile(page, 'Their title')).toBeAttached();

  const body = await patchBody(page, () =>
    notice.getByRole('button', { name: 'Save mine' }).click(),
  );
  expect(body).toEqual({ version: 2, title: 'My title' });
  await expect(dialog).toBeHidden();
  await expect(tile(page, 'My title')).toBeVisible();
  await expect(tile(page, 'Their title')).toBeHidden();
  expect((await cardViaApi(request, accessToken, board.id, 'My title')).version).toBe(3);
});

test('111. a 409 whose card has the same field values (changed and changed back) is retried silently', async ({
  page,
  request,
}) => {
  const { dialog, board, accessToken, card } = await openedCard(page, request, false);
  const bodies = trackPatchBodies(page);
  await dialog.getByLabel('Description').fill('Use the soft sponge');

  // Version 3 with the values of version 1: nothing for me to choose between
  await patchCardViaApi(request, accessToken, card.id, { version: 1, title: 'Temporary title' });
  await patchCardViaApi(request, accessToken, card.id, { version: 2, title: 'Wash the car' });

  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();

  // The first try met version 3; the second was made on it
  expect(bodies).toEqual([
    { version: 1, description: 'Use the soft sponge' },
    { version: 3, description: 'Use the soft sponge' },
  ]);
  const saved = await cardViaApi(request, accessToken, board.id, 'Wash the car');
  expect(saved.description).toBe('Use the soft sponge');
  expect(saved.version).toBe(4);
});

test('112. my own successful save never shows the notice, not even for a moment before closing', async ({
  page,
  request,
}) => {
  const { dialog } = await openedCard(page, request);
  await dialog.getByLabel('Title').fill('Wash the red car');
  await dialog.getByLabel('Description').fill('Use the soft sponge');

  // Every change of the page is checked before it is painted, so a one-frame flash is caught
  await page.evaluate((text) => {
    const w = window as unknown as { noticeSeen: boolean };
    w.noticeSeen = false;
    new MutationObserver(() => {
      if (document.body.textContent?.includes(text)) w.noticeSeen = true;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, NOTICE);

  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();
  await expect(tile(page, 'Wash the red car')).toBeVisible();

  expect(await page.evaluate(() => (window as unknown as { noticeSeen: boolean }).noticeSeen)).toBe(
    false,
  );
});

test('113. a 409 whose card already has my change (someone made it first) counts as saved', async ({
  page,
  request,
}) => {
  const { dialog, board, accessToken, card } = await openedCard(page, request, false);
  const bodies = trackPatchBodies(page);
  await dialog.getByLabel('Title').fill('Wash the red car');

  // The same title, and a due date I didn't touch: nothing of mine is missing from their version
  await patchCardViaApi(request, accessToken, card.id, {
    version: 1,
    title: 'Wash the red car',
    dueDate: '2030-11-30',
  });

  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();
  await expect(noticeHeading(dialog)).toHaveCount(0);
  // One try, nothing sent again
  expect(bodies).toEqual([{ version: 1, title: 'Wash the red car' }]);
  await expect(tile(page, 'Wash the red car')).toContainText('Due Sat, 30 Nov 2030');
  expect((await cardViaApi(request, accessToken, board.id, 'Wash the red car')).version).toBe(2);
});

test('114. a version taken quietly changes only the fields they changed, not what I typed in others', async ({
  page,
  request,
}) => {
  const { dialog, accessToken, card } = await openedCard(page, request);
  const title = dialog.getByLabel('Title');
  // Spaces the API would trim: not a change of the card, but what I typed
  await title.fill('Wash the car  ');

  await patchCardViaApi(request, accessToken, card.id, {
    version: 1,
    description: 'Use the soft sponge',
  });

  await expect(dialog.getByLabel('Description')).toHaveValue('Use the soft sponge');
  await expect(noticeHeading(dialog)).toHaveCount(0);
  await expect(title).toHaveValue('Wash the car  ');
});

test('115. the notice goes away while it has the focus (the card was deleted): Cancel takes it', async ({
  page,
  request,
}) => {
  const { dialog, accessToken, card } = await openedCard(page, request);
  await dialog.getByLabel('Title').fill('Wash the red car');
  await patchCardViaApi(request, accessToken, card.id, {
    version: 1,
    description: 'Use the soft sponge',
  });
  await noticeHeading(dialog).click();
  await expect(noticeHeading(dialog)).toBeFocused();

  const deleted = await request.delete(`/api/cards/${card.id}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  expect(deleted.status()).toBe(204);

  await expect(dialog.getByText('This card was deleted by someone else')).toBeVisible();
  await expect(noticeHeading(dialog)).toHaveCount(0);
  // Save is disabled for a deleted card, so the way out takes the focus, not <body>
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
});
