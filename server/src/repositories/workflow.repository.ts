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

/** The EXIF fields a workflow plugin receives with an asset (AssetV1). */
const workflowExif = [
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

/** A source ready to query: resolved, with the embedding of its "looks like" condition when it has one. */
type SourceMatch = { source: WorkflowSource; embedding?: string | null };

/** A runnable step, stored under its definition step id at its definition position. */
export type WorkflowStepUpsert = Omit<Insertable<WorkflowStepTable>, 'workflowId'> & { id: string; order: number };

export type WorkflowRunLog = Insertable<WorkflowLogTable> & {
  attempt: number;
  errorCode?: WorkflowRunErrorCode | null;
  error?: string | null;
  path?: Array<{ blockId: string; pathId: string | null }> | null;
};

/**
 * FL-1970: whether a save cancels the workflow's runs on the library: only when it switches an enabled
 * workflow off, or changes what the workflow does. Saving a workflow that is off as it is (the editor
 * sends `enabled: false` and the whole definition on every save) keeps its one-time run going.
 */
export const saveCancelsRuns = (
  stored: { enabled: boolean; definition: WorkflowDefinitionDocument | null },
  dto: Updateable<WorkflowTable>,
  replacement?: { definition: WorkflowDefinitionDocument },
): boolean =>
  (dto.enabled === false && stored.enabled) ||
  (!!replacement &&
    (stored.definition === null ||
      workflowDefinitionHash(stored.definition) !== workflowDefinitionHash(replacement.definition)));

/** FL-1976: a run handed back to the queue this long ago that never finished is handed back again. */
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
  /** `job` is the job the run carries on as; `timeoutAnswer` what Ask me first takes no answer for */
  state: { job: Record<string, unknown>; timeoutAnswer?: 'yes' | 'no' };
};
export type WorkflowRunWait = WorkflowRunWaitInsert & {
  answer: string | null;
  resumedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
};

/** FL-2008: the path a run took. Frameleaf up to 1.3.12 stored it as a JSON string, read here as the list it holds. */
const loggedPath = sql<WorkflowRunLog['path']>`CASE jsonb_typeof("workflow_log_detail"."path")
  WHEN 'string' THEN ("workflow_log_detail"."path" #>> '{}')::jsonb
  ELSE "workflow_log_detail"."path" END`.as('path');

@Injectable()
export class WorkflowRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Serialize scheduler passes on a reserved connection; process death releases ownership. */
  async withRuntimeLock(run: (assertOwned: () => Promise<void>) => Promise<void>): Promise<void> {
    await this.db.connection().execute(async (connection) => {
      const {
        rows: [row],
      } = await sql<{
        locked: boolean;
      }>`SELECT pg_try_advisory_lock(17819,1) AS locked`.execute(connection);
      if (!row?.locked) return;
      try {
        await run(async () => {
          const {
            rows: [held],
          } = await sql<{
            held: boolean;
          }>`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND classid=17819 AND objid=1 AND objsubid=2 AND granted) AS held`.execute(
            connection,
          );
          if (!held?.held) throw new Error('Workflow scheduler lost ownership');
        });
      } finally {
        await withDatabaseCleanup(() => sql`SELECT pg_advisory_unlock(17819,1)`.execute(connection));
      }
    });
  }

  private sourceQuery(
    ownerId: string,
    source: WorkflowSource,
    embedding?: string | null,
    db = this.db,
    requireEnrichment = false,
  ) {
    const options = {
      filter: source.filter,
      imageEnrichment: source.imageEnrichment,
      excludeNsfw: true,
      othersRulesViewerId: null,
      withStacked: true,
    };
    let query = searchAssetBuilder(db, options, {
      userIds: [ownerId],
      lockedOwnerId: ownerId,
      viewingUserId: ownerId,
      lockedMotion: {},
    })
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where(effectiveVisibility('asset'), 'not in', [AssetVisibility.Hidden, AssetVisibility.Locked]);
    // as in isWorkflowEligible: only photos are checked as they arrive
    if (requireEnrichment)
      query = query.where(
        sql<boolean>`(asset.type <> ${sql.lit(AssetType.Image)} OR EXISTS(SELECT 1 FROM asset_metadata WHERE "assetId"=asset.id AND key=${AssetMetadataKey.MlEnrichment}))`,
      );
    if (source.semantic) {
      if (!embedding) throw new Error('Semantic workflow source requires an embedding');
      query = query.where(
        sql<boolean>`EXISTS(SELECT 1 FROM smart_search WHERE "assetId"=asset.id AND (embedding <=> ${embedding}) <= ${source.semantic.maxDistance})`,
      );
    }
    return query;
  }

  async previewSource(ownerId: string, source: WorkflowSource, embedding?: string | null, requireEnrichment = false) {
    const query = this.sourceQuery(ownerId, source, embedding, this.db, requireEnrichment);
    const [count, examples] = await Promise.all([
      query.select(sql<number>`count(*)::integer`.as('count')).executeTakeFirstOrThrow(),
      query.select('asset.id').orderBy('asset.id').limit(12).execute(),
    ]);
    return { count: count.count, exampleAssetIds: examples.map(({ id }) => id) };
  }
  /** FL-729: the matching assets in id order, read as a run's plugins would see them, for the preview's filters. */
  previewAssets(
    ownerId: string,
    source: WorkflowSource,
    embedding: string | null | undefined,
    requireEnrichment: boolean,
    limit: number,
  ) {
    return this.sourceQuery(ownerId, source, embedding, this.db, requireEnrichment)
      .select((eb) => [
        'asset.id',
        'asset.type',
        'asset.localDateTime',
        'asset.originalPath',
        'asset.originalFileName',
        withTags(eb),
        jsonObjectFrom(
          eb.selectFrom('asset_exif').select(workflowExif).whereRef('asset_exif.assetId', '=', 'asset.id'),
        ).as('exifInfo'),
      ])
      .orderBy('asset.id')
      .limit(limit)
      .execute();
  }
  async getAssetIdForFace(id: string) {
    return (await this.db.selectFrom('asset_face').select('assetId').where('id', '=', id).executeTakeFirst())?.assetId;
  }

  /**
   * FL-1977: how many photos match `base` and every source of `also` and none of `not`, for a test run's
   * count on each path. ponytail: one count of the library per path; fold a block's paths into one
   * grouped query if a test run of a wide Choose a path is ever slow.
   */
  async countSources(
    ownerId: string,
    base: SourceMatch & { requireEnrichment?: boolean },
    also: SourceMatch[],
    not: SourceMatch[],
  ): Promise<number> {
    let query = this.sourceQuery(ownerId, base.source, base.embedding, this.db, base.requireEnrichment);
    for (const { source, embedding } of also) {
      // as SQL: the builder's own `in` cannot take a query this wide (the DB type is at TypeScript's limit)
      query = query.where(
        sql<boolean>`asset.id IN (${this.sourceQuery(ownerId, source, embedding).select('asset.id')})`,
      );
    }
    for (const { source, embedding } of not) {
      query = query.where(
        // not NOT IN: that is only fast while the other path's photos fit in memory
        sql<boolean>`NOT EXISTS (SELECT 1 FROM (${this.sourceQuery(ownerId, source, embedding).select('asset.id')}) AS other WHERE other.id = asset.id)`,
      );
    }
    const { count } = await query.select(sql<number>`count(*)::integer`.as('count')).executeTakeFirstOrThrow();
    return count;
  }

  /** FL-1977: the names of the named, shown people in a photo, in name order, for `{{people}}`. */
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
    return !!(await this.sourceQuery(ownerId, source, embedding)
      .select('asset.id')
      .where('asset.id', '=', assetId)
      .executeTakeFirst());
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
      const current = await tx
        .selectFrom('workflow')
        .select(['id', 'ownerId', 'enabled'])
        .where('id', '=', input.workflowId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const stored = await tx
        .selectFrom('workflow_definition')
        .select('definition')
        .where('workflowId', '=', input.workflowId)
        .executeTakeFirst();
      // FL-1970: a one-time run on the library can start while the workflow is off; a schedule cannot
      if (
        (input.reason === 'schedule' && !current.enabled) ||
        current.ownerId !== input.ownerId ||
        (stored && workflowDefinitionHash(stored.definition) !== input.definitionSha256)
      )
        throw new ConflictException('Workflow changed before the batch snapshot');
      const existing =
        await sql<WorkflowBatch>`SELECT * FROM workflow_batch WHERE "workflowId"=${input.workflowId}::uuid AND status IN ('pending','running')`.execute(
          tx,
        );
      if (existing.rows[0]) return existing.rows[0];
      const {
        rows: [batch],
      } =
        await sql<WorkflowBatch>`INSERT INTO workflow_batch("workflowId","ownerId",definition,source,embedding,"embeddingKey","definitionSha256",reason,"snapshotAt")
        VALUES(${input.workflowId}::uuid,${input.ownerId}::uuid,${input.definition}::jsonb,${input.source}::jsonb,${input.embedding ?? null},${input.embeddingKey ?? null},${input.definitionSha256},${input.reason},${input.snapshotAt}) RETURNING *`.execute(
          tx,
        );
      const matches = this.sourceQuery(
        input.ownerId,
        input.source,
        input.embedding,
        tx,
        input.requireEnrichment,
      ).select('asset.id');
      await sql`INSERT INTO workflow_batch_item("batchId","assetId") SELECT ${batch!.id}::uuid, id FROM (${matches}) AS matched ON CONFLICT DO NOTHING`.execute(
        tx,
      );
      const {
        rows: [result],
      } =
        await sql<WorkflowBatch>`UPDATE workflow_batch SET total=(SELECT count(*) FROM workflow_batch_item WHERE "batchId"=${batch!.id}::uuid) WHERE id=${batch!.id}::uuid RETURNING *`.execute(
          tx,
        );
      return result!;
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
    // FL-1976: photos of a stopped run that are waiting (Wait, Ask me first, At most) stop with it
    await sql`WITH cancelled AS (
        UPDATE workflow_batch SET status='cancelled',"updatedAt"=now(),"finishedAt"=now() WHERE "workflowId"=${workflowId}::uuid AND status IN ('pending','running') ${batchId ? sql`AND id=${batchId}::uuid` : sql``} RETURNING id
      )
      UPDATE workflow_run_wait SET "finishedAt"=now() WHERE "finishedAt" IS NULL AND "workflowId"=${workflowId}::uuid
        AND "runId" IN (SELECT i.id FROM workflow_batch_item i JOIN cancelled c ON c.id=i."batchId")`.execute(this.db);
  }
  async pendingBatches() {
    return (
      await sql<WorkflowBatch>`SELECT * FROM workflow_batch WHERE status IN ('pending','running') ORDER BY "createdAt"`.execute(
        this.db,
      )
    ).rows;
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
    return (
      (
        await sql`SELECT 1 FROM workflow_batch WHERE id=${batchId}::uuid AND status IN ('pending','running')`.execute(
          this.db,
        )
      ).rows.length > 0
    );
  }
  async finishBatchItem(batchId: string, itemId: string, status: 'completed' | 'skipped' | 'failed') {
    await this.db.transaction().execute(async (tx) => {
      const {
        rows: [updated],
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
      if (!updated) return;
      const prevStatus = updated.prevStatus;
      const delta = (target: 'completed' | 'skipped' | 'failed') =>
        (status === target ? 1 : 0) - (prevStatus === target ? 1 : 0);
      await sql`UPDATE workflow_batch SET
        status = CASE WHEN status = 'pending' THEN 'running' ELSE status END,
        "updatedAt" = now(),
        completed = GREATEST(0, completed + ${delta('completed')}),
        skipped = GREATEST(0, skipped + ${delta('skipped')}),
        failed = GREATEST(0, failed + ${delta('failed')})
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
    return (
      await sql<{
        nextAt: Date;
        lastAt: Date | null;
      }>`SELECT "nextAt","lastAt" FROM workflow_schedule WHERE "workflowId"=${workflowId}::uuid`.execute(this.db)
    ).rows[0];
  }
  async advanceSchedule(workflowId: string, due: Date, nextAt: Date) {
    await sql`UPDATE workflow_schedule SET "lastAt"=${due},"nextAt"=${nextAt} WHERE "workflowId"=${workflowId}::uuid AND "nextAt"=${due}`.execute(
      this.db,
    );
  }

  private queryBuilder(db?: Kysely<DB>) {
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

  @GenerateSql({ params: [DummyValue.UUID] })
  search(dto: Omit<WorkflowSearchDto, 'trigger'> & { userId?: string; trigger?: WorkflowTrigger | string }) {
    return this.queryBuilder()
      .$if(!!dto.id, (qb) => qb.where('workflow.id', '=', dto.id!))
      .$if(!!dto.userId, (qb) => qb.where('workflow.ownerId', '=', dto.userId!))
      .$if(!!dto.trigger, (qb) => qb.where('workflow.trigger', '=', dto.trigger as WorkflowTrigger))
      .$if(dto.enabled !== undefined, (qb) => qb.where('workflow.enabled', '=', dto.enabled!))
      .orderBy('workflow.createdAt', 'desc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string) {
    return this.queryBuilder().where('workflow.id', '=', id).executeTakeFirst();
  }

  /**
   * A workflow as a run reads it. Only an enabled one is found, unless `includeOff` asks for one that is
   * off too: the photos of a one-time run on the library, which can be started while it is off (FL-1970).
   */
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
            // run in the order the owner put the steps in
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
      return this.replaceAndReturn(tx, id, { definition, steps });
    });
  }

  /**
   * Updates a workflow, and when a definition is given replaces its steps with the runnable ones and
   * stores the complete definition beside them, in one transaction.
   */
  update(
    id: string,
    dto: Updateable<WorkflowTable>,
    replacement?: { definition: WorkflowDefinitionDocument; steps: WorkflowStepUpsert[] },
    /** Change nothing when the stored definition is no longer this one (read before the row was locked). */
    options?: { unlessChangedFrom: WorkflowDefinitionDocument | null },
  ) {
    return this.db.transaction().execute(async (tx) => {
      const row = await tx.selectFrom('workflow').select('enabled').where('id', '=', id).forUpdate().executeTakeFirst();
      const current = await tx
        .selectFrom('workflow_definition')
        .select('definition')
        .where('workflowId', '=', id)
        .executeTakeFirst();
      if (options && !isDeepStrictEqual(current?.definition ?? null, options.unlessChangedFrom)) {
        return this.replaceAndReturn(tx, id);
      }
      if (row && saveCancelsRuns({ enabled: row.enabled, definition: current?.definition ?? null }, dto, replacement)) {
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
      if (Object.values(dto).some((prop) => prop !== undefined)) {
        await tx.updateTable('workflow').set(dto).where('id', '=', id).executeTakeFirstOrThrow();
      }
      return this.replaceAndReturn(tx, id, replacement);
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
        loggedPath,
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

  /** Records one run attempt: the shared log entry and what it cannot hold (attempt, failure). */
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
          // through text: a parameter sent as jsonb is encoded once more, and would be stored as a string
          path: path ? sql`${JSON.stringify(path)}::text::jsonb` : null,
        })
        .execute();
      return id;
    });
  }

  // -------------------------------------------------------------------------------------------------
  // FL-1976: runs stopped at a Wait, Ask me first or At most block. `workflow_run_wait` is kept out of
  // `DB` (it sits at TypeScript's union limit), so these are plain SQL.

  /** Stops a run at a block. Returns false when this job already stopped there (a replay). */
  async pauseRun(row: WorkflowRunWaitInsert): Promise<boolean> {
    const { rows } =
      await sql`INSERT INTO workflow_run_wait (id,"workflowId","ownerId","assetId","runId","stepId",reason,"resumeAt",state)
      VALUES (${row.id}::uuid,${row.workflowId}::uuid,${row.ownerId}::uuid,${row.assetId}::uuid,${row.runId}::uuid,${row.stepId},${row.reason},${row.resumeAt},${JSON.stringify(row.state)}::text::jsonb)
      ON CONFLICT (id) DO NOTHING RETURNING id`.execute(this.db);
    return rows.length > 0;
  }

  /**
   * At most: the photo goes on when fewer than `count` did in the last `windowMs`; otherwise it waits its
   * turn (`wait`) or, in a run on the library, is left for the next pass (`full`). A photo that went
   * straight on has `resumeAt` set, one that waited never does: a replay reads which it was.
   * ponytail: two photos at once can both take the last turn; lock the block's rows if the cap must be exact
   */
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
    if (!rows[0]) return 'full';
    return rows[0].passed ? 'passed' : 'waiting';
  }

  /** The At most blocks of enabled workflows with photos waiting their turn. */
  async getWaitingLimits() {
    const { rows } = await sql<{
      workflowId: string;
      stepId: string;
    }>`SELECT DISTINCT w."workflowId",w."stepId" FROM workflow_run_wait w JOIN workflow f ON f.id=w."workflowId" AND f.enabled
      WHERE w.reason='limit' AND w."resumedAt" IS NULL`.execute(this.db);
    return rows;
  }

  /** At most: lets the photos that waited longest go on, as many as the last `windowMs` has room for. */
  async releaseLimitTurns(workflowId: string, stepId: string, count: number, windowMs: number) {
    const { rows } = await sql<WorkflowRunWait>`UPDATE workflow_run_wait SET "resumedAt"=now() WHERE id IN (
        SELECT id FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid AND "stepId"=${stepId} AND reason='limit' AND "resumedAt" IS NULL
        ORDER BY "createdAt" LIMIT GREATEST(0, ${count}::int - (SELECT count(*) FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid
          AND "stepId"=${stepId} AND reason='limit' AND "resumedAt" > now() - ${windowMs}::double precision * interval '1 millisecond'))
      ) RETURNING *`.execute(this.db);
    return rows;
  }

  /**
   * Takes the runs of enabled workflows that can carry on: a wait that is over, a request that was
   * answered or gave up, and a run handed to the queue 15 minutes ago that never finished (its job was
   * lost; the job's id is the row's, so one still queued is not doubled, and replay protection keeps a
   * step from running twice). A workflow that is off holds its photos until it is turned back on.
   */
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

  /** Puts a run handed back to the queue on hold again: its workflow was turned off meanwhile. */
  async holdWait(id: string) {
    await sql`UPDATE workflow_run_wait SET "resumedAt"=NULL WHERE id=${id}::uuid AND "finishedAt" IS NULL`.execute(
      this.db,
    );
  }

  async finishWait(id: string) {
    await sql`UPDATE workflow_run_wait SET "finishedAt"=now() WHERE id=${id}::uuid`.execute(this.db);
  }

  /** The owner's requests from Ask me first that nobody has answered, oldest first. */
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
      WHERE w."ownerId"=${ownerId}::uuid AND w.reason='ask' AND w."resumedAt" IS NULL AND w.answer IS NULL
      ORDER BY w."createdAt" LIMIT ${limit}::int`.execute(this.db);
    return rows;
  }

  /** Answers a request once; false when it is not the owner's, was answered, or gave up. */
  async answerApproval(ownerId: string, id: string, answer: 'yes' | 'no'): Promise<boolean> {
    const { rows } =
      await sql`UPDATE workflow_run_wait SET answer=${answer} WHERE id=${id}::uuid AND "ownerId"=${ownerId}::uuid
      AND reason='ask' AND "resumedAt" IS NULL AND answer IS NULL RETURNING id`.execute(this.db);
    return rows.length > 0;
  }

  /** How many photos are stopped in the workflow, waiting to carry on. */
  async countWaiting(workflowId: string): Promise<number> {
    const { rows } = await sql<{
      count: string;
    }>`SELECT count(*) AS count FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid AND "resumedAt" IS NULL`.execute(
      this.db,
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** Forgets the photos stopped in the workflow; one already handed back to the queue finishes. */
  async cancelWaiting(workflowId: string): Promise<number> {
    const { rows } =
      await sql`DELETE FROM workflow_run_wait WHERE "workflowId"=${workflowId}::uuid AND "resumedAt" IS NULL RETURNING id`.execute(
        this.db,
      );
    return rows.length;
  }

  /** Forgets finished rows no replay or At most count can still need. */
  async deleteFinishedWaitsBefore(before: Date): Promise<number> {
    const { rows } = await sql`DELETE FROM workflow_run_wait WHERE "finishedAt" < ${before} RETURNING id`.execute(
      this.db,
    );
    return rows.length;
  }

  /**
   * The steps a queued run has already completed (FL-179), by the job's `executionId`, and whether one
   * of them stopped the run. A replay of the same job skips them.
   */
  async getCompletedSteps(executionId: string): Promise<Map<string, { halted: boolean }>> {
    const rows = await this.db
      .selectFrom('workflow_run_step')
      .select(['stepId', 'halted'])
      .where('executionId', '=', executionId)
      .execute();
    return new Map(rows.map(({ stepId, halted }) => [stepId, { halted }]));
  }

  /** Records that a queued run completed a step (FL-179); recording it again changes nothing. */
  async completeStep(step: { executionId: string; workflowId: string; stepId: string; halted: boolean }) {
    await this.db
      .insertInto('workflow_run_step')
      .values(step)
      .onConflict((oc) => oc.columns(['executionId', 'stepId']).doNothing())
      .execute();
  }

  /** Forgets completed steps recorded before `before`; no replay of those runs can still happen. */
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

  /** The newest logged attempt of one run, for a manual retry. */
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
        loggedPath,
      ])
      .where('workflow_log.workflowId', '=', workflowId)
      .where('workflow_log.runId', '=', runId)
      .orderBy('workflow_log.createdAt', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /**
   * Keeps what a plugin asked to remember in its step, in both the runnable step and the stored
   * definition, so an edit of the workflow later does not bring back the old configuration.
   */
  async updateStepConfig(
    workflowId: string,
    stepId: string,
    config: Record<string, unknown>,
    fence?: { expectedHash: string; batchId: string },
  ) {
    await this.db.transaction().execute(async (tx) => {
      await tx.selectFrom('workflow').select('id').where('id', '=', workflowId).forUpdate().execute();
      const row = await tx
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
          !row ||
          workflowDefinitionHash(row.definition) !== fence.expectedHash ||
          !batch ||
          !['pending', 'running'].includes(batch.status)
        )
          throw new ConflictException('Workflow changed before plugin state could be saved');
      }
      // the owner chose an album while the step was finding one by name: theirs stays
      const definition = row?.definition as WorkflowDefinitionDocument | undefined;
      const stored = workflowActions(definition?.steps ?? []).find((step) => step.id === stepId)?.config;
      if (stored?.albumName && Array.isArray(stored.albumIds) && stored.albumIds.length > 0) return;
      await tx
        .updateTable('workflow_step')
        .where('id', '=', stepId)
        .where('workflowId', '=', workflowId)
        .set({ config: config as any })
        .execute();
      if (!definition) return;
      const updated = {
        ...definition,
        // FL-1975: the step can sit inside a block's path
        steps: mapWorkflowActions(definition.steps, (step) => (step.id === stepId ? { ...step, config } : step)),
      };
      await tx
        .updateTable('workflow_definition')
        .set({ definition: updated as any, updatedAt: new Date() })
        .where('workflowId', '=', workflowId)
        .execute();
      if (fence)
        await tx
          .updateTable('workflow_batch')
          .set({ definition: updated, definitionSha256: workflowDefinitionHash(updated), updatedAt: new Date() })
          .where('id', '=', fence.batchId)
          .execute();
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
  /**
   * FL-1970: the workflows that wait for what their conditions read of a photo (`getFinishedAnalyses`) before
   * they run for it, kept as causation rows under a chain of their own, so a restart keeps them.
   */
  async holdForContents(chainId: string, assetId: string, workflowIds: string[]): Promise<void> {
    if (workflowIds.length === 0) return;
    await this.db
      .insertInto('workflow_causation')
      .values(
        // the chain as its own run marks the row as a hold (`getHeldPhotos`)
        workflowIds.map((workflowId) => ({ chainId, workflowId, assetId, runId: chainId })),
      )
      .onConflict((oc) => oc.doNothing())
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
  /** FL-2025: every photo a workflow is held for. ponytail: reads the whole table; index it if this runs often */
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
    if (workflowIds.length === 0) return;
    await this.db
      .deleteFrom('workflow_causation')
      .where('chainId', '=', chainId)
      .where('assetId', '=', assetId)
      .where('workflowId', '=', anyUuid(workflowIds))
      .execute();
  }
  /**
   * FL-1970, FL-2025: which of `analyses` are over for the photo, whatever they found: a photo with no face or no
   * text in it is done too. One that never gets an analysis (no design has its faces read, a font has nothing to
   * read; Best Photos is off for its owner; a video is not checked for sensitive content as it arrives) does not
   * wait for it. Follow-up work still queued for the photo counts as not done yet, and so does a pet suggestion its
   * owner has not answered, since only a confirmed pet matches, and a check for sensitive content that failed.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getFinishedAnalyses(assetId: string): Promise<WorkflowAnalysis[]> {
    // the expression of `job_live_asset_step`
    const live = (
      queue: QueueName,
      name: JobName,
      ids: RawBuilder<unknown> = sql`array[asset.id::text]`,
    ) => sql<boolean>`exists (
      select 1 from job where job.queue = ${sql.lit(queue)} and job.name = ${sql.lit(name)}
        and job.state in ('pending', 'waiting', 'active') and lower(job.data->>'id') collate "C" = any(${ids})
    )`;
    const embedded = sql<boolean>`exists (select 1 from smart_search where smart_search."assetId" = asset.id)`;
    const embeddingRead = sql<boolean>`not ${live(QueueName.SmartSearch, JobName.SmartSearchPostprocess)}`;
    const design = sql<boolean>`asset."libraryScope" = ${sql.lit(LibraryScope.Design)}`;
    const other = sql<boolean>`asset.type = ${sql.lit(AssetType.Other)}`;
    const checked = (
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
        checked('description').as('description'),
        checked('nsfwDetection').as('sensitive'),
        embedded.as('search'),
        sql<boolean>`${other} or ${design} or (status."facesRecognizedAt" is not null and not ${live(
          QueueName.FacialRecognition,
          JobName.FacialRecognition,
          sql`array(select asset_face.id::text from asset_face where asset_face."assetId" = asset.id)`,
        )})`.as('faces'),
        sql<boolean>`${other} or status."ocrAt" is not null`.as('text'),
        sql<boolean>`${other} or ${design}
          or exists (select 1 from asset_best_photo_score score where score."assetId" = asset.id)
          or exists (
            select 1 from user_metadata where user_metadata."userId" = asset."ownerId"
              and user_metadata.key = ${sql.lit(UserMetadataKey.Preferences)}
              and user_metadata.value -> 'bestPhotos' ->> 'enabled' = 'false'
          )`.as('quality'),
        sql<boolean>`${other} or ${design} or (${embedded} and ${embeddingRead}
          and not ${live(QueueName.PetRecognition, JobName.PetRecognition)}
          and not exists (
            select 1 from pet_detection inner join pet_candidate on pet_candidate."detectionId" = pet_detection.id
            where pet_detection."assetId" = asset.id
          ))`.as('pets'),
        sql<boolean>`${other} or (${embedded} and ${embeddingRead}
          and not ${live(QueueName.BackgroundTask, JobName.LandmarkInfer)})`.as('landmarks'),
        sql<boolean>`${other} or exists (
          select 1 from asset_palette where asset_palette."assetId" = asset.id and asset_palette.status <> 'pending'
        )`.as('colors'),
      ])
      .where('asset.id', '=', assetId)
      .executeTakeFirst();
    return Object.entries(row ?? {}).flatMap(([analysis, done]) => (done ? [analysis as WorkflowAnalysis] : []));
  }
  /** FL-1970: whether the run is a photo of a one-time run on the library (a batch item's id is its run id). */
  async isManualBatchRun(workflowId: string, runId: string): Promise<boolean> {
    const { rows } =
      await sql`SELECT 1 FROM workflow_batch_item i JOIN workflow_batch b ON b.id=i."batchId" WHERE i.id=${runId}::uuid AND b."workflowId"=${workflowId}::uuid AND b.reason='manual'`.execute(
        this.db,
      );
    return rows.length > 0;
  }
  async getAssetOwner(assetId: string) {
    return (await this.db.selectFrom('asset').select('ownerId').where('id', '=', assetId).executeTakeFirst())?.ownerId;
  }

  getAssetOwners(assetIds: string[]) {
    return this.db.selectFrom('asset').select(['id', 'ownerId']).where('id', '=', anyUuid(assetIds)).execute();
  }

  private async replaceAndReturn(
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
        .onConflict((oc) =>
          oc.column('workflowId').doUpdateSet({ definition: definition as any, updatedAt: new Date() }),
        )
        .execute();
    }

    return this.queryBuilder(tx).where('workflow.id', '=', workflowId).executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    await this.db.deleteFrom('workflow').where('id', '=', id).execute();
  }

  /**
   * Privacy gate for workflow execution. Fail-closed: returns false unless
   * the asset is provably safe to expose to plugins.
   *
   * @param requireEnrichment When true, also requires that image enrichment
   *   metadata exists for the asset — used when NSFW detection is enabled so
   *   plugins never see assets whose classification has not yet completed.
   *   Only photos are checked as they arrive, so a video does not need it.
   */
  async isWorkflowEligible(assetId: string, { requireEnrichment }: { requireEnrichment: boolean }): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => [
        'asset.type',
        // `locked` for a locked asset (FL-34): plugins never see locked media
        effectiveVisibility('asset').as('visibility'),
        // The shared predicate reads sensitive evidence from `public.asset.is_nsfw`.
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
      .where('asset.id', '=', assetId)
      .where('asset.deletedAt', 'is', null)
      .executeTakeFirst();

    if (!row) {
      return false;
    }

    if (row.visibility === AssetVisibility.Hidden || row.visibility === AssetVisibility.Locked) {
      return false;
    }

    if (row.isNsfw) {
      return false;
    }

    if (requireEnrichment && row.type === AssetType.Image && !row.hasEnrichment) {
      return false;
    }

    return true;
  }

  getForAssetV1(assetId: string) {
    return this.db
      .selectFrom('asset')
      .select((eb) => [
        ...columns.workflowAssetV1,
        withTags,
        jsonObjectFrom(
          eb.selectFrom('asset_exif').select(workflowExif).whereRef('asset_exif.assetId', '=', 'asset.id'),
        ).as('exifInfo'),
      ])
      .where('id', '=', assetId)
      .executeTakeFirstOrThrow();
  }
}
