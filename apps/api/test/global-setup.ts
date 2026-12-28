import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import Redis from 'ioredis';
import { Client } from 'pg';
import type { TestProject } from 'vitest/node';
import { API_PORT, TEST_DATABASE, TEST_REDIS_DB } from './config';

// Runs once before all test files (Vitest's globalSetup), in the main Vitest process:
// 1. drops and creates the test database, so every run starts empty and nothing needs cleaning;
// 2. applies the migrations from drizzle/, the same files `pnpm db:migrate` applies, and
//    empties the test Redis database (login attempt counters);
// 3. starts the built API (dist/main.js) on API_PORT against those databases.
// The returned function stops the API after the last test.
export default async function setup(project: TestProject) {
  const root = project.config.root; // apps/api
  const main = path.join(root, 'dist', 'main.js');
  if (!existsSync(main)) {
    throw new Error('dist/main.js is missing: run `pnpm test:api` from the repo root (it builds)');
  }

  // The same root .env the API reads. On CI the workflow writes it from .env.example
  process.loadEnvFile(path.resolve(root, '../../.env'));
  const devDatabaseUrl = required('DATABASE_URL');
  const databaseUrl = withPath(devDatabaseUrl, `/${TEST_DATABASE}`);
  const redisUrl = withPath(required('REDIS_URL'), `/${TEST_REDIS_DB}`);

  // A server already answering on the port would be tested instead of ours. Checked before
  // touching the database: an API left over from an interrupted run is connected to it
  if (await answers(healthUrl())) {
    throw new Error(`Port ${API_PORT} is taken: stop the server running there`);
  }

  // A database can't be dropped while connected to it: connect to the maintenance database
  await recreateDatabase(withPath(devDatabaseUrl, '/postgres'));
  await applyMigrations(databaseUrl, path.join(root, 'drizzle'));
  // Login attempt counters of the previous run live 15 minutes: start without them
  await clearRedis(redisUrl);
  // A secret of its own for the test API, so a test can sign a token the API accepts (one that
  // expires in a few seconds: realtime.test.ts). Not the one in .env: the tests never learn it
  const jwtSecret = randomBytes(32).toString('base64url');
  const apiEnv = { DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, JWT_ACCESS_SECRET: jwtSecret };
  // environment.test.ts starts APIs with other NODE_ENV values against the same databases
  project.provide('testApi', { main, env: apiEnv });

  // The API's output goes to a file: a 500 in a test shows its stack trace there
  const logDir = path.join(root, 'test-results');
  mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'api.log');
  const log = createWriteStream(logFile);

  // Variables set here win over the .env file (ConfigModule doesn't overwrite them). NODE_ENV
  // is set too: Vitest fills in "test" only when the shell has none, and a NODE_ENV=development
  // set on the machine would run the tests against a development API
  const api = spawn(process.execPath, ['--enable-source-maps', main], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(API_PORT),
      ...apiEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // end: false, because by default pipe() closes the file when its source ends: the stream
  // that ended first would close it under the other one ("write after end"). The teardown
  // closes it once the API has exited
  api.stdout.pipe(log, { end: false });
  api.stderr.pipe(log, { end: false });

  const stop = async () => {
    if (api.exitCode === null) {
      api.kill();
      await once(api, 'exit');
    }
    log.end();
  };

  try {
    await waitUntilUp(() => api.exitCode !== null, logFile);
  } catch (err) {
    await stop();
    throw err;
  }
  return stop;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set in the root .env`);
  return value;
}

// The same server and credentials, another database (Postgres) or database number (Redis)
function withPath(url: string, pathname: string): string {
  const u = new URL(url);
  u.pathname = pathname;
  return u.toString();
}

async function recreateDatabase(maintenanceUrl: string) {
  const client = new Client({ connectionString: maintenanceUrl });
  await client.connect();
  try {
    // FORCE closes connections left by a test run that was killed halfway
    await client.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${TEST_DATABASE}`);
  } finally {
    await client.end();
  }
}

async function applyMigrations(databaseUrl: string, migrationsFolder: string) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.end();
  }
}

// Only the test database number (TEST_REDIS_DB): FLUSHDB empties one database, not the server
async function clearRedis(redisUrl: string) {
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.flushdb();
  } finally {
    redis.disconnect();
  }
}

function healthUrl() {
  return `http://localhost:${API_PORT}/api/health`;
}

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilUp(exited: () => boolean, logFile: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (exited()) throw new Error(`The API exited at startup, see ${logFile}`);
    if (await answers(healthUrl())) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`The API didn't answer within 30 s, see ${logFile}`);
}
