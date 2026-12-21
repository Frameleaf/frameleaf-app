import { type ExpressionBuilder, type RawBuilder, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  MediaHealthCategory,
  QueueName,
} from 'src/enum.js';
import {
  APPLE_GAIN_MAP_UNREAD,
  HDR_INSPECTION_STEP,
  HDR_RENDITION_STEP,
  NO_PICTURE_STEP,
  RAW_RUNG_STEP,
} from 'src/queue/processing-failure.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { faceFolderExcluded } from 'src/utils/face-folder-exclusion.js';
import { HDR_RENDITION_RENDERER_VERSION } from 'src/utils/image-rendition.js';

// ============================================================================
// Partner Origin & Derivative Delegation Predicates
// ============================================================================

/** FL-1287: edited partner copies render their own thumbnails; unedited copies share their live source's. */
export const rendersOwnThumbnails = sql<boolean>`(asset."isEdited" OR NOT EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
))`;

/** FL-1487: partner copies with a live source play their source's encoded video rather than transcoding. */
export const convertsOwnVideo = sql<boolean>`NOT EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
)`;

/** Partner copies with a live source inherit ML outputs from their source instead of running duplicate inference. */
export const notAPartnerCopy = convertsOwnVideo;

/** True when a partner copy's live source has not yet produced a successful ML description. */
export const waitsForSourceDescription = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
    AND NOT EXISTS (
      SELECT 1 FROM public.asset_metadata m
      WHERE m."assetId" = source.id AND m.key = ${sql.lit(AssetMetadataKey.MlEnrichment)}
        AND m.value -> 'description' ->> 'status' = 'success'
    )
)`;

/** True when a partner copy's live source has not yet generated a smart-search embedding. */
export const waitsForSourceEmbedding = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
    AND NOT EXISTS (SELECT 1 FROM public.smart_search WHERE smart_search."assetId" = source.id)
)`;

/** True when a partner copy follows a live, non-excluded source's face detections. */
export const followsSourceFaces = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id
    AND origin.following
    AND NOT (${sql.lit(AssetOriginField.Faces)} = ANY(origin."overriddenFields"))
    AND source."deletedAt" IS NULL
    AND source.status = ${sql.lit(AssetStatus.Active)}
    AND NOT ${faceFolderExcluded('source')}
)`;

/** True when a partner copy follows a live, non-excluded source whose face detection has not finished yet. */
export const waitsForSourceFaces = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  LEFT JOIN asset_job_status source_status ON source_status."assetId" = source.id
  WHERE origin."assetId" = asset.id
    AND origin.following
    AND NOT (${sql.lit(AssetOriginField.Faces)} = ANY(origin."overriddenFields"))
    AND source."deletedAt" IS NULL
    AND source.status = ${sql.lit(AssetStatus.Active)}
    AND NOT ${faceFolderExcluded('source')}
    AND source_status."facesRecognizedAt" IS NULL
)`;

/** FL-1287: partner copy holding legacy separate thumbnail/preview paths while its live source has its own. */
export const keepsOwnCopyThumbnails = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  JOIN asset_file source_file ON source_file."assetId" = source.id AND source_file."isEdited" = false
    AND source_file.type IN (${sql.lit(AssetFileType.Thumbnail)}, ${sql.lit(AssetFileType.Preview)})
  JOIN asset_file copy_file ON copy_file."assetId" = asset.id AND copy_file."isEdited" = false
    AND copy_file.type = source_file.type
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
    AND copy_file.path <> source_file.path
)`;

/** True when a partner copy's live source has not yet produced an unedited preview. */
export const waitsForSourceThumbnails = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
    AND NOT EXISTS (
      SELECT 1 FROM public.asset_file f
      WHERE f."assetId" = source.id AND f.type = ${sql.lit(AssetFileType.Preview)} AND f."isEdited" = false
    )
)`;

/** True when a partner copy's live source has not yet produced a video duplicate fingerprint. */
export const waitsForSourceFingerprint = sql<boolean>`EXISTS (
  SELECT 1 FROM public.asset_origin origin
  JOIN asset source ON source.id = origin."sourceAssetId"
  WHERE origin."assetId" = asset.id AND source."deletedAt" IS NULL AND source.status = ${sql.lit(AssetStatus.Active)}
    AND NOT EXISTS (SELECT 1 FROM public.asset_video_fingerprint fp WHERE fp."assetId" = source.id)
)`;

// ============================================================================
// Health, Processing Failure & HDR Eligibility Predicates
// ============================================================================

/** FL-1337: excludes assets with an open Library Care health issue or active MediaHealthFixAsset job. */
export const notInLibraryCare = sql<boolean>`not exists (
    select 1 from public.asset_health health
    where health."assetId" = asset.id and health."resolvedAt" is null and health."dismissedAt" is null
  ) and not exists (
    select 1 from job
    where job.queue = ${QueueName.MediaHealth} and job.name = ${JobName.MediaHealthFixAsset}
      and job.state in ('pending', 'waiting', 'active') and lower(job.data->>'id') collate "C" = asset.id::text
    offset 0
  )`;

/** FL-1347: excludes assets with an open Missing-file Library Care finding. */
export const originalNotMissing = sql<boolean>`not exists (
    select 1 from public.asset_health health
    where health."assetId" = asset.id and health.category = ${sql.lit(MediaHealthCategory.Missing)}
      and health."resolvedAt" is null and health."dismissedAt" is null
  )`;

/** FL-1355: excludes RAW originals already recorded on a fallback rung until retried or decoder updates. */
export const rawSensorNotGivenUp = sql<boolean>`not exists (
    select 1 from public.asset_processing_failure rung
    where rung."assetId" = asset.id and rung.step = ${sql.lit(RAW_RUNG_STEP)}
  )`;

/** Excludes originals recorded as having no picture for their current checksum. */
export const pictureNotGivenUp = sql<boolean>`not exists (
    select 1 from public.asset_processing_failure none
    where none."assetId" = asset.id and none.step = ${sql.lit(NO_PICTURE_STEP)}
      and none."lastError" = encode(asset.checksum, 'hex')
  )`;

/** Matches Apple gain-map assets unread by an older decoder that have not been re-inspected at current checksum. */
export const appleGainMapUnreadByOlderDecoder = sql<boolean>`exists (
    select 1 from public.asset_exif exif
    where exif."assetId" = asset.id and exif."imageEncoding"->>'fallbackReason' = ${sql.lit(APPLE_GAIN_MAP_UNREAD)}
  ) and not exists (
    select 1 from public.asset_processing_failure seen
    where seen."assetId" = asset.id and seen.step = ${sql.lit(HDR_INSPECTION_STEP)}
      and seen."lastError" = encode(asset.checksum, 'hex')
  )`;

/** Excludes originals whose HDR renditions failed at the current checksum and renderer version. */
export const hdrRenditionNotGivenUp = sql<boolean>`not exists (
    select 1 from public.asset_processing_failure hdr
    where hdr."assetId" = asset.id and hdr.step = ${sql.lit(HDR_RENDITION_STEP)}
      and hdr."lastError" = encode(asset.checksum, 'hex') || ${sql.lit(':' + HDR_RENDITION_RENDERER_VERSION)}
  )`;

// ============================================================================
// Best Photos & Scoring Helper Expressions
// ============================================================================

/** FL-2056: incoming ingestion steps that Best Photos waits for before scoring an asset. */
export const BEST_PHOTOS_INCOMING = {
  queues: [QueueName.Sidecar, QueueName.MetadataExtraction, QueueName.ThumbnailGeneration],
  names: [
    JobName.SidecarCheck,
    JobName.AssetExtractMetadata,
    JobName.AssetMetadataPostprocess,
    JobName.AssetGenerateThumbnails,
  ],
};

export const bestPhotosWaitOrStale = (eb: ExpressionBuilder<DB, 'asset'>, readyExpr: any) =>
  eb.or([
    eb('asset.type', '=', sql.lit(AssetType.Video)),
    eb('asset.createdAt', '<', sql<Date>`now() - interval '7 days'`),
    readyExpr,
  ]);

export const minEyeMetricSubquery = (column: 'eyesOpen' | 'eyeSharpness'): RawBuilder<number | null> => {
  const col = sql.ref(`asset_face.${column}`);
  return sql<number | null>`coalesce(
          (
            select min(${col})::double precision
            from asset_face
            where asset_face."assetId" = asset.id
              and asset_face."deletedAt" is null
              and asset_face."isVisible" is true
              and ${col} is not null
              and asset_face."imageWidth" > 0
              and asset_face."imageHeight" > 0
              and ((asset_face."boundingBoxX2" - asset_face."boundingBoxX1")::double precision
                * (asset_face."boundingBoxY2" - asset_face."boundingBoxY1")::double precision)
                >= 0.012 * asset_face."imageWidth"::double precision * asset_face."imageHeight"::double precision
          ),
          (
            select min(${col})::double precision
            from asset_face
            where asset_face."assetId" = asset.id
              and asset_face."deletedAt" is null
              and asset_face."isVisible" is true
              and ${col} is not null
          )
        )`;
};

export const BACKGROUND_VISIBLE_STATES = [sql.lit(AssetVisibility.Archive), sql.lit(AssetVisibility.Timeline)];

export const hasAssetFileOfType = (eb: ExpressionBuilder<DB, 'asset'>, type: AssetFileType) =>
  eb.exists((qb) =>
    qb
      .selectFrom('asset_file')
      .whereRef('asset_file.assetId', '=', 'asset.id')
      .where('asset_file.type', '=', sql.lit(type)),
  );
