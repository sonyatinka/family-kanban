import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  addCard,
  addCardViaApi,
  apiLogin,
  boardOrderViaApi,
  columnHeading,
  createBoard,
  holdRequests,
  logIn,
  signUpWithFamily,
  tile,
  tileButton,
  withoutLiveUpdates,
} from './helpers';

// Drag and drop (stage 2, step 5). Scenario numbers start with D.
// dnd-kit listens to pointer events and needs real intermediate moves: a mouse down, a small
// move to pass the 5 px activation distance, then moves to the target and a mouse up.

interface Point {
  x: number;
  y: number;
}

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  expect(b, 'element has a box').not.toBeNull();
  return b!;
}

async function centerOf(locator: Locator): Promise<Point> {
  const b = await box(locator);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

// Presses on the source, drags to the target and releases. Returns when the drop animation is
// over: for 50 ms after a drop dnd-kit swallows every click on the page (so that the drop
// doesn't open a card), and the same item can't be picked up while it flies to its place. A
// person doesn't click that fast; a test does, and its click would be lost
async function dragBetween(page: Page, from: Point, to: Point) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // The first small move passes the activation distance (5 px)
  await page.mouse.move(from.x + 10, from.y + 10, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  // One more tiny move on the target, so dnd-kit recomputes the collision there
  await page.mouse.move(to.x + 1, to.y + 1);
  await page.mouse.up();
  await dropAnimationDone(page);
}

type Target =
  | { card: string; half: 'upper' | 'lower' }
  | { column: string } // an empty area of the column, near "+ Add a card"
  | { columnHead: string };

async function targetPoint(page: Page, target: Target): Promise<Point> {
  if ('card' in target) {
    const b = await box(tile(page, target.card));
    return { x: b.x + b.width / 2, y: b.y + b.height * (target.half === 'upper' ? 0.25 : 0.75) };
  }
  if ('column' in target) {
    const region = page.getByRole('region', { name: target.column });
    return centerOf(region.getByRole('button', { name: '+ Add a card' }));
  }
  return centerOf(page.getByRole('region', { name: target.columnHead }).getByRole('heading'));
}

async function dragCard(page: Page, title: string, target: Target) {
  const from = await centerOf(tile(page, title));
  await dragBetween(page, from, await targetPoint(page, target));
}

async function dragColumn(page: Page, name: string, onto: string) {
  const from = await centerOf(page.getByRole('region', { name }).getByRole('heading'));
  await dragBetween(page, from, await targetPoint(page, { columnHead: onto }));
}

// After a drop, dnd-kit flies the copy under the pointer to the item's place (about 250 ms);
// until it is gone, the same item can't be picked up again
async function dropAnimationDone(page: Page) {
  await expect(page.locator('.drag-overlay')).toHaveCount(0);
}

// Picks an item up with the keyboard: Space on its drag handle. dnd-kit starts the drag (and
// announces it) at once, but listens to the arrow keys only from its next task on (a
// setTimeout in KeyboardSensor). An arrow pressed before that is lost, which happens when the
// browser is busy; waiting for one setTimeout here lets dnd-kit's run first
async function pickUpWithKeyboard(page: Page, handle: Locator) {
  await handle.focus();
  await page.keyboard.press('Space');
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

// Lets a drop that sends nothing finish: two animation frames are enough for dnd-kit's
// pointer-up handling and React's re-render
async function settle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

// The card tiles of a column, in the order shown
function cardsIn(page: Page, column: string) {
  return page.getByRole('region', { name: column }).getByRole('listitem');
}

// Collects the move requests (cards and columns), to prove that nothing was sent
function trackMoves(page: Page): string[] {
  const moves: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/(cards|columns)\/[^/]+\/move$/.test(r.url())) {
      moves.push(r.url());
    }
  });
  return moves;
}

// Signs up, makes a board and fills its columns through the API (faster than the form).
// Cards are added one after another, so their order is the order in the lists.
async function boardWithCards(
  page: Page,
  request: APIRequestContext,
  cards: Record<string, string[]>,
) {
  // No live updates: these tests hold and count the board's requests, and the reload after the
  // socket connects would be one more (the moves' own reloads are what they check)
  await withoutLiveUpdates(page);
  const { user } = await signUpWithFamily(page, 'The Testers');
  const board = await createBoard(page, 'Chores');
  const { accessToken } = await apiLogin(request, user);
  for (const [column, titles] of Object.entries(cards)) {
    const columnId = board.columns.find((c) => c.name === column)!.id;
    for (const title of titles) await addCardViaApi(request, accessToken, columnId, { title });
  }
  await page.reload();
  // The board is on screen again (also when no cards were asked for: a test that holds the
  // board's reloads right after this must not catch the first load)
  await expect(page.getByRole('region', { name: 'To do' })).toBeVisible();
  for (const [column, titles] of Object.entries(cards)) {
    await expect(columnHeading(page, column, titles.length)).toBeVisible();
  }
  return { board, accessToken, user };
}

test('D1. dragging a card to an empty column moves it at once and the server keeps it', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });

  await dragCard(page, 'Bravo', { column: 'In progress' });

  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo']);
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(columnHeading(page, 'To do', 1)).toBeVisible();
  await expect(columnHeading(page, 'In progress', 1)).toBeVisible();

  // A reload shows what the server saved, not what the page remembers
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo']);
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
});

test('D2. reordering inside a column: the dragged card takes the other card place', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo', 'Charlie'] });

  await dragCard(page, 'Charlie', { card: 'Alpha', half: 'upper' });

  await expect(cardsIn(page, 'To do')).toHaveText(['Charlie', 'Alpha', 'Bravo']);
  await page.reload();
  await expect(cardsIn(page, 'To do')).toHaveText(['Charlie', 'Alpha', 'Bravo']);
});

// Like inside a column, a card dropped on another card takes its place, and that card moves
// down. So the way to put a card between Bravo and Charlie is to drop it on Charlie
test('D3. a card dropped on a card of another column takes its place', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, {
    'To do': ['Alpha'],
    'In progress': ['Bravo', 'Charlie'],
  });

  await dragCard(page, 'Alpha', { card: 'Charlie', half: 'upper' });

  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo', 'Alpha', 'Charlie']);
  await expect(columnHeading(page, 'To do', 0)).toBeVisible();
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo', 'Alpha', 'Charlie']);
});

test('D4. a plain click still opens the card dialog; a drag does not', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const dialog = page.getByRole('dialog', { name: 'Card', exact: true });

  await tile(page, 'Alpha')
    .getByRole('button', { name: /^Alpha/ })
    .click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // The click that browsers send after a mouse up on the same element must be swallowed
  await dragCard(page, 'Alpha', { column: 'Done' });
  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
  await settle(page);
  await expect(dialog).toBeHidden();
});

test('D5. keyboard: Space, ArrowRight, Space moves a card to the next column', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });

  await pickUpWithKeyboard(page, page.getByRole('button', { name: 'Move card Alpha' }));
  // dnd-kit's own live region (the filters have another role="status"). Right after "Picked up
  // card Alpha." it announces where the card is, so only check that the card is named.
  // The exact wording may change
  await expect(page.locator('[id^="DndLiveRegion"]')).toContainText('card Alpha', {
    ignoreCase: true,
  });
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');

  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'To do')).toHaveText(['Bravo']);
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'To do')).toHaveText(['Bravo']);
});

test('D5b. keyboard: Escape cancels the move and sends no request', async ({ page, request }) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });
  const moves = trackMoves(page);

  await pickUpWithKeyboard(page, page.getByRole('button', { name: 'Move card Alpha' }));
  await page.keyboard.press('ArrowRight');
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await page.keyboard.press('Escape');

  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha', 'Bravo']);
  await expect(cardsIn(page, 'In progress')).toHaveCount(0);
  await settle(page);
  expect(moves).toEqual([]);
});

test('D6. dragging the "Done" column before "To do" changes the order and keeps it', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, {});
  const names = page.getByRole('region').getByRole('heading', { level: 2 });
  await expect(names).toHaveText([/^To do/, /^In progress/, /^Done/]);

  await dragColumn(page, 'Done', 'To do');

  await expect(names).toHaveText([/^Done/, /^To do/, /^In progress/]);
  await page.reload();
  await expect(names).toHaveText([/^Done/, /^To do/, /^In progress/]);
});

test('D6b. keyboard: ArrowLeft twice on "Move column Done" puts it first', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, {});
  const names = page.getByRole('region').getByRole('heading', { level: 2 });

  // Each key waits for the announcement of the new place, as a screen reader user does: a key
  // pressed before dnd-kit has taken in the previous move starts from the old place
  const announced = page.locator('[id^="DndLiveRegion"]');
  await pickUpWithKeyboard(page, page.getByRole('button', { name: 'Move column Done' }));
  await expect(announced).toContainText('position 3 of 3');
  await page.keyboard.press('ArrowLeft');
  await expect(announced).toContainText('position 2 of 3');
  await page.keyboard.press('ArrowLeft');
  await expect(announced).toContainText('position 1 of 3');
  await page.keyboard.press('Space');

  await expect(names).toHaveText([/^Done/, /^To do/, /^In progress/]);
  await page.reload();
  await expect(names).toHaveText([/^Done/, /^To do/, /^In progress/]);
});

test('D7. the card is already in the new column while the request is still running', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  await dragCard(page, 'Alpha', { column: 'In progress' });

  // The request is held, so this is the optimistic state, not the server's answer
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(columnHeading(page, 'To do', 0)).toBeVisible();

  const answered = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/api\/cards\/[^/]+\/move$/.test(r.url()),
  );
  release();
  expect((await answered).status()).toBe(200);

  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D8. a 409 puts the card back and shows an alert; the next drag removes the alert', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  await page.route('**/api/cards/*/move', (route) =>
    route.fulfill({
      status: 409,
      json: { statusCode: 409, message: 'The board has changed, reload it' },
    }),
  );

  await dragCard(page, 'Alpha', { column: 'In progress' });

  await expect(page.getByRole('alert')).toHaveText(
    'The board changed meanwhile, so it went back. Try again on the updated board.',
  );
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'In progress')).toHaveCount(0);

  // The server is fine again; the alert goes away as soon as a new drag starts
  await page.unroute('**/api/cards/*/move');
  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(page.getByRole('alert')).toBeHidden();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D8b. a failed move (500) puts the card back and shows the API message', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  release();

  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'In progress')).toHaveCount(0);
});

test('D9. dropping a card on its own place sends no request', async ({ page, request }) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });
  const moves = trackMoves(page);

  // Pick Alpha up, move away a little and come back to where it started
  const from = await centerOf(tile(page, 'Alpha'));
  await dragBetween(page, from, from);
  await settle(page);

  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha', 'Bravo']);
  expect(moves).toEqual([]);
});

test('D10. with a filter on, a dragged card lands right after the visible card above it', async ({
  page,
  request,
}) => {
  const { board, accessToken } = await boardWithCards(page, request, {
    'To do': ['Apple one', 'Banana', 'Apple two', 'Apple three'],
  });
  await page.getByRole('search').getByLabel('Search cards').fill('Apple');
  await expect(cardsIn(page, 'To do')).toHaveText(['Apple one', 'Apple two', 'Apple three']);

  // Apple one goes below Apple two; Banana is hidden between them on the server
  await dragCard(page, 'Apple one', { card: 'Apple two', half: 'lower' });
  await expect(cardsIn(page, 'To do')).toHaveText(['Apple two', 'Apple one', 'Apple three']);

  await expect
    .poll(async () => (await boardOrderViaApi(request, accessToken, board.id))['To do'])
    .toEqual(['Banana', 'Apple two', 'Apple one', 'Apple three']);
});

// ---- Found by the code review: moves while other things change the board ----

// Records every column a card is shown in, in order, without repeats. A MutationObserver
// callback runs after each change of the page and before the browser paints, so even a card
// that goes back to its old column for a single frame shows up in the list
async function watchCard(page: Page, title: string): Promise<() => Promise<string[]>> {
  await page.evaluate((title) => {
    const seen: string[] = [];
    const record = () => {
      const li = [...document.querySelectorAll('section[data-column-id] li')].find(
        (el) => el.querySelector('.card-title')?.textContent === title,
      );
      const column = li?.closest('section')?.getAttribute('aria-label') ?? '(nowhere)';
      if (seen.at(-1) !== column) seen.push(column);
    };
    record();
    new MutationObserver(record).observe(document.body, { childList: true, subtree: true });
    (window as unknown as Record<string, string[]>)[`seen:${title}`] = seen;
  }, title);
  return () =>
    page.evaluate(
      (title) => (window as unknown as Record<string, string[]>)[`seen:${title}`],
      title,
    );
}

type AnyResponse = { request(): { method(): string }; url(): string };

// A board GET, the reload the app makes after a change
const boardReload = (r: AnyResponse) =>
  r.request().method() === 'GET' && /\/api\/boards\/[^/]+$/.test(r.url());

// The answer to a card move
const moveAnswer = (r: AnyResponse) =>
  r.request().method() === 'POST' && /\/api\/cards\/[^/]+\/move$/.test(r.url());

test('D11. a reload caused by another change does not put a moving card back', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // Watched from the drop on: during the drag the card is shown wherever the pointer is, and
  // on a busy machine the stepped mouse moves can take it back and forth over the border
  const seen = await watchCard(page, 'Alpha');

  // Adding a card reloads the board while the move is held: the server still has Alpha in
  // "To do", and that is what the reload brings
  const reloaded = page.waitForResponse(boardReload);
  await addCard(page, 'Done', 'Bravo');
  await reloaded;
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);

  const moved = page.waitForResponse(moveAnswer);
  release();
  expect((await moved).status()).toBe(200);
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // Not even for a frame back in "To do". (Read before the reload, which clears the page)
  expect(await seen()).toEqual(['In progress']);
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D12. a failed move puts the card back without erasing a card added meanwhile', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // The board is reloaded with the new card while the move is still on its way
  const reloaded = page.waitForResponse(boardReload);
  await addCard(page, 'Done', 'Bravo');
  await reloaded;
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);

  // From now on reloads are held: the screen can only show what it already has
  const releaseReloads = await holdRequests(page, '**/api/boards/*', 'GET', 'continue');
  const seenBravo = await watchCard(page, 'Bravo');
  release();

  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'In progress')).toHaveCount(0);
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  expect(await seenBravo()).toEqual(['Done']);
  releaseReloads();
});

test('D13. two moves in a row: both cards stay where they were dropped', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  // Each card is watched from its drop on: during the drag it is shown in every column it
  // passes over (Bravo crosses "In progress" on its way to "Done"), which is right
  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  const seenAlpha = await watchCard(page, 'Alpha');
  await dragCard(page, 'Bravo', { column: 'Done' });
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  const seenBravo = await watchCard(page, 'Bravo');

  // Both answers, then the reload after the last move
  let answers = 0;
  const bothAnswered = new Promise<void>((resolve) =>
    page.on('response', (r) => {
      if (moveAnswer(r) && ++answers === 2) resolve();
    }),
  );
  const reloaded = page.waitForResponse(boardReload);
  release();
  await bothAnswered;
  await reloaded;
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  expect(await seenAlpha()).toEqual(['In progress']);
  expect(await seenBravo()).toEqual(['Done']);
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
});

// Moves waiting behind a failed move are undone (D21); a move made after the failure is a new
// decision on the board as it is then, and goes to the server as usual
test('D14. after a failed move, the next move is sent as usual', async ({ page, request }) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });
  // The first move request fails; the next ones go to the server
  let moves = 0;
  await page.route('**/api/cards/*/move', async (route) => {
    if (++moves > 1) return route.continue();
    await route.fulfill({ status: 500, json: { message: 'Simulated server failure' } });
  });

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha', 'Bravo']);

  const answered = page.waitForResponse(moveAnswer);
  await dragCard(page, 'Bravo', { column: 'Done' });
  expect((await answered).status()).toBe(200);
  // From the drop on (see D13)
  const seenBravo = await watchCard(page, 'Bravo');
  await expect(page.getByRole('alert')).toBeHidden();
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  expect(await seenBravo()).toEqual(['Done']);
  await page.reload();
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
});

test('D15. a quick flick into another column, released at once, lands there', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const from = await centerOf(tile(page, 'Alpha'));
  const to = await targetPoint(page, { column: 'In progress' });

  // Past the 5 px threshold, then one jump to the target and the button up right away:
  // dnd-kit may report the column change and the drop before React has re-rendered
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y + 10, { steps: 2 });
  await page.mouse.move(to.x, to.y);
  await page.mouse.up();

  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D16. tileButton finds the card with exactly this title, not one that starts with it', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Milk bread', 'Milk'] });
  await tileButton(page, 'Milk').click();
  const dialog = page.getByRole('dialog', { name: 'Card', exact: true });
  await expect(dialog.getByLabel('Title')).toHaveValue('Milk');
});

// ---- Found by the second review: the order of requests and reloads ----

// Holds back the answer to the next board reload: the server answers at once (with the board
// as it is now, before whatever comes next), and the page gets that answer on release().
// The page may cancel the request meanwhile; then the answer goes nowhere
async function holdNextReload(page: Page): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let taken = false;
  await page.route('**/api/boards/*', async (route) => {
    if (route.request().method() !== 'GET' || taken) return route.continue();
    taken = true;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => undefined);
  });
  return release;
}

// Starts adding a card with the form and doesn't wait for it: the button says "Adding…" until
// the board with the new card is in the cache
async function startAddingCard(page: Page, column: string, title: string) {
  const region = page.getByRole('region', { name: column });
  await region.getByRole('button', { name: '+ Add a card' }).click();
  await region.getByLabel('Card title').fill(title);
  await region.getByRole('button', { name: 'Add card' }).click();
  await expect(region.getByRole('button', { name: 'Adding…' })).toBeVisible();
  return region;
}

test('D17. two quick moves go to the server one after another, in the order they were made', async ({
  page,
  request,
}) => {
  const { board, accessToken } = await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const columnIds = Object.fromEntries(board.columns.map((c) => [c.name, c.id]));
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/cards\/[^/]+\/move$/.test(r.url())) {
      sent.push((r.postDataJSON() as { columnId: string }).columnId);
    }
  });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // The same card again (dragCard has waited for the drop animation, see dragBetween)
  await dragCard(page, 'Alpha', { column: 'Done' });
  // The second move is on screen at once, but its request waits for the first one
  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
  await settle(page);
  expect(sent).toEqual([columnIds['In progress']]);

  release();
  await expect.poll(() => sent).toEqual([columnIds['In progress'], columnIds['Done']]);
  await expect
    .poll(async () => (await boardOrderViaApi(request, accessToken, board.id))['Done'])
    .toEqual(['Alpha']);
  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
});

test('D18. an old reload that answers after a move is saved does not put the card back', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Charlie'] });
  // Each move request waits for its own release
  const releases: (() => void)[] = [];
  await page.route('**/api/cards/*/move', async (route) => {
    await new Promise<void>((resolve) => releases.push(resolve));
    await route.continue();
  });

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  const seenAlpha = await watchCard(page, 'Alpha');
  // A reload starts now, while the move is not saved: its answer has Alpha in "To do", and it
  // is held back
  const releaseOldReload = await holdNextReload(page);
  await startAddingCard(page, 'Done', 'Bravo');
  // A second move is waiting too
  await dragCard(page, 'Charlie', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha', 'Charlie']);

  // The first move is saved; then the old answer arrives
  await expect.poll(() => releases.length).toBe(1);
  const firstSaved = page.waitForResponse(moveAnswer);
  releases[0]();
  await firstSaved;
  releaseOldReload();
  await settle(page);
  expect(await seenAlpha()).toEqual(['In progress']);

  // The second move goes after the first one is over
  await expect.poll(() => releases.length).toBe(2);
  releases[1]();
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha', 'Charlie']);
  expect(await seenAlpha()).toEqual(['In progress']);
});

test('D19. "Add card" clears only when the new card is on screen, also during a move', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const releaseReload = await holdNextReload(page);
  const releaseMove = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  // The card is created; the reload that brings it to the screen is held back
  const done = await startAddingCard(page, 'Done', 'Bravo');
  // A move starts meanwhile and stays on its way
  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(done.getByLabel('Card title')).toHaveValue('Bravo');

  releaseReload();
  // The form clears, and the new card is there, while the move is still held
  await expect(done.getByLabel('Card title')).toHaveValue('');
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);
  releaseMove();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

// ---- Found by the third review ----

test('D20. a reload that fails after a move is not started all over again', async ({
  page,
  request,
}) => {
  // Fake timers, so the retry pauses (1 s, then 2 s) take no real time
  await page.clock.install();
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  let reloads = 0;
  await page.route('**/api/boards/*', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    reloads += 1;
    return route.fulfill({ status: 500, json: { message: 'Simulated server failure' } });
  });

  const moved = page.waitForResponse(moveAnswer);
  await dragCard(page, 'Alpha', { column: 'In progress' });
  expect((await moved).status()).toBe(200);
  // The reload after the move fails, and TanStack Query tries twice more
  await expect.poll(() => reloads).toBe(1);
  await page.clock.fastForward(1_500);
  await expect.poll(() => reloads).toBe(2);
  await page.clock.fastForward(2_500);
  await expect.poll(() => reloads).toBe(3);
  // ...and that is all: no second round of three
  await page.clock.fastForward(10_000);
  await settle(page);
  expect(reloads).toBe(3);
  // The server has the move, so the card stays where it was dropped
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D21. moves waiting behind a failed move are not sent, and are undone', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, {
    'To do': ['Alpha', 'Charlie'],
    'In progress': ['Bravo'],
  });
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/cards\/[^/]+\/move$/.test(r.url())) sent.push(r.url());
  });
  // The first move waits, then the server says the board has changed
  let failFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => (failFirst = resolve));
  await page.route('**/api/cards/*/move', async (route) => {
    await firstHeld;
    await route.fulfill({
      status: 409,
      json: { statusCode: 409, message: 'The board has changed, reload it' },
    });
  });

  // Alpha goes under Bravo; then Charlie goes under Alpha, in Alpha's new place
  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo', 'Alpha']);
  await dragCard(page, 'Charlie', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo', 'Alpha', 'Charlie']);
  failFirst();

  // Charlie's move only made sense after Alpha's: it is not sent, and both cards go back
  await expect(page.getByRole('alert')).toHaveText(
    'The board changed meanwhile, so it went back. Try again on the updated board. ' +
      'The moves made after it were undone too.',
  );
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha', 'Charlie']);
  await expect(cardsIn(page, 'In progress')).toHaveText(['Bravo']);
  expect(sent).toHaveLength(1);
});

test('D22. a press on Rename that wobbles a few pixels is still a click, not a column drag', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, {});
  const rename = page.getByRole('button', { name: 'Rename column Done' });
  const at = await centerOf(rename);

  // 8 px is past the 5 px that starts a drag, but still on the button
  await page.mouse.move(at.x - 4, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 4, at.y, { steps: 4 });
  await page.mouse.up();

  await expect(page.getByRole('region', { name: 'Done' }).getByLabel('Column name')).toBeVisible();
});

test('D23. keyboard: a card moved into another column keeps the focus on its handle', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const announced = page.locator('[id^="DndLiveRegion"]');

  await pickUpWithKeyboard(page, page.getByRole('button', { name: 'Move card Alpha' }));
  await page.keyboard.press('ArrowRight');
  await expect(announced).toContainText('in column In progress');
  // React made a new tile in the new column; the focus is on its handle, not on <body>
  await expect(page.getByRole('button', { name: 'Move card Alpha' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D24. a move error of one board is not shown on another board', async ({ page, request }) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const firstUrl = new URL(page.url()).pathname;
  await page.getByRole('link', { name: '← The Testers' }).click();
  const second = await createBoard(page, 'Garden');

  // Back to the first board, where a move fails
  await page.goto(firstUrl);
  await page.route('**/api/cards/*/move', (route) =>
    route.fulfill({ status: 409, json: { statusCode: 409, message: 'The board has changed' } }),
  );
  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(page.getByRole('alert')).toBeVisible();

  // Straight to the second board, the way Back and Forward between two board pages go: the
  // router sees a new location, and the same route shows another board
  await page.evaluate((url) => {
    history.pushState(history.state, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, `/boards/${second.id}`);
  await expect(page.getByRole('heading', { name: 'Garden', level: 1 })).toBeVisible();
  await expect(page.getByRole('alert')).toBeHidden();
});

test('D25. a dragged column shows the same count as its heading, also with a filter', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Apple', 'Banana'] });
  await page.getByRole('search').getByLabel('Search cards').fill('Apple');
  await expect(columnHeading(page, 'To do', '1 of 2')).toBeVisible();

  await pickUpWithKeyboard(page, page.getByRole('button', { name: 'Move column To do' }));
  await expect(page.locator('.drag-overlay')).toHaveText('To do 1 of 2');
  await page.keyboard.press('Escape');
});

test('D26. picking up a card again while its last move is on its way: no flash back', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  const seen = await watchCard(page, 'Alpha');
  await dragCard(page, 'Alpha', { column: 'Done' });
  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
  // The second drop was not taken for the first move: Alpha never went back to "In progress"
  expect(await seen()).toEqual(['In progress', 'Done']);
  release();
  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
});

// ---- Found by the fourth review ----

test('D27. drag and drop works where the browser has no crypto.randomUUID', async ({
  page,
  request,
}) => {
  // Over plain HTTP (the dev server opened from a phone on the local network) the browser
  // offers crypto.randomUUID only on HTTPS and localhost. Here it is taken away by hand
  await page.addInitScript(() => {
    Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined });
  });
  await boardWithCards(page, request, { 'To do': ['Alpha'] });

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await page.reload();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
});

test('D28. column counts while a card is dragged again before its last move is saved', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'continue');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(columnHeading(page, 'To do', 1)).toBeVisible();
  await expect(columnHeading(page, 'In progress', 1)).toBeVisible();

  // Alpha is picked up again and held over "Done": it counts once, there
  const from = await centerOf(tile(page, 'Alpha'));
  const to = await targetPoint(page, { column: 'Done' });
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y + 10, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.move(to.x + 1, to.y + 1);
  await expect(columnHeading(page, 'To do', 1)).toBeVisible();
  await expect(columnHeading(page, 'In progress', 0)).toBeVisible();
  await expect(columnHeading(page, 'Done', 1)).toBeVisible();
  await page.mouse.up();
  await dropAnimationDone(page);

  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
  release();
  await expect(cardsIn(page, 'Done')).toHaveText(['Alpha']);
});

test('D29. after a mouse drag into another column the drag handle does not take the focus', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // Enter on a focused handle would start a keyboard drag, not open the card
  await expect(page.getByRole('button', { name: 'Move card Alpha' })).not.toBeFocused();
});

// ---- Found by the fifth review ----

// reloadBoard is what moves and forms wait for. When another change cancels the running board
// reload and starts its own, TanStack Query moves the waiting caller onto the new fetch, but
// only once. Without the loop in reloadBoard, a form whose reload was replaced several times
// stopped waiting while the old board was still on screen: it cleared, without its new card
test('D30. "Add card" keeps waiting when other changes replace its reload several times', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, {});
  // Every board reload is held until release; one that the page cancels meanwhile is dropped
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/boards/*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await held;
    await route.continue().catch(() => undefined);
  });
  const saved = (method: string, path: RegExp) =>
    page.waitForResponse((r) => r.request().method() === method && path.test(r.url()) && r.ok());

  // Bravo is created; its form waits for the reload that brings it
  let answered = saved('POST', /\/cards$/);
  const toDo = await startAddingCard(page, 'To do', 'Bravo');
  await answered;

  // Three more changes, one after another: each one's reload replaces the running one
  for (const [column, title] of [
    ['In progress', 'Charlie'],
    ['Done', 'Delta'],
  ] as const) {
    answered = saved('POST', /\/cards$/);
    await startAddingCard(page, column, title);
    await answered;
  }
  answered = saved('PATCH', /\/columns\//);
  const done = page.getByRole('region', { name: 'Done' });
  await done.getByRole('button', { name: 'Rename column Done' }).click();
  await done.getByLabel('Column name').fill('Finished');
  await done.getByRole('button', { name: 'Save' }).click();
  await answered;

  // No board has come from the server yet: Bravo's form still waits, with its title
  await settle(page);
  await expect(toDo.getByLabel('Card title')).toHaveValue('Bravo');
  await expect(toDo.getByRole('button', { name: 'Adding…' })).toBeVisible();

  release();
  await expect(toDo.getByLabel('Card title')).toHaveValue('');
  await expect(cardsIn(page, 'To do')).toHaveText(['Bravo']);
  await expect(cardsIn(page, 'In progress')).toHaveText(['Charlie']);
  await expect(cardsIn(page, 'Finished')).toHaveText(['Delta']);
});

// ---- Found by the sixth review ----

test('D31. a move that fails after the user left the board and came back shows its error', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // Away to the family page and back to the board while the move is on its way: the board
  // screen that started the move is gone, a new one shows the board
  await page.getByRole('link', { name: '← The Testers' }).click();
  await page.getByRole('link', { name: 'Chores' }).click();
  await expect(page.getByRole('heading', { name: 'Chores', level: 1 })).toBeVisible();
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);

  release();
  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
});

// ---- Found by the seventh review ----

test('D32. a failed column move does not undo cards reordered meanwhile', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha', 'Bravo'] });
  const names = page.getByRole('region').getByRole('heading', { level: 2 });
  // The column move waits, then the server says the board has changed
  let failColumn!: () => void;
  const columnHeld = new Promise<void>((resolve) => (failColumn = resolve));
  await page.route('**/api/columns/*/move', async (route) => {
    await columnHeld;
    await route.fulfill({
      status: 409,
      json: { statusCode: 409, message: 'The board has changed, reload it' },
    });
  });

  await dragColumn(page, 'Done', 'To do');
  await expect(names).toHaveText([/^Done/, /^To do/, /^In progress/]);
  // Meanwhile Bravo goes above Alpha inside "To do": that move doesn't build on the column
  // move (it doesn't change any column's cards). It waits for its turn behind it
  await dragCard(page, 'Bravo', { card: 'Alpha', half: 'upper' });
  await expect(cardsIn(page, 'To do')).toHaveText(['Bravo', 'Alpha']);
  const cardSaved = page.waitForResponse(moveAnswer);
  failColumn();

  // The column goes back; the card move is sent and stays
  expect((await cardSaved).status()).toBe(200);
  await expect(page.getByRole('alert')).toHaveText(
    'The board changed meanwhile, so it went back. Try again on the updated board.',
  );
  await expect(names).toHaveText([/^To do/, /^In progress/, /^Done/]);
  await expect(cardsIn(page, 'To do')).toHaveText(['Bravo', 'Alpha']);
  await page.reload();
  await expect(cardsIn(page, 'To do')).toHaveText(['Bravo', 'Alpha']);
});

test('D33. a move that fails while the user is away shows its error on the way back', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await page.getByRole('link', { name: '← The Testers' }).click();
  await expect(page.getByRole('link', { name: 'Chores' })).toBeVisible();

  // The move fails on the family page, where no board screen is mounted
  const failed = page.waitForResponse((r) => moveAnswer(r) && r.status() === 500);
  release();
  await failed;

  // Back on the board (in development React mounts the screen twice: StrictMode)
  await page.getByRole('link', { name: 'Chores' }).click();
  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
});

// ---- Found by the eighth review ----

test('D34. moves of a session that ended are not sent and report nothing to the next one', async ({
  page,
  request,
}) => {
  const { board, accessToken, user } = await boardWithCards(page, request, {
    'To do': ['Alpha', 'Bravo'],
  });
  const moves = trackMoves(page);
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');

  // Alpha's move is on its way (held); Bravo's waits for its turn behind it
  await dragCard(page, 'Alpha', { column: 'In progress' });
  await dragCard(page, 'Bravo', { column: 'Done' });
  await expect(cardsIn(page, 'Done')).toHaveText(['Bravo']);

  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await logIn(page, user);
  await page.getByRole('link', { name: 'The Testers' }).click();
  await page.getByRole('link', { name: 'Chores', exact: true }).click();
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha', 'Bravo']);

  // Alpha's move fails now, in the new session: no error on its board
  const failed = page.waitForResponse((r) => moveAnswer(r) && r.status() === 500);
  release();
  await failed;
  await settle(page);
  await settle(page);
  await expect(page.getByRole('alert')).toBeHidden();
  // Bravo's move was never sent (with the new session's token)
  expect(moves).toHaveLength(1);
  expect(await boardOrderViaApi(request, accessToken, board.id)).toMatchObject({
    'To do': ['Alpha', 'Bravo'],
    Done: [],
  });
});

// ---- Found by the ninth review ----

test('D35. a drop made while a failed move is still on screen is not sent', async ({
  page,
  request,
}) => {
  const { board, accessToken } = await boardWithCards(page, request, {
    'To do': ['Alpha', 'Bravo'],
  });
  const moves = trackMoves(page);
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');
  const announced = page.locator('[id^="DndLiveRegion"]');

  await dragCard(page, 'Alpha', { column: 'In progress' });
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  // Bravo is carried to "In progress" too, where the screen shows Alpha
  await pickUpWithKeyboard(page, page.getByRole('button', { name: 'Move card Bravo' }));
  await page.keyboard.press('ArrowRight');
  await expect(announced).toContainText('in column In progress');

  // TanStack Query tells React about a change with setTimeout(0). Held here, so the window
  // between "the cache knows Alpha's move failed" and "the screen knows" stays open
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const real = window.setTimeout;
    const held: (() => void)[] = [];
    window.setTimeout = ((fn: () => void, ms?: number) => {
      if (!ms) return held.push(fn);
      return real(fn, ms);
    }) as typeof window.setTimeout;
    w.releaseTimers = () => {
      window.setTimeout = real;
      held.forEach((fn) => real(fn, 0));
    };
  });
  const failed = page.waitForResponse((r) => moveAnswer(r) && r.status() === 500);
  release();
  await failed;
  // onError has run (the alert comes through Redux, not through those timers)
  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await settle(page);
  await expect(cardsIn(page, 'In progress')).toContainText(['Alpha']);
  await page.keyboard.press('Space');
  await page.evaluate(() => (window as unknown as { releaseTimers(): void }).releaseTimers());

  // Bravo was dropped on a board with Alpha's move on it: undone with it, never sent
  await expect(page.getByRole('alert')).toHaveText(
    'Simulated server failure The moves made after it were undone too.',
  );
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha', 'Bravo']);
  expect(moves).toHaveLength(1);
  expect(await boardOrderViaApi(request, accessToken, board.id)).toMatchObject({
    'To do': ['Alpha', 'Bravo'],
    'In progress': [],
  });
});

// ---- Found by the eleventh review ----

test('D36. a card put back by a failed move keeps the keyboard focus', async ({
  page,
  request,
}) => {
  await boardWithCards(page, request, { 'To do': ['Alpha'] });
  const release = await holdRequests(page, '**/api/cards/*/move', 'POST', 'fail');
  const announced = page.locator('[id^="DndLiveRegion"]');
  const handle = page.getByRole('button', { name: 'Move card Alpha' });

  await pickUpWithKeyboard(page, handle);
  await page.keyboard.press('ArrowRight');
  await expect(announced).toContainText('in column In progress');
  await page.keyboard.press('Space');
  await expect(cardsIn(page, 'In progress')).toHaveText(['Alpha']);
  await expect(handle).toBeFocused();

  // The move fails: React takes Alpha's tile out of "In progress" and makes a new one in
  // "To do". The focus goes with the card, not to <body>
  release();
  await expect(page.getByRole('alert')).toHaveText('Simulated server failure');
  await expect(cardsIn(page, 'To do')).toHaveText(['Alpha']);
  await expect(handle).toBeFocused();
});
