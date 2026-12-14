import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { UpdateAssetDto } from 'src/dtos/asset.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import {
  AssetVisibility,
  FrameleafWorker,
  JobName,
  MediaOperationKind,
  MediaOperationStatus,
  StorageFolder,
} from 'src/enum.js';
import { type ChatStaged, joinChatExport } from 'src/import-connectors/chat-export.js';
import { isFlickrDetailsJson, joinFlickrExport, parseFlickrJson } from 'src/import-connectors/flickr-export.js';
import {
  isTelegramMediaPath,
  isTelegramSkippedPath,
  parseTelegramExport,
  telegramExportFolder,
} from 'src/import-connectors/telegram-export.js';
import {
  isWhatsAppChatFile,
  parseWhatsAppChat,
  whatsappChatName,
  whatsappFileNameDate,
  whatsappMediaKind,
} from 'src/import-connectors/whatsapp-export.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MediaOperation,
  MediaOperationRepository,
  type MediaOperationWriteState,
} from 'src/repositories/media-operation.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import {
  OpenArchive,
  StagedDigest,
  TAKEOUT_CHAT_FILE_MAX_BYTES,
  TAKEOUT_FLICKR_SIDECAR_MAX_BYTES,
  TAKEOUT_SIDECAR_MAX_BYTES,
  TAKEOUT_STAGING_RESERVE_BYTES,
  TakeoutStagingError,
  TakeoutStagingRepository,
  WalkedFile,
} from 'src/repositories/takeout-staging.repository.js';
import {
  TakeoutFile,
  TakeoutImport,
  TakeoutItem,
  TakeoutRepository,
  TakeoutSource,
} from 'src/repositories/takeout.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { ImportConnectorWorkerService } from 'src/services/import-connector-worker.service.js';
import { LivePhotoService } from 'src/services/live-photo.service.js';
import { firstDateTime } from 'src/services/metadata.service.js';
import { TagService } from 'src/services/tag.service.js';
import { UPLOADS_PAUSED_MESSAGE } from 'src/utils/access.js';
import { MEDIA_OPERATION_AUTO_RETRY_DELAY_MS, mediaOperationProgress } from 'src/utils/media-operation.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { localeOf } from 'src/utils/preferences.js';
import { TakeoutTarError } from 'src/utils/takeout-tar.js';
import { TakeoutZipEntry, TakeoutZipError } from 'src/utils/takeout-zip.js';
import {
  TAKEOUT_FORMAT_LABELS,
  TakeoutAction,
  TakeoutAssetPatch,
  TakeoutEntryRejected,
  TakeoutFormat,
  TakeoutJobError,
  TakeoutMetadata,
  TakeoutOptions,
  TakeoutPhase,
  createTakeoutSidecarIndex,
  isTakeoutAlbumSelected,
  isTakeoutChatFormat,
  parseTakeoutFormat,
  parseTakeoutOptions,
  parseTakeoutSidecar,
  takeoutCreatedPatch,
  takeoutEntryPath,
  takeoutFolderArchiveKind,
  takeoutLivePhotoKey,
  takeoutMatchedPatch,
  takeoutScannedItem,
  takeoutStableId,
} from 'src/utils/takeout.js';

/** How often the worker looks for queued import jobs. */
export const TAKEOUT_TICK_MS = 5000;
/** FL-1478: the run a Google Photos import's photos join; Activity titles it "… from Google Photos". */
const TAKEOUT_RUN_ORIGIN = { origin: 'import', label: 'Google Photos' } as const;
/** The claim lease. Extended by every progress write and by a heartbeat while a large file copies. */
export const TAKEOUT_LEASE_MS = 2 * 60_000;
export const TAKEOUT_HEARTBEAT_MS = 30_000;
/** Progress is written at least this often, and at every step boundary. */
export const TAKEOUT_PROGRESS_INTERVAL_MS = 2000;
/** How often staging is swept, and how long a `.part` file must lie unwritten before it counts as left behind. */
export const TAKEOUT_SWEEP_MS = 24 * 60 * 60_000;
/** Items read per query while importing. */
export const TAKEOUT_BATCH = 50;
/** A folder with more photo × video combinations under one name than this is not offered as Live Photos. */
const MAX_PAIR_COMBINATIONS = 100;
/** The owner is re-read this often while importing, so a changed quota applies to what follows. */
const AUTH_REFRESH_ITEMS = 200;

/** One item cannot be imported; it is reported and the run carries on. */
class TakeoutItemError extends Error {}

/** The run must stop here: the claim was lost, or the owner paused or cancelled. Already settled. */
class TakeoutStop extends Error {}

/**
 * The owner asked to pause or cancel while the run was inside a long step (copying a large file),
 * noticed by the heartbeat. The step is abandoned — its partial copy is removed — and the request is
 * settled as it would be at a progress write.
 */
class TakeoutInterrupt extends Error {
  constructor(readonly request: 'pause' | 'cancel') {
    super(`The owner asked to ${request}`);
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);

type ImportResult = { itemRetryUsed?: boolean };

/** What one claimed run carries. */
type TakeoutRun = {
  operation: MediaOperation;
  claimToken: string;
  row: TakeoutImport;
  action: TakeoutAction;
  auth: AuthDto;
  controller: AbortController;
  processed: number;
  total: number | null;
  lastWrite: number;
  result: ImportResult;
  albums: Map<string, string | null>;
  /** FL-1048: the owner's language, read once when "Sent by …" is written to descriptions. */
  locale?: string;
  /** FL-1045: the kind of export this import reads; `google` unless it was created as another. */
  format: TakeoutFormat;
  /** FL-1045: the library tag each source tag became, so a tag is looked up once a run. */
  tags: Map<string, string>;
  heartbeat?: Promise<void>;
};

const isFile = (name: string) => {
  if (name.toLowerCase().endsWith('.json')) {
    return 'sidecar' as const;
  }
  if (!mimeTypes.isAsset(name)) {
    return;
  }
  return mimeTypes.isVideo(name) ? ('video' as const) : ('image' as const);
};

/**
 * FL-1048: what an entry of a chat export is. The chat's own file is read as its "sidecar"; of the
 * rest only photos and videos are staged, so a sticker, a voice note or a document never is.
 */
const isChatFile = (format: 'whatsapp' | 'telegram', boundary: { name: string; relativePath: string }) => {
  const chatFile =
    format === 'whatsapp' ? isWhatsAppChatFile(boundary.name) : boundary.name.toLowerCase() === 'result.json';
  if (chatFile) {
    return 'sidecar' as const;
  }
  const kind = isFile(boundary.name);
  // A PDF or another design file is an item in the library, but in a chat it is a document.
  if (!kind || kind === 'sidecar' || mimeTypes.isDesign(boundary.name)) {
    return;
  }
  if (format === 'whatsapp') {
    const sent = whatsappMediaKind(boundary.name);
    return sent === 'photo' || sent === 'video' ? kind : undefined;
  }
  return isTelegramSkippedPath(boundary.relativePath) ? undefined : kind;
};

/**
 * The worker behind Google Photos imports (FL-65, `IMP-001`).
 *
 * An import step is a `media_operation` row of kind `takeout_import` whose snapshot names the
 * import and the action. This service claims those rows on the microservices worker and carries
 * the step out, writing progress back to the row as it goes, so Activity and the notifications panel
 * show it with a total that grows while a scan discovers what the archives hold.
 *
 * What makes it safe to stop anywhere and run again:
 *
 * - **Scan.** Each archive entry becomes a `takeout_file` row whose id is derived from the source
 *   and the entry name, written only after the staged copy is complete and verified; an entry that
 *   already has its row is skipped. A source is marked scanned when every entry is recorded. A
 *   second scan never overwrites a decision the owner made: it only updates an item still waiting
 *   without a chosen sidecar, when an archive added since brought it more candidates.
 * - **Import.** An item is only ever picked up while it is `ready` or `importing`. Before an asset is
 *   uploaded the item records that this run is creating it; an interrupted upload is found again by
 *   its checksum and finished as the import's own creation. Assets are never duplicated: the library
 *   refuses a second asset with the same checksum and the import reuses the one it finds. Metadata,
 *   the lock, album membership and Live Photo links are all safe to apply twice.
 * - **Locked.** An item from Google's Locked Folder is created locked in the same transaction as the
 *   asset (a lock record, never `visibility = locked`); a matched photo is locked before anything else
 *   is written to it. The worker acts for the owner as a system actor, so it reaches Locked media
 *   without a PIN-unlocked session (owner decision, September 22, 2026).
 * - **Originals.** Files are copied into the library and verified against the digest the scan
 *   recorded; nothing Google exported is modified, and nothing in the library is overwritten.
 *   Matched photos only gain metadata they are missing, and only when the owner asked.
 * - **Retry once.** A job that fails is retried once by `MediaOperationRepository.fail`; items that
 *   failed inside a finished pass get one more attempt, after a pause, before they are reported.
 * - **Pause and cancel** are honoured at every progress write; the work done so far stays done.
 * - **Other exports (FL-1045).** An import created with a `format` reads another source's export
 *   through the same steps. A Flickr export's photos are joined to their details by photo id across
 *   every part (`joinFlickrExport`), its albums are the ones its own lists name, its tags become tags,
 *   and its date is written only to a file that carries none. An import without a format is a Google
 *   Photos export and takes none of these paths.
 */
@Injectable()
export class TakeoutWorkerService {
  private tickHandle?: ReturnType<typeof setInterval>;
  private sweptAt = 0;
  private active?: Promise<void>;
  private running?: AbortController;
  private stopping = false;
  private readonly workerId = `takeout-${randomUUID()}`;
  /** Stands in for a session on the worker's auth; nothing on these paths reads it back. */
  private readonly sessionId = randomUUID();

  constructor(
    private logger: LoggingRepository,
    private operations: MediaOperationRepository,
    private repository: TakeoutRepository,
    private staging: TakeoutStagingRepository,
    private users: UserRepository,
    private assetMedia: AssetMediaService,
    private assets: AssetService,
    private albums: AlbumService,
    private livePhoto: LivePhotoService,
    private config: ConfigRepository,
    private connectors: ImportConnectorWorkerService,
    private tags: TagService,
    private metadata: MetadataRepository,
    private jobs: JobRepository,
  ) {
    this.logger.setContext(TakeoutWorkerService.name);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.stopping = false;
    this.tickHandle ??= setInterval(() => this.tick(), TAKEOUT_TICK_MS);
    this.tick();
    void this.releaseUtcDates();
  }

  /**
   * FL-2092: imports up to 1.3.12 left every photo in UTC. Letting that zone go reads the file again for the right
   * one. A photo stops matching once its sidecar job has run, so a restart only repeats what is unfinished.
   */
  async releaseUtcDates(): Promise<void> {
    try {
      const ids = await this.repository.assetsLeftInUtc();
      if (ids.length > 0) {
        await this.jobs.queueAll(
          ids.map((id) => ({ name: JobName.SidecarWrite, data: { id, releaseDateLock: ['timeZone'] } })),
        );
        this.logger.log(`Google Photos import: correcting the time zone of ${ids.length} imported photos`);
      }
    } catch (error) {
      this.logger.warn(`Google Photos import time zones could not be corrected: ${errorMessage(error)}`);
    }
  }

  /**
   * Clear staging of what no import owns: folders of imports that were deleted, and half-written
   * files a crash left. Copies an existing import still holds stay until the import is deleted.
   */
  async sweep(): Promise<void> {
    try {
      const removed = await this.staging.sweep(
        (ids) => this.repository.existingImports(ids),
        Date.now() - TAKEOUT_SWEEP_MS,
      );
      if (removed.imports > 0 || removed.parts > 0) {
        this.logger.log(
          `Google Photos import staging: removed ${removed.imports} deleted imports’ folders and ${removed.parts} unfinished files`,
        );
      }
    } catch (error) {
      this.logger.warn(`Google Photos import staging could not be swept: ${errorMessage(error)}`);
    }
  }

  /** Stop taking work and hand the job in hand back to the queue at the point it reached. */
  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.stopping = true;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = undefined;
    }
    this.running?.abort(new Error('The server is restarting'));
    await this.active;
  }

  /** Never overlaps itself: a tick that finds work in hand does nothing. */
  tick() {
    if (this.active || this.stopping) {
      return;
    }
    this.active = this.drain()
      .catch((error) => this.logger.warn(`Google Photos import worker failed: ${errorMessage(error)}`))
      .finally(() => {
        this.active = undefined;
      });
  }

  async drain(): Promise<void> {
    while (!this.stopping) {
      const claim = await this.operations.claimNext({
        kinds: [MediaOperationKind.TakeoutImport],
        workerId: this.workerId,
        leaseMs: TAKEOUT_LEASE_MS,
      });
      if (!claim) {
        // Swept when idle, never beside a job: a resumed scan reopens the `.part` files a sweep removes.
        if (Date.now() - this.sweptAt >= TAKEOUT_SWEEP_MS) {
          this.sweptAt = Date.now();
          await this.sweep();
        }
        return;
      }
      await this.run(claim.operation, claim.claimToken);
    }
  }

  /** Carry out one claimed step, from wherever the import's rows say it has got to. */
  async run(operation: MediaOperation, claimToken: string): Promise<void> {
    const { id } = operation;
    if (this.stopping) {
      await this.operations.requeue(id, claimToken, { delayMs: 0, returnAttempt: true });
      return;
    }
    const snapshot = (operation.snapshot ?? {}) as Record<string, unknown>;
    const importId = typeof snapshot.importId === 'string' ? snapshot.importId : undefined;
    const action = snapshot.action === 'scan' || snapshot.action === 'import' ? snapshot.action : undefined;
    if (!importId || !action) {
      await this.operations.fail(id, claimToken, {
        error: 'This job does not name an import step',
        errorCode: 'takeout_snapshot_invalid',
      });
      return;
    }

    const row = await this.repository.getById(importId);
    if (!row || row.ownerId !== operation.ownerId) {
      await this.operations.fail(id, claimToken, { error: 'This import was deleted', errorCode: 'takeout_missing' });
      return;
    }

    if (!(await this.repository.claimRun(importId, id))) {
      await this.operations.fail(id, claimToken, {
        error: 'Another job is already working on this import',
        errorCode: 'takeout_busy',
      });
      return;
    }

    // Read again now that the import is held: the claim waited for any change in progress, so this
    // is the phase that change committed.
    const current = await this.repository.getById(importId);
    if (!current) {
      await this.operations.fail(id, claimToken, { error: 'This import was deleted', errorCode: 'takeout_missing' });
      return;
    }

    const phase: TakeoutPhase = action === 'scan' ? 'scanning' : 'importing';
    if (current.phase !== phase) {
      // The step finished before this job was last stopped: its phase already moved on.
      await this.finish(id, claimToken);
      return;
    }

    const auth = await this.authFor(operation.ownerId);
    if (this.stopping) {
      await this.operations.requeue(id, claimToken, { delayMs: 0, returnAttempt: true });
      return;
    }
    if (!auth) {
      await this.operations.fail(id, claimToken, {
        error: 'The account that started this import no longer exists',
        errorCode: 'takeout_owner_unavailable',
      });
      return;
    }
    if (action === 'import' && auth.user.uploadsPaused) {
      // FL-538: nothing new is added while an administrator has paused this account's uploads
      await this.operations.fail(id, claimToken, {
        error: UPLOADS_PAUSED_MESSAGE,
        errorCode: 'takeout_uploads_paused',
      });
      return;
    }

    const controller = new AbortController();
    this.running = controller;
    const run: TakeoutRun = {
      operation,
      claimToken,
      row: current,
      action,
      auth,
      controller,
      processed: 0,
      total: null,
      lastWrite: 0,
      result: (operation.result ?? {}) as ImportResult,
      albums: new Map(),
      // A connection's run is never another export's format, whatever its options hold.
      format: current.connectionId ? 'google' : parseTakeoutFormat(current.options),
      tags: new Map(),
    };

    // Keeps the lease while a long step runs, and notices a pause or cancel asked for meanwhile.
    const heartbeat = setInterval(() => {
      if (run.heartbeat) return;
      run.heartbeat = this.pulse(run)
        .catch(() => controller.abort(new Error('The import claim could not be renewed')))
        .finally(() => {
          run.heartbeat = undefined;
        });
    }, TAKEOUT_HEARTBEAT_MS);

    try {
      const started = await this.operations.reportProgress(id, claimToken, {
        status: MediaOperationStatus.Rendering,
        processedUnits: 0,
        totalUnits: null,
        progress: 0,
      });
      if (!started) {
        await this.operations.acknowledgeCancel(id, claimToken, { released: false });
        return;
      }

      this.throwIfStopped(run);
      if (action === 'import') {
        await this.importItems(run);
      } else if (current.connectionId) {
        await this.scanConnection(run);
      } else {
        await this.scan(run);
      }
    } catch (error) {
      if (error instanceof TakeoutStop) {
        return;
      }
      const reason: unknown = controller.signal.reason;
      if (controller.signal.aborted && reason instanceof TakeoutInterrupt) {
        await this.settleInterrupt(run, reason);
        return;
      }
      if (this.stopping && controller.signal.aborted) {
        // Shutting down: hand the job back where it got to; the next worker resumes it.
        await this.operations.requeue(id, claimToken, { delayMs: 0, returnAttempt: true });
        return;
      }
      if (controller.signal.aborted && controller.signal.reason instanceof TakeoutStop) {
        return;
      }
      const code = error instanceof TakeoutJobError ? error.code : 'takeout_failed';
      this.logger.error(`Google Photos import ${importId} (${action}) failed: ${errorMessage(error)}`);
      const failure = { error: errorMessage(error), errorCode: code };
      // Retrying cannot help a job that says so (FL-920: the source wants a new sign-in).
      await (error instanceof TakeoutJobError && !error.retry
        ? this.operations.fail(id, claimToken, failure, { retry: false })
        : this.operations.fail(id, claimToken, failure));
    } finally {
      clearInterval(heartbeat);
      await run.heartbeat;
      if (this.running === controller) {
        this.running = undefined;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Scan                                                                */
  /* ------------------------------------------------------------------ */

  /**
   * Stage every source, then match sidecars to media folder by folder. The total starts at the
   * files already staged and grows as each archive's directory is read and as folders are matched.
   */
  private async scan(run: TakeoutRun): Promise<void> {
    const { row } = run;
    const directory = await this.staging.prepare(row.ownerId, row.id);
    const sources = await this.repository.sources(row.id);
    const counts = await this.repository.counts(row.id);
    run.processed = counts.files;
    run.total = counts.files;
    await this.checkpoint(run, true);

    for (const source of sources) {
      if (source.scanned) {
        continue;
      }
      const rejected = await (source.kind === 'zip'
        ? this.scanArchive(run, source, directory)
        : this.scanDirectory(run, source, directory));
      await this.repository.markSourceScanned(source.id, rejected);
      if (source.kind === 'zip') {
        // Every entry is staged; the archive itself is no longer needed.
        await this.staging.remove(source.path);
      }
      await this.checkpoint(run, true);
    }

    if (run.format === 'flickr') {
      await this.matchFlickr(run);
    } else if (isTakeoutChatFormat(run.format)) {
      await this.matchChats(run, run.format, sources);
    } else {
      const folders = await this.repository.folders(row.id);
      run.total = (run.total ?? 0) + folders.length;
      await this.checkpoint(run, true);
      for (const folder of folders) {
        await this.matchFolder(row.id, folder);
        run.processed++;
        await this.checkpoint(run);
      }
    }

    // The sidecars' metadata now lives on the items; the staged JSON is not needed again.
    for (const sidecar of await this.repository.stagedSidecarPaths(row.id)) {
      await this.staging.remove(sidecar);
    }

    await this.checkpoint(run, true);
    await this.repository.advancePhase(row.id, 'scanning', 'review');
    await this.finish(run.operation.id, run.claimToken);
    this.logger.log(`Google Photos import ${row.id}: scan finished`);
  }

  /**
   * FL-920: the scan of an import connection's run. The source is listed, nothing is downloaded, and
   * the run goes to review; the daily check's scan then imports what it found without waiting.
   */
  private async scanConnection(run: TakeoutRun): Promise<void> {
    const { row } = run;
    await this.connectors.scan(row, run.controller.signal, async (files) => {
      run.processed += files;
      run.total = run.processed;
      await this.checkpoint(run);
    });
    await this.checkpoint(run, true);
    await this.repository.advancePhase(row.id, 'scanning', 'review');
    await this.finish(run.operation.id, run.claimToken);
    if ((run.operation.snapshot as Record<string, unknown> | null)?.auto === true) {
      await this.connectors.continueDailyCheck(row);
    }
  }

  private async scanArchive(run: TakeoutRun, source: TakeoutSource, directory: string): Promise<number> {
    const archive = await this.staging.openArchive(source.path).catch((error) => {
      throw new TakeoutJobError(
        'takeout_archive_missing',
        `${source.name} could not be opened: ${errorMessage(error)}`,
      );
    });
    try {
      const entries = await this.staging.readArchiveDirectory(archive.source).catch((error) => {
        throw error instanceof TakeoutZipError
          ? new TakeoutJobError('takeout_archive_invalid', `${source.name}: ${error.message}`)
          : error;
      });
      return await this.stageZipEntries(run, source, directory, archive, entries, '');
    } finally {
      await archive.close();
    }
  }

  private async stageZipEntries(
    run: TakeoutRun,
    source: TakeoutSource,
    directory: string,
    archive: OpenArchive,
    entries: TakeoutZipEntry[],
    keyPrefix: string,
  ): Promise<number> {
    run.total = (run.total ?? 0) + entries.length;
    await this.checkpoint(run, true);

    let rejected = 0;
    for (const entry of entries) {
      this.throwIfStopped(run);
      const outcome = await this.stageEntry(run, source, directory, {
        key: keyPrefix + entry.name,
        entryName: entry.name,
        size: entry.uncompressedSize,
        modifiedAt: entry.modifiedAt,
        refused: !!entry.refused,
        stage: (destination) => this.staging.stageArchiveEntry(archive, entry, destination, run.controller.signal),
      });
      if (outcome === 'rejected') {
        rejected++;
      }
      run.processed++;
      await this.checkpoint(run);
    }
    return rejected;
  }

  /**
   * A ZIP (ZIP64 included) or `.tgz` Takeout archive inside a server folder, read where it is and
   * never copied whole. Its entries are keyed under the archive's own path, so two archives holding
   * the same entry names stay apart. An archive that is damaged or is not a Takeout archive is
   * counted as one rejected entry, and the files staged from it before the damage are kept.
   */
  private async scanFolderArchive(
    run: TakeoutRun,
    source: TakeoutSource,
    directory: string,
    file: WalkedFile & { entryName: string },
    kind: 'zip' | 'tgz',
  ): Promise<number> {
    const keyPrefix = `${file.entryName}!/`;
    try {
      if (kind === 'zip') {
        const archive = await this.staging.openFolderArchive(source.path, file);
        try {
          const entries = await this.staging.readArchiveDirectory(archive.source);
          return await this.stageZipEntries(run, source, directory, archive, entries, keyPrefix);
        } finally {
          await archive.close();
        }
      }

      let rejected = 0;
      for await (const entry of this.staging.readFolderTar(source.path, file)) {
        this.throwIfStopped(run);
        run.total = (run.total ?? 0) + 1;
        const outcome = await this.stageEntry(run, source, directory, {
          key: keyPrefix + entry.name,
          entryName: entry.name,
          size: entry.size,
          modifiedAt: entry.modifiedAt,
          refused: !!entry.refused,
          stage: (destination) => this.staging.stageTarEntry(entry, destination, run.controller.signal),
        });
        if (outcome === 'rejected') {
          rejected++;
        }
        run.processed++;
        await this.checkpoint(run);
      }
      return rejected;
    } catch (error) {
      if (!(
        error instanceof TakeoutZipError ||
        error instanceof TakeoutTarError ||
        error instanceof TakeoutStagingError
      )) {
        throw error;
      }
      this.logger.warn(`Google Photos import ${run.row.id}: refused archive ${file.entryName}: ${errorMessage(error)}`);
      return 1;
    }
  }

  private async scanDirectory(run: TakeoutRun, source: TakeoutSource, directory: string): Promise<number> {
    // The operator may have narrowed the permitted locations since the folder was chosen.
    const roots = StorageCore.getImportRoots(this.config.getEnv().storage.importRoots).map((root) => root.path);
    if (!(await this.staging.isInsideRoots(source.path, roots))) {
      throw new TakeoutJobError(
        'takeout_folder_not_permitted',
        'This server folder is no longer inside a permitted import location',
      );
    }
    let rejected = 0;
    for await (const file of this.staging.walk(source.path, run.controller.signal)) {
      this.throwIfStopped(run);
      run.total = (run.total ?? 0) + 1;
      const archive = file.link ? undefined : takeoutFolderArchiveKind(file.entryName);
      if (archive) {
        rejected += await this.scanFolderArchive(run, source, directory, file, archive);
        run.processed++;
        await this.checkpoint(run);
        continue;
      }
      const outcome = await this.stageEntry(run, source, directory, {
        entryName: file.entryName,
        size: file.size,
        modifiedAt: file.modifiedAt,
        refused: file.link,
        stage: (destination) => this.staging.stageFile(source.path, file, destination, run.controller.signal),
      });
      if (outcome === 'rejected') {
        rejected++;
      }
      run.processed++;
      await this.checkpoint(run);
    }
    return rejected;
  }

  /**
   * Stage one entry if it is a Google Photos photo, video or sidecar that has not been staged yet.
   * Entries outside Google Photos are ignored; unsafe names, links, encryption and damaged data are
   * counted as rejected and never staged.
   */
  private async stageEntry(
    run: TakeoutRun,
    source: TakeoutSource,
    directory: string,
    entry: {
      /** Identifies the entry within its source; the entry name unless an archive in a folder holds it. */
      key?: string;
      entryName: string;
      size: number;
      modifiedAt: Date;
      refused: boolean;
      stage: (destination: string) => Promise<StagedDigest>;
    },
  ): Promise<'staged' | 'ignored' | 'rejected'> {
    let boundary;
    try {
      boundary = takeoutEntryPath(entry.entryName);
    } catch (error) {
      if (error instanceof TakeoutEntryRejected) {
        return 'rejected';
      }
      throw error;
    }
    if (!boundary) {
      return 'ignored';
    }
    const kind = isTakeoutChatFormat(run.format) ? isChatFile(run.format, boundary) : isFile(boundary.name);
    if (!kind) {
      return 'ignored';
    }
    const flickrDetails = kind === 'sidecar' && run.format === 'flickr' && isFlickrDetailsJson(boundary.name);
    if (kind === 'sidecar' && entry.size > this.sidecarMaxBytes(run, boundary.name)) {
      if (!flickrDetails && !isTakeoutChatFormat(run.format)) {
        return 'ignored';
      }
      // FL-1045, FL-1048: a photo's details, the album lists or a chat's own file, too large even so:
      // counted as refused, so the import says something was left out. The photos themselves still
      // import (a Flickr one into Locked when asked), without what the file said about them.
      this.logger.warn(`Import ${run.row.id} (${run.format}): ${boundary.relativePath} is too large to read`);
      return 'rejected';
    }
    if (entry.refused) {
      return 'rejected';
    }

    const key = entry.key ?? entry.entryName;
    const id = takeoutStableId(`${source.id}:${key}`);
    if (await this.repository.hasFile(id)) {
      return 'staged';
    }
    // Staging is bounded by the staging volume, not the account's quota: much of an export can be
    // photos the library already has, and each new asset is checked against the quota when it is
    // created.
    if ((await this.staging.freeBytes(directory)) < entry.size + TAKEOUT_STAGING_RESERVE_BYTES) {
      throw new TakeoutJobError(
        'takeout_no_space',
        'The server ran out of space for staging this import. Free some space, then retry.',
      );
    }

    const destination = path.join(directory, id);
    let digest: StagedDigest;
    try {
      digest = await entry.stage(destination);
    } catch (error) {
      if (error instanceof TakeoutStagingError) {
        this.logger.warn(`Google Photos import ${run.row.id}: refused ${boundary.relativePath}: ${error.message}`);
        return 'rejected';
      }
      throw error;
    }

    const metadata = kind === 'sidecar' ? await this.readSidecar(run, boundary.name, destination) : null;
    await this.repository.recordFile({
      id,
      importId: run.row.id,
      sourceId: source.id,
      entryName: key,
      relativePath: boundary.relativePath,
      folder: boundary.folder,
      name: boundary.name,
      kind,
      path: destination,
      size: digest.size,
      checksum: digest.checksum,
      legacyChecksum: digest.legacyChecksum,
      modifiedAt: entry.modifiedAt,
      metadata,
    });
    return 'staged';
  }

  /** The largest JSON file of this name the import stages and reads. */
  private sidecarMaxBytes(run: TakeoutRun, name: string) {
    if (isTakeoutChatFormat(run.format)) {
      return TAKEOUT_CHAT_FILE_MAX_BYTES;
    }
    return run.format === 'flickr' && isFlickrDetailsJson(name)
      ? TAKEOUT_FLICKR_SIDECAR_MAX_BYTES
      : TAKEOUT_SIDECAR_MAX_BYTES;
  }

  /** What a staged JSON file says, read as the import's format reads it; null when it is not one of its files. */
  private async readSidecar(run: TakeoutRun, name: string, staged: string): Promise<TakeoutMetadata | null> {
    if (isTakeoutChatFormat(run.format)) {
      return this.readChatFile(run.format, name, staged);
    }
    const content = await this.staging.readSidecar(staged, this.sidecarMaxBytes(run, name));
    if (run.format === 'flickr') {
      // The file's row carries how the JSON joins (photo id, albums) beside the photo's details.
      return (parseFlickrJson(name, content) as TakeoutMetadata | undefined) ?? null;
    }
    return parseTakeoutSidecar(content) ?? null;
  }

  /**
   * FL-1048: what a chat's own file says about its photos and videos: when each was sent and by whom,
   * and the caption sent with it, and what the chat held that is left out, as counts. The text of any
   * other message is never kept.
   */
  private async readChatFile(
    format: 'whatsapp' | 'telegram',
    name: string,
    staged: string,
  ): Promise<TakeoutMetadata | null> {
    const text = await this.staging.readStagedText(staged, TAKEOUT_CHAT_FILE_MAX_BYTES);
    if (text === undefined) {
      return null;
    }
    let chat: ChatStaged['chat'] | undefined;
    if (format === 'whatsapp') {
      const parsed = parseWhatsAppChat(text);
      if (parsed.messages > 0) {
        const chatName = whatsappChatName(name);
        chat = {
          format,
          chats: [{ ...(chatName && { name: chatName }), media: parsed.media }],
          skipped: parsed.skipped,
        };
      }
    } else {
      let content: unknown;
      try {
        content = JSON.parse(text);
      } catch {
        return null;
      }
      const parsed = parseTelegramExport(content);
      chat = parsed && { format, ...parsed };
    }
    return chat ? ({ chat } as ChatStaged) : null;
  }

  /**
   * FL-1048: a WhatsApp or Telegram chat export. Each staged photo and video is joined to the message
   * that sent it, which gives it its date, sender and caption (its description), and to its chat,
   * which is the album it joins. A file no message names is recorded all the same with the `no_sidecar` warning, which the
   * import's report counts. The same photo sent in two chats is two items with the same bytes: the
   * import brings it in once and adds it to both albums.
   */
  private async matchChats(run: TakeoutRun, format: 'whatsapp' | 'telegram', sources: TakeoutSource[]): Promise<void> {
    const { row } = run;
    const files = await this.repository.files(row.id);
    const byId = new Map(files.map((file) => [file.id, file]));
    const { items, unused } = joinChatExport(files, {
      sourceNames: new Map(sources.map((source) => [source.id, source.name])),
      fallbackName: row.name,
      fileNameDate: (name) => (format === 'whatsapp' ? whatsappFileNameDate(name) : undefined),
      // WhatsApp's files are known by name, so one the chat does not mention is still a photo of it.
      // Telegram's are known by the chat alone (a skipped file can be a video file too), so an unlisted one
      // is imported only when the export came without its `result.json`.
      importsUnlisted: (file, covered) => format === 'whatsapp' || (!covered && isTelegramMediaPath(file.relativePath)),
      ...(format === 'telegram' && { chatFolder: (file) => telegramExportFolder(file.folder) }),
    });
    run.total = (run.total ?? 0) + items.length;
    await this.checkpoint(run, true);
    for (const item of items) {
      const sidecar = item.sidecarId ? byId.get(item.sidecarId) : undefined;
      await this.repository.recordItem({
        id: item.fileId,
        importId: row.id,
        state: 'ready',
        metadata: item.metadata,
        sidecarId: sidecar?.id ?? null,
        candidates: sidecar ? [{ id: sidecar.id, path: sidecar.relativePath, metadata: item.metadata }] : [],
        albums: [item.chat],
        warnings: item.missing ? ['no_sidecar'] : [],
        locked: false,
        refreshAlbums: true,
      });
      run.processed++;
      await this.checkpoint(run);
    }
    // Staged copies of what is not imported (a sticker, a video's thumbnail) only take up space.
    for (const id of unused) {
      const file = byId.get(id);
      if (file) {
        await this.staging.remove(file.path);
      }
    }
  }

  /**
   * FL-1045: a Flickr export. Photos are joined to their `photo_<id>.json` and to `albums.json` by
   * photo id across every part, whichever archive or folder each file arrived in and whatever order
   * the parts were read in. A photo without its JSON is recorded all the same and carries the
   * `no_sidecar` warning, which the import's report counts, and goes into Locked when the owner asks
   * for private photos to (`TakeoutRepository.lockPrivate`). Flickr has no Live Photos to pair.
   */
  private async matchFlickr(run: TakeoutRun): Promise<void> {
    const { row } = run;
    const joined = joinFlickrExport(await this.repository.flickrJoinFiles(row.id));
    run.total = (run.total ?? 0) + joined.length;
    await this.checkpoint(run, true);
    for (const item of joined) {
      const scanned = takeoutScannedItem({
        name: item.name,
        folder: '',
        candidates: item.candidates,
        invalidSidecar: false,
      });
      await this.repository.recordItem({
        id: item.fileId,
        importId: row.id,
        ...scanned,
        candidates: item.candidates,
        albums: item.albums,
        refreshAlbums: true,
      });
      run.processed++;
      await this.checkpoint(run);
    }
  }

  /**
   * Match one folder's media to its sidecars and record the items and Live Photo candidates. Split
   * archives are handled here: a folder's files are read together whichever archive they came from.
   */
  private async matchFolder(importId: string, folder: string): Promise<void> {
    const files = await this.repository.folderFiles(importId, folder);
    const sidecars = files.filter(
      (file): file is TakeoutFile & { metadata: NonNullable<TakeoutFile['metadata']> } =>
        file.kind === 'sidecar' && file.metadata !== null,
    );
    const invalid = files
      .filter((file) => file.kind === 'sidecar' && !file.metadata)
      .map((file) => file.name.toLowerCase());
    const byId = new Map(sidecars.map((file) => [file.id, file]));
    const match = createTakeoutSidecarIndex(sidecars.map(({ id, name, metadata }) => ({ id, name, metadata })));

    const photos = new Map<string, TakeoutFile[]>();
    const videos = new Map<string, TakeoutFile[]>();
    for (const file of files) {
      if (file.kind === 'sidecar') {
        continue;
      }
      const candidates = match(file.name).map((sidecar) => ({
        id: sidecar.id,
        path: byId.get(sidecar.id)!.relativePath,
        metadata: sidecar.metadata,
      }));
      const sidecarPrefix = file.name.toLowerCase() + '.';
      const invalidSidecar = invalid.some((name) => name.startsWith(sidecarPrefix));
      const scanned = takeoutScannedItem({ name: file.name, folder, candidates, invalidSidecar });
      await this.repository.recordItem({
        id: file.id,
        importId,
        ...scanned,
        candidates,
        albums: folder ? [folder] : [],
      });

      const index = file.kind === 'image' ? photos : videos;
      const key = takeoutLivePhotoKey(file.name);
      const group = index.get(key);
      if (group) group.push(file);
      else index.set(key, [file]);
    }

    for (const [key, stills] of photos) {
      const clips = videos.get(key) ?? [];
      if (clips.length === 0 || stills.length * clips.length > MAX_PAIR_COMBINATIONS) {
        continue;
      }
      // One photo and one video with the same name is a Live Photo and is linked without asking; any
      // other combination is only suggested.
      const unambiguous = stills.length === 1 && clips.length === 1;
      for (const still of stills) {
        for (const clip of clips) {
          await this.repository.recordPair(importId, still.id, clip.id, unambiguous);
        }
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Import                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Import every item still to do, link the approved Live Photos, then give what failed its one
   * automatic retry before the step is reported finished.
   */
  private async importItems(run: TakeoutRun): Promise<void> {
    const { row } = run;
    const options = parseTakeoutOptions(row.options);
    if (run.format === 'google') {
      // A connection's run is read the Google Photos way whatever its options say (see `run`).
      delete options.format;
    }
    // Progress counts unique photos, as the check step does (FL-668): an album's copy of a photo is
    // the same photo, so it moves the count once, and linking Live Photos adds nothing to it.
    const pending = await this.repository.pendingPhotos(row.id);
    // FL-920: a connection's run also counts the files it has yet to download.
    run.total = pending.total + (row.connectionId ? await this.connectors.pendingCount(row.id) : 0);
    await this.checkpoint(run, true);

    const seen = new Set<string>();
    // A photo an earlier run already brought in is not counted again when another copy of it retries.
    const photos = new Set(pending.alreadyIn.map((checksum) => checksum.toString('hex')));
    let sinceRefresh = 0;
    while (true) {
      this.throwIfStopped(run);
      // FL-920: a connection's run downloads its next files just before they are imported, so staging
      // only ever holds one batch of them.
      const staged = row.connectionId ? await this.connectors.stage(row, run.controller.signal, TAKEOUT_BATCH) : 0;
      const items = await this.repository.pendingItems(row.id, TAKEOUT_BATCH);
      if (items.length === 0 && staged === 0) {
        break;
      }
      for (const item of items) {
        this.throwIfStopped(run);
        if (seen.has(item.id)) {
          // Never loop on an item that did not settle.
          await this.repository.itemDone(item.id, 'failed', 'The item could not be finished');
          continue;
        }
        seen.add(item.id);
        try {
          await this.importItem(run, item, options);
          // A photo counts once one of its copies is in; a copy that fails leaves it for the next.
          const photo = item.checksum.toString('hex');
          if (!photos.has(photo)) {
            photos.add(photo);
            run.processed++;
          }
        } catch (error) {
          if (error instanceof TakeoutStop || run.controller.signal.aborted) {
            throw error;
          }
          if (!(error instanceof TakeoutItemError)) {
            this.logger.warn(`Google Photos import ${row.id}: ${item.relativePath} failed: ${errorMessage(error)}`);
          }
          await this.repository.itemDone(item.id, 'failed', errorMessage(error));
        }
        await this.checkpoint(run);
        if (++sinceRefresh >= AUTH_REFRESH_ITEMS) {
          sinceRefresh = 0;
          const refreshed = await this.authFor(row.ownerId);
          if (!refreshed) {
            throw new TakeoutJobError(
              'takeout_owner_unavailable',
              'The account that started this import no longer exists',
            );
          }
          if (refreshed.user.uploadsPaused) {
            throw new TakeoutJobError('takeout_uploads_paused', UPLOADS_PAUSED_MESSAGE);
          }
          run.auth = refreshed;
        }
      }
    }

    while (true) {
      this.throwIfStopped(run);
      const pairs = await this.repository.approvedPairs(row.id, TAKEOUT_BATCH);
      if (pairs.length === 0) {
        break;
      }
      for (const pair of pairs) {
        this.throwIfStopped(run);
        await this.repository.pairDone(pair.photoItemId, pair.videoItemId, await this.linkPair(run, pair));
        await this.checkpoint(run);
      }
    }

    // Every item that failed gets one more attempt, after a pause, before it is reported (owner
    // decision, September 22, 2026). The job goes back to the queue and the retry runs from the rows.
    if (!run.result.itemRetryUsed) {
      const retried =
        (await this.repository.retryFailed(row.id)) +
        (await this.repository.retryFailedPairs(row.id)) +
        (row.connectionId ? await this.connectors.retryFailed(row.id) : 0);
      if (retried > 0) {
        run.result = { ...run.result, itemRetryUsed: true };
        await this.checkpoint(run, true);
        const requeued = await this.operations.requeue(run.operation.id, run.claimToken, {
          delayMs: MEDIA_OPERATION_AUTO_RETRY_DELAY_MS,
          returnAttempt: true,
        });
        if (requeued) {
          this.logger.log(`Google Photos import ${row.id}: retrying ${retried} failed items once`);
          return;
        }
        await this.operations.acknowledgeCancel(run.operation.id, run.claimToken, { released: false });
        return;
      }
    }

    await this.checkpoint(run, true);
    await this.repository.advancePhase(row.id, 'importing', 'completed');
    await this.finish(run.operation.id, run.claimToken);
    this.logger.log(`Google Photos import ${row.id}: import finished`);
  }

  /** FL-1048: the language "Sent by …" is written in; only an import that writes it asks. */
  private async ownerLocale(run: TakeoutRun, options: TakeoutOptions): Promise<string | undefined> {
    if (!options.senderInDescription) {
      return;
    }
    run.locale ??= localeOf((await this.users.get(run.row.ownerId, { withDeleted: false }))?.metadata);
    return run.locale;
  }

  /** Bring one item into the library, or match it to the photo already there, then its metadata. */
  private async importItem(run: TakeoutRun, item: TakeoutItem, options: TakeoutOptions): Promise<void> {
    const { auth, row } = run;
    let assetId = item.assetId;
    let resultKind = item.resultKind;

    if (!assetId) {
      const found = await this.findExisting(auth, item);
      if (found?.isTrashed) {
        throw new TakeoutItemError('This photo is already in your library, in the trash. Restore it, then retry.');
      }
      if (found) {
        // A run of this import that stopped between the upload and recording it left the asset at the
        // path it chose; anything else with this checksum was already in the library.
        const existing = item.createPath ? await this.repository.getAssetState(found.assetId) : undefined;
        assetId = found.assetId;
        resultKind = existing && existing.originalPath === item.createPath ? 'created' : 'matched';
        if (resultKind === 'matched') {
          await this.removeAbandonedCopy(item);
        }
      } else {
        await this.removeAbandonedCopy(item);
        const created = await this.createAsset(run, item, options);
        assetId = created.id;
        resultKind = created.created ? 'created' : 'matched';
      }
      await this.repository.itemAsset(item.id, assetId, resultKind);
    }

    const asset = await this.repository.getAssetState(assetId);
    if (!asset || asset.ownerId !== row.ownerId) {
      throw new TakeoutItemError('The library item this matched is no longer available');
    }
    if (asset.deletedAt) {
      throw new TakeoutItemError('This photo is in your library’s trash. Restore it, then retry.');
    }

    // Locked first, so nothing written below is ever visible unlocked.
    if (item.locked) {
      await this.assets.lock(auth, { ids: [asset.id] });
    }

    // A photo that is Locked in the library, or goes into Locked from Google's Locked Folder, is not
    // changed further and joins no album: Google keeps Locked Folder photos out of albums, and an
    // album shared with others must never gain one.
    let skipAlbums = item.locked || asset.locked;
    const patch: TakeoutAssetPatch =
      resultKind === 'created'
        ? takeoutCreatedPatch(item.metadata, options, await this.ownerLocale(run, options))
        : asset.locked
          ? {}
          : takeoutMatchedPatch(
              item.metadata,
              {
                description: asset.description,
                latitude: asset.latitude,
                longitude: asset.longitude,
                isFavorite: asset.isFavorite,
                archived: asset.visibility === AssetVisibility.Archive,
              },
              options,
            );
    // FL-1045: another source's date is only for a file that carries none; Google's replaces it (above).
    if (
      resultKind === 'created' &&
      options.format &&
      options.dates &&
      item.metadata.takenAt &&
      !(await this.hasOwnDate(item.path))
    ) {
      patch.dateTimeOriginal = item.metadata.takenAt;
    }
    const update = this.toUpdate(patch, asset.visibility);
    let filled = true;
    if (Object.keys(update).length > 0) {
      if (resultKind === 'created') {
        // FL-2092: Google's date is an instant. Another source's is the clock time its export shows, kept as it is.
        await (update.dateTimeOriginal && !options.format
          ? this.assets.update(auth, asset.id, update, { dateIsInstant: true })
          : this.assets.update(auth, asset.id, update));
      } else if (!(await this.assets.fillMissingMetadata(auth, asset.id, update))) {
        skipAlbums = true;
        filled = false;
      }
    }

    // FL-1045: the source's tags. A photo this import created takes them all; one the library already
    // had only when the owner asked for missing details to be filled. Never a Locked photo, whether it
    // was Locked already or this run just locked it: a tag would show it outside Locked.
    const tags = item.metadata.tags ?? [];
    if (
      tags.length > 0 &&
      !item.locked &&
      !asset.locked &&
      (resultKind === 'created' || (options.updateMatchedMetadata && filled))
    ) {
      await this.applyTags(run, asset.id, tags);
    }

    for (const folder of skipAlbums ? [] : item.albums) {
      if (!isTakeoutAlbumSelected(folder, options, !!run.row.connectionId)) {
        continue;
      }
      const albumId = await this.albumFor(run, folder);
      if (!albumId) {
        continue;
      }
      const [outcome] = await this.albums.addAssets(auth, albumId, { ids: [asset.id] });
      if (outcome && !outcome.success && outcome.error !== BulkIdErrorReason.DUPLICATE) {
        throw new TakeoutItemError(`Album membership for “${this.albumName(run, folder)}” could not be restored`);
      }
    }

    await this.repository.itemDone(item.id, resultKind === 'created' ? 'imported' : 'matched');
    // The original is in the library now; the staged copy only took up space.
    await this.staging.remove(item.path);
  }

  /**
   * Whether the staged file carries a date of its own. A file that cannot be read counts as having
   * one: its date is then left to what the library reads from it, never replaced on a guess.
   */
  private async hasOwnDate(staged: string): Promise<boolean> {
    try {
      return !!firstDateTime(await this.metadata.readTags(staged));
    } catch {
      return true;
    }
  }

  /** Give the asset the source's tags, reusing the library's tag of the same name where there is one. */
  private async applyTags(run: TakeoutRun, assetId: string, names: string[]): Promise<void> {
    const fresh = names.filter((name) => !run.tags.has(name));
    if (fresh.length > 0) {
      for (const tag of await this.tags.upsert(run.auth, { tags: fresh })) {
        run.tags.set(tag.value, tag.id);
      }
    }
    const tagIds = [...new Set(names.flatMap((name) => run.tags.get(name) ?? []))];
    if (tagIds.length > 0) {
      await this.tags.bulkTagAssets(run.auth, { tagIds, assetIds: [assetId] });
    }
  }

  /**
   * The copy an earlier run made at `createPath` but never turned into its asset. It is removed only
   * when no asset has it as its original; a copy something refers to is never touched.
   */
  private async removeAbandonedCopy(item: TakeoutItem) {
    if (item.createPath && !(await this.repository.isOriginalPath(item.createPath))) {
      await this.staging.remove(item.createPath);
    }
  }

  /** The photo already in the owner's library with either of the item's digests, if any. */
  private async findExisting(auth: AuthDto, item: TakeoutItem) {
    const { results } = await this.assetMedia.bulkUploadCheck(auth, {
      assets: [
        { id: 'sha256', checksum: item.checksum.toString('hex') },
        { id: 'sha1', checksum: item.legacyChecksum.toString('hex') },
      ],
    });
    // Each digest can name a photo of its own; one the library keeps comes before one in the trash.
    const matches = results.filter((result) => result.assetId);
    const match = matches.find((result) => !result.isTrashed) ?? matches[0];
    return match?.assetId ? { assetId: match.assetId, isTrashed: !!match.isTrashed } : undefined;
  }

  /**
   * Copy the staged file into the library and create its asset. A photo from Google's Locked Folder
   * is created locked, in the same transaction as the asset. The destination is recorded first, so a
   * run that stops after the upload recognises the asset as its own (see `importItem`). `created` is
   * false when the library already had the photo by the time of the upload.
   */
  private async createAsset(
    run: TakeoutRun,
    item: TakeoutItem,
    options: TakeoutOptions,
  ): Promise<{ id: string; created: boolean }> {
    const { auth, row } = run;
    const extension = path.extname(item.name).toLowerCase();
    const destination = StorageCore.getNestedPath(StorageFolder.Upload, row.ownerId, `${randomUUID()}${extension}`);
    const digest = await this.staging
      .copyToLibrary(item.path, item.size, destination, run.controller.signal, () =>
        this.repository.itemCreating(item.id, destination),
      )
      .catch((error) => {
        throw error instanceof TakeoutStagingError ? new TakeoutItemError(error.message) : error;
      });
    this.throwIfStopped(run);
    if (!digest.checksum.equals(item.checksum)) {
      await this.staging.remove(destination);
      throw new TakeoutItemError('The staged file changed after it was scanned');
    }

    const takenAt = options.dates ? (item.metadata.takenAt ?? item.metadata.createdAt) : undefined;
    const title = item.metadata.title;
    // Google's title is the name the photo was uploaded with; the export may have shortened it.
    const filename = title && path.extname(title).toLowerCase() === extension ? title : item.name;
    const restoring = await this.assetMedia.needsOriginal(auth, digest);
    const response = await this.assetMedia.uploadAsset(
      auth,
      {
        filename,
        fileCreatedAt: takenAt ? new Date(takenAt) : item.modifiedAt,
        fileModifiedAt: item.modifiedAt,
        isFavorite: options.favorites && item.metadata.favorite ? true : undefined,
        // `locked` in a request is a lock record written with the asset, never a stored visibility.
        visibility: item.locked ? AssetVisibility.Locked : undefined,
      },
      {
        uuid: randomUUID(),
        checksum: digest.checksum,
        legacyChecksum: digest.legacyChecksum,
        originalPath: destination,
        originalName: item.name,
        size: digest.size,
      },
      undefined,
      undefined,
      // FL-1478: Activity says these came from Google Photos, not from the owner's computer; FL-920: or
      // from the connection, by the name its owner gave it
      row.connectionId
        ? { origin: 'import', label: row.name }
        : run.format === 'google'
          ? TAKEOUT_RUN_ORIGIN
          : { origin: 'import', label: TAKEOUT_FORMAT_LABELS[run.format] },
    );
    if (response.status === AssetMediaStatus.DUPLICATE && /^0{8}-(?:0{4}-){3}0{12}$/.test(response.id)) {
      throw new TakeoutItemError('A matching photo exists but could not be read');
    }
    // FL-1472: bytes that put back a photo whose own file was lost, damaged or repaired match that photo
    const created = response.status === AssetMediaStatus.CREATED && !restoring;
    if (created) {
      // Counted now, so the account's quota applies to the rest of this run as it goes.
      run.auth.user.quotaUsageInBytes += digest.size;
    }
    return { id: response.id, created };
  }

  private toUpdate(patch: TakeoutAssetPatch, visibility: string): UpdateAssetDto {
    const update: UpdateAssetDto = {};
    if (patch.description !== undefined) {
      update.description = patch.description;
    }
    if (patch.dateTimeOriginal !== undefined) {
      update.dateTimeOriginal = patch.dateTimeOriginal;
    }
    if (patch.latitude !== undefined && patch.longitude !== undefined) {
      update.latitude = patch.latitude;
      update.longitude = patch.longitude;
    }
    if (patch.isFavorite) {
      update.isFavorite = true;
    }
    // Only from the timeline: a hidden Live Photo part stays hidden.
    if (patch.archive && visibility === AssetVisibility.Timeline) {
      update.visibility = AssetVisibility.Archive;
    }
    return update;
  }

  /** The album a folder becomes: the one an earlier import made, a new one, or nothing if the person removed it. */
  private async albumFor(run: TakeoutRun, folder: string): Promise<string | null> {
    const cached = run.albums.get(folder);
    if (cached !== undefined) {
      return cached;
    }
    // A connection's albums are its own: a Dropbox "Trips" and a Drive "Trips" are two albums. FL-1045: so
    // are another export's: a Flickr "Trips" is not the Google Photos folder "Trips".
    const source = run.row.connectionId ?? (run.format === 'google' ? '' : run.format);
    const { ownerId } = run.row;
    let albumId: string | null | undefined = await this.repository.getAlbumFor(ownerId, source, folder);
    if (!albumId) {
      if (await this.repository.isFolderAlbumRemoved(ownerId, source, folder)) {
        run.albums.set(folder, null);
        return null;
      }
      const album = await this.albums.create(run.auth, { albumName: this.albumName(run, folder).slice(0, 255) });
      albumId = await this.repository.setAlbumFor(ownerId, source, folder, album.id);
      if (albumId !== album.id) {
        // Another run made this folder's album first, or the person removed it meanwhile; keep theirs.
        await this.albums.delete(run.auth, album.id);
      }
    }
    run.albums.set(folder, albumId);
    return albumId;
  }

  /** A Google Photos album is named after its folder; another export's album by the title the export gives it. */
  private albumName(run: TakeoutRun, folder: string) {
    return run.format === 'google' ? path.posix.basename(folder) : folder;
  }

  /** Link an approved Live Photo pair; returns why it could not be linked, or null. */
  private async linkPair(
    run: TakeoutRun,
    pair: { photoAssetId: string | null; videoAssetId: string | null },
  ): Promise<string | null> {
    if (!pair.photoAssetId || !pair.videoAssetId) {
      return 'Both parts must be imported before they can be linked';
    }
    try {
      const photo = await this.repository.getAssetState(pair.photoAssetId);
      if (photo?.livePhotoVideoId === pair.videoAssetId) {
        return null;
      }
      const outcome = await this.livePhoto.relinkOne(run.auth, pair.photoAssetId, pair.videoAssetId);
      return outcome.success ? null : (outcome.error ?? 'The Live Photo could not be linked');
    } catch (error) {
      return errorMessage(error);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Job plumbing                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * The heartbeat: extend the lease by writing the progress the run has, and learn whether the owner
   * asked to pause or cancel. Either stops the run where it is (see `settleInterrupt`).
   */
  private async pulse(run: TakeoutRun): Promise<void> {
    if (run.controller.signal.aborted) {
      return;
    }
    const total = run.total ?? 0;
    const written = await this.operations.setBulkResult(run.operation.id, run.claimToken, {
      result: run.result as Record<string, unknown>,
      processedUnits: run.processed,
      totalUnits: Math.max(total, run.processed),
      progress: mediaOperationProgress(run.processed, Math.max(total, run.processed)) ?? 0,
      leaseMs: TAKEOUT_LEASE_MS,
    });
    if (!written) {
      run.controller.abort(new TakeoutStop('The claim on this job was lost'));
    } else if (written.status === MediaOperationStatus.Cancelling || written.cancelRequestedAt) {
      run.controller.abort(new TakeoutInterrupt('cancel'));
    } else if (written.pauseRequestedAt) {
      run.controller.abort(new TakeoutInterrupt('pause'));
    }
  }

  /** Settle a pause or cancel the heartbeat interrupted a step for. */
  private async settleInterrupt(run: TakeoutRun, interrupt: TakeoutInterrupt): Promise<void> {
    const { id } = run.operation;
    if (interrupt.request === 'cancel') {
      await this.operations.acknowledgeCancel(id, run.claimToken, { released: false });
      this.logger.log(`Google Photos import job ${id} cancelled by its owner`);
      return;
    }
    if (await this.operations.settlePause(id, run.claimToken)) {
      this.logger.log(`Google Photos import job ${id} paused by its owner`);
      return;
    }
    // Resumed again before the pause landed: hand the job back so the next claim carries on.
    if (!(await this.operations.requeue(id, run.claimToken, { delayMs: 0, returnAttempt: true }))) {
      await this.operations.acknowledgeCancel(id, run.claimToken, { released: false });
    }
  }

  /**
   * Write progress, and learn in the same round trip whether to carry on. Throttled unless `force`.
   * Stops the run (`TakeoutStop`) when the claim is gone, or after settling a cancel or a pause.
   */
  private async checkpoint(run: TakeoutRun, force = false): Promise<void> {
    this.throwIfStopped(run);
    await run.heartbeat;
    this.throwIfStopped(run);
    const now = Date.now();
    if (!force && now - run.lastWrite < TAKEOUT_PROGRESS_INTERVAL_MS) {
      return;
    }
    run.lastWrite = now;
    const total = run.total ?? 0;
    const written = await this.operations.setBulkResult(run.operation.id, run.claimToken, {
      result: run.result as Record<string, unknown>,
      processedUnits: run.processed,
      totalUnits: Math.max(total, run.processed),
      progress: mediaOperationProgress(run.processed, Math.max(total, run.processed)) ?? 0,
      leaseMs: TAKEOUT_LEASE_MS,
    });
    this.throwIfStopped(run);
    await this.proceed(run, written);
  }

  private async proceed(run: TakeoutRun, written: MediaOperationWriteState | undefined): Promise<void> {
    const { id } = run.operation;
    if (!written) {
      this.logger.warn(`Google Photos import job ${id}: claim lost, stopping`);
      throw new TakeoutStop('claim lost');
    }
    if (written.status === MediaOperationStatus.Cancelling || written.cancelRequestedAt) {
      await this.operations.acknowledgeCancel(id, run.claimToken, { released: false });
      this.logger.log(`Google Photos import job ${id} cancelled by its owner`);
      throw new TakeoutStop('cancelled');
    }
    if (written.pauseRequestedAt) {
      if (await this.operations.settlePause(id, run.claimToken)) {
        this.logger.log(`Google Photos import job ${id} paused by its owner`);
        throw new TakeoutStop('paused');
      }
      // A withdrawn pause can continue; cancellation or claim loss cannot.
      if (!(await this.operations.heartbeat(id, run.claimToken, TAKEOUT_LEASE_MS, { requireActiveClaim: true }))) {
        await this.operations.acknowledgeCancel(id, run.claimToken, { released: false });
        throw new TakeoutStop('claim no longer active');
      }
    }
  }

  private throwIfStopped(run: TakeoutRun) {
    if (run.controller.signal.aborted) {
      throw run.controller.signal.reason instanceof Error ? run.controller.signal.reason : new TakeoutStop('stopped');
    }
  }

  private async finish(id: string, claimToken: string) {
    if (
      (await this.operations.beginValidation(id, claimToken)) &&
      (await this.operations.complete(id, claimToken, { resultAssetId: null }))
    ) {
      return;
    }
    await this.operations.acknowledgeCancel(id, claimToken, { released: false });
  }

  /**
   * The owner, acting through the system worker: elevated, so Locked media the owner has is reached
   * without a PIN-unlocked session (owner decision, September 22, 2026). Ownership, quota and album
   * access are still checked on every call, and this auth never leaves the worker.
   */
  async authFor(ownerId: string): Promise<AuthDto | null> {
    const user = await this.users.get(ownerId, { withDeleted: false });
    if (!user) {
      return null;
    }
    return {
      user: {
        id: user.id,
        isAdmin: user.isAdmin,
        name: user.name,
        email: user.email,
        quotaUsageInBytes: user.quotaUsageInBytes,
        quotaSizeInBytes: user.quotaSizeInBytes,
        // FL-538: an import started before uploads were paused stops adding items once they are
        uploadsPaused: user.uploadsPaused,
      },
      session: { id: this.sessionId, hasElevatedPermission: true },
    };
  }
}
