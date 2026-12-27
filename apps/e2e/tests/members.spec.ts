import { expect, test, type Page } from '@playwright/test';
import {
  addMemberViaApi,
  anotherPerson,
  apiLogin,
  createChildViaApi,
  familyIdOf,
  logInAs,
  sectionOf,
  signUpWithFamily,
  trustThisBrowser,
} from './helpers';

// The members page and the family page's member list (stage 3, step 5). Scenario numbers 60-72.

// A member's row on the members page. Test names are unique within a test, and none is a
// part of another.
const row = (page: Page, name: string) =>
  page.getByRole('listitem').filter({ hasText: name }).first();

// Answers the next window.confirm and records its text
function answerConfirm(page: Page, accept: boolean): { message: () => string } {
  let text = '';
  page.once('dialog', (d) => {
    text = d.message();
    void (accept ? d.accept() : d.dismiss());
  });
  return { message: () => text };
}

// A parent with a family. The page is on the family page; `token` is for the API calls.
async function parentWithFamily(page: Page, request: Parameters<typeof apiLogin>[0]) {
  const { user, familyPath } = await signUpWithFamily(page, 'The Testers');
  const { accessToken, userId } = await apiLogin(request, user);
  return { user, familyPath, familyId: familyIdOf(familyPath), token: accessToken, userId };
}

test('60. the family page lists children without email as "Child account" and links to the members page', async ({
  page,
  request,
}) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  await createChildViaApi(request, token, familyId, 'Kiddo', '1234');
  await page.reload();

  const members = sectionOf(page, 'Members');
  await expect(members.getByRole('listitem').filter({ hasText: 'Kiddo' })).toContainText(
    'Child account',
  );
  await expect(members.getByRole('listitem').filter({ hasText: '(you)' })).toBeVisible();

  await members.getByRole('link', { name: 'Members page' }).click();
  await expect(page).toHaveURL(`${familyPath}/members`);
  await expect(
    page.getByRole('heading', { name: 'Members of The Testers', level: 1 }),
  ).toBeVisible();

  await page.getByRole('link', { name: '← The Testers' }).click();
  await expect(page).toHaveURL(familyPath);
});

test('61. a parent sees a role select for adults and only a badge for child accounts', async ({
  page,
  request,
}) => {
  const { user, familyPath, familyId, token } = await parentWithFamily(page, request);
  const guest = await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await createChildViaApi(request, token, familyId, 'Kiddo', '1234');

  await page.goto(`${familyPath}/members`);

  await expect(row(page, `${user.name} (you)`)).toContainText(user.email);
  await expect(page.getByLabel(`Role of ${user.name}`)).toHaveValue('parent');
  await expect(page.getByLabel(`Role of ${guest.name}`)).toHaveValue('guest');
  await expect(page.getByLabel('Role of Kiddo')).toBeHidden();
  await expect(row(page, 'Kiddo')).toContainText('Child account');
  await expect(row(page, 'Kiddo').getByText('Child', { exact: true })).toBeVisible();
  // Everyone but me can be removed
  await expect(page.getByRole('button', { name: `Remove ${user.name}` })).toBeHidden();
  await expect(page.getByRole('button', { name: `Remove ${guest.name}` })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove Kiddo' })).toBeVisible();
});

test('62. a parent picks a role in the select and saves it with "Change role"; picking alone sends nothing', async ({
  page,
  request,
}) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  const guest = await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await page.goto(`${familyPath}/members`);
  const select = page.getByLabel(`Role of ${guest.name}`);
  const save = page.getByRole('button', { name: `Change role for ${guest.name}` });
  const patches: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH') patches.push(r.url());
  });

  // In Chromium on Windows an arrow key on a closed select changes its value at once (a
  // "change" event, as selectOption fires; other systems open the list instead, so the test
  // doesn't press keys): a change only picks a role, nothing is sent until the button
  await expect(save).toBeHidden();
  await select.selectOption('child');
  await expect(save).toBeVisible();
  await select.selectOption('parent');
  await select.selectOption('child');
  expect(patches).toEqual([]);

  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && /\/members\/[0-9a-f-]{36}$/.test(r.url()),
    ),
    save.click(),
  ]);
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ role: 'child' });
  // Exactly one request, the button's: picking sent none (checked now, after the answer, since
  // Playwright reports requests asynchronously)
  expect(patches).toHaveLength(1);
  await expect(save).toBeHidden();
  // Focus goes back to the select, not to <body>
  await expect(select).toBeFocused();

  await page.reload();
  await expect(page.getByLabel(`Role of ${guest.name}`)).toHaveValue('child');
});

test('62a. demoting another parent asks first, since their invites and devices stop working', async ({
  page,
  request,
}) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  await addMemberViaApi(request, token, familyId, 'parent', 'Pat Parent');
  await page.goto(`${familyPath}/members`);
  const select = page.getByLabel('Role of Pat Parent');
  const save = page.getByRole('button', { name: 'Change role for Pat Parent' });
  const question =
    'Pat Parent will no longer manage this family, and the invites and trusted devices they set up will stop working. Continue?';

  const dismissed = answerConfirm(page, false);
  await select.selectOption('guest');
  await save.click();
  await expect.poll(dismissed.message).toBe(question);
  // Dismissed: the select shows the real role again, the button is gone, the select has focus
  await expect(select).toHaveValue('parent');
  await expect(save).toBeHidden();
  await expect(select).toBeFocused();

  const accepted = answerConfirm(page, true);
  await select.selectOption('guest');
  await save.click();
  await expect.poll(accepted.message).toBe(question);
  await expect(save).toBeHidden();
  await page.reload();
  await expect(page.getByLabel('Role of Pat Parent')).toHaveValue('guest');
});

test('63. a child or a guest sees roles as badges, with no controls', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  const member = await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await createChildViaApi(request, token, familyId, 'Kiddo', '1234');

  const guestPage = await anotherPerson(browser, baseURL);
  await logInAs(guestPage, member);
  await guestPage.goto(`${familyPath}/members`);

  await expect(
    guestPage.getByRole('heading', { name: 'Members of The Testers', level: 1 }),
  ).toBeVisible();
  // The badge itself: "Test Parent" contains the word in the name already
  await expect(row(guestPage, 'Test Parent').getByText('Parent', { exact: true })).toBeVisible();
  await expect(row(guestPage, 'Kiddo')).toContainText('Child account');
  await expect(guestPage.getByRole('combobox')).toHaveCount(0);
  await expect(guestPage.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await expect(guestPage.getByRole('button', { name: /^Change PIN/ })).toHaveCount(0);
  await expect(guestPage.getByRole('heading', { name: 'Add a child' })).toBeHidden();
  await expect(guestPage.getByRole('heading', { name: 'Trusted devices' })).toBeHidden();
  // A guest may still leave
  await expect(guestPage.getByRole('button', { name: 'Leave the family' })).toBeVisible();
  await guestPage.context().close();
});

test('64. a parent who makes themselves a guest is asked first; dismissing keeps the role', async ({
  page,
  request,
}) => {
  const { user, familyPath, familyId, token } = await parentWithFamily(page, request);
  // A second parent, so that I am not the last one
  await addMemberViaApi(request, token, familyId, 'parent', 'Pat Parent');
  await page.goto(`${familyPath}/members`);
  const select = page.getByLabel(`Role of ${user.name}`);
  const save = page.getByRole('button', { name: `Change role for ${user.name}` });

  const dismissed = answerConfirm(page, false);
  await select.selectOption('guest');
  await save.click();
  await expect.poll(dismissed.message).toBe('You will no longer manage this family. Continue?');
  await expect(select).toHaveValue('parent');

  const accepted = answerConfirm(page, true);
  await select.selectOption('guest');
  await save.click();
  await expect.poll(accepted.message).toBe('You will no longer manage this family. Continue?');
  // I am no parent now: the page shows badges only, and the list's heading has the focus
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeFocused();
  await expect(row(page, `${user.name} (you)`).getByText('Guest', { exact: true })).toBeVisible();
});

test('65. the last parent cannot change their own role: the message is shown and the role stays', async ({
  page,
  request,
}) => {
  const { user, familyPath, familyId, token } = await parentWithFamily(page, request);
  await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await page.goto(`${familyPath}/members`);
  const select = page.getByLabel(`Role of ${user.name}`);

  answerConfirm(page, true);
  await select.selectOption('child');
  await page.getByRole('button', { name: `Change role for ${user.name}` }).click();

  await expect(page.getByRole('alert')).toHaveText(
    'A family needs a parent: make someone else a parent first',
  );
  await expect(select).toHaveValue('parent');
  await page.reload();
  await expect(page.getByLabel(`Role of ${user.name}`)).toHaveValue('parent');
});

test('66. removing a member asks first and the member leaves the list', async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  const guest = await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await page.goto(`${familyPath}/members`);

  const dismissed = answerConfirm(page, false);
  await page.getByRole('button', { name: `Remove ${guest.name}` }).click();
  await expect.poll(dismissed.message).not.toBe('');
  await expect(row(page, guest.name)).toBeVisible();

  answerConfirm(page, true);
  await page.getByRole('button', { name: `Remove ${guest.name}` }).click();
  await expect(row(page, guest.name)).toBeHidden();
  // The focused Remove button went with the row: the list's heading has the focus
  await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeFocused();

  // The removed person no longer sees the family
  const guestPage = await anotherPerson(browser, baseURL);
  await logInAs(guestPage, guest);
  // The list has loaded (empty: the form to create a family), then the link is really absent
  await expect(guestPage.getByRole('heading', { name: 'Create your family' })).toBeVisible();
  await expect(guestPage.getByRole('link', { name: 'The Testers' })).toBeHidden();
  await guestPage.context().close();
});

test('67. removing a child account deletes it from the list', async ({ page, request }) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  await createChildViaApi(request, token, familyId, 'Kiddo', '1234');
  await page.goto(`${familyPath}/members`);

  answerConfirm(page, true);
  await page.getByRole('button', { name: 'Remove Kiddo' }).click();

  await expect(row(page, 'Kiddo')).toBeHidden();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Members of The Testers' })).toBeVisible();
  await expect(page.getByText('Kiddo')).toBeHidden();
});

test('68. "Add a child" creates a child account; a PIN that is too short is refused', async ({
  page,
  request,
}) => {
  const { familyPath } = await parentWithFamily(page, request);
  await page.goto(`${familyPath}/members`);
  const form = sectionOf(page, 'Add a child');

  await form.getByLabel("Child's name").fill('Kiddo');
  await form.getByLabel('PIN').fill('12');
  await form.getByRole('button', { name: 'Create child account' }).click();
  await expect(form.getByText('The PIN must be 4 to 6 digits')).toBeVisible();
  await expect(row(page, 'Kiddo')).toBeHidden();

  await form.getByLabel('PIN').fill('123456');
  await form.getByRole('button', { name: 'Create child account' }).click();
  await expect(row(page, 'Kiddo')).toContainText('Child account');
  // The form is empty again
  await expect(form.getByLabel("Child's name")).toHaveValue('');
  await expect(form.getByLabel('PIN')).toHaveValue('');
});

test('69. a parent changes a child PIN: validation, cancel and save', async ({ page, request }) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  await createChildViaApi(request, token, familyId, 'Kiddo', '1234');
  await page.goto(`${familyPath}/members`);
  const kid = row(page, 'Kiddo');

  await kid.getByRole('button', { name: 'Change PIN of Kiddo' }).click();
  await expect(kid.getByLabel('New PIN')).toBeVisible();
  await kid.getByRole('button', { name: 'Cancel' }).click();
  await expect(kid.getByLabel('New PIN')).toBeHidden();
  // The button comes back with the focus, not <body>; Esc closes the form the same way
  await expect(kid.getByRole('button', { name: 'Change PIN of Kiddo' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(kid.getByLabel('New PIN')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(kid.getByLabel('New PIN')).toBeHidden();
  await expect(kid.getByRole('button', { name: 'Change PIN of Kiddo' })).toBeFocused();

  await kid.getByRole('button', { name: 'Change PIN of Kiddo' }).click();
  await kid.getByLabel('New PIN').fill('12a');
  await kid.getByRole('button', { name: 'Save PIN' }).click();
  await expect(kid.getByText('The PIN must be 4 to 6 digits')).toBeVisible();

  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PUT' && /\/pin$/.test(r.url())),
    (async () => {
      await kid.getByLabel('New PIN').fill('4321');
      await kid.getByRole('button', { name: 'Save PIN' }).click();
    })(),
  ]);
  expect(response.status()).toBeLessThan(300);
  await expect(kid.getByLabel('New PIN')).toBeHidden();
  await expect(page.getByText('PIN changed')).toBeVisible();
  await expect(kid.getByRole('button', { name: 'Change PIN of Kiddo' })).toBeFocused();
});

test('70. trusted devices: empty list, trust this browser, revoke', async ({ page, request }) => {
  const { familyPath } = await parentWithFamily(page, request);
  await page.goto(`${familyPath}/members`);
  const devices = sectionOf(page, 'Trusted devices');

  await expect(devices.getByText('No trusted devices yet.')).toBeVisible();
  await expect(devices.getByLabel('Device name')).toHaveAttribute('placeholder', 'Kitchen tablet');

  await trustThisBrowser(page, 'Kitchen tablet');
  await expect(devices.getByText('No trusted devices yet.')).toBeHidden();
  await expect(devices.getByRole('listitem')).toHaveCount(1);
  await expect(devices.getByRole('listitem')).toContainText('Kitchen tablet');

  await devices.getByRole('button', { name: 'Revoke Kitchen tablet' }).click();
  await expect(devices.getByText('No trusted devices yet.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Trusted devices' })).toBeFocused();
  await page.reload();
  await expect(
    sectionOf(page, 'Trusted devices').getByText('No trusted devices yet.'),
  ).toBeVisible();
});

test('71. a member leaves the family and it is no longer listed', async ({
  page,
  browser,
  baseURL,
  request,
}) => {
  const { familyId, token } = await parentWithFamily(page, request);
  const guest = await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');

  const guestPage = await anotherPerson(browser, baseURL);
  await logInAs(guestPage, guest);
  await guestPage.goto(`/families/${familyId}/members`);

  const dismissed = answerConfirm(guestPage, false);
  await guestPage.getByRole('button', { name: 'Leave the family' }).click();
  await expect.poll(dismissed.message).not.toBe('');
  await expect(guestPage).toHaveURL(`/families/${familyId}/members`);

  answerConfirm(guestPage, true);
  await guestPage.getByRole('button', { name: 'Leave the family' }).click();

  await expect(guestPage).toHaveURL('/');
  await expect(guestPage.getByRole('heading', { name: `Hi, ${guest.name}` })).toBeVisible();
  // Asked from the server, not only the list the page edited after leaving
  await guestPage.reload();
  await expect(guestPage.getByRole('heading', { name: 'Create your family' })).toBeVisible();
  await expect(guestPage.getByRole('link', { name: 'The Testers' })).toBeHidden();
  await guestPage.context().close();
});

test('72. the last parent cannot leave while others stay; the only member leaves and the family is deleted', async ({
  page,
  request,
}) => {
  const { familyPath, familyId, token } = await parentWithFamily(page, request);
  const guest = await addMemberViaApi(request, token, familyId, 'guest', 'Gwen Guest');
  await page.goto(`${familyPath}/members`);

  answerConfirm(page, true);
  await page.getByRole('button', { name: 'Leave the family' }).click();
  await expect(page.getByRole('alert')).toHaveText(
    'A family needs a parent: make someone else a parent first',
  );
  await expect(page).toHaveURL(`${familyPath}/members`);

  // Once the guest has gone, I am the only member: leaving deletes the family
  const res = await request.delete(`/api/families/${familyId}/members/${guest.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(204);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Members of The Testers' })).toBeVisible();
  await expect(row(page, guest.name)).toBeHidden();

  const alone = answerConfirm(page, true);
  await page.getByRole('button', { name: 'Leave the family' }).click();
  await expect
    .poll(alone.message)
    .toBe('You are the only member: the family will be deleted with all its boards. Leave?');
  await expect(page).toHaveURL('/');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Create your family' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'The Testers' })).toBeHidden();
  const family = await request.get(`/api/families/${familyId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(family.status()).toBe(404);
});
