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

type Upsert = Insertable<SystemMetadataTable>;

@Injectable()
export class SystemMetadataRepository {
  private configTransaction = false;
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  /** The lock and every callback query share the transaction connection through commit. */
  async withConfigTransaction<T>(
    callback: (metadata: SystemMetadataRepository, tx: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    const run = async (tx: Transaction<DB>) => {
      await lockEffectiveConfig(tx, 'write');
      const metadata = new SystemMetadataRepository(tx);
      metadata.configTransaction = true;
      return callback(metadata, tx);
    };
    return this.db.isTransaction ? run(this.db as Transaction<DB>) : this.db.transaction().execute(run);
  }

  /** For a change that must match the settings but does not change them: many at once, held off only by a change. */
  async withConfigRead<T>(callback: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    const run = async (tx: Transaction<DB>) => {
      await lockEffectiveConfig(tx, 'read');
      return callback(tx);
    };
    return this.db.isTransaction ? run(this.db as Transaction<DB>) : this.db.transaction().execute(run);
  }

  async getEffectiveConfigEpoch() {
    return this.get(SystemMetadataKey.EffectiveConfigEpoch);
  }

  @GenerateSql({ params: ['metadata_key'] })
  async get<T extends keyof SystemMetadata>(key: T): Promise<SystemMetadata[T] | null> {
    const metadata = await this.db
      .selectFrom('system_metadata')
      .select('value')
      .where('key', '=', key)
      .executeTakeFirst();

    if (!metadata) {
      return null;
    }
    return metadata.value as SystemMetadata[T];
  }

  /**
   * FL-1037: sets one entry of a record-of-records value (`{ [field]: { [entry]: value } }`) in a single
   * statement, so writers changing different entries never overwrite each other's.
   */
  async setEntry(key: SystemMetadataKey, field: string, entry: string, value: unknown): Promise<void> {
    const json = JSON.stringify(value);
    await sql`INSERT INTO system_metadata (key, value)
      VALUES (${key}, jsonb_build_object(${field}::text, jsonb_build_object(${entry}::text, ${json}::text::jsonb)))
      ON CONFLICT (key) DO UPDATE SET value = jsonb_set(
        CASE WHEN jsonb_typeof(system_metadata.value -> ${field}::text) = 'object' THEN system_metadata.value
          ELSE coalesce(system_metadata.value, '{}'::jsonb) || jsonb_build_object(${field}::text, '{}'::jsonb) END,
        ARRAY[${field}::text, ${entry}::text], ${json}::text::jsonb)`.execute(this.db);
  }

  /**
   * Merge `patch` into an entry `setEntry` wrote, in one statement, leaving its other keys as they are now. Changes
   * nothing, and says so, when there is no such entry.
   */
  async mergeEntry(key: SystemMetadataKey, field: string, entry: string, patch: object): Promise<boolean> {
    const result = await sql`UPDATE system_metadata SET value = jsonb_set(value, ARRAY[${field}::text, ${entry}::text],
        (value #> ARRAY[${field}::text, ${entry}::text]) || ${JSON.stringify(patch)}::text::jsonb)
      WHERE key = ${key} AND jsonb_typeof(value #> ARRAY[${field}::text, ${entry}::text]) = 'object'`.execute(this.db);
    return Number(result.numAffectedRows ?? 0) > 0;
  }

  /** Take out an entry `setEntry` wrote, in one statement, leaving the others as they are. */
  async deleteEntry(key: SystemMetadataKey, field: string, entry: string): Promise<void> {
    await sql`UPDATE system_metadata SET value = value #- ARRAY[${field}::text, ${entry}::text]
      WHERE key = ${key}`.execute(this.db);
  }

  /**
   * Replace a value only while its `field` still holds `expected`, in one statement: a writer that lost the
   * race (another writer changed it first) changes nothing and is told so.
   */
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
    if (
      (
        [
          SystemMetadataKey.SystemConfig,
          SystemMetadataKey.EffectiveConfigEpoch,
          SystemMetadataKey.FrameleafRecoveryMlAuthority,
          SystemMetadataKey.FrameleafDesktopAssistance,
        ] as readonly string[]
      ).includes(key) &&
      !this.configTransaction
    )
      throw new Error('effective_config_transaction_required');
    await this.db
      .insertInto('system_metadata')
      .values({ key, value } as Upsert)
      .onConflict((oc) => {
        const conflict = oc.columns(['key']);
        return overwrite ? conflict.doUpdateSet({ value } as Upsert) : conflict.doNothing();
      })
      .execute();
  }

  /**
   * FL-1210: record that this release served a real API request, for Frameleaf Manager's update rollback.
   * A plain key, not a SystemMetadataKey member: src/enum.ts is pinned by the schema catalog provenance.
   */
  async setServed(value: { version: string; servedAt: string }): Promise<void> {
    await this.db
      .insertInto('system_metadata')
      .values({ key: 'frameleaf-served', value } as Upsert)
      .onConflict((oc) => oc.columns(['key']).doUpdateSet({ value } as Upsert))
      .execute();
  }

  /**
   * FL-81: start a full run of one integrity check, keeping its last completed run. A run that was
   * still in progress is replaced, so a later run never completes an earlier one.
   */
  async startIntegrityRun(type: IntegrityReport, run: IntegrityCheckRun): Promise<void> {
    const key = SystemMetadataKey.IntegrityCheckRuns;
    await this.db
      .insertInto('system_metadata')
      .values({ key, value: { [type]: { current: run } } } as Upsert)
      .onConflict((oc) =>
        oc.columns(['key']).doUpdateSet({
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

  /**
   * FL-81: record progress of a run in one statement, so concurrent batches never lose a count:
   * `batches` once every batch is queued, `finished` when a batch completes. Returns the run as it
   * stands after the update, or undefined when `runId` is no longer the check's current run.
   */
  async updateIntegrityRun(
    type: IntegrityReport,
    runId: string,
    { batches, finished = 0 }: { batches?: number; finished?: number },
  ): Promise<IntegrityCheckRun | undefined> {
    const current = sql`(("value" -> ${type}::text) -> 'current')`;
    const row = await this.db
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
    return row?.current;
  }

  /**
   * FL-81: the run completed: it becomes the check's last run and stops being current. Only the
   * first caller for a run matches, so completing twice records it once.
   */
  async completeIntegrityRun(type: IntegrityReport, runId: string, at: Date): Promise<boolean> {
    const current = sql`(("value" -> ${type}::text) -> 'current')`;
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

  /**
   * FL-520: the run in progress ends without completing (stopped, or paused by its limits): it stops
   * being current and the last completed run is kept. Only the run named by `runId` is cleared.
   */
  async clearIntegrityRun(type: IntegrityReport, runId: string): Promise<boolean> {
    const current = sql`(("value" -> ${type}::text) -> 'current')`;
    const result = await this.db
      .updateTable('system_metadata')
      .set({ value: sql`jsonb_set("value", ARRAY[${type}::text], ("value" -> ${type}::text) - 'current')` } as never)
      .where('key', '=', SystemMetadataKey.IntegrityCheckRuns)
      .where(sql<boolean>`${current} ->> 'runId' = ${runId}`)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /**
   * FL-1835: record a check of the model download key only while the stored record is exactly the one that
   * was checked (same seal, save time and last check), so a check that finishes after Remove, Replace or
   * another check cannot bring an earlier key or an earlier answer back.
   */
  async setModelDownloadKeyCheck(
    checked: Pick<ModelDownloadKeyState, 'sealed' | 'savedAt' | 'checkedAt'>,
    next: ModelDownloadKeyState,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('system_metadata')
      .set({ value: next } as Upsert)
      .where('key', '=', SystemMetadataKey.ModelDownloadKey)
      .where(sql<boolean>`"value" ->> 'sealed' = ${checked.sealed}`)
      .where(sql<boolean>`"value" ->> 'savedAt' = ${checked.savedAt}`)
      .where(sql<boolean>`"value" ->> 'checkedAt' = ${checked.checkedAt}`)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  @GenerateSql({ params: ['metadata_key'] })
  async delete<T extends keyof SystemMetadata>(key: T): Promise<void> {
    if (
      (
        [
          SystemMetadataKey.SystemConfig,
          SystemMetadataKey.EffectiveConfigEpoch,
          SystemMetadataKey.FrameleafRecoveryMlAuthority,
          SystemMetadataKey.FrameleafDesktopAssistance,
        ] as readonly string[]
      ).includes(key)
    )
      throw new Error('effective_config_delete_refused');
    await this.db.deleteFrom('system_metadata').where('key', '=', key).execute();
  }

  readFile(filename: string): Promise<string> {
    return readFile(filename, { encoding: 'utf8' });
  }
}
