import { expect, test, type Page } from '@playwright/test';
import {
  addMemberViaApi,
  apiLogin,
  createChildViaApi,
  familyIdOf,
  logInAs,
  logOut,
  sectionOf,
  signUpWithFamily,
  trustThisBrowser,
} from './helpers';

// Child login with a PIN on a trusted browser (stage 3, step 5). Scenario numbers 79-85.
// The device cookie is httpOnly and belongs to the browser context of `page`, so a test trusts
// the browser through the members page and logs out; the same context then is the trusted one.

// A parent with a family and a child account "Kiddo" (PIN 1234). Trusts this browser from the
// members page and logs out, so `page` is on the login page.
async function trustedBrowser(page: Page, request: Parameters<typeof apiLogin>[0]) {
  const { user, familyPath } = await signUpWithFamily(page, 'The Testers');
  const familyId = familyIdOf(familyPath);
  const { accessToken } = await apiLogin(request, user);
  const child = await createChildViaApi(request, accessToken, familyId, 'Kiddo', '1234');
  await page.goto(`${familyPath}/members`);
  await trustThisBrowser(page, 'Kitchen tablet');
  await logOut(page);
  return { user, familyPath, familyId, token: accessToken, childId: child.userId };
}

const whoSection = (page: Page) => sectionOf(page, "Who's logging in?");

test('79. an untrusted browser shows the adult login form only', async ({ page, request }) => {
  const { user, familyPath } = await signUpWithFamily(page, 'The Testers');
  const familyId = familyIdOf(familyPath);
  const { accessToken } = await apiLogin(request, user);
  await createChildViaApi(request, accessToken, familyId, 'Kiddo', '1234');
  // The children are hidden only once the API has said "not trusted": wait for that answer,
  // or the checks below would pass while it is still on its way
  const device = page.waitForResponse((r) => r.url().endsWith('/api/auth/device'));
  await logOut(page);
  expect((await device).status()).toBe(404);

  await expect(page.getByRole('heading', { name: 'Log in', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Email')).toBeVisible();
  await expect(page.getByRole('heading', { name: "Who's logging in?" })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Kiddo' })).toBeHidden();
});

test('80. a trusted browser shows the children; a child logs in with the PIN', async ({
  page,
  request,
}) => {
  await trustedBrowser(page, request);

  await expect(whoSection(page)).toBeVisible();
  await expect(page.getByText('The Testers: pick your name and type your PIN.')).toBeVisible();
  // The adult form stays below
  await expect(page.getByLabel('Email')).toBeVisible();

  await page.getByRole('button', { name: 'Kiddo' }).click();
  await expect(page.getByLabel('PIN')).toBeVisible();
  // Back returns to the names
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByLabel('PIN')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Kiddo' })).toBeVisible();

  await page.getByRole('button', { name: 'Kiddo' }).click();
  await page.getByLabel('PIN').fill('1234');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();

  await expect(page.getByRole('heading', { name: 'Hi, Kiddo' })).toBeVisible();
  await expect(page).toHaveURL('/');
  // The child sees the family, but cannot make another one
  await expect(page.getByRole('link', { name: 'The Testers' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create another family' })).toBeHidden();
  await expect(page.getByLabel('Family name')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Create family' })).toBeHidden();
});

test('81. a wrong PIN shows "Wrong PIN"; after 5 wrong ones the next attempt is refused with 429', async ({
  page,
  request,
}) => {
  await trustedBrowser(page, request);
  await page.getByRole('button', { name: 'Kiddo' }).click();

  for (let attempt = 1; attempt <= 5; attempt++) {
    await page.getByLabel('PIN').fill('9999');
    await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
    await expect(page.getByRole('alert')).toHaveText('Wrong PIN');
    // The next attempt must show a fresh answer, not the previous one
    if (attempt < 5) await page.getByLabel('PIN').fill('');
  }

  await page.getByLabel('PIN').fill('9999');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByRole('alert')).toContainText('Too many attempts');
  // Even the right PIN is refused during the lockout
  await page.getByLabel('PIN').fill('1234');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByRole('alert')).toContainText('Too many attempts');
  await expect(page.getByRole('heading', { name: 'Hi, Kiddo' })).toBeHidden();
});

test('82. after a parent revokes the device, the login page no longer shows the children', async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  const { user, familyPath } = await trustedBrowser(page, request);
  await expect(whoSection(page)).toBeVisible();

  // The parent revokes the device from another browser (this one is the trusted one)
  const other = await browser.newContext({ baseURL });
  const parentPage = await other.newPage();
  await logInAs(parentPage, user);
  await parentPage.goto(`${familyPath}/members`);
  await sectionOf(parentPage, 'Trusted devices')
    .getByRole('button', { name: 'Revoke Kitchen tablet' })
    .click();
  await expect(
    sectionOf(parentPage, 'Trusted devices').getByText('No trusted devices yet.'),
  ).toBeVisible();
  await other.close();

  // Revoked: the API answers 404 to this browser (wait for it, see test 79)
  const device = page.waitForResponse((r) => r.url().endsWith('/api/auth/device'));
  await page.reload();
  expect((await device).status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Log in', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Email')).toBeVisible();
  await expect(page.getByRole('heading', { name: "Who's logging in?" })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Kiddo' })).toBeHidden();
});

test('83. a child account sees the members page without controls and cannot leave', async ({
  page,
  request,
}) => {
  const { familyPath } = await trustedBrowser(page, request);
  await page.getByRole('button', { name: 'Kiddo' }).click();
  await page.getByLabel('PIN').fill('1234');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByRole('heading', { name: 'Hi, Kiddo' })).toBeVisible();

  await page.goto(`${familyPath}/members`);

  await expect(page.getByRole('heading', { name: 'Members of The Testers' })).toBeVisible();
  await expect(page.getByText('Kiddo (you)')).toBeVisible();
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Add a child' })).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Trusted devices' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Leave the family' })).toBeHidden();
});

test('84. a PIN changed by a parent works at once, the old one does not', async ({
  page,
  request,
}) => {
  const { user, familyPath } = await trustedBrowser(page, request);
  // The parent logs in again in this (trusted) browser and changes the PIN through the page
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: `Hi, ${user.name}` })).toBeVisible();
  await page.goto(`${familyPath}/members`);
  const kid = page.getByRole('listitem').filter({ hasText: 'Kiddo' }).first();
  await kid.getByRole('button', { name: 'Change PIN of Kiddo' }).click();
  await kid.getByLabel('New PIN').fill('654321');
  await kid.getByRole('button', { name: 'Save PIN' }).click();
  await expect(page.getByText('PIN changed')).toBeVisible();
  await logOut(page);

  await page.getByRole('button', { name: 'Kiddo' }).click();
  await page.getByLabel('PIN').fill('1234');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByRole('alert')).toHaveText('Wrong PIN');
  await page.getByLabel('PIN').fill('654321');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByRole('heading', { name: 'Hi, Kiddo' })).toBeVisible();
});

test('85. every child of the trusted family is listed, not the adults', async ({
  page,
  request,
}) => {
  const { token, familyId } = await trustedBrowser(page, request);
  await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await createChildViaApi(request, token, familyId, 'Lily', '5555');

  await page.reload();

  await expect(whoSection(page).getByRole('button', { name: 'Kiddo' })).toBeVisible();
  await expect(whoSection(page).getByRole('button', { name: 'Lily' })).toBeVisible();
  await expect(whoSection(page).getByRole('button', { name: 'Gwen Guest' })).toBeHidden();
});

test('85a. a wrong PIN puts the focus back in the field; a child removed meanwhile leaves the PIN form', async ({
  page,
  request,
}) => {
  const { familyId, token, childId } = await trustedBrowser(page, request);
  await createChildViaApi(request, token, familyId, 'Sunny', '5678');
  await page.reload();

  await page.getByRole('button', { name: 'Kiddo' }).click();
  await page.getByLabel('PIN').fill('9999');
  // A click, not Enter: the button keeps the focus, and is disabled while the request runs
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(whoSection(page).getByRole('alert')).toHaveText('Wrong PIN');
  await expect(page.getByLabel('PIN')).toHaveValue('');
  await expect(page.getByLabel('PIN')).toBeFocused();

  // A parent deletes Kiddo's account while the PIN form is open. The next attempt gets 401,
  // the page asks the API again, and Kiddo is no longer there to log in as
  const res = await request.delete(`/api/families/${familyId}/members/${childId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(204);
  await page.getByLabel('PIN').fill('1234');
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  await expect(page.getByLabel('PIN')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Kiddo' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Sunny' })).toBeVisible();
});

test('85b. a browser revoked while a child types the PIN loses the children, and the focus goes to the email field', async ({
  page,
  request,
}) => {
  const { familyId, token } = await trustedBrowser(page, request);
  await page.getByRole('button', { name: 'Kiddo' }).click();
  await expect(page.getByLabel('PIN')).toBeFocused();

  // A parent revokes this browser while the PIN form is open
  const headers = { Authorization: `Bearer ${token}` };
  const devices = await request.get(`/api/families/${familyId}/devices`, { headers });
  const [device] = (await devices.json()) as { id: string }[];
  const revoked = await request.delete(`/api/families/${familyId}/devices/${device.id}`, {
    headers,
  });
  expect(revoked.status()).toBe(204);

  // The attempt gets 401 and the page asks the API again, which no longer trusts this browser
  await page.getByLabel('PIN').fill('1234');
  const askedAgain = page.waitForResponse((r) => r.url().endsWith('/api/auth/device'));
  await page.getByRole('button', { name: 'Log in as Kiddo' }).click();
  expect((await askedAgain).status()).toBe(404);
  await expect(page.getByRole('heading', { name: "Who's logging in?" })).toBeHidden();
  // The PIN field had the focus and went away with the section: the adult form takes it
  await expect(page.getByLabel('Email')).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Hi, Kiddo' })).toBeHidden();
});
