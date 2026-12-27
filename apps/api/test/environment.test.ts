import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import type { AuthResponse, FamilyDetails } from '@family/shared';
import { call, expectStatus, newUser } from './helpers';

// NODE_ENV decides the Secure flag of the cookies and the Swagger docs. The shared test API runs
// with NODE_ENV=test (global-setup sets it), so these tests start APIs of their own with other
// values, one at a time, on a port of their own, against the same test databases. Their output
// goes to test-results/api-3003.log, as the shared API's goes to api.log.
const PORT = 3003;
const BASE = `http://localhost:${PORT}/api`;
const STARTUP_MS = 30_000;
// How long a stopped API may take to shut down before it is killed outright
const STOP_MS = 5_000;

let api: ChildProcess | undefined;
let log: WriteStream;

beforeAll(() => {
  const dir = path.join(path.dirname(path.dirname(inject('testApi').main)), 'test-results');
  mkdirSync(dir, { recursive: true });
  log = createWriteStream(path.join(dir, `api-${PORT}.log`));
});

afterEach(async () => {
  if (api) await stop(api);
  api = undefined;
});

afterAll(async () => {
  log.end();
  await once(log, 'finish');
});

// Ended by itself or by a signal (then exitCode stays null and signalCode is set)
function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

// A graceful stop first; if the API hangs in its shutdown, a kill that can't be ignored, so it
// never stays on the port for the next test. (On Windows both end the process at once)
async function stop(child: ChildProcess) {
  if (exited(child)) return;
  // close, not exit: by then the output has been read, so nothing is written to the log later
  const done = once(child, 'close');
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
  await done;
  clearTimeout(timer);
}

// Starts dist/main.js with the given NODE_ENV (it wins over the one in .env). Its output is kept
// in memory too: a test that expects a failure at startup reads it
function startApi(nodeEnv: string) {
  const { main, env } = inject('testApi');
  const child = spawn(process.execPath, ['--enable-source-maps', main], {
    cwd: path.dirname(path.dirname(main)), // apps/api, where the API finds the root .env
    env: { ...process.env, ...env, PORT: String(PORT), NODE_ENV: nodeEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  log.write(`\n--- NODE_ENV=${nodeEnv} ---\n`);
  let output = '';
  const keep = (chunk: Buffer) => {
    output += chunk;
    if (!log.writableEnded) log.write(chunk);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  api = child;
  return { child, output: () => output };
}

async function answers(): Promise<boolean> {
  try {
    await fetch(`${BASE}/health`);
    return true;
  } catch {
    return false;
  }
}

// A server left on the port (an API of an interrupted run: on Windows a child process outlives
// its parent) would be tested instead of ours
async function expectPortFree() {
  expect(
    await answers(),
    `port ${PORT} is taken: stop the server running there (maybe an API left by an interrupted test run)`,
  ).toBe(false);
}

async function startAndWait(nodeEnv: string) {
  await expectPortFree();
  const started = startApi(nodeEnv);
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (exited(started.child)) {
      throw new Error(`The API exited at startup:\n${started.output()}`);
    }
    if (await answers()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`The API didn't answer within ${STARTUP_MS / 1000} s:\n${started.output()}`);
}

// Which cookies of a sign-up and of trusting a browser carry Secure:
// { refresh_token: true, family_device: true }
async function secureFlags(base?: string): Promise<Record<string, boolean>> {
  const signUp = await call<AuthResponse>('POST', '/auth/register', { body: newUser(), base });
  const { accessToken } = expectStatus(signUp, 201);
  const family = expectStatus(
    await call<FamilyDetails>('POST', '/families', {
      token: accessToken,
      body: { name: 'Test family' },
      base,
    }),
    201,
  );
  const device = await call('POST', `/families/${family.id}/devices`, {
    token: accessToken,
    body: { name: 'Kitchen tablet' },
    base,
  });
  expectStatus(device, 201);
  return { ...flagsOf(signUp.headers), ...flagsOf(device.headers) };
}

// "refresh_token=abc; Max-Age=…; Path=/api/auth; HttpOnly; Secure; SameSite=Strict" → true
function flagsOf(headers: Headers): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  for (const line of headers.getSetCookie()) {
    const [pair, ...attributes] = line.split(';').map((part) => part.trim());
    result[pair.slice(0, pair.indexOf('='))] = attributes.some((a) => a.toLowerCase() === 'secure');
  }
  return result;
}

async function docsStatus(): Promise<number> {
  return (await fetch(`${BASE}/docs-json`)).status;
}

describe('NODE_ENV', () => {
  it(
    'production: the cookies are Secure, the docs are closed',
    async () => {
      await startAndWait('production');
      expect(await secureFlags(BASE)).toEqual({ refresh_token: true, family_device: true });
      expect(await docsStatus()).toBe(404);
    },
    STARTUP_MS + 20_000,
  );

  it(
    'development: the cookies work over plain HTTP, the docs are open',
    async () => {
      await startAndWait('development');
      expect(await secureFlags(BASE)).toEqual({ refresh_token: false, family_device: false });
      expect(await docsStatus()).toBe(200);
    },
    STARTUP_MS + 20_000,
  );

  it('test (the API the other tests use): the cookies are Secure', async () => {
    expect(await secureFlags()).toEqual({ refresh_token: true, family_device: true });
  });

  it(
    'a misspelled value stops the API at startup',
    async () => {
      await expectPortFree();
      const { child, output } = startApi('prod');
      // close, not exit: it comes once the output has been read to the end
      const [code] = (await once(child, 'close')) as [number | null];
      expect(code).not.toBe(0);
      expect(output()).toContain(
        'NODE_ENV must be one of development, production, test: got "prod"',
      );
      expect(await answers()).toBe(false);
    },
    STARTUP_MS,
  );
});
