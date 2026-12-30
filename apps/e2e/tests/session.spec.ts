import { expect, test, type Page } from '@playwright/test';
import { logIn, newUser, signUp, signUpWithFamily } from './helpers';

// Logout, and another user on the same browser tab

test('10. "Log out" on the family page leads to /login without ?redirect=', async ({ page }) => {
  await signUpWithFamily(page, 'The Testers');

  await page.getByRole('button', { name: 'Log out' }).click();

  // A string must match the whole URL, so this also checks that there is no ?redirect=…
  // The next person to log in may be someone else, and the family page is not theirs.
  await expect(page).toHaveURL('/login');
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
});

test("11. a second user who logs in next does not see the first user's family", async ({
  page,
}) => {
  // The second user only needs an account, so they sign up first and leave
  const second = newUser('Second User');
  await signUp(page, second);
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL('/login');

  // The first user creates a family and logs out. There is no page reload after this, so
  // anything the app kept in memory (the query cache) would still be there.
  await signUpWithFamily(page, 'The Testers');
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL('/login');

  await logIn(page, second);

  await expect(page.getByRole('heading', { name: 'Hi, Second User' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Create your family' })).toBeVisible();
  await expect(page.getByText('The Testers')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Your families' })).toBeHidden();
});

test('12. a guest who opens a family page logs in and lands on that page', async ({ page }) => {
  const { user, familyPath } = await signUpWithFamily(page, 'The Testers');
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL('/login');

  // page.goto loads the app from scratch, like typing the address or reloading. The
  // "logged out on purpose" flag set by the logout above lives in memory, so it is gone, and
  // the guard remembers the address again, as for any guest without a session.
  await page.goto(familyPath);

  // The guard remembers where the guest was going
  await expect(page).toHaveURL(
    (url) => url.pathname === '/login' && url.searchParams.get('redirect') === familyPath,
  );

  await logIn(page, user);

  await expect(page).toHaveURL(familyPath);
  await expect(page.getByRole('heading', { name: 'The Testers' })).toBeVisible();
  await expect(page.getByText(`${user.name} (you)`)).toBeVisible();
});

test('22. a failed logout keeps the user logged in and says so', async ({ page }) => {
  const user = newUser();
  await signUp(page, user);

  // Only the server can revoke the httpOnly refresh cookie. Had the app "logged out" anyway, a
  // reload would log the same user in again
  await page.route('**/api/auth/logout', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Log out' }).click();

  await expect(page.getByRole('alert')).toHaveText('Could not log out. Try again.');
  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();

  // Once more, now the request goes through
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL('/login');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await expect(page).toHaveURL('/login');
});

test('23. a logout during a session refresh waits for it and stays logged out', async ({
  page,
}) => {
  await signUpWithFamily(page, 'The Testers');
  const { refreshSent, release } = await refreshOnTheWayHome(page, 'server');

  // Record the order: the logout must go only after the refresh has answered. Otherwise it
  // carries the old cookie and revokes nothing, and the refresh's answer, arriving later,
  // brings the session back
  const events: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/auth/logout')) events.push('logout sent');
  });
  page.on('response', (r) => {
    if (r.url().endsWith('/api/auth/refresh')) events.push('refresh answered');
  });

  await page.getByRole('link', { name: '← Home' }).click();
  await refreshSent;
  await page.getByRole('button', { name: 'Log out' }).click();
  release();

  await expect(page).toHaveURL('/login');
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  expect(events).toEqual(['refresh answered', 'logout sent']);
  // The newest cookie was revoked: a reload doesn't log the user in again
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await expect(page).toHaveURL('/login');
});

test('26. a failed logout is not reported to the next user of the tab', async ({ page }) => {
  await signUpWithFamily(page, 'The Testers');
  await page.route('**/api/auth/logout', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not log out. Try again.');

  // Later the session expires without a logout, and someone else logs in on this tab
  const { release } = await refreshOnTheWayHome(page, 401);
  release();
  await page.getByRole('link', { name: '← Home' }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  const next = newUser('Next User');
  await page.getByRole('link', { name: 'Sign up' }).click();
  await page.getByLabel('Name').fill(next.name);
  await page.getByLabel('Email').fill(next.email);
  await page.getByLabel('Password').fill(next.password);
  await page.getByRole('button', { name: 'Sign up' }).click();

  await expect(page.getByRole('heading', { name: `Hi, ${next.name}` })).toBeVisible();
  await expect(page.getByRole('alert')).toBeHidden();
});

test('27. a logout whose awaited refresh ends the session still lands on plain /login', async ({
  page,
}) => {
  await signUpWithFamily(page, 'The Testers');
  // The refresh finds no session (401) while the logout waits for it
  const { refreshSent, release } = await refreshOnTheWayHome(page, 401);
  await page.getByRole('link', { name: '← Home' }).click();
  await refreshSent;
  await page.getByRole('button', { name: 'Log out' }).click();
  release();

  // A deliberate logout: no ?redirect= to this user's page for the next person
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await expect(page).toHaveURL('/login');
});

test('101. a refresh refused because another tab has just replaced the cookie is asked again', async ({
  page,
}) => {
  const { user } = await signUpWithFamily(page, 'The Testers');
  // Two tabs whose tokens end in the same second refresh together with one cookie: the one that
  // comes second gets a 401 that says the cookie was just replaced. Here it happens twice (a
  // third tab collided with the retry); the tab keeps asking and stays logged in
  let refused = 0;
  await page.route(
    '**/api/auth/refresh',
    async (route) => {
      refused += 1;
      await route.fulfill({ status: 401, json: { message: 'Unauthorized', reason: 'rotated' } });
    },
    { times: 2 },
  );
  await page.route(
    '**/api/health',
    (route) => route.fulfill({ status: 401, json: { message: 'Unauthorized' } }),
    { times: 1 },
  );
  const lastTry = page.waitForResponse(
    (r) => r.url().endsWith('/api/auth/refresh') && r.status() === 200,
  );
  await page.getByRole('link', { name: '← Home' }).click();
  await lastTry;

  expect(refused).toBe(2);
  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeHidden();
});

test('102. two tabs restored at once: the one whose refresh comes second still logs in', async ({
  page,
}) => {
  const { user } = await signUpWithFamily(page, 'The Testers');
  // The restore at startup gets the same answer when another tab restores with the same cookie
  let refused = 0;
  await page.route(
    '**/api/auth/refresh',
    async (route) => {
      refused += 1;
      await route.fulfill({ status: 401, json: { message: 'Unauthorized', reason: 'rotated' } });
    },
    { times: 1 },
  );
  const lastTry = page.waitForResponse(
    (r) => r.url().endsWith('/api/auth/refresh') && r.status() === 200,
  );
  await page.reload();
  await lastTry;

  expect(refused).toBe(1);
  await expect(page.getByRole('heading', { name: 'The Testers', level: 1 })).toBeVisible();
  await expect(page.getByRole('banner').getByText(user.name)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeHidden();
});

test('103. a refresh that keeps saying "just replaced" is asked again 3 times, then the session ends', async ({
  page,
}) => {
  await signUpWithFamily(page, 'The Testers');
  // The server says "just replaced" for any token revoked less than 10 s ago, a logout or a "log
  // out everywhere" included. Only the limit on retries ends such a session: without it the tab
  // would keep asking, and after 10 s the server would take it for theft and log the person out
  // on every device. Every refresh is refused here, for as long as the test runs
  let refused = 0;
  await page.route('**/api/auth/refresh', async (route) => {
    refused += 1;
    await route.fulfill({ status: 401, json: { message: 'Unauthorized', reason: 'rotated' } });
  });
  await page.route(
    '**/api/health',
    (route) => route.fulfill({ status: 401, json: { message: 'Unauthorized' } }),
    { times: 1 },
  );
  await page.getByRole('link', { name: '← Home' }).click();

  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  // The first refresh and 3 retries, one after another; the session ends only after the last one
  // answered. Nothing on the login page refreshes, so no 5th request comes later
  expect(refused).toBe(4);
});

// Going to the home page from the family page runs the status check. It gets a 401 (as if the
// access token expired), so the app refreshes the session. The refresh's answer is held back
// until release(): 'server' sends the refresh to the server (which rotates the cookie at once)
// and holds its real answer, 401 answers "no session" instead (a plain 401: only one that says
// the cookie was just replaced is asked again).
async function refreshOnTheWayHome(page: Page, answer: 'server' | 401) {
  await page.route(
    '**/api/health',
    (route) => route.fulfill({ status: 401, json: { message: 'Unauthorized' } }),
    { times: 1 },
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reachedServer!: () => void;
  const refreshSent = new Promise<void>((resolve) => (reachedServer = resolve));
  await page.route(
    '**/api/auth/refresh',
    async (route) => {
      const response = answer === 'server' ? await route.fetch() : undefined;
      reachedServer();
      await held;
      if (response) await route.fulfill({ response });
      else await route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
    },
    { times: 1 },
  );
  return { refreshSent, release };
}

test('24. a ?redirect= that turns into another site leads home', async ({ page }) => {
  const user = newUser();
  await signUp(page, user);

  // "/<tab>/example.com": the browser drops the tab and reads "//example.com", another site.
  // "/.//example.com": the dot segment goes away when the URL is parsed, leaving the same
  for (const redirect of ['%2F%09%2Fexample.com', '%2F.%2F%2Fexample.com']) {
    await page.getByRole('button', { name: 'Log out' }).click();
    await expect(page).toHaveURL('/login');
    await page.goto(`/login?redirect=${redirect}`);
    await logIn(page, user);

    await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
    await expect(page).toHaveURL('/');
  }
});

test('28. a failed logout is not reported again when the same user logs in anew', async ({
  page,
}) => {
  const { user } = await signUpWithFamily(page, 'The Testers');
  await page.route('**/api/auth/logout', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not log out. Try again.');

  // The session expires, and the same person logs in again: a new session, no old error
  const { release } = await refreshOnTheWayHome(page, 401);
  release();
  await page.getByRole('link', { name: '← Home' }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await logIn(page, user);

  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
  await expect(page.getByRole('alert')).toBeHidden();
});
