import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, type Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { readFile } from 'node:fs/promises';
import type { IntegrityCheckRun, ModelDownloadKeyState, SystemMetadata } from 'src/types.js';
import { GenerateSql } from 'src/decorators.js';
import { IntegrityReport, SystemMetadataKey } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { SystemMetadataTable } from 'src/schema/tables/system-metadata.table.js';
import { lockEffectiveConfig } from 'src/utils/effective-config-lock.js';

type MetadataUpsert = Insertable<SystemMetadataTable>;

const EFFECTIVE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  SystemMetadataKey.SystemConfig,
  SystemMetadataKey.EffectiveConfigEpoch,
  SystemMetadataKey.FrameleafRecoveryMlAuthority,
  SystemMetadataKey.FrameleafDesktopAssistance,
]);

const SERVED_RELEASE_KEY = 'frameleaf-served';

const integrityCurrentExpr = (type: IntegrityReport) => sql`(("value" -> ${type}::text) -> 'current')`;

@Injectable()
export class SystemMetadataRepository {
  private insideConfigTransaction = false;

  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  /** Acquires the effective-config write lock and shares one transaction across all callback queries. */
  async withConfigTransaction<T>(
    callback: (metadata: SystemMetadataRepository, tx: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    const execute = async (tx: Transaction<DB>) => {
      await lockEffectiveConfig(tx, 'write');
      const scoped = new SystemMetadataRepository(tx);
      scoped.insideConfigTransaction = true;
      return callback(scoped, tx);
    };
    return this.inTransaction(execute);
  }

  /** Acquires the effective-config read lock so concurrent readers run together while writes serialize. */
  async withConfigRead<T>(callback: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    const execute = async (tx: Transaction<DB>) => {
      await lockEffectiveConfig(tx, 'read');
      return callback(tx);
    };
    return this.inTransaction(execute);
  }

  async getEffectiveConfigEpoch() {
    return this.get(SystemMetadataKey.EffectiveConfigEpoch);
  }

  @GenerateSql({ params: ['metadata_key'] })
  async get<T extends keyof SystemMetadata>(key: T): Promise<SystemMetadata[T] | null> {
    const row = await this.db.selectFrom('system_metadata').select('value').where('key', '=', key).executeTakeFirst();
    return row ? (row.value as SystemMetadata[T]) : null;
  }

  /** Atomically writes a single nested entry under `{ [field]: { [entry]: value } }`. */
  async setEntry(key: SystemMetadataKey, field: string, entry: string, value: unknown): Promise<void> {
    const serialized = JSON.stringify(value);
    await sql`INSERT INTO system_metadata (key, value)
      VALUES (${key}, jsonb_build_object(${field}::text, jsonb_build_object(${entry}::text, ${serialized}::text::jsonb)))
      ON CONFLICT (key) DO UPDATE SET value = jsonb_set(
        CASE WHEN jsonb_typeof(system_metadata.value -> ${field}::text) = 'object' THEN system_metadata.value
          ELSE coalesce(system_metadata.value, '{}'::jsonb) || jsonb_build_object(${field}::text, '{}'::jsonb) END,
        ARRAY[${field}::text, ${entry}::text], ${serialized}::text::jsonb)`.execute(this.db);
  }

  /** Merges `patch` into an existing object entry under `[field, entry]`; returns whether the entry existed. */
  async mergeEntry(key: SystemMetadataKey, field: string, entry: string, patch: object): Promise<boolean> {
    const result = await sql`UPDATE system_metadata SET value = jsonb_set(value, ARRAY[${field}::text, ${entry}::text],
        (value #> ARRAY[${field}::text, ${entry}::text]) || ${JSON.stringify(patch)}::text::jsonb)
      WHERE key = ${key} AND jsonb_typeof(value #> ARRAY[${field}::text, ${entry}::text]) = 'object'`.execute(this.db);
    return Number(result.numAffectedRows ?? 0) > 0;
  }

  /** Deletes one nested entry under `[field, entry]` without disturbing sibling entries. */
  async deleteEntry(key: SystemMetadataKey, field: string, entry: string): Promise<void> {
    await sql`UPDATE system_metadata SET value = value #- ARRAY[${field}::text, ${entry}::text]
      WHERE key = ${key}`.execute(this.db);
  }

  /** Deletes top-level `entries` without disturbing the others, so uploads writing beside it are kept. */
  async deleteEntries(key: SystemMetadataKey, entries: string[]): Promise<void> {
    await sql`UPDATE system_metadata SET value = value - ${entries}::text[] WHERE key = ${key}`.execute(this.db);
  }

  /** Conditionally replaces a metadata value only while its `field` still equals `expected`. */
  async setWhere<T extends keyof SystemMetadata>(
    key: T,
    value: SystemMetadata[T],
    field: string,
    expected: unknown,
  ): Promise<boolean> {
    const result = await sql`UPDATE system_metadata SET value = ${JSON.stringify(value)}::text::jsonb
      WHERE key = ${key} AND coalesce(value -> ${field}::text, 'null'::jsonb) = ${JSON.stringify(expected ?? null)}::text::jsonb`.execute(
      this.db,
    );
    return Number(result.numAffectedRows ?? 0) > 0;
  }

  async set<T extends keyof SystemMetadata>(key: T, value: SystemMetadata[T], overwrite = true): Promise<void> {
    if (EFFECTIVE_CONFIG_KEYS.has(key) && !this.insideConfigTransaction) {
      throw new Error('effective_config_transaction_required');
    }

    await this.db
      .insertInto('system_metadata')
      .values({ key, value } as MetadataUpsert)
      .onConflict((conflict) => {
        const target = conflict.columns(['key']);
        return overwrite ? target.doUpdateSet({ value } as MetadataUpsert) : target.doNothing();
      })
      .execute();
  }

  /** Records the latest release version that handled a live API request for rollback verification. */
  async setServed(value: { version: string; servedAt: string }): Promise<void> {
    await this.db
      .insertInto('system_metadata')
      .values({ key: SERVED_RELEASE_KEY, value } as MetadataUpsert)
      .onConflict((conflict) => conflict.columns(['key']).doUpdateSet({ value } as MetadataUpsert))
      .execute();
  }

  /** Starts a new integrity check run while preserving any prior completed timestamp. */
  async startIntegrityRun(type: IntegrityReport, run: IntegrityCheckRun): Promise<void> {
    const key = SystemMetadataKey.IntegrityCheckRuns;
    await this.db
      .insertInto('system_metadata')
      .values({ key, value: { [type]: { current: run } } } as MetadataUpsert)
      .onConflict((conflict) =>
        conflict.columns(['key']).doUpdateSet({
          value: sql`jsonb_set(
            "system_metadata"."value",
            ARRAY[${type}::text],
            coalesce("system_metadata"."value" -> ${type}::text, '{}'::jsonb)
              || jsonb_build_object('current', ${JSON.stringify(run)}::text::jsonb)
          )`,
        } as never),
      )
      .execute();
  }

  /** Atomically updates batch count and completed batch total for the active integrity run. */
  async updateIntegrityRun(
    type: IntegrityReport,
    runId: string,
    { batches, finished = 0 }: { batches?: number; finished?: number },
  ): Promise<IntegrityCheckRun | undefined> {
    const current = integrityCurrentExpr(type);
    const updated = await this.db
      .updateTable('system_metadata')
      .set({
        value: sql`jsonb_set(
          "value",
          ARRAY[${type}::text, 'current'],
          ${current} || jsonb_build_object(
            'batches', coalesce(to_jsonb(${batches ?? null}::int), ${current} -> 'batches'),
            'done', coalesce((${current} ->> 'done')::int, 0) + ${finished}::int
          )
        )`,
      } as never)
      .where('key', '=', SystemMetadataKey.IntegrityCheckRuns)
      .where(sql<boolean>`${current} ->> 'runId' = ${runId}`)
      .returning(sql<IntegrityCheckRun>`"value" -> ${type}::text -> 'current'`.as('current'))
      .executeTakeFirst();
    return updated?.current;
  }

  /** Marks an active integrity run as finished and records its completion timestamp once. */
  async completeIntegrityRun(type: IntegrityReport, runId: string, at: Date): Promise<boolean> {
    const current = integrityCurrentExpr(type);
    const result = await this.db
      .updateTable('system_metadata')
      .set({
        value: sql`jsonb_set(
          "value",
          ARRAY[${type}::text],
          (("value" -> ${type}::text) - 'current') || jsonb_build_object('lastRunAt', ${at.toISOString()}::text)
        )`,
      } as never)
      .where('key', '=', SystemMetadataKey.IntegrityCheckRuns)
      .where(sql<boolean>`${current} ->> 'runId' = ${runId}`)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** Clears an active integrity run without altering the last completed run timestamp. */
  async clearIntegrityRun(type: IntegrityReport, runId: string): Promise<boolean> {
    const current = integrityCurrentExpr(type);
    const result = await this.db
      .updateTable('system_metadata')
      .set({ value: sql`jsonb_set("value", ARRAY[${type}::text], ("value" -> ${type}::text) - 'current')` } as never)
      .where('key', '=', SystemMetadataKey.IntegrityCheckRuns)
      .where(sql<boolean>`${current} ->> 'runId' = ${runId}`)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** Updates the model download key check result only if the stored key state still matches `checked`. */
  async setModelDownloadKeyCheck(
    checked: Pick<ModelDownloadKeyState, 'sealed' | 'savedAt' | 'checkedAt'>,
    next: ModelDownloadKeyState,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('system_metadata')
      .set({ value: next } as MetadataUpsert)
      .where('key', '=', SystemMetadataKey.ModelDownloadKey)
      .where(sql<boolean>`"value" ->> 'sealed' = ${checked.sealed}`)
      .where(sql<boolean>`"value" ->> 'savedAt' = ${checked.savedAt}`)
      .where(sql<boolean>`"value" ->> 'checkedAt' = ${checked.checkedAt}`)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  @GenerateSql({ params: ['metadata_key'] })
  async delete<T extends keyof SystemMetadata>(key: T): Promise<void> {
    if (EFFECTIVE_CONFIG_KEYS.has(key)) {
      throw new Error('effective_config_delete_refused');
    }
    await this.db.deleteFrom('system_metadata').where('key', '=', key).execute();
  }

  readFile(filename: string): Promise<string> {
    return readFile(filename, { encoding: 'utf8' });
  }

  private inTransaction<T>(run: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.isTransaction ? run(this.db as Transaction<DB>) : this.db.transaction().execute(run);
  }
}
