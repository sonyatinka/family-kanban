import { expect, test } from '@playwright/test';

// Requests straight to the API, for answers the web app never provokes. Stage 3 brings real
// API integration tests; until then such cases live here.

test('A1. a body that is not an object gets a 400 that says why', async ({ request }) => {
  const res = await request.post('/api/auth/register', { data: ['not', 'an', 'object'] });
  expect(res.status()).toBe(400);
  const body = (await res.json()) as { message: string; errors: Record<string, string[]> };
  // The issue belongs to the body as a whole, not to a field, so it is in the message
  expect(body.message).toMatch(/^Validation failed: .*expected object/);
  expect(body.errors).toEqual({});
});
