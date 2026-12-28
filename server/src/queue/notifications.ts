import { performance } from 'node:perf_hooks';
import type { DatabaseConnectionParams } from '@frameleaf/sql-tools';
import type { Pool, PoolClient } from 'pg';
import { createDatabasePool } from 'src/utils/shared-service-pool.js';

export const QUEUE_CHANNEL = 'frameleaf_jobs';

const DEFAULT_RETRY_MS = 30_000;
const LISTEN_TIMEOUT_MS = 5000;

export type ChannelNotificationHandle = {
  isSubscribed: () => boolean;
  connect: () => void;
  close: () => Promise<void>;
};

type PgPoolLike = Pick<Pool, 'connect' | 'end'>;
type LegacyListenClient = {
  listen: (channel: string, onMessage: () => void, onConnected: () => void) => Promise<unknown>;
  end: (options: { timeout: number }) => Promise<unknown>;
};

type ChannelNotificationOptions = {
  retryMs?: number;
  onSubscribed?: (subscribed: boolean) => void;
};

const isPgPool = (target: unknown): target is PgPoolLike =>
  typeof target === 'object' && target !== null && typeof (target as PgPoolLike).connect === 'function';

const isLegacyListenClient = (target: unknown): target is LegacyListenClient =>
  (typeof target === 'object' || typeof target === 'function') &&
  target !== null &&
  typeof (target as LegacyListenClient).listen === 'function';

/**
 * One dedicated PostgreSQL LISTEN session backed by `pg` so socket `error` and `end` events immediately clear
 * `isSubscribed()`, notify callers to restore short fallback polling, and allow `connect()` to re-subscribe.
 */
export function pgChannelNotifications(
  target: DatabaseConnectionParams | PgPoolLike,
  channel: string,
  wake: () => void,
  options: ChannelNotificationOptions = {},
): ChannelNotificationHandle {
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const ownsPool = !isPgPool(target);
  const pool: PgPoolLike = isPgPool(target)
    ? target
    : createDatabasePool(target, {
        application_name: `frameleaf:listen:${channel}`,
        max: 1,
        connectionTimeoutMillis: LISTEN_TIMEOUT_MS,
        statement_timeout: LISTEN_TIMEOUT_MS,
      });
  if (ownsPool && 'on' in pool && typeof (pool as Pool).on === 'function') {
    (pool as Pool).on('error', () => {
      // Connection drops are observed on the held LISTEN client and retried by `connect()`.
    });
  }

  let subscribed = false;
  let pending = false;
  let closed = false;
  let nextConnect = 0;
  let activeClient: PoolClient | undefined;
  let detachClient: (() => void) | undefined;

  const setSubscribed = (next: boolean) => {
    if (subscribed === next) return;
    subscribed = next;
    options.onSubscribed?.(next);
  };

  const releaseClient = (client: PoolClient, destroy: boolean) => {
    if (activeClient === client) {
      activeClient = undefined;
      detachClient?.();
      detachClient = undefined;
    }
    try {
      client.release(destroy);
    } catch {
      // The client may already have been released on disconnect.
    }
  };

  return {
    isSubscribed: () => subscribed,
    connect() {
      if (closed || subscribed || pending || performance.now() < nextConnect) return;
      pending = true;
      nextConnect = performance.now() + retryMs;
      void (async () => {
        let client: PoolClient | undefined;
        let dropped = false;
        const onNotification = () => wake();
        const drop = () => {
          if (dropped) return;
          dropped = true;
          setSubscribed(false);
          if (client) {
            releaseClient(client, true);
          }
        };
        try {
          client = await pool.connect();
          if (closed) {
            releaseClient(client, true);
            return;
          }
          activeClient = client;
          client.on('notification', onNotification);
          client.on('error', drop);
          client.once('end', drop);
          detachClient = () => {
            client?.off('notification', onNotification);
            client?.off('error', drop);
            client?.off('end', drop);
          };
          const quotedChannel = `"${channel.replaceAll('"', '""')}"`;
          await client.query(`LISTEN ${quotedChannel}`);
          if (closed || dropped || activeClient !== client) {
            if (!dropped) drop();
            return;
          }
          setSubscribed(true);
          wake();
        } catch {
          drop();
        } finally {
          pending = false;
        }
      })();
    },
    async close() {
      closed = true;
      setSubscribed(false);
      if (activeClient) {
        releaseClient(activeClient, true);
      }
      if (ownsPool) {
        await pool.end().catch(() => {});
      }
    },
  };
}

/** One dedicated LISTEN session; failed initial connection or disconnect retries on the bounded scan. */
export function queueNotifications(
  target: DatabaseConnectionParams | PgPoolLike | LegacyListenClient,
  wake: () => void,
  options?: ChannelNotificationOptions,
): ChannelNotificationHandle {
  if (!isLegacyListenClient(target)) {
    return pgChannelNotifications(target, QUEUE_CHANNEL, wake, options);
  }
  // Legacy postgres.js clients hide listener socket drops inside an internal pool, so `isSubscribed()`
  // stays conservatively false and keeps the 5-second fallback scan active while still delivering wakes.
  let listening = false;
  let pending = false;
  let closed = false;
  let nextConnect = 0;
  const retryMs = options?.retryMs ?? DEFAULT_RETRY_MS;
  return {
    isSubscribed: () => false,
    connect() {
      if (closed || listening || pending || performance.now() < nextConnect) return;
      pending = true;
      nextConnect = performance.now() + retryMs;
      void target
        .listen(QUEUE_CHANNEL, wake, wake)
        .then(() => {
          listening = true;
        })
        .catch(() => {
          // The five-second durable scan still dispatches work while notifications are unavailable.
        })
        .finally(() => {
          pending = false;
        });
    },
    async close() {
      closed = true;
      await target.end({ timeout: 1 });
    },
  };
}
