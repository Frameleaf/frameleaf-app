import { Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, type Transaction, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ProcessingFailureActionDto, ProcessingFailureQueryDto } from 'src/dtos/processing-failure.dto.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { BEST_PHOTO_SCORE_VERSION } from 'src/dtos/best-photos.dto.js';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  LibraryScope,
  LibraryThumbnailMode,
  PetObservationState,
  QueueName,
  UserMetadataKey,
} from 'src/enum.js';
import {
  HDR_INSPECTION_STEP,
  HDR_RENDITION_STEP,
  NO_PICTURE_STEP,
  RAW_RUNG_STEP,
  processingFailureSteps,
} from 'src/queue/processing-failure.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import {
  BACKGROUND_VISIBLE_STATES,
  BEST_PHOTOS_INCOMING,
  appleGainMapUnreadByOlderDecoder,
  bestPhotosWaitOrStale,
  convertsOwnVideo,
  followsSourceFaces,
  hasAssetFileOfType,
  hdrRenditionNotGivenUp,
  keepsOwnCopyThumbnails,
  minEyeMetricSubquery,
  notAPartnerCopy,
  notInLibraryCare,
  originalNotMissing,
  pictureNotGivenUp,
  rawSensorNotGivenUp,
  rendersOwnThumbnails,
  waitsForSourceDescription,
  waitsForSourceEmbedding,
  waitsForSourceFaces,
  waitsForSourceFingerprint,
  waitsForSourceThumbnails,
} from 'src/repositories/internal/asset-job-predicates.js';
import {
  type CameraDetailsPass,
  type CameraDetailsRead,
  cameraDetailsPass,
  cameraDetailsSlice,
  hasCameraDetailsRetries,
  saveCameraDetails,
  startCameraDetailsPass,
} from 'src/repositories/internal/camera-details.js';
import { DB } from 'src/schema/index.js';
import {
  anyUuid,
  asUuid,
  isPrintBack,
  withAudioStream,
  withDefaultVisibility,
  withEdits,
  withExif,
  withExifInner,
  withFaces,
  withFacesAndPeople,
  withFilePath,
  withFiles,
  withHiddenContentFilter,
  withVideoFormat,
  withVideoStream,
} from 'src/utils/database.js';
import { faceFolderExcluded, inFaceFolder } from 'src/utils/face-folder-exclusion.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { HDR_RENDITION_RENDERER_VERSION } from 'src/utils/image-rendition.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { effectiveVisibility, getLockedOwnerId, isLocked, isNotLocked, notLockedOrOwnedBy } from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { inOnDemandLibrary, thumbnailsMadeAhead } from 'src/utils/thumbnail-mode.js';

type ProcessingFailureStep = ProcessingFailureActionDto['items'][number]['step'];

type ReconciledJob =
  | JobName.AssetExtractMetadata
  | JobName.AssetGenerateThumbnails
  | JobName.AssetEncodeVideo
  | JobName.SmartSearch
  | JobName.AssetDetectFaces
  | JobName.Ocr;

/** FL-1827: selection options for Best Photos scoring scans. */
export type BestPhotosSelection = {
  force?: boolean;
  ready?: { search: boolean; faces: boolean; text: boolean };
  limit?: number;
  /** Cursor ID for paged scans: select photos strictly after this ID. */
  after?: string;
};

const THUMBNAIL_FILE_TYPES = [
  AssetFileType.Thumbnail,
  AssetFileType.Preview,
  AssetFileType.FullSize,
  AssetFileType.HdrPreview,
  AssetFileType.HdrFullSize,
];

const UPSTREAM_PREREQ_QUEUES: Partial<Record<ReconciledJob, QueueName[]>> = {
  [JobName.AssetExtractMetadata]: [QueueName.Sidecar],
  [JobName.AssetGenerateThumbnails]: [
    QueueName.Sidecar,
    QueueName.MetadataExtraction,
    QueueName.StorageTemplateMigration,
  ],
};

@Injectable()
export class AssetJobRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
  }

  // ==========================================================================
  // Reconciled Unfinished Job Selection
  // ==========================================================================

  /** Select assets eligible for a reconciled background job with no live duplicate or upstream job. */
  selectionForUnfinished(
    name: ReconciledJob,
    options: {
      queue: QueueName;
      fullsizeEnabled: boolean;
      videoPolicy: string;
      after?: string | null;
    },
  ) {
    const baseQuery = this.buildUnfinishedBaseSelection(name, options);
    const subject = sql`lower(job.data->>'id') collate "C"`;
    const liveRange = options.after ? sql`and ${subject} > ${options.after}` : sql``;
    const earlierQueues = UPSTREAM_PREREQ_QUEUES[name] ?? [];

    const waitingEarlier =
      earlierQueues.length > 0
        ? sql`and not exists (
        select 1 from job
        where job.queue = any(${earlierQueues}::text[]) and job.state in ('pending', 'waiting', 'active')
          and ${subject} = asset.id::text ${liveRange}
        offset 0
      )`
        : sql``;

    return baseQuery.where(sql<boolean>`asset.status = 'active' and not asset."isOffline" and not exists (
        select 1 from job
        where job.queue = ${options.queue} and job.name = ${name} and job.state in ('pending', 'waiting', 'active')
          and ${subject} = asset.id::text ${liveRange}
        offset 0
      ) ${waitingEarlier}`);
  }

  /** Which of these items still miss that work. */
  async getUnfinishedIds(
    name: ReconciledJob,
    options: Parameters<AssetJobRepository['selectionForUnfinished']>[1],
    ids: string[],
  ): Promise<string[]> {
    const rows = await this.selectionForUnfinished(name, options).where('asset.id', '=', anyUuid(ids)).execute();
    return rows.map(({ id }) => id);
  }

  /** Which of these photos, with a preview, still wait for the job that checks them for sensitive content. */
  async getUncheckedIds(name: JobName.ImageDescription | JobName.NsfwDetection, ids: string[]): Promise<string[]> {
    const selection =
      name === JobName.ImageDescription
        ? this.selectionForImageDescriptionJob(false)
        : this.selectionForNsfwDetectionJob(false);
    // Videos are left to their own pass, as after an upload (`JobService.handleThumbnailsGenerated`).
    const rows = await selection
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.id', '=', anyUuid(ids))
      .execute();
    return rows.map(({ id }) => id);
  }

  /** Which of these items were never looked at for faces: that is done in the Library only, so they are new there. */
  async getNewToLibraryIds(ids: string[]): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_job_status')
      .select('assetId')
      .where('assetId', '=', anyUuid(ids))
      .where('facesRecognizedAt', 'is', null)
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  private buildUnfinishedBaseSelection(
    name: ReconciledJob,
    options: { fullsizeEnabled: boolean; videoPolicy: string },
  ) {
    switch (name) {
      case JobName.AssetExtractMetadata: {
        return this.selectionForMetadataExtraction(false, true, true).where(originalNotMissing);
      }
      case JobName.AssetGenerateThumbnails: {
        return this.selectionForThumbnailJob({
          force: false,
          fullsizeEnabled: options.fullsizeEnabled,
          hdrBackfill: true,
        });
      }
      case JobName.AssetEncodeVideo: {
        return this.selectionForVideoConversion(false)
          .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
          .innerJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id')
          .where('asset_job_status.metadataExtractedAt', 'is not', null)
          .where(
            sql<boolean>`"asset_job_status"."transcodeSkippedFor" is distinct from
            (encode(asset.checksum, 'hex') || ':' || ${options.videoPolicy})`,
          )
          .where(originalNotMissing);
      }
      case JobName.SmartSearch: {
        return this.selectionForEncodeClip(false);
      }
      case JobName.AssetDetectFaces: {
        return this.selectionForDetectFacesJob(false).clearOrderBy();
      }
      case JobName.Ocr: {
        return this.assetsWithPreviews().select('asset.id').where('job_status.ocrAt', 'is', null);
      }
    }
  }

  // ==========================================================================
  // Processing Failure Records, Markers & Bulk Actions
  // ==========================================================================

  /** FL-1355: records or clears the fallback RAW decode rung for an asset. */
  async setRawRung(assetId: string, rung: string | null): Promise<void> {
    if (rung) {
      await this.upsertFailureMarker(assetId, RAW_RUNG_STEP, rung);
      return;
    }
    await this.db
      .deleteFrom('asset_processing_failure')
      .where('assetId', '=', assetId)
      .where('step', '=', RAW_RUNG_STEP)
      .execute();
  }

  async setNoPicture(assetId: string, checksum: Buffer): Promise<void> {
    await this.setGivenUp(assetId, NO_PICTURE_STEP, checksum);
  }

  async setHdrRenditionGivenUp(assetId: string, checksum: Buffer): Promise<void> {
    await this.setGivenUp(assetId, HDR_RENDITION_STEP, checksum, `:${HDR_RENDITION_RENDERER_VERSION}`);
  }

  async setHdrInspectionGivenUp(assetId: string, checksum: Buffer): Promise<void> {
    await this.setGivenUp(assetId, HDR_INSPECTION_STEP, checksum);
  }

  private async setGivenUp(assetId: string, step: string, checksum: Buffer, suffix = ''): Promise<void> {
    await this.upsertFailureMarker(assetId, step, checksum.toString('hex') + suffix);
  }

  private async upsertFailureMarker(assetId: string, step: string, lastError: string): Promise<void> {
    const now = new Date();
    await this.db
      .insertInto('asset_processing_failure')
      .values({ assetId, step, attempts: 1, lastError, lastFailedAt: now })
      .onConflict((oc) => oc.columns(['assetId', 'step']).doUpdateSet({ lastError, lastFailedAt: now }))
      .execute();
  }

  async getRawRungAssetIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_processing_failure')
      .select('assetId')
      .where('step', '=', RAW_RUNG_STEP)
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  private visibleProcessingFailures(auth: AuthDto, db: Kysely<DB>, userId?: string) {
    const ownerId = auth.user.isAdmin ? userId : auth.user.id;
    return db
      .selectFrom('asset_processing_failure as failure')
      .innerJoin('asset', 'asset.id', 'failure.assetId')
      .where('asset.deletedAt', 'is', null)
      .where(notLockedOrOwnedBy(getLockedOwnerId(auth)))
      .$call((qb) =>
        withHiddenContentFilter(qb, {
          ...getHiddenContentQueryOptions(auth),
          ...getOthersRulesQueryOptions(auth),
        }),
      )
      .$if(Boolean(ownerId), (qb) => qb.where('asset.ownerId', '=', ownerId!));
  }

  async countProcessingFailures(auth: AuthDto) {
    const row = await this.visibleProcessingFailures(auth, this.db)
      .where('failure.dismissedAt', 'is', null)
      .where('failure.step', 'in', processingFailureSteps)
      .select([
        sql<number>`count(distinct failure."assetId")::int`.as('count'),
        sql<number>`count(distinct failure."assetId") filter (where failure."quarantinedAt" is not null)::int`.as(
          'setAside',
        ),
      ])
      .executeTakeFirst();
    return { count: row?.count ?? 0, setAside: row?.setAside ?? 0 };
  }

  getProcessingFailures(auth: AuthDto, { userId, step, includeDismissed, take, skip }: ProcessingFailureQueryDto) {
    return this.visibleProcessingFailures(auth, this.db, userId)
      .innerJoin('user as owner', 'owner.id', 'asset.ownerId')
      .$if(!includeDismissed, (qb) => qb.where('failure.dismissedAt', 'is', null))
      .where('failure.step', 'in', step ? [step] : processingFailureSteps)
      .select([
        'failure.assetId',
        'failure.step',
        'failure.attempts',
        'failure.lastError as cause',
        'failure.lastFailedAt',
        'failure.quarantinedAt',
        'asset.ownerId',
        'owner.name as ownerName',
        'asset.originalFileName as fileName',
      ])
      .orderBy('failure.lastFailedAt', 'desc')
      .orderBy('failure.assetId')
      .orderBy('failure.step')
      .limit(take)
      .offset(skip)
      .execute();
  }

  async updateProcessingFailures(
    auth: AuthDto,
    { items }: ProcessingFailureActionDto,
    retry?: {
      queueName: (step: ProcessingFailureStep) => QueueName;
      enqueue: (tx: Transaction<DB>, step: ProcessingFailureStep, id: string) => Promise<void>;
    },
  ) {
    if (items.length === 0) {
      return;
    }

    await this.db.transaction().execute(async (tx) => {
      if (retry) {
        const queues = [...new Set(items.map(({ step }) => retry.queueName(step)))];
        await tx
          .selectFrom('job_queue')
          .select('name')
          .where('name', 'in', queues)
          .orderBy('name')
          .forNoKeyUpdate()
          .execute();
      }

      const uniqueByKey = new Map<string, { assetId: string; step: ProcessingFailureStep }>();
      for (const item of items) {
        uniqueByKey.set(`${item.assetId.toLowerCase()}:${item.step}`, item);
      }
      const ordered = uniqueByKey
        .values()
        .toArray()
        .toSorted(
          (a, b) => a.assetId.toLowerCase().localeCompare(b.assetId.toLowerCase()) || a.step.localeCompare(b.step),
        );

      const pairAssetIds = ordered.map(({ assetId }) => assetId);
      const pairSteps = ordered.map(({ step }) => step);
      const rows = await this.visibleProcessingFailures(auth, tx)
        .where(
          sql<boolean>`(failure."assetId", failure.step) in (select * from unnest(${pairAssetIds}::uuid[], ${pairSteps}::text[]))`,
        )
        .select(['failure.assetId', 'failure.step', 'failure.attempts', 'failure.dismissedAt', 'failure.quarantinedAt'])
        .orderBy('failure.assetId')
        .orderBy('failure.step')
        .forUpdate('failure')
        .execute();

      if (rows.length !== ordered.length) {
        throw new NotFoundException('Processing failure not found');
      }

      if (!retry) {
        await tx
          .updateTable('asset_processing_failure')
          .set({ dismissedAt: new Date() })
          .where(
            sql<boolean>`("assetId", step) in (select * from unnest(${pairAssetIds}::uuid[], ${pairSteps}::text[]))`,
          )
          .execute();
        return;
      }

      const toReset = rows.filter((row) => !(row.attempts === 0 && !row.dismissedAt && !row.quarantinedAt));
      if (toReset.length === 0) {
        return;
      }

      const resetAssetIds = toReset.map(({ assetId }) => assetId);
      const resetSteps = toReset.map(({ step }) => step);
      await tx
        .updateTable('asset_processing_failure')
        .set({ attempts: 0, dismissedAt: null, quarantinedAt: null })
        .where(
          sql<boolean>`("assetId", step) in (select * from unnest(${resetAssetIds}::uuid[], ${resetSteps}::text[]))`,
        )
        .execute();

      const resetQueues = toReset.map(({ step }) => retry.queueName(step as ProcessingFailureStep));
      const resetLowerAssetIds = toReset.map(({ assetId }) => assetId.toLowerCase());
      const { rows: liveRows } = await sql<{ queue: string; name: string; assetId: string }>`
        select target.queue, target.name, target."assetId"
        from unnest(${resetQueues}::text[], ${resetSteps}::text[], ${resetLowerAssetIds}::text[])
          as target(queue, name, "assetId")
        where exists (
          select 1 from job
          where job.queue = target.queue
            and job.name = target.name
            and job.state in ('pending', 'waiting', 'active')
            and lower(job.data->>'id') collate "C" = target."assetId"
        )
      `.execute(tx);

      const liveKeys = new Set(liveRows.map((row) => `${row.queue}:${row.name}:${row.assetId}`));
      for (const { assetId, step } of toReset) {
        const typedStep = step as ProcessingFailureStep;
        const lowerId = assetId.toLowerCase();
        if (!liveKeys.has(`${retry.queueName(typedStep)}:${typedStep}:${lowerId}`)) {
          await retry.enqueue(tx, typedStep, lowerId);
        }
      }
    });
  }

  // ==========================================================================
  // Duplicate, Sidecar, Thumbnail & Migration Queries
  // ==========================================================================

  @GenerateSql({ params: [DummyValue.UUID] })
  getForSearchDuplicatesJob(id: string) {
    return this.db
      .selectFrom('asset')
      .where('asset.id', '=', asUuid(id))
      .leftJoin('smart_search', 'asset.id', 'smart_search.assetId')
      .select([
        'id',
        'type',
        'ownerId',
        'duplicateId',
        'stackId',
        'deletedAt',
        effectiveVisibility('asset').as('visibility'),
        'smart_search.embedding',
      ])
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForSidecarWriteJob(id: string, kysely: Kysely<DB> = this.db) {
    return kysely
      .selectFrom('asset')
      .where('asset.id', '=', asUuid(id))
      .select(['id', 'ownerId', 'originalPath', 'physicalOriginalFileId', 'localDateTime'])
      .select((eb) =>
        eb
          .selectFrom('library')
          .select('readOnly')
          .whereRef('library.id', '=', 'asset.libraryId')
          .as('libraryReadOnly'),
      )
      .select((eb) => withFiles(eb, AssetFileType.Sidecar))
      .$call(withExifInner)
      .limit(1)
      .executeTakeFirst();
  }

  getForSidecarFaces(id: string, kysely: Kysely<DB>) {
    return kysely
      .selectFrom('asset')
      .select(withFacesAndPeople({}))
      .where('asset.id', '=', asUuid(id))
      .where('asset.type', '=', AssetType.Image)
      .where('asset.libraryScope', '=', LibraryScope.Personal)
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(isNotLocked('asset'))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForSidecarCheckJob(id: string, kysely: Kysely<DB> = this.db) {
    return kysely
      .selectFrom('asset')
      .where('asset.id', '=', asUuid(id))
      .select(['id', 'ownerId', 'originalPath', 'physicalOriginalFileId'])
      .select((eb) => withFiles(eb, AssetFileType.Sidecar))
      .limit(1)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [{ force: false, fullsizeEnabled: true }], stream: true })
  streamForThumbnailJob(options: { force: boolean | undefined; fullsizeEnabled: boolean }) {
    return this.selectionForThumbnailJob(options).stream();
  }

  selectionForThumbnailJob(options: { force: boolean | undefined; fullsizeEnabled: boolean; hdrBackfill?: boolean }) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.isEdited'])
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden))
      .$if(Boolean(options.force), (qb) => qb.where(rendersOwnThumbnails))
      .$if(!options.force, (qb) =>
        qb
          .innerJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id')
          .where(notInLibraryCare)
          .where(rawSensorNotGivenUp)
          .where(pictureNotGivenUp)
          .where(sql<boolean>`NOT ${waitsForSourceThumbnails}`)
          .where(thumbnailsMadeAhead)
          .where(({ exists, selectFrom }) =>
            exists(selectFrom('asset_exif').select('assetId').whereRef('asset_exif.assetId', '=', 'asset.id')),
          )
          .where(({ and, eb, exists, not, or, selectFrom }) => {
            const file = (type: AssetFileType) =>
              selectFrom('asset_file').whereRef('assetId', '=', 'asset.id').where('type', '=', sql.lit(type));

            const conditions = [
              not(exists(file(AssetFileType.Thumbnail))),
              not(exists(file(AssetFileType.Preview))),
              and([
                eb('asset.isEdited', '=', sql.lit(true)),
                not(exists(file(AssetFileType.FullSize).where('asset_file.isEdited', '=', sql.lit(true)))),
              ]),
              eb('asset.thumbhash', 'is', null),
              keepsOwnCopyThumbnails,
            ];

            if (options.hdrBackfill) {
              conditions.push(
                and([
                  eb('asset.type', '=', sql.lit(AssetType.Image)),
                  eb('asset.isEdited', '=', false),
                  hdrRenditionNotGivenUp,
                  exists(
                    selectFrom('asset_exif')
                      .whereRef('assetId', '=', 'asset.id')
                      .where(sql<string>`"imageEncoding"->>'dynamicRange'`, '=', 'hdr')
                      .where(sql<string>`"imageEncoding"->>'reconstructionAvailable'`, '=', 'true'),
                  ),
                  or([
                    not(exists(file(AssetFileType.HdrPreview).where('asset_file.isEdited', '=', false))),
                    not(exists(file(AssetFileType.HdrFullSize).where('asset_file.isEdited', '=', false))),
                  ]),
                ]),
              );
            }

            if (options.fullsizeEnabled) {
              const isWebUnsupported = sql.join(
                Object.keys(mimeTypes.webUnsupportedImage).map((ext) => sql.lit(`%${ext}`)),
              );
              conditions.push(
                and([
                  not(exists(file(AssetFileType.FullSize))),
                  eb(sql`f_unaccent(asset."originalFileName")`, 'ilike', sql`any(array[${isWebUnsupported}]::text[])`),
                ]),
              );
            }

            return or(conditions);
          }),
      );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForMigrationJob(id: string) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.ownerId'])
      .select(withFiles)
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForGenerateThumbnailJob(id: string) {
    return this.db
      .selectFrom('asset')
      .select([
        'asset.id',
        'asset.visibility',
        'asset.originalFileName',
        'asset.originalPath',
        'asset.ownerId',
        'asset.thumbhash',
        'asset.type',
        'asset.checksum',
        'asset.checksumAlgorithm',
        isPrintBack('asset').as('isPrintBack'),
      ])
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom('asset_file')
            .select(columns.assetFilesForThumbnail)
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .where('asset_file.type', 'in', THUMBNAIL_FILE_TYPES),
        ).as('files'),
      )
      .select(withEdits)
      .select((eb) =>
        eb
          .selectFrom('library')
          .select('library.thumbnailMode')
          .whereRef('library.id', '=', 'asset.libraryId')
          .as('libraryThumbnailMode'),
      )
      .$call(withExifInner)
      .leftJoin('asset_video', 'asset_video.assetId', 'asset.id')
      .select((eb) => withVideoStream(eb).as('videoStream'))
      .select((eb) => withVideoFormat(eb).as('format'))
      .select((eb) =>
        eb
          .selectFrom('video_moment_index')
          .select('video_moment_index.coverTimestampMs')
          .whereRef('video_moment_index.assetId', '=', 'asset.id')
          .as('coverTimestampMs'),
      )
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForMetadataExtraction(id: string) {
    return this.db
      .selectFrom('asset')
      .select(columns.asset)
      .select(isLocked('asset').as('isLocked'))
      .select(withFacesAndPeople({}))
      .select((eb) => withFiles(eb, AssetFileType.Sidecar))
      .innerJoin('user', 'user.id', 'asset.ownerId')
      .select(['user.clusterGroupId'])
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getLockedPropertiesForMetadataExtraction(assetId: string, kysely: Kysely<DB> = this.db) {
    const row = await kysely
      .selectFrom('asset_exif')
      .select('asset_exif.lockedProperties')
      .where('asset_exif.assetId', '=', assetId)
      .executeTakeFirst();
    return row?.lockedProperties ?? [];
  }

  @GenerateSql({ params: [DummyValue.UUID, AssetFileType.Thumbnail] })
  getAlbumThumbnailFiles(id: string, fileType?: AssetFileType) {
    return this.db
      .selectFrom('asset_file')
      .select(columns.assetFiles)
      .where('asset_file.assetId', '=', id)
      .$if(Boolean(fileType), (qb) => qb.where('asset_file.type', '=', fileType!))
      .execute();
  }

  private assetsWithPreviews(uneditedOnly = false) {
    return this.db
      .selectFrom('asset')
      .where('asset.type', '!=', sql.lit(AssetType.Other))
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where('asset.deletedAt', 'is', null)
      .innerJoin('asset_job_status as job_status', 'assetId', 'asset.id')
      .where((eb) =>
        eb.or([
          eb.exists((qb) =>
            qb
              .selectFrom('asset_file')
              .whereRef('assetId', '=', 'asset.id')
              .where('asset_file.type', '=', AssetFileType.Preview)
              .$if(uneditedOnly, (q) => q.where('asset_file.isEdited', '=', sql.lit(false))),
          ),
          inOnDemandLibrary,
        ]),
      );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async isGone(id: string): Promise<boolean> {
    const row = await this.db.selectFrom('asset').select('asset.id').where('asset.id', '=', id).executeTakeFirst();
    return !row;
  }

  // ==========================================================================
  // Duplicates, Video Fingerprinting & CLIP / Faces / OCR / Enrichment
  // ==========================================================================

  @GenerateSql({ params: [], stream: true })
  streamForSearchDuplicates(force?: boolean) {
    return this.selectionForSearchDuplicates(force).stream();
  }

  selectionForSearchDuplicates(force?: boolean) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id'])
      .where('asset.deletedAt', 'is', null)
      .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
      .$call(withDefaultVisibility)
      .$if(!force, (qb) =>
        qb
          .innerJoin('asset_job_status as job_status', 'job_status.assetId', 'asset.id')
          .where('job_status.duplicatesDetectedAt', 'is', null),
      );
  }

  selectionForVideoFingerprint(force?: boolean) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id'])
      .where('asset.type', '=', sql.lit(AssetType.Video))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden))
      .where(force ? notAPartnerCopy : sql<boolean>`NOT ${waitsForSourceFingerprint}`)
      .$if(!force, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_video_fingerprint')
                .select('asset_video_fingerprint.assetId')
                .whereRef('asset_video_fingerprint.assetId', '=', 'asset.id'),
            ),
          ),
        ),
      );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForVideoDuplicateFrameJob(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_video', 'asset_video.assetId', 'asset.id')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select(['asset.id', 'asset.ownerId', 'asset.originalPath', effectiveVisibility('asset').as('visibility')])
      .select((eb) => withVideoStream(eb).$notNull().as('videoStream'))
      .select((eb) => withVideoFormat(eb).$notNull().as('format'))
      .where('asset.id', '=', id)
      .where('asset.type', '=', sql.lit(AssetType.Video))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [], stream: true })
  streamForEncodeClip(force?: boolean) {
    return this.selectionForEncodeClip(force).stream();
  }

  selectionForEncodeClip(force?: boolean) {
    return this.assetsWithPreviews()
      .select(['asset.id'])
      .$if(!force, (qb) =>
        qb
          .where((eb) => eb.not((eb) => eb.exists(eb.selectFrom('smart_search').whereRef('assetId', '=', 'asset.id'))))
          .where(sql<boolean>`NOT ${waitsForSourceEmbedding}`),
      )
      .$if(Boolean(force), (qb) => qb.where(notAPartnerCopy));
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForClipEncoding(id: string) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.visibility', 'asset.ownerId'])
      .select((eb) => withFiles(eb, AssetFileType.Preview))
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForDetectFacesJob(id: string) {
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .select(['asset.id', 'asset.visibility', 'asset.checksum'])
      .select(faceFolderExcluded().as('isFaceFolderExcluded'))
      .$call(withExifInner)
      .select((eb) => withFaces(eb, true, true))
      .select((eb) => withFiles(eb, AssetFileType.Preview, false))
      .select(withEdits)
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  async getOwnerId(id: string): Promise<string | undefined> {
    const row = await this.db.selectFrom('asset').select('asset.ownerId').where('asset.id', '=', id).executeTakeFirst();
    return row?.ownerId;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForOcr(id: string) {
    return this.db
      .selectFrom('asset')
      .select((eb) => [
        'asset.visibility',
        withFilePath(eb, AssetFileType.Preview).as('previewFile'),
        isPrintBack('asset').as('isPrintBack'),
      ])
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForImageEnrichment(id: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select((eb) => [
        'asset.id',
        'asset.ownerId',
        'asset.type',
        'asset.status',
        'asset.deletedAt',
        'asset.visibility',
        'asset_exif.description',
        withFilePath(eb, AssetFileType.Preview).as('previewFile'),
      ])
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  // ==========================================================================
  // Best Photos Scoring Queries
  // ==========================================================================

  @GenerateSql({
    params: [{ force: false, ready: { search: true, faces: true, text: true }, limit: 1000 }],
    stream: true,
  })
  streamForBestPhotosScoring(options: BestPhotosSelection) {
    return this.selectionForBestPhotosScoring(options).stream();
  }

  selectionForBestPhotosScoring(options: BestPhotosSelection) {
    return this.db
      .selectFrom('asset')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .select(['asset.id'])
      .where('asset.type', 'in', [sql.lit(AssetType.Image), sql.lit(AssetType.Video)])
      .where('asset.status', '=', sql.lit(AssetStatus.Active))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', BACKGROUND_VISIBLE_STATES)
      .where((eb) => hasAssetFileOfType(eb, AssetFileType.Preview))
      .where(
        sql<boolean>`not exists (
            select from user_metadata
            where user_metadata."userId" = asset."ownerId"
              and user_metadata.key = ${sql.lit(UserMetadataKey.Preferences)}
              and user_metadata.value -> 'bestPhotos' ->> 'enabled' = 'false'
          )`,
      )
      .$if(!options.force, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_best_photo_score')
                .whereRef('asset_best_photo_score.assetId', '=', 'asset.id')
                .where('asset_best_photo_score.scoreVersion', '>=', BEST_PHOTO_SCORE_VERSION),
            ),
          ),
        ),
      )
      .$if(Boolean(options.ready?.search), (qb) =>
        qb.where((eb) =>
          bestPhotosWaitOrStale(
            eb,
            eb.exists(eb.selectFrom('smart_search').whereRef('smart_search.assetId', '=', 'asset.id')),
          ),
        ),
      )
      .$if(Boolean(options.ready?.faces), (qb) =>
        qb.where((eb) =>
          bestPhotosWaitOrStale(
            eb,
            eb.exists(
              eb
                .selectFrom('asset_job_status')
                .whereRef('asset_job_status.assetId', '=', 'asset.id')
                .where('asset_job_status.facesRecognizedAt', 'is not', null),
            ),
          ),
        ),
      )
      .$if(Boolean(options.ready?.faces), (qb) =>
        qb.where((eb) =>
          bestPhotosWaitOrStale(
            eb,
            sql<boolean>`not exists (
                select 1 from job
                where job.queue = ${sql.lit(QueueName.FaceDetection)} and job.name = ${sql.lit(JobName.FaceEyeScore)}
                  and job.state in ('pending', 'waiting', 'active')
                  and lower(job.data->>'id') collate "C" = asset.id::text
                offset 0
              )`,
          ),
        ),
      )
      .$if(Boolean(options.ready?.text), (qb) =>
        qb.where((eb) =>
          bestPhotosWaitOrStale(
            eb,
            eb.exists(
              eb
                .selectFrom('asset_job_status')
                .whereRef('asset_job_status.assetId', '=', 'asset.id')
                .where('asset_job_status.ocrAt', 'is not', null),
            ),
          ),
        ),
      )
      .$if(Boolean(options.ready), (qb) =>
        qb.where(
          sql<boolean>`not exists (
              select 1 from job
              where job.queue = any(${BEST_PHOTOS_INCOMING.queues}::text[])
                and job.name = any(${BEST_PHOTOS_INCOMING.names}::text[])
                and job.state in ('pending', 'waiting', 'active') and job."dependencyReason" is null
                and lower(job.data->>'id') collate "C" = asset.id::text
              offset 0
            )`,
        ),
      )
      .$if(options.after !== undefined, (qb) => qb.where('asset.id', '>', options.after!))
      .$if(options.limit !== undefined, (qb) => qb.orderBy('asset.id').limit(options.limit!));
  }

  @GenerateSql({ params: ['ViT-B-32__openai'] })
  async countBestPhotosWithoutLearnedScore(modelName: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('asset_best_photo_score')
      .innerJoin('asset', 'asset.id', 'asset_best_photo_score.assetId')
      .innerJoin('smart_search', 'smart_search.assetId', 'asset_best_photo_score.assetId')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.deletedAt', 'is', null)
      .where(sql<string>`"asset_best_photo_score"."metadata"->>'aestheticModel'`, 'is distinct from', modelName)
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForBestPhotoScoring(id: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .where(libraryScopePredicate(LibraryScope.Personal))
      .select((eb) => [
        'asset.id',
        'asset.ownerId',
        'asset.type',
        'asset.status',
        'asset.deletedAt',
        'asset.visibility',
        'asset.originalFileName',
        'asset.width',
        'asset.height',
        'asset.isFavorite',
        'asset.isEdited',
        'asset_exif.make',
        'asset_exif.model',
        'asset_exif.mediaKinds',
        'asset_exif.rating',
        withFilePath(eb, AssetFileType.Preview).as('previewFile'),
        sql<number>`(
          select count(*)::int
          from asset_face
          where asset_face."assetId" = asset.id
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
        )`.as('faceCount'),
        sql<number>`(
          select count(*)::int
          from asset_face
          where asset_face."assetId" = asset.id
            and asset_face."deletedAt" is null
            and asset_face."isVisible" is true
            and asset_face."imageWidth" > 0
            and asset_face."imageHeight" > 0
            and ((asset_face."boundingBoxX2" - asset_face."boundingBoxX1")::double precision
              * (asset_face."boundingBoxY2" - asset_face."boundingBoxY1")::double precision)
              >= 0.012 * asset_face."imageWidth"::double precision * asset_face."imageHeight"::double precision
        )`.as('prominentFaceCount'),
        minEyeMetricSubquery('eyesOpen').as('minEyesOpen'),
        minEyeMetricSubquery('eyeSharpness').as('minEyeSharpness'),
        sql<number>`(
          select count(*)::int
          from asset_ocr
          where asset_ocr."assetId" = asset.id
            and asset_ocr."isVisible" is true
            and asset_ocr."textScore" >= 0.5
        )`.as('ocrBoxCount'),
        sql<number>`(
          select coalesce(sum(length(trim(asset_ocr.text))), 0)::int
          from asset_ocr
          where asset_ocr."assetId" = asset.id
            and asset_ocr."isVisible" is true
            and asset_ocr."textScore" >= 0.5
        )`.as('ocrCharCount'),
        eb
          .selectFrom('smart_search')
          .select('smart_search.embedding')
          .whereRef('smart_search.assetId', '=', 'asset.id')
          .as('embedding'),
        eb
          .exists(
            eb
              .selectFrom('asset_best_photo_score')
              .whereRef('asset_best_photo_score.assetId', '=', 'asset.id')
              .where('asset_best_photo_score.scoreVersion', '>=', BEST_PHOTO_SCORE_VERSION),
          )
          .as('scored'),
      ])
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  // ==========================================================================
  // Sync, Deletion, Video Conversion, Metadata & Storage Template Jobs
  // ==========================================================================

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getForSyncAssets(ids: string[]) {
    return this.db
      .selectFrom('asset')
      .select([
        'asset.id',
        'asset.isOffline',
        'asset.libraryId',
        'asset.originalPath',
        'asset.status',
        'asset.fileModifiedAt',
      ])
      .where('asset.id', '=', anyUuid(ids))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForAssetDeletion(id: string) {
    return this.db
      .selectFrom('asset')
      .select([
        'asset.id',
        'asset.type',
        'asset.visibility',
        'asset.libraryId',
        'asset.ownerId',
        'asset.livePhotoVideoId',
        'asset.originalPath',
        'asset.physicalOriginalFileId',
        'asset.checksum',
        'asset.originalFileName',
        'asset.isOffline',
        'asset.deletedAt',
      ])
      .$call(withExif)
      .select(withFiles)
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('stack')
            .whereRef('stack.id', '=', 'asset.stackId')
            .select((eb) => [
              'stack.id',
              'stack.primaryAssetId',
              jsonArrayFrom(
                eb
                  .selectFrom('asset as stack_asset')
                  .select(['stack_asset.id'])
                  .whereRef('stack_asset.stackId', '=', 'stack.id')
                  .whereRef('stack_asset.id', '!=', 'stack.primaryAssetId')
                  .where('stack_asset.visibility', '=', sql.val(AssetVisibility.Timeline))
                  .where('stack_asset.status', '!=', sql.val(AssetStatus.Deleted)),
              ).as('assets'),
            ])
            .as('stack_result'),
        (join) => join.onTrue(),
      )
      .select((eb) =>
        eb.fn
          .toJson(eb.table('stack_result'))
          .$castTo<{ id: string; primaryAssetId: string; assets: { id: string }[] } | null>()
          .as('stack'),
      )
      .where('asset.id', '=', id)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [], stream: true })
  streamForVideoConversion(force?: boolean) {
    return this.selectionForVideoConversion(force).stream();
  }

  selectionForVideoConversion(force?: boolean, videoPolicy?: string) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id'])
      .where('asset.type', '=', sql.lit(AssetType.Video))
      .where(convertsOwnVideo)
      .$if(!force, (qb) =>
        qb
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('asset_file')
                  .select('asset_file.id')
                  .whereRef('asset_file.assetId', '=', 'asset.id')
                  .where('asset_file.type', '=', sql.lit(AssetFileType.EncodedVideo)),
              ),
            ),
          )
          .where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden))
          .where(pictureNotGivenUp),
      )
      .$if(!force && Boolean(videoPolicy), (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_job_status')
                .select('asset_job_status.assetId')
                .whereRef('asset_job_status.assetId', '=', 'asset.id')
                .where(
                  sql<boolean>`"asset_job_status"."transcodeSkippedFor" = (encode(asset.checksum, 'hex') || ':' || ${videoPolicy})`,
                ),
            ),
          ),
        ),
      )
      .where('asset.deletedAt', 'is', null);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForVideoConversion(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .innerJoin('asset_video', 'asset_video.assetId', 'asset.id')
      .leftJoin('asset_audio', 'asset_audio.assetId', 'asset.id')
      .select(['asset.id', 'asset.ownerId', 'asset.originalPath', 'asset.checksum'])
      .select(['asset_exif.projectionType', 'asset_exif.make', 'asset_exif.model'])
      .select(withFiles)
      .select((eb) => withAudioStream(eb).as('audioStream'))
      .select((eb) => withVideoStream(eb).$notNull().as('videoStream'))
      .select((eb) => withVideoFormat(eb).$notNull().as('format'))
      .where('asset.id', '=', id)
      .where('asset.type', '=', sql.lit(AssetType.Video))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [], stream: true })
  streamForMetadataExtraction(force?: boolean) {
    return this.selectionForMetadataExtraction(force).stream();
  }

  selectionForMetadataExtraction(force?: boolean, encodingBackfill = false, verifyExif = false) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id'])
      .$if(!force, (qb) =>
        qb.leftJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id').where((eb) => {
          const conditions = [
            eb('asset_job_status.metadataExtractedAt', 'is', null),
            eb('asset_job_status.assetId', 'is', null),
          ];
          if (verifyExif) {
            conditions.push(
              eb.not(eb.exists(eb.selectFrom('asset_exif').select('assetId').whereRef('assetId', '=', 'asset.id'))),
            );
          }
          if (encodingBackfill) {
            const excludedExts = Object.keys({ ...mimeTypes.raw, ...mimeTypes.design }).map((extension) =>
              sql.lit(`%${extension}`),
            );
            conditions.push(
              eb.and([
                eb('asset.type', '=', sql.lit(AssetType.Image)),
                sql<boolean>`lower(asset."originalFileName") not like all(array[${sql.join(excludedExts)}]::text[])`,
                eb.or([
                  eb.not(
                    eb.exists(
                      eb
                        .selectFrom('asset_exif')
                        .whereRef('assetId', '=', 'asset.id')
                        .where('imageEncoding', 'is not', null),
                    ),
                  ),
                  appleGainMapUnreadByOlderDecoder,
                ]),
              ]),
            );
          }
          return eb.or(conditions);
        }),
      )
      .where('asset.deletedAt', 'is', null);
  }

  /** FL-2502: how far the pass has come that fills in camera details an older scan left out. */
  getCameraDetailsPass() {
    return cameraDetailsPass(this.db);
  }

  startCameraDetailsPass() {
    return startCameraDetailsPass(this.db);
  }

  getCameraDetailsSlice(options: { since: string; afterId: string | null; retries: boolean; limit: number }) {
    return cameraDetailsSlice(this.db, options);
  }

  hasCameraDetailsRetries(since: string) {
    return hasCameraDetailsRetries(this.db, since);
  }

  saveCameraDetails(reads: CameraDetailsRead[], progress?: Pick<CameraDetailsPass, 'afterId' | 'done'>) {
    return saveCameraDetails(this.db, reads, progress);
  }

  private storageTemplateAssetQuery() {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.type',
        'asset.checksum',
        'asset.originalPath',
        'asset.libraryPath',
        'asset.physicalOriginalFileId',
        'asset.isExternal',
        'asset.visibility',
        'asset.originalFileName',
        'asset.livePhotoVideoId',
        'asset.fileCreatedAt',
        'asset_exif.timeZone',
        'asset_exif.fileSizeInByte',
        'asset_exif.make',
        'asset_exif.model',
        'asset_exif.lensModel',
      ])
      .select((eb) => withFiles(eb, AssetFileType.Sidecar))
      .where('asset.deletedAt', 'is', null);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForStorageTemplateJob(id: string, options?: { includeHidden?: boolean }) {
    return this.storageTemplateAssetQuery()
      .where('asset.id', '=', id)
      .$if(!options?.includeHidden, (qb) => qb.where('asset.visibility', '!=', AssetVisibility.Hidden))
      .executeTakeFirst();
  }

  /** Where the original and its sidecar are now, read under the asset's sidecar lock just before a move. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getStorageTemplatePaths(id: string, kysely: Kysely<DB> = this.db) {
    return kysely
      .selectFrom('asset')
      .select(['asset.originalPath'])
      .select((eb) => withFiles(eb, AssetFileType.Sidecar))
      .where('asset.id', '=', id)
      .where('asset.deletedAt', 'is', null)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [], stream: true })
  streamForStorageTemplateJob() {
    return this.storageTemplateAssetQuery().where('asset.visibility', '!=', AssetVisibility.Hidden).stream();
  }

  @GenerateSql({ params: [DummyValue.DATE], stream: true })
  streamForDeletedJob(trashedBefore: Date) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'isOffline'])
      .where('asset.deletedAt', '<=', trashedBefore)
      .where((eb) =>
        eb.or([eb('asset.isOffline', '=', sql.lit(false)), eb('asset.status', '!=', sql.lit(AssetStatus.Active))]),
      )
      .stream();
  }

  @GenerateSql({ params: [], stream: true })
  streamForSidecar(force?: boolean) {
    return this.selectionForSidecar(force).stream();
  }

  selectionForSidecar(force?: boolean) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id'])
      .where('asset.status', '!=', sql.lit(AssetStatus.Deleted))
      .$if(!force, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_file')
                .select('asset_file.id')
                .whereRef('asset_file.assetId', '=', 'asset.id')
                .where('asset_file.type', '=', AssetFileType.Sidecar),
            ),
          ),
        ),
      );
  }

  @GenerateSql({ params: [], stream: true })
  streamForDetectFacesJob(force?: boolean) {
    return this.selectionForDetectFacesJob(force).stream();
  }

  selectionForDetectFacesJob(force?: boolean) {
    return this.assetsWithPreviews(true)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where(sql<boolean>`not ${faceFolderExcluded()}`)
      .$if(force === false, (qb) =>
        qb.where('job_status.facesRecognizedAt', 'is', null).where(sql<boolean>`NOT ${waitsForSourceFaces}`),
      )
      .$if(force === true, (qb) => qb.where(sql<boolean>`NOT ${followsSourceFaces}`))
      .select(['asset.id'])
      .orderBy('asset.fileCreatedAt', 'desc');
  }

  selectionForFaceFolderDetection(ownerId: string, pathPrefix: string) {
    return this.selectionForDetectFacesJob()
      .clearOrderBy()
      .where('asset.ownerId', '=', ownerId)
      .where(inFaceFolder(pathPrefix));
  }

  selectionForFaceEyeScores({ force, inShoot, version }: { force?: boolean; inShoot: boolean; version: number }) {
    const inAShoot = sql<boolean>`exists (
      select 1 from album_asset
      join album on album.id = album_asset."albumId" and album."deletedAt" is null
      join photography_workflow workflow on workflow."albumId" = album.id
      where album_asset."assetId" = asset.id
    )`;
    return this.assetsWithPreviews(true)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_face')
            .whereRef('asset_face.assetId', '=', 'asset.id')
            .where('asset_face.deletedAt', 'is', null)
            .$if(!force, (qb) =>
              qb.where((eb) =>
                eb.or([eb('asset_face.eyeScoreVersion', 'is', null), eb('asset_face.eyeScoreVersion', '<', version)]),
              ),
            ),
        ),
      )
      .where(
        sql<boolean>`not exists (
          select 1 from job
          where job.queue = ${QueueName.FaceDetection}
            and job.name = ${JobName.FaceEyeScore}
            and job.state in ('pending', 'waiting', 'active')
            and lower(job.data->>'id') collate "C" = asset.id::text
          offset 0
        )`,
      )
      .where(inShoot ? inAShoot : sql<boolean>`not ${inAShoot}`)
      .select(['asset.id']);
  }

  async hasFacesToDetect(ownerId: string): Promise<boolean> {
    const row = await this.selectionForDetectFacesJob(false)
      .clearOrderBy()
      .where('asset.ownerId', '=', ownerId)
      .where(sql<boolean>`asset.status = 'active' and not asset."isOffline"`)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  @GenerateSql({ params: [], stream: true })
  streamForOcrJob(force?: boolean) {
    return this.selectionForOcrJob(force).stream();
  }

  selectionForOcrJob(force?: boolean) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id'])
      .$if(!force, (qb) =>
        qb
          .innerJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id')
          .where('asset_job_status.ocrAt', 'is', null),
      )
      .where('asset.deletedAt', 'is', null)
      .where('asset.type', '!=', sql.lit(AssetType.Other))
      .where((eb) => eb.or([eb('asset.visibility', '!=', AssetVisibility.Hidden), isPrintBack('asset')]));
  }

  // ==========================================================================
  // Image Enrichment, Smart Albums, Pets & Feature Progress
  // ==========================================================================

  private selectionForImageEnrichmentTask(force: boolean | undefined, task: 'description' | 'nsfwDetection') {
    return this.assetsWithPreviews()
      .select(['asset.id'])
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.visibility', 'in', BACKGROUND_VISIBLE_STATES)
      .$if(!force, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_metadata')
                .select('asset_metadata.assetId')
                .whereRef('asset_metadata.assetId', '=', 'asset.id')
                .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
                .where(sql<string>`asset_metadata.value -> ${task} ->> 'status'`, '=', 'success'),
            ),
          ),
        ),
      )
      .orderBy('asset.fileCreatedAt', 'desc');
  }

  @GenerateSql({ params: [], stream: true })
  streamForImageDescriptionJob(force?: boolean) {
    return this.selectionForImageDescriptionJob(force).stream();
  }

  async countPhotosWithoutDescription(limit: number): Promise<number> {
    const { count } = await this.db
      .selectFrom(
        this.selectionForImageDescriptionJob(false)
          .clearOrderBy()
          .where('asset.type', '=', sql.lit(AssetType.Image))
          .limit(limit)
          .as('waiting'),
      )
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  selectionForImageDescriptionJob(force?: boolean, ownerIds?: readonly string[]) {
    return this.assetsWithPreviews()
      .select(['asset.id'])
      .where('asset.visibility', 'in', BACKGROUND_VISIBLE_STATES)
      .where('asset.type', 'in', [sql.lit(AssetType.Image), sql.lit(AssetType.Video)])
      .where(force ? notAPartnerCopy : sql<boolean>`NOT ${waitsForSourceDescription}`)
      .$if(Boolean(ownerIds?.length), (qb) => qb.where('asset.ownerId', 'in', [...ownerIds!]))
      .$if(!force, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_metadata')
                .select('asset_metadata.assetId')
                .whereRef('asset_metadata.assetId', '=', 'asset.id')
                .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
                .where(sql<string>`asset_metadata.value -> 'description' ->> 'status'`, '=', 'success'),
            ),
          ),
        ),
      )
      .orderBy('asset.fileCreatedAt', 'desc');
  }

  selectionForSmartAlbumReevaluation() {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_metadata', (join) =>
        join
          .onRef('asset_metadata.assetId', '=', 'asset.id')
          .on('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment),
      )
      .select([
        'asset.id',
        'asset.ownerId',
        sql<string[]>`COALESCE(asset_metadata.value -> 'description' -> 'result' -> 'tags', '[]'::jsonb)`.as('tags'),
      ])
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', BACKGROUND_VISIBLE_STATES)
      .where((eb) => hasAssetFileOfType(eb, AssetFileType.Preview))
      .where(sql<string>`asset_metadata.value -> 'description' ->> 'status'`, '=', 'success');
  }

  async hasPetRecognitionWork(ownerId: string, assetId: string): Promise<boolean> {
    const { rows } = await sql<{ needed: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1
          FROM public.pet p
          INNER JOIN public.pet_observation o ON o."petId" = p.id
          WHERE p."ownerId" = ${ownerId}::uuid
            AND p."isHidden" = false
            AND o.state = ${PetObservationState.Confirmed}
        )
        OR EXISTS (
          SELECT 1
          FROM public.pet_detection d
          WHERE d."assetId" = ${assetId}::uuid
        )
      ) AS needed
    `.execute(this.db);
    return rows[0]?.needed ?? false;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getForSmartAlbumReevaluation(id: string) {
    return this.selectionForSmartAlbumReevaluation().where('asset.id', '=', asUuid(id)).executeTakeFirst();
  }

  @GenerateSql({ params: [], stream: true })
  streamForNsfwDetectionJob(force?: boolean) {
    return this.selectionForNsfwDetectionJob(force).stream();
  }

  selectionForNsfwDetectionJob(force?: boolean) {
    return this.selectionForImageEnrichmentTask(force, 'nsfwDetection');
  }

  async countFeatureProgress(): Promise<Record<'search' | 'faces' | 'text' | 'captions' | 'locked', [number, number]>> {
    const enrichment = (task: string) => sql<boolean>`EXISTS (
      SELECT 1 FROM public.asset_metadata m
      WHERE m."assetId" = a.id AND m.key = ${AssetMetadataKey.MlEnrichment} AND m.value -> ${task} ->> 'status' = 'success'
    )`;
    const { rows } = await sql<Record<string, number>>`
      SELECT
        count(*)::int AS "all",
        count(*) FILTER (WHERE a.type = ${AssetType.Image})::int AS "photos",
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.smart_search s WHERE s."assetId" = a.id))::int AS "search",
        count(*) FILTER (WHERE j."facesRecognizedAt" IS NOT NULL)::int AS "faces",
        count(*) FILTER (WHERE a.type = ${AssetType.Image} AND j."ocrAt" IS NOT NULL)::int AS "text",
        count(*) FILTER (WHERE ${enrichment('description')})::int AS "captions",
        count(*) FILTER (WHERE a.type = ${AssetType.Image} AND ${enrichment('nsfwDetection')})::int AS "locked"
      FROM public.asset a
      JOIN public.asset_job_status j ON j."assetId" = a.id
      WHERE a."deletedAt" IS NULL
        AND a.visibility IN (${AssetVisibility.Archive}, ${AssetVisibility.Timeline})
        AND a.type IN (${AssetType.Image}, ${AssetType.Video})
        AND NOT EXISTS (
          SELECT 1 FROM public.asset_origin origin JOIN public.asset source ON source.id = origin."sourceAssetId"
          WHERE origin."assetId" = a.id AND source."deletedAt" IS NULL AND source.status = ${AssetStatus.Active}
        )
        AND (
          EXISTS (SELECT 1 FROM public.asset_file f WHERE f."assetId" = a.id AND f.type = ${AssetFileType.Preview})
          OR EXISTS (SELECT 1 FROM public.library l WHERE l.id = a."libraryId" AND l."thumbnailMode" = ${LibraryThumbnailMode.OnDemand})
        )`.execute(this.db);
    const row = rows[0];
    return {
      search: [row.search, row.all],
      faces: [row.faces, row.all],
      text: [row.text, row.photos],
      captions: [row.captions, row.all],
      locked: [row.locked, row.photos],
    };
  }

  async countMediaCopies(): Promise<{
    photos: number;
    withoutPreview: number;
    videos: number;
    withCopy: number;
    videoMs: number;
    copyMs: number;
    copyBytes: number;
    unsizedCopies: number;
  }> {
    const { rows } = await sql<{
      photos: number;
      withoutPreview: number;
      videos: number;
      withCopy: number;
      videoMs: number;
      copyMs: number;
      copyBytes: number;
      unsizedCopies: number;
    }>`
      SELECT
        count(*) FILTER (WHERE a.type = ${AssetType.Image})::int AS photos,
        count(*) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM public.asset_file f WHERE f."assetId" = a.id AND f.type = ${AssetFileType.Preview}
        ))::int AS "withoutPreview",
        count(*) FILTER (WHERE a.type = ${AssetType.Video})::int AS videos,
        count(*) FILTER (WHERE a.type = ${AssetType.Video} AND EXISTS (
          SELECT 1 FROM public.asset_file f WHERE f."assetId" = a.id AND f.type = ${AssetFileType.EncodedVideo}
        ))::int AS "withCopy",
        coalesce(sum(a.duration) FILTER (WHERE a.type = ${AssetType.Video}), 0)::float8 AS "videoMs",
        coalesce(sum(a.duration) FILTER (WHERE a.type = ${AssetType.Video} AND EXISTS (
          SELECT 1 FROM public.asset_file f WHERE f."assetId" = a.id AND f.type = ${AssetFileType.EncodedVideo}
        )), 0)::float8 AS "copyMs",
        (SELECT coalesce(sum(p."sizeInBytes"), 0)::float8 FROM public.physical_file p WHERE p.id IN (
          SELECT f."physicalFileId" FROM public.asset_file f JOIN public.asset c ON c.id = f."assetId"
          WHERE f.type = ${AssetFileType.EncodedVideo} AND c."deletedAt" IS NULL
            AND c.visibility != ${AssetVisibility.Hidden}
        )) AS "copyBytes",
        (SELECT count(*) FROM public.asset_file f JOIN public.asset c ON c.id = f."assetId"
          WHERE f.type = ${AssetFileType.EncodedVideo} AND c."deletedAt" IS NULL
            AND c.visibility != ${AssetVisibility.Hidden} AND f."physicalFileId" IS NULL
        )::int AS "unsizedCopies"
      FROM public.asset a
      WHERE a."deletedAt" IS NULL AND a.visibility != ${AssetVisibility.Hidden}
        AND a.type IN (${AssetType.Image}, ${AssetType.Video})`.execute(this.db);
    return rows[0];
  }

  @GenerateSql({ params: [DummyValue.DATE], stream: true })
  streamForMigrationJob() {
    return this.db.selectFrom('asset').select(['id']).where('asset.deletedAt', 'is', null).stream();
  }
}
