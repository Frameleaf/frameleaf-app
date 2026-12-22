import { type DatabaseConnectionParams, createPostgres } from '@frameleaf/sql-tools';

/**
 * The queue coordinator's connections: the server's own settings, which the queue code is tested against, with short
 * limits. A bare `postgres()` turned every `${text}::timestamptz` parameter into a millisecond Date, so the retention
 * cursor lost its microseconds and re-read the same 250 jobs on every sweep: no finished job was deleted again.
 */
export const createQueueClient = (
  connection: DatabaseConnectionParams,
  maxConnections: number,
  statementTimeoutMs = 5000,
) =>
  createPostgres({
    connection,
    maxConnections,
    connectTimeoutSeconds: 5,
    statementTimeoutMs,
    lockTimeoutMs: 3000,
  });
