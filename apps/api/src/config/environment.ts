import type { ConfigService } from '@nestjs/config';

// The values NODE_ENV may take. The API integration tests run their API with "test"
// (apps/api/test/global-setup.ts)
export const NODE_ENVS = ['development', 'production', 'test'] as const;
export type NodeEnv = (typeof NODE_ENVS)[number];

// ConfigModule's validate hook: runs once at startup with .env and the process environment
// merged. A missing or misspelled NODE_ENV ("prod", "Production") stops the API right away
// instead of quietly running with settings nobody chose.
export function validateEnvironment(env: Record<string, unknown>): Record<string, unknown> {
  const value = env.NODE_ENV;
  if (!NODE_ENVS.includes(value as NodeEnv)) {
    const got = value === undefined ? 'it is not set' : `got ${JSON.stringify(value)}`;
    throw new Error(`NODE_ENV must be one of ${NODE_ENVS.join(', ')}: ${got}`);
  }
  return env;
}

// Development-only conveniences (the Swagger docs, cookies over plain HTTP) are turned on by
// naming development, never by the absence of production: a setting that is off by mistake
// stays safe.
export function isDevelopment(config: ConfigService): boolean {
  return config.get('NODE_ENV') === 'development';
}

// Cookies with Secure go over HTTPS only. Chromium and Firefox accept them on http://localhost
// too (Safari may not), but no browser does on a LAN address such as http://192.168.1.10:5173,
// which development may use
export function secureCookies(config: ConfigService): boolean {
  return !isDevelopment(config);
}
