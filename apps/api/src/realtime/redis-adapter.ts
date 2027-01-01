import { Logger } from '@nestjs/common';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from 'ioredis';
import { logOutages } from '../redis/redis.module';

export interface RealtimeRedis {
  adapter: ReturnType<typeof createAdapter>;
  close(): void;
}

// The Socket.IO adapter that makes several API processes one server: what one of them sends to a
// room (and serverSideEmit) is published in Redis, and every other one passes it to its own
// sockets. Two connections of their own: one that subscribes can send no other command.
// resubscribed: the subscription came back after it was lost; what was published meanwhile never
// reached this process's sockets.
// The adapter never waits for the commands it sends: without a catch a failed one is an unhandled
// rejection, which stops Node. A publish fails while Redis is down. The subscriptions wait for
// Redis; closing the connection with them queued left them pending in a test with ioredis 5.11,
// but ioredis may reject a queued command, so they are covered too
type Command = 'publish' | 'subscribe' | 'psubscribe' | 'unsubscribe' | 'punsubscribe';
function ignoreRejections(client: Redis, names: readonly Command[]) {
  const commands = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of names) {
    const command = commands[name].bind(client);
    commands[name] = (...args) => command(...args).catch(() => undefined);
  }
}

export function redisAdapter(redis: Redis, resubscribed: () => void): RealtimeRedis {
  const logger = new Logger('RealtimeRedis');
  // The shared client's options (lazyConnect, one retry): a publish fails fast while Redis is down
  const pub = redis.duplicate();
  // Waits for Redis as long as it takes: a subscription that failed at startup would never be
  // made again, and the process would hear no other one
  const sub = redis.duplicate({ lazyConnect: false, maxRetriesPerRequest: null });
  logOutages(pub, "other API processes don't hear this one", logger);
  logOutages(sub, "this API process doesn't hear the others", logger);

  // A failed publish: this process's sockets have got the event already (the adapter sends to them
  // without Redis), so only the other processes miss it; logOutages has said so
  ignoreRejections(pub, ['publish']);
  ignoreRejections(sub, ['subscribe', 'psubscribe', 'unsubscribe', 'punsubscribe']);

  let lost = false;
  sub.on('close', () => {
    lost = true;
  });
  sub.on('ready', () => {
    if (!lost) return;
    lost = false;
    resubscribed();
  });

  return {
    adapter: createAdapter(pub, sub, {
      // Pub/sub ignores the database number: processes on another Redis database (the API tests
      // on 1, `pnpm dev` and Playwright on 0) would hear each other. Processes on one database
      // are one cluster, so they must share Postgres too
      key: `socket.io-db${redis.options.db ?? 0}`,
    }),
    close() {
      pub.disconnect();
      sub.disconnect();
    },
  };
}
