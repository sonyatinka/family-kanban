import { defineConfig } from 'vitest/config';

// API integration tests. test/global-setup.ts recreates the test database, applies the
// migrations and starts the built API (dist/) on its own port; the tests in test/*.test.ts send
// HTTP requests to it, as a client would. Run them with `pnpm test:api` from the repo root,
// which builds shared and the API first.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // A test sends dozens of requests through the network and Postgres; the default 5 s is
    // tight on a busy machine
    testTimeout: 20_000,
  },
});
