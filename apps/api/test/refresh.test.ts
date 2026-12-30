import { describe, expect, it } from 'vitest';
import { REFRESH_ROTATED, type AuthResponse } from '@family/shared';
import { call, expectStatus, newUser } from './helpers';

// The refresh cookie rotates on every /auth/refresh. Two tabs share it, so one of two refreshes
// sent together comes second with a token replaced a moment ago
describe('refreshing with a cookie that was just replaced', () => {
  it('answers 401 with the reason "rotated", and the new cookie still works', async () => {
    const signedUp = await call<AuthResponse>('POST', '/auth/register', { body: newUser() });
    expect(signedUp.status).toBe(201);
    const first = signedUp.cookies.refresh_token;

    const winner = await call<AuthResponse>('POST', '/auth/refresh', {
      cookies: { refresh_token: first },
    });
    expectStatus(winner, 200);
    const loser = await call<{ reason?: string }>('POST', '/auth/refresh', {
      cookies: { refresh_token: first },
    });
    expect(loser.status).toBe(401);
    expect(loser.body.reason).toBe(REFRESH_ROTATED);

    // Not counted as theft: the session of the new cookie goes on
    const next = await call<AuthResponse>('POST', '/auth/refresh', {
      cookies: { refresh_token: winner.cookies.refresh_token },
    });
    expectStatus(next, 200);
  });

  it('gives an unknown token a plain 401, which ends the session', async () => {
    const res = await call<{ reason?: string }>('POST', '/auth/refresh', {
      cookies: { refresh_token: 'not-a-real-token' },
    });
    expect(res.status).toBe(401);
    expect(res.body.reason).toBeUndefined();
  });
});
