import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { InterchangeProject, MediaReference } from 'src/utils/studio-interchange/model.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import {
  StudioEditorImportBuild,
  StudioEditorImportBuildSchema,
  StudioEditorImportCheck,
  StudioEditorImportCheckAgainDto,
  StudioEditorImportCheckSchema,
  StudioEditorImportCreateDto,
  StudioEditorImportDto,
  StudioEditorImportProjectNotesDto,
  StudioEditorImportQueuedDto,
  StudioEditorImportStartDto,
  StudioEditorImportStartedDto,
  StudioEditorImportUploadDto,
} from 'src/dtos/studio-editor-import.dto.js';
import {
  FrameleafWorker,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  StorageFolder,
} from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioEditorImportRepository } from 'src/repositories/studio-editor-import.repository.js';
import {
  StudioBundleUpload,
  StudioProjectImport,
  StudioProjectRepository,
} from 'src/repositories/studio-project.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { StudioBundleService } from 'src/services/studio-bundle.service.js';
import { StudioCatalogService } from 'src/services/studio-catalog.service.js';
import { StudioMediaService } from 'src/services/studio-media.service.js';
import { StudioProjectImportService, studioImportStagePath } from 'src/services/studio-project-import.service.js';
import { ZipByteSource, ZipEntry, digestZipEntry } from 'src/utils/studio-bundle.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';
import { studioBundledFontFamilies } from 'src/utils/studio-fonts.js';
import {
  InterchangeLoss,
  InterchangeMedia,
  InterchangeStandInCandidate,
  InterchangeStandInPlacement,
  applyStandInsToGraph,
  mapInterchangeTimeline,
} from 'src/utils/studio-interchange/map.js';
import {
  MAX_STAND_INS,
  MatchCheckResult,
  compareTimelineWithMovie,
  extractStandInClip,
} from 'src/utils/studio-interchange/match-check.js';
import {
  InterchangeCandidate,
  InterchangeMatch,
  STUDIO_EDITOR_APP_NAMES,
  interchangeMediaFiles,
  matchByPictures,
  matchInterchangeFile,
  studioEditorImportDigest,
  studioEditorImportSourceOf,
} from 'src/utils/studio-interchange/media.js';
import { InterchangeReadError } from 'src/utils/studio-interchange/readers/common.js';
import {
  INTERCHANGE_EXTENSIONS,
  INTERCHANGE_MOVIE_EXTENSIONS,
  INTERCHANGE_SIDECAR_EXTENSIONS,
  InterchangeReadResult,
  extensionOf,
  readInterchangeFile,
} from 'src/utils/studio-interchange/readers/index.js';
import { exactRate } from 'src/utils/studio-interchange/readers/otio.js';
import {
  STUDIO_ENGINE,
  STUDIO_ENVELOPE_SCHEMA_VERSION,
  checkStudioEnvelope,
  studioEnvelopeDigest,
} from 'src/utils/studio-project.js';
import { isStudioUuid } from 'src/utils/studio-resources.js';

const LEASE_MS = 120_000;
const TICK_MS = 5000;
/** How often movies of the original are checked for an import that is over (FL-2042). */
const MOVIE_SWEEP_MS = 5 * 60_000;
const UPLOAD_KIND = 'studio-editor-import';
const MAX_SIDECAR_BYTES = 64 * 1024 * 1024;
/** Carried videos compared by their pictures in one check, and the largest one compared. */
const MAX_PICTURE_MATCHES = 20;
const MAX_PICTURE_MATCH_BYTES = 4 * 1024 ** 3;
/** Scratch space for those comparisons, in the owner's own exports folder. */
const WORK_FOLDER = '.studio-editor-import-work';
/** Renew the claim this often while a carried clip is copied and compared (the lease is 120 s). */
const CLAIM_RENEW_MS = 30_000;
const STALE_WORK_MS = 24 * 60 * 60 * 1000;
const VIDEO_EXTENSIONS = new Set([
  '.mov',
  '.mp4',
  '.m4v',
  '.mxf',
  '.mkv',
  '.avi',
  '.mts',
  '.m2ts',
  '.webm',
  '.mpg',
  '.mpeg',
]);
/** Progress through a job: reading, finding media, building, checking, comparing. */
const PROGRESS = { reading: 0, media: 30, building: 60, checking: 90, comparing: 95 } as const;
/** Codes that depend on the media the person picks; the check leaves them to the media list. */
const MEDIA_CODES = new Set(['media-missing', 'media-shorter']);

type MediaChoice = { key: string; assetId: string | null; how: 'found' | 'matched' | 'added' | 'carried' | 'none' };
type Snapshot = {
  kind: 'studio-editor-import';
  stage: 'check' | 'build';
  uploadId: string;
  sidecarUploadIds: string[];
  fileName: string;
  frameRate: number | null;
  /** Build only. */
  timeline?: number;
  media?: MediaChoice[];
  albumName?: string;
  /** FL-2042: a movie of the original, kept with the import until its last build job ends. */
  movieUploadId?: string;
};
type Job = { operation: MediaOperation; claimToken: string };

class ImportRefusal extends Error {}

export const studioEditorImportStep = (
  status: MediaOperationStatus,
  progress: number,
): StudioEditorImportDto['step'] => {
  if (status === MediaOperationStatus.Completed) {
    return 'done';
  }
  if (progress >= PROGRESS.comparing) {
    return 'comparing';
  }
  if (progress >= PROGRESS.checking) {
    return 'checking';
  }
  if (progress >= PROGRESS.building) {
    return 'building';
  }
  return progress >= PROGRESS.media ? 'media' : 'reading';
};

/** The kept project file as the notes name it. */
const keptOriginal = ({ id, fileName, sizeBytes }: StudioProjectImport) => ({
  id,
  fileName,
  sizeBytes: Number(sizeBytes),
});

const notesOf = (losses: readonly InterchangeLoss[], fps: number) =>
  losses.map((loss) => ({
    code: loss.code,
    clip: loss.clip,
    what: loss.what,
    became: loss.became,
    atSeconds: Math.round((loss.at / fps) * 1000) / 1000,
  }));

/** The key a project uses for a carried file may be a path or a URL; match it to an archive entry. */
const carriedEntry = (carried: Map<string, ZipEntry>, key: string) => {
  let path = key;
  try {
    path = decodeURIComponent(key.replace(/^file:\/\/(localhost)?/, ''));
  } catch {
    // Keep the key as written.
  }
  return carried.get(path) ?? carried.get(path.replace(/^\.?\//, ''));
};

/**
 * Import a project from another video editor (FL-1542, FL-1543; approved mock 2026-11-13).
 *
 * 1. The person uploads the project file, and any CDL or LUT files beside it.
 * 2. A `check` job reads it (FL-1546, FL-1547) and finds each file it uses in the library: exact bytes
 *    for media carried in the archive, then name, length and dimensions. The person sees what comes
 *    over and confirms matches; files that are not in the library they send from their own folder.
 * 3. Starting the import queues one `build` job per timeline picked. Each adds carried media to the
 *    library, maps the timeline to a Studio graph (FL-1541) and saves it as a new project, idempotent
 *    on its job id. Files the person sent and carried files land in an album named after the project.
 *
 * Everything is the owner's alone: anyone else is told the job does not exist.
 */
@Injectable()
export class StudioEditorImportService {
  private readonly workerId = `studio-editor-import-${randomUUID()}`;
  private stopping = false;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private movieSweptAt = 0;

  constructor(
    private logger: LoggingRepository,
    private operations: MediaOperationRepository,
    private projects: StudioProjectRepository,
    private repository: StudioEditorImportRepository,
    private bundles: StudioBundleService,
    private catalog: StudioCatalogService,
    private assetMedia: AssetMediaService,
    private albums: AlbumService,
    private users: UserRepository,
    private storage: StorageRepository,
    private media: StudioMediaService,
    private projectImports: StudioProjectImportService,
  ) {
    this.logger.setContext(StudioEditorImportService.name);
  }

  private requireOwner(auth: AuthDto) {
    if (auth.sharedLink) {
      throw new NotFoundException('Not found');
    }
  }

  /** Keep an uploaded project, CDL or LUT file, or a movie of the original; anything else is removed. */
  async registerUpload(
    auth: AuthDto,
    file: Express.Multer.File | undefined,
    reservationId: string | undefined,
  ): Promise<StudioEditorImportUploadDto> {
    this.requireOwner(auth);
    const upload = reservationId ? await this.projects.getUpload(reservationId, auth.user.id) : undefined;
    try {
      if (!file?.path || !upload || upload.path !== file.path) {
        throw new BadRequestException('Choose a project file to upload');
      }
      const fileName = file.originalname.split(/[/\\]/).at(-1)?.slice(0, 255) || 'project';
      const extension = extensionOf(fileName);
      if (
        !(INTERCHANGE_EXTENSIONS as readonly string[]).includes(extension) &&
        !(INTERCHANGE_SIDECAR_EXTENSIONS as readonly string[]).includes(extension) &&
        !(INTERCHANGE_MOVIE_EXTENSIONS as readonly string[]).includes(extension)
      ) {
        throw new BadRequestException(
          'Frameleaf reads Premiere Pro, DaVinci Resolve, Final Cut Pro and iMovie libraries or projects, Final Cut Pro XML, Final Cut Pro 7 XML, OpenTimelineIO, AAF and EDL, with CDL and LUT files and a movie of the original',
        );
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file.path)) {
        hash.update(chunk as Buffer);
      }
      const finalized = await this.projects.finalizeUpload(upload.id, {
        ownerId: auth.user.id,
        path: upload.path,
        sizeBytes: file.size,
        digest: hash.digest('hex'),
        originalFileName: fileName,
        manifest: { kind: UPLOAD_KIND },
        expiresAt: new Date(upload.expiresAt),
      });
      return { id: finalized.id, fileName, sizeBytes: file.size };
    } catch (error) {
      if (upload) {
        await this.bundles.abortUpload(auth, upload.id, true);
      }
      throw error;
    }
  }

  private async getImportUpload(
    ownerId: string,
    id: string,
    as: 'project' | 'sidecar' | 'movie',
  ): Promise<StudioBundleUpload> {
    const upload = await this.projects.getUpload(id, ownerId);
    const extension = extensionOf(upload?.originalFileName ?? '');
    const allowed: readonly string[] =
      as === 'project'
        ? INTERCHANGE_EXTENSIONS
        : as === 'movie'
          ? INTERCHANGE_MOVIE_EXTENSIONS
          : INTERCHANGE_SIDECAR_EXTENSIONS;
    if (
      !upload ||
      upload.manifest?.kind !== UPLOAD_KIND ||
      !upload.digest ||
      new Date(upload.expiresAt).getTime() <= Date.now() ||
      !allowed.includes(extension)
    ) {
      throw new BadRequestException(
        as === 'project'
          ? 'That project file is no longer here; upload it again'
          : as === 'movie'
            ? 'The movie of the original is no longer here; choose it again'
            : 'A CDL or LUT file is no longer here',
      );
    }
    return upload;
  }

  async create(auth: AuthDto, dto: StudioEditorImportCreateDto): Promise<StudioEditorImportQueuedDto> {
    this.requireOwner(auth);
    const upload = await this.getImportUpload(auth.user.id, dto.uploadId, 'project');
    const sidecarUploadIds = [...new Set(dto.sidecarUploadIds)];
    for (const id of sidecarUploadIds) {
      await this.getImportUpload(auth.user.id, id, 'sidecar');
    }
    const snapshot: Snapshot = {
      kind: 'studio-editor-import',
      stage: 'check',
      uploadId: upload.id,
      sidecarUploadIds,
      fileName: upload.originalFileName,
      frameRate: dto.frameRate ?? null,
    };
    const operation = await this.queue(auth.user.id, snapshot, upload.originalFileName);
    return { id: operation.id, status: operation.status };
  }

  private queue(ownerId: string, snapshot: Snapshot, label: string) {
    return this.operations.create({
      ownerId,
      kind: MediaOperationKind.StudioEditorImport,
      destination: MediaOperationDestination.Local,
      destinationDetail: null,
      label,
      assetId: null,
      resultAssetId: null,
      retryOfId: null,
      projectId: null,
      revisionId: null,
      snapshot,
      settings: { stage: snapshot.stage },
      estimate: null,
      totalUnits: 100,
      maxAttempts: 2,
    });
  }

  async get(auth: AuthDto, id: string): Promise<StudioEditorImportDto> {
    const operation = auth.sharedLink ? undefined : await this.operations.getForOwner(id, auth.user.id);
    if (!operation || operation.kind !== MediaOperationKind.StudioEditorImport) {
      throw new NotFoundException('Import not found');
    }
    const snapshot = this.snapshot(operation);
    const done = operation.status === MediaOperationStatus.Completed;
    const check =
      done && snapshot.stage === 'check' ? StudioEditorImportCheckSchema.safeParse(operation.result) : undefined;
    const build =
      done && snapshot.stage === 'build' ? StudioEditorImportBuildSchema.safeParse(operation.result) : undefined;
    return {
      id: operation.id,
      status: operation.status,
      stage: snapshot.stage,
      step: studioEditorImportStep(operation.status, operation.progress),
      progress: operation.progress,
      error: operation.error ?? null,
      check: check?.success ? check.data : null,
      build: build?.success ? build.data : null,
    };
  }

  /** Build the timelines the person picked, with the media they chose. */
  async start(auth: AuthDto, id: string, dto: StudioEditorImportStartDto): Promise<StudioEditorImportStartedDto> {
    const found = await this.get(auth, id);
    if (found.stage !== 'check' || !found.check) {
      throw new BadRequestException('This import has not finished checking the project yet');
    }
    const check = found.check;
    const operation = (await this.operations.getForOwner(id, auth.user.id))!;
    const snapshot = this.snapshot(operation);
    await this.getImportUpload(auth.user.id, snapshot.uploadId, 'project');
    const movieUploadId =
      dto.movieUploadId && (await this.getImportUpload(auth.user.id, dto.movieUploadId, 'movie')).id;
    const timelines = [...new Set(dto.timelines)];
    if (timelines.some((index) => check.timelines.every((timeline) => timeline.index !== index))) {
      throw new BadRequestException('Pick timelines from this project');
    }
    const chosen = new Map(dto.media.map((item) => [item.key, item]));
    const wanted = [...new Set(dto.media.flatMap((item) => (item.assetId ? [item.assetId] : [])))];
    const usable = await this.repository.getUsable(auth.user.id, wanted);
    if (wanted.some((assetId) => !usable.has(assetId))) {
      throw new BadRequestException('A chosen file is not in your library');
    }
    const media: MediaChoice[] = check.media.map((file) => {
      const choice = chosen.get(file.key);
      if (choice) {
        return {
          key: file.key,
          assetId: choice.assetId,
          how: !choice.assetId
            ? file.carried
              ? 'carried'
              : 'none'
            : choice.added
              ? 'added'
              : choice.assetId === file.assetId && file.match === 'found'
                ? 'found'
                : 'matched',
        };
      }
      if (file.match === 'found' && file.assetId) {
        return { key: file.key, assetId: file.assetId, how: 'found' };
      }
      return { key: file.key, assetId: null, how: file.carried ? 'carried' : 'none' };
    });
    const jobs: StudioEditorImportStartedDto['jobs'] = [];
    for (const timeline of timelines) {
      const queued = await this.queue(
        auth.user.id,
        {
          ...snapshot,
          stage: 'build',
          timeline,
          media,
          ...(dto.albumName && { albumName: dto.albumName }),
          ...(movieUploadId && { movieUploadId }),
        },
        check.timelines.find((item) => item.index === timeline)!.name,
      );
      jobs.push({ id: queued.id, timeline, status: queued.status });
    }
    return { jobs };
  }

  /**
   * FL-1542: check a project again from the file its editor wrote, kept with it when it was
   * imported. The kept file is copied to a fresh upload, so the check and import that follow are
   * exactly those of a new upload. CDL and LUT files are not kept; send them again with a new upload.
   */
  async checkAgain(
    auth: AuthDto,
    projectId: string,
    dto: StudioEditorImportCheckAgainDto = {},
  ): Promise<StudioEditorImportQueuedDto> {
    this.requireOwner(auth);
    const original = await this.projectImports.getEditorOriginal(auth, projectId);
    if (!original) {
      throw new NotFoundException('This project keeps no project file from another editor');
    }
    const reservation = await this.bundles.reserveUpload(auth, Number(original.sizeBytes));
    try {
      this.storage.mkdirSync(dirname(reservation.path));
      await this.storage.copyFile(original.path, reservation.path);
      await this.projects.finalizeUpload(reservation.id, {
        ownerId: auth.user.id,
        path: reservation.path,
        sizeBytes: Number(original.sizeBytes),
        digest: original.checksum,
        originalFileName: original.fileName,
        manifest: { kind: UPLOAD_KIND },
        expiresAt: new Date(reservation.expiresAt),
      });
    } catch (error) {
      await this.bundles.abortUpload(auth, reservation.id, true);
      throw error;
    }
    try {
      return await this.create(auth, { uploadId: reservation.id, frameRate: dto.frameRate });
    } catch (error) {
      // Usually no job was queued on the copy, so it is released now rather than charged until the sweep. If
      // the insert did commit unconfirmed, that job finds its upload gone and refuses; the owner checks again.
      // A failed release is left to the expiry sweep.
      await this.bundles
        .abortUpload(auth, reservation.id, true)
        .catch((abortError) => this.logger.warn(`Editor import: copy ${reservation.id} not released: ${abortError}`));
      throw error;
    }
  }

  /** The notes of a project this import built, for the editor (FL-1545). Owner only. */
  async getProjectNotes(auth: AuthDto, projectId: string): Promise<StudioEditorImportProjectNotesDto> {
    this.requireOwner(auth);
    const project = await this.projects.getById(projectId);
    const operation =
      project?.ownerId === auth.user.id && project.importOperationId
        ? await this.operations.getForOwner(project.importOperationId, auth.user.id)
        : undefined;
    const build =
      operation?.kind === MediaOperationKind.StudioEditorImport
        ? StudioEditorImportBuildSchema.safeParse(operation.result)
        : undefined;
    if (build?.success) {
      const { source, fileName, notes, notices } = build.data;
      const original = await this.projectImports.getEditorOriginal(auth, projectId);
      return { source, fileName, notes, notices, original: original ? keptOriginal(original) : null };
    }
    // A project Buddy restored keeps its lineage and project file but not the job that built it, so
    // it still offers that file; the notes lived on the job.
    const source = project?.ownerId === auth.user.id ? studioEditorImportSourceOf(project.importedFromDigest) : null;
    const original = source ? await this.projectImports.getEditorOriginal(auth, projectId) : undefined;
    if (!source || !original) {
      throw new NotFoundException('This project was not imported from another editor');
    }
    return { source, fileName: original.fileName, notes: [], notices: [], original: keptOriginal(original) };
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.stopping = false;
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.active;
  }

  tick() {
    if (this.active || this.stopping) {
      return;
    }
    const sweep = Date.now() - this.movieSweptAt >= MOVIE_SWEEP_MS;
    if (sweep) {
      this.movieSweptAt = Date.now();
    }
    const movies = sweep
      ? this.releaseFinishedMovies().catch((error) => this.logger.warn(`Editor import: movie sweep failed: ${error}`))
      : Promise.resolve();
    this.active = movies
      .then(() => this.drain())
      .catch((error) => this.logger.warn(`Editor import worker failed: ${error}`))
      .finally(() => {
        this.active = undefined;
      });
  }

  async drain() {
    while (!this.stopping) {
      const job = await this.operations.claimNext({
        kinds: [MediaOperationKind.StudioEditorImport],
        workerId: this.workerId,
        leaseMs: LEASE_MS,
      });
      if (!job) {
        return;
      }
      await this.run(job);
    }
  }

  async run({ operation, claimToken }: Job): Promise<void> {
    if (!isStudioUuid(operation.id) || !isStudioUuid(operation.ownerId) || !isStudioUuid(claimToken)) {
      return;
    }
    const step = async (value: number) => {
      const ok =
        (await this.operations.heartbeat(operation.id, claimToken, LEASE_MS)) &&
        (await this.operations.reportProgress(operation.id, claimToken, {
          status: MediaOperationStatus.Rendering,
          processedUnits: value,
          totalUnits: 100,
          progress: value,
        }));
      const held = await this.operations.getForWorker(operation.id);
      if (!ok || held?.status === MediaOperationStatus.Cancelling) {
        throw new Error('Claim lost or cancelled');
      }
    };
    try {
      const snapshot = this.snapshot(operation);
      const auth = await this.owner(operation.ownerId);
      await step(PROGRESS.reading);
      const result =
        snapshot.stage === 'check'
          ? await this.check(auth, snapshot, step)
          : await this.build(auth, operation, snapshot, step);
      if (!(await this.operations.beginValidation(operation.id, claimToken, true))) {
        throw new Error('Claim lost');
      }
      if (!(await this.operations.complete(operation.id, claimToken, { resultAssetId: null, progress: 100, result }))) {
        throw new Error('Claim lost before the import was recorded');
      }
    } catch (error) {
      const held = await this.operations.getForWorker(operation.id);
      if (held?.claimToken === claimToken && held.status === MediaOperationStatus.Cancelling) {
        await this.operations.acknowledgeCancel(operation.id, claimToken, { released: true });
        return;
      }
      const refused =
        error instanceof ImportRefusal || error instanceof InterchangeReadError || error instanceof BadRequestException;
      await this.operations.fail(
        operation.id,
        claimToken,
        {
          errorCode: refused ? 'studio_editor_import_refused' : 'studio_editor_import_failed',
          error: refused ? (error as Error).message : 'The project could not be imported',
        },
        // Both stages repeat safely: a check only reads, and a build saves on its job id
        // (`createWithRevision({ importOperationId })`) and adds carried media by its checksum.
        { retry: !refused, resumable: true },
      );
      if (!refused) {
        this.logger.warn(`Editor import ${operation.id} failed: ${error}`);
      }
    }
  }

  /**
   * FL-2042: the movie of the original is the import's alone, kept only while one of its builds may
   * still use it. Once all have ended, however they ended, it is removed here; one that cannot be
   * is left to the 24-hour upload sweep.
   */
  async releaseFinishedMovies() {
    for (const { id, ownerId } of await this.repository.getFinishedMovieUploads()) {
      try {
        await this.bundles.abortUpload(await this.owner(ownerId), id, true);
      } catch (error) {
        this.logger.warn(`Editor import: movie ${id} not released: ${error}`);
      }
    }
  }

  /** Read the project file and its sidecars, then hand the open archive to `use`. */
  private async read<T>(
    ownerId: string,
    snapshot: Snapshot,
    use: (read: InterchangeReadResult, source: ZipByteSource, digest: string) => Promise<T>,
  ): Promise<T> {
    const upload = await this.getImportUpload(ownerId, snapshot.uploadId, 'project').catch(() => {
      throw new ImportRefusal('The project file is no longer here; upload it again');
    });
    const sidecars = [];
    for (const id of snapshot.sidecarUploadIds) {
      const sidecar = await this.getImportUpload(ownerId, id, 'sidecar').catch(() => null);
      if (sidecar && Number(sidecar.sizeBytes) <= MAX_SIDECAR_BYTES) {
        sidecars.push({ name: sidecar.originalFileName, bytes: await this.storage.readFile(sidecar.path) });
      }
    }
    const file = await this.storage.openForRandomRead(upload.path);
    try {
      const source = { size: file.size, read: file.read };
      const read = await readInterchangeFile(snapshot.fileName, source, {
        sidecars,
        ...(snapshot.frameRate && { rate: exactRate(snapshot.frameRate) }),
      });
      return await use(read, source, upload.digest);
    } finally {
      await file.close();
    }
  }

  private async check(auth: AuthDto, snapshot: Snapshot, step: (value: number) => Promise<void>) {
    return this.read(auth.user.id, snapshot, async ({ project, carried }, source) => {
      await step(PROGRESS.media);
      const files = interchangeMediaFiles(project);
      // Tier 1: the exact bytes of media carried inside the archive.
      const digests = new Map<string, string>();
      // Many spellings of a path can name one entry; a large entry is inflated once.
      const entryDigests = new Map<ZipEntry, string>();
      for (const file of files) {
        const entry = carriedEntry(carried, file.key);
        if (entry) {
          const digest = entryDigests.get(entry) ?? (await digestZipEntry(source, entry)).sha256;
          entryDigests.set(entry, digest);
          digests.set(file.key, digest);
        }
      }
      const exact = await this.repository.getByChecksums(
        auth.user.id,
        digests
          .values()
          .map((digest) => Buffer.from(digest, 'hex'))
          .toArray(),
      );
      // Tiers 2 and 3: the name, with the length and dimensions, then the same name re-encoded.
      const candidates = await this.repository.getCandidates(
        auth.user.id,
        files.map((file) => file.name),
      );
      const matches = files.map((file) => {
        const digest = digests.get(file.key);
        const byBytes = digest ? exact.get(digest) : undefined;
        return byBytes
          ? { status: 'found' as const, assetId: byBytes, assetName: file.name, confidence: 1 }
          : matchInterchangeFile(file, candidates);
      });
      // Tier 3: a carried video that is in the library renamed or re-encoded, by its pictures.
      await this.matchCarriedByPictures(auth.user.id, files, matches, carried, source, () => step(PROGRESS.media));
      const media = files.map((file, index) => {
        const digest = digests.get(file.key);
        const match = matches[index];
        return {
          key: file.key,
          name: file.name,
          kind: file.kind ?? null,
          clips: file.clips,
          match: match.status,
          confidence: match.confidence,
          assetId: match.assetId,
          assetName: match.assetName,
          carried: !!digest,
        };
      });
      await step(PROGRESS.building);
      const timelines = project.timelines.map((timeline, index) => {
        const { graph, losses } = mapInterchangeTimeline(
          timeline,
          this.mapOptions(project, `check:${index}`, () => null),
        );
        const fps = graph.metadata.fps;
        const types = graph.timeline.items.map((item) => item.type);
        return {
          index,
          name: timeline.name,
          durationSeconds: graph.duration,
          clips: types.filter((type) => ['video', 'image', 'composition'].includes(type)).length,
          transitions: graph.timeline.transitions?.length ?? 0,
          titles: types.filter((type) => type === 'text').length,
          sound: types.filter((type) => type === 'audio').length,
          markers: graph.timeline.markers?.length ?? 0,
          notes: notesOf(
            losses.filter((loss) => !MEDIA_CODES.has(loss.code)),
            fps,
          ),
        };
      });
      const check: StudioEditorImportCheck = {
        fileName: snapshot.fileName,
        source: project.source,
        sourceVersion: project.sourceVersion ?? null,
        notices: project.notices ?? [],
        timelines,
        media,
      };
      return StudioEditorImportCheckSchema.parse(check) as unknown as Record<string, unknown>;
    });
  }

  /**
   * FL-1543 tier 3: for each video carried in the archive that neither its bytes nor its name found,
   * look for the same footage in the library by its pictures (FL-651 fingerprints), and offer it
   * when that is a better match than the name gave. Bounded: the first few files, each up to a
   * size cap, one at a time through a scratch folder that is always removed.
   */
  private async matchCarriedByPictures(
    ownerId: string,
    files: ReturnType<typeof interchangeMediaFiles>,
    matches: InterchangeMatch[],
    carried: Map<string, ZipEntry>,
    source: ZipByteSource,
    heartbeat: () => Promise<void>,
  ) {
    const wanted = files
      .map((file, index) => ({ file, index, entry: carriedEntry(carried, file.key) }))
      .filter(
        ({ file, index, entry }) =>
          entry &&
          entry.uncompressedSize <= MAX_PICTURE_MATCH_BYTES &&
          (file.kind === 'video' || (!file.kind && VIDEO_EXTENSIONS.has(extname(file.name).toLowerCase()))) &&
          matches[index].status !== 'found',
      );
    if (wanted.length === 0 || !(await this.media.isVideoLookAlikeEnabled())) {
      return;
    }
    const root = join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), WORK_FOLDER);
    await this.removeStaleWork(root);
    const work = join(root, randomUUID());
    // Many spellings of a path can name one entry; each entry is compared once.
    const compared = new Map<ZipEntry, Array<{ assetId: string; matchFraction: number }>>();
    try {
      for (const { file, index, entry } of wanted) {
        let hits = compared.get(entry!);
        if (!hits) {
          if (compared.size >= MAX_PICTURE_MATCHES) {
            continue;
          }
          await heartbeat();
          hits = await this.keepingClaim(heartbeat, () =>
            this.compareByPictures(ownerId, work, file.name, source, entry!),
          );
          compared.set(entry!, hits);
        }
        if (hits.length === 0) {
          continue;
        }
        // Only what the owner may be offered: never a Locked, hidden or trashed item.
        const usable = await this.repository.getUsableFacts(
          ownerId,
          hits.map((hit) => hit.assetId),
        );
        const byPictures = matchByPictures(hits, usable);
        if (byPictures && byPictures.confidence > matches[index].confidence) {
          matches[index] = byPictures;
        }
      }
    } finally {
      await this.storage.unlinkDir(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** One carried video against the library, best effort: a file that cannot be compared has no hits. */
  private async compareByPictures(ownerId: string, work: string, name: string, source: ZipByteSource, entry: ZipEntry) {
    const folder = join(work, randomUUID());
    try {
      this.storage.mkdirSync(folder);
      const path = join(folder, `media${extname(name).toLowerCase()}`);
      await this.writeEntry(source, entry, path);
      return await this.media.findVideoLookAlikes(ownerId, path, folder);
    } catch (error) {
      this.logger.warn(`Editor import: ${name} could not be compared by its pictures: ${error}`);
      return [];
    } finally {
      await this.storage.unlinkDir(folder, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Run long work while renewing the job's claim, so copying and fingerprinting a large clip never
   * outlives the lease. A claim lost or cancelled meanwhile fails the job once the work returns.
   */
  private async keepingClaim<T>(heartbeat: () => Promise<void>, work: () => Promise<T>): Promise<T> {
    let lost: unknown;
    const timer = setInterval(() => {
      heartbeat().catch((error: unknown) => {
        lost ??= error;
      });
    }, CLAIM_RENEW_MS);
    let result: T;
    try {
      result = await work();
    } finally {
      clearInterval(timer);
    }
    if (lost) {
      // The claim is gone: the result must not be used.
      throw lost;
    }
    return result;
  }

  /** Scratch folders a stopped worker left behind; a live check's folder is far younger than this. */
  private async removeStaleWork(root: string) {
    const names = await this.storage.readdir(root).catch(() => [] as string[]);
    const cutoff = Date.now() - STALE_WORK_MS;
    for (const name of names) {
      const path = join(root, name);
      const stats = await this.storage.stat(path).catch(() => null);
      if (stats && stats.mtimeMs < cutoff) {
        await this.storage.unlinkDir(path, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  /** Copy one archive entry to `path`, inflating it as it goes. */
  private async writeEntry(source: ZipByteSource, entry: ZipEntry, path: string) {
    const output = this.storage.createWriteStream(path);
    const failed = new Promise<never>((_resolve, reject) => output.once('error', reject));
    failed.catch(() => {});
    try {
      await digestZipEntry(source, entry, {
        onData: async (chunk) => {
          if (!output.write(chunk)) {
            await Promise.race([new Promise<void>((resolve) => output.once('drain', () => resolve())), failed]);
          }
        },
      });
      await Promise.race([new Promise<void>((resolve) => output.end(() => resolve())), failed]);
    } catch (error) {
      output.destroy();
      throw error;
    }
  }

  private mapOptions(
    project: InterchangeProject,
    seed: string,
    resolveMedia: (reference: Extract<MediaReference, { kind: 'external' }>) => InterchangeMedia | null,
  ) {
    return {
      source: project.source,
      seed,
      now: Date.now(),
      resolveMedia,
      fonts: new Set<string>(studioBundledFontFamilies().map((family) => family.family)),
    };
  }

  private async build(
    auth: AuthDto,
    operation: MediaOperation,
    snapshot: Snapshot,
    step: (value: number) => Promise<void>,
  ) {
    return this.read(auth.user.id, snapshot, async ({ project, carried, document }, source, digest) => {
      const timeline = project.timelines[snapshot.timeline ?? -1];
      if (!timeline) {
        throw new ImportRefusal('That timeline is no longer in the project file');
      }
      await step(PROGRESS.media);
      const choices = new Map((snapshot.media ?? []).map((choice) => [choice.key, choice]));
      const files = interchangeMediaFiles({ ...project, timelines: [timeline] });
      const resolved = new Map<string, string>();
      const counts = { found: 0, matched: 0, added: 0, placeholders: 0, total: files.length };
      const added: string[] = [];
      const addedEntries = new Map<ZipEntry, string | null>();
      for (const file of files) {
        const choice = choices.get(file.key);
        let assetId = choice?.assetId ?? null;
        let how = choice?.how ?? 'none';
        const entry = carriedEntry(carried, file.key);
        if (!assetId && entry) {
          if (!addedEntries.has(entry)) {
            addedEntries.set(entry, await this.addCarried(auth, source, entry, file.name));
          }
          assetId = addedEntries.get(entry) ?? null;
          how = 'carried';
        }
        if (!assetId) {
          counts.placeholders++;
          continue;
        }
        resolved.set(file.key, assetId);
        if (how === 'added' || how === 'carried') {
          counts.added++;
          added.push(assetId);
        } else if (how === 'found') {
          counts.found++;
        } else {
          counts.matched++;
        }
      }
      const usable = await this.repository.getUsableFacts(auth.user.id, [...new Set(resolved.values())]);
      const facts = new Map<string, InterchangeMedia>();
      const fileByKey = new Map(files.map((file) => [file.key, file]));
      for (const [key, assetId] of resolved) {
        const known = usable.get(assetId);
        if (known) {
          facts.set(key, await this.factsOf(auth, known, fileByKey.get(key)));
        }
      }
      // A file chosen earlier that has since gone from the library becomes a placeholder.
      counts.placeholders += resolved.size - facts.size;
      for (const [key, assetId] of resolved) {
        if (!facts.has(key)) {
          resolved.delete(key);
          if (added.includes(assetId)) {
            counts.added--;
          } else if (choices.get(key)?.how === 'found') {
            counts.found--;
          } else {
            counts.matched--;
          }
        }
      }

      await step(PROGRESS.building);
      const mapped = mapInterchangeTimeline(
        timeline,
        this.mapOptions(project, `editor-import:${operation.id}`, (reference) => facts.get(reference.key) ?? null),
      );
      let graph = mapped.graph;
      let losses = mapped.losses;

      // FL-1565: if the person gave a movie of the original, cut out stand-in stretches for
      // closed-engine clips (After Effects, Fusion, Motion templates, plug-ins) before saving.
      const movieUpload = snapshot.movieUploadId
        ? await this.getImportUpload(auth.user.id, snapshot.movieUploadId, 'movie').catch(() => null)
        : null;
      const standInPlacements: InterchangeStandInPlacement[] = [];
      if (movieUpload && mapped.standInCandidates.length > 0) {
        const placements = await this.keepingClaim(
          () => step(PROGRESS.building),
          () => this.createStandIns(auth, movieUpload.path, mapped.standInCandidates),
        );
        for (const placement of placements) {
          standInPlacements.push(placement);
          added.push(placement.assetId);
        }
        if (standInPlacements.length > 0) {
          const applied = applyStandInsToGraph(graph, losses, standInPlacements, `editor-import:${operation.id}`);
          graph = applied.graph;
          losses = applied.losses;
        }
      }

      const envelope = {
        schemaVersion: STUDIO_ENVELOPE_SCHEMA_VERSION,
        engine: STUDIO_ENGINE,
        engineRevision: STUDIO_ENGINE_REVISION,
        graph,
      };
      const checked = checkStudioEnvelope(envelope);
      if (!checked.ok) {
        throw new ImportRefusal(`The imported project is too large or not valid: ${checked.detail}`);
      }

      await step(PROGRESS.checking);
      const name = timeline.name.trim().slice(0, 200) || 'Imported project';
      const { project: saved } = await this.projects.createWithRevision({
        ownerId: auth.user.id,
        name,
        importedFromDigest: studioEditorImportDigest(project.source, digest),
        importOperationId: operation.id,
        revision: {
          authorId: auth.user.id,
          envelope: checked.envelope as unknown as Record<string, unknown>,
          digest: studioEnvelopeDigest(checked.envelope),
          graphBytes: checked.graphBytes,
          summary: { counts: { 'project.importEditor': 1 }, total: 1 },
          requestKey: `editor-import:${operation.id}`,
        },
      });
      // Copying a large project file can outlive the lease; keep the claim so the saved build is recorded.
      await this.keepingClaim(
        () => step(PROGRESS.checking),
        () => this.keepOriginal(auth, operation.id, saved.id, snapshot, document),
      );
      if (added.length > 0) {
        // The files the person sent and those the archive carried, together, named after the project.
        const app = STUDIO_EDITOR_APP_NAMES[project.source];
        const albumName = snapshot.albumName ?? (app ? `${name} (from ${app})` : `${name} (imported)`);
        await this.albums.create(auth, { albumName, assetIds: [...new Set(added)] }).catch((error: unknown) => {
          this.logger.warn(`Editor import ${operation.id}: the album could not be made: ${error}`);
        });
      }
      const fps = graph.metadata.fps;
      let matchCheck: MatchCheckResult | null = null;
      if (movieUpload) {
        await step(PROGRESS.comparing);
        matchCheck = await this.keepingClaim(
          () => step(PROGRESS.comparing),
          async () => {
            const mediaIds = [
              ...new Set(
                graph.timeline.items
                  .map((item) => (typeof item.mediaId === 'string' ? item.mediaId : null))
                  .filter((id): id is string => Boolean(id)),
              ),
            ];
            const originals = await this.repository.getOriginals(auth.user.id, mediaIds).catch(() => new Map());
            const assetPaths = new Map<string, string>();
            for (const [assetId, info] of originals) {
              assetPaths.set(assetId, info.path);
            }
            return compareTimelineWithMovie({
              movieName: movieUpload.originalFileName,
              moviePath: movieUpload.path,
              fps,
              items: graph.timeline.items,
              losses,
              standIns: standInPlacements.map(({ candidate }) => ({
                clip: candidate.clip,
                atSeconds: candidate.atSeconds,
                what: candidate.what,
              })),
              standInAssetIds: new Set(standInPlacements.map((p) => p.assetId)),
              assetPaths,
            });
          },
        ).catch((error: unknown) => {
          this.logger.warn(`Editor import ${operation.id}: match check failed: ${error}`);
          return {
            movieName: movieUpload.originalFileName,
            clips: 0,
            close: 0,
            low: [],
            standIns: standInPlacements.map(({ candidate }) => ({
              clip: candidate.clip,
              atSeconds: candidate.atSeconds,
              what: candidate.what,
            })),
            unavailable: true,
          };
        });
      }
      const build: StudioEditorImportBuild = {
        projectId: saved.id,
        name,
        source: project.source,
        fileName: snapshot.fileName,
        timeline: snapshot.timeline!,
        notes: notesOf(losses, fps),
        notices: project.notices ?? [],
        media: counts,
        ...(matchCheck && { matchCheck }),
      };
      return StudioEditorImportBuildSchema.parse(build) as unknown as Record<string, unknown>;
    });
  }

  /**
   * FL-1542: keep the project file with the project it became, owner-private and counted against
   * their storage, so it can be imported again after the upload's 24 hours. For a bundle, only the
   * project document inside it is kept: the media it carried is in the library now. Idempotent on
   * the job id. Best effort: a project that could not keep it (the storage limit, say) is still
   * imported, and its notes say it keeps none.
   */
  private async keepOriginal(
    auth: AuthDto,
    operationId: string,
    projectId: string,
    snapshot: Snapshot,
    document: InterchangeReadResult['document'],
  ) {
    let staged: string | undefined;
    let file: { path: string; size: number; fileName: string };
    try {
      staged = studioImportStagePath(auth.user.id);
      this.storage.mkdirSync(dirname(staged));
      if (document) {
        await this.storage.createOrOverwriteFile(staged, document.bytes);
        const stem = snapshot.fileName.replace(/\.[^.]+$/, '') || 'project';
        file = { path: staged, size: document.bytes.length, fileName: `${stem}.${document.extension}` };
      } else {
        const upload = await this.getImportUpload(auth.user.id, snapshot.uploadId, 'project');
        await this.storage.copyFile(upload.path, staged);
        file = { path: staged, size: Number(upload.sizeBytes), fileName: snapshot.fileName };
      }
    } catch (error) {
      if (staged) {
        await this.storage.unlink(staged).catch(() => {});
      }
      this.logger.warn(`Editor import ${operationId}: the project file could not be staged: ${error}`);
      return;
    }
    // From here the staged copy is the import service's: it removes or keeps it, even on failure.
    await this.projectImports.keepEditorOriginal(auth, projectId, operationId, file).catch((error: unknown) => {
      this.logger.warn(`Editor import ${operationId}: the project file could not be kept with the project: ${error}`);
    });
  }

  /** What the mapper needs about a library item; for a file just added, what the project said. */
  private async factsOf(
    auth: AuthDto,
    known: InterchangeCandidate,
    file: ReturnType<typeof interchangeMediaFiles>[number] | undefined,
  ): Promise<InterchangeMedia> {
    const kind = known.kind === 'other' ? (file?.kind ?? 'video') : known.kind;
    const fallback: InterchangeMedia = {
      assetId: known.id,
      kind,
      width: known.width ?? file?.width ?? 0,
      height: known.height ?? file?.height ?? 0,
      fps: 0,
      frameCount: null,
      durationSeconds: known.durationSeconds ?? file?.durationSeconds ?? 0,
      ...(known.startSeconds && { startSeconds: known.startSeconds }),
    };
    try {
      const facts = await this.catalog.getMediaFacts(auth, known.id);
      return {
        ...fallback,
        width: facts.width ?? fallback.width,
        height: facts.height ?? fallback.height,
        fps: facts.fps ?? 0,
        frameCount: facts.frameCount ?? null,
        durationSeconds: facts.durationSeconds || fallback.durationSeconds,
      };
    } catch {
      return fallback;
    }
  }

  /**
   * FL-1565: cut out the matching stretch of the uploaded movie for each closed-engine clip and
   * upload it to the owner's library as a stand-in asset, respecting storage quota.
   */
  private async createStandIns(
    auth: AuthDto,
    moviePath: string,
    candidates: readonly InterchangeStandInCandidate[],
  ): Promise<InterchangeStandInPlacement[]> {
    const placements: InterchangeStandInPlacement[] = [];
    for (const candidate of candidates.slice(0, MAX_STAND_INS)) {
      const safeName = candidate.clip.replaceAll(/[^\w.-]+/g, '_').slice(0, 80) || 'stand-in';
      const fileName = `${safeName} (stand-in).mp4`;
      const destination = StorageCore.getNestedPath(StorageFolder.Upload, auth.user.id, `${randomUUID()}.mp4`);
      this.storage.mkdirSync(StorageCore.getNestedFolder(StorageFolder.Upload, auth.user.id, destination));
      try {
        const dimensions = await extractStandInClip(
          moviePath,
          candidate.atSeconds,
          candidate.durationSeconds,
          destination,
        );
        if (!dimensions) {
          await this.storage.unlink(destination).catch(() => {});
          continue;
        }
        const stats = await this.storage.stat(destination);
        const { quotaSizeInBytes, quotaUsageInBytes } = auth.user;
        if (
          quotaSizeInBytes !== null &&
          quotaSizeInBytes !== undefined &&
          quotaUsageInBytes + stats.size > quotaSizeInBytes
        ) {
          await this.storage.unlink(destination).catch(() => {});
          continue;
        }
        const sha256 = createHash('sha256');
        const sha1 = createHash('sha1');
        for await (const chunk of createReadStream(destination)) {
          sha256.update(chunk as Buffer);
          sha1.update(chunk as Buffer);
        }
        const now = new Date();
        const response = await this.assetMedia.uploadAsset(
          auth,
          { filename: fileName, fileCreatedAt: now, fileModifiedAt: now },
          {
            uuid: randomUUID(),
            checksum: sha256.digest(),
            legacyChecksum: sha1.digest(),
            originalPath: destination,
            originalName: fileName,
            size: stats.size,
          },
        );
        if (response.status === AssetMediaStatus.CREATED) {
          auth.user.quotaUsageInBytes += stats.size;
        }
        placements.push({
          candidate,
          assetId: response.id,
          width: dimensions.width,
          height: dimensions.height,
        });
      } catch (error) {
        await this.storage.unlink(destination).catch(() => {});
        this.logger.warn(`Editor import: stand-in for ${candidate.clip} could not be created: ${error}`);
      }
    }
    return placements;
  }

  /** Media carried inside the archive, added to the library the way a Takeout import adds a photo. */
  private async addCarried(
    auth: AuthDto,
    source: ZipByteSource,
    entry: ZipEntry,
    name: string,
  ): Promise<string | null> {
    // Checked before writing: an entry can inflate far past the archive, and the upload's own check comes after.
    const { quotaSizeInBytes, quotaUsageInBytes } = auth.user;
    if (
      quotaSizeInBytes !== null &&
      quotaSizeInBytes !== undefined &&
      quotaUsageInBytes + entry.uncompressedSize > quotaSizeInBytes
    ) {
      this.logger.warn(`Editor import: ${name} from the archive would go over the storage limit`);
      return null;
    }
    const destination = StorageCore.getNestedPath(
      StorageFolder.Upload,
      auth.user.id,
      `${randomUUID()}${extname(name).toLowerCase()}`,
    );
    this.storage.mkdirSync(StorageCore.getNestedFolder(StorageFolder.Upload, auth.user.id, destination));
    const sha1 = createHash('sha1');
    const output = this.storage.createWriteStream(destination);
    // A full disk fails the stream: without a listener that is an uncaught error, and a wait for `drain` never ends.
    const failed = new Promise<never>((_resolve, reject) => output.once('error', reject));
    failed.catch(() => {});
    try {
      const { sha256, bytes } = await digestZipEntry(source, entry, {
        onData: async (chunk) => {
          sha1.update(chunk);
          if (!output.write(chunk)) {
            await Promise.race([new Promise<void>((resolve) => output.once('drain', () => resolve())), failed]);
          }
        },
      });
      await Promise.race([new Promise<void>((resolve) => output.end(() => resolve())), failed]);
      const now = new Date();
      const response = await this.assetMedia.uploadAsset(
        auth,
        { filename: name, fileCreatedAt: now, fileModifiedAt: now },
        {
          uuid: randomUUID(),
          checksum: Buffer.from(sha256, 'hex'),
          legacyChecksum: sha1.digest(),
          originalPath: destination,
          originalName: name,
          size: bytes,
        },
      );
      if (response.status === AssetMediaStatus.CREATED) {
        // Counted now, so the account's storage limit applies to the rest of this archive.
        auth.user.quotaUsageInBytes += bytes;
      }
      return response.id;
    } catch (error) {
      output.destroy();
      await this.storage.unlink(destination).catch(() => {});
      this.logger.warn(`Editor import: ${name} from the archive could not be added: ${error}`);
      return null;
    }
  }

  private snapshot(operation: MediaOperation): Snapshot {
    const snapshot = operation.snapshot as Partial<Snapshot> | null;
    if (
      snapshot?.kind !== 'studio-editor-import' ||
      (snapshot.stage !== 'check' && snapshot.stage !== 'build') ||
      typeof snapshot.uploadId !== 'string' ||
      typeof snapshot.fileName !== 'string' ||
      !Array.isArray(snapshot.sidecarUploadIds)
    ) {
      throw new ImportRefusal('Invalid import snapshot');
    }
    return snapshot as Snapshot;
  }

  private async owner(ownerId: string): Promise<AuthDto> {
    const user = await this.users.get(ownerId, { withDeleted: false });
    if (!user) {
      throw new ImportRefusal('The import’s owner is unavailable');
    }
    // The owner's submitted background job, like Make a movie.
    return {
      user: {
        id: user.id,
        isAdmin: user.isAdmin,
        name: user.name,
        email: user.email,
        quotaUsageInBytes: user.quotaUsageInBytes,
        quotaSizeInBytes: user.quotaSizeInBytes,
      },
      session: { id: this.workerId, hasElevatedPermission: false },
    };
  }
}
