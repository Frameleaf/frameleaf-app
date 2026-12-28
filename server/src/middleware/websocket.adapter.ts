import { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/postgres-adapter';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { type Pool, type PoolClient } from 'pg';
import { Server, ServerOptions } from 'socket.io';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { closeSharedServicePool, createSharedServicePool, trackPoolClients } from 'src/utils/shared-service-pool.js';

const SOCKET_CHANNEL_PREFIX = 'frameleaf-socket.io';
const WORKER_HEARTBEAT_MS = 2000;
const WORKER_HEARTBEAT_RETRY_MS = 1000;
const WORKER_LEASE_SECONDS = 6;
const WORKER_CLEANUP_MS = 60_000;
const ADAPTER_CLEANUP_MS = 60_000;
const ADAPTER_HEARTBEAT_TIMEOUT_MS = 6000;
const WORKER_DISCOVERY_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 50;

const serverTransports = new WeakMap<Server, PostgresSocketTransport>();

type InternalAdapterPubSub = {
  client?: { close: () => void };
};

export const withSocketPublication = async (server: Server, action: (workerId: string) => unknown): Promise<void> => {
  const transport = serverTransports.get(server);
  if (!transport) {
    throw new Error('PostgreSQL websocket transport is unavailable');
  }
  await transport.publish(() => action(transport.workerId));
};

export const withSocketConfigUpdate = async (
  server: Server,
  action: (expectedWorkers: readonly string[], publisherWorkerId: string) => Promise<void>,
): Promise<void> => {
  const transport = serverTransports.get(server);
  if (!transport) {
    throw new Error('PostgreSQL websocket transport is unavailable');
  }
  await transport.publish(async () => {
    const peerWorkers = await transport.discoverWorkers(server, true);
    await action(peerWorkers, transport.workerId);
  });
};

export class PostgresSocketTransport {
  readonly pool: Pool;
  readonly workerId = randomUUID();

  private readonly clients: Set<PoolClient>;
  private readonly pendingListenWaiters = new Map<string, () => void>();
  private readonly activeChannels = new Set<string>();
  private readonly inflightPublications = new Set<Promise<unknown>>();

  private heartbeatTimer?: NodeJS.Timeout;
  private inflightHeartbeat?: Promise<void>;
  private lastCleanupAt = 0;
  private closed = false;
  private attachedServer?: Server;
  private startupPromise?: Promise<void>;
  private failedPublicationCount = 0;
  private lastPublicationError?: unknown;

  constructor(config: ConfigRepository) {
    this.pool = createSharedServicePool(config, 'websocket', 3);
    this.clients = trackPoolClients(this.pool);
    this.instrumentPoolQuery();
    this.instrumentClientListen();
  }

  attach(server: Server, registerWorker = true): Promise<void> {
    this.attachedServer = server;
    serverTransports.set(server, this);

    server.adapter(
      createAdapter(this.pool, {
        channelPrefix: SOCKET_CHANNEL_PREFIX,
        tableName: 'public.socket_io_attachments',
        cleanupInterval: ADAPTER_CLEANUP_MS,
        // PostgreSQL refuses a NOTIFY of 8000 bytes or more; the adapter's default still sends exactly 8000
        payloadThreshold: 7999,
        heartbeatInterval: WORKER_HEARTBEAT_MS,
        heartbeatTimeout: ADAPTER_HEARTBEAT_TIMEOUT_MS,
        errorHandler: (error) => console.error('PostgreSQL websocket transport failed:', error.message),
      }),
    );

    const startup = this.awaitChannelReady(`${SOCKET_CHANNEL_PREFIX}#/`).then(async () => {
      if (this.closed) {
        throw new Error('Websocket transport stopped during startup');
      }
      await server.sockets.adapter.init();
      if (registerWorker) {
        await this.updateWorkerLease();
        this.startHeartbeatLoop();
      }
    });

    this.startupPromise = startup;
    void startup.catch((error: Error) => console.error('Websocket transport startup failed:', error.message));
    return startup;
  }

  async publish(action: () => unknown): Promise<void> {
    if (this.closed) {
      throw new Error('PostgreSQL websocket transport is stopping');
    }

    const failuresBefore = this.failedPublicationCount;
    await action();
    await Promise.all(this.inflightPublications);

    if (this.failedPublicationCount !== failuresBefore) {
      throw this.lastPublicationError;
    }
  }

  async discoverWorkers(server: Server, excludeSelf: true): Promise<string[]>;
  async discoverWorkers(server: Server, excludeSelf?: false): Promise<number>;
  async discoverWorkers(server: Server, excludeSelf = false): Promise<number | string[]> {
    if (excludeSelf) {
      await this.startupPromise;
    }

    const { rows } = await this.pool.query<{ count: number; selfLive: boolean; workerIds: string[] }>(
      `SELECT COUNT(*) FILTER (WHERE NOT $1::boolean OR id <> $2)::integer AS count,
      COALESCE(bool_or(id = $2), false) AS "selfLive",
      COALESCE(array_agg(id::text ORDER BY id) FILTER (WHERE id <> $2), ARRAY[]::text[]) AS "workerIds"
      FROM public.frameleaf_websocket_worker WHERE expires_at > clock_timestamp()`,
      [excludeSelf, this.workerId],
    );

    const summary = rows[0];
    if (excludeSelf && !summary.selfLive) {
      throw new Error('Configuration publisher is not a live registered websocket worker');
    }

    const expectedPeers = summary.count;
    if (expectedPeers === 0 && !excludeSelf) {
      throw new Error('No live websocket workers are available to acknowledge a restart');
    }

    await server.sockets.adapter.init();
    const deadline = Date.now() + WORKER_DISCOVERY_TIMEOUT_MS;
    while ((await server.sockets.adapter.serverCount()) - 1 < expectedPeers) {
      if (Date.now() >= deadline) {
        throw new Error('PostgreSQL websocket worker discovery timed out');
      }
      await delay(POLL_INTERVAL_MS);
    }

    return excludeSelf ? summary.workerIds : expectedPeers;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.attachedServer && serverTransports.get(this.attachedServer) === this) {
      serverTransports.delete(this.attachedServer);
    }

    clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    await this.startupPromise?.catch(() => {
      // Ensure cleanup runs even if initialization rejected
    });
    await this.inflightHeartbeat;

    try {
      await this.attachedServer?.sockets.adapter.close();
      await this.pool.query('DELETE FROM public.frameleaf_websocket_worker WHERE id = $1', [this.workerId]);
    } finally {
      await closeSharedServicePool(this.pool, this.clients);
      (this.attachedServer?.sockets.adapter as InternalAdapterPubSub | undefined)?.client?.close();
    }
  }

  private instrumentPoolQuery(): void {
    this.pool.query = new Proxy(this.pool.query, {
      apply: (target, receiver, args) => {
        const result = Reflect.apply(target, receiver, args);
        if (args[0] === 'SELECT pg_notify($1, $2)' && result instanceof Promise) {
          this.inflightPublications.add(result);
          void result.then(
            () => {
              this.inflightPublications.delete(result);
            },
            (error: unknown) => {
              this.failedPublicationCount++;
              this.lastPublicationError = error;
              this.inflightPublications.delete(result);
            },
          );
        }
        return result;
      },
    });
  }

  private instrumentClientListen(): void {
    this.pool.on('connect', (client: PoolClient) => {
      client.query = new Proxy(client.query, {
        apply: (target, receiver, args) => {
          const result = Reflect.apply(target, receiver, args);
          const sql = args[0];
          if (typeof sql === 'string' && sql.startsWith('LISTEN ') && result instanceof Promise) {
            void result
              .then(() => {
                const channel = sql.slice('LISTEN "'.length, -1);
                this.activeChannels.add(channel);
                this.pendingListenWaiters.get(channel)?.();
              })
              .catch(() => {
                // Adapter handles LISTEN retries while startup enforces its own timeout
              });
          }
          return result;
        },
      });
      client.once('end', () => this.activeChannels.clear());
    });
  }

  private startHeartbeatLoop(): void {
    const schedule = (delayMs: number) => {
      if (this.closed) {
        return;
      }
      this.heartbeatTimer = setTimeout(() => {
        if (this.closed || this.inflightHeartbeat) {
          return;
        }
        let nextDelay = WORKER_HEARTBEAT_MS;
        this.inflightHeartbeat = this.updateWorkerLease()
          .catch((error: Error) => {
            nextDelay = WORKER_HEARTBEAT_RETRY_MS;
            console.error('Websocket worker heartbeat failed:', error.message);
          })
          .finally(() => {
            this.inflightHeartbeat = undefined;
            schedule(nextDelay);
          });
      }, delayMs);
      this.heartbeatTimer.unref();
    };
    schedule(WORKER_HEARTBEAT_MS);
  }

  private async awaitChannelReady(channel: string): Promise<void> {
    if (this.activeChannels.has(channel)) {
      return;
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.pendingListenWaiters.set(channel, resolve);
        timeoutHandle = setTimeout(
          () => reject(new Error('PostgreSQL websocket LISTEN timed out')),
          WORKER_DISCOVERY_TIMEOUT_MS,
        );
      });
    } finally {
      clearTimeout(timeoutHandle);
      this.pendingListenWaiters.delete(channel);
    }
  }

  private async updateWorkerLease(): Promise<void> {
    if (this.closed) {
      return;
    }

    await this.pool.query(
      `INSERT INTO public.frameleaf_websocket_worker (id, expires_at)
      VALUES ($1, clock_timestamp() + interval '${WORKER_LEASE_SECONDS} seconds')
      ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [this.workerId],
    );

    const now = Date.now();
    if (now - this.lastCleanupAt < WORKER_CLEANUP_MS) {
      return;
    }
    this.lastCleanupAt = now;

    await this.pool.query(`DELETE FROM public.frameleaf_websocket_worker WHERE id IN (
      SELECT id FROM public.frameleaf_websocket_worker WHERE expires_at <= clock_timestamp()
      ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED
    ) AND expires_at <= clock_timestamp()`);
  }
}

export class WebSocketAdapter extends IoAdapter {
  private readonly activeTransports = new Map<Server, PostgresSocketTransport>();

  constructor(private app: INestApplicationContext) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    const server: Server = super.createIOServer(port, options);
    const transport = new PostgresSocketTransport(this.app.get(ConfigRepository));
    this.activeTransports.set(server, transport);
    void transport.attach(server);
    return server;
  }

  override async close(server: Server): Promise<void> {
    try {
      await super.close(server);
    } finally {
      const transport = this.activeTransports.get(server);
      this.activeTransports.delete(server);
      await transport?.close();
    }
  }
}
