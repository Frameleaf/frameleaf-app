import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  MediaCapabilitiesDto,
  MediaConnectionCreateDto,
  MediaConnectionRefreshDto,
  MediaCreatorItemsQueryDto,
  MediaCreatorResponseDto,
  MediaCreatorUpdateDto,
  MediaDownloadsQueryDto,
  MediaImportCreateDto,
  MediaImportResponseDto,
  MediaInspectDto,
  MediaSubscriptionCreateDto,
  MediaSubscriptionResponseDto,
  MediaSubscriptionUpdateDto,
  MediaWatchUpdateDto,
} from 'src/dtos/media-import.dto.js';
import type {
  MediaCreatorItem,
  MediaImport,
  MediaImportAuthority,
  MediaImportItem,
  MediaSubscription,
} from 'src/repositories/media-import.repository.js';
import type { MediaCaptionFile } from 'src/schema/tables/asset-source.table.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  AssetType,
  CacheControl,
  FrameleafWorker,
  JobName,
  JobStatus,
  Permission,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import { isLockContention } from 'src/queue/catalogue.js';
import { advanceJobProgress, jobFailed, jobSignal } from 'src/queue/context.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  type MediaCaptionRequest,
  MediaDownloadError,
  type MediaDownloadInspection,
  type MediaDownloadedFile,
  MediaDownloaderRepository,
  mediaDownloadErrorCode,
} from 'src/repositories/media-downloader.repository.js';
import { MediaImportRepository, MediaItemConflict } from 'src/repositories/media-import.repository.js';
import { MediaSessionRepository } from 'src/repositories/media-session.repository.js';
import { AssetUploadResourceService } from 'src/services/asset-upload-resource.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import {
  MEDIA_RECENT_COUNT,
  mediaEntryDetails,
  mediaPublicUrl,
  mediaSourceKey,
  subscriptionSince,
} from 'src/utils/media-import.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { captionWords } from 'src/utils/speech.js';

class MediaCapacityWait extends Error {}
/** FL-1745: the owner paused all downloads; the import goes back in line until they carry on. */
class MediaPausedWait extends Error {}
/**
 * FL-1745: what stopped a download, as a code an app translates. A lost site connection reads as the sign-in
 * it needs; anything else that is not a downloader reason keeps only its sentence.
 */
const stopCode = (error: string | null) =>
  mediaDownloadErrorCode(error) ??
  (error === 'Refresh site access before continuing' ? ('authentication_required' as const) : null);
/** FL-1769: a cover or creator picture waits this many times this long for download capacity. */
const PICTURE_CAPACITY_ATTEMPTS = 6;
const PICTURE_CAPACITY_WAIT_MS = 5000;

/** A rename that also works when uploads and thumbnails are on different file systems. */
const moveFile = async (from: string, to: string) => {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
};

@Injectable()
export class MediaImportService {
  private scheduling?: Promise<void>;
  constructor(
    private repository: MediaImportRepository,
    private downloader: MediaDownloaderRepository,
    private sessions: MediaSessionRepository,
    private jobs: JobRepository,
    private uploads: AssetUploadResourceService,
    private cron: CronRepository,
    private logger: LoggingRepository,
  ) {}

  async capabilities(auth: AuthDto): Promise<MediaCapabilitiesDto> {
    await this.repository.actor(auth, Permission.CaptureCatalogRead);
    return {
      version: 1 as const,
      ...(await this.downloader.capabilities()),
      individualMedia: 'installed-extractors' as const,
      creatorFeeds: 'per-url' as const,
      authentication: ['cookies', 'credentials', 'token'],
      qualifiedProviders: [],
    };
  }
  async inspect(auth: AuthDto, dto: MediaInspectDto, subscription = false) {
    await this.repository.actor(auth, subscription ? Permission.MediaSubscriptionWrite : Permission.MediaImportCreate);
    const row = await this.repository.inspect(
      auth.user.id,
      auth.apiKey?.id ?? null,
      dto,
      subscription ? Permission.MediaSubscriptionWrite : Permission.MediaImportCreate,
    );
    await this.queue(row);
    return this.response(row);
  }
  async create(auth: AuthDto, dto: MediaImportCreateDto) {
    await this.repository.actor(auth, Permission.MediaImportCreate);
    const row = await this.repository.create(auth, dto);
    await this.queue(row);
    return this.response(row);
  }
  async list(auth: AuthDto) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    const rows = await this.repository.list(auth.user.id);
    const items = await this.repository.itemsByImport(rows.map((row) => row.id));
    return { imports: await Promise.all(rows.map((row) => this.response(row, items.get(row.id) ?? []))) };
  }
  /** FL-1745: the Downloads page, a page at a time. Every file is counted only when the caller asks. */
  async downloads(auth: AuthDto, { counts: withCounts, ...dto }: MediaDownloadsQueryDto) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    const rows = await this.repository.downloads(auth.user.id, dto);
    const page = rows.slice(0, dto.limit);
    const [items, counts, paused] = await Promise.all([
      this.repository.itemsByImport(page.map((row) => row.id)),
      withCounts ? this.repository.downloadCounts(auth.user.id) : null,
      this.repository.downloadsPaused(auth.user.id),
    ]);
    return {
      imports: await Promise.all(page.map((row) => this.response(row, items.get(row.id) ?? []))),
      nextCursor: rows.length > dto.limit ? page.at(-1)!.id : null,
      paused,
      counts,
    };
  }
  /**
   * FL-1745: "Pause all" and "Carry on". Pausing refuses nothing: a new download is accepted and waits, and a
   * file already being saved may finish. It is the owner's own choice, apart from the unfinished-uploads cap
   * and from an administrator pausing the account's uploads.
   */
  async pauseDownloads(auth: AuthDto, paused: boolean) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    await this.repository.pauseDownloads(auth.user.id, paused);
    if (!paused) await this.schedule();
    return { paused };
  }
  /** FL-1745: off the list only; what it saved stays. */
  async remove(auth: AuthDto, id: string) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    await this.repository.remove(auth.user.id, id);
  }
  /** Previews are not downloads: the owner asked to look, and pausing all leaves that working. */
  private async paused(row: MediaImport) {
    return (!!row.albumId || !!row.subscriptionId) && (await this.repository.downloadsPaused(row.ownerId)) === true;
  }
  async get(auth: AuthDto, id: string) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    return this.response(await this.repository.get(auth.user.id, id));
  }
  async cancel(auth: AuthDto, id: string) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    await this.repository.cancel(auth.user.id, id);
    return this.response(await this.repository.get(auth.user.id, id));
  }
  async retry(auth: AuthDto, id: string, key: string) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    const row = await this.repository.retry(auth.user.id, id, key);
    await this.queue(row);
    return this.response(row);
  }
  private async response(row: MediaImport, loaded?: MediaImportItem[]): Promise<MediaImportResponseDto> {
    const items = (loaded ?? (await this.repository.items(row.id))).map((item) => ({
      id: item.id,
      provider: item.entry.provider,
      creatorId: item.entry.creatorId,
      postId: item.entry.postId,
      attachmentId: item.entry.attachmentId,
      pageUrl: item.entry.pageUrl,
      title: item.entry.title,
      description: item.entry.description,
      creator: item.entry.creator,
      publishedAt: item.entry.publishedAt,
      kind: item.entry.kind,
      ...mediaEntryDetails(item.entry),
      state: item.state,
      assetId: item.assetId,
      error: item.error,
      errorCode: stopCode(item.error),
      bytes: item.bytes,
    }));
    return {
      id: row.id,
      state: row.state,
      albumId: row.albumId,
      subscriptionId: row.subscriptionId,
      mediaCreatorId: row.mediaCreatorId,
      quality: row.quality,
      connectionId: row.connectionId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      error: row.error,
      errorCode: stopCode(row.error),
      kind: row.inspection?.kind ?? null,
      provider: row.inspection?.provider ?? null,
      creatorId: row.inspection?.creatorId ?? null,
      creator: row.inspection?.creator ?? null,
      complete: row.inspection?.complete ?? false,
      limitation: row.inspection?.limitation ?? null,
      items,
      discovered: items.length,
      saved: items.filter((item) => item.state === 'saved').length,
      skipped: items.filter((item) => item.state === 'skipped').length,
      failed: items.filter((item) => item.state === 'failed').length,
    };
  }
  private connectionResponse(row: Awaited<ReturnType<MediaImportRepository['connection']>>) {
    return {
      id: row.id,
      provider: row.provider,
      label: row.label,
      domains: row.domains,
      revision: row.revision,
      status: row.status,
      updatedAt: row.updatedAt.toISOString(),
    };
  }
  async connections(auth: AuthDto) {
    await this.repository.actor(auth, Permission.MediaConnectionRead);
    return {
      connections: (await this.repository.connections(auth.user.id)).map((row) => this.connectionResponse(row)),
    };
  }
  async connect(auth: AuthDto, dto: MediaConnectionCreateDto) {
    await this.repository.actor(auth, Permission.MediaConnectionWrite);
    const id = randomUUID();
    const encryptedSession = await this.sessions.encrypt(auth.user.id, id, dto.session);
    return this.connectionResponse(
      await this.repository.addSiteConnection({
        id,
        ownerId: auth.user.id,
        provider: dto.provider,
        label: dto.label,
        domains: dto.session.domains,
        encryptedSession,
      }),
    );
  }
  async refresh(auth: AuthDto, id: string, dto: MediaConnectionRefreshDto) {
    await this.repository.actor(auth, Permission.MediaConnectionWrite);
    await this.repository.connection(auth.user.id, id);
    const ciphertext = await this.sessions.encrypt(auth.user.id, id, dto.session);
    return this.connectionResponse(
      await this.repository.updateConnection(auth.user.id, id, ciphertext, dto.session.domains),
    );
  }
  async disconnect(auth: AuthDto, id: string) {
    await this.repository.actor(auth, Permission.MediaConnectionWrite);
    return this.connectionResponse(await this.repository.updateConnection(auth.user.id, id, null));
  }
  private async session(row: MediaImport) {
    if (!row.connectionId) return;
    const connection = await this.repository.connection(row.ownerId, row.connectionId);
    if (
      connection.status !== 'connected' ||
      !connection.encryptedSession ||
      connection.revision !== row.connectionRevision
    )
      throw new MediaDownloadError('authentication_required');
    if (
      row.urls.some((value) => {
        const host = new URL(value).hostname;
        return connection.domains.every((domain) => !(host === domain || host.endsWith(`.${domain}`)));
      })
    )
      throw new MediaDownloadError('unsupported_session');
    return this.sessions.decrypt(row.ownerId, connection.id, connection.encryptedSession);
  }
  async subscriptions(auth: AuthDto) {
    await this.repository.actor(auth, Permission.MediaSubscriptionRead);
    const rows = await this.repository.subscriptions(auth.user.id);
    // One query for the whole list: someone can follow thousands of accounts.
    const counts = await this.repository.subscriptionCountsFor(rows.map(({ id }) => id));
    return {
      subscriptions: await Promise.all(
        rows.map((row) =>
          this.subscriptionResponse(row, counts.get(row.id) ?? { discovered: 0, saved: 0, skipped: 0, failed: 0 }),
        ),
      ),
    };
  }
  async subscribe(auth: AuthDto, dto: MediaSubscriptionCreateDto) {
    await this.repository.actor(auth, Permission.MediaSubscriptionWrite);
    const row = await this.repository.createSubscription(auth, dto);
    await this.schedule();
    return this.subscriptionResponse(row);
  }
  async updateSubscription(auth: AuthDto, id: string, dto: MediaSubscriptionUpdateDto) {
    await this.repository.actor(auth, Permission.MediaSubscriptionWrite);
    const row = await this.repository.updateSubscription(auth.user.id, id, dto);
    await this.schedule();
    return this.subscriptionResponse(row);
  }
  private async subscriptionResponse(
    row: MediaSubscription,
    counts?: Awaited<ReturnType<MediaImportRepository['subscriptionCounts']>>,
  ): Promise<MediaSubscriptionResponseDto> {
    return {
      id: row.id,
      provider: row.provider,
      creatorId: row.creatorId,
      creator: row.creator,
      url: row.url,
      albumId: row.albumId,
      connectionId: row.connectionId,
      mediaCreatorId: row.mediaCreatorId,
      // Clients from before a recent reach read it as the nearest thing they know.
      history:
        row.history.mode === 'recent'
          ? { mode: 'new' as const }
          : { mode: row.history.mode, ...(row.history.since && { since: row.history.since }) },
      reach: row.history,
      saves: row.saves,
      quality: row.quality,
      intervalMinutes: row.intervalMinutes,
      status: row.status,
      lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
      nextCheckAt: row.nextCheckAt.toISOString(),
      historyComplete: row.historyComplete,
      limitation: row.limitation,
      error: row.error,
      ...(counts ?? (await this.repository.subscriptionCounts(row.id))),
    };
  }
  private creatorResponse(
    row: Awaited<ReturnType<MediaImportRepository['creators']>>[number],
  ): MediaCreatorResponseDto {
    const subscription = row.subscription;
    return {
      id: row.id,
      provider: row.provider,
      creatorId: row.creatorId,
      name: row.name,
      handle: row.handle,
      about: row.about,
      url: mediaPublicUrl(row.url),
      hasAvatar: !!row.avatarPath,
      hasBanner: !!row.bannerPath,
      albumId: row.albumId,
      parentAlbumId: row.parentAlbumId,
      following: !!subscription,
      subscription: subscription && {
        id: subscription.id,
        status: subscription.status,
        intervalMinutes: subscription.intervalMinutes,
        history: subscription.history,
        saves: subscription.saves,
        quality: subscription.quality,
        connectionId: subscription.connectionId,
        lastSuccessAt: subscription.lastSuccessAt?.toISOString() ?? null,
        nextCheckAt: subscription.nextCheckAt.toISOString(),
        historyComplete: subscription.historyComplete,
        limitation: subscription.limitation,
        error: subscription.error,
      },
      savedCount: row.savedCount,
      newCount: row.newCount,
      seenAt: row.seenAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  }
  private itemResponse(row: MediaCreatorItem) {
    return {
      assetId: row.assetId,
      creatorId: row.creatorId,
      kind:
        row.type === AssetType.Video
          ? ('video' as const)
          : row.type === AssetType.Audio
            ? ('audio' as const)
            : ('image' as const),
      ...mediaEntryDetails({
        section: row.section ?? undefined,
        tags: row.tags,
        playlistId: row.playlistId ?? undefined,
        playlistTitle: row.playlistTitle ?? undefined,
        playlistIndex: row.playlistIndex ?? undefined,
        playlistCount: row.playlistCount ?? undefined,
        threadId: row.threadId ?? undefined,
        pinned: row.pinned,
        duration: row.duration ?? undefined,
      }),
      lists: row.lists,
      title: row.title,
      description: row.postText ?? '',
      publishedAt: row.publishedAt?.toISOString() ?? null,
      savedAt: row.savedAt.toISOString(),
      postId: row.postId,
      pageUrl: mediaPublicUrl(row.pageUrl),
      savedBy: row.subscribed ? ('subscription' as const) : ('download' as const),
      hasPoster: !!row.posterPath,
      captions: row.captions.map(({ language, automatic }) => ({ language, automatic })),
      chapters: row.chapters,
      watched: row.watched ?? false,
      position: row.position ?? 0,
    };
  }
  async creators(auth: AuthDto) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    return { creators: (await this.repository.creators(auth.user.id)).map((row) => this.creatorResponse(row)) };
  }
  async creator(auth: AuthDto, id: string, permission = Permission.MediaImportRead) {
    await this.repository.actor(auth, permission);
    const [row] = await this.repository.creators(auth.user.id, id);
    if (!row) throw new NotFoundException('Creator unavailable');
    return this.creatorResponse(row);
  }
  async moveCreator(auth: AuthDto, id: string, dto: MediaCreatorUpdateDto) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    await this.repository.moveCreator(auth.user.id, id, dto.parentAlbumId);
    return this.creator(auth, id, Permission.MediaImportUpdate);
  }
  async seen(auth: AuthDto, id: string) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    await this.repository.seen(auth.user.id, id);
    return this.creator(auth, id, Permission.MediaImportUpdate);
  }
  async creatorItems(auth: AuthDto, id: string, dto: MediaCreatorItemsQueryDto) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    const rows = await this.repository.creatorItems(auth.user.id, id, dto);
    const hasNextPage = rows.length > 50;
    return { items: rows.slice(0, 50).map((row) => this.itemResponse(row)), page: dto.page, hasNextPage };
  }
  async newItems(auth: AuthDto, limit: number) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    return { items: (await this.repository.newItems(auth.user.id, limit)).map((row) => this.itemResponse(row)) };
  }
  async watch(auth: AuthDto, assetId: string, dto: MediaWatchUpdateDto) {
    await this.repository.actor(auth, Permission.MediaImportUpdate);
    const row = await this.repository.watch(auth.user.id, assetId, dto);
    return {
      assetId: row.assetId,
      watched: row.watched,
      position: row.position,
      updatedAt: row.updatedAt.toISOString(),
    };
  }
  private picture(path: string | null) {
    if (!path) throw new NotFoundException('Picture unavailable');
    return new FileDownloadResponse({
      path,
      contentType: mimeTypes.lookup(path),
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }
  async creatorImage(auth: AuthDto, id: string, kind: 'avatar' | 'banner') {
    await this.repository.actor(auth, Permission.MediaImportRead);
    const creator = await this.repository.creator(auth.user.id, id);
    return this.picture(kind === 'avatar' ? creator.avatarPath : creator.bannerPath);
  }
  /** FL-1900: one caption track of a saved video, as WebVTT. */
  async captions(auth: AuthDto, assetId: string, creatorId: string, index: number) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    return new FileDownloadResponse({
      path: await this.repository.caption(auth.user.id, assetId, creatorId, index),
      contentType: 'text/vtt',
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }
  async poster(auth: AuthDto, assetId: string) {
    await this.repository.actor(auth, Permission.MediaImportRead);
    return this.picture(await this.repository.poster(auth.user.id, assetId));
  }
  /**
   * Keeps one public picture beside the owner's thumbnails. A picture that cannot be fetched is
   * left out; it never fails the import it belongs to.
   */
  private async keepPicture(row: MediaImport, provider: string, url: string, folder: string, name: string) {
    // FL-1769: busy download capacity is waited out for a while instead of losing the picture for good
    for (let attempt = 1; ; attempt++) {
      try {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const file = await this.extract(row, provider, (signal) =>
          this.downloader.fetchImage(url, { directory: folder, signal }),
        );
        const path = join(folder, name + extname(file.path));
        await rename(file.path, path);
        return path;
      } catch (error) {
        if (jobSignal()?.aborted) throw error;
        if (error instanceof MediaCapacityWait && attempt < PICTURE_CAPACITY_ATTEMPTS) {
          await sleep(PICTURE_CAPACITY_WAIT_MS, undefined, { signal: jobSignal() });
          continue;
        }
        return null;
      }
    }
  }
  /**
   * FL-1900: moves the captions a video came with beside its cover and records them with its chapters.
   * Like the cover, they are extras: a failure here leaves the saved video without them.
   */
  private async keepCaptions(ownerId: string, assetId: string, file: MediaDownloadedFile) {
    if (file.captions.length === 0 && file.chapters.length === 0) return;
    // One asset can have a source row per creator: each import's files get names of their own.
    const folder = this.pictures(ownerId, 'captions');
    const kept: MediaCaptionFile[] = [];
    try {
      if (file.captions.length > 0) await mkdir(folder, { recursive: true, mode: 0o700 });
      for (const caption of file.captions) {
        const path = join(folder, `${assetId}-${randomUUID()}.vtt`);
        await moveFile(caption.path, path);
        kept.push({ language: caption.language, automatic: caption.automatic, path });
      }
      const source = await this.repository.setCaptions(ownerId, assetId, file.entry, kept, file.chapters);
      if (source) {
        await this.indexCaptions(assetId, source.id, kept);
        return;
      }
    } catch (error) {
      this.logger.warn(`Captions for ${assetId} were not kept: ${error}`);
    }
    // Only this import's files: another source row of the same asset may list its own.
    await Promise.all(kept.map(({ path }) => rm(path, { force: true })));
  }
  /**
   * FL-1901: Library search finds words in the captions the watch view opens with: the creator's own, else the
   * first. A file that cannot be read leaves the video unsearchable by its captions, nothing more.
   */
  private async indexCaptions(assetId: string, sourceId: string, kept: MediaCaptionFile[]) {
    const preferred = kept.find(({ automatic }) => !automatic) ?? kept[0];
    if (!preferred) return;
    try {
      await this.repository.indexCaptions(
        sourceId,
        captionWords(await readFile(preferred.path, 'utf8'), preferred.automatic),
      );
    } catch (error) {
      this.logger.warn(`Captions for ${assetId} were kept but not indexed for search: ${error}`);
    }
  }
  private pictures(ownerId: string, ...folders: string[]) {
    return join(StorageCore.getFolderLocation(StorageFolder.Thumbnails, ownerId), 'media-creators', ...folders);
  }
  private async creatorPictures(row: MediaImport) {
    if (!row.mediaCreatorId) return;
    const creator = await this.repository.creator(row.ownerId, row.mediaCreatorId).catch(() => null);
    for (const kind of ['avatar', 'banner'] as const) {
      const url = creator?.[`${kind}Url`];
      if (!creator || !url || creator[`${kind}Path`]) continue;
      // A picture that changed type would otherwise leave the old file beside the new one.
      const folder = this.pictures(row.ownerId, creator.id);
      for (const old of await readdir(folder).catch(() => []))
        if (old.startsWith(`${kind}.`)) await rm(join(folder, old), { force: true });
      const path = await this.keepPicture(row, creator.provider, url, this.pictures(row.ownerId, creator.id), kind);
      if (path) await this.repository.setCreatorImage(creator.id, kind, url, path);
    }
  }
  private async queue(row: MediaImport, checkPaused = true) {
    if (
      !['inspecting', 'queued', 'downloading', 'assembling', 'importing'].includes(row.state) ||
      row.availableAt > new Date()
    )
      return;
    // FL-1745: accepted, and it waits; carrying on queues it
    if (checkPaused && (await this.paused(row))) return;
    const runId = await this.jobs.createRun('media-import', { ownerId: row.ownerId, importId: row.id }, () =>
      this.jobs.queue({ name: JobName.MediaImport, data: { id: row.id } }),
    );
    await this.repository.setRun(row.id, runId);
  }
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    this.cron.create({
      name: 'media-imports',
      expression: '* * * * *',
      onTick: () => {
        void this.schedule();
      },
    });
    await this.schedule();
  }
  private schedule() {
    return (this.scheduling ??= (async () => {
      await this.repository.schedule();
      // The list already leaves out what a paused owner is waiting on.
      for (const row of await this.repository.recoverable()) await this.queue(row, false);
    })()
      .catch(() => this.logger.warn('Media import scheduling will retry'))
      .finally(() => {
        this.scheduling = undefined;
      }));
  }

  @OnJob({ name: JobName.MediaImport, queue: QueueName.BackgroundTask })
  async handleImport({ id }: { id: string }): Promise<JobStatus> {
    const row = await this.repository.getWorker(id);
    if (
      !row ||
      !['inspecting', 'queued', 'downloading', 'assembling', 'importing'].includes(row.state) ||
      row.availableAt > new Date()
    )
      return JobStatus.Skipped;
    // FL-1745: queued before the owner paused all, or restarted mid-file after it; it waits in line, not as running
    if (await this.paused(row)) {
      if (['downloading', 'assembling', 'importing'].includes(row.state)) {
        try {
          await this.repository.transition(this.repository.authority(row), 'queued');
        } catch {
          // changed or cancelled meanwhile; it is no longer this job's to move
        }
      }
      return JobStatus.Skipped;
    }
    const authority = this.repository.authority(row);
    try {
      await this.repository.assertAuthority(authority);
      await this.process(row, authority);
      return JobStatus.Success;
    } catch (error) {
      if (jobSignal()?.aborted) throw error;
      if (error instanceof MediaPausedWait) {
        // Nothing failed: it shows as waiting, and carrying on picks it up where it stopped.
        await this.repository.transition(authority, 'queued').catch(() => {});
        return JobStatus.Success;
      }
      if (error instanceof MediaCapacityWait) {
        await this.repository.defer(authority, 30, 'Waiting for download capacity', false);
        return JobStatus.Success;
      }
      // A row lock that outlasted lock_timeout while the library was busy: nothing is wrong, so it waits and tries again.
      if (isLockContention(error)) {
        await this.repository.defer(authority, 30, 'Waiting for the library to be less busy', false).catch(() => {});
        return JobStatus.Success;
      }
      // The owner is shown a general message; the cause is kept here, or a paused import cannot be explained.
      if (!(error instanceof MediaDownloadError))
        this.logger.warn(
          `Media import ${id} paused: ${error instanceof Error ? (error.stack ?? error.message) : error}`,
        );
      // What stopped it, in the words the owner would get from the same refusal anywhere else (a lost connection,
      // a collection that is gone, no room); only an unexpected failure gets the general message.
      const message =
        error instanceof MediaDownloadError || error instanceof HttpException
          ? error.message
          : 'Media import could not continue; check access, destination and storage';
      const retryable =
        error instanceof MediaDownloadError && ['rate_limited', 'timeout', 'incomplete', 'failed'].includes(error.code);
      try {
        if (retryable && row.retries < 4)
          await this.repository.defer(
            authority,
            Math.min(
              86_400,
              Math.max(Number.isFinite(error.retryAfter) ? error.retryAfter! : 0, 30 * 2 ** row.retries),
            ),
            message,
          );
        else
          await this.repository.failAttempt(
            authority,
            message,
            error instanceof MediaDownloadError
              ? (await this.repository.items(row.id)).some((item) => item.state === 'saved')
                ? 'partial'
                : 'failed'
              : 'paused',
            error instanceof MediaDownloadError && error.code === 'authentication_required',
          );
      } catch {
        /* A revoked claim cannot change its owner's new state. */
      }
      // anything else was logged above with its own message
      return error instanceof MediaDownloadError ? jobFailed(message) : JobStatus.Failed;
    }
  }
  private async extract<T>(
    row: MediaImport,
    provider: string | null,
    action: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const result = await this.repository.withCapacity(row, provider, async () => {
      const controller = new AbortController();
      const job = jobSignal();
      const signal = AbortSignal.any([controller.signal, ...(job ? [job] : [])]);
      const authority = this.repository.authority(row);
      let checking: Promise<void> | undefined;
      const timer = setInterval(() => {
        checking ??= this.repository
          .assertAuthority(authority)
          .then(() => {})
          .catch((error: unknown) => {
            // A busy database is not a revoked import; the next check (or publication) decides.
            if (!isLockContention(error)) controller.abort(error);
          })
          .finally(() => {
            checking = undefined;
          });
      }, 5000);
      timer.unref();
      try {
        await this.repository.assertAuthority(authority);
        const value = await action(signal);
        signal.throwIfAborted();
        return { value };
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw error;
      } finally {
        clearInterval(timer);
        await checking;
      }
    });
    if (!result) throw new MediaCapacityWait();
    return result.value;
  }

  private async process(initial: MediaImport, authority: MediaImportAuthority) {
    let row = initial;
    const session = await this.session(row);
    const signal = jobSignal();
    if (row.state === 'inspecting') {
      let inspection: MediaDownloadInspection;
      if (row.subscriptionId) {
        const subscription = await this.repository.subscription(row.ownerId, row.subscriptionId);
        const since = subscriptionSince(subscription);
        // Their latest few are one page from the top; after that only what is new is looked for.
        const recent = subscription.history.mode === 'recent' && !subscription.historyComplete;
        inspection = await this.extract(row, null, (signal) =>
          this.downloader.enumerate(subscription.extractionUrl ?? subscription.url, {
            session,
            signal,
            checkpoint: recent ? null : subscription.checkpoint,
            since,
            limit: recent ? (subscription.history.count ?? MEDIA_RECENT_COUNT) : 100,
            saves: subscription.saves,
          }),
        );
        if (recent && (inspection.limitation === null || inspection.limitation === 'limit'))
          inspection = { ...inspection, complete: true, checkpoint: null, limitation: null };
        if (inspection.creatorId !== subscription.creatorId || inspection.provider !== subscription.provider) {
          await this.repository.failAttempt(
            authority,
            'Creator identity changed; inspect the account before continuing',
            'paused',
          );
          return;
        }
        // FL-1966: the top of an X timeline says which post is pinned now, whatever the date this
        // subscription reaches back to.
        if (inspection.provider === 'twitter' && subscription.mediaCreatorId && inspection.pinnedPostId !== undefined)
          await this.repository.pinnedBy(authority, subscription.mediaCreatorId, inspection.pinnedPostId);
        if (since)
          inspection.entries = inspection.entries.filter(
            (entry) => !!entry.publishedAt && Date.parse(entry.publishedAt) >= Date.parse(since),
          );
      } else {
        const inspections: MediaDownloadInspection[] = [];
        for (const url of row.urls)
          inspections.push(
            await this.extract(row, null, (signal) => this.downloader.inspect(url, { session, signal })),
          );
        const entries = inspections.flatMap((item) => item.entries);
        inspection = {
          ...inspections[0],
          entries: entries.slice(0, 500),
          complete: entries.length <= 500 && inspections.every((item) => item.complete),
          limitation:
            entries.length > 500
              ? 'Preview is limited to 500 attachments'
              : (inspections.find((item) => item.limitation)?.limitation ?? null),
          kind: inspections.some((item) => item.kind === 'feed') ? 'feed' : 'item',
        };
        if (row.urls.length > 1) {
          inspection.creatorId = null;
          inspection.creator = null;
        }
      }
      await this.repository.discovered(authority, inspection, !row.subscriptionId);
      if (!row.subscriptionId) return;
      if (!inspection.complete && !inspection.checkpoint && inspection.entries.length === 0)
        throw new MediaDownloadError('incomplete');
      await this.repository.transition(authority, 'queued');
      row = (await this.repository.getWorker(row.id))!;
    }
    const root = join(StorageCore.getBaseFolder(StorageFolder.Upload), '.media-imports');
    await mkdir(root, { recursive: true, mode: 0o700 });
    await this.creatorPictures(row);
    let captionRequest: MediaCaptionRequest | undefined;
    for (const item of await this.repository.items(row.id)) {
      if (['saved', 'skipped'].includes(item.state)) continue;
      // FL-1745: the file being saved when the owner paused all has finished; the next one does not start
      if (await this.paused(row)) throw new MediaPausedWait();
      const itemAuthority = { ...authority, itemId: item.id };
      await this.repository.assertAuthority(itemAuthority);
      if (await this.repository.suppressed(row, item)) {
        await this.repository.progress(itemAuthority, 'skipped', undefined, 'Removed locally');
        continue;
      }
      if (await this.repository.reusePublished(itemAuthority, item)) continue;
      const directory = await mkdtemp(join(root, 'attempt-'));
      let pendingProgress = Promise.resolve();
      let lastProgressAt = 0;
      try {
        await this.repository.progress(itemAuthority, 'downloading');
        await this.repository.transition(authority, 'downloading');
        let reported = 0;
        const maxBytes = (await this.uploads.limits()).maxSize;
        if (item.entry.kind === 'video')
          captionRequest ??= await this.repository.captionRequest(row.ownerId, row.subscriptionId);
        const captions = item.entry.kind === 'video' ? captionRequest : undefined;
        const files = await this.extract(row, item.entry.provider, (signal) =>
          this.downloader.download(item.entry, {
            directory,
            session,
            signal,
            streamMp4: row.streamMp4,
            quality: row.quality,
            captions,
            maxBytes,
            onProgress: (bytes, phase) => {
              if (bytes > reported) {
                advanceJobProgress(bytes - reported);
                reported = bytes;
              }
              // Progress is advisory; publication rechecks all authority in its transaction.
              if (Date.now() - lastProgressAt >= 1000) {
                lastProgressAt = Date.now();
                pendingProgress = pendingProgress
                  .then(() => this.repository.progress(itemAuthority, phase, bytes))
                  .catch(() => {});
              }
            },
          }),
        );
        await pendingProgress;
        if (files.length !== 1 || mediaSourceKey(files[0].entry) !== item.sourceKey)
          throw new BadRequestException('Inspect individual attachments before downloading');
        await this.repository.progress(itemAuthority, 'importing', files[0].size);
        await this.repository.transition(authority, 'importing');
        const assetId = await this.uploads.importMedia(itemAuthority, files[0], item.createdAt);
        // Ingestion makes its own thumbnail from the file; the site's cover is kept beside it.
        const cover = item.entry.kind === 'video' && mediaPublicUrl(item.entry.thumbnailUrl);
        const poster =
          cover &&
          (await this.keepPicture(row, item.entry.provider, cover, this.pictures(row.ownerId, 'posters'), assetId));
        if (poster) await this.repository.setPoster(row.ownerId, assetId, item.entry, poster);
        await this.keepCaptions(row.ownerId, assetId, files[0]);
      } catch (error) {
        await pendingProgress;
        if (signal?.aborted || error instanceof MediaCapacityWait || isLockContention(error)) throw error;
        await this.repository.progress(
          itemAuthority,
          'failed',
          undefined,
          error instanceof MediaDownloadError || error instanceof MediaItemConflict
            ? error.message
            : 'Media could not be saved',
        );
        if (error instanceof MediaItemConflict) continue;
        if (!(error instanceof MediaDownloadError) || ['authentication_required', 'rate_limited'].includes(error.code))
          throw error;
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    const items = await this.repository.items(row.id);
    const failed = items.some((item) => item.state === 'failed');
    if (failed && row.retries < 4) throw new MediaDownloadError('incomplete');
    if (row.subscriptionId && row.inspection)
      await this.repository.finishSubscription(authority, { ...row.inspection, entries: [] }, failed);
    const saved = items.some((item) => item.state === 'saved');
    await this.repository.transition(authority, failed ? (saved ? 'partial' : 'failed') : 'saved');
  }
}
