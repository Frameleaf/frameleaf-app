import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { ConflictException, Injectable } from '@nestjs/common';
import { Insertable, Kysely, type RawBuilder, Updateable, sql } from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { isDeepStrictEqual } from 'node:util';
import type { WorkflowBatchResponseDto } from 'src/dtos/workflow.dto.js';
import type { WorkflowDefinitionDocument } from 'src/schema/tables/workflow-definition.table.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { WorkflowGetLogsDto, WorkflowSearchDto } from 'src/dtos/workflow.dto.js';
import {
  AssetMetadataKey,
  AssetType,
  AssetVisibility,
  JobName,
  LibraryScope,
  QueueName,
  UserMetadataKey,
  WorkflowRunErrorCode,
} from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { WorkflowLogTable } from 'src/schema/tables/workflow-log.table.js';
import { WorkflowStepTable } from 'src/schema/tables/workflow-step.table.js';
import { WorkflowTable } from 'src/schema/tables/workflow.table.js';
import { anyUuid, nsfwAssetIdExists, searchAssetBuilder, withTags } from 'src/utils/database.js';
import { withDatabaseCleanup } from 'src/utils/execution-database.js';
import { effectiveVisibility } from 'src/utils/locked.js';
import { mapWorkflowActions, workflowActions } from 'src/utils/workflow-definition.js';
import { type WorkflowAnalysis, type WorkflowSource, workflowDefinitionHash } from 'src/utils/workflow-source.js';

export type WorkflowBatch = Omit<WorkflowBatchResponseDto, 'createdAt' | 'updatedAt' | 'finishedAt' | 'snapshotAt'> & {
  ownerId: string;
  definition: WorkflowDefinitionDocument;
  source: WorkflowSource;
  embedding: string | null;
  embeddingKey: string | null;
  definitionSha256: string;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
  snapshotAt: Date;
};

/** Runnable step persisted under its definition step id and execution order. */
export type WorkflowStepUpsert = Omit<Insertable<WorkflowStepTable>, 'workflowId'> & { id: string; order: number };

export type WorkflowRunLog = Insertable<WorkflowLogTable> & {
  attempt: number;
  errorCode?: WorkflowRunErrorCode | null;
  error?: string | null;
  path?: Array<{ blockId: string; pathId: string | null }> | null;
};

/** Threshold in minutes after which an uncompleted resumed wait row is reclaimed for re-enqueueing. */
export const WORKFLOW_WAIT_STALE_MINUTES = 15;

export type WorkflowRunWaitInsert = {
  id: string;
  workflowId: string;
  ownerId: string;
  assetId: string;
  runId: string;
  stepId: string;
  reason: 'wait' | 'ask' | 'limit';
  resumeAt: Date | null;
  /** Continuation job payload and optional default timeout answer for approval waits. */
  state: { job: Record<string, unknown>; timeoutAnswer?: 'yes' | 'no' };
};

export type WorkflowRunWait = WorkflowRunWaitInsert & {
  answer: string | null;
  resumedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
};

type SourceCriteria = { source: WorkflowSource; embedding?: string | null };

const SCHEDULER_LOCK_CLASS_ID = 17_819;
const SCHEDULER_LOCK_OBJ_ID = 1;

const WORKFLOW_EXIF_FIELDS = [
  'asset_exif.make',
  'asset_exif.model',
  'asset_exif.orientation',
  'asset_exif.dateTimeOriginal',
  'asset_exif.modifyDate',
  'asset_exif.exifImageWidth',
  'asset_exif.exifImageHeight',
  'asset_exif.fileSizeInByte',
  'asset_exif.lensModel',
  'asset_exif.fNumber',
  'asset_exif.focalLength',
  'asset_exif.iso',
  'asset_exif.latitude',
  'asset_exif.longitude',
  'asset_exif.city',
  'asset_exif.state',
  'asset_exif.country',
  'asset_exif.description',
  'asset_exif.fps',
  'asset_exif.exposureTime',
  'asset_exif.livePhotoCID',
  'asset_exif.timeZone',
  'asset_exif.projectionType',
  'asset_exif.profileDescription',
  'asset_exif.colorspace',
  'asset_exif.bitsPerSample',
  'asset_exif.autoStackId',
  'asset_exif.rating',
  'asset_exif.tags',
  'asset_exif.updatedAt',
] as const;

const normalizedLoggedPath = sql<WorkflowRunLog['path']>`CASE jsonb_typeof("workflow_log_detail"."path")
  WHEN 'string' THEN ("workflow_log_detail"."path" #>> '{}')::jsonb
  ELSE "workflow_log_detail"."path" END`.as('path');

/** Determines whether saving `dto`/`replacement` should cancel active batch runs on the workflow. */
export const saveCancelsRuns = (
  stored: { enabled: boolean; definition: WorkflowDefinitionDocument | null },
  dto: Updateable<WorkflowTable>,
  replacement?: { definition: WorkflowDefinitionDocument },
): boolean => {
  const disablingEnabledWorkflow = dto.enabled === false && stored.enabled;
  if (disablingEnabledWorkflow) {
    return true;
  }

  if (!replacement) {
    return false;
  }

  return (
    stored.definition === null ||
    workflowDefinitionHash(stored.definition) !== workflowDefinitionHash(replacement.definition)
  );
};

@Injectable()
export class WorkflowRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Acquires the session-scoped scheduler advisory lock on a dedicated connection and verifies ownership on demand. */
  async withRuntimeLock(run: (assertOwned: () => Promise<void>) => Promise<void>): Promise<void> {
    await this.db.connection().execute(async (connection) => {
      const {
        rows: [lockRow],
      } = await sql<{
        locked: boolean;
      }>`SELECT pg_try_advisory_lock(${sql.raw(`${SCHEDULER_LOCK_CLASS_ID},${SCHEDULER_LOCK_OBJ_ID}`)}) AS locked`.execute(
        connection,
      );
      if (!lockRow?.locked) {
        return;
      }

      try {
        await run(async () => {
          const {
            rows: [heldRow],
          } = await sql<{
            held: boolean;
          }>`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND classid=17819 AND objid=1 AND objsubid=2 AND granted) AS held`.execute(
            connection,
          );
          if (!heldRow?.held) {
            throw new Error('Workflow scheduler lost ownership');
          }
        });
      } finally {
        await withDatabaseCleanup(() =>
          sql`SELECT pg_advisory_unlock(${sql.raw(`${SCHEDULER_LOCK_CLASS_ID},${SCHEDULER_LOCK_OBJ_ID}`)})`.execute(
            connection,
          ),
        );
      }
    });
  }

  async previewSource(ownerId: string, source: WorkflowSource, embedding?: string | null, requireEnrichment = false) {
    const baseQuery = this.buildSourceQuery(ownerId, source, embedding, this.db, requireEnrichment);
    const [countRow, sampleRows] = await Promise.all([
      baseQuery.select(sql<number>`count(*)::integer`.as('count')).executeTakeFirstOrThrow(),
      baseQuery.select('asset.id').orderBy('asset.id').limit(12).execute(),
    ]);
    return { count: countRow.count, exampleAssetIds: sampleRows.map(({ id }) => id) };
  }

  /** Reads preview-matching assets with tags and workflow EXIF fields in id order. */
  previewAssets(
    ownerId: string,
    source: WorkflowSource,
    embedding: string | null | undefined,
    requireEnrichment: boolean,
    limit: number,
  ) {
    return this.buildSourceQuery(ownerId, source, embedding, this.db, requireEnrichment)
      .select((eb) => [
        'asset.id',
        'asset.type',
        'asset.localDateTime',
        'asset.originalPath',
        'asset.originalFileName',
        withTags(eb),
        jsonObjectFrom(
          eb.selectFrom('asset_exif').select(WORKFLOW_EXIF_FIELDS).whereRef('asset_exif.assetId', '=', 'asset.id'),
        ).as('exifInfo'),
      ])
      .orderBy('asset.id')
      .limit(limit)
      .execute();
  }

  async getAssetIdForFace(id: string) {
    const row = await this.db.selectFrom('asset_face').select('assetId').where('id', '=', id).executeTakeFirst();
    return row?.assetId;
  }

  /** Counts assets matching `base` and every source in `also` while excluding all sources in `not`. */
  async countSources(
    ownerId: string,
    base: SourceCriteria & { requireEnrichment?: boolean },
    also: SourceCriteria[],
    not: SourceCriteria[],
  ): Promise<number> {
    let query = this.buildSourceQuery(ownerId, base.source, base.embedding, this.db, base.requireEnrichment);

    for (const includeCriteria of also) {
      query = query.where(
        sql<boolean>`asset.id IN (${this.buildSourceQuery(ownerId, includeCriteria.source, includeCriteria.embedding).select('asset.id')})`,
      );
    }

    for (const excludeCriteria of not) {
      query = query.where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM (${this.buildSourceQuery(ownerId, excludeCriteria.source, excludeCriteria.embedding).select('asset.id')}) AS other WHERE other.id = asset.id)`,
      );
    }

    const { count } = await query.select(sql<number>`count(*)::integer`.as('count')).executeTakeFirstOrThrow();
    return count;
  }

  /** Lists distinct visible named people depicted in `assetId` sorted alphabetically. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getPersonNames(assetId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_face')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .innerJoin('person', (join) =>
        join
          .onRef('person.personGroupId', '=', 'asset_face.personGroupId')
          .onRef('person.ownerId', '=', 'asset.ownerId'),
      )
      .select('person.name')
      .distinct()
      .where('asset_face.assetId', '=', assetId)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('person.isHidden', '=', false)
      .where('person.name', '!=', '')
      .orderBy('person.name')
      .execute();
    return rows.map(({ name }) => name);
  }

  async matchesSource(
    ownerId: string,
    assetId: string,
    source: WorkflowSource,
    embedding?: string | null,
  ): Promise<boolean> {
    const matched = await this.buildSourceQuery(ownerId, source, embedding)
      .select('asset.id')
      .where('asset.id', '=', assetId)
      .executeTakeFirst();
    return Boolean(matched);
  }

  async createBatch(input: {
    workflowId: string;
    ownerId: string;
    definition: WorkflowDefinitionDocument;
    source: WorkflowSource;
    embedding?: string | null;
    embeddingKey?: string;
    definitionSha256: string;
    reason: 'manual' | 'schedule';
    snapshotAt: Date;
    requireEnrichment?: boolean;
  }) {
    return this.db.transaction().execute(async (tx) => {
      const workflow = await tx
        .selectFrom('workflow')
        .select(['id', 'ownerId', 'enabled'])
        .where('id', '=', input.workflowId)
        .forUpdate()
        .executeTakeFirstOrThrow();

      const storedDefinition = await tx
        .selectFrom('workflow_definition')
        .select('definition')
        .where('workflowId', '=', input.workflowId)
        .executeTakeFirst();

      const staleOrInvalid =
        (input.reason === 'schedule' && !workflow.enabled) ||
        workflow.ownerId !== input.ownerId ||
        (storedDefinition && workflowDefinitionHash(storedDefinition.definition) !== input.definitionSha256);
      if (staleOrInvalid) {
        throw new ConflictException('Workflow changed before the batch snapshot');
      }

      const activeBatches =
        await sql<WorkflowBatch>`SELECT * FROM workflow_batch WHERE "workflowId"=${input.workflowId}::uuid AND status IN ('pending','running')`.execute(
          tx,
        );
      if (activeBatches.rows[0]) {
        return activeBatches.rows[0];
      }

      const {
        rows: [insertedBatch],
      } =
        await sql<WorkflowBatch>`INSERT INTO workflow_batch("workflowId","ownerId",definition,source,embedding,"embeddingKey","definitionSha256",reason,"snapshotAt")
        VALUES(${input.workflowId}::uuid,${input.ownerId}::uuid,${input.definition}::jsonb,${input.source}::jsonb,${input.embedding ?? null},${input.embeddingKey ?? null},${input.definitionSha256},${input.reason},${input.snapshotAt}) RETURNING *`.execute(
          tx,
        );

      const matchingAssetIds = this.buildSourceQuery(
        input.ownerId,
        input.source,
        input.embedding,
        tx,
        input.requireEnrichment,
      ).select('asset.id');

      await sql`INSERT INTO workflow_batch_item("batchId","assetId") SELECT ${insertedBatch!.id}::uuid, id FROM (${matchingAssetIds}) AS matched ON CONFLICT DO NOTHING`.execute(
        tx,
      );

      const {
        rows: [finalizedBatch],
      } =
        await sql<WorkflowBatch>`UPDATE workflow_batch SET total=(SELECT count(*) FROM workflow_batch_item WHERE "batchId"=${insertedBatch!.id}::uuid) WHERE id=${insertedBatch!.id}::uuid RETURNING *`.execute(
          tx,
        );
      return finalizedBatch!;
    });
  }

  async getBatches(workflowId: string, batchId?: string) {
    const { rows } =
      await sql<WorkflowBatch>`SELECT * FROM workflow_batch WHERE "workflowId"=${workflowId}::uuid ${batchId ? sql`AND id=${batchId}::uuid` : sql``} ORDER BY "createdAt" DESC LIMIT 50`.execute(
        this.db,
      );
    return rows;
  }

  async cancelBatches(workflowId: string, batchId?: string) {
    await sql`WITH cancelled AS (
        UPDATE workflow_batch SET status='cancelled',"updatedAt"=now(),"finishedAt"=now() WHERE "workflowId"=${workflowId}::uuid AND status IN ('pending','running') ${batchId ? sql`AND id=${batchId}::uuid` : sql``} RETURNING id
      )
      UPDATE workflow_run_wait SET "finishedAt"=now() WHERE "finishedAt" IS NULL AND "workflowId"=${workflowId}::uuid
        AND "runId" IN (SELECT i.id FROM workflow_batch_item i JOIN cancelled c ON c.id=i."batchId")`.execute(this.db);
  }

  async pendingBatches() {
    const { rows } =
      await sql<WorkflowBatch>`SELECT * FROM workflow_batch WHERE status IN ('pending','running') ORDER BY "createdAt"`.execute(
        this.db,
      );
    return rows;
  }

  async nextBatchItem(batchId: string) {
    const { rows } = await sql<{
      id: string;
      assetId: string;
      attempt: number;
      fromStepId: string | null;
    }>`SELECT i.id,i."assetId",i.attempt,i."fromStepId" FROM workflow_batch_item i JOIN workflow_batch b ON b.id=i."batchId" WHERE b.id=${batchId}::uuid AND b.status IN ('pending','running') AND i.status='pending' ORDER BY i.id LIMIT 1`.execute(
      this.db,
    );
    return rows[0];
  }

  async retryBatchItem(batchId: string, itemId: string, fromStepId: string) {
    await sql`UPDATE workflow_batch_item SET attempt=1,"fromStepId"=${fromStepId}::uuid WHERE "batchId"=${batchId}::uuid AND id=${itemId}::uuid AND attempt=0`.execute(
      this.db,
    );
  }

  async isBatchActive(batchId: string) {
    const { rows } =
      await sql`SELECT 1 FROM workflow_batch WHERE id=${batchId}::uuid AND status IN ('pending','running')`.execute(
        this.db,
      );
    return rows.length > 0;
  }

  async finishBatchItem(batchId: string, itemId: string, status: 'completed' | 'skipped' | 'failed') {
    await this.db.transaction().execute(async (tx) => {
      const {
        rows: [transition],
      } = await sql<{ prevStatus: string }>`
        WITH prev AS (
          SELECT id, status FROM workflow_batch_item
          WHERE id=${itemId}::uuid AND "batchId"=${batchId}::uuid
          FOR UPDATE
        ),
        upd AS (
          UPDATE workflow_batch_item i SET status=${status}
          FROM prev WHERE i.id = prev.id
          RETURNING prev.status AS "prevStatus"
        )
        SELECT "prevStatus" FROM upd
      `.execute(tx);

      if (!transition) {
        return;
      }

      const counterDelta = (bucket: 'completed' | 'skipped' | 'failed') =>
        (status === bucket ? 1 : 0) - (transition.prevStatus === bucket ? 1 : 0);

      await sql`UPDATE workflow_batch SET
        status = CASE WHEN status = 'pending' THEN 'running' ELSE status END,
        "updatedAt" = now(),
        completed = GREATEST(0, completed + ${counterDelta('completed')}),
        skipped = GREATEST(0, skipped + ${counterDelta('skipped')}),
        failed = GREATEST(0, failed + ${counterDelta('failed')})
        WHERE id = ${batchId}::uuid`.execute(tx);
    });
  }

  async finishBatch(batchId: string) {
    await sql`UPDATE workflow_batch SET status=CASE WHEN failed>0 THEN 'failed' ELSE 'completed' END,"updatedAt"=now(),"finishedAt"=now() WHERE id=${batchId}::uuid AND status IN ('pending','running') AND NOT EXISTS(SELECT 1 FROM workflow_batch_item WHERE "batchId"=${batchId}::uuid AND status='pending')`.execute(
      this.db,
    );
  }

  async syncSchedule(workflowId: string, hash: string, nextAt: Date) {
    await sql`INSERT INTO workflow_schedule("workflowId","definitionSha256","nextAt") VALUES(${workflowId}::uuid,${hash},${nextAt}) ON CONFLICT("workflowId") DO UPDATE SET "definitionSha256"=excluded."definitionSha256","nextAt"=excluded."nextAt" WHERE workflow_schedule."definitionSha256"<>excluded."definitionSha256"`.execute(
      this.db,
    );
  }

  async getSchedule(workflowId: string) {
    const { rows } = await sql<{
      nextAt: Date;
      lastAt: Date | null;
    }>`SELECT "nextAt","lastAt" FROM workflow_schedule WHERE "workflowId"=${workflowId}::uuid`.execute(this.db);
    return rows[0];
  }

  async advanceSchedule(workflowId: string, due: Date, nextAt: Date) {
    await sql`UPDATE workflow_schedule SET "lastAt"=${due},"nextAt"=${nextAt} WHERE "workflowId"=${workflowId}::uuid AND "nextAt"=${due}`.execute(
      this.db,
    );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  search(dto: Omit<WorkflowSearchDto, 'trigger'> & { userId?: string; trigger?: WorkflowTrigger | string }) {
    return this.buildWorkflowQuery()
      .$if(Boolean(dto.id), (qb) => qb.where('workflow.id', '=', dto.id!))
      .$if(Boolean(dto.userId), (qb) => qb.where('workflow.ownerId', '=', dto.userId!))
      .$if(Boolean(dto.trigger), (qb) => qb.where('workflow.trigger', '=', dto.trigger as WorkflowTrigger))
      .$if(dto.enabled !== undefined, (qb) => qb.where('workflow.enabled', '=', dto.enabled!))
      .orderBy('workflow.createdAt', 'desc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string) {
    return this.buildWorkflowQuery().where('workflow.id', '=', id).executeTakeFirst();
  }

  /** Loads an executable workflow snapshot, optionally including disabled workflows for manual batch runs. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getForWorkflowRun(id: string, { includeOff = false }: { includeOff?: boolean } = {}) {
    return this.db
      .selectFrom('workflow')
      .leftJoin('workflow_definition', 'workflow_definition.workflowId', 'workflow.id')
      .select([
        'workflow.id',
        'workflow.ownerId',
        'workflow.name',
        'workflow.trigger',
        'workflow.logging',
        'workflow_definition.definition',
      ])
      .select((eb) => [
        jsonArrayFrom(
          eb
            .selectFrom('workflow_step')
            .innerJoin('plugin_method', 'plugin_method.id', 'workflow_step.pluginMethodId')
            .innerJoin('plugin', 'plugin.id', 'plugin_method.pluginId')
            .whereRef('workflow_step.workflowId', '=', 'workflow.id')
            .where('workflow_step.enabled', '=', true)
            .select([
              'workflow_step.id',
              'workflow_step.config',
              'workflow_step.order',
              'plugin_method.pluginId as pluginId',
              'plugin.name as pluginName',
              'plugin.enabled as pluginEnabled',
              'plugin_method.name as methodName',
              'plugin_method.types as types',
              'plugin_method.hostFunctions',
              'plugin_method.allowedHosts',
            ])
            .orderBy('workflow_step.order', 'asc'),
        ).as('steps'),
      ])
      .where('workflow.id', '=', id)
      .$if(!includeOff, (qb) => qb.where('workflow.enabled', '=', true))
      .executeTakeFirst();
  }

  create(dto: Insertable<WorkflowTable>, definition: WorkflowDefinitionDocument, steps: WorkflowStepUpsert[]) {
    return this.db.transaction().execute(async (tx) => {
      const { id } = await tx.insertInto('workflow').values(dto).returning(['id']).executeTakeFirstOrThrow();
      return this.replaceDefinitionAndLoad(tx, id, { definition, steps });
    });
  }

  /** Updates a workflow and optionally replaces its definition and runnable steps atomically. */
  update(
    id: string,
    dto: Updateable<WorkflowTable>,
    replacement?: { definition: WorkflowDefinitionDocument; steps: WorkflowStepUpsert[] },
    options?: { unlessChangedFrom: WorkflowDefinitionDocument | null },
  ) {
    return this.db.transaction().execute(async (tx) => {
      const lockedWorkflow = await tx
        .selectFrom('workflow')
        .select('enabled')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();

      const storedDefRow = await tx
        .selectFrom('workflow_definition')
        .select('definition')
        .where('workflowId', '=', id)
        .executeTakeFirst();

      if (options && !isDeepStrictEqual(storedDefRow?.definition ?? null, options.unlessChangedFrom)) {
        return this.replaceDefinitionAndLoad(tx, id);
      }

      if (
        lockedWorkflow &&
        saveCancelsRuns(
          { enabled: lockedWorkflow.enabled, definition: storedDefRow?.definition ?? null },
          dto,
          replacement,
        )
      ) {
        await sql`UPDATE workflow_batch SET status='cancelled',"updatedAt"=now(),"finishedAt"=now() WHERE "workflowId"=${id}::uuid AND status IN ('pending','running')`.execute(
          tx,
        );
      }

      if (replacement || dto.enabled === false) {
        await sql`DELETE FROM workflow_schedule WHERE "workflowId"=${id}::uuid`.execute(tx);
      }

      if (dto.logging === false) {
        await tx.deleteFrom('workflow_log_detail').where('workflowId', '=', id).execute();
        await tx.deleteFrom('workflow_log').where('workflowId', '=', id).execute();
      }

      if (Object.values(dto).some((value) => value !== undefined)) {
        await tx.updateTable('workflow').set(dto).where('id', '=', id).executeTakeFirstOrThrow();
      }

      return this.replaceDefinitionAndLoad(tx, id, replacement);
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, { result: undefined }] })
  getLogs(id: string, dto: WorkflowGetLogsDto) {
    return this.db
      .selectFrom('workflow_log')
      .select([
        'workflow_log.id',
        'workflow_log.createdAt',
        'workflow_log.result',
        'workflow_log.workflowId',
        'workflow_log.workflowStepId',
        'workflow_log.triggerDataId',
      ])
      .leftJoin('workflow_log_detail', 'workflow_log_detail.logId', 'workflow_log.id')
      .select([
        'workflow_log.runId',
        'workflow_log_detail.attempt',
        'workflow_log_detail.errorCode',
        'workflow_log_detail.error',
        normalizedLoggedPath,
      ])
      .where('workflow_log.workflowId', '=', id)
      .select((eb) => [
        jsonObjectFrom(
          eb
            .selectFrom('workflow_step')
            .whereRef('workflow_step.id', '=', 'workflow_log.workflowStepId')
            .innerJoin('plugin_method', 'plugin_method.id', 'workflow_step.pluginMethodId')
            .select(['plugin_method.pluginId', 'plugin_method.name as methodName', 'workflow_step.order']),
        ).as('step'),
      ])
      .$if(dto.result !== undefined, (qb) => qb.where('workflow_log.result', '=', dto.result!))
      .$if(dto.before !== undefined, (qb) => qb.where('workflow_log.createdAt', '<', dto.before!))
      .orderBy('workflow_log.createdAt', 'desc')
      .limit(dto.limit)
      .execute();
  }

  /** Persists a run attempt across `workflow_log` and `workflow_log_detail` in one transaction. */
  log({ attempt, errorCode, error, path, ...dto }: WorkflowRunLog) {
    return this.db.transaction().execute(async (tx) => {
      const { id } = await tx.insertInto('workflow_log').values(dto).returning('id').executeTakeFirstOrThrow();
      await tx
        .insertInto('workflow_log_detail')
        .values({
          logId: id,
          workflowId: dto.workflowId,
          attempt,
          errorCode: errorCode ?? null,
          error: error ?? null,
          path: path ? sql`${JSON.stringify(path)}::text::jsonb` : null,
        })
        .execute();
      return id;
    });
  }

  /** Inserts a wait row for a paused run; returns false if the same id already paused. */
  async pauseRun(row: WorkflowRunWaitInsert): Promise<boolean> {
    const { rows } =
      await sql`INSERT INTO workflow_run_wait (id,"workflowId","ownerId","assetId","runId","stepId",reason,"resumeAt",state)
      VALUES (${row.id}::uuid,${row.workflowId}::uuid,${row.ownerId}::uuid,${row.assetId}::uuid,${row.runId}::uuid,${row.stepId},${row.reason},${row.resumeAt},${JSON.stringify(row.state)}::text::jsonb)
      ON CONFLICT (id) DO NOTHING RETURNING id`.execute(this.db);
    return rows.length > 0;
  }

  /** Evaluates a rate-limit block turn, returning whether the asset passed, was queued to wait, or was full. */
  async takeLimitTurn(
    row: WorkflowRunWaitInsert,
    count: number,
    windowMs: number,
    { wait }: { wait: boolean },
  ): Promise<'passed' | 'waiting' | 'full'> {
    await sql`INSERT INTO workflow_run_wait (id,"workflowId","ownerId","assetId","runId","stepId",reason,"resumeAt","resumedAt","finishedAt",state)
      SELECT ${row.id}::uuid,${row.workflowId}::uuid,${row.ownerId}::uuid,${row.assetId}::uuid,${row.runId}::uuid,${row.stepId}::text,'limit',
        CASE WHEN passed.n < ${count}::int THEN now() END,CASE WHEN passed.n < ${count}::int THEN now() END,CASE WHEN passed.n < ${count}::int THEN now() END,
        ${JSON.stringify(row.state)}::text::jsonb
      FROM (SELECT count(*) AS n FROM workflow_run_wait WHERE "workflowId"=${row.workflowId}::uuid AND "stepId"=${row.stepId} AND reason='limit'
        AND "resumedAt" > now() - ${windowMs}::double precision * interval '1 millisecond') passed
      WHERE passed.n < ${count}::int OR ${wait}::boolean
      ON CONFLICT (id) DO NOTHING`.execute(this.db);

    const { rows } = await sql<{
      passed: boolean;
    }>`SELECT "resumeAt" IS NOT NULL AS passed FROM workflow_run_wait WHERE id=${row.id}::uuid`.execute(this.db);
    if (!rows[0]) {
      return 'full';
    }
    return rows[0].passed ? 'passed' : 'waiting';
  }

  /** Lists distinct enabled `(workflowId, stepId)` rate-limit blocks that have queued runs waiting. */
  async getWaitingLimits() {
    const { rows } = await sql<{
      workflowId: string;
      stepId: string;
    }>`SELECT DISTINCT w."workflowId",w."stepId" FROM workflow_run_wait w JOIN workflow f ON f.id=w."workflowId" AND f.enabled
      WHERE w.reason='limit' AND w."resumedAt" IS NULL AND w."finishedAt" IS NULL`.execute(this.db);
    return rows;
  }

  /** Releases the oldest queued rate-limit turns up to the remaining capacity in `windowMs`. */
  async releaseLimitTurns(workflowId: string, stepId: string, count: number, windowMs: number) {
    const { rows } = await sql<WorkflowRunWait>`UPDATE workflow_run_wait SET "resumedAt"=now() WHERE id IN (
        SELECT id FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid AND "stepId"=${stepId} AND reason='limit' AND "resumedAt" IS NULL AND "finishedAt" IS NULL
        ORDER BY "createdAt" LIMIT GREATEST(0, ${count}::int - (SELECT count(*) FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid
          AND "stepId"=${stepId} AND reason='limit' AND "resumedAt" > now() - ${windowMs}::double precision * interval '1 millisecond'))
      ) RETURNING *`.execute(this.db);
    return rows;
  }

  /** Claims due, answered, or stale wait rows for enabled workflows up to `limit`. */
  async claimDueWaits(limit = 500) {
    const { rows } = await sql<WorkflowRunWait>`UPDATE workflow_run_wait SET "resumedAt"=now() WHERE id IN (
        SELECT w.id FROM workflow_run_wait w JOIN workflow f ON f.id=w."workflowId" AND f.enabled
        WHERE w."finishedAt" IS NULL AND (
          (w."resumedAt" IS NULL AND (w."resumeAt" <= now() OR w.answer IS NOT NULL))
          OR w."resumedAt" < now() - ${WORKFLOW_WAIT_STALE_MINUTES}::int * interval '1 minute')
        ORDER BY w."createdAt" LIMIT ${limit}::int
      ) RETURNING *`.execute(this.db);
    return rows;
  }

  /** Returns a claimed wait row back to unresumed state when its workflow was disabled. */
  async holdWait(id: string) {
    await sql`UPDATE workflow_run_wait SET "resumedAt"=NULL WHERE id=${id}::uuid AND "finishedAt" IS NULL`.execute(
      this.db,
    );
  }

  async finishWait(id: string) {
    await sql`UPDATE workflow_run_wait SET "finishedAt"=now() WHERE id=${id}::uuid`.execute(this.db);
  }

  /** Lists pending approval requests for `ownerId`, oldest first. */
  async getApprovals(ownerId: string, limit = 100) {
    const { rows } = await sql<{
      id: string;
      workflowId: string;
      workflowName: string | null;
      assetId: string;
      createdAt: Date;
      resumeAt: Date;
    }>`SELECT w.id,w."workflowId",f.name AS "workflowName",w."assetId",w."createdAt",w."resumeAt" FROM workflow_run_wait w
      JOIN workflow f ON f.id=w."workflowId"
      WHERE w."ownerId"=${ownerId}::uuid AND w.reason='ask' AND w."resumedAt" IS NULL AND w."finishedAt" IS NULL AND w.answer IS NULL
      ORDER BY w."createdAt" LIMIT ${limit}::int`.execute(this.db);
    return rows;
  }

  /** Records a one-time approval decision; returns false if already answered, resumed, or unowned. */
  async answerApproval(ownerId: string, id: string, answer: 'yes' | 'no'): Promise<boolean> {
    const { rows } =
      await sql`UPDATE workflow_run_wait SET answer=${answer} WHERE id=${id}::uuid AND "ownerId"=${ownerId}::uuid
      AND reason='ask' AND "resumedAt" IS NULL AND "finishedAt" IS NULL AND answer IS NULL RETURNING id`.execute(
        this.db,
      );
    return rows.length > 0;
  }

  /** Counts unresumed waiting runs for `workflowId`. */
  async countWaiting(workflowId: string): Promise<number> {
    const { rows } = await sql<{
      count: string;
    }>`SELECT count(*) AS count FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid AND "resumedAt" IS NULL AND "finishedAt" IS NULL`.execute(
      this.db,
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** Deletes all unresumed waiting runs for `workflowId` and returns how many were removed. */
  async cancelWaiting(workflowId: string): Promise<number> {
    const { rows } =
      await sql`DELETE FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid AND "resumedAt" IS NULL AND "finishedAt" IS NULL RETURNING id`.execute(
        this.db,
      );
    return rows.length;
  }

  /** Purges finished wait records older than `before`. */
  async deleteFinishedWaitsBefore(before: Date): Promise<number> {
    const { rows } = await sql`DELETE FROM workflow_run_wait WHERE "finishedAt" < ${before} RETURNING id`.execute(
      this.db,
    );
    return rows.length;
  }

  /** Loads completed step markers for an execution id to prevent duplicate side effects on replay. */
  async getCompletedSteps(executionId: string): Promise<Map<string, { halted: boolean }>> {
    const rows = await this.db
      .selectFrom('workflow_run_step')
      .select(['stepId', 'halted'])
      .where('executionId', '=', executionId)
      .execute();
    return new Map(rows.map(({ stepId, halted }) => [stepId, { halted }]));
  }

  /** Records step completion idempotently for an execution id. */
  async completeStep(step: { executionId: string; workflowId: string; stepId: string; halted: boolean }) {
    await this.db
      .insertInto('workflow_run_step')
      .values(step)
      .onConflict((conflict) => conflict.columns(['executionId', 'stepId']).doNothing())
      .execute();
  }

  /** Purges completed step rows older than `before` for workflows without active batches. */
  async deleteCompletedStepsBefore(before: Date): Promise<number> {
    const result = await this.db
      .deleteFrom('workflow_run_step')
      .where('createdAt', '<', before)
      .where(
        sql<boolean>`NOT EXISTS(SELECT 1 FROM workflow_batch b WHERE b."workflowId"=workflow_run_step."workflowId" AND b.status IN ('pending','running'))`,
      )
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  /** Reads the most recent logged attempt for a specific workflow run. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getLatestRunAttempt(workflowId: string, runId: string) {
    return this.db
      .selectFrom('workflow_log')
      .leftJoin('workflow_log_detail', 'workflow_log_detail.logId', 'workflow_log.id')
      .select([
        'workflow_log.runId',
        'workflow_log.triggerDataId',
        'workflow_log.result',
        'workflow_log_detail.attempt',
        normalizedLoggedPath,
      ])
      .where('workflow_log.workflowId', '=', workflowId)
      .where('workflow_log.runId', '=', runId)
      .orderBy('workflow_log.createdAt', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /** Persists plugin step configuration across runnable step, stored definition, and optional fenced batch. */
  async updateStepConfig(
    workflowId: string,
    stepId: string,
    config: Record<string, unknown>,
    fence?: { expectedHash: string; batchId: string },
  ) {
    await this.db.transaction().execute(async (tx) => {
      await tx.selectFrom('workflow').select('id').where('id', '=', workflowId).forUpdate().execute();

      const defRow = await tx
        .selectFrom('workflow_definition')
        .select('definition')
        .where('workflowId', '=', workflowId)
        .forUpdate()
        .executeTakeFirst();

      if (fence) {
        const batch = await tx
          .selectFrom('workflow_batch')
          .select('status')
          .where('id', '=', fence.batchId)
          .executeTakeFirst();
        if (
          !defRow ||
          workflowDefinitionHash(defRow.definition) !== fence.expectedHash ||
          !batch ||
          !['pending', 'running'].includes(batch.status)
        ) {
          throw new ConflictException('Workflow changed before plugin state could be saved');
        }
      }

      const definition = defRow?.definition as WorkflowDefinitionDocument | undefined;
      const existingConfig = workflowActions(definition?.steps ?? []).find((step) => step.id === stepId)?.config;
      if (existingConfig?.albumName && Array.isArray(existingConfig.albumIds) && existingConfig.albumIds.length > 0) {
        return;
      }

      await tx
        .updateTable('workflow_step')
        .where('id', '=', stepId)
        .where('workflowId', '=', workflowId)
        .set({ config: config as any })
        .execute();

      if (!definition) {
        return;
      }

      const nextDefinition = {
        ...definition,
        steps: mapWorkflowActions(definition.steps, (step) => (step.id === stepId ? { ...step, config } : step)),
      };

      await tx
        .updateTable('workflow_definition')
        .set({ definition: nextDefinition as any, updatedAt: new Date() })
        .where('workflowId', '=', workflowId)
        .execute();

      if (fence) {
        await tx
          .updateTable('workflow_batch')
          .set({
            definition: nextDefinition,
            definitionSha256: workflowDefinitionHash(nextDefinition),
            updatedAt: new Date(),
          })
          .where('id', '=', fence.batchId)
          .execute();
      }
    });
  }

  async claimCausation(chainId: string, workflowId: string, assetId: string, runId: string): Promise<boolean> {
    await sql`INSERT INTO workflow_causation("chainId","workflowId","assetId","runId") VALUES(${chainId}::uuid,${workflowId}::uuid,${assetId}::uuid,${runId}::uuid) ON CONFLICT DO NOTHING`.execute(
      this.db,
    );
    const {
      rows: [row],
    } = await sql<{
      runId: string;
    }>`SELECT "runId" FROM workflow_causation WHERE "chainId"=${chainId}::uuid AND "workflowId"=${workflowId}::uuid AND "assetId"=${assetId}::uuid`.execute(
      this.db,
    );
    return row?.runId === runId;
  }

  /** Persists content-analysis holds for workflows waiting on asset analysis completion. */
  async holdForContents(chainId: string, assetId: string, workflowIds: string[]): Promise<void> {
    if (workflowIds.length === 0) {
      return;
    }
    await this.db
      .insertInto('workflow_causation')
      .values(workflowIds.map((workflowId) => ({ chainId, workflowId, assetId, runId: chainId })))
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  async getHeldForContents(chainId: string, assetId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('workflow_causation')
      .select('workflowId')
      .where('chainId', '=', chainId)
      .where('assetId', '=', assetId)
      .execute();
    return rows.map(({ workflowId }) => workflowId);
  }

  /** Lists distinct asset ids currently held pending content analysis. */
  @GenerateSql()
  async getHeldPhotos(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('workflow_causation')
      .select('assetId')
      .distinct()
      .whereRef('runId', '=', 'chainId')
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  async releaseHeldForContents(chainId: string, assetId: string, workflowIds: string[]): Promise<void> {
    if (workflowIds.length === 0) {
      return;
    }
    await this.db
      .deleteFrom('workflow_causation')
      .where('chainId', '=', chainId)
      .where('assetId', '=', assetId)
      .where('workflowId', '=', anyUuid(workflowIds))
      .execute();
  }

  /** Reports which workflow content analyses have completed (or do not apply) for `assetId`. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getFinishedAnalyses(assetId: string): Promise<WorkflowAnalysis[]> {
    const hasActiveJob = (
      queue: QueueName,
      name: JobName,
      ids: RawBuilder<unknown> = sql`array[asset.id::text]`,
    ) => sql<boolean>`exists (
      select 1 from job where job.queue = ${sql.lit(queue)} and job.name = ${sql.lit(name)}
        and job.state in ('pending', 'waiting', 'active') and lower(job.data->>'id') collate "C" = any(${ids})
    )`;
    const hasEmbedding = sql<boolean>`exists (select 1 from smart_search where smart_search."assetId" = asset.id)`;
    const embeddingPostprocessed = sql<boolean>`not ${hasActiveJob(QueueName.SmartSearch, JobName.SmartSearchPostprocess)}`;
    const isDesignScope = sql<boolean>`asset."libraryScope" = ${sql.lit(LibraryScope.Design)}`;
    const isOtherType = sql<boolean>`asset.type = ${sql.lit(AssetType.Other)}`;
    const hasEnrichmentTask = (
      task: 'description' | 'nsfwDetection',
    ) => sql<boolean>`${sql.ref('asset.type')} <> ${sql.lit(AssetType.Image)} or exists (
      select 1 from asset_metadata where asset_metadata."assetId" = asset.id
        and asset_metadata.key = ${sql.lit(AssetMetadataKey.MlEnrichment)}
        and asset_metadata.value -> ${sql.lit(task)} ->> 'status' = 'success'
    )`;

    const row = await this.db
      .selectFrom('asset')
      .leftJoin('asset_job_status as status', 'status.assetId', 'asset.id')
      .select([
        hasEnrichmentTask('description').as('description'),
        hasEnrichmentTask('nsfwDetection').as('sensitive'),
        hasEmbedding.as('search'),
        sql<boolean>`${isOtherType} or ${isDesignScope} or (status."facesRecognizedAt" is not null and not ${hasActiveJob(
          QueueName.FacialRecognition,
          JobName.FacialRecognition,
          sql`array(select asset_face.id::text from asset_face where asset_face."assetId" = asset.id)`,
        )})`.as('faces'),
        sql<boolean>`${isOtherType} or status."ocrAt" is not null`.as('text'),
        sql<boolean>`${isOtherType} or ${isDesignScope}
          or exists (select 1 from asset_best_photo_score score where score."assetId" = asset.id)
          or exists (
            select 1 from user_metadata where user_metadata."userId" = asset."ownerId"
              and user_metadata.key = ${sql.lit(UserMetadataKey.Preferences)}
              and user_metadata.value -> 'bestPhotos' ->> 'enabled' = 'false'
          )`.as('quality'),
        sql<boolean>`${isOtherType} or ${isDesignScope} or (${hasEmbedding} and ${embeddingPostprocessed}
          and not ${hasActiveJob(QueueName.PetRecognition, JobName.PetRecognition)}
          and not exists (
            select 1 from pet_detection inner join pet_candidate on pet_candidate."detectionId" = pet_detection.id
            where pet_detection."assetId" = asset.id
          ))`.as('pets'),
        sql<boolean>`${isOtherType} or (${hasEmbedding} and ${embeddingPostprocessed}
          and not ${hasActiveJob(QueueName.BackgroundTask, JobName.LandmarkInfer)})`.as('landmarks'),
        sql<boolean>`${isOtherType} or exists (
          select 1 from asset_palette where asset_palette."assetId" = asset.id and asset_palette.status <> 'pending'
        )`.as('colors'),
      ])
      .where('asset.id', '=', assetId)
      .executeTakeFirst();

    return Object.entries(row ?? {}).flatMap(([analysis, complete]) =>
      complete ? [analysis as WorkflowAnalysis] : [],
    );
  }

  /** Reports whether `runId` belongs to a manually triggered batch run of `workflowId`. */
  async isManualBatchRun(workflowId: string, runId: string): Promise<boolean> {
    const { rows } =
      await sql`SELECT 1 FROM workflow_batch_item i JOIN workflow_batch b ON b.id=i."batchId" WHERE i.id=${runId}::uuid AND b."workflowId"=${workflowId}::uuid AND b.reason='manual'`.execute(
        this.db,
      );
    return rows.length > 0;
  }

  async getAssetOwner(assetId: string) {
    const row = await this.db.selectFrom('asset').select('ownerId').where('id', '=', assetId).executeTakeFirst();
    return row?.ownerId;
  }

  getAssetOwners(assetIds: string[]) {
    return this.db.selectFrom('asset').select(['id', 'ownerId']).where('id', '=', anyUuid(assetIds)).execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    await this.db.deleteFrom('workflow').where('id', '=', id).execute();
  }

  /** Fail-closed privacy gate verifying an asset is safe to expose to workflow plugins. */
  async isWorkflowEligible(assetId: string, { requireEnrichment }: { requireEnrichment: boolean }): Promise<boolean> {
    const eligible = await this.filterWorkflowEligibleAssetIds([assetId], { requireEnrichment });
    return eligible.has(assetId);
  }

  /** Batched fail-closed privacy gate for workflow asset eligibility checks. */
  async filterWorkflowEligibleAssetIds(
    assetIds: string[],
    { requireEnrichment }: { requireEnrichment: boolean },
  ): Promise<Set<string>> {
    const uniqueIds = [...new Set(assetIds)];
    if (uniqueIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select((eb) => [
        'asset.id',
        'asset.type',
        effectiveVisibility('asset').as('visibility'),
        nsfwAssetIdExists(sql.ref('asset.id')).as('isNsfw'),
        eb
          .exists(
            eb
              .selectFrom('asset_metadata')
              .select('asset_metadata.assetId')
              .whereRef('asset_metadata.assetId', '=', 'asset.id')
              .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment),
          )
          .as('hasEnrichment'),
      ])
      .where('asset.id', '=', anyUuid(uniqueIds))
      .where('asset.deletedAt', 'is', null)
      .execute();

    const eligible = new Set<string>();
    for (const row of rows) {
      if (row.visibility === AssetVisibility.Hidden || row.visibility === AssetVisibility.Locked) {
        continue;
      }
      if (row.isNsfw) {
        continue;
      }
      if (requireEnrichment && row.type === AssetType.Image && !row.hasEnrichment) {
        continue;
      }
      eligible.add(row.id);
    }
    return eligible;
  }

  getForAssetV1(assetId: string) {
    return this.db
      .selectFrom('asset')
      .select((eb) => [
        ...columns.workflowAssetV1,
        withTags,
        jsonObjectFrom(
          eb.selectFrom('asset_exif').select(WORKFLOW_EXIF_FIELDS).whereRef('asset_exif.assetId', '=', 'asset.id'),
        ).as('exifInfo'),
      ])
      .where('id', '=', assetId)
      .executeTakeFirstOrThrow();
  }

  private buildSourceQuery(
    ownerId: string,
    source: WorkflowSource,
    embedding?: string | null,
    db = this.db,
    requireEnrichment = false,
  ) {
    const searchOptions = {
      filter: source.filter,
      imageEnrichment: source.imageEnrichment,
      excludeNsfw: true,
      othersRulesViewerId: null,
      withStacked: true,
    };

    let query = searchAssetBuilder(db, searchOptions, {
      userIds: [ownerId],
      lockedOwnerId: ownerId,
      viewingUserId: ownerId,
      lockedMotion: {},
    })
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where(effectiveVisibility('asset'), 'not in', [AssetVisibility.Hidden, AssetVisibility.Locked]);

    if (requireEnrichment) {
      query = query.where(
        sql<boolean>`(asset.type <> ${sql.lit(AssetType.Image)} OR EXISTS(SELECT 1 FROM asset_metadata WHERE "assetId"=asset.id AND key=${AssetMetadataKey.MlEnrichment}))`,
      );
    }

    if (source.semantic) {
      if (!embedding) {
        throw new Error('Semantic workflow source requires an embedding');
      }
      query = query.where(
        sql<boolean>`EXISTS(SELECT 1 FROM smart_search WHERE "assetId"=asset.id AND (embedding <=> ${embedding}) <= ${source.semantic.maxDistance})`,
      );
    }

    return query;
  }

  private buildWorkflowQuery(db?: Kysely<DB>) {
    return (db ?? this.db)
      .selectFrom('workflow')
      .leftJoin('workflow_definition', 'workflow_definition.workflowId', 'workflow.id')
      .select('workflow_definition.definition')
      .select([
        'workflow.id',
        'workflow.ownerId',
        'workflow.name',
        'workflow.description',
        'workflow.trigger',
        'workflow.enabled',
        'workflow.createdAt',
        'workflow.updatedAt',
        'workflow.logging',
      ])
      .select((eb) => [
        jsonArrayFrom(
          eb
            .selectFrom('workflow_step')
            .innerJoin('plugin_method', 'plugin_method.id', 'workflow_step.pluginMethodId')
            .innerJoin('plugin', 'plugin.id', 'plugin_method.pluginId')
            .whereRef('workflow.id', '=', 'workflow_step.workflowId')
            .select([
              'workflow_step.id',
              'plugin.name as pluginName',
              'plugin_method.name as methodName',
              'workflow_step.config',
              'workflow_step.enabled',
            ])
            .orderBy('workflow_step.order', 'asc'),
        ).as('steps'),
      ]);
  }

  private async replaceDefinitionAndLoad(
    tx: Kysely<DB>,
    workflowId: string,
    replacement?: { definition: WorkflowDefinitionDocument; steps: WorkflowStepUpsert[] },
  ) {
    if (replacement) {
      const { definition, steps } = replacement;
      await tx.deleteFrom('workflow_step').where('workflowId', '=', workflowId).execute();

      if (steps.length > 0) {
        await tx
          .insertInto('workflow_step')
          .values(
            steps.map((step) => ({
              id: step.id,
              workflowId,
              enabled: step.enabled ?? true,
              pluginMethodId: step.pluginMethodId,
              config: step.config,
              order: step.order,
            })),
          )
          .execute();
      }

      await tx
        .insertInto('workflow_definition')
        .values({ workflowId, definition: definition as any })
        .onConflict((conflict) =>
          conflict.column('workflowId').doUpdateSet({ definition: definition as any, updatedAt: new Date() }),
        )
        .execute();
    }

    return this.buildWorkflowQuery(tx).where('workflow.id', '=', workflowId).executeTakeFirstOrThrow();
  }
}
