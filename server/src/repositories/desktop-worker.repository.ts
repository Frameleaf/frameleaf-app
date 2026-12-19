import { Injectable } from '@nestjs/common';
import { type Kysely, type QueryExecutorProvider, type Selectable, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import type {
  DesktopQualificationTables,
  DesktopWorkerQualificationTable,
} from 'src/schema/tables/desktop-worker-qualification.table.js';
import { SystemMetadataKey } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { DesktopWorkerSessionTable } from 'src/schema/tables/desktop-worker-session.table.js';
import {
  desktopAccountPermitted,
  desktopAssistancePolicySchema,
  householdDevices,
} from 'src/utils/desktop-assistance-policy.js';
import { EFFECTIVE_CONFIG_LOCK } from 'src/utils/effective-config-lock.js';
import { canonicalJson } from 'src/utils/object.js';

export type DesktopWorkerTables = { desktop_worker_session: DesktopWorkerSessionTable };
export type DesktopWorkerGrant = {
  deviceId: string;
  authorizationEpoch: number;
  sessionId: string;
  credentialHash: Buffer;
};
type WorkerDatabase = DB & DesktopWorkerTables;
export type DesktopWorkerSession = Selectable<DesktopWorkerSessionTable>;
const expires = sql<Date>`clock_timestamp() + interval '1 hour'`;
const models = z.array(z.string().min(1).max(256)).max(128);

/** The saved Desktop AI processing approvals, read in the caller's transaction; undefined when unreadable. */
export async function readDesktopAssistancePolicy(db: QueryExecutorProvider) {
  const { rows } = await sql<{ value: unknown }>`SELECT value FROM system_metadata
    WHERE key=${SystemMetadataKey.FrameleafDesktopAssistance}`.execute(db);
  const parsed = desktopAssistancePolicySchema.safeParse(rows[0]?.value ?? { version: 1, accounts: {} });
  return parsed.success ? parsed.data : undefined;
}

export async function desktopWorkerAccountAllowed(db: QueryExecutorProvider, ownerId: string, isAdmin: boolean) {
  const policy = await readDesktopAssistancePolicy(db);
  return !!policy && desktopAccountPermitted(policy, ownerId, isAdmin);
}

/** FL-1484: the computers that work on everyone's photos at home, read in the caller's transaction. */
export async function desktopHouseholdDevices(db: QueryExecutorProvider): Promise<string[]> {
  const policy = await readDesktopAssistancePolicy(db);
  return policy ? [...householdDevices(policy)] : [];
}

async function lockWorkerAuthority(
  db: QueryExecutorProvider,
  grant: Omit<DesktopWorkerGrant, 'credentialHash'>,
  credentialHash: Buffer | null,
  exclusiveDevice = true,
  exclusiveSession = false,
): Promise<{ ownerId: string; modelKeys: string[]; expiresAt: Date; household: boolean } | undefined> {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${EFFECTIVE_CONFIG_LOCK},0))`.execute(db);
  const credential = credentialHash === null ? sql`true` : sql`w."tokenHash"=${credentialHash}`;
  // FOR KEY SHARE fences account deletion and authority updates (which take FOR UPDATE) without colliding
  // with concurrent quota charges (FOR NO KEY UPDATE) during imports and uploads.
  const { rows: owners } = await sql<{
    id: string;
    isAdmin: boolean;
  }>`SELECT u.id, u."isAdmin" FROM "user" u JOIN desktop_device d ON d."userId"=u.id
    WHERE d.id=${grant.deviceId} AND u."deletedAt" IS NULL FOR KEY SHARE OF u`.execute(db);
  if (owners.length !== 1) return;
  const policy = await readDesktopAssistancePolicy(db);
  if (!policy || !desktopAccountPermitted(policy, owners[0].id, owners[0].isAdmin)) return;
  const deviceLock = exclusiveDevice ? sql`FOR UPDATE` : sql`FOR SHARE`;
  const { rows: devices } = await sql`SELECT id FROM desktop_device WHERE id=${grant.deviceId}
    AND "userId"=${owners[0].id} AND "authorizationEpoch"=${grant.authorizationEpoch}
    AND state='preparing' AND mode='client-worker' AND "revokedAt" IS NULL ${deviceLock}`.execute(db);
  if (devices.length !== 1) return;
  const sessionLock = exclusiveSession ? sql`FOR NO KEY UPDATE OF w` : sql`FOR SHARE OF w`;
  const { rows } = await sql<{
    modelKeys: string[];
    expiresAt: Date;
  }>`SELECT w."modelKeys", w."expiresAt" FROM desktop_worker_session w
    JOIN session p ON p.id=w."photoSessionId" WHERE w.id=${grant.sessionId} AND w."deviceId"=${grant.deviceId}
    AND ${credential} AND w."authorizationEpoch"=${grant.authorizationEpoch} AND w."revokedAt" IS NULL AND w."expiresAt">clock_timestamp()
    AND p."userId"=${owners[0].id} AND (p."expiresAt" IS NULL OR p."expiresAt">clock_timestamp()) ${sessionLock}`.execute(
    db,
  );
  return rows[0]
    ? { ...rows[0], ownerId: owners[0].id, household: householdDevices(policy).has(grant.deviceId) }
    : undefined;
}

/** Lock owner/device/session and require the exact credential used to authenticate this request. */
export async function lockDesktopWorker(
  db: QueryExecutorProvider,
  grant: DesktopWorkerGrant,
  options: { exclusiveDevice?: boolean; exclusiveSession?: boolean } = {},
) {
  if (!Buffer.isBuffer(grant.credentialHash) || grant.credentialHash.length !== 32) return;
  return lockWorkerAuthority(
    db,
    grant,
    grant.credentialHash,
    options.exclusiveDevice ?? true,
    options.exclusiveSession ?? false,
  );
}

/** NAS-only publication checks current authority after a result was staged, independent of token renewal. */
export function lockDesktopWorkerForAdoption(
  db: QueryExecutorProvider,
  grant: Omit<DesktopWorkerGrant, 'credentialHash'>,
) {
  return lockWorkerAuthority(db, grant, null, false);
}

@Injectable()
export class DesktopWorkerRepository {
  private db: Kysely<WorkerDatabase>;
  private lastReadySequence = new Map<string, number>();
  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<DesktopWorkerTables>();
  }

  async owner(grant: DesktopWorkerGrant): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('desktop_device as device')
      .innerJoin('desktop_worker_session as worker', 'worker.deviceId', 'device.id')
      .select('device.userId')
      .where('device.id', '=', grant.deviceId)
      .where('worker.id', '=', grant.sessionId)
      .where('worker.tokenHash', '=', grant.credentialHash)
      .where('worker.authorizationEpoch', '=', grant.authorizationEpoch)
      .executeTakeFirst();
    return row?.userId;
  }

  async grantQualifiedModel(
    input: {
      grant: DesktopWorkerGrant;
      ownerId: string;
      qualification: Selectable<DesktopWorkerQualificationTable>;
      modelKeys: readonly string[];
    },
    transaction: Transaction<DB>,
  ): Promise<boolean> {
    const { grant, ownerId, qualification: expected } = input;
    const allowed = models.parse(input.modelKeys);
    if (!allowed.includes(expected.modelKey)) return false;
    const db = transaction.withTables<DesktopWorkerTables & DesktopQualificationTables>();
    const worker = await lockDesktopWorker(db, grant);
    if (!worker) return false;
    const device = await db
      .selectFrom('desktop_device')
      .select('userId')
      .where('id', '=', grant.deviceId)
      .executeTakeFirst();
    if (device?.userId !== ownerId) return false;
    const current = await db
      .selectFrom('desktop_worker_qualification')
      .selectAll()
      .where('id', '=', expected.id)
      .where('deviceId', '=', grant.deviceId)
      .where('sessionId', '=', grant.sessionId)
      .where('authorizationEpoch', '=', grant.authorizationEpoch)
      .where('expiresAt', '>', sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    if (
      !current ||
      (['modelKey', 'profileSha256', 'configSha256', 'inputKind', 'runtimeFingerprint', 'reportSha256'] as const).some(
        (key) => current[key] !== expected[key],
      ) ||
      canonicalJson(current.runtime) !== canonicalJson(expected.runtime)
    )
      return false;
    const live = await db
      .selectFrom('desktop_worker_qualification')
      .select('modelKey')
      .where('deviceId', '=', grant.deviceId)
      .where('sessionId', '=', grant.sessionId)
      .where('authorizationEpoch', '=', grant.authorizationEpoch)
      .where('expiresAt', '>', sql<Date>`clock_timestamp()`)
      .where('modelKey', 'in', [...worker.modelKeys, current.modelKey])
      .execute();
    const retained = worker.modelKeys.filter((key) => live.some((row) => row.modelKey === key));
    const keys = [...new Set([...retained, current.modelKey])].sort();
    if (keys.length > 64) return false;
    await db
      .updateTable('desktop_worker_session')
      .set({ modelKeys: sql<string[]>`${keys}::jsonb` })
      .where('id', '=', grant.sessionId)
      .execute();
    return true;
  }

  /** Whether Desktop AI processing is on for this account. */
  allowed(userId: string, isAdmin: boolean): Promise<boolean> {
    return desktopWorkerAccountAllowed(this.db, userId, isAdmin);
  }

  /**
   * Why a worker credential that did not authenticate was refused, when the reason is the account: the
   * credential names a live worker session whose account has Desktop AI processing turned off. Returns what
   * the caller needs to check the request proof before saying so.
   */
  async policyOff(
    id: string,
    tokenHash: Buffer,
  ): Promise<{ deviceId: string; publicKey: string; authorizationEpoch: number } | undefined> {
    const row = await this.db
      .selectFrom('desktop_worker_session as worker')
      .innerJoin('desktop_device as device', 'device.id', 'worker.deviceId')
      .innerJoin('user as owner', 'owner.id', 'device.userId')
      .select(['owner.id as ownerId', 'owner.isAdmin', 'device.id as deviceId', 'device.publicKey'])
      .select('worker.authorizationEpoch')
      .where('worker.id', '=', id)
      .where('worker.tokenHash', '=', tokenHash)
      .where('worker.revokedAt', 'is', null)
      .where('worker.expiresAt', '>', sql<Date>`clock_timestamp()`)
      .where('device.revokedAt', 'is', null)
      .where('owner.deletedAt', 'is', null)
      .executeTakeFirst();
    if (!row || (await desktopWorkerAccountAllowed(this.db, row.ownerId, row.isAdmin))) return;
    return { deviceId: row.deviceId, publicKey: row.publicKey, authorizationEpoch: row.authorizationEpoch };
  }

  /** This account's computer, whatever its approval: enough to check a request it signed. */
  identity(userId: string, id: string): Promise<{ publicKey: string } | undefined> {
    return this.db
      .selectFrom('desktop_device')
      .select('publicKey')
      .where('id', '=', id)
      .where('userId', '=', userId)
      .where('mode', '=', 'client-worker')
      .where('revokedAt', 'is', null)
      .executeTakeFirst();
  }

  async deviceName(id: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('desktop_device').select('name').where('id', '=', id).executeTakeFirst();
    return row?.name;
  }

  async device(userId: string, id: string) {
    const row = await this.db
      .selectFrom('desktop_device as device')
      .innerJoin('user as owner', 'owner.id', 'device.userId')
      .selectAll('device')
      .select('owner.isAdmin')
      .where('device.id', '=', id)
      .where('device.userId', '=', userId)
      .where('device.state', '=', 'preparing')
      .where('device.mode', '=', 'client-worker')
      .where('device.revokedAt', 'is', null)
      .where('owner.deletedAt', 'is', null)
      .executeTakeFirst();
    if (!row || !(await desktopWorkerAccountAllowed(this.db, userId, row.isAdmin))) return;
    const { isAdmin: _isAdmin, ...device } = row;
    return device;
  }

  issue(input: {
    deviceId: string;
    authorizationEpoch: number;
    photoSessionId: string;
    tokenHash: Buffer;
    modelKeys: string[];
  }): Promise<DesktopWorkerSession | undefined> {
    if (input.tokenHash.length !== 32) throw new Error('desktop_worker_hash_invalid');
    const modelKeys = models.parse(input.modelKeys);
    return this.db.transaction().execute(async (db) => {
      await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${EFFECTIVE_CONFIG_LOCK},0))`.execute(db);
      const { rows: owners } = await sql<{
        id: string;
        isAdmin: boolean;
      }>`SELECT u.id, u."isAdmin" FROM "user" u JOIN desktop_device d ON d."userId"=u.id
        WHERE d.id=${input.deviceId} AND u."deletedAt" IS NULL FOR KEY SHARE OF u`.execute(db);
      if (owners.length !== 1 || !(await desktopWorkerAccountAllowed(db, owners[0].id, owners[0].isAdmin))) return;
      const photo = await db
        .selectFrom('session')
        .select('id')
        .where('id', '=', input.photoSessionId)
        .where('userId', '=', owners[0].id)
        .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', sql<Date>`clock_timestamp()`)]))
        .forShare()
        .executeTakeFirst();
      if (!photo) return;
      const device = await db
        .selectFrom('desktop_device')
        .select('id')
        .where('id', '=', input.deviceId)
        .where('authorizationEpoch', '=', input.authorizationEpoch)
        .where('state', '=', 'preparing')
        .where('mode', '=', 'client-worker')
        .where('revokedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!device) return;
      const values = {
        ...input,
        modelKeys: sql<string[]>`${modelKeys}::jsonb`,
        lastSequence: 0,
        expiresAt: expires,
        revokedAt: null,
      };
      // A new photo association must never revive attempts from an earlier sign-in. The computer's
      // qualifications are kept for the new session, where they grant nothing (its `modelKeys` start as
      // issued) until the computer renews each one, which checks it against the models configured then.
      const qualifications = db.withTables<DesktopQualificationTables>();
      const kept = await qualifications
        .selectFrom('desktop_worker_qualification')
        .selectAll()
        .where('deviceId', '=', input.deviceId)
        .where('authorizationEpoch', '=', input.authorizationEpoch)
        .execute();
      await db.deleteFrom('desktop_worker_session').where('deviceId', '=', input.deviceId).execute();
      const created = await db.insertInto('desktop_worker_session').values(values).returningAll().executeTakeFirst();
      if (created && kept.length > 0)
        await qualifications
          .insertInto('desktop_worker_qualification')
          .values(
            kept.map((row) => ({
              ...row,
              sessionId: created.id,
              runtime: sql<typeof row.runtime>`${JSON.stringify(row.runtime)}::text::jsonb`,
            })),
          )
          .execute();
      return created;
    });
  }

  async session(id: string, tokenHash: Buffer) {
    const row = await this.db
      .selectFrom('desktop_worker_session as worker')
      .innerJoin('desktop_device as device', 'device.id', 'worker.deviceId')
      .innerJoin('user as owner', 'owner.id', 'device.userId')
      .innerJoin('session as photo', 'photo.id', 'worker.photoSessionId')
      .selectAll('worker')
      .select('device.publicKey')
      .select(['owner.id as ownerId', 'owner.isAdmin'])
      .where('worker.id', '=', id)
      .where('worker.tokenHash', '=', tokenHash)
      .where('worker.revokedAt', 'is', null)
      .where('worker.expiresAt', '>', sql<Date>`clock_timestamp()`)
      .whereRef('worker.authorizationEpoch', '=', 'device.authorizationEpoch')
      .whereRef('photo.userId', '=', 'owner.id')
      .where('device.state', '=', 'preparing')
      .where('device.mode', '=', 'client-worker')
      .where('device.revokedAt', 'is', null)
      .where('owner.deletedAt', 'is', null)
      .where((eb) =>
        eb.or([eb('photo.expiresAt', 'is', null), eb('photo.expiresAt', '>', sql<Date>`clock_timestamp()`)]),
      )
      .executeTakeFirst();
    if (!row || !(await desktopWorkerAccountAllowed(this.db, row.ownerId, row.isAdmin))) return;
    const { ownerId: _ownerId, isAdmin: _isAdmin, ...session } = row;
    return session;
  }

  /**
   * Registers the models this authenticated desktop worker is ready to execute directly, without running
   * qualification challenges or hourly re-verification. Rejects out-of-order older readiness snapshots
   * using a readiness-specific sequence per session (independent of unrelated heartbeat sequences).
   */
  async registerReadyModels(
    grant: DesktopWorkerGrant,
    modelKeys: readonly string[],
    sequence?: number,
    beforeCommit?: (tx: Transaction<DB>, keys: string[]) => Promise<string[]>,
  ): Promise<string[] | undefined> {
    const parsed = models.parse(modelKeys);
    const keys = [...new Set(parsed)].sort();
    if (keys.length > 64) return;
    class RollbackWithResult extends Error {
      constructor(readonly value: string[] | undefined) {
        super('rollback');
      }
    }
    let previousSequence: number | undefined;
    let recordedSequence: number | undefined;
    try {
      return await this.db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (db) => {
          // Run beforeCommit (e.g. CLIP index admission taking pg_advisory_xact_lock(912741, 1) and
          // desktop_clip_index FOR UPDATE) BEFORE lockDesktopWorker (desktop_device FOR UPDATE) to match
          // the canonical lock order across activation, publication, and input reading and avoid 40P01 deadlocks.
          const finalKeys = beforeCommit ? await beforeCommit(db as unknown as Transaction<DB>, keys) : keys;
          const normalized = [...new Set(models.parse(finalKeys))].sort();
          if (normalized.length > 64) throw new RollbackWithResult(undefined);
          const worker = await lockDesktopWorker(db, grant, { exclusiveDevice: true, exclusiveSession: true });
          if (!worker) throw new RollbackWithResult(undefined);
          if (sequence !== undefined) {
            const previous = this.lastReadySequence.get(grant.sessionId) ?? 0;
            if (sequence < previous) throw new RollbackWithResult(worker.modelKeys);
            previousSequence = this.lastReadySequence.get(grant.sessionId);
          }
          await db
            .updateTable('desktop_worker_session')
            .set({ modelKeys: sql<string[]>`${normalized}::jsonb`, lastSeenAt: sql<Date>`clock_timestamp()` })
            .where('id', '=', grant.sessionId)
            .execute();
          // Record the sequence while still holding desktop_worker_session FOR NO KEY UPDATE so a concurrent
          // request waiting on the row lock cannot unblock after COMMIT and observe a stale sequence.
          if (sequence !== undefined) {
            if (this.lastReadySequence.size >= 1024 && !this.lastReadySequence.has(grant.sessionId)) {
              const oldest = this.lastReadySequence.keys().next().value;
              if (oldest !== undefined) this.lastReadySequence.delete(oldest);
            }
            this.lastReadySequence.set(grant.sessionId, sequence);
            recordedSequence = sequence;
          }
          return normalized;
        });
    } catch (error) {
      if (recordedSequence !== undefined && this.lastReadySequence.get(grant.sessionId) === recordedSequence) {
        if (previousSequence === undefined) {
          this.lastReadySequence.delete(grant.sessionId);
        } else {
          this.lastReadySequence.set(grant.sessionId, previousSequence);
        }
      }
      if (error instanceof RollbackWithResult) {
        return error.value;
      }
      throw error;
    }
  }

  async consume(
    id: string,
    tokenHash: Buffer,
    sequence: number,
    knownGrant?: DesktopWorkerGrant,
  ): Promise<DesktopWorkerGrant | undefined> {
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 2_147_483_647) return;
    let grant = knownGrant;
    if (!grant) {
      const session = await this.session(id, tokenHash);
      if (!session) return;
      grant = {
        sessionId: session.id,
        deviceId: session.deviceId,
        authorizationEpoch: session.authorizationEpoch,
        credentialHash: Buffer.from(session.tokenHash),
      };
    }
    return this.db.transaction().execute(async (db) => {
      if (!(await lockDesktopWorker(db, grant, { exclusiveDevice: false, exclusiveSession: true }))) return;
      const updated = await db
        .updateTable('desktop_worker_session')
        .set({ lastSequence: sequence, lastSeenAt: sql<Date>`clock_timestamp()` })
        .where('id', '=', grant.sessionId)
        .where('tokenHash', '=', grant.credentialHash)
        .where('lastSequence', '<', sequence)
        .returning('id')
        .executeTakeFirst();
      return updated ? grant : undefined;
    });
  }

  rotate(grant: DesktopWorkerGrant, previousHash: Buffer, nextHash: Buffer): Promise<DesktopWorkerSession | undefined> {
    return this.db.transaction().execute(async (db) => {
      if (!(await lockDesktopWorker(db, grant, { exclusiveDevice: true, exclusiveSession: true }))) return;
      const rotated = await db
        .updateTable('desktop_worker_session')
        .set({ tokenHash: nextHash, lastSequence: 0, expiresAt: expires })
        .where('id', '=', grant.sessionId)
        .where('tokenHash', '=', previousHash)
        .returningAll()
        .executeTakeFirst();
      if (rotated) this.lastReadySequence.delete(grant.sessionId);
      return rotated;
    });
  }

  revoke(grant: DesktopWorkerGrant): Promise<boolean> {
    return this.db.transaction().execute(async (db) => {
      if (!(await lockDesktopWorker(db, grant))) return false;
      await db
        .updateTable('desktop_worker_session')
        .set({ revokedAt: sql<Date>`clock_timestamp()`, modelKeys: sql<string[]>`'[]'::jsonb` })
        .where('id', '=', grant.sessionId)
        .execute();
      this.lastReadySequence.delete(grant.sessionId);
      return true;
    });
  }
}
