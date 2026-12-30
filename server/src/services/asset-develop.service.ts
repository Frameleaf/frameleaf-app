import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setInterval } from 'node:timers/promises';
import sharp from 'sharp';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { HdrHistogram } from 'src/queue/image-hdr-histogram.js';
import type { BatchReturnAdmission } from 'src/repositories/develop-batch.repository.js';
import type { JobOf, RawImageInfo } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  ASSET_DEVELOP_RECIPE_VERSION,
  AssetDevelopArtifactKind,
  AssetDevelopArtifactResponseDto,
  AssetDevelopArtifactUploadDto,
  AssetDevelopCleanupMethod,
  AssetDevelopFileKind,
  AssetDevelopFillGenerateDto,
  AssetDevelopPreviewDto,
  type AssetDevelopRecipe,
  AssetDevelopResponseDto,
  AssetDevelopRevertDto,
  AssetDevelopRevisionKind,
  AssetDevelopRevisionResponseDto,
  AssetDevelopRevisionStatus,
  AssetDevelopSaveDto,
  AssetDevelopSemanticMaskDto,
  AssetGenerativeEditCreateDto,
  AssetGenerativeEditEstimateDto,
  AssetGenerativeEditListResponseDto,
  AssetGenerativeEditResponseDto,
  AssetGenerativeSubjectDto,
  type DarktableDevelopRecipe,
  type HdrAssetDevelopRecipe,
} from 'src/dtos/asset-develop.dto.js';
import { CloudMlJobEstimateResponseDto } from 'src/dtos/cloud-ml-job.dto.js';
import { AssetDevelopImportDto, DevelopExportResponseDto } from 'src/dtos/photo-tools.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  CacheControl,
  ChecksumAlgorithm,
  Colorspace,
  FrameleafWorker,
  ImageFormat,
  JobName,
  JobStatus,
  MediaOperationKind,
  MlWorkload,
  Permission,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import { attemptOutputPath, jobFailed, jobSignal, publishJobResult } from 'src/queue/context.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { assertPublicationMotionSource, assertPublicationSource } from 'src/queue/transaction.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import {
  AssetDevelopRepository,
  type AssetDevelopRevision,
  type AssetDevelopRevisionUpdate,
  type AssetGenerativeEdit,
  BatchDevelopCancelled,
} from 'src/repositories/asset-develop.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { type ArgOf, EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  CutoutUnavailableError,
  CutoutWorkerError,
  GenerativeEditUnavailableError,
  InpaintUnavailableError,
  MachineLearningRepository,
} from 'src/repositories/machine-learning.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { type DevelopExport, PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { CloudMlJobService } from 'src/services/cloud-ml-job.service.js';
import { ContentCredentialSigningService } from 'src/services/content-credential-signing.service.js';
import type { ContentCredentialDigitalSourceType } from 'src/utils/content-credential-signing.js';
import { checkAccess, isGranted, requireAccess } from 'src/utils/access.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { getConfig } from 'src/utils/config.js';
import {
  DARKTABLE_RENDERER_VERSION,
  NativeDevelopBusy,
  encodeNativeDevelopOutput,
  renderDarktable,
  renderDarktableHistory,
} from 'src/utils/darktable-renderer.js';
import { asDateTimeString } from 'src/utils/date.js';
import { INPAINT_HIGH_MODEL_NAME } from 'src/utils/desktop-gpu-policy.js';
import { loadDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import {
  ARTIFACT_ID,
  type DevelopBitmap,
  applyDevelopCleanup,
  cleanupOperationBox,
  developCleanupArtifacts,
  developFillChange,
  developFillMask,
  developFillWindow,
  normalizeStrokes,
} from 'src/utils/develop-cleanup.js';
import {
  assertRenderableDevelopRecipe,
  developEnvelope,
  hasPublishedDevelopRendition,
  renderDevelopProjection,
  renderHdrDevelopProjection,
} from 'src/utils/develop-envelope.js';
import { hdrRecipeFor } from 'src/utils/develop-hdr-upgrade.js';
import { NATIVE_HISTORY_RENDERER_VERSION, nativeHistoryForRecipe } from 'src/utils/develop-import/native-history.js';
import {
  DEVELOP_RENDERER_VERSION,
  applyDevelopMasks,
  applyDevelopTone,
  defaultDevelopRecipe,
  developMaskArtifacts,
  developRenderArtifacts,
  developRendererVersion,
  effectiveDevelop,
  isIdentityDevelop,
  maskMappingFor,
  planDevelopDetail,
  planDevelopGeometry,
} from 'src/utils/develop-recipe.js';
import { EditOperationRun, EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { EditOperationEdit } from 'src/utils/edit-operation.js';
import { FileDownloadResponse, lockedViewerOf } from 'src/utils/file.js';
import {
  GENERATIVE_SOFTWARE,
  cloudInstruction,
  generativeLabel,
  prepareCloudGenerative,
} from 'src/utils/generative-edit.js';
import {
  assertPlainCopyPossible,
  hashPlainFile,
  isLockedKeyUnavailable,
  isLockedPath,
  makeWorkDir,
  withPlainCopy,
} from 'src/utils/locked-read.js';
import { queueLockedSealFor } from 'src/utils/locked-seal-queue.js';
import {
  DEVELOP_RENDER_LEASE_MS,
  MEDIA_OPERATION_AUTO_RETRIES,
  MEDIA_OPERATION_AUTO_RETRY_DELAY_MS,
} from 'src/utils/media-operation.js';
import { getKeyframeCommand } from 'src/utils/media.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { homeMlDestinationId, selectMlDestination } from 'src/utils/ml-destination.js';
import { renderRawWithLibRaw } from 'src/utils/raw-renderer.js';
import { getOutputDimensions } from 'src/utils/transform.js';

/** The edited master keeps the source resolution and is encoded well above the playback previews. */
const MASTER_MIN_QUALITY = 92;

/** Largest developed file accepted back from another application (FL-64). */
export const DEVELOP_IMPORT_MAX_BYTES = 2 * 1024 ** 3;

/** Finished formats a developed file may come back in. RAW is what goes out, never what comes back. */
export const DEVELOP_IMPORT_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp', '.heic', '.heif']);

/**
 * FL-233: develop artifact bounds. A mask covers the whole original, so it is never larger than the
 * original (nor than `MASK_MAX_SIDE` when the original's size is unknown); a fill covers one Clean Up
 * area. A photo keeps at most `DEVELOP_ARTIFACT_PER_ASSET` artifacts (the repository holds that
 * limit, with the insert); one no saved version references is released after `UNREFERENCED_GRACE_MS`.
 */
export const DEVELOP_ARTIFACT_MAX_BYTES = 64 * 1024 ** 2;
export const DEVELOP_ARTIFACT_MASK_MAX_SIDE = 8192;
export const DEVELOP_ARTIFACT_FILL_MAX_SIDE = 4096;
export const DEVELOP_ARTIFACT_FILL_MAX_PIXELS = 16_000_000;
export const DEVELOP_ARTIFACT_UNREFERENCED_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * FL-233: where a develop artifact of an asset is kept: beside its rendered versions, named by the
 * asset and the SHA-256 of the stored PNG (never a path a client chose).
 */
export const developArtifactPath = (asset: { id: string; ownerId: string }, artifactId: string) => {
  if (!ARTIFACT_ID.test(artifactId)) {
    throw new BadRequestException('Invalid develop artifact');
  }
  return path.join(
    StorageCore.getNestedFolder(StorageFolder.Thumbnails, asset.ownerId, asset.id),
    `${asset.id}_develop_artifact_${artifactId}.png`,
  );
};

const missingArtifact = () =>
  new BadRequestException({
    message: 'This recipe uses a develop artifact that was not uploaded for this photo',
    code: 'develop_artifact_missing',
  });

/** Where uploaded developed files wait while they are checked; never a library or upload folder. */
export const developImportStagingFolder = (ownerId: string) =>
  path.join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), 'develop-imports');

type ImportedFile = { path: string; originalname?: string; size: number };

type DevelopSource = NonNullable<Awaited<ReturnType<AssetJobRepository['getForGenerateThumbnailJob']>>>;

class DevelopRenderCancelled extends Error {
  constructor() {
    super('Develop render cancelled');
  }
}

/** The original or the imported file is no longer what the version was made from; retrying cannot help. */
class DevelopSourceChanged extends Error {}
/** FL-871: a newer attempt holds the version now; this one leaves the row to it. */
class DevelopAttemptSuperseded extends Error {}

/** FL-871: the largest picture sent to the worker. */
const GENERATIVE_MAX_EDGE = 8192;
/** FL-1903: an unsaved try nobody came back to for this long was left behind; no Generate session runs a day. */
export const GENERATIVE_TRY_GRACE_MS = 24 * 60 * 60 * 1000;
/** FL-1903: photos cleaned a pass; the rest wait for the next hour. */
const GENERATIVE_CLEANUP_BATCH = 100;
const VERSION_THUMBNAIL_BATCH = 500;
const GENERATIVE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
/** How long the high version of Remove may take in all, so the low one still answers while the person waits. */
const SHADOW_FILL_BUDGET_MS = 90_000;
const GENERATIVE_HEARTBEAT_MS = 60_000;
/** FL-945: the longest a Move in cut-out waits for the worker (a first cut-out loads the model). */
const GENERATIVE_SUBJECT_DEADLINE_MS = 3 * 60_000;

/**
 * Still-image quick edits (FL-113): recipes are saved as revisions against an asset and
 * rendered from the original into a new edited master and preview. The original file is only
 * ever read. Access uses the existing asset edit permissions, which resolve to the owner (or
 * an elevated session), the same boundary the legacy crop/rotate edits enforce.
 */
@Injectable()
export class AssetDevelopService {
  constructor(
    private logger: LoggingRepository,
    private accessRepository: AccessRepository,
    private assetRepository: AssetRepository,
    private assetJobRepository: AssetJobRepository,
    private assetDevelopRepository: AssetDevelopRepository,
    private configRepository: ConfigRepository,
    private cryptoRepository: CryptoRepository,
    private jobRepository: JobRepository,
    private mediaRepository: MediaRepository,
    private photoToolsRepository: PhotoToolsRepository,
    private storageRepository: StorageRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private mediaOperationRepository: MediaOperationRepository,
    private machineLearningRepository: MachineLearningRepository,
    private eventRepository: EventRepository,
    /** FL-906: generative edits this server cannot make are estimated and run on Frameleaf Cloud. */
    private cloudMlJobService?: CloudMlJobService,
    /** FL-945: a Move in's subject is cut out at home, by the worker Studio cut-outs use. */
    private mlDestinationRepository?: MlDestinationRepository,
    /** FL-913: signs AI-edited and generative-develop renditions with C2PA Content Credentials. */
    @Optional() private contentCredentialSigningService?: ContentCredentialSigningService,
  ) {
    this.logger.setContext(AssetDevelopService.name);
    this.editOperations = new EditOperationTracker(mediaOperationRepository, jobRepository, logger);
  }

  /** FL-43: every render of a version is a job in Activity, run under its row's claim. */
  private editOperations: EditOperationTracker;
  /** The runs in progress by revision, so a stage's progress and a cancel reach the job's row. */
  private runs = new Map<string, EditOperationRun>();

  async get(auth: AuthDto, assetId: string): Promise<AssetDevelopResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditGet, ids: [assetId] });
    return this.toResponse(assetId);
  }

  async save(auth: AuthDto, assetId: string, dto: AssetDevelopSaveDto): Promise<AssetDevelopRevisionResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    // A key-frame version (a Live Photo's motion frame) stays version 1, whether the key frame comes with this patch
    // or is inherited from the version it patches: carrying only one side to HDR would refuse the save for a
    // version mismatch.
    const inherited =
      dto.sourceRevisionId && !dto.replaceRecipe
        ? (await this.assetDevelopRepository.get(dto.sourceRevisionId))?.recipe
        : undefined;
    const keyFramed = [inherited, dto.recipe as Record<string, unknown>].some(
      (recipe) => recipe?.version === 1 && !!(recipe as Record<string, unknown>).keyFrame,
    );
    const hdrSource = !keyFramed && (await this.isHdrSource(asset, { viewerId: lockedViewerOf(auth) }));
    const recipe = hdrRecipeFor(developEnvelope(dto.recipe), hdrSource);
    if (recipe.version === 2 && recipe.sensorCanvas)
      throw new BadRequestException('The mask drawing canvas is for previews only');
    if (dto.render && [3, 4, 5, 6].includes(recipe.version))
      await this.requireHdrRenderer(renderHdrDevelopProjection(recipe));
    if (dto.render && !dto.sourceRevisionId) {
      assertRenderableDevelopRecipe(recipe);
      await this.requireArtifacts(asset, recipe, auth);
    }
    const revision = await this.assetDevelopRepository.create({
      assetId,
      ownerId: asset.ownerId,
      recipe,
      recipeVersion: recipe.version,
      sourceRevisionId: dto.sourceRevisionId,
      expectedCurrentRevisionId: dto.expectedCurrentRevisionId,
      replaceRecipe: dto.replaceRecipe,
      hdrSource,
      requireRenderable: dto.render,
      label: dto.label ?? null,
      status: AssetDevelopRevisionStatus.Saved,
    });
    if (dto.render) {
      if (dto.sourceRevisionId) await this.requireArtifacts(asset, revision.recipe, auth);
      return this.queueRender(revision, asset.originalFileName);
    }
    return this.toRevisionDto(revision);
  }

  async createImportedVersion(assetId: string, recipe: AssetDevelopRecipe, checksum: string, software: string) {
    const asset = await this.requireEditableStill(assetId);
    const envelope = hdrRecipeFor(developEnvelope(recipe), await this.isHdrSource(asset), { dropRedact: true });
    const revision = await this.assetDevelopRepository.create({
      assetId,
      ownerId: asset.ownerId,
      recipe: envelope,
      recipeVersion: envelope.version,
      importChecksum: checksum,
      requireRenderable: true,
      // darktable history replays on RAW originals only; on an HDR photo it is kept with the version, unapplied
      label:
        software === 'darktable' && envelope.version !== recipe.version
          ? 'From darktable (kept, not applied: HDR photo)'
          : `From ${software}`,
      software,
      status: AssetDevelopRevisionStatus.Saved,
    });
    if (revision.status === AssetDevelopRevisionStatus.Saved) await this.queueRender(revision, asset.originalFileName);
    return revision;
  }

  async createStyleVersion(auth: AuthDto, assetId: string, batchId: string, recipe: AssetDevelopRecipe) {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    if (asset.ownerId !== auth.user.id) throw new ForbiddenException('Photo is unavailable');
    const styled = hdrRecipeFor(recipe, await this.isHdrSource(asset, { viewerId: lockedViewerOf(auth) }));
    const revision = await this.assetDevelopRepository.create({
      assetId,
      ownerId: auth.user.id,
      styleBatchId: batchId,
      recipe: styled,
      recipeVersion: styled.version,
      requireRenderable: true,
      label: 'My style',
      status: AssetDevelopRevisionStatus.Saved,
    });
    return revision.status === AssetDevelopRevisionStatus.Saved
      ? this.queueRender(revision, asset.originalFileName)
      : this.toRevisionDto(revision);
  }

  async undoStyleBatch(auth: AuthDto, batchId: string) {
    const revisions = await this.assetDevelopRepository.getStyleBatch(auth.user.id, batchId);
    let removed = 0;
    for (const revision of revisions) {
      if (revision.isCurrent) continue;
      if ([AssetDevelopRevisionStatus.Queued, AssetDevelopRevisionStatus.Rendering].includes(revision.status)) {
        await this.cancel(auth, revision.assetId, revision.id);
      }
      const discarded = await this.assetDevelopRepository.discardStyleRevision(auth.user.id, revision);
      if (!discarded) continue;
      const files = [
        discarded.masterPath,
        discarded.previewPath,
        discarded.hdrMasterPath,
        discarded.hdrPreviewPath,
        discarded.thumbnailPath,
      ].filter((file): file is string => !!file);
      if (files.length > 0) await this.queueFileDelete([...new Set(files)]);
      removed++;
    }
    return { removed, remaining: revisions.length - removed };
  }

  async render(auth: AuthDto, assetId: string, revisionId: string): Promise<AssetDevelopRevisionResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    const revision = await this.requireRevision(assetId, revisionId);
    if (revision.kind === AssetDevelopRevisionKind.Recipe) {
      assertRenderableDevelopRecipe(revision.recipe);
      await this.requireArtifacts(asset, revision.recipe, auth);
    }
    if (
      revision.status === AssetDevelopRevisionStatus.Queued ||
      (revision.status === AssetDevelopRevisionStatus.Rendering && !(await this.failAbandonedRenders(revision.id)))
    ) {
      return this.toRevisionDto(revision);
    }
    if (revision.kind === AssetDevelopRevisionKind.External && !revision.masterPath) {
      // FL-906: Frameleaf Cloud makes this version's master; rendering it here would throw the paid edit away
      const generative = await this.assetDevelopRepository.getGenerativeEditOfRevision(revision.id);
      if (generative?.destination === 'cloud') {
        throw new ConflictException({
          message: 'Frameleaf Cloud is making this version; it is ready when the edit arrives',
          error: 'Conflict',
          statusCode: HttpStatus.CONFLICT,
          code: 'generative-cloud-pending',
        });
      }
    }
    return this.queueRender(revision, asset.originalFileName);
  }

  async cancel(auth: AuthDto, assetId: string, revisionId: string): Promise<AssetDevelopRevisionResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const revision = await this.requireRevision(assetId, revisionId);
    if (revision.status === AssetDevelopRevisionStatus.Queued) {
      // Not started: the row is finished here and the flag makes the worker skip the job when
      // it eventually dequeues it, so no render ever starts for a cancelled version.
      const updated = await this.assetDevelopRepository.update(revision.id, {
        status: AssetDevelopRevisionStatus.Cancelled,
        cancelRequested: true,
        progress: 0,
      });
      // FL-43: its job in Activity is cancelled with it.
      await this.editOperations.cancelRevision(revision.ownerId, revision.id);
      await this.releaseCancelledGenerative(revision.id);
      return this.toRevisionDto(updated ?? revision);
    }
    if (revision.status === AssetDevelopRevisionStatus.Rendering) {
      await this.assetDevelopRepository.requestCancel(revision.id);
      await this.editOperations.cancelRevision(revision.ownerId, revision.id);
      return this.toRevisionDto({ ...revision, cancelRequested: true });
    }
    return this.toRevisionDto(revision);
  }

  /**
   * Revert moves the asset back to an earlier rendered version, or to the original when no
   * revision is named. History is kept: nothing is deleted and no file is touched.
   */
  async revert(auth: AuthDto, assetId: string, dto: AssetDevelopRevertDto): Promise<AssetDevelopResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    // FL-945: with onlyIfCurrent, whether the version still exists and is rendered is decided under the lock, after
    // the current one, so a version made current elsewhere is kept whatever became of the one to put back
    if (dto.revisionId && !dto.onlyIfCurrent) {
      const revision = await this.requireRevision(assetId, dto.revisionId);
      if (revision.status !== AssetDevelopRevisionStatus.Rendered) {
        throw new BadRequestException('Only a rendered version can be made current');
      }
    }
    // FL-1903: choosing a version outright (Save in Generate) keeps it; a put-back only-if-current never does
    const result = await this.assetDevelopRepository.setCurrent(
      assetId,
      dto.revisionId ?? null,
      dto.onlyIfCurrent,
      !dto.onlyIfCurrent,
    );
    if (result === 'not-rendered') {
      throw new BadRequestException('Only a rendered version can be made current');
    }
    if (!result) {
      throw new NotFoundException('That version was removed');
    }
    // FL-945: a version made current elsewhere meanwhile stays; the answer shows which one is current
    if (result !== 'kept') {
      await this.eventRepository.emit('AssetDevelopCurrentChanged', { assetId });
    }
    return this.toResponse(assetId);
  }

  /**
   * Renders a bounded preview of a recipe straight from the original and returns the bytes.
   * Nothing is stored; the client uses it for the stage and the histogram while editing.
   */
  async preview(
    auth: AuthDto,
    assetId: string,
    dto: AssetDevelopPreviewDto,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; contentType: string; histogram?: HdrHistogram }> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditGet, ids: [assetId] });
    const found = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!found || found.type !== AssetType.Image) {
      throw new BadRequestException('Only images have develop previews');
    }
    // FL-721 (spec §8.2): a sealed original is previewed from a plain copy, for a viewer allowed its key
    return withPlainCopy(
      found.originalPath,
      (originalPath) =>
        this.previewFrom(auth, originalPath === found.originalPath ? found : { ...found, originalPath }, dto, signal),
      { viewerId: lockedViewerOf(auth) },
    );
  }

  private async previewFrom(
    auth: AuthDto,
    source: DevelopSource,
    dto: AssetDevelopPreviewDto,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; contentType: string; histogram?: HdrHistogram }> {
    const { image } = await this.getConfig();
    const recipe = assertRenderableDevelopRecipe(
      hdrRecipeFor(developEnvelope(dto.recipe), await this.isHdrSource(source, { viewerId: lockedViewerOf(auth) })),
    );
    // Preserve discriminated-union narrowing for the HDR renderer.
    // eslint-disable-next-line unicorn/prefer-includes-over-repeated-comparisons
    if (recipe.version === 3 || recipe.version === 4 || recipe.version === 5 || recipe.version === 6)
      return this.renderHdrPreview(source, recipe, dto, lockedViewerOf(auth), signal);
    if (dto.dynamicRange === 'hdr') throw new BadRequestException('HDR previews require recipe version 3, 4, 5 or 6');
    const motion =
      recipe.version === 1 && recipe.keyFrame
        ? await this.requireMotionClip(source, recipe.keyFrame.timeMs, auth, Permission.AssetEditGet)
        : undefined;
    // FL-721 M7: every read for this request uses the keys this viewer may use
    const viewerId = lockedViewerOf(auth);
    const native =
      recipe.version === 2
        ? await this.renderNativeRecipe(source, recipe, viewerId, undefined, signal, dto.size)
        : recipe.version === 1 && nativeHistoryForRecipe(recipe)
          ? await this.renderImportedNative(source, recipe, viewerId, 0, undefined, signal, dto.size)
          : undefined;
    // Both decode at preview scale; a native preview is the final pipeline on a scaled-down sensor.
    const keyframe = recipe.version === 1 ? recipe.keyFrame : undefined;
    const decoded =
      native ??
      (keyframe
        ? await this.decodeKeyframe(source, keyframe.timeMs, viewerId, dto.size * 2, motion)
        : await this.decodeSource(source, image, viewerId, dto.size * 2));
    const rendered =
      native ?? (await this.renderRecipe(decoded, renderDevelopProjection(dto.recipe), 0, source, viewerId));
    const format = image.preview.format;
    const buffer = native?.nativeBuffer
      ? await encodeNativeDevelopOutput(native.nativeBuffer, { format, quality: image.preview.quality, size: dto.size })
      : await this.mediaRepository.encodeDevelopOutput(rendered.data, rendered.info, {
          detail: rendered.detail,
          colorspace: decoded.colorspace,
          format,
          quality: image.preview.quality,
          size: dto.size,
        });
    return { buffer: buffer!, contentType: format === ImageFormat.Webp ? 'image/webp' : 'image/jpeg' };
  }

  async getFile(
    auth: AuthDto,
    assetId: string,
    revisionId: string,
    kind: AssetDevelopFileKind,
    dynamicRange: 'auto' | 'sdr' | 'hdr' = 'sdr',
    format?: 'sdr-jpeg' | 'hdr-jpeg' | 'hdr-heic',
    signal?: AbortSignal,
    addContentCredentials?: boolean,
  ): Promise<FileDownloadResponse> {
    signal?.throwIfAborted();
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditGet, ids: [assetId] });
    if (format) {
      if (auth.apiKey && !isGranted({ requested: [Permission.AssetDownload], current: auth.apiKey.permissions }))
        throw new ForbiddenException('This API key cannot download still exports');
      await requireAccess(this.accessRepository, { auth, permission: Permission.AssetDownload, ids: [assetId] });
      if (kind !== AssetDevelopFileKind.Master)
        throw new BadRequestException('Still exports require the full-resolution master');
      if (format === 'hdr-heic' && !(await this.mediaRepository.getHdrCodecCapabilities())?.heicPqEncoder)
        throw new BadRequestException({
          code: 'hdr_heic_export_unavailable',
          message: 'HDR HEIC export is unavailable',
        });
      dynamicRange = format === 'sdr-jpeg' ? 'sdr' : 'hdr';
    }
    const revision = await this.requireRevision(assetId, revisionId);
    const hdrPath = kind === AssetDevelopFileKind.Master ? revision.hdrMasterPath : revision.hdrPreviewPath;
    if (dynamicRange === 'hdr' && !hdrPath) throw new NotFoundException('HDR rendition is unavailable');
    const filePath =
      dynamicRange !== 'sdr' && hdrPath
        ? hdrPath
        : kind === AssetDevelopFileKind.Master
          ? revision.masterPath
          : revision.previewPath;
    if (!filePath || !hasPublishedDevelopRendition(revision)) {
      throw new NotFoundException('This version has not been rendered yet');
    }
    if (
      format === 'hdr-heic' ||
      (format === 'sdr-jpeg' &&
        revision.recipeVersion !== 3 &&
        revision.recipeVersion !== 4 &&
        revision.recipeVersion !== 5 &&
        revision.recipeVersion !== 6)
    ) {
      const heic = format === 'hdr-heic';
      if (!heic && revision.kind === AssetDevelopRevisionKind.External) {
        const encoding = await withPlainCopy(filePath, (path) => this.mediaRepository.inspectImageEncoding(path), {
          viewerId: lockedViewerOf(auth),
        });
        if (encoding.dynamicRange !== 'sdr') throw new BadRequestException('This version has no verified SDR master');
      }
      // Export copies retain the saved rendition and renderer identity. Historical SDR converts
      // to sRGB JPEG; HDR HEIC reconstructs the published gain-map master in the same worker.
      // FL-721 (spec §8): a sealed source's full-size export is written inside the locked tmpfs folder
      const folder = await makeWorkDir('photo-export', await isLockedPath(filePath));
      const output = path.join(folder, heic ? 'still_hdr.heic' : 'still_sdr.jpg');
      const release = () =>
        void rm(folder, { recursive: true, force: true }).catch(() => {
          this.logger.warn('Unable to remove a temporary still export');
        });
      try {
        // FL-721 (spec §8.2): a sealed master is exported from a plain copy, for a viewer allowed its key
        await withPlainCopy(
          filePath,
          async (input) => {
            if (heic) {
              await this.mediaRepository.generateHdrRenditions(
                input,
                [{ path: output, format: 'heic' }],
                undefined,
                signal,
                revision.hdrRenditionChecksum ?? (await this.cryptoRepository.hashFile(input, 'sha256')),
              );
            } else {
              await this.mediaRepository.writeStrippedStill(input, output, 'jpeg', 'srgb', signal);
            }
          },
          { viewerId: lockedViewerOf(auth) },
        );
        if (addContentCredentials !== false) {
          await this.signAiDevelopExportIfNeeded(assetId, revision, output);
        }
        signal?.throwIfAborted();
        await requireAccess(this.accessRepository, { auth, permission: Permission.AssetDownload, ids: [assetId] });
        const current = await this.requireRevision(assetId, revisionId);
        const checksum = heic ? revision.hdrRenditionChecksum : revision.renditionChecksum;
        const currentChecksum = heic ? current.hdrRenditionChecksum : current.renditionChecksum;
        const sameChecksum = checksum ? currentChecksum?.equals(checksum) : currentChecksum === null;
        if (
          !hasPublishedDevelopRendition(current) ||
          (heic ? current.hdrMasterPath : current.masterPath) !== filePath ||
          current.updatedAt.getTime() !== revision.updatedAt.getTime() ||
          !sameChecksum
        )
          throw new ConflictException('This version changed during export; try again');
        return new FileDownloadResponse({
          path: output,
          contentType: heic ? 'image/heic' : 'image/jpeg',
          release,
          fileName: `${assetId}_${revisionId}_${heic ? 'still_hdr.heic' : 'still_sdr.jpg'}`,
          cacheControl: CacheControl.PrivateWithoutCache,
        });
      } catch (error) {
        // Await actual worker cancellation before removing its private output directory.
        await rm(folder, { recursive: true, force: true });
        throw error;
      }
    }
    signal?.throwIfAborted();
    return new FileDownloadResponse({
      path: filePath,
      contentType: mimeTypes.lookup(filePath),
      ...(format && { fileName: `${assetId}_${revisionId}_still_${dynamicRange}.jpg` }),
      cacheControl: format ? CacheControl.PrivateWithoutCache : CacheControl.PrivateWithCache,
    });
  }

  /**
   * Renders one version. A recipe is rendered from the original into an edited master and a
   * preview; a file developed elsewhere already is the master, so only its preview is made. The
   * files are published atomically and only then does the version become current, so a failed
   * or cancelled render always leaves the previous working version in place. A failure gets
   * exactly one automatic retry (owner decision, September 22, 2026); after that it waits for a
   * person to retry it.
   */
  @OnJob({ name: JobName.AssetDevelopRender, queue: QueueName.Editor })
  async handleRender({ id, operationId }: JobOf<JobName.AssetDevelopRender>): Promise<JobStatus> {
    // FL-43: a render queued with its Activity job runs under that job's claim. One cancelled in
    // Activity before it started never starts, and the version reads cancelled.
    return this.editOperations.execute(
      operationId,
      async (run) => {
        if (run) {
          this.runs.set(id, run);
        }
        try {
          return await this.renderRevision(id, run);
        } finally {
          this.runs.delete(id);
        }
      },
      {
        onCancelled: async () => {
          // Rendered again since: that job settles the version, not this one it left behind.
          if (await this.assetDevelopRepository.cancelUnlessQueuedAgain(id, operationId!))
            await this.releaseCancelledGenerative(id);
        },
      },
    );
  }

  private async renderRevision(id: string, run?: EditOperationRun): Promise<JobStatus> {
    const existing = await this.assetDevelopRepository.get(id);
    if (!existing) {
      this.logger.warn(`Develop render skipped: revision ${id} no longer exists`);
      await run?.fail('This version no longer exists', 'revision_missing', { retry: false });
      return JobStatus.Skipped;
    }
    if (existing.cancelRequested) {
      if (existing.status !== AssetDevelopRevisionStatus.Cancelled) {
        await this.assetDevelopRepository.update(id, { status: AssetDevelopRevisionStatus.Cancelled, progress: 0 });
      }
      await this.releaseCancelledGenerative(id);
      await run?.cancelled();
      return JobStatus.Skipped;
    }
    if (!this.isClaimable(existing)) {
      // Finished, failed, or a live render already holds it: a stale or duplicate delivery must
      // never replace valid files or race the render in progress.
      await this.settleUnclaimable(existing, run);
      return JobStatus.Skipped;
    }

    const source = await this.assetJobRepository.getForGenerateThumbnailJob(existing.assetId);
    if (!source || source.type !== AssetType.Image) {
      await this.assetDevelopRepository.update(id, {
        status: AssetDevelopRevisionStatus.Failed,
        error: 'The original image is no longer available',
      });
      await run?.fail('The original image is no longer available', 'source_missing', { retry: false });
      return jobFailed('The original image is no longer available');
    }

    // FL-721: wait for the Locked key before the attempt starts (a deferral, never a failed version)
    await assertPlainCopyPossible(source.originalPath);
    // An SDR or darktable recipe on an HDR photo is carried to HDR (or refused) before it renders, and the stored
    // version follows, so the record and the render agree.
    let hdrSource: boolean;
    try {
      hdrSource = existing.kind === AssetDevelopRevisionKind.Recipe && (await this.isHdrSource(source));
    } catch (error) {
      // a Locked key that went away meanwhile is still a deferral
      await assertPlainCopyPossible(source.originalPath);
      // An original that cannot be read fails the version like any other render error, not left queued for good.
      if (!run) throw error;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      return this.failTracked(run, existing, message, false, false);
    }
    if (hdrSource) {
      let carried: AssetDevelopRecipe;
      try {
        carried = hdrRecipeFor(existing.recipe, true);
      } catch (error) {
        // A refused carry-over is a failed version, not one left pending forever. A cancelled one stays cancelled.
        const message = error instanceof Error ? error.message : 'This recipe cannot be rendered for an HDR photo';
        if (!(await this.assetDevelopRepository.failUnlessCancelled(id, message))) return JobStatus.Skipped;
        await run?.fail(message, 'hdr_recipe_refused', { retry: false });
        return jobFailed(message);
      }
      if (carried !== existing.recipe) {
        await this.assetDevelopRepository.updateRecipe(id, carried, carried.version);
        existing.recipe = carried;
        existing.recipeVersion = carried.version;
      }
    }
    const revision = await this.assetDevelopRepository.beginAttempt(
      id,
      existing.kind === AssetDevelopRevisionKind.Recipe && nativeHistoryForRecipe(existing.recipe)
        ? `${DARKTABLE_RENDERER_VERSION};${NATIVE_HISTORY_RENDERER_VERSION};${DEVELOP_RENDERER_VERSION}`
        : existing.kind === AssetDevelopRevisionKind.Recipe && existing.recipe.version === 2
          ? DARKTABLE_RENDERER_VERSION
          : existing.kind === AssetDevelopRevisionKind.Recipe && existing.recipe.version === 3
            ? 'frameleaf-develop-hdr/1'
            : existing.kind === AssetDevelopRevisionKind.Recipe && existing.recipe.version === 4
              ? 'frameleaf-develop-hdr/2'
              : existing.kind === AssetDevelopRevisionKind.Recipe && existing.recipe.version === 5
                ? 'frameleaf-develop-hdr/3'
                : existing.kind === AssetDevelopRevisionKind.Recipe && existing.recipe.version === 6
                  ? 'frameleaf-develop-hdr/4'
                  : developRendererVersion(existing.recipe),
      DEVELOP_RENDER_LEASE_MS / 1000,
    );
    if (!revision) {
      // Another delivery took it between the check above and here; this job waits its turn.
      await run?.release(DEVELOP_RENDER_LEASE_MS);
      return JobStatus.Skipped;
    }

    const { image } = await this.getConfig();
    const outputs = this.getOutputPaths(source, revision, image);
    const external = revision.kind === AssetDevelopRevisionKind.External;
    const tmp = {
      master: `${outputs.master}.tmp`,
      preview: `${outputs.preview}.tmp`,
      hdrMaster: `${outputs.hdrMaster}.tmp`,
      hdrPreview: `${outputs.hdrPreview}.tmp`,
    };
    // FL-871: a generative version's master (made now, or by an earlier attempt), removed if the edit is cancelled.
    const made: { master?: string } = {};
    try {
      const generative = external
        ? await this.assetDevelopRepository.getGenerativeEditOfRevision(revision.id)
        : undefined;
      if (generative && revision.masterPath) made.master = revision.masterPath;
      const parsed = external ? undefined : assertRenderableDevelopRecipe(revision.recipe);
      const motion =
        parsed?.version === 1 && parsed.keyFrame
          ? await this.requireMotionClip(source, parsed.keyFrame.timeMs)
          : undefined;
      const sourceChecksum = motion
        ? await this.hashPlain(motion.originalPath, null)
        : await this.currentSourceChecksum(revision.assetId, null);
      const publication: AssetDevelopRevisionUpdate = external
        ? await this.renderExternal(
            // FL-871: a generative version's master is made by the ML worker before its preview is rendered.
            revision.masterPath ? revision : await this.generateMaster(revision, source, made, generative),
            sourceChecksum,
            outputs.preview,
            tmp.preview,
            image,
          )
        : // FL-721 (spec §8.2): a sealed original is rendered from a plain copy
          await withPlainCopy(source.originalPath, (originalPath) =>
            this.renderRecipeRevision(
              revision,
              originalPath === source.originalPath ? source : { ...source, originalPath },
              sourceChecksum,
              outputs,
              tmp,
              image,
              motion,
            ),
          );
      publication.sourceAssetId = motion?.id ?? source.id;
      // FL-2104: grids show the version too, from a small thumbnail of its own
      Object.assign(
        publication,
        await this.makeVersionThumbnail(publication.previewPath ?? outputs.preview, outputs.thumbnail, image),
      );
      // FL-43: the version becomes the working one only under its job's claim. A run that lost its
      // claim, or was cancelled at the last moment, leaves the previous working version current.
      if (run && !(await run.validate())) {
        if (!external) await this.discard([...Object.values(tmp), ...Object.values(outputs)]);
        // A generated master stays: the attempt that now holds the claim publishes it.
        return JobStatus.Skipped;
      }
      if (
        external &&
        Number(revision.batchChargedBytes) > 0 &&
        revision.sourceChecksum &&
        !(await this.currentSourceChecksum(revision.assetId, null)).equals(revision.sourceChecksum)
      )
        throw new DevelopSourceChanged('The original changed while the returned preview rendered');
      // Rendering a version makes it the working version; Revert walks back through history.
      await publishJobResult(async () => {
        if (motion) {
          // Direct calls revalidate too; workers additionally lock these identities during adoption.
          const current = await this.requireMotionClip(source, parsed!.version === 1 ? parsed!.keyFrame!.timeMs : 0);
          if (current.id !== motion.id || !current.checksum.equals(motion.checksum))
            throw new DevelopSourceChanged('The motion clip changed while rendering');
          await assertPublicationMotionSource(source.id, source.ownerId, source.checksum, motion.id, motion.checksum);
        } else {
          await assertPublicationSource(source.id, source.checksum);
        }
        if (await this.assetDevelopRepository.isCancelRequested(id)) throw new DevelopRenderCancelled();
        if (!(external && (await this.assetDevelopRepository.publishBatchRendered(revision, publication)))) {
          await this.assetDevelopRepository.update(revision.id, publication);
          if (
            !revision.styleBatchId &&
            !(revision.recipe.imported && ['Lightroom', 'darktable'].includes(revision.software ?? ''))
          )
            await this.assetDevelopRepository.setCurrent(revision.assetId, id);
        }
        if (!external) {
          const accepted = new Set([
            publication.masterPath,
            publication.previewPath,
            publication.hdrMasterPath,
            publication.hdrPreviewPath,
            publication.thumbnailPath,
          ]);
          const replaced = [
            ...new Set([
              revision.masterPath,
              revision.previewPath,
              revision.hdrMasterPath,
              revision.hdrPreviewPath,
              revision.thumbnailPath,
            ]),
          ].filter((path): path is string => !!path && !accepted.has(path));
          if (replaced.length > 0) await this.queueFileDelete(replaced);
        }
      });
      // FL-721 (spec §7.2): a Locked item's new develop files are sealed
      await this.jobRepository.collectFollowups(() =>
        queueLockedSealFor({ asset: this.assetRepository, job: this.jobRepository, logger: this.logger }, [
          source.id,
          ...(motion ? [motion.id] : []),
        ]),
      );
      return JobStatus.Success;
    } catch (error) {
      if (isLockedKeyUnavailable(error)) {
        // the key went away mid-render: the version waits, queued, for the deferred job
        await this.discard([...Object.values(tmp), ...Object.values(outputs)]);
        await this.assetDevelopRepository.update(id, { status: AssetDevelopRevisionStatus.Queued, progress: 0 });
        throw error;
      }
      await this.discard(
        external
          ? [tmp.preview, outputs.thumbnail]
          : [3, 4, 5, 6].includes(revision.recipeVersion)
            ? [...Object.values(tmp), ...Object.values(outputs)]
            : [tmp.master, tmp.preview, outputs.master, outputs.preview, outputs.thumbnail],
      );
      if (external && Number(revision.batchChargedBytes) > 0) await this.queueFileDelete([outputs.preview]);
      jobSignal()?.throwIfAborted();
      if (run?.done) return JobStatus.Skipped;
      if (error instanceof NativeDevelopBusy) {
        if (
          run &&
          !(await run.release(MEDIA_OPERATION_AUTO_RETRY_DELAY_MS, async () => {
            await this.assetDevelopRepository.cancelAttempt(revision, true);
          }))
        ) {
          await this.assetDevelopRepository.cancelAttempt(revision);
          return JobStatus.Skipped;
        }
        if (!(await this.assetDevelopRepository.deferAttempt(revision))) {
          await this.assetDevelopRepository.cancelAttempt(revision);
          return JobStatus.Skipped;
        }
        if (!run)
          await this.jobRepository.queue({
            name: JobName.AssetDevelopRender,
            data: { id, delay: MEDIA_OPERATION_AUTO_RETRY_DELAY_MS },
          });
        return JobStatus.Skipped;
      }
      if (error instanceof DevelopAttemptSuperseded) {
        // The attempt that holds the version settles it; this one changes nothing.
        await run?.release(DEVELOP_RENDER_LEASE_MS);
        return JobStatus.Skipped;
      }
      if (error instanceof DevelopRenderCancelled || error instanceof BatchDevelopCancelled) {
        await this.assetDevelopRepository.update(id, { status: AssetDevelopRevisionStatus.Cancelled, progress: 0 });
        if (made.master && (await this.assetDevelopRepository.clearCancelledGenerativeMaster(id, made.master)))
          await this.discard([made.master]);
        await run?.cancelled();
        return JobStatus.Skipped;
      }
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      const permanent = error instanceof DevelopSourceChanged || error instanceof BadRequestException;
      // A master generated in this attempt is the version's now: a permanent failure removes it like any other.
      const failed = made.master ? { ...revision, masterPath: made.master } : revision;
      if (run) {
        return this.failTracked(run, failed, message, permanent, error instanceof DevelopSourceChanged);
      }
      if (!permanent && revision.attempts <= MEDIA_OPERATION_AUTO_RETRIES) {
        this.logger.warn(`Develop render of revision ${id} failed, retrying once: ${message}`);
        await this.assetDevelopRepository.update(id, {
          status: AssetDevelopRevisionStatus.Queued,
          progress: 0,
          error: message,
        });
        await this.jobRepository.queue({
          name: JobName.AssetDevelopRender,
          data: { id, delay: MEDIA_OPERATION_AUTO_RETRY_DELAY_MS },
        });
        return JobStatus.Failed;
      }
      this.logger.error(`Develop render failed for revision ${id}: ${message}`);
      await this.assetDevelopRepository.update(id, { status: AssetDevelopRevisionStatus.Failed, error: message });
      if (Number(revision.batchChargedBytes) > 0)
        await this.assetDevelopRepository.failBatchRender(
          id,
          error instanceof DevelopSourceChanged ? 'source_changed' : 'render_failed',
        );
      if (external && permanent && failed.masterPath) {
        // A file that no longer answers the original (or is gone) can never become a version.
        if (Number(revision.batchChargedBytes) > 0) await this.assetDevelopRepository.releaseBatchMaster(id);
        else await this.assetDevelopRepository.update(id, { masterPath: null });
        await this.discard([failed.masterPath]);
      }
      return JobStatus.Failed;
    }
  }

  /**
   * A render under an Activity job failed (FL-43). The job decides the one automatic retry every
   * job gets: while it has it, the version waits queued and the job is put back on the queue for
   * it; after that, or for a source that changed, the version and the job both read failed.
   */
  private async failTracked(
    run: EditOperationRun,
    revision: AssetDevelopRevision,
    message: string,
    permanent: boolean,
    sourceChanged: boolean,
  ): Promise<JobStatus> {
    const id = revision.id;
    const outcome = await run.fail(message, sourceChanged ? 'source_changed' : 'edit_render_failed', {
      retry: !permanent,
    });
    if (outcome === false) {
      return JobStatus.Skipped;
    }
    if (outcome === 'retrying') {
      this.logger.warn(`Develop render of revision ${id} failed, retrying once: ${message}`);
      await this.assetDevelopRepository.update(id, {
        status: AssetDevelopRevisionStatus.Queued,
        progress: 0,
        error: message,
      });
      return JobStatus.Failed;
    }
    this.logger.error(`Develop render failed for revision ${id}: ${message}`);
    await this.assetDevelopRepository.update(id, { status: AssetDevelopRevisionStatus.Failed, error: message });
    if (Number(revision.batchChargedBytes) > 0)
      await this.assetDevelopRepository.failBatchRender(id, sourceChanged ? 'source_changed' : 'render_failed');
    if (revision.kind === AssetDevelopRevisionKind.External && permanent && revision.masterPath) {
      if (Number(revision.batchChargedBytes) > 0) await this.assetDevelopRepository.releaseBatchMaster(id);
      else await this.assetDevelopRepository.update(id, { masterPath: null });
      await this.discard([revision.masterPath]);
    }
    return JobStatus.Failed;
  }

  /**
   * A tracked render found its version not waiting (FL-43): already rendered is nothing left to do;
   * held by a render still inside its lease waits for it; anything else is a version that is no
   * longer queued, which retrying the job would not change.
   */
  private async settleUnclaimable(revision: AssetDevelopRevision, run?: EditOperationRun) {
    if (!run) {
      return;
    }
    if (revision.status === AssetDevelopRevisionStatus.Rendered) {
      await run.complete(null);
    } else if (revision.status === AssetDevelopRevisionStatus.Rendering) {
      await run.release(DEVELOP_RENDER_LEASE_MS);
    } else {
      await run.fail('This version is no longer waiting to be rendered', 'revision_not_queued', { retry: false });
    }
  }

  /**
   * Puts renders the queue lost back on it: a restart or a flushed queue leaves rows queued, or
   * rendering with a lapsed lease, that no job will ever pick up. The render claim itself
   * refuses a live one, so requeueing is safe to repeat. A render with an Activity job (FL-43) is
   * left to that job's recovery, which dispatches it again with its row.
   */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    const unfinished = await this.assetDevelopRepository.listUnfinished();
    const claimable = unfinished.filter((revision) => this.isClaimable(revision));
    const tracked = await this.mediaOperationRepository.getTrackedRevisionIds(claimable.map(({ id }) => id));
    const lost = [];
    for (const revision of claimable) {
      if (tracked.has(revision.id)) continue;
      if (revision.kind === AssetDevelopRevisionKind.Recipe) {
        try {
          assertRenderableDevelopRecipe(revision.recipe);
        } catch (error) {
          if (!(error instanceof BadRequestException)) throw error;
          await this.assetDevelopRepository.update(revision.id, {
            status: AssetDevelopRevisionStatus.Failed,
            error: error.message,
          });
          continue;
        }
      }
      lost.push(revision);
    }
    if (lost.length === 0) {
      return;
    }
    this.logger.log(`Requeueing ${lost.length} develop render(s) left unfinished`);
    await this.jobRepository.queueAll(lost.map(({ id }) => ({ name: JobName.AssetDevelopRender, data: { id } })));
  }

  /**
   * A worker that died mid-render leaves the version rendering. Its job is recovered or given up elsewhere, but once
   * no job is left the version reads failed, so it can be rendered again. It is not requeued here: a render that
   * takes the worker down would do so every hour. Returns how many were settled.
   */
  private async failAbandonedRenders(id?: string): Promise<number> {
    const settled = await this.assetDevelopRepository.failAbandonedRenders(id);
    for (const revision of settled) {
      if (revision.status === AssetDevelopRevisionStatus.Cancelled) await this.releaseCancelledGenerative(revision.id);
      else await this.assetDevelopRepository.failBatchRender(revision.id, 'render_failed');
    }
    return settled.length;
  }

  /** FL-1903: hourly, in the background worker: unsaved Generate tries nobody came back to are removed. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrapGenerativeCleanup(): void {
    this.generativeCleanup ??= globalThis
      .setInterval(() => {
        handlePromiseError(this.removeAbandonedGenerativeTries(), this.logger);
        handlePromiseError(this.addMissingVersionThumbnails(), this.logger);
        handlePromiseError(this.failAbandonedRenders(), this.logger);
      }, GENERATIVE_CLEANUP_INTERVAL_MS)
      .unref();
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdownGenerativeCleanup(): void {
    clearInterval(this.generativeCleanup);
    this.generativeCleanup = undefined;
  }
  private generativeCleanup: NodeJS.Timeout | undefined;

  /**
   * FL-1903: the web Generate panel puts the baseline back and removes unsaved tries itself, but not after a closed
   * tab, a create whose answer was lost, or a Cloud confirmation that landed after the panel was gone. A photo whose
   * newest unsaved try is older than the grace period was left: its baseline is put back, only while one of those
   * tries is the working version, then each try is removed. A try still being made stays for a later pass. Paced: a
   * bounded batch of photos a pass, one after another. ponytail: a stuck try keeps its photo at the head of the
   * batch; it only crowds others out past GENERATIVE_CLEANUP_BATCH stuck photos.
   */
  async removeAbandonedGenerativeTries(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - GENERATIVE_TRY_GRACE_MS);
    const assetIds = await this.assetDevelopRepository.getAbandonedGenerativeAssets(before, GENERATIVE_CLEANUP_BATCH);
    let removed = 0;
    for (const assetId of assetIds) {
      // one photo at a time, decided under its version lock, so a Save in between is never undone
      const result = await this.assetDevelopRepository.removeAbandonedGenerativeTries(assetId, before, (paths) =>
        this.queueFileDelete(paths),
      );
      if (result.changed) {
        await this.eventRepository.emit('AssetDevelopCurrentChanged', { assetId });
      }
      removed += result.removed;
    }
    if (removed > 0) {
      this.logger.log(`Removed ${removed} unsaved generative tr${removed === 1 ? 'y' : 'ies'} left behind`);
    }
    return removed;
  }

  /* External development round trip (FL-64) ---------------------------------------------------- */

  async listExports(auth: AuthDto, assetId: string): Promise<DevelopExportResponseDto[]> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditGet, ids: [assetId] });
    const exports = await this.photoToolsRepository.listExports(assetId);
    if (exports.length === 0) {
      return [];
    }
    const current = await this.currentSourceChecksum(assetId, lockedViewerOf(auth));
    return exports.map((item) => this.toExportDto(item, current));
  }

  /**
   * Records that the original is going out for development elsewhere, with the SHA-256 of its
   * bytes now. The client then downloads the original through the ordinary download route.
   */
  async createExport(auth: AuthDto, assetId: string, reservedId?: string): Promise<DevelopExportResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    const checksum = await this.currentSourceChecksum(assetId, lockedViewerOf(auth));
    const create = reservedId
      ? this.photoToolsRepository.createReservedExport.bind(this.photoToolsRepository)
      : this.photoToolsRepository.createExport.bind(this.photoToolsRepository);
    const created = await create({
      ...(reservedId && { id: reservedId }),
      assetId,
      ownerId: asset.ownerId,
      sourceChecksum: checksum,
      fileName: asset.originalFileName,
    });
    if (reservedId && !created.sourceChecksum.equals(checksum))
      throw new ConflictException('The original changed after this export was prepared');
    return this.toExportDto(created, checksum);
  }

  /**
   * Brings a file developed in another application back as a new version of the photo. Nothing
   * is kept unless every check passes: the photo may be edited by this session (a Locked photo
   * only in an unlocked session), the file is a finished image that arrived intact, and it was
   * developed from the original this photo has now. The original is never touched; the new
   * version becomes the working version only once its preview has rendered.
   */
  async importRendition(
    auth: AuthDto,
    assetId: string,
    dto: AssetDevelopImportDto,
    file: ImportedFile | undefined,
    batchReturn?: BatchReturnAdmission,
  ): Promise<AssetDevelopRevisionResponseDto> {
    if (!file?.path) {
      throw new BadRequestException('Choose the developed file to bring back');
    }
    let kept: string | undefined;
    let reservationToken: string | null = null;
    try {
      await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
      const asset = await this.requireEditableStill(assetId);

      const fileName = path.basename(file.originalname || 'developed').slice(0, 255);
      const extension = path.extname(fileName).toLowerCase();
      if (mimeTypes.isRaw(fileName)) {
        throw new BadRequestException('Bring back the developed file (JPEG, TIFF, PNG, WebP or HEIF), not a RAW');
      }
      if (!DEVELOP_IMPORT_EXTENSIONS.has(extension)) {
        throw new BadRequestException('Bring back a JPEG, TIFF, PNG, WebP or HEIF file');
      }
      if (file.size === 0) {
        throw new BadRequestException('The file is empty');
      }
      if (file.size > DEVELOP_IMPORT_MAX_BYTES) {
        throw new BadRequestException('The file is larger than a developed version may be');
      }

      const exported = dto.exportId ? await this.photoToolsRepository.getExport(dto.exportId) : undefined;
      if (dto.exportId && exported?.assetId !== assetId) {
        // Unknown and someone else's exports answer the same, so no export id leaks.
        throw new BadRequestException('That export was not made from this photo');
      }
      const claimed = dto.sourceChecksum ? Buffer.from(dto.sourceChecksum, 'hex') : undefined;
      if (exported && claimed && !exported.sourceChecksum.equals(claimed)) {
        throw new BadRequestException('The original checksum does not match the export');
      }
      const expected = exported?.sourceChecksum ?? claimed;
      if (!expected) {
        throw new BadRequestException('Say which export or original checksum the file was developed from');
      }
      const current = await this.currentSourceChecksum(assetId, lockedViewerOf(auth));
      if (!current.equals(expected)) {
        throw new ConflictException(
          'This file was developed from a different original than the photo has now; nothing was changed',
        );
      }

      // A file that only looks like an image by its name is refused before it is kept.
      const probe = await this.mediaRepository.getImageMetadata(file.path).catch(() => null);
      if (!probe || !(probe.width > 0 && probe.height > 0)) {
        throw new BadRequestException('The file is not a readable image');
      }

      const received = await this.cryptoRepository.hashFile(file.path, 'sha256');
      if (dto.renditionChecksum && received.toString('hex') !== dto.renditionChecksum) {
        throw new BadRequestException('The file did not arrive intact; nothing was changed, try again');
      }

      const candidate = path.join(
        StorageCore.getNestedFolder(StorageFolder.Thumbnails, asset.ownerId, asset.id),
        `${asset.id}_develop_import_${randomUUID()}${extension}`,
      );
      const reservation = batchReturn
        ? await this.assetDevelopRepository.reserveBatchMaster(asset.ownerId, batchReturn, candidate)
        : { target: candidate, token: null };
      const master = reservation.target;
      reservationToken = reservation.token;
      this.storageRepository.mkdirSync(path.dirname(master));
      const input = {
        assetId,
        ownerId: asset.ownerId,
        recipe: defaultDevelopRecipe(),
        recipeVersion: ASSET_DEVELOP_RECIPE_VERSION,
        label: dto.label ?? null,
        status: AssetDevelopRevisionStatus.Saved,
        kind: AssetDevelopRevisionKind.External,
        sourceChecksum: current,
        renditionChecksum: received,
        exportId: exported?.id ?? null,
        fileName,
        software: dto.software ?? null,
        masterPath: master,
        batchReturn: batchReturn ? { ...batchReturn, sourceIdentity: asset.checksum } : undefined,
      };
      let revision: AssetDevelopRevision;
      if (batchReturn) {
        kept = master;
        const result = await this.assetDevelopRepository.moveBatchMaster(
          asset.ownerId,
          batchReturn,
          master,
          reservationToken,
          () => this.storageRepository.rename(file.path, master),
          () => this.assetDevelopRepository.create(input),
        );
        if ('quotaExceeded' in result)
          throw new BadRequestException({ message: 'Your storage is full', code: 'develop_batch_quota' });
        revision = result.value;
      } else {
        await this.storageRepository.rename(file.path, master);
        kept = master;
        revision = await this.assetDevelopRepository.create(input);
      }
      if (batchReturn && revision.masterPath !== master) await this.queueFileDelete([master]);
      kept = undefined;
      this.logger.log(`Developed file ${fileName} brought back as version ${revision.revision} of asset ${assetId}`);
      if (batchReturn && !(await this.assetDevelopRepository.queueBatchRevision(revision.id)))
        return this.toRevisionDto(revision);
      return await this.queueRender(revision, asset.originalFileName);
    } finally {
      try {
        if (batchReturn && kept)
          await this.assetDevelopRepository.cleanupFailedBatchMaster(
            auth.user.id,
            batchReturn,
            kept,
            reservationToken,
            () => rm(kept!, { force: true }),
          );
      } finally {
        await this.discard([file.path, ...(!batchReturn && kept ? [kept] : [])]);
      }
    }
  }

  /**
   * Rows and rendered files go with the asset; the original was never ours to delete. A permanent
   * deletion takes the rows and releases the files inside its removal (FL-169); this cleans up what
   * that removal had to leave. FL-179: like the removal, it leaves them while fork writes are refused
   * (a handoff or return reconciliation running), and the nightly sweep below releases them later.
   */
  @OnEvent({ name: 'AssetDelete' })
  async onAssetDelete({ assetId }: ArgOf<'AssetDelete'>) {
    await this.assetDevelopRepository.releaseRemovedAssetRevisions((files) => this.queueFileDelete(files), assetId);
    // FL-233: the asset's develop artifacts go with it
    await this.assetDevelopRepository.releaseArtifacts((files) => this.queueFileDelete(files), { assetId });
  }

  /**
   * FL-233: `POST assets/:id/develop/artifacts`: keep a mask bitmap or a generated fill a client
   * computed for this photo, so recipes can reference it by its SHA-256 and every client and the
   * server render the same result. Stored normalized (orientation applied, metadata dropped, PNG);
   * uploading the same bitmap again returns the same id. The original is never touched.
   */
  async uploadArtifact(
    auth: AuthDto,
    assetId: string,
    dto: AssetDevelopArtifactUploadDto,
    file: ImportedFile | undefined,
  ): Promise<AssetDevelopArtifactResponseDto> {
    if (!file?.path) {
      throw new BadRequestException('Choose the bitmap to upload');
    }
    try {
      await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
      const asset = await this.requireEditableStill(assetId);
      if (file.size === 0 || file.size > DEVELOP_ARTIFACT_MAX_BYTES) {
        throw new BadRequestException('The bitmap is empty or larger than a develop artifact may be');
      }
      const probe = await this.mediaRepository.getImageMetadata(file.path).catch(() => null);
      if (!probe || !(probe.width > 0 && probe.height > 0) || !this.artifactSizeAllowed(asset, dto.kind, probe)) {
        throw new BadRequestException(
          dto.kind === AssetDevelopArtifactKind.Mask
            ? 'A mask must be a readable bitmap no larger than the original'
            : `A fill must be a readable bitmap of at most ${DEVELOP_ARTIFACT_FILL_MAX_SIDE} pixels a side`,
        );
      }
      const normalized = await this.mediaRepository.normalizeDevelopArtifact(file.path, dto.kind);
      const id = this.cryptoRepository.hashSha256(normalized.data).toString('hex');
      const [existing] = await this.assetDevelopRepository.getArtifacts(asset.id, [id]);
      if (existing && existing.kind !== dto.kind) {
        // the same bytes normalised as the other kind cannot happen (a mask has one channel, a fill four)
        throw new BadRequestException('This bitmap is already stored as a different kind of develop artifact');
      }
      const target = developArtifactPath(asset, id);
      if (existing) {
        // the same bitmap again: record it again, which restarts its grace period, and make sure its
        // file is still there (a release may have taken both since it was found)
        await this.recordArtifact(asset, id, dto.kind, target, normalized);
        await this.queueArtifactSeal(asset.id);
        return { id, kind: existing.kind as AssetDevelopArtifactKind, width: existing.width, height: existing.height };
      }
      this.storageRepository.mkdirSync(path.dirname(target));
      await this.writeArtifactFile(target, normalized.data);
      try {
        // FL-304: recording it checks the photo's limit and the owner's quota and charges the
        // owner's storage usage, all in one transaction
        await this.recordArtifact(asset, id, dto.kind, target, normalized);
      } catch (error) {
        // not recorded (the photo is full, the owner's storage is, or the server is being handed
        // over): the file goes again, unless the same bitmap was recorded meanwhile
        await this.queueFileDelete([target]);
        throw error;
      }
      await this.queueArtifactSeal(asset.id);
      return { id, kind: dto.kind, width: normalized.width, height: normalized.height };
    } finally {
      await this.discard([file.path]);
    }
  }

  /**
   * Generate a subject or sky proposal and persist it through owned artifact admission. By default (RAW
   * only) from the unrotated sensor canvas, for version 2 recipes; with `coordinates: 'original'` from
   * any still's oriented original, as a mask covering the whole original for version 1 recipes.
   */
  async proposeSemanticMask(
    auth: AuthDto,
    assetId: string,
    dto: AssetDevelopSemanticMaskDto,
    signal?: AbortSignal,
  ): Promise<AssetDevelopArtifactResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    if (dto.coordinates === 'original') {
      return this.proposeOriginalMask(auth, assetId, dto.target, signal);
    }
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!source || !mimeTypes.isRaw(source.originalFileName))
      throw new BadRequestException('Native semantic masks require a RAW original');
    // FL-721 (spec §8.2): a sealed original is developed from a plain copy, for a viewer allowed its key
    const developed = await withPlainCopy(
      source.originalPath,
      (originalPath) =>
        renderDarktable(
          originalPath,
          { version: 2, renderer: 'darktable/5.6.1', exposureEV: 0, sensorCanvas: true },
          signal,
        ),
      { viewerId: lockedViewerOf(auth) },
    );
    const canvas = await sharp(developed)
      .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 92 })
      .toBuffer();
    signal?.throwIfAborted();
    const desktopSelection = await this.selectV3DevelopDestination(
      'semantic-mask',
      'frameleaf-florence2-sam2.1',
      auth.user.id,
      assetId,
    );
    const png =
      desktopSelection && typeof this.machineLearningRepository.semanticMask === 'function'
        ? await this.machineLearningRepository.semanticMask(desktopSelection, canvas, dto.target, signal)
        : await this.machineLearningRepository.semanticMaskLocal(canvas, dto.target, signal);
    const metadata = await sharp(png, { failOn: 'warning', limitInputPixels: 2048 * 2048 }).metadata();
    const reference = await sharp(canvas).metadata();
    if (metadata.format !== 'png' || metadata.width !== reference.width || metadata.height !== reference.height)
      throw new BadRequestException('Local worker returned an invalid sensor mask');
    await sharp(png).stats();
    // FL-721 M6: a mask of an encrypted original stays in the RAM-backed Locked folder
    const directory = await makeWorkDir('semantic-mask', await isLockedPath(source.originalPath));
    const file = path.join(directory, 'mask.png');
    try {
      await writeFile(file, png, { flag: 'wx' });
      signal?.throwIfAborted();
      return await this.uploadArtifact(
        auth,
        assetId,
        { kind: AssetDevelopArtifactKind.Mask },
        { path: file, size: png.length },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /**
   * Version 1 subject and sky masks: the proposal is computed on the oriented original (a RAW through
   * LibRaw, which applies the orientation once), at most 1024 pixels a side, and stored as a mask
   * artifact that a recipe stretches over the whole original.
   */
  private async proposeOriginalMask(
    auth: AuthDto,
    assetId: string,
    target: 'subject' | 'sky',
    signal?: AbortSignal,
  ): Promise<AssetDevelopArtifactResponseDto> {
    await this.requireEditableStill(assetId);
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!source || source.type !== AssetType.Image) throw new BadRequestException('Only stills have develop masks');
    // FL-721 (spec §8.2): a sealed original is read from a plain copy, for a viewer allowed its key
    const canvas = await withPlainCopy(
      source.originalPath,
      async (originalPath) =>
        sharp(await this.orientedOriginal({ ...source, originalPath }, signal), {
          failOn: 'error',
          limitInputPixels: 200_000_000,
        })
          .rotate()
          .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
          .toColourspace('srgb')
          .jpeg({ quality: 92 })
          .toBuffer(),
      { viewerId: lockedViewerOf(auth) },
    );
    signal?.throwIfAborted();
    const desktopSelection = await this.selectV3DevelopDestination(
      'semantic-mask',
      'frameleaf-florence2-sam2.1',
      auth.user.id,
      assetId,
    );
    const png =
      desktopSelection && typeof this.machineLearningRepository.semanticMask === 'function'
        ? await this.machineLearningRepository.semanticMask(desktopSelection, canvas, target, signal)
        : await this.machineLearningRepository.semanticMaskLocal(canvas, target, signal);
    const metadata = await sharp(png, { failOn: 'warning', limitInputPixels: 2048 * 2048 }).metadata();
    const reference = await sharp(canvas).metadata();
    if (metadata.format !== 'png' || metadata.width !== reference.width || metadata.height !== reference.height)
      throw new BadRequestException('Local worker returned an invalid mask');
    return this.admitGeneratedArtifact(
      auth,
      assetId,
      AssetDevelopArtifactKind.Mask,
      png,
      await isLockedPath(source.originalPath),
      signal,
    );
  }

  /**
   * Clean Up Remove (native API): generate the fill for an area on the server. The area and some context
   * around it go to the instance-local ML worker with a mask of the area; the filled pixels of the area's
   * bounding box come back and are stored as a fill artifact, which the recipe's Remove operation names
   * as its `fill`. Nothing leaves this server. The worker fills with LaMa (big-lama); while no local worker
   * can (ML off, remote-only, or the model is not available to it) this answers 503 `develop_inpaint_unavailable`.
   */
  async generateFill(
    auth: AuthDto,
    assetId: string,
    dto: AssetDevelopFillGenerateDto,
    signal?: AbortSignal,
  ): Promise<AssetDevelopArtifactResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    await this.requireEditableStill(assetId);
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!source || source.type !== AssetType.Image) throw new BadRequestException('Only stills have Clean Up');
    if (dto.shadows) {
      const better = await this.generateFillWithShadows(auth, assetId, source, dto, signal);
      if (better) return better;
    }
    // FL-721 (spec §8.2): a sealed original is read from a plain copy, for a viewer allowed its key
    const { image, mask, fill } = await withPlainCopy(
      source.originalPath,
      (originalPath) => this.fillInputs({ ...source, originalPath }, dto, signal),
      { viewerId: lockedViewerOf(auth) },
    );
    signal?.throwIfAborted();
    let filled: Buffer;
    try {
      const desktopSelection = await this.selectV3DevelopDestination(
        'inpaint',
        'frameleaf-inpaint',
        auth.user.id,
        assetId,
      );
      filled =
        desktopSelection && typeof this.machineLearningRepository.inpaint === 'function'
          ? await this.machineLearningRepository.inpaint(desktopSelection, image, mask, signal).catch((error) => {
              signal?.throwIfAborted();
              this.logger.warn(`Remove failed on a desktop, making it here: ${error}`);
              return this.machineLearningRepository.inpaintLocal(image, mask, signal);
            })
          : await this.machineLearningRepository.inpaintLocal(image, mask, signal);
    } catch (error) {
      if (error instanceof InpaintUnavailableError) {
        throw new ServiceUnavailableException({
          message: 'No inpainting model is available on this server; Remove needs a fill made on the device',
          code: 'develop_inpaint_unavailable',
        });
      }
      throw error;
    }
    const result = await sharp(filled, { failOn: 'warning', limitInputPixels: 4096 * 4096 }).metadata();
    if (result.format !== 'png' || result.width !== fill.width || result.height !== fill.height)
      throw new BadRequestException('Local worker returned an invalid fill');
    const png = await sharp(filled).extract(fill.area).removeAlpha().ensureAlpha(1).png().toBuffer();
    return this.admitGeneratedArtifact(
      auth,
      assetId,
      AssetDevelopArtifactKind.Fill,
      png,
      await isLockedPath(source.originalPath),
      signal,
    );
  }

  /**
   * The high version of Remove: ObjectClear, on a connected desktop or this server's own worker, takes the shadow and
   * reflection too, so its fill is wider than the painted area and comes with its own `region`. Undefined when no
   * graphics card can make it now, or it fails: the caller then makes the low version (LaMa).
   */
  private async generateFillWithShadows(
    auth: AuthDto,
    assetId: string,
    source: DevelopSource,
    dto: AssetDevelopFillGenerateDto,
    signal?: AbortSignal,
  ): Promise<AssetDevelopArtifactResponseDto | undefined> {
    const sealed = await isLockedPath(source.originalPath);
    const listed = loadDesktopModelCatalogue().profiles.some((item) => item.modelName === INPAINT_HIGH_MODEL_NAME);
    // A Locked photo never leaves this server
    const desktop =
      sealed || !listed
        ? null
        : await this.selectV3DevelopDestination('object-removal', INPAINT_HIGH_MODEL_NAME, auth.user.id, assetId);
    const deadline = Date.now() + SHADOW_FILL_BUDGET_MS;
    let inputs: Awaited<ReturnType<typeof this.fillInputs>> | undefined;
    for (const place of desktop ? (['desktop', 'server'] as const) : (['server'] as const)) {
      // Asked only once no desktop can: asking also starts the model's download on this server
      if (place === 'server' && !(await this.machineLearningRepository.isInpaintHighReady())) return;
      inputs ??= await withPlainCopy(
        source.originalPath,
        // A shadow can be as long as its object, so the model sees twice the usual surroundings
        (originalPath) => this.fillInputs({ ...source, originalPath }, dto, signal, 1),
        { viewerId: lockedViewerOf(auth) },
      );
      const { image, mask, fill, original } = inputs;
      signal?.throwIfAborted();
      const left = deadline - Date.now();
      if (left <= 0) return;
      let png: Buffer;
      let region: AssetDevelopArtifactResponseDto['region'];
      try {
        const made = await this.machineLearningRepository.inpaint(
          place === 'desktop' ? desktop : null,
          image,
          mask,
          signal,
          INPAINT_HIGH_MODEL_NAME,
          left,
        );
        const filled = sharp(made, { failOn: 'warning', limitInputPixels: 4096 * 4096 });
        const { format, width, height, hasAlpha } = await filled.metadata();
        if (format !== 'png' || width !== fill.width || height !== fill.height || !hasAlpha)
          throw new Error('The worker returned an invalid fill');
        const change = developFillChange(await filled.clone().extractChannel('alpha').raw().toBuffer(), fill, original);
        if (!change) throw new Error('The worker changed nothing');
        region = change.region;
        png = await filled.clone().extract(change.area).png().toBuffer();
      } catch (error) {
        signal?.throwIfAborted();
        this.logger.warn(`Remove with shadows failed, trying the next way: ${error}`);
        continue;
      }
      const artifact = await this.admitGeneratedArtifact(
        auth,
        assetId,
        AssetDevelopArtifactKind.Fill,
        png,
        sealed,
        signal,
      );
      return { ...artifact, region };
    }
  }

  /**
   * FL-871: ask for a generative edit of a photo the person owns (Generative Develop). It becomes a new version
   * beside the original, made by the instance-local ML worker when its render job runs; nothing leaves this server
   * and the original is only read. A Locked photo only in an unlocked session; a transfer's second photo must be
   * one the person can see, and not Locked.
   */
  async createGenerativeEdit(
    auth: AuthDto,
    assetId: string,
    dto: AssetGenerativeEditCreateDto,
  ): Promise<AssetGenerativeEditResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    if (asset.ownerId !== auth.user.id) throw new ForbiddenException('Only the owner can edit this photo');
    if (dto.referenceAssetId) {
      await requireAccess(this.accessRepository, {
        auth,
        permission: Permission.AssetRead,
        ids: [dto.referenceAssetId],
      });
      await this.requireGenerativeReference(dto.referenceAssetId);
    }
    const masks = [dto.maskArtifactId, dto.referenceMaskArtifactId].filter((id): id is string => !!id);
    if (!(await this.hasMasks(assetId, masks))) throw missingArtifact();
    // The other photo goes only to this server or the person's own computers, though the list also counts the
    // household's: refused here, rather than as a version that fails later
    if (
      dto.referenceAssetId &&
      !(await this.machineLearningRepository.generativeEditStatusLocal()).available &&
      !(await this.selectV3DevelopDestination('generative-edit', 'qwen-image-2.1', asset.ownerId))
    )
      throw new ServiceUnavailableException({
        message: 'Bringing in part of another photo needs this server or one of your own computers to make the edit',
        code: 'generative_reference_unavailable',
      });

    const revision = await this.assetDevelopRepository.create({
      assetId,
      ownerId: asset.ownerId,
      recipe: defaultDevelopRecipe(),
      recipeVersion: ASSET_DEVELOP_RECIPE_VERSION,
      label: generativeLabel(dto),
      status: AssetDevelopRevisionStatus.Saved,
      kind: AssetDevelopRevisionKind.External,
      sourceChecksum: await this.currentSourceChecksum(assetId, lockedViewerOf(auth)),
      software: GENERATIVE_SOFTWARE,
    });
    const edit = await this.assetDevelopRepository
      .createGenerativeEdit(
        {
          assetId,
          ownerId: asset.ownerId,
          revisionId: revision.id,
          mode: dto.mode,
          prompt: dto.prompt,
          params: {
            ...(dto.steps !== undefined && { steps: dto.steps }),
            ...(dto.extend && { extend: dto.extend }),
            ...(dto.placement && { placement: dto.placement }),
            ...(dto.maskArtifactId && { maskArtifactId: dto.maskArtifactId }),
            ...(dto.referenceMaskArtifactId && { referenceMaskArtifactId: dto.referenceMaskArtifactId }),
          },
          seed: dto.seed ?? randomInt(0, 2_147_483_647),
          referenceAssetId: dto.referenceAssetId ?? null,
        },
        masks,
      )
      .catch(async (error: unknown) => {
        // Without its request the version could never be made: it goes, rather than waiting as an empty version.
        await this.assetDevelopRepository.discardUnstartedRevision(revision.id);
        throw error;
      });
    if (!edit) {
      // A mask was released before the edit could name it.
      await this.assetDevelopRepository.discardUnstartedRevision(revision.id);
      throw missingArtifact();
    }
    const queued = await this.queueRender(revision, asset.originalFileName).catch(async (error: unknown) => {
      // FL-1903: never queued, it could never be made or cleaned up: it goes. One already queued stays (its render is
      // recovered at startup); only a version still waiting unqueued is removed.
      await this.assetDevelopRepository.discardUnstartedRevision(revision.id);
      throw error;
    });
    return this.toGenerativeDto(edit, queued);
  }

  /** FL-871: where generative edits of this photo can run, and the ones asked for so far. */
  async listGenerativeEdits(auth: AuthDto, assetId: string): Promise<AssetGenerativeEditListResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const [local, offered, edits, asset] = await Promise.all([
      this.machineLearningRepository.generativeEditStatusLocal(),
      this.cloudMlJobService?.generativeDestination() ??
        Promise.resolve({ destinationId: null, available: false, reason: 'not-set-up' }),
      this.assetDevelopRepository.getGenerativeEdits(assetId),
      this.assetRepository.getById(assetId),
    ]);
    // A connected desktop makes it for a server that has no graphics card of its own
    const desktop =
      !local.available &&
      !!asset &&
      !!(await this.selectV3DevelopDestination('generative-edit', 'qwen-image-2.1', asset.ownerId, assetId));
    // a Locked photo is never edited on Frameleaf Cloud
    const cloud =
      offered.available && asset?.visibility === AssetVisibility.Locked
        ? { ...offered, available: false, reason: 'kept-on-this-server' }
        : offered;
    return {
      // FL-775: this server or its desktops first, then Frameleaf Cloud (which always asks first)
      generativeDestinations: [
        { destination: 'local', destinationId: null, ...(desktop ? { available: true, reason: null } : local) },
        { destination: 'cloud', ...cloud },
      ],
      edits: await Promise.all(edits.map((edit) => this.toGenerativeResponse(edit))),
    };
  }

  async getGenerativeEdit(auth: AuthDto, assetId: string, editId: string): Promise<AssetGenerativeEditResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    return this.toGenerativeResponse(await this.requireGenerativeEdit(assetId, editId));
  }

  async cancelGenerativeEdit(auth: AuthDto, assetId: string, editId: string): Promise<AssetGenerativeEditResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const edit = await this.requireGenerativeEdit(assetId, editId);
    if (edit.destination === 'cloud') {
      // FL-906: the Cloud job, if one was created, is stopped (what ran is settled by Frameleaf Cloud), and the
      // version waits no longer
      const job = await this.cloudJobOf(edit.revisionId);
      if (job) await this.mediaOperationRepository.requestCancel(job.id, edit.ownerId);
      await this.assetDevelopRepository.settleCloudGenerative(
        edit.revisionId,
        AssetDevelopRevisionStatus.Cancelled,
        null,
      );
    }
    await this.cancel(auth, assetId, edit.revisionId);
    // as it is now: a version that finished before the stop arrived is rendered, and is the caller's to keep or remove
    return this.toGenerativeResponse(await this.requireGenerativeEdit(assetId, editId));
  }

  /**
   * FL-945: cut out the person or thing tapped on another photo, for a Move in edit of this one. The other photo's
   * picture (as the generative edit will read it, at most 1,024 pixels a side) goes with the tap to the subject-matte
   * worker on this server or a computer at home, never Frameleaf Cloud. The matte is stored as a mask artifact of
   * this photo, no larger than it, and a transfer stretches it over the other photo.
   */
  async cutGenerativeSubject(
    auth: AuthDto,
    assetId: string,
    dto: AssetGenerativeSubjectDto,
    signal?: AbortSignal,
  ): Promise<AssetDevelopArtifactResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    if (asset.ownerId !== auth.user.id) throw new ForbiddenException('Only the owner can edit this photo');
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [dto.referenceAssetId] });
    await this.requireGenerativeReference(dto.referenceAssetId);
    const reference = await this.assetJobRepository.getForGenerateThumbnailJob(dto.referenceAssetId);
    if (!reference) throw new BadRequestException('The photo to take the subject from is not available');
    if (!this.mlDestinationRepository) throw new ServiceUnavailableException('Cut-outs are not available here');
    let selection;
    try {
      const destinationId = await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.StudioAi);
      selection = await selectMlDestination(
        {
          mlDestinationRepository: this.mlDestinationRepository,
          machineLearningRepository: this.machineLearningRepository,
        },
        { workload: MlWorkload.StudioAi, destinationId, jobId: null, jobName: 'generative-subject', homeOnly: true },
      );
      if (typeof this.machineLearningRepository.selectV3DesktopPool === 'function') {
        selection = await this.machineLearningRepository.selectV3DesktopPool(selection, {
          workloadKey: 'subject-matte',
          modelName: 'frameleaf-florence2-sam2.1',
          ownerId: auth.user.id,
          sourceAssetId: dto.referenceAssetId,
          priority: 10,
          requireReady: true,
        });
      }
    } catch {
      throw new ServiceUnavailableException({
        message: 'Turn on machine learning on this server or a computer at home to pick a subject',
        error: 'Service Unavailable',
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'generative-subject-unavailable',
      });
    }
    const picture = await sharp(await this.generativePicture(reference, signal))
      .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });
    // the matte is stored as a mask of this photo, so it is never larger than this photo
    const width = Math.min(picture.info.width, Number(asset.exifInfo?.exifImageWidth) || picture.info.width);
    const height = Math.min(picture.info.height, Number(asset.exifInfo?.exifImageHeight) || picture.info.height);
    // the worker makes a matte at most 512 pixels a side; it is stretched to width x height below
    const matteScale = Math.min(1, 512 / Math.max(width, height));
    const matteWidth = Math.max(1, Math.round(width * matteScale));
    const matteHeight = Math.max(1, Math.round(height * matteScale));
    const directory = await makeWorkDir('generative-subject', false);
    const frame = path.join(directory, '00000.jpg');
    let matte: Buffer | undefined;
    try {
      await writeFile(frame, picture.data, { flag: 'wx' });
      await this.machineLearningRepository.subjectMatte(
        selection,
        [frame],
        {
          seedKind: 'subject',
          seedBox: null,
          points: [{ frame: 0, x: dto.x, y: dto.y, label: 1 }],
          matteWidth,
          matteHeight,
        },
        signal
          ? AbortSignal.any([signal, AbortSignal.timeout(GENERATIVE_SUBJECT_DEADLINE_MS)])
          : AbortSignal.timeout(GENERATIVE_SUBJECT_DEADLINE_MS),
        (_index, png) => {
          matte = png;
        },
        () => {},
      );
    } catch (error) {
      if (error instanceof CutoutUnavailableError)
        throw new ServiceUnavailableException({
          message: 'This server can’t cut out a subject yet; its machine learning needs an update',
          error: 'Service Unavailable',
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          code: 'generative-subject-unavailable',
        });
      if (error instanceof CutoutWorkerError)
        throw new BadRequestException('Nothing to bring in was found there; tap the person or thing itself');
      throw error;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    if (!matte) throw new BadRequestException('Nothing to bring in was found there; tap the person or thing itself');
    const mask = await sharp(matte, { failOn: 'warning', limitInputPixels: 4096 * 4096 })
      .greyscale()
      .resize(width, height, { fit: 'fill' })
      .png()
      .toBuffer();
    const { max } = (await sharp(mask).stats()).channels[0];
    if (max === 0) throw new BadRequestException('Nothing to bring in was found there; tap the person or thing itself');
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    return this.admitGeneratedArtifact(
      auth,
      assetId,
      AssetDevelopArtifactKind.Mask,
      mask,
      !!source && (await isLockedPath(source.originalPath)),
      signal,
    );
  }

  /**
   * FL-945: Discard in the Generate panel removes a try for good: its version and what it asked for. Only a try that is
   * not the working version and that nothing is still making; the original is never touched. Its masks are released by
   * the artifact cleanup once no version names them.
   */
  async deleteGenerativeEdit(auth: AuthDto, assetId: string, editId: string): Promise<void> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const edit = await this.requireGenerativeEdit(assetId, editId);
    const files = await this.assetDevelopRepository.deleteGenerativeTry(assetId, edit.revisionId, (paths) =>
      this.queueFileDelete(paths),
    );
    if (files === 'missing') {
      throw new NotFoundException('That try was already removed');
    }
    if (files === 'in-use') {
      throw new ConflictException({
        message:
          'This try is the working version or is still being made; make another version current or stop it first',
        error: 'Conflict',
        statusCode: HttpStatus.CONFLICT,
        code: 'generative-try-in-use',
      });
    }
  }

  /** FL-906: the Frameleaf Cloud job of a generative version made there, the newest when it was asked again. */
  private async cloudJobOf(revisionId: string) {
    const [job] = await this.mediaOperationRepository.getLatestBySubject(
      MediaOperationKind.CloudMlJob,
      'restorationId',
      [revisionId],
    );
    return job;
  }

  /**
   * FL-906: what a generative edit would cost on Frameleaf Cloud. Only when this server cannot make it (FL-775:
   * this server's own card first, then Frameleaf Cloud) and never for a Locked photo. The pictures are the ones the
   * local worker would get; the photo, mask, reference and words are prepared from them here without metadata
   * (`prepareCloudGenerative`) and Frameleaf Cloud seals an estimate for exactly those. Nothing is sent and no
   * version is made until the estimate is confirmed with `POST /cloud/ml/jobs`.
   */
  async estimateGenerativeEdit(
    auth: AuthDto,
    assetId: string,
    dto: AssetGenerativeEditEstimateDto,
  ): Promise<CloudMlJobEstimateResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetEditCreate, ids: [assetId] });
    const asset = await this.requireEditableStill(assetId);
    if (asset.ownerId !== auth.user.id) throw new ForbiddenException('Only the owner can edit this photo');
    if (asset.visibility === AssetVisibility.Locked)
      throw new BadRequestException('Locked photos are only edited on this server, never on Frameleaf Cloud');
    if (dto.referenceAssetId) {
      await requireAccess(this.accessRepository, {
        auth,
        permission: Permission.AssetRead,
        ids: [dto.referenceAssetId],
      });
      await this.requireGenerativeReference(dto.referenceAssetId);
    }
    const masks = [dto.maskArtifactId, dto.referenceMaskArtifactId].filter((id): id is string => !!id);
    if (!(await this.hasMasks(assetId, masks))) throw missingArtifact();
    if ((await this.machineLearningRepository.generativeEditStatusLocal()).available) {
      throw new ConflictException({
        message: 'This server makes this edit itself; nothing is sent to Frameleaf Cloud',
        error: 'Conflict',
        statusCode: HttpStatus.CONFLICT,
        code: 'generative-local-available',
      });
    }
    if (!this.cloudMlJobService) throw new BadRequestException('Frameleaf Cloud is not set up on this server');
    if (dto.seed !== undefined || dto.steps !== undefined)
      throw new BadRequestException('Frameleaf Cloud chooses its own seed and steps; send the edit without them');
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!source) throw new NotFoundException('Asset not found');
    if (await isLockedPath(source.originalPath))
      throw new BadRequestException('Locked photos are only edited on this server, never on Frameleaf Cloud');

    const current = await this.assetDevelopRepository.getCurrent(assetId);
    const picture = await this.generativePicture(
      current?.masterPath && hasPublishedDevelopRendition(current) ? current.masterPath : source,
    );
    const size = await sharp(picture).metadata();
    const owner = { id: assetId };
    const mask = dto.maskArtifactId
      ? await this.generativeMask(owner, dto.maskArtifactId, size.width!, size.height!)
      : undefined;
    let reference: Buffer | undefined;
    let referenceMask: Buffer | undefined;
    if (dto.referenceAssetId && dto.referenceMaskArtifactId) {
      const referenceSource = await this.assetJobRepository.getForGenerateThumbnailJob(dto.referenceAssetId);
      if (!referenceSource) throw new BadRequestException('The photo to take the subject from is not available');
      reference = await this.generativePicture(referenceSource);
      const referenceSize = await sharp(reference).metadata();
      referenceMask = await this.generativeMask(
        owner,
        dto.referenceMaskArtifactId,
        referenceSize.width!,
        referenceSize.height!,
      );
    }
    const prepared = await prepareCloudGenerative({
      mode: dto.mode,
      picture,
      mask,
      extend: dto.extend,
      placement: dto.placement,
      reference,
      referenceMask,
    });

    const workDir = path.join(
      StorageCore.getNestedFolder(StorageFolder.Thumbnails, asset.ownerId, assetId),
      `cloud_ml_${randomUUID()}`,
    );
    this.storageRepository.mkdirSync(workDir);
    try {
      const files: { inputId: string; name: string; contentType: string; body: Buffer }[] = [
        { inputId: 'p1', name: 'photo.jpg', contentType: 'image/jpeg', body: prepared.photo },
        {
          inputId: 'w1',
          name: 'words.txt',
          contentType: 'text/plain',
          body: Buffer.from(cloudInstruction(dto.mode, dto.prompt), 'utf8'),
        },
        ...(prepared.mask ? [{ inputId: 'm1', name: 'mask.png', contentType: 'image/png', body: prepared.mask }] : []),
        ...(prepared.reference
          ? [{ inputId: 'r1', name: 'reference.jpg', contentType: 'image/jpeg', body: prepared.reference }]
          : []),
      ];
      const inputs = [];
      for (const file of files) {
        const filePath = path.join(workDir, file.name);
        await this.storageRepository.createFile(filePath, file.body);
        const { sha256, sizeInBytes } = await this.cryptoRepository.hashFileDigests(filePath);
        inputs.push({
          inputId: file.inputId,
          contentType: file.contentType,
          bytes: sizeInBytes,
          sha256: sha256.toString('hex'),
          path: filePath,
        });
      }
      const basePath = path.join(workDir, 'base.png');
      await this.storageRepository.createFile(basePath, prepared.base);
      const request = {
        items: [
          {
            photo: 'p1',
            instruction: 'w1',
            ...(prepared.mask && { mask: 'm1' }),
            ...(prepared.reference && { references: ['r1'] }),
            mode: dto.mode,
            width: prepared.plan.sent.width,
            height: prepared.plan.sent.height,
          },
        ],
      };
      return await this.cloudMlJobService.estimateGenerative(auth, {
        assetId,
        ownerId: asset.ownerId,
        destinationId: dto.destinationId,
        modelSku: dto.modelSku,
        workDir,
        inputs,
        request,
        generative: {
          editId: '',
          mode: dto.mode,
          basePath,
          maskPath: prepared.mask ? path.join(workDir, 'mask.png') : null,
          plan: prepared.plan,
          request: {
            prompt: dto.prompt,
            label: generativeLabel(dto),
            // Frameleaf Cloud keeps its seed and steps to itself: 0 records that none is known here
            seed: 0,
            params: {
              ...(dto.extend && { extend: dto.extend }),
              ...(dto.placement && { placement: dto.placement }),
              ...(dto.maskArtifactId && { maskArtifactId: dto.maskArtifactId }),
              ...(dto.referenceMaskArtifactId && { referenceMaskArtifactId: dto.referenceMaskArtifactId }),
            },
            masks,
            referenceAssetId: dto.referenceAssetId ?? null,
            sourceChecksumHex: Buffer.from(source.checksum).toString('hex'),
            revisionChecksumHex: (await this.currentSourceChecksum(assetId, lockedViewerOf(auth))).toString('hex'),
          },
        },
      });
    } catch (error) {
      await this.storageRepository.unlinkDir(workDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async requireGenerativeEdit(assetId: string, editId: string): Promise<AssetGenerativeEdit> {
    const edit = await this.assetDevelopRepository.getGenerativeEdit(editId);
    if (!edit || edit.assetId !== assetId) throw new NotFoundException('Generative edit not found');
    return edit;
  }

  private async hasMasks(assetId: string, ids: string[]) {
    const stored = await this.assetDevelopRepository.getArtifacts(assetId, ids);
    return stored.length === ids.length && stored.every((artifact) => artifact.kind === AssetDevelopArtifactKind.Mask);
  }

  /** A transfer's second photo: a still the library shows, never a Locked one. */
  private async requireGenerativeReference(referenceAssetId: string) {
    const reference = await this.assetRepository.getById(referenceAssetId);
    if (!reference || reference.deletedAt || reference.type !== AssetType.Image)
      throw new BadRequestException('The photo to take the subject from is not available');
    if (reference.visibility === AssetVisibility.Locked)
      throw new BadRequestException('A subject cannot be taken from a Locked photo');
    return reference;
  }

  private async toGenerativeResponse(edit: AssetGenerativeEdit): Promise<AssetGenerativeEditResponseDto> {
    const [revision, job] = await Promise.all([
      this.assetDevelopRepository.get(edit.revisionId),
      edit.destination === 'cloud' ? this.cloudJobOf(edit.revisionId) : undefined,
    ]);
    return this.toGenerativeDto(edit, revision ? this.toRevisionDto(revision) : null, job?.id ?? null);
  }

  private toGenerativeDto(
    edit: AssetGenerativeEdit,
    revision: AssetDevelopRevisionResponseDto | null,
    cloudJobId: string | null = null,
  ): AssetGenerativeEditResponseDto {
    return {
      id: edit.id,
      assetId: edit.assetId,
      revisionId: edit.revisionId,
      mode: edit.mode,
      prompt: edit.prompt,
      seed: edit.seed,
      model: edit.model,
      destination: edit.destination,
      referenceAssetId: edit.referenceAssetId,
      cloudJobId,
      createdAt: asDateTimeString(edit.createdAt),
      unsaved: edit.unsavedAt !== null,
      baselineRevisionId: edit.baselineRevisionId,
      revision,
    };
  }

  /** `sourceAssetId`: the one photo the work reads; left out when it reads another photo as well. */
  private async selectV3DevelopDestination(
    workloadKey: string,
    modelName: string,
    ownerId: string,
    sourceAssetId?: string,
  ) {
    if (
      !this.mlDestinationRepository ||
      typeof this.mlDestinationRepository.getAll !== 'function' ||
      typeof this.machineLearningRepository.selectV3DesktopPool !== 'function'
    ) {
      return null;
    }
    try {
      const destinationId = await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.StudioAi);
      const selection = await selectMlDestination(
        {
          mlDestinationRepository: this.mlDestinationRepository,
          machineLearningRepository: this.machineLearningRepository,
        },
        {
          workload: MlWorkload.StudioAi,
          destinationId,
          jobId: null,
          jobName: `develop-${workloadKey}`,
          desktopPool: 'only',
          ownerId,
        },
      );
      const pooled = await this.machineLearningRepository.selectV3DesktopPool(selection, {
        workloadKey,
        modelName,
        ownerId,
        sourceAssetId,
        priority: 10,
        requireReady: true,
      });
      return pooled.desktopTask ? pooled : null;
    } catch {
      return null;
    }
  }

  /**
   * FL-871: make a generative version's master on the instance-local worker. It edits the version the photo shows
   * now (or the original), at most 8,192 pixels a side; the PNG that comes back is kept as the version's master
   * beside the original, which is only read. A worker that cannot make generative edits fails the render with a
   * clear message; the job's retry asks again.
   */
  private async generateMaster(
    revision: AssetDevelopRevision,
    source: DevelopSource,
    made: { master?: string },
    edit: AssetGenerativeEdit | undefined,
  ): Promise<AssetDevelopRevision> {
    if (!edit) throw new DevelopSourceChanged('The developed file of this version is missing');
    // FL-906: Frameleaf Cloud makes this edit's master; this server never makes it in its place
    if (edit.destination === 'cloud')
      throw new DevelopSourceChanged('This edit is made on Frameleaf Cloud; make it again to try once more');
    // The worker may take many minutes (the first edit downloads the model). The heartbeat keeps the render's lease,
    // and a cancel or a lost claim it finds stops the request to the worker.
    const stop = new AbortController();
    const outer = jobSignal();
    const signal = outer ? AbortSignal.any([outer, stop.signal]) : stop.signal;
    const asset = { id: revision.assetId, ownerId: revision.ownerId };
    const params = edit.params as {
      steps?: number;
      extend?: unknown;
      placement?: number[];
      maskArtifactId?: string;
      referenceMaskArtifactId?: string;
    };
    const current = await this.assetDevelopRepository.getCurrent(revision.assetId);
    const image = await this.generativePicture(
      current?.masterPath && hasPublishedDevelopRendition(current) ? current.masterPath : source,
      signal,
    );
    const size = await sharp(image).metadata();
    const mask = params.maskArtifactId
      ? await this.generativeMask(asset, params.maskArtifactId, size.width!, size.height!)
      : undefined;
    let reference: Buffer | undefined;
    let referenceMask: Buffer | undefined;
    if (edit.referenceAssetId && params.referenceMaskArtifactId) {
      // Checked again now: a partner may have stopped sharing, or the photo become Locked, since it was asked for.
      const owner = { user: { id: edit.ownerId } } as AuthDto;
      const readable = await checkAccess(this.accessRepository, {
        auth: owner,
        permission: Permission.AssetRead,
        ids: [edit.referenceAssetId],
      });
      if (!readable.has(edit.referenceAssetId))
        throw new BadRequestException('The photo to take the subject from is no longer shared with you');
      await this.requireGenerativeReference(edit.referenceAssetId);
      const referenceSource = await this.assetJobRepository.getForGenerateThumbnailJob(edit.referenceAssetId);
      if (!referenceSource) throw new BadRequestException('The photo to take the subject from is not available');
      reference = await this.generativePicture(referenceSource, signal);
      const referenceSize = await sharp(reference).metadata();
      referenceMask = await this.generativeMask(
        asset,
        params.referenceMaskArtifactId,
        referenceSize.width!,
        referenceSize.height!,
      );
    }
    await this.progress(revision.id, 10);
    let stopped: unknown;
    const heartbeat = globalThis.setInterval(() => {
      this.progress(revision.id, 10).catch((error: unknown) => {
        stopped ??= error;
        stop.abort(error);
      });
    }, GENERATIVE_HEARTBEAT_MS);
    let result;
    try {
      const desktopSelection = await this.selectV3DevelopDestination(
        'generative-edit',
        'qwen-image-2.1',
        revision.ownerId,
        edit.referenceAssetId ? undefined : revision.assetId,
      );
      const editInput = {
        params: {
          mode: edit.mode,
          prompt: edit.prompt,
          seed: edit.seed,
          ...(params.steps !== undefined && { steps: params.steps }),
          ...(params.extend !== undefined && { extend: params.extend }),
          ...(params.placement && { placement: params.placement }),
        },
        image,
        mask,
        reference,
        referenceMask,
      };
      result =
        desktopSelection && typeof this.machineLearningRepository.generativeEdit === 'function'
          ? await this.machineLearningRepository
              .generativeEdit(desktopSelection, editInput, signal)
              .catch((error: unknown) => {
                signal.throwIfAborted();
                this.logger.warn(`Generate failed on a desktop, making it here: ${error}`);
                return this.machineLearningRepository.generativeEditLocal(editInput, signal);
              })
          : await this.machineLearningRepository.generativeEditLocal(editInput, signal);
    } catch (error) {
      if (stopped) throw stopped;
      if (error instanceof GenerativeEditUnavailableError)
        throw new Error(
          `This server cannot make generative edits now${error.reason ? ` (${error.reason})` : ''}; retry once its machine learning worker can`,
          { cause: error },
        );
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
    const picture = await sharp(result.png, { failOn: 'warning', limitInputPixels: 16_384 * 16_384 }).metadata();
    if (picture.format !== 'png' || picture.width !== result.width || picture.height !== result.height)
      throw new Error('The machine learning worker returned an invalid picture');

    const masterPath = path.join(
      StorageCore.getNestedFolder(StorageFolder.Thumbnails, revision.ownerId, revision.assetId),
      `${revision.assetId}_develop_generative_${randomUUID()}.png`,
    );
    this.storageRepository.mkdirSync(path.dirname(masterPath));
    let attached: 'attached' | 'taken' | 'stale' | undefined;
    try {
      await this.storageRepository.createFile(masterPath, result.png);
      await this.signAiDevelopFile(masterPath, source, {
        description: generativeLabel(edit),
        digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      });
      const renditionChecksum = await this.cryptoRepository.hashFile(masterPath, 'sha256');
      // Attach only while this attempt still holds the render and the edit is not cancelled.
      await this.progress(revision.id, 20);
      attached = await this.assetDevelopRepository.attachGenerativeMaster({
        revisionId: revision.id,
        attempt: revision.attempts,
        editId: edit.id,
        masterPath,
        renditionChecksum,
        model: result.model,
        destination: 'local',
      });
      if (attached === 'stale') {
        // Lost the render or cancelled since the check above: the attempt that holds it decides.
        if (await this.assetDevelopRepository.isCancelRequested(revision.id)) throw new DevelopRenderCancelled();
        throw new DevelopAttemptSuperseded('A newer attempt holds this version');
      }
      if (attached === 'taken') {
        // An earlier attempt attached its master first: this one publishes that one.
        const current = await this.assetDevelopRepository.get(revision.id);
        if (!current?.masterPath) throw new Error('This version changed while it was made');
        made.master = current.masterPath;
        return { ...revision, masterPath: current.masterPath, renditionChecksum: current.renditionChecksum };
      }
      made.master = masterPath;
      return { ...revision, masterPath, renditionChecksum };
    } finally {
      // A file that never became the version's master is not kept.
      if (attached !== 'attached') await this.discard([masterPath]);
    }
  }

  /** A photo for the worker: a version's master, or an original (a RAW developed), upright, sRGB, as a PNG. */
  private async generativePicture(input: string | DevelopSource, signal?: AbortSignal): Promise<Buffer> {
    const file = typeof input === 'string' ? input : input.originalPath;
    // FL-721 (spec §8.2): a sealed file is read from a plain copy
    return withPlainCopy(file, async (plain) => {
      const decoded =
        typeof input === 'string' ? plain : await this.orientedOriginal({ ...input, originalPath: plain }, signal);
      return sharp(decoded, { failOn: 'error', limitInputPixels: 200_000_000 })
        .rotate()
        .resize(GENERATIVE_MAX_EDGE, GENERATIVE_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
        .toColourspace('srgb')
        .removeAlpha()
        .png()
        .toBuffer();
    });
  }

  /** FL-871: a cancelled generative edit's master, made by any attempt, goes; an imported or current one stays. */
  private async releaseCancelledGenerative(id: string) {
    const revision = await this.assetDevelopRepository.get(id);
    if (revision?.kind !== AssetDevelopRevisionKind.External || !revision.masterPath || revision.isCurrent) return;
    if (!(await this.assetDevelopRepository.getGenerativeEditOfRevision(id))) return;
    // Cleared only if it is still cancelled and holds that file: a retry that requeued it meanwhile keeps it.
    if (await this.assetDevelopRepository.clearCancelledGenerativeMaster(id, revision.masterPath))
      await this.discard([revision.masterPath]);
  }

  /** A mask artifact as a greyscale PNG the size of the picture it covers. */
  private async generativeMask(asset: { id: string }, artifactId: string, width: number, height: number) {
    const [artifact] = await this.assetDevelopRepository.getArtifacts(asset.id, [artifactId]);
    if (artifact?.kind !== AssetDevelopArtifactKind.Mask) throw missingArtifact();
    return withPlainCopy(artifact.path, (plain) =>
      sharp(plain, { failOn: 'error' }).greyscale().resize(width, height, { fit: 'fill' }).png().toBuffer(),
    );
  }

  /** Clean Up Remove's inputs: the area's window of the oriented original, and its mask. */
  private async fillInputs(
    source: DevelopSource,
    dto: AssetDevelopFillGenerateDto,
    signal?: AbortSignal,
    reach?: number,
  ) {
    const input = await this.orientedOriginal(source, signal);
    const metadata = await sharp(input, { failOn: 'error', limitInputPixels: 200_000_000 }).metadata();
    const swapped = (metadata.orientation ?? 1) >= 5 && !Buffer.isBuffer(input);
    const original = {
      width: (swapped ? metadata.height : metadata.width) ?? 0,
      height: (swapped ? metadata.width : metadata.height) ?? 0,
    };
    const area = { region: dto.region, strokes: dto.strokes, feather: dto.feather };
    const box = cleanupOperationBox(
      {
        ...area,
        id: 'fill',
        method: AssetDevelopCleanupMethod.Remove,
        enabled: true,
        blockSize: 0.02,
        strokes: dto.strokes && normalizeStrokes(dto.strokes, false),
      },
      original,
    );
    if (!(original.width > 0 && original.height > 0) || box.right <= box.left || box.bottom <= box.top) {
      throw new BadRequestException('The area to remove is empty');
    }
    const fill = developFillWindow(box, original, undefined, reach);
    const { window } = fill;
    const image = await sharp(input, { failOn: 'error', limitInputPixels: 200_000_000 })
      .rotate()
      .extract({
        left: window.left,
        top: window.top,
        width: window.right - window.left,
        height: window.bottom - window.top,
      })
      .resize(fill.width, fill.height, { fit: 'fill' })
      .toColourspace('srgb')
      .removeAlpha()
      .png()
      .toBuffer();
    const mask = await sharp(Buffer.from(developFillMask(area, original, fill)), {
      raw: { width: fill.width, height: fill.height, channels: 1 },
    })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    return { image, mask, fill, original };
  }

  /** The original to compute on: the file itself, or a RAW developed by LibRaw (orientation applied). */
  private async orientedOriginal(source: DevelopSource, signal?: AbortSignal): Promise<string | Buffer> {
    const isRaw = mimeTypes.isRaw(source.originalFileName);
    return isRaw ? renderRawWithLibRaw(source.originalPath, signal) : source.originalPath;
  }

  /** FL-721 (spec §7.2): a Locked item's new develop artifact (a mask or a fill) is sealed after it is written. */
  private queueArtifactSeal(assetId: string) {
    return queueLockedSealFor({ asset: this.assetRepository, job: this.jobRepository, logger: this.logger }, [assetId]);
  }

  /** A bitmap the server generated goes through the same admission as an uploaded one. */
  private async admitGeneratedArtifact(
    auth: AuthDto,
    assetId: string,
    kind: AssetDevelopArtifactKind,
    png: Buffer,
    sealed: boolean,
    signal?: AbortSignal,
  ) {
    // FL-721 M6: a mask or Clean Up fill of an encrypted original stays in the RAM-backed Locked folder
    const directory = await makeWorkDir('develop-artifact', sealed);
    const file = path.join(directory, 'artifact.png');
    try {
      await writeFile(file, png, { flag: 'wx' });
      signal?.throwIfAborted();
      return await this.uploadArtifact(auth, assetId, { kind }, { path: file, size: png.length });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /** FL-233: write an artifact's file; the same bitmap written at the same time keeps the first. */
  private async writeArtifactFile(target: string, data: Buffer) {
    try {
      await this.storageRepository.createFile(target, data);
    } catch (error: any) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  /**
   * FL-233: record a stored artifact (or restart its grace period). A deletion queued by an earlier
   * release may have run between finding the file and recording it; the recorded row now protects
   * the path, so the file is written again if it went.
   */
  private async recordArtifact(
    asset: { id: string; ownerId: string },
    id: string,
    kind: AssetDevelopArtifactKind,
    target: string,
    normalized: { data: Buffer; width: number; height: number },
  ) {
    await this.assetDevelopRepository.addArtifact({
      assetId: asset.id,
      id,
      ownerId: asset.ownerId,
      kind,
      path: target,
      bytes: normalized.data.length,
      width: normalized.width,
      height: normalized.height,
    });
    if (!(await this.storageRepository.checkFileExists(target))) {
      this.storageRepository.mkdirSync(path.dirname(target));
      await this.writeArtifactFile(target, normalized.data);
    }
  }

  /** FL-233: a mask no larger than the original (either way round), a fill within the fill bounds. */
  private artifactSizeAllowed(
    asset: { exifInfo?: { exifImageWidth?: number | null; exifImageHeight?: number | null } | null },
    kind: AssetDevelopArtifactKind,
    size: { width: number; height: number },
  ) {
    const long = Math.max(size.width, size.height);
    const short = Math.min(size.width, size.height);
    if (kind === AssetDevelopArtifactKind.Fill) {
      return long <= DEVELOP_ARTIFACT_FILL_MAX_SIDE && size.width * size.height <= DEVELOP_ARTIFACT_FILL_MAX_PIXELS;
    }
    const width = asset.exifInfo?.exifImageWidth ?? 0;
    const height = asset.exifInfo?.exifImageHeight ?? 0;
    if (width > 0 && height > 0) {
      return long <= Math.max(width, height) && short <= Math.min(width, height);
    }
    return long <= DEVELOP_ARTIFACT_MASK_MAX_SIDE;
  }

  /**
   * FL-233: refuse a recipe whose active masks or enabled Clean Up need an artifact this photo does
   * not have (or has as the other kind). Both recipe versions reference owner-bound artifacts. Call after `assertRenderableDevelopRecipe`.
   */
  private async requireArtifacts(asset: { id: string; ownerId: string }, recipe: unknown, auth?: AuthDto) {
    const parsed = assertRenderableDevelopRecipe(recipe);
    // Preserve discriminated-union narrowing for the HDR renderer.
    // eslint-disable-next-line unicorn/prefer-includes-over-repeated-comparisons
    if (parsed.version === 3 || parsed.version === 4 || parsed.version === 5 || parsed.version === 6)
      await this.requireHdrRenderer(parsed);
    const needed =
      parsed.version === 2
        ? {
            mask: (parsed.masks ?? []).filter((mask) => mask.enabled && mask.artifact).map((mask) => mask.artifact!),
            fill: [] as string[],
          }
        : developRenderArtifacts(parsed);
    if (parsed.version === 1 && parsed.keyFrame) {
      await this.requireMotionClip(asset, parsed.keyFrame.timeMs, auth);
    }
    const wanted = [...new Set([...needed.mask, ...needed.fill])];
    const stored = await this.assetDevelopRepository.getArtifacts(asset.id, wanted);
    const kinds = new Map(stored.map((artifact) => [artifact.id, artifact.kind]));
    if (
      needed.mask.some((id) => kinds.get(id) !== AssetDevelopArtifactKind.Mask) ||
      needed.fill.some((id) => kinds.get(id) !== AssetDevelopArtifactKind.Fill)
    ) {
      throw missingArtifact();
    }
  }

  /** FL-233: decode the artifacts a render needs; a missing one refuses the render. */
  private async loadArtifacts(
    asset: { id: string; ownerId: string },
    ids: string[],
    kind: AssetDevelopArtifactKind,
    viewerId: string | null | undefined,
    verify = false,
  ): Promise<Map<string, DevelopBitmap>> {
    const bitmaps = new Map<string, DevelopBitmap>();
    const wanted = [...new Set(ids)];
    const stored = await this.assetDevelopRepository.getArtifacts(asset.id, wanted);
    if (stored.length !== wanted.length || stored.some((artifact) => artifact.kind !== kind)) {
      throw missingArtifact();
    }
    for (const artifact of stored) {
      if (
        verify &&
        (artifact.ownerId !== asset.ownerId ||
          (await this.hashPlain(artifact.path, viewerId)).toString('hex') !== artifact.id)
      ) {
        throw new BadRequestException({
          message: 'The develop artifact changed or is not owned by this photo',
          code: 'develop_artifact_changed',
        });
      }
      bitmaps.set(
        artifact.id,
        // FL-721: a sealed artifact is decoded from a plain copy
        await withPlainCopy(artifact.path, (path) => this.mediaRepository.decodeDevelopArtifact(path, kind), {
          viewerId,
        }),
      );
    }
    return bitmaps;
  }

  /** FL-179: revisions of removed assets that were left while fork writes were refused. */
  @OnEvent({ name: 'NightlyDatabaseCleanup' })
  async onNightlyDatabaseCleanup() {
    try {
      await this.assetDevelopRepository.releaseRemovedAssetRevisions((files) => this.queueFileDelete(files));
    } catch (error: any) {
      this.logger.warn(`Develop revision cleanup deferred: ${error}`);
    }
    // FL-233: artifacts of removed photos, and those no saved version used for a week
    try {
      await this.assetDevelopRepository.releaseArtifacts((files) => this.queueFileDelete(files), {
        unreferencedBefore: new Date(Date.now() - DEVELOP_ARTIFACT_UNREFERENCED_GRACE_MS),
      });
    } catch (error: any) {
      this.logger.warn(`Develop artifact cleanup deferred: ${error}`);
    }
  }

  private async queueFileDelete(files: string[]) {
    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files } });
  }

  private async queueRender(revision: AssetDevelopRevision, label: string): Promise<AssetDevelopRevisionResponseDto> {
    if (revision.kind === AssetDevelopRevisionKind.Recipe) {
      assertRenderableDevelopRecipe(revision.recipe);
      await this.requireArtifacts({ id: revision.assetId, ownerId: revision.ownerId }, revision.recipe);
    }
    // A person asking for a render starts afresh: it gets its own automatic retry.
    const queued = await this.assetDevelopRepository.update(revision.id, {
      status: AssetDevelopRevisionStatus.Queued,
      progress: 0,
      error: null,
      cancelRequested: false,
      attempts: 0,
    });
    // FL-43: the render is a job in Activity, named by the photo, pointing at this version.
    await this.editOperations.queue({
      ownerId: revision.ownerId,
      edit: EditOperationEdit.PhotoVersion,
      assetId: revision.assetId,
      label,
      revisionId: revision.id,
      job: { name: JobName.AssetDevelopRender, data: { id: revision.id } },
    });
    return this.toRevisionDto(queued ?? revision);
  }

  /** Whether a still is HDR: the stored encoding when known, else read from the original. RAW is never HDR here. */
  private async isHdrSource(
    asset: {
      originalPath: string;
      originalFileName: string;
      exifInfo?: { imageEncoding?: { dynamicRange: string } | null } | null;
    },
    // a request passes its viewer, who must be allowed a Locked photo's key; a job reads with any loaded key
    viewer: { viewerId?: string | null } = {},
  ) {
    if (mimeTypes.isRaw(asset.originalFileName)) return false;
    const stored = asset.exifInfo?.imageEncoding;
    if (stored && stored.dynamicRange !== 'unknown') return stored.dynamicRange === 'hdr';
    try {
      // a Locked original is sealed on disk: inspect a plain copy, as the render does
      const encoding = await withPlainCopy(
        asset.originalPath,
        (path) => this.mediaRepository.inspectImageEncoding(path),
        viewer,
      );
      return encoding?.dynamicRange === 'hdr';
    } catch (error) {
      // An original too large for the HDR codec to read cannot be rendered in HDR either: it stays an SDR edit.
      if (error instanceof SharpResourceLimitError) return false;
      throw error;
    }
  }

  private async requireEditableStill(assetId: string) {
    const asset = await this.assetRepository.getById(assetId, { exifInfo: true });
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }
    if (asset.type !== AssetType.Image) {
      throw new BadRequestException('Develop recipes apply to images; videos use the video editor');
    }
    if (asset.deletedAt) {
      throw new BadRequestException('Restore the photo from the trash before editing it');
    }
    if (asset.visibility === AssetVisibility.Hidden) {
      // The still half of a pair or another item the library keeps out of view: it is edited
      // through the item people see, never on its own.
      throw new BadRequestException('This item is not shown in the library and cannot be edited on its own');
    }
    if (asset.isOffline) {
      throw new BadRequestException('The original file is offline and cannot be rendered');
    }
    if (asset.exifInfo?.projectionType === 'EQUIRECTANGULAR') {
      throw new BadRequestException('Editing panorama media is not supported');
    }
    const name = asset.originalFileName.toLowerCase();
    if (name.endsWith('.gif') || name.endsWith('.svg')) {
      throw new BadRequestException('Editing GIF and SVG images is not supported');
    }
    return asset;
  }

  private async requireRevision(assetId: string, revisionId: string): Promise<AssetDevelopRevision> {
    const revision = await this.assetDevelopRepository.get(revisionId);
    if (!revision || revision.assetId !== assetId) {
      throw new NotFoundException('Develop version not found');
    }
    return revision;
  }

  /**
   * Rendered files sit beside the asset's other derived images, named by revision so two
   * versions never share a path and a re-render of one version can never overwrite another.
   */
  private getOutputPaths(
    source: Pick<DevelopSource, 'id' | 'ownerId'>,
    revision: Pick<AssetDevelopRevision, 'id' | 'recipeVersion'>,
    image: SystemConfig['image'],
  ) {
    const base = StorageCore.getNestedFolder(StorageFolder.Thumbnails, source.ownerId, source.id);
    const hdr = [3, 4, 5, 6].includes(revision.recipeVersion);
    const renditionId = `${revision.id}_${randomUUID()}`;
    return {
      hdrMaster: attemptOutputPath(path.join(base, `${source.id}_develop_${renditionId}_master_hdr.jpg`)),
      hdrPreview: attemptOutputPath(path.join(base, `${source.id}_develop_${renditionId}_preview_hdr.jpg`)),
      master: attemptOutputPath(
        path.join(base, `${source.id}_develop_${renditionId}_master.${hdr ? 'jpeg' : image.fullsize.format}`),
      ),
      preview: attemptOutputPath(
        path.join(base, `${source.id}_develop_${renditionId}_preview.${hdr ? 'jpeg' : image.preview.format}`),
      ),
      thumbnail: attemptOutputPath(
        path.join(base, `${source.id}_develop_${renditionId}_thumbnail.${image.thumbnail.format}`),
      ),
    };
  }

  /** FL-2104: the small thumbnail of a version and its thumbhash, from its (plain) preview. */
  private async makeVersionThumbnail(previewPath: string, thumbnailPath: string, image: SystemConfig['image']) {
    this.storageRepository.mkdirSync(path.dirname(thumbnailPath));
    const { format, quality, size, progressive } = image.thumbnail;
    const options = { colorspace: image.colorspace, processInvalidImages: false };
    await this.mediaRepository.generateThumbnail(
      previewPath,
      { ...options, format, quality, size, progressive: !!progressive && format !== ImageFormat.Webp },
      thumbnailPath,
    );
    return { thumbnailPath, thumbhash: await this.mediaRepository.generateThumbhash(thumbnailPath, options) };
  }

  /**
   * FL-2099, FL-2102, FL-2104: another version (or the original) is the current one. Its size and thumbhash become
   * the photo's, so every page shows the new picture in its own shape. `JobService` then tells the owner's open pages.
   */
  @OnEvent({ name: 'AssetDevelopCurrentChanged', workers: [FrameleafWorker.Api, FrameleafWorker.Microservices] })
  async showSavedVersion({ assetId }: ArgOf<'AssetDevelopCurrentChanged'>): Promise<void> {
    const [saved] = await this.assetRepository.getSavedDevelops([assetId]);
    await (saved?.previewPath && hasPublishedDevelopRendition(saved)
      ? this.showVersion(assetId, saved.id, saved.previewPath, saved.thumbnailPath)
      : this.showOriginal(assetId));
  }

  private async showVersion(assetId: string, id: string, previewPath: string, thumbnailPath: string | null) {
    const source = thumbnailPath ? undefined : await this.assetRepository.getById(assetId);
    if (source) {
      const { image } = await this.getConfig();
      const output = this.getOutputPaths(source, { id, recipeVersion: 1 }, image).thumbnail;
      // FL-721: a sealed preview is read from a plain copy, and the new file is sealed after
      const made = await withPlainCopy(previewPath, (plain) => this.makeVersionThumbnail(plain, output, image));
      if (await this.assetDevelopRepository.keepVersionThumbnail(id, previewPath, output, made.thumbhash)) {
        await queueLockedSealFor({ asset: this.assetRepository, job: this.jobRepository, logger: this.logger }, [
          assetId,
        ]);
      } else {
        await this.discard([output]);
      }
    }
    await this.assetDevelopRepository.applySavedVersion(assetId);
  }

  /** The size and thumbhash of the original, or of the older edit made before versions, read from its own files. */
  private async showOriginal(assetId: string) {
    const asset = await this.assetJobRepository.getForGenerateThumbnailJob(assetId);
    if (!asset || asset.type !== AssetType.Image) {
      return;
    }
    const { width, height } = getOutputDimensions(asset.edits, getDimensions(asset.exifInfo));
    const file = [AssetFileType.Thumbnail, AssetFileType.Preview]
      .map((type) => asset.files.find((item) => item.type === type && item.isEdited === asset.edits.length > 0))
      .find(Boolean);
    const { image } = await this.getConfig();
    const thumbhash =
      file &&
      (await withPlainCopy(file.path, (plain) =>
        this.mediaRepository.generateThumbhash(plain, { colorspace: image.colorspace, processInvalidImages: false }),
      ));
    await this.assetRepository.update({
      id: assetId,
      ...(width > 0 && height > 0 && { width, height }),
      ...(thumbhash && { thumbhash }),
    });
    // a version saved while those files were read is the one shown
    await this.assetDevelopRepository.applySavedVersion(assetId);
  }

  /** FL-2104: versions saved before versions had a thumbnail get one, a few photos a pass. */
  async addMissingVersionThumbnails(): Promise<void> {
    for (const assetId of await this.assetDevelopRepository.getAssetsMissingVersionThumbnail(VERSION_THUMBNAIL_BATCH)) {
      try {
        await this.showSavedVersion({ assetId });
      } catch (error) {
        this.logger.warn(`No thumbnail yet for the saved version of ${assetId}: ${error}`);
      }
    }
  }

  private async decodeSource(
    source: DevelopSource,
    image: SystemConfig['image'],
    viewerId: string | null | undefined,
    size?: number,
    keyframe?: { timeMs: number },
  ) {
    if (keyframe) {
      return this.decodeKeyframe(source, keyframe.timeMs, viewerId, size);
    }
    const isRaw = mimeTypes.isRaw(source.originalFileName);
    if (!isRaw) {
      // An original too large for the HDR codec to read renders as SDR when it is not one of the codec's formats
      // (a big TIFF). A JPEG, HEIC or AVIF that large may be HDR and nothing here can tell: it is refused.
      const encoding = await this.mediaRepository.inspectImageEncoding(source.originalPath).catch((error) => {
        if (error instanceof SharpResourceLimitError && !/\.(jpe?g|hei[cf]|hif|avif)$/i.test(source.originalFileName))
          return;
        throw error;
      });
      // Every HDR photo is carried to an HDR recipe before any render, so reaching here is a bug. Failing is what keeps
      // the SDR renderer from flattening an HDR photo without saying so.
      if (encoding?.dynamicRange === 'hdr') throw new Error('HDR source reached the SDR develop renderer');
    }
    const colorspace = this.isSRGB(source.exifInfo) ? Colorspace.Srgb : image.colorspace;
    // Camera JPEGs are preview evidence, never develop source. LibRaw applies orientation once.
    const input = isRaw ? await renderRawWithLibRaw(source.originalPath, jobSignal()) : source.originalPath;
    const { data, info } = await this.mediaRepository.decodeImage(input, {
      colorspace,
      processInvalidImages: false,
      // The result is saved as a picture of its own, so the small preview inside a file is no source for it.
      ladder: 'pixels',
      size,
    });
    return { data, info: info as RawImageInfo, colorspace };
  }

  /**
   * Live and Motion Photos: the motion clip a key frame is taken from. The clip must be this photo's own
   * (same owner) and the time inside it; anything else refuses the recipe before a render is queued.
   */
  private async requireMotionClip(
    asset: { id: string; ownerId: string },
    timeMs: number,
    auth?: AuthDto,
    permission = Permission.AssetEditCreate,
  ) {
    const still = await this.assetRepository.getById(asset.id);
    const clip = still?.livePhotoVideoId ? await this.assetRepository.getById(still.livePhotoVideoId) : undefined;
    if (auth && clip) await requireAccess(this.accessRepository, { auth, permission, ids: [clip.id] });
    const motion = still?.livePhotoVideoId
      ? await this.assetJobRepository.getForVideoConversion(still.livePhotoVideoId)
      : undefined;
    if (
      !clip ||
      clip.deletedAt ||
      clip.isOffline ||
      (!auth && clip.isLocked) ||
      !motion ||
      motion.id !== still?.livePhotoVideoId ||
      clip.id !== motion.id ||
      motion.ownerId !== asset.ownerId ||
      clip.ownerId !== asset.ownerId
    ) {
      throw new BadRequestException({
        message: 'Only a Live or Motion Photo has a motion clip to take a key frame from',
        code: 'develop_key_frame_unavailable',
      });
    }
    // the stored format carries asset.duration, which is in milliseconds
    const duration = motion.format.duration;
    if (Number.isFinite(duration) && duration > 0 && timeMs >= duration) {
      throw new BadRequestException({
        message: 'The key frame is past the end of the motion clip',
        code: 'develop_key_frame_out_of_range',
      });
    }
    return motion;
  }

  /** The key frame as the develop source: one PNG frame of the motion clip, decoded like a still (sRGB). */
  private async decodeKeyframe(
    source: DevelopSource,
    timeMs: number,
    viewerId: string | null | undefined,
    size?: number,
    clip?: NonNullable<Awaited<ReturnType<AssetJobRepository['getForVideoConversion']>>>,
  ) {
    const motion = clip ?? (await this.requireMotionClip(source, timeMs));
    const { ffmpeg } = await this.getConfig();
    // FL-721 M6: a frame of an encrypted motion part stays in the RAM-backed Locked folder
    const folder = await makeWorkDir('key-frame', await isLockedPath(motion.originalPath));
    try {
      const output = path.join(folder, 'frame.png');
      // FL-721 (spec §8.2): a sealed motion part is read from a plain copy
      await withPlainCopy(
        motion.originalPath,
        (input) =>
          this.mediaRepository.transcode(input, output, getKeyframeCommand(ffmpeg, motion.videoStream, timeMs)),
        { viewerId },
      );
      const { data, info } = await this.mediaRepository.decodeImage(output, {
        colorspace: Colorspace.Srgb,
        processInvalidImages: false,
        size,
      });
      return { data, info: info as RawImageInfo, colorspace: Colorspace.Srgb };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private async renderRecipe(
    decoded: { data: Buffer; info: RawImageInfo },
    recipe: ReturnType<typeof renderDevelopProjection>,
    seed: number,
    asset: { id: string; ownerId: string },
    viewerId: string | null | undefined,
  ) {
    // FL-233: Clean Up works on the original, before every other step
    const cleanup = (recipe.cleanup ?? []).filter((op) => op.enabled);
    if (cleanup.length > 0) {
      const fills = await this.loadArtifacts(
        asset,
        developCleanupArtifacts(cleanup),
        AssetDevelopArtifactKind.Fill,
        viewerId,
      );
      applyDevelopCleanup(decoded.data, decoded.info as never, cleanup, fills);
    }
    const geometry = planDevelopGeometry(recipe, decoded.info.width, decoded.info.height);
    const shaped = await this.mediaRepository.renderDevelopGeometry(decoded.data, decoded.info, geometry);
    const { params, look } = effectiveDevelop(recipe);
    applyDevelopTone(shaped.data, shaped.info, params, look, seed + 1);
    const bitmaps = await this.loadArtifacts(
      asset,
      developMaskArtifacts(recipe.masks),
      AssetDevelopArtifactKind.Mask,
      viewerId,
    );
    applyDevelopMasks(shaped.data, shaped.info, recipe.masks, maskMappingFor(geometry), bitmaps);
    const detail = planDevelopDetail(params, { width: shaped.info.width, height: shaped.info.height });
    return { data: shaped.data, info: shaped.info, detail };
  }

  private async renderNativeRecipe(
    source: DevelopSource,
    recipe: DarktableDevelopRecipe,
    viewerId: string | null | undefined,
    revisionId?: string,
    signal?: AbortSignal,
    previewSize?: number,
  ) {
    if (!mimeTypes.isRaw(source.originalFileName)) {
      throw new BadRequestException('Native develop recipes require a RAW original');
    }
    if (revisionId) {
      await this.progress(revisionId, 10);
    }
    return this.withRenderCancellation(revisionId, signal, async (abort) => {
      const artifacts = (recipe.masks ?? [])
        .filter((mask) => mask.enabled && mask.artifact)
        .map((mask) => mask.artifact!);
      const bitmaps = await this.loadArtifacts(source, artifacts, AssetDevelopArtifactKind.Mask, viewerId);
      const buffer = await renderDarktable(source.originalPath, recipe, abort, bitmaps, previewSize);
      const { width, height } = await this.mediaRepository.getImageMetadata(buffer);
      abort.throwIfAborted();
      return {
        data: buffer,
        nativeBuffer: buffer,
        info: { width, height, channels: 3 } as RawImageInfo,
        colorspace: Colorspace.Srgb,
        detail: { median: 0 as const },
      };
    });
  }

  /** Imported native pixels form the baseline. Later quick edits remain relative and preserve the history. */
  private async renderImportedNative(
    source: DevelopSource,
    recipe: ReturnType<typeof renderDevelopProjection>,
    viewerId: string | null | undefined,
    seed: number,
    revisionId?: string,
    signal?: AbortSignal,
    previewSize?: number,
  ): Promise<{
    data: Buffer;
    nativeBuffer?: Buffer;
    info: RawImageInfo;
    colorspace: Colorspace;
    detail: ReturnType<typeof planDevelopDetail>;
  }> {
    const history = nativeHistoryForRecipe(recipe)!;
    if (!mimeTypes.isRaw(source.originalFileName))
      throw new BadRequestException('Native develop recipes require a RAW original');
    return this.withRenderCancellation(revisionId, signal, async (abort) => {
      // Quick edits on top (crop, detail) are applied here afterwards and need the full frame to work from.
      // ponytail: those previews stay full resolution; scale the box by the crop if they prove too slow.
      const size = isIdentityDevelop(recipe) ? previewSize : undefined;
      const buffer = await renderDarktableHistory(source.originalPath, history, abort, size);
      if (isIdentityDevelop(recipe)) {
        const { width, height } = await this.mediaRepository.getImageMetadata(buffer);
        return {
          data: buffer,
          nativeBuffer: buffer,
          info: { width, height, channels: 3 } as RawImageInfo,
          colorspace: Colorspace.Srgb,
          detail: { median: 0 },
        };
      }
      const decoded = await this.mediaRepository.decodeImage(buffer, {
        colorspace: Colorspace.Srgb,
        processInvalidImages: false,
        ladder: 'pixels',
      });
      const rendered = await this.renderRecipe(
        { data: decoded.data, info: decoded.info as RawImageInfo },
        recipe,
        seed,
        source,
        viewerId,
      );
      abort.throwIfAborted();
      return { ...rendered, colorspace: Colorspace.Srgb };
    });
  }

  private async withRenderCancellation<T>(
    revisionId: string | undefined,
    signal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ) {
    const controller = new AbortController();
    const abort = AbortSignal.any([
      controller.signal,
      ...(signal ? [signal] : []),
      ...(jobSignal() ? [jobSignal()!] : []),
    ]);
    const watching = (async () => {
      if (!revisionId) return;
      try {
        for await (const _ of setInterval(1000, undefined, { signal: controller.signal }))
          await this.progress(revisionId, 10);
      } catch (error) {
        if (!controller.signal.aborted) controller.abort(error);
      }
    })();
    try {
      abort.throwIfAborted();
      return await operation(abort);
    } catch (error) {
      if (abort.aborted) throw abort.reason;
      throw error;
    } finally {
      controller.abort();
      await watching;
    }
  }

  private async requireHdrRenderer(recipe: HdrAssetDevelopRecipe) {
    const codec = await this.mediaRepository.getHdrCodecCapabilities();
    if (!codec || (codec.renderer ?? 'frameleaf-develop-hdr/1') !== recipe.renderer)
      throw new BadRequestException({
        message: 'This revision requires its original HDR renderer; create a new version to use the installed renderer',
        code: 'develop_renderer_unsupported',
      });
  }

  private async hdrRender(
    source: DevelopSource,
    recipe: HdrAssetDevelopRecipe,
    outputs: Parameters<MediaRepository['generateHdrRenditions']>[1],
    viewerId: string | null | undefined,
    revisionId?: string,
    seed = 1,
    signal?: AbortSignal,
    checksum?: Buffer,
  ) {
    await this.requireHdrRenderer(recipe);
    if (mimeTypes.isRaw(source.originalFileName))
      throw new BadRequestException('HDR quick edits require a reconstructed still; RAW uses native development');
    const needed = developRenderArtifacts(recipe);
    const masks = await this.loadArtifacts(source, needed.mask, AssetDevelopArtifactKind.Mask, viewerId, true);
    const fills = await this.loadArtifacts(source, needed.fill, AssetDevelopArtifactKind.Fill, viewerId, true);
    const contentChecksum = checksum ?? (await this.currentSourceChecksum(source.id, viewerId));
    const { version: _version, renderer: _renderer, hdr: _hdr, ...fields } = recipe;
    return this.withRenderCancellation(revisionId, signal, (abort) =>
      this.mediaRepository.generateHdrRenditions(
        source.originalPath,
        outputs,
        { recipe: { ...fields, version: 1 }, seed, masks: Object.fromEntries(masks), fills: Object.fromEntries(fills) },
        abort,
        contentChecksum,
      ),
    );
  }

  private async renderHdrPreview(
    source: DevelopSource,
    recipe: HdrAssetDevelopRecipe,
    dto: AssetDevelopPreviewDto,
    viewerId: string | null | undefined,
    signal?: AbortSignal,
  ) {
    await this.requireHdrRenderer(recipe);
    // FL-721 M6: a preview of an encrypted original stays in the RAM-backed Locked folder
    const folder = await makeWorkDir('hdr-preview', await isLockedPath(source.originalPath));
    const output = path.join(folder, 'preview.jpg');
    try {
      const result = await this.hdrRender(
        source,
        recipe,
        [
          {
            path: output,
            size: dto.size,
            histogram: true,
            dynamicRange: dto.dynamicRange === 'sdr' || !dto.dynamicRange ? 'sdr' : 'hdr',
          },
        ],
        viewerId,
        undefined,
        1,
        signal,
      );
      signal?.throwIfAborted();
      return {
        buffer: await this.storageRepository.readFile(output),
        contentType: 'image/jpeg',
        histogram: result[0]?.histogram,
      };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private async renderHdrRecipeRevision(
    revision: AssetDevelopRevision,
    source: DevelopSource,
    sourceChecksum: Buffer,
    outputs: { master: string; preview: string; hdrMaster: string; hdrPreview: string },
    tmp: { master: string; preview: string; hdrMaster: string; hdrPreview: string },
    image: SystemConfig['image'],
  ) {
    const recipe = assertRenderableDevelopRecipe(revision.recipe);
    if (recipe.version !== 3 && recipe.version !== 4 && recipe.version !== 5 && recipe.version !== 6)
      throw new BadRequestException('HDR revisions require recipe version 3, 4, 5 or 6');
    this.storageRepository.mkdirSync(path.dirname(outputs.master));
    const result = await this.hdrRender(
      source,
      recipe,
      [
        { path: tmp.hdrMaster },
        { path: tmp.hdrPreview, size: image.preview.size },
        { path: tmp.master, dynamicRange: 'sdr' },
        { path: tmp.preview, size: image.preview.size, dynamicRange: 'sdr' },
      ],
      null,
      revision.id,
      revision.revision + 1,
      undefined,
      sourceChecksum,
    );
    await this.progress(revision.id, 95);
    if (this.recipeUsesAi(recipe)) {
      const description = this.recipeAiDescription(recipe);
      await this.signAiDevelopFile(tmp.master, source, {
        description,
        digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
        sourceChecksum,
      });
      await this.signAiDevelopFile(tmp.hdrMaster, source, {
        description,
        digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
        sourceChecksum,
      });
    }
    const renditionChecksum = await this.cryptoRepository.hashFile(tmp.master, 'sha256');
    const hdrRenditionChecksum = await this.cryptoRepository.hashFile(tmp.hdrMaster, 'sha256');
    for (const key of ['master', 'preview', 'hdrMaster', 'hdrPreview'] as const)
      await this.storageRepository.rename(tmp[key], outputs[key]);
    return {
      status: AssetDevelopRevisionStatus.Rendered,
      progress: 100,
      error: null,
      masterPath: outputs.master,
      previewPath: outputs.preview,
      hdrMasterPath: outputs.hdrMaster,
      hdrPreviewPath: outputs.hdrPreview,
      hdrRenditionChecksum,
      width: result[0].width,
      height: result[0].height,
      renderedAt: new Date(),
      sourceChecksum,
      renditionChecksum,
    };
  }

  /** Queued, or rendering under a lease that has lapsed. */
  private isClaimable(revision: Pick<AssetDevelopRevision, 'status' | 'updatedAt'>) {
    if (revision.status === AssetDevelopRevisionStatus.Queued) {
      return true;
    }
    return (
      revision.status === AssetDevelopRevisionStatus.Rendering &&
      Date.now() - new Date(revision.updatedAt).getTime() > DEVELOP_RENDER_LEASE_MS
    );
  }

  /** FL-721: SHA-256 of a file's plaintext, also when it is sealed (a sealed file's own bytes change with every seal). */
  private async hashPlain(path: string, viewerId: string | null | undefined): Promise<Buffer> {
    return (await isLockedPath(path))
      ? hashPlainFile(path, 'sha256', viewerId)
      : this.cryptoRepository.hashFile(path, 'sha256');
  }

  /**
   * SHA-256 of the asset's original bytes now. New uploads already store it; older rows (SHA-1,
   * or the path-based checksum of external libraries) are hashed from the file.
   */
  private async currentSourceChecksum(assetId: string, viewerId: string | null | undefined): Promise<Buffer> {
    const asset = await this.assetRepository.getById(assetId);
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }
    if (asset.checksumAlgorithm === ChecksumAlgorithm.sha256File) {
      return asset.checksum;
    }
    // FL-721: the hash of the plaintext, also when the original is sealed
    return this.hashPlain(asset.originalPath, viewerId);
  }

  private async renderRecipeRevision(
    revision: AssetDevelopRevision,
    source: DevelopSource,
    sourceChecksum: Buffer,
    outputs: { master: string; preview: string; hdrMaster: string; hdrPreview: string },
    tmp: { master: string; preview: string; hdrMaster: string; hdrPreview: string },
    image: SystemConfig['image'],
    motion?: NonNullable<Awaited<ReturnType<AssetJobRepository['getForVideoConversion']>>>,
  ) {
    const recipe = assertRenderableDevelopRecipe(revision.recipe);
    // Preserve discriminated-union narrowing for the HDR renderer.
    // eslint-disable-next-line unicorn/prefer-includes-over-repeated-comparisons
    if (recipe.version === 3 || recipe.version === 4 || recipe.version === 5 || recipe.version === 6)
      return this.renderHdrRecipeRevision(revision, source, sourceChecksum, outputs, tmp, image);
    const native =
      recipe.version === 2
        ? await this.renderNativeRecipe(source, recipe, null, revision.id)
        : recipe.version === 1 && nativeHistoryForRecipe(recipe)
          ? await this.renderImportedNative(source, recipe, null, revision.revision, revision.id)
          : undefined;
    const keyframe = recipe.version === 1 ? recipe.keyFrame : undefined;
    const decoded =
      native ??
      (keyframe
        ? await this.decodeKeyframe(source, keyframe.timeMs, null, undefined, motion)
        : await this.decodeSource(source, image, null));
    await this.progress(revision.id, 25);

    const rendered =
      native ??
      (await this.renderRecipe(decoded, renderDevelopProjection(revision.recipe), revision.revision, source, null));
    await this.progress(revision.id, 60);

    this.storageRepository.mkdirSync(path.dirname(outputs.master));
    await this.encodeRecipeOutput(
      rendered,
      {
        detail: rendered.detail,
        colorspace: decoded.colorspace,
        format: image.fullsize.format,
        quality: Math.max(image.fullsize.quality, MASTER_MIN_QUALITY),
        progressive: image.fullsize.progressive,
      },
      tmp.master,
    );
    await this.progress(revision.id, 85);

    await this.encodeRecipeOutput(
      rendered,
      {
        detail: rendered.detail,
        colorspace: decoded.colorspace,
        format: image.preview.format,
        quality: image.preview.quality,
        size: image.preview.size,
      },
      tmp.preview,
    );
    await this.progress(revision.id, 95);
    if (this.recipeUsesAi(recipe)) {
      await this.signAiDevelopFile(tmp.master, source, {
        description: this.recipeAiDescription(recipe),
        digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
        sourceChecksum,
      });
    }
    const renditionChecksum = await this.cryptoRepository.hashFile(tmp.master, 'sha256');

    // Both outputs stay attempt-private until the accepted claim adopts their references.
    await this.storageRepository.rename(tmp.master, outputs.master);
    await this.storageRepository.rename(tmp.preview, outputs.preview);
    return {
      status: AssetDevelopRevisionStatus.Rendered,
      progress: 100,
      error: null,
      masterPath: outputs.master,
      previewPath: outputs.preview,
      width: rendered.info.width,
      height: rendered.info.height,
      renderedAt: new Date(),
      sourceChecksum,
      renditionChecksum,
    };
  }

  private async encodeRecipeOutput(
    rendered: { data: Buffer; info: RawImageInfo; detail: ReturnType<typeof planDevelopDetail>; nativeBuffer?: Buffer },
    options: Parameters<MediaRepository['encodeDevelopOutput']>[2],
    output: string,
  ) {
    if (rendered.nativeBuffer) return encodeNativeDevelopOutput(rendered.nativeBuffer, options, output);
    return this.mediaRepository.encodeDevelopOutput(rendered.data, rendered.info, options, output);
  }

  /**
   * A developed file brought back is already the master: check it is still the file and the
   * original it was accepted against, then make its preview.
   */
  private async renderExternal(
    revision: AssetDevelopRevision,
    sourceChecksum: Buffer,
    previewPath: string,
    tmpPreview: string,
    image: SystemConfig['image'],
  ) {
    if (!revision.masterPath || !revision.renditionChecksum) {
      throw new DevelopSourceChanged('The developed file of this version is missing');
    }
    if (revision.sourceChecksum && !revision.sourceChecksum.equals(sourceChecksum)) {
      throw new DevelopSourceChanged('The original changed after this file was brought back');
    }
    const { masterPath } = revision;
    // FL-721: a Locked photo's master is sealed too. Only a file that is gone counts as missing: this version is
    // given up for good then, so a file that can't be read now (or a key that isn't loaded) must not look the same.
    const onDisk = await this.hashPlain(masterPath, null).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!onDisk?.equals(revision.renditionChecksum)) {
      throw new DevelopSourceChanged('The developed file is missing or no longer matches what was brought back');
    }
    await this.progress(revision.id, 25);

    const { data, info, full } = await withPlainCopy(masterPath, async (plain) => ({
      ...(await this.mediaRepository.decodeImage(plain, {
        colorspace: image.colorspace,
        processInvalidImages: false,
        // An edit brought back from another app must be whole: a cut-off one fails here, it is not shown half grey.
        ladder: 'strict',
        size: image.preview.size * 2,
      })),
      full: await this.mediaRepository.getOrientedSize(plain),
    }));
    await this.progress(revision.id, 60);

    this.storageRepository.mkdirSync(path.dirname(previewPath));
    await this.mediaRepository.encodeDevelopOutput(
      data,
      info as RawImageInfo,
      {
        detail: { median: 0 },
        colorspace: image.colorspace,
        format: image.preview.format,
        quality: image.preview.quality,
        size: image.preview.size,
      },
      tmpPreview,
    );
    await this.progress(revision.id, 95);
    await this.storageRepository.rename(tmpPreview, previewPath);
    return {
      status: AssetDevelopRevisionStatus.Rendered,
      progress: 100,
      error: null,
      previewPath,
      width: full.width,
      height: full.height,
      renderedAt: new Date(),
    };
  }

  private toExportDto(item: DevelopExport, current: Buffer): DevelopExportResponseDto {
    return {
      id: item.id,
      assetId: item.assetId,
      fileName: item.fileName,
      sourceChecksum: item.sourceChecksum.toString('hex'),
      isCurrentOriginal: item.sourceChecksum.equals(current),
      createdAt: asDateTimeString(item.createdAt),
    };
  }

  private async progress(id: string, progress: number) {
    jobSignal()?.throwIfAborted();
    // FL-43: the stage reaches the version's Activity job too, and a cancel asked for there stops
    // the render at this stage exactly as one asked for from the editor does.
    const run = this.runs.get(id);
    if (run && !(await run.progress(progress))) {
      if (await run.cancelRequested()) throw new DevelopRenderCancelled();
      throw new Error('Develop render lost its operation claim');
    }
    if (await this.assetDevelopRepository.isCancelRequested(id)) {
      throw new DevelopRenderCancelled();
    }
    await this.assetDevelopRepository.update(id, { progress });
  }

  private async discard(paths: string[]) {
    for (const file of paths) {
      await this.storageRepository.unlink(file).catch(() => {});
    }
  }

  private isSRGB(exifInfo: {
    colorspace?: string | null;
    profileDescription?: string | null;
    bitsPerSample?: number | null;
  }) {
    const { colorspace, profileDescription, bitsPerSample } = exifInfo;
    if (colorspace || profileDescription) {
      return [colorspace, profileDescription].some((s) => s?.toLowerCase().includes('srgb'));
    }
    if (bitsPerSample) {
      return bitsPerSample === 8;
    }
    return true;
  }

  private getConfig() {
    return getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
  }

  private async toResponse(assetId: string): Promise<AssetDevelopResponseDto> {
    const revisions = await this.assetDevelopRepository.listByAsset(assetId);
    return {
      assetId,
      currentRevisionId: revisions.find((revision) => revision.isCurrent)?.id ?? null,
      revisions: revisions.map((revision) => this.toRevisionDto(revision)),
    };
  }

  private toRevisionDto(revision: AssetDevelopRevision): AssetDevelopRevisionResponseDto {
    return {
      id: revision.id,
      assetId: revision.assetId,
      revision: revision.revision,
      label: revision.label,
      status: revision.status,
      progress: revision.progress,
      error: revision.error,
      recipe: developEnvelope(revision.recipe),
      kind: revision.kind ?? AssetDevelopRevisionKind.Recipe,
      sourceAssetId: revision.sourceAssetId ?? null,
      sourceChecksum: revision.sourceChecksum ? revision.sourceChecksum.toString('hex') : null,
      renditionChecksum: revision.renditionChecksum ? revision.renditionChecksum.toString('hex') : null,
      exportId: revision.exportId ?? null,
      fileName: revision.fileName ?? null,
      software: revision.software ?? null,
      attempts: revision.attempts ?? 0,
      rendererVersion: revision.rendererVersion,
      width: revision.width,
      height: revision.height,
      isCurrent: revision.isCurrent,
      outputDynamicRange:
        hasPublishedDevelopRendition(revision) && revision.hdrMasterPath
          ? 'hdr'
          : revision.kind !== AssetDevelopRevisionKind.External &&
              revision.status === AssetDevelopRevisionStatus.Rendered
            ? 'sdr'
            : 'unknown',
      hdrRenderStatus: [3, 4, 5, 6].includes(revision.recipeVersion)
        ? hasPublishedDevelopRendition(revision) && revision.hdrMasterPath
          ? 'rendered'
          : revision.status === AssetDevelopRevisionStatus.Failed
            ? 'failed'
            : 'pending'
        : 'not-requested',
      hasHdrMaster: hasPublishedDevelopRendition(revision) && !!revision.hdrMasterPath,
      hasHdrPreview: hasPublishedDevelopRendition(revision) && !!revision.hdrPreviewPath,
      hasMaster: hasPublishedDevelopRendition(revision) && !!revision.masterPath,
      hasPreview: hasPublishedDevelopRendition(revision) && !!revision.previewPath,
      createdAt: asDateTimeString(revision.createdAt),
      updatedAt: asDateTimeString(revision.updatedAt),
      renderedAt: revision.renderedAt ? asDateTimeString(revision.renderedAt) : null,
    };
  }

  /** FL-913: true when a develop recipe uses AI cleanup / generative fill operations. */
  private recipeUsesAi(recipe: unknown): boolean {
    if (!recipe || typeof recipe !== 'object') {
      return false;
    }
    const cleanup = (recipe as { cleanup?: Array<{ enabled?: boolean }> }).cleanup;
    return Array.isArray(cleanup) && cleanup.some((op) => op?.enabled === true);
  }

  private recipeAiDescription(recipe: unknown): string {
    const cleanup = ((recipe as { cleanup?: Array<{ enabled?: boolean; method?: string }> })?.cleanup ?? []).filter(
      (op) => op?.enabled === true,
    );
    const hasGenerativeFill = cleanup.some((op) => op.method === AssetDevelopCleanupMethod.Remove);
    return hasGenerativeFill ? 'Generative fill' : 'Cleaned up with AI';
  }

  private async signAiDevelopFile(
    filePath: string,
    source: Pick<DevelopSource, 'originalPath' | 'originalFileName'>,
    options: {
      description: string;
      digitalSourceType: ContentCredentialDigitalSourceType;
      sourceChecksum?: Buffer;
    },
  ): Promise<void> {
    if (!this.contentCredentialSigningService) {
      return;
    }
    await this.contentCredentialSigningService.signFile({
      filePath,
      action: 'c2pa.edited',
      digitalSourceType: options.digitalSourceType,
      description: options.description,
      softwareAgent: 'Frameleaf',
      title: source.originalFileName,
      ingredients: [
        {
          filePath: source.originalPath,
          title: source.originalFileName,
          relationship: 'parentOf',
          hashHex: options.sourceChecksum?.toString('hex') ?? null,
        },
      ],
    });
  }

  private async signAiDevelopExportIfNeeded(
    assetId: string,
    revision: AssetDevelopRevision,
    outputPath: string,
  ): Promise<void> {
    if (!this.contentCredentialSigningService) {
      return;
    }
    const generative =
      revision.kind === AssetDevelopRevisionKind.External
        ? await this.assetDevelopRepository.getGenerativeEditOfRevision(revision.id)
        : undefined;
    const isAiRecipe = revision.kind === AssetDevelopRevisionKind.Recipe && this.recipeUsesAi(revision.recipe);
    if (!generative && !isAiRecipe) {
      return;
    }
    const source = await this.assetJobRepository.getForGenerateThumbnailJob(assetId).catch(() => null);
    await this.contentCredentialSigningService.signFile({
      filePath: outputPath,
      action: 'c2pa.edited',
      digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      description: generative ? generativeLabel(generative) : this.recipeAiDescription(revision.recipe),
      softwareAgent: 'Frameleaf',
      title: source?.originalFileName ?? path.basename(outputPath),
      ingredients: source
        ? [
            {
              filePath: source.originalPath,
              title: source.originalFileName,
              relationship: 'parentOf',
            },
          ]
        : [],
    });
  }
}

export { DEVELOP_RENDER_LEASE_MS } from 'src/utils/media-operation.js';
