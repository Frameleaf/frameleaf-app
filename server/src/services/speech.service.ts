import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import {
  SpeechFailedResponseDto,
  SpeechRevisionDto,
  SpeechSearchDto,
  SpeechSettingsUpdateDto,
  SpeechStatusDto,
} from 'src/dtos/speech.dto.js';
import {
  FrameleafWorker,
  MediaOperationKind,
  MediaOperationStatus,
  MlDestinationKind,
  MlWorkload,
  StorageFolder,
} from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MachineLearningRepository,
  MlSelection,
  TranscriptionUnavailableError,
  isTransportError,
} from 'src/repositories/machine-learning.repository.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SpeechRepository, speechDefaults } from 'src/repositories/speech.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioTranscriptionRepository } from 'src/repositories/studio-transcription.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { readConfig } from 'src/utils/config.js';
import { admissionRefusalOf, selectMlDestination } from 'src/utils/ml-destination.js';
import { SPOKEN_WORDS_WORK } from 'src/utils/overnight.js';
import {
  SPEECH_AUTO_MODEL,
  SPEECH_LANGUAGE_CONFIDENCE,
  desktopSpeechModel,
  speechChunks,
  speechQuery,
  speechWords,
} from 'src/utils/speech.js';

const LEASE_MS = 120_000;
const SPEECH_DUE_INTERVAL_MS = 30_000;
const SPEECH_CLEANUP_INTERVAL_MS = 5 * 60_000;
const SPEECH_IDENTITY_CACHE_MS = 60_000;
/** How long an unreachable computer is left alone before its next video is tried. */
const WORKER_AWAY_MS = 60_000;
/** At most one index wake and change notice per owner in this long (see `ownerChanged`). */
export const SPEECH_WAKE_INTERVAL_MS = 1000;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const speechFolder = (ownerId: string) =>
  join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), 'speech-index');

/** Before any audio is sent: the computer refused or did not answer, which says nothing about the video. */
const isWorkerAway = (error: unknown) =>
  admissionRefusalOf(error) !== null ||
  error instanceof TranscriptionUnavailableError ||
  isTransportError(error) ||
  (error instanceof DOMException && error.name === 'TimeoutError');

@Injectable()
export class SpeechService {
  private workerId = `speech-${randomUUID()}`;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private abort?: AbortController;
  private stopping = false;
  private cleanupCursor?: string;
  private lastDueCheckAt = 0;
  private lastCleanupAt = 0;
  private dueWakeGeneration = 0;
  private wakes = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>();
  /** Until when each destination that could not take a video is left alone. */
  private awayUntil = new Map<string, number>();
  private identityCache = new Map<
    string,
    { at: number; identity: Awaited<ReturnType<MachineLearningRepository['transcriptionIdentity']>> | null }
  >();
  private identityInFlight = new Map<
    string,
    Promise<Awaited<ReturnType<MachineLearningRepository['transcriptionIdentity']>> | null>
  >();
  constructor(
    private repository: SpeechRepository,
    private operations: MediaOperationRepository,
    private media: MediaRepository,
    private storage: StorageRepository,
    private audio: StudioTranscriptionRepository,
    private machineLearning: MachineLearningRepository,
    private mlDestinations: MlDestinationRepository,
    private logger: LoggingRepository,
    private websocket: WebsocketRepository,
    @Optional() private configRepository?: ConfigRepository,
    @Optional() private systemMetadataRepository?: SystemMetadataRepository,
    @Optional() private jobRepository?: JobRepository,
  ) {
    this.logger.setContext(SpeechService.name);
  }

  private changed(ownerId: string) {
    this.websocket.clientSend('on_speech_index_change', ownerId);
  }

  private wakeDue() {
    this.dueWakeGeneration++;
    this.lastDueCheckAt = 0;
    this.websocket.serverSend?.('SpeechIndexWake');
    if (this.timer) {
      this.tick();
    }
  }

  @OnEvent({ name: 'SpeechIndexWake', workers: [FrameleafWorker.Microservices], server: true })
  onSpeechIndexWake() {
    this.dueWakeGeneration++;
    this.lastDueCheckAt = 0;
    this.tick();
  }

  @OnEvent({ name: 'AssetChanged' })
  async onAssetChanged({ assetId }: { assetId: string }) {
    await this.assetsChanged([assetId], undefined, true);
  }

  @OnEvent({ name: 'AssetsChanged' })
  async onAssetsChanged({ assetIds }: { assetIds: string[] }) {
    await this.assetsChanged(assetIds, undefined, true);
  }

  @OnEvent({ name: 'AssetLocked' })
  async onAssetLocked({ assetIds }: { assetIds: string[] }) {
    await this.assetsChanged(assetIds, undefined, true);
  }

  /**
   * An import changes thousands of photos a minute, each one an event. Waking the owner's index on every one wrote
   * the same `speech_settings` row each time, and every notice made each open Spoken words page ask for its counts
   * again. One wake and one notice per owner at most every {@link SPEECH_WAKE_INTERVAL_MS}, with one more after the
   * last event, so the final change is never missed (the index also looks again by itself every 30 seconds).
   * Only those per-photo events are coalesced: anything else (a trash, restore or delete someone just did) is not
   * held back.
   */
  private async ownerChanged(ownerId: string, coalesce = false) {
    let wake = this.wakes.get(ownerId);
    if (!wake) {
      wake = { last: 0 };
      this.wakes.set(ownerId, wake);
    }
    if (!coalesce) {
      await this.wakeNow(ownerId, wake);
      return;
    }
    if (wake.timer) {
      return;
    }
    const wait = wake.last + SPEECH_WAKE_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      await this.wakeNow(ownerId, wake);
      return;
    }
    const pending = wake;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      void this.wakeNow(ownerId, pending).catch((error) =>
        this.logger.warn(`Unable to wake the speech index of ${ownerId}: ${error}`),
      );
    }, wait);
    pending.timer.unref?.();
  }

  private async wakeNow(ownerId: string, wake: { last: number }) {
    wake.last = Date.now();
    await this.repository.wake(ownerId);
    this.changed(ownerId);
    this.wakeDue();
  }

  // Bulk events can carry an empty userId (integrity repair), so owners also come from the assets themselves.
  private async assetsChanged(assetIds: string[], userId?: string, coalesce = false) {
    const owners = new Set(await this.repository.assetOwners(assetIds));
    if (userId) {
      owners.add(userId);
    }
    for (const ownerId of owners) await this.ownerChanged(ownerId, coalesce);
  }

  @OnEvent({ name: 'AssetTrashAll' })
  async onAssetTrashAll({ assetIds, userId }: { assetIds: string[]; userId: string }) {
    await this.assetsChanged(assetIds, userId);
  }

  @OnEvent({ name: 'AssetDeleteAll' })
  async onAssetDeleteAll({ assetIds, userId }: { assetIds: string[]; userId: string }) {
    await this.assetsChanged(assetIds, userId);
  }

  @OnEvent({ name: 'AssetRestoreAll' })
  async onAssetRestoreAll({ assetIds, userId }: { assetIds: string[]; userId: string }) {
    await this.assetsChanged(assetIds, userId);
  }

  @OnEvent({ name: 'AssetMetadataExtracted' })
  async onAssetMetadataExtracted({ userId }: { userId: string }) {
    await this.ownerChanged(userId, true);
  }

  @OnEvent({ name: 'AssetTrash' })
  async onAssetTrash({ userId }: { userId: string }) {
    await this.ownerChanged(userId);
  }

  @OnEvent({ name: 'AssetDelete' })
  async onAssetDelete({ userId }: { userId: string }) {
    await this.ownerChanged(userId);
  }

  @OnEvent({ name: 'AssetHide' })
  async onAssetHide({ userId }: { userId: string }) {
    await this.ownerChanged(userId);
  }

  @OnEvent({ name: 'AssetShow' })
  async onAssetShow({ userId }: { userId: string }) {
    await this.ownerChanged(userId);
  }

  @OnEvent({ name: 'PersonChanged' })
  async onPersonChanged({ ownerId }: { ownerId: string }) {
    await this.ownerChanged(ownerId);
  }

  @OnEvent({ name: 'AssetLocalEffects' })
  async onAssetLocalEffects({ ownerId }: { ownerId: string }) {
    await this.ownerChanged(ownerId);
  }

  @OnEvent({ name: 'AlbumUserRemove' })
  async onAlbumUserRemove({ userId }: { userId: string }) {
    await this.ownerChanged(userId);
  }

  @OnEvent({ name: 'AlbumUpdate' })
  async onAlbumUpdate({ userIds, recipientIds }: { userIds: string[]; recipientIds: string[] }) {
    for (const ownerId of new Set([...userIds, ...recipientIds])) await this.ownerChanged(ownerId);
  }

  private owner(auth: AuthDto) {
    if (auth.sharedLink) throw new NotFoundException('Speech indexing not found');
    return auth.user.id;
  }

  private async speechModelName(): Promise<string> {
    if (this.configRepository && this.systemMetadataRepository) {
      try {
        const config = await readConfig({
          configRepo: this.configRepository,
          metadataRepo: this.systemMetadataRepository,
          logger: this.logger,
        });
        return config.machineLearning.speech?.modelName || SPEECH_AUTO_MODEL;
      } catch {
        return SPEECH_AUTO_MODEL;
      }
    }
    return SPEECH_AUTO_MODEL;
  }

  private async selectDestination(destinationId: string, jobId: string | null = null, desktopPool?: 'only') {
    const destination = await this.mlDestinations.getById(destinationId);
    if (!destination || ![MlDestinationKind.Local, MlDestinationKind.Lan].includes(destination.kind)) {
      throw new TranscriptionUnavailableError('Speech requires this server or a home-network worker');
    }
    return selectMlDestination(
      { mlDestinationRepository: this.mlDestinations, machineLearningRepository: this.machineLearning },
      {
        workload: MlWorkload.StudioAi,
        destinationId,
        jobId,
        jobName: 'speech-transcription',
        studioFeature: 'captions',
        ...(desktopPool && { desktopPool }),
      },
    );
  }

  /**
   * The index belongs to the model of the chosen destination. A desktop that is awake only helps transcribe: if it
   * decided the fingerprint, the whole index would be thrown away each time a computer slept or woke.
   */
  private async indexIdentity(destinationId: string, modelName: string) {
    return this.machineLearning.transcriptionIdentity(await this.selectDestination(destinationId), modelName);
  }

  /** The other computers at home that could stand in for the chosen one, this server first. Never the cloud. */
  private async otherDestinations(chosenId: string) {
    const isHome = ({ kind }: { kind: string }) => kind === MlDestinationKind.Local || kind === MlDestinationKind.Lan;
    return (await this.mlDestinations.getAll())
      .filter((row) => row.id !== chosenId && row.enabled && isHome(row))
      .toSorted((a, b) => Number(b.kind === MlDestinationKind.Local) - Number(a.kind === MlDestinationKind.Local))
      .map(({ id }) => id);
  }

  /**
   * A Frameleaf Desktop that is ready now, or null. Its work is handed out in the name of a computer at home, which
   * does not have to be awake for that; when the chosen one was removed or turned off, another lends its name.
   */
  private async admitDesktop(
    destinationIds: string[],
    origin: { jobId: string | null; ownerId: string; sourceAssetId?: string },
  ) {
    if (typeof this.machineLearning.selectV3DesktopPool !== 'function') {
      return null;
    }
    const modelName = desktopSpeechModel(await this.speechModelName());
    for (const destinationId of destinationIds) {
      let selection: MlSelection;
      try {
        selection = await this.selectDestination(destinationId, origin.jobId, 'only');
      } catch {
        continue;
      }
      const pool = await this.machineLearning.selectV3DesktopPool(selection, {
        workloadKey: 'speech-transcribe',
        modelName,
        ...origin,
        requireReady: true,
      });
      return pool.desktopTask ? pool : null;
    }
    return null;
  }

  /**
   * Who listens to this video: a Frameleaf Desktop that is ready, else the chosen computer, else another one at home
   * with the same model (a different one would make every finished transcript stale). Throws why the chosen one
   * could not when nobody can.
   */
  private async admit(operation: MediaOperation, sourceAssetId: string, modelName: string) {
    const chosenId = String(operation.snapshot.destinationId);
    const others = await this.otherDestinations(chosenId);
    const desktop = await this.admitDesktop([chosenId, ...others], {
      jobId: operation.id,
      ownerId: operation.ownerId,
      sourceAssetId,
    });
    if (desktop) {
      return { selection: desktop, identity: await this.machineLearning.transcriptionIdentity(desktop, modelName) };
    }
    try {
      const selection = await this.selectDestination(chosenId, operation.id);
      return { selection, identity: await this.machineLearning.transcriptionIdentity(selection, modelName) };
    } catch (error) {
      if (!isWorkerAway(error)) throw error;
      for (const destinationId of others) {
        try {
          const selection = await this.selectDestination(destinationId, operation.id);
          const identity = await this.machineLearning.transcriptionIdentity(selection, modelName);
          if (identity.fingerprint === operation.snapshot.modelFingerprint) return { selection, identity };
        } catch {
          // this one is away too
        }
      }
      throw error;
    }
  }

  /** Whether videos are listened to although the chosen computer is away (see `admit`). */
  private async isCovered(ownerId: string, chosenId: string, modelFingerprint: string | null) {
    if (!modelFingerprint) return false;
    const others = await this.otherDestinations(chosenId);
    if (await this.admitDesktop([chosenId, ...others], { jobId: null, ownerId })) return true;
    const modelName = await this.speechModelName();
    for (const destinationId of others) {
      const identity = await this.cachedIndexIdentity(destinationId, modelName);
      if (identity?.fingerprint === modelFingerprint) return true;
    }
    return false;
  }

  private async cachedIndexIdentity(destinationId: string, modelName: string) {
    const key = `${destinationId}/${modelName}`;
    const cached = this.identityCache.get(key);
    if (cached && Date.now() - cached.at < SPEECH_IDENTITY_CACHE_MS) {
      return cached.identity;
    }
    const existing = this.identityInFlight.get(key);
    if (existing) {
      return existing;
    }
    const pending = this.indexIdentity(destinationId, modelName)
      .then((identity) => {
        this.identityCache.set(key, { at: Date.now(), identity });
        return identity;
      })
      .catch(() => {
        this.identityCache.set(key, { at: Date.now(), identity: null });
        return null;
      })
      .finally(() => {
        if (this.identityInFlight.get(key) === pending) {
          this.identityInFlight.delete(key);
        }
      });
    this.identityInFlight.set(key, pending);
    return pending;
  }

  /**
   * Follows the worker's current model and re-reads the settings it left, or null when the worker did not answer.
   * Search needs only this, not the library-wide counts.
   */
  private async refreshModel(
    ownerId: string,
    settings: Awaited<ReturnType<SpeechRepository['settings']>>,
    options: { cached?: boolean } = {},
  ) {
    if (!settings?.destinationId) {
      return null;
    }
    const modelName = await this.speechModelName();
    let identity: Awaited<ReturnType<MachineLearningRepository['transcriptionIdentity']>> | null;
    if (options.cached) {
      identity = await this.cachedIndexIdentity(settings.destinationId, modelName);
    } else {
      try {
        identity = await this.indexIdentity(settings.destinationId, modelName);
        this.identityCache.set(`${settings.destinationId}/${modelName}`, { at: Date.now(), identity });
      } catch {
        /* A missing worker is an explicit state; existing transcripts remain private and readable. */
        return null;
      }
    }
    if (!identity) {
      return null;
    }
    if (settings.enabled && settings.modelFingerprint !== identity.fingerprint) {
      if (options.cached) {
        // Confirm a cached mismatch against the live worker before rewriting the stored fingerprint.
        try {
          identity = await this.indexIdentity(settings.destinationId, modelName);
          this.identityCache.set(`${settings.destinationId}/${modelName}`, { at: Date.now(), identity });
        } catch {
          return null;
        }
      }
      if (settings.modelFingerprint !== identity.fingerprint) {
        await this.repository.setModel(ownerId, settings.generation, identity.fingerprint);
        this.changed(ownerId);
        this.wakeDue();
      }
    }
    return this.repository.settings(ownerId);
  }

  async status(auth: AuthDto): Promise<SpeechStatusDto> {
    const ownerId = this.owner(auth);
    const current = await this.repository.settings(ownerId);
    if (!current) {
      return {
        enabled: speechDefaults.enabled,
        scope: speechDefaults.scope,
        albumIds: speechDefaults.albumIds,
        destinationId: speechDefaults.destinationId,
        generation: null,
        indexed: 0,
        pending: 0,
        failed: 0,
        workerAvailable: false,
        error: null,
      };
    }
    const refreshed = current.enabled ? await this.refreshModel(ownerId, current, { cached: true }) : null;
    const settings = refreshed ?? current;
    const counts = await this.repository.status(ownerId);
    // A computer that was removed is not chosen any more, so the settings ask for another one.
    const isRemoved =
      !refreshed && !!settings.destinationId && !(await this.mlDestinations.getById(settings.destinationId));
    const workerAvailable =
      refreshed !== null ||
      (settings.enabled &&
        !!settings.destinationId &&
        (await this.isCovered(ownerId, settings.destinationId, settings.modelFingerprint)));
    const config = settings ?? speechDefaults;
    const held = config.enabled && counts.pending > 0 ? await this.heldBack() : null;
    return {
      enabled: config.enabled,
      scope: config.scope,
      albumIds: config.albumIds,
      destinationId: isRemoved ? null : config.destinationId,
      generation: settings?.generation ?? null,
      ...counts,
      workerAvailable,
      error: settings?.enabled && !workerAvailable ? 'unavailable' : counts.failed ? 'failed' : null,
      ...(held?.isPaused && { isPaused: true }),
      ...(held?.closedUntil && { resumesAt: held.closedUntil.toISOString() }),
    };
  }

  /** FL-2491: which of your videos could not be listened to, and in short why. */
  async failed(auth: AuthDto): Promise<SpeechFailedResponseDto> {
    this.owner(auth);
    const rows = await this.repository.failed(auth);
    return {
      items: rows.map(({ assetId, fileName, errorCode, finishedAt }) => ({
        assetId,
        fileName,
        reason: errorCode ? (errorCode === 'speech_unavailable' ? 'unavailable' : 'failed') : null,
        failedAt: finishedAt ? new Date(finishedAt).toISOString() : null,
      })),
    };
  }

  /** FL-2491: paused by an administrator, or waiting for the overnight window. */
  private async heldBack() {
    const hold = await this.jobRepository?.getQueueHold(SPOKEN_WORDS_WORK);
    return hold?.isPaused || hold?.closedUntil ? hold : null;
  }

  async configure(auth: AuthDto, dto: SpeechSettingsUpdateDto) {
    const ownerId = this.owner(auth);
    if (dto.enabled && dto.destinationId) {
      const destination = await this.mlDestinations.getById(dto.destinationId);
      if (!destination || ![MlDestinationKind.Local, MlDestinationKind.Lan].includes(destination.kind)) {
        throw new BadRequestException('Choose this server or a home-network worker');
      }
    }
    await this.repository.configure(ownerId, dto);
    this.changed(ownerId);
    this.wakeDue();
    return this.status(auth);
  }

  async purge(auth: AuthDto, dto: SpeechRevisionDto) {
    const ownerId = this.owner(auth);
    await this.repository.configure(ownerId, dto, true);
    this.changed(ownerId);
    this.wakeDue();
    return this.status(auth);
  }

  async retry(auth: AuthDto, dto: SpeechRevisionDto) {
    await this.repository.retry(this.owner(auth), dto.expectedGeneration);
    this.changed(auth.user.id);
    this.wakeDue();
    return this.status(auth);
  }

  async search(auth: AuthDto, dto: SpeechSearchDto) {
    const ownerId = this.owner(auth);
    let clauses;
    try {
      clauses = speechQuery(dto.query);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    await this.refreshModel(ownerId, await this.repository.settings(ownerId));
    return this.repository.search(auth, dto, clauses);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.stopping = false;
    this.timer ??= setInterval(() => this.tick(), 5000);
    this.tick();
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const wake of this.wakes.values()) clearTimeout(wake.timer);
    this.wakes.clear();
    this.abort?.abort();
    await this.active;
  }

  tick() {
    if (this.active || this.stopping) return;
    this.active = this.drain()
      .catch(() => this.logger.warn('Speech indexing is waiting for its worker'))
      .finally(() => {
        this.active = undefined;
      });
  }

  async drain() {
    const now = Date.now();
    const runCleanup = this.lastCleanupAt === 0 || now - this.lastCleanupAt >= SPEECH_CLEANUP_INTERVAL_MS;
    if (runCleanup) {
      this.lastCleanupAt = now;
      await this.cleanupFolders();
    }
    if (this.lastDueCheckAt === 0 || now - this.lastDueCheckAt >= SPEECH_DUE_INTERVAL_MS) {
      const startGeneration = this.dueWakeGeneration;
      const due = await this.repository.due();
      this.lastDueCheckAt = due.length > 0 || this.dueWakeGeneration !== startGeneration ? 0 : now;
      const speechModel = due.length > 0 ? await this.speechModelName() : SPEECH_AUTO_MODEL;
      for (const settings of due) {
        try {
          const identity = await this.indexIdentity(settings.destinationId!, speechModel).catch((error) => {
            // While the computer is away its videos are still queued for the model it had: another may take them.
            if (!settings.modelFingerprint) throw error;
            return null;
          });
          if (identity) {
            this.identityCache.set(`${settings.destinationId!}/${speechModel}`, { at: Date.now(), identity });
            if (settings.modelFingerprint !== identity.fingerprint) {
              await this.repository.setModel(settings.ownerId, settings.generation, identity.fingerprint);
              this.changed(settings.ownerId);
            }
          }
          const inserted = await this.repository.reconcile(settings.ownerId);
          if (inserted > 0) {
            this.operations.invalidateIdleCache?.();
          }
        } catch {
          // Let other accounts enter the bounded scheduler page while this worker is unavailable.
          await this.repository.defer(settings.ownerId, settings.generation);
        }
      }
    }
    const kinds = [MediaOperationKind.SpeechTranscription];
    const away = this.destinationsAway();
    // with nothing waiting (the usual case) this reads nothing more: the operations' own idle snapshot answers
    const job =
      (await this.operations.canSkipIdlePoll(kinds)) || (await this.heldBack())
        ? null
        : await this.operations.claimNext({
            kinds,
            workerId: this.workerId,
            leaseMs: LEASE_MS,
            ...(away.length > 0 && { holdBack: { kinds, destinationIds: away } }),
          });
    if (job) {
      this.lastDueCheckAt = 0;
      await this.run(job.operation, job.claimToken);
    }
    if (runCleanup || job) {
      await this.repository.cleanup();
    }
  }

  private destinationsAway() {
    for (const [destinationId, until] of this.awayUntil) {
      if (until <= Date.now()) this.awayUntil.delete(destinationId);
    }
    return this.awayUntil.keys().toArray();
  }

  private async cleanupFolders() {
    const owners = await this.repository.owners(this.cleanupCursor);
    for (const { ownerId } of owners) {
      if (!UUID.test(ownerId)) continue;
      const root = speechFolder(ownerId);
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
        const operation = await this.operations.getForWorker(entry.name);
        if (
          operation?.ownerId === ownerId &&
          operation.claimExpiresAt &&
          new Date(operation.claimExpiresAt).getTime() + 30_000 > Date.now()
        )
          continue;
        await this.storage.unlinkDir(join(root, entry.name), { recursive: true, force: true });
      }
    }
    this.cleanupCursor = owners.length === 50 ? owners.at(-1)!.ownerId : undefined;
  }

  async run(operation: MediaOperation, claimToken: string) {
    if ([operation.id, operation.ownerId, claimToken].some((value) => !UUID.test(value))) return;
    const folder = join(speechFolder(operation.ownerId), operation.id, claimToken);
    const controller = new AbortController();
    this.abort = controller;
    if (this.stopping) controller.abort();
    const destinationId = String(operation.snapshot.destinationId);
    let isAdmitted = false;
    let heartbeatPending: Promise<void> | undefined;
    let progressPending = Promise.resolve();
    const check = async () => {
      if (
        !(await this.operations.heartbeat(operation.id, claimToken, LEASE_MS)) ||
        !(await this.repository.source(operation, claimToken))
      ) {
        throw new Error('Speech source or claim was revoked');
      }
      controller.signal.throwIfAborted();
    };
    const heartbeat = setInterval(() => {
      if (heartbeatPending) return;
      heartbeatPending = check()
        .catch((error) => controller.abort(error))
        .finally(() => {
          heartbeatPending = undefined;
        });
    }, 5000);
    try {
      await check();
      const source = (await this.repository.source(operation, claimToken))!;
      const speechModel = await this.speechModelName();
      const { selection, identity } = await this.admit(operation, source.id, speechModel);
      isAdmitted = true;
      if (!selection.desktopTask && identity.fingerprint !== operation.snapshot.modelFingerprint)
        throw new Error('Speech model changed');
      const info = await this.media.probe(source.originalPath, { signal: controller.signal, countFrames: false });
      const durationMs = Math.ceil(info.format.duration * 1000);
      let checkpoint = await this.repository.checkpoint(operation.id);
      if (checkpoint && checkpoint.model !== identity.model) {
        // begun by another computer with another model: one file is not mixed from two
        if (!(await this.repository.restart(operation, claimToken))) throw new Error('Speech scope changed');
        checkpoint = undefined;
      }
      let index = checkpoint?.nextChunk ?? 0;
      const chunks = info.audioStreams.length > 0 ? speechChunks(durationMs, index) : [];
      let language = checkpoint?.language ?? null;
      // Only a worker that answered as the automatic model is asked for it; it picks Parakeet or Whisper by
      // language. The language it is sure of is named on the chunks after it, so one file stays with one of
      // them. A resumed file listens again: the stored language does not say how sure the worker was.
      const auto = identity.model === SPEECH_AUTO_MODEL;
      let spoken: string | null = null;
      this.storage.mkdirSync(folder);
      // A reclaimed operation owns a new claim directory; old claims cannot publish or resume it.
      const parent = join(speechFolder(operation.ownerId), operation.id);
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && UUID.test(entry.name) && entry.name !== claimToken) {
          await this.storage.unlinkDir(join(parent, entry.name), { recursive: true, force: true });
        }
      }
      for (const chunk of chunks) {
        await check();
        const wav = join(folder, 'audio.wav');
        await this.audio.extractAudio(
          source.originalPath,
          wav,
          {
            startSeconds: String(chunk.startMs / 1000),
            durationSeconds: String((chunk.endMs - chunk.startMs) / 1000),
          },
          controller.signal,
        );
        await check();
        const transcript = await this.machineLearning.transcribe(
          selection,
          wav,
          { language: spoken, modelName: auto || selection.desktopTask ? speechModel : undefined },
          controller.signal,
          (segment) => {
            const processed = Math.min(durationMs, chunk.startMs + segment.end * 1000);
            progressPending = progressPending
              .then(async () => {
                await this.operations.reportProgress(operation.id, claimToken, {
                  status: MediaOperationStatus.Rendering,
                  processedUnits: Math.round(processed),
                  totalUnits: durationMs,
                  progress: durationMs ? (processed / durationMs) * 95 : 0,
                });
              })
              .catch((error) => controller.abort(error));
          },
        );
        await progressPending;
        controller.signal.throwIfAborted();
        if (transcript.info.fingerprint !== identity.fingerprint || transcript.info.model !== identity.model)
          throw new Error('Speech model changed during transcription');
        language ??= transcript.info.language;
        if (auto && transcript.info.languageProbability >= SPEECH_LANGUAGE_CONFIDENCE)
          spoken ??= transcript.info.language;
        const words = speechWords(transcript.segments, chunk);
        if (!(await this.repository.saveChunk(operation, claimToken, index, words, identity.model, language)))
          throw new Error('Speech scope changed');
        await this.storage.unlinkDir(wav, { force: true });
        index++;
      }
      await check();
      const hash = createHash(source.checksum.length === 20 ? 'sha1' : 'sha256');
      for await (const bytes of createReadStream(source.originalPath, { signal: controller.signal }))
        hash.update(bytes);
      if (!hash.digest().equals(source.checksum)) throw new Error('Speech source checksum changed');
      // Asked of the same computer that transcribed: another one may have woken since.
      const finalIdentity = await this.machineLearning.transcriptionIdentity(selection, speechModel);
      if (finalIdentity.fingerprint !== identity.fingerprint)
        throw new Error('Speech model changed before publication');
      await check();
      if (
        !(await this.operations.beginValidation(operation.id, claimToken, true)) ||
        !(await this.repository.publish(operation, claimToken, identity.model, language))
      ) {
        throw new Error('Speech publication was cancelled');
      }
      this.changed(operation.ownerId);
    } catch (error) {
      const held = await this.operations.getForWorker(operation.id);
      if (held?.claimToken === claimToken && held.status === MediaOperationStatus.Cancelling) {
        await this.operations.acknowledgeCancel(operation.id, claimToken, { released: true });
      } else if (error instanceof ServiceUnavailableException && held?.claimToken === claimToken) {
        await this.operations.requeue(operation.id, claimToken, {
          delayMs: 5000,
          returnAttempt: true,
          requireActiveClaim: true,
        });
      } else if (this.stopping && held?.claimToken === claimToken) {
        await this.operations.requeue(operation.id, claimToken, {
          delayMs: 0,
          returnAttempt: true,
          requireActiveClaim: true,
        });
      } else if (!isAdmitted && isWorkerAway(error)) {
        // Nothing is wrong with the video: a computer that is asleep, off or removed would fail the whole queue, one
        // video after the other. They all wait, and the computer is asked again in a while.
        this.awayUntil.set(destinationId, Date.now() + WORKER_AWAY_MS);
        this.logger.warn(`Spoken words are waiting for their computer: ${error}`);
        await this.operations.requeue(operation.id, claimToken, {
          delayMs: WORKER_AWAY_MS,
          returnAttempt: true,
          requireActiveClaim: true,
        });
      } else {
        // The owner sees a general message, so the log is the only place that says why. A run stopped halfway
        // reports the abort, whose reason is what stopped it.
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        // "fetch failed" says nothing by itself; what went wrong is in its cause
        const cause = reason instanceof Error && reason.cause ? ` (${reason.cause})` : '';
        this.logger.warn(
          `Spoken words failed for asset ${operation.assetId} (operation ${operation.id}): ${reason}${cause}`,
        );
        await this.operations.fail(operation.id, claimToken, {
          errorCode: error instanceof TranscriptionUnavailableError ? 'speech_unavailable' : 'speech_failed',
          error: 'Speech indexing could not finish. Check the worker and retry from Spoken words settings.',
        });
      }
    } finally {
      clearInterval(heartbeat);
      await heartbeatPending;
      await progressPending;
      if (this.abort === controller) this.abort = undefined;
      await this.storage.unlinkDir(folder, { recursive: true, force: true }).catch(() => {});
    }
  }
}
