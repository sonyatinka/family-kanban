// Shared by global-setup.ts (which starts the API) and helpers.ts (which calls it).

// Not 3000 (pnpm dev) and not 3001 (the Playwright tests and verify-step runs), so the
// integration tests can run while those are running
export const API_PORT = 3002;

// Dropped and created again before every run. Never the development database
export const TEST_DATABASE = 'family_kanban_test';

// Redis database number for the test API (development uses 0, the default), so keys the tests
// write (rate limits, from stage 3 step 4) never mix with development ones
export const TEST_REDIS_DB = 1;
