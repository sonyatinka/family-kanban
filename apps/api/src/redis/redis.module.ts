import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

// DI token for the shared ioredis client, as DB is for Drizzle
export const REDIS = 'REDIS';

// ioredis emits an "error" event on every failed reconnection, and without a listener it prints
// "Unhandled error event" each time. One line when Redis goes away and one when it is back.
// effect: what stops working meanwhile
export function logOutages(redis: Redis, effect: string, logger = new Logger('Redis')) {
  let down = false;
  redis.on('error', (err: Error & { code?: string }) => {
    if (down) return;
    down = true;
    logger.warn(`Redis is unreachable (${err.code ?? err.message}): ${effect}`);
  });
  redis.on('ready', () => {
    if (!down) return;
    down = false;
    logger.log('Redis is reachable again');
  });
}

// Global, like DbModule: one connection for the health check and the login limiter
@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redis = new Redis(config.getOrThrow<string>('REDIS_URL'), {
          // Connect on the first command, so the API starts while Redis is down
          lazyConnect: true,
          // While Redis is down a command fails after one reconnection attempt instead of
          // waiting in the queue: the health check says "down", a login answers 503
          maxRetriesPerRequest: 1,
        });
        logOutages(redis, 'logins answer 503');
        return redis;
      },
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  // After the HTTP server has stopped, like DbModule's pool
  onApplicationShutdown() {
    this.redis.disconnect();
  }
}
