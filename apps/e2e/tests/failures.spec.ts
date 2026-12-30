import { expect, test } from '@playwright/test';
import { newUser, signUp, signUpWithFamily, withoutLiveUpdates } from './helpers';

// Server failures. The API keeps running: page.route intercepts the browser's requests and
// answers 500 instead, which is quicker and safer than stopping a server in the middle of a
// run. A failed query is retried twice (after 1 s and 2 s, see queryClient.ts), so the app
// gives up about 3 s after the first attempt.
const AFTER_RETRIES = { timeout: 10_000 };

test('8. a failed background refresh keeps the loaded family on screen', async ({ page }) => {
  // Cached data is "fresh" for 30 s (staleTime) and is not refetched during that time.
  // Instead of really waiting 30 s, the test replaces the page's clock (Date and timers)
  // with one it controls. Until fastForward is called, this clock runs at normal speed.
  // Without live updates: a 31 s jump can time out the socket's ping, and the reload after it
  // reconnects would add a request to the count below
  await page.clock.install();
  await withoutLiveUpdates(page);
  const { user, familyPath } = await signUpWithFamily(page, 'The Testers');
  await expect(page.getByText(user.email)).toBeVisible();

  // From now on every request for this family fails. The home page's list still works.
  let failedRequests = 0;
  await page.route(`**/api${familyPath}`, async (route) => {
    failedRequests += 1;
    await route.fulfill({ status: 500, json: { message: 'Simulated server failure' } });
  });

  // Jump 31 s ahead: the cached family is stale now. Stale data is refetched in the
  // background when a page that uses it opens, so leave the family page and come back.
  await page.clock.fastForward(31_000);
  await page.getByRole('link', { name: '← Home' }).click();
  await page.getByRole('link', { name: 'The Testers' }).click();

  // The family from the cache is on screen at once, while the refetch fails behind it
  await expect(page.getByText(user.email)).toBeVisible();
  // Wait until the app has given up: the first attempt and two retries
  await expect.poll(() => failedRequests, AFTER_RETRIES).toBe(3);

  // Nothing on screen changed: the members are still there, and no error card replaced them
  await expect(page.getByRole('heading', { name: 'The Testers' })).toBeVisible();
  await expect(page.getByText(`${user.name} (you)`)).toBeVisible();
  await expect(page.getByText(user.email)).toBeVisible();
  await expect(page.getByText('Could not load the family.')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden();
});

test('9. the home page shows an error with "Try again" and recovers', async ({ page }) => {
  await signUp(page, newUser());

  // This pattern matches the list only, not /api/families/<id>
  await page.route('**/api/families', (route) =>
    route.fulfill({ status: 500, json: { message: 'Simulated server failure' } }),
  );
  // A reload empties the query cache, so the home page has no family list to fall back on
  await page.reload();

  await expect(page.getByText('Could not load your families.')).toBeVisible(AFTER_RETRIES);
  const tryAgain = page.getByRole('button', { name: 'Try again' });
  await expect(tryAgain).toBeVisible();

  // The server "is back": stop intercepting and ask again
  await page.unroute('**/api/families');
  await tryAgain.click();

  await expect(page.getByRole('heading', { name: 'Create your family' })).toBeVisible();
  await expect(page.getByText('Could not load your families.')).toBeHidden();
});

test('21. a server error on the session refresh shows an error, not the login page', async ({
  page,
}) => {
  const user = newUser();
  await signUp(page, user);

  // The API is restarting: the Vite proxy answers 502. That says nothing about the session,
  // only a 401 means "log in again"
  await page.route('**/api/auth/refresh', (route) =>
    route.fulfill({ status: 502, body: 'Bad gateway' }),
  );
  await page.reload();

  await expect(page.getByText('The server is unavailable. Try again later.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeHidden();

  // No answer at all: the network failed
  await page.unroute('**/api/auth/refresh');
  await page.route('**/api/auth/refresh', (route) => route.abort());
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Cannot reach the server. Is the API running?')).toBeVisible();

  await page.unroute('**/api/auth/refresh');
  await page.getByRole('button', { name: 'Try again' }).click();

  // The refresh cookie was kept: the user is still logged in
  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
});

test('29. a proxy error without a message reads "server unavailable", not "HTTP 502"', async ({
  page,
}) => {
  await signUp(page, newUser());
  // The API is down: the Vite proxy answers with a bare 502, no JSON of ours
  await page.route('**/api/families', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 502, body: 'Bad gateway' })
      : route.continue(),
  );

  await page.getByLabel('Family name').fill('The Testers');
  await page.getByRole('button', { name: 'Create family' }).click();

  await expect(page.getByText('The server is unavailable. Try again later.')).toBeVisible();
  await expect(page.getByText('HTTP 502')).toBeHidden();
});
