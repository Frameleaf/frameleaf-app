import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { StudioMovieStyleTemplate } from 'src/utils/memory-importance.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import {
  StudioMovieCreateDto,
  StudioMovieDto,
  StudioMovieQueuedDto,
  StudioMovieResult,
  StudioMovieResultSchema,
  StudioMovieSongDto,
  StudioMovieYearsDto,
} from 'src/dtos/studio-movie.dto.js';
import {
  AssetType,
  FrameleafWorker,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  MlProcessingSource,
  MlWorkload,
  Permission,
  StorageFolder,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioMovieRepository } from 'src/repositories/studio-movie.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { SeenLabelsService } from 'src/services/seen-labels.service.js';
import { StudioCatalogService } from 'src/services/studio-catalog.service.js';
import {
  StudioProjectImportService,
  studioImportIncomingFolder,
  studioImportStagePath,
} from 'src/services/studio-project-import.service.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { requireAccess } from 'src/utils/access.js';
import { getHiddenContentQueryOptions, isSuppressedWhileLocked } from 'src/utils/hidden-content.js';
import { selectMlDestination } from 'src/utils/ml-destination.js';
import { localeOf } from 'src/utils/preferences.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';
import { writeStudioFallbackWav } from 'src/utils/studio-fallback-music.js';
import {
  STUDIO_YEARS_MIN_PERIODS,
  STUDIO_YEARS_TEMPLATE,
  StudioYearsFace,
  StudioYearsGraphShot,
  buildStudioYearsGraph,
  pickStudioYearsPeriods,
  studioYearsLabel,
  studioYearsLength,
  studioYearsTooFewMessage,
  uprightSize,
} from 'src/utils/studio-movie-years.js';
import {
  STUDIO_MOVIE_BEAT_SAMPLE_RATE,
  STUDIO_MOVIE_FADE_SECONDS,
  STUDIO_MOVIE_MOOD_STYLES,
  STUDIO_MOVIE_TEMPLATE_PRESETS,
  StudioMovieAsset,
  StudioMovieBeats,
  StudioMovieGraphShot,
  StudioMovieMood,
  StudioMovieShot,
  buildStudioMovieGraph,
  findStudioMovieBeats,
  planStudioMovieCuts,
  rankStudioMovieMoments,
  resolveStudioMovieStyle,
  studioMovieBars,
  studioMovieLength,
  studioMovieSeed,
} from 'src/utils/studio-movie.js';
import { STUDIO_ENGINE, STUDIO_ENVELOPE_SCHEMA_VERSION } from 'src/utils/studio-project.js';
import { isStudioUuid } from 'src/utils/studio-resources.js';

const LEASE_MS = 120_000;
const TICK_MS = 5000;
/** A song is kept with the project up to this long; longer soundtracks are cut. */
const MAX_SONG_SECONDS = 600;
/** Progress through the job: moments, music, cuts, title. */
const PROGRESS = { moments: 0, music: 5, cuts: 80, title: 95 } as const;

type MusicChoice =
  | { kind: 'generated'; mood: StudioMovieMood }
  | { kind: 'song'; assetId: string; name: string; seconds: number; video: boolean };

/** Music an earlier version made, reused when the next version asks for the same music. */
type KeptMusic = {
  key: string;
  importId: string;
  seconds: number;
  beats: StudioMovieBeats;
  name: string;
  source?: 'musicgen' | 'builtin' | 'song';
};

/** Through the years (FL-1026): the photo picked for each period, oldest first, and where its face is. */
type YearsSnapshot = {
  labels: boolean;
  shots: Array<{ assetId: string; key: string; monthly: boolean; face: StudioYearsFace; aspect: number }>;
};

type MovieSnapshot = {
  kind: 'studio-movie';
  assetIds: string[];
  sourceName: string;
  title: string;
  lengthSeconds: number;
  /** Null only for a Through the years movie made without music. */
  music: MusicChoice | null;
  styleTemplate?: StudioMovieStyleTemplate | null;
  preferOutdoors?: boolean;
  years?: YearsSnapshot;
  version: number;
  /** The project the earlier version is saved in; null for a first version. */
  projectId: string | null;
  kept: KeptMusic | null;
  seed: number;
};
type Job = { operation: MediaOperation; claimToken: string };

/** The step a job is on, from its progress (see `PROGRESS`). */
export const studioMovieStep = (status: MediaOperationStatus, progress: number): StudioMovieDto['step'] => {
  if (status === MediaOperationStatus.Completed) {
    return 'done';
  }
  if (progress >= PROGRESS.title) {
    return 'title';
  }
  if (progress >= PROGRESS.cuts) {
    return 'cuts';
  }
  return progress >= PROGRESS.music ? 'music' : 'moments';
};

/** The client id, and the creation request key, of the Studio project a movie job makes. */
export const studioMovieClientId = (operationId: string) => `studio-movie:${operationId}`;

const round3 = (value: number) => Math.round(value * 1000) / 1000;

const musicKey = (
  music: MusicChoice | null,
  lengthSeconds: number,
  styleTemplate?: StudioMovieStyleTemplate | null,
) => {
  if (!music) {
    return 'none';
  }
  if (music.kind === 'generated') {
    return styleTemplate
      ? `generated:${music.mood}:${styleTemplate}:${lengthSeconds}`
      : `generated:${music.mood}:${lengthSeconds}`;
  }
  return `song:${music.assetId}`;
};

/**
 * Make a movie (FL-561, approved mock 2026-10-26).
 *
 * Submit checks the source (an album, a memory or a selection the person can read), the song (one of
 * their own audio files or videos) and an earlier version to replace, and queues a durable job that
 * Activity follows. A worker on this server claims it and:
 *
 * 1. ranks the source's moments, taking the best of every month (and those outdoors first when asked), from what the server already knows (Best Photos scores and best video
 *    frames, favourites, ratings, faces, smart search embeddings);
 * 2. makes the music: new music from MusicGen small on the first place in the processing order ("Where
 *    work runs") that can make it, or the song's sound; keeps it with the project as an audio import,
 *    and finds its beat on the decoded audio;
 * 3. cuts the best moments on the bars, in the order they were taken;
 * 4. adds the title and saves an ordinary Studio project. "Try another version" saves the new cut as
 *    the next revision of the same project, so the earlier cut stays in its history.
 *
 * Nothing reaches the library: the movie is a Studio project until the person exports it.
 */
@Injectable()
export class StudioMovieService {
  private readonly workerId = `studio-movie-${randomUUID()}`;
  private stopping = false;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private abort?: AbortController;

  constructor(
    private logger: LoggingRepository,
    private access: AccessRepository,
    private operations: MediaOperationRepository,
    private movies: StudioMovieRepository,
    private studio: StudioProjectService,
    private imports: StudioProjectImportService,
    private catalog: StudioCatalogService,
    private users: UserRepository,
    private storage: StorageRepository,
    private machineLearning: MachineLearningRepository,
    private mlDestinations: MlDestinationRepository,
    private seenLabels: SeenLabelsService,
  ) {
    this.logger.setContext(StudioMovieService.name);
  }

  async create(auth: AuthDto, dto: StudioMovieCreateDto): Promise<StudioMovieQueuedDto> {
    if (auth.sharedLink) {
      throw new NotFoundException('Not found');
    }
    if (dto.template === STUDIO_YEARS_TEMPLATE) {
      return this.createYears(auth, dto);
    }
    const assetIds = await this.sourceIds(auth, dto);
    // Only what this session shows: a session that is not unlocked never puts the owner's own items hidden by
    // their Locked rules, or sensitive items, in a movie. The job renders exactly these (`snapshot.assetIds`).
    const usable = await this.movies.getMovieAssets(assetIds, auth.user.id, getHiddenContentQueryOptions(auth));
    if (usable.length === 0) {
      throw new BadRequestException('There are no photos or videos here to make a movie from');
    }

    const music = await this.musicChoice(auth, dto);
    const lengthSeconds = dto.lengthSeconds;
    if (!music || lengthSeconds === undefined) {
      throw new BadRequestException('A movie needs a length and music');
    }

    let version = 1;
    let projectId: string | null = null;
    let kept: KeptMusic | null = null;
    if (dto.previousId) {
      const previous = await this.operations.getForOwner(dto.previousId, auth.user.id);
      const result =
        previous?.kind === MediaOperationKind.StudioMovie && previous.status === MediaOperationStatus.Completed
          ? StudioMovieResultSchema.safeParse(previous.result)
          : undefined;
      if (!result?.success) {
        throw new BadRequestException('That movie is not ready, so another version cannot be made from it');
      }
      await this.studio.requireOwnedProject(
        auth,
        result.data.projectId,
        'Only the movie’s owner can make another version',
      );
      const snapshot = this.snapshot(previous!);
      if (snapshot.years) {
        throw new BadRequestException('Through the years has no other version; make it again instead');
      }
      version = result.data.version + 1;
      projectId = result.data.projectId;
      if (
        result.data.musicImportId &&
        musicKey(snapshot.music, snapshot.lengthSeconds, snapshot.styleTemplate) ===
          musicKey(music, lengthSeconds, dto.styleTemplate)
      ) {
        kept = {
          key: musicKey(music, lengthSeconds, dto.styleTemplate),
          importId: result.data.musicImportId,
          seconds: result.data.musicSeconds,
          beats: { bpm: result.data.bpm, beats: result.data.beats, downbeat: result.data.downbeat },
          name: result.data.musicName,
          source: result.data.musicSource,
        };
      }
    }

    const sourceName = (dto.sourceName ?? '').trim() || 'Your photos';
    const snapshot: MovieSnapshot = {
      kind: 'studio-movie',
      assetIds: usable.map(({ id }) => id),
      sourceName,
      title: (dto.title ?? '').trim(),
      lengthSeconds,
      music,
      ...(dto.styleTemplate && { styleTemplate: dto.styleTemplate }),
      ...(dto.preferOutdoors && { preferOutdoors: true }),
      version,
      projectId,
      kept,
      seed: studioMovieSeed(`${assetIds.join(',')}:${version}:${randomUUID()}`),
    };
    const operation = await this.operations.create({
      ownerId: auth.user.id,
      kind: MediaOperationKind.StudioMovie,
      destination: MediaOperationDestination.Local,
      destinationDetail: null,
      label: (dto.title ?? '').trim() || sourceName,
      assetId: null,
      resultAssetId: null,
      retryOfId: null,
      projectId,
      revisionId: null,
      snapshot,
      settings: {
        lengthSeconds,
        music: dto.music,
        mood: dto.mood ?? null,
        ...(dto.styleTemplate && { styleTemplate: dto.styleTemplate }),
        ...(dto.preferOutdoors && { preferOutdoors: true }),
      },
      estimate: null,
      totalUnits: 100,
      maxAttempts: 2,
    });
    return { id: operation.id, status: operation.status };
  }

  /**
   * Through the years (FL-1026): the photo that would be picked for each period of one of the person's
   * people, for the dialog to show before the movie is made.
   */
  async getYears(auth: AuthDto, personId: string): Promise<StudioMovieYearsDto> {
    if (auth.sharedLink) {
      throw new NotFoundException('Not found');
    }
    const { periods } = await this.yearsOf(auth, personId);
    return {
      periods: periods.map(({ key, monthly, photo }) => ({ key, monthly, assetId: photo.assetId, face: photo.face })),
      minimumPeriods: STUDIO_YEARS_MIN_PERIODS,
      lengthSeconds: studioYearsLength(periods.length),
    };
  }

  /**
   * One of the person's own people and the photo picked for each period: one read of at most 500
   * candidates, all from what this session shows of their own library (which holds what partners share
   * with them); Locked and rule-hidden photos are never among them.
   */
  private async yearsOf(auth: AuthDto, personId: string) {
    await requireAccess(this.access, { auth, permission: Permission.PersonRead, ids: [personId] });
    // A person hidden while the session is not unlocked answers like one that does not exist.
    const person = isSuppressedWhileLocked(auth, 'person', personId)
      ? undefined
      : await this.movies.getYearsPerson(auth.user.id, personId);
    if (!person) {
      throw new BadRequestException('That person is not one of your people');
    }
    const candidates = await this.movies.getYearsCandidates(personId, auth.user.id, getHiddenContentQueryOptions(auth));
    // ponytail: a date of birth known only to the year or "about" (FL-1814) is used as stored, so the
    // monthly photos of such a person may start or stop some months early.
    return { person, periods: pickStudioYearsPeriods(candidates, person.birthDate, person.birthIsGuess) };
  }

  private async createYears(auth: AuthDto, dto: StudioMovieCreateDto): Promise<StudioMovieQueuedDto> {
    const { person, periods } = await this.yearsOf(auth, dto.personId!);
    if (periods.length < STUDIO_YEARS_MIN_PERIODS) {
      throw new BadRequestException(studioYearsTooFewMessage(person.name, periods));
    }
    const music = await this.musicChoice(auth, dto);
    const named = person.name.trim();
    const sourceName = named || 'Through the years';
    const title = (dto.title ?? '').trim() || (named ? `${named} through the years` : sourceName);
    const lengthSeconds = studioYearsLength(periods.length);
    const snapshot: MovieSnapshot = {
      kind: 'studio-movie',
      assetIds: periods.map(({ photo }) => photo.assetId),
      sourceName,
      title,
      lengthSeconds,
      music,
      years: {
        labels: dto.yearLabels !== false,
        shots: periods.map(({ key, monthly, photo }) => ({
          assetId: photo.assetId,
          key,
          monthly,
          face: photo.face,
          aspect: photo.aspect,
        })),
      },
      version: 1,
      projectId: null,
      kept: null,
      seed: studioMovieSeed(`${dto.personId}:${randomUUID()}`),
    };
    const operation = await this.operations.create({
      ownerId: auth.user.id,
      kind: MediaOperationKind.StudioMovie,
      destination: MediaOperationDestination.Local,
      destinationDetail: null,
      label: title,
      assetId: null,
      resultAssetId: null,
      retryOfId: null,
      projectId: null,
      revisionId: null,
      snapshot,
      settings: { lengthSeconds, music: dto.music ?? null, mood: dto.mood ?? null, template: STUDIO_YEARS_TEMPLATE },
      estimate: null,
      totalUnits: 100,
      maxAttempts: 2,
    });
    return { id: operation.id, status: operation.status };
  }

  /** The music asked for: new music in a mood, one of the person's own songs, or none. */
  private async musicChoice(auth: AuthDto, dto: StudioMovieCreateDto): Promise<MusicChoice | null> {
    if (!dto.music) {
      return null;
    }
    if (dto.music === 'generated') {
      return { kind: 'generated', mood: dto.mood! };
    }
    const song = await this.movies.getSong(auth.user.id, dto.songAssetId!);
    if (!song || song.durationSeconds <= 0) {
      throw new BadRequestException('That song is not in your library');
    }
    return {
      kind: 'song',
      assetId: song.id,
      name: song.name,
      seconds: song.durationSeconds,
      video: song.type === AssetType.Video,
    };
  }

  /** The job and, once it completed, the movie. Owner only; anyone else is told it does not exist. */
  async get(auth: AuthDto, id: string): Promise<StudioMovieDto> {
    const operation = auth.sharedLink ? undefined : await this.operations.getForOwner(id, auth.user.id);
    if (!operation || operation.kind !== MediaOperationKind.StudioMovie) {
      throw new NotFoundException('Movie not found');
    }
    const parsed =
      operation.status === MediaOperationStatus.Completed
        ? StudioMovieResultSchema.safeParse(operation.result)
        : undefined;
    return {
      id: operation.id,
      status: operation.status,
      step: studioMovieStep(operation.status, operation.progress),
      progress: operation.progress,
      error: operation.error ?? null,
      result: parsed?.success ? parsed.data : null,
    };
  }

  /** The person's songs: audio files, then videos long enough to lend their soundtrack. */
  async getSongs(auth: AuthDto, query?: string): Promise<StudioMovieSongDto[]> {
    if (auth.sharedLink) {
      throw new NotFoundException('Not found');
    }
    const songs = await this.movies.listSongs(auth.user.id, { query: query?.trim() || undefined, limit: 50 });
    return songs.map((song) => ({
      id: song.id,
      kind: song.type === AssetType.Video ? 'video' : 'audio',
      name: song.name,
      durationSeconds: song.durationSeconds,
    }));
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
    this.abort?.abort(new Error('Worker stopping'));
    await this.active;
  }

  tick() {
    if (this.active || this.stopping) {
      return;
    }
    this.active = this.drain()
      .catch((error) => this.logger.warn(`Make a movie worker failed: ${error}`))
      .finally(() => {
        this.active = undefined;
      });
  }

  async drain() {
    while (!this.stopping) {
      const job = await this.operations.claimNext({
        kinds: [MediaOperationKind.StudioMovie],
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
    const folder = join(
      StorageCore.getFolderLocation(StorageFolder.Exports, operation.ownerId),
      'studio-movie',
      operation.id,
      claimToken,
    );
    const controller = new AbortController();
    this.abort = controller;
    if (this.stopping) {
      controller.abort(new Error('Worker stopping'));
    }
    let stage = MediaOperationStatus.Preparing;
    let progress: number = PROGRESS.moments;
    let writing: Promise<void> | undefined;
    const monitor = async () => {
      const held = await this.operations.getForWorker(operation.id);
      if (
        !held ||
        held.claimToken !== claimToken ||
        !held.claimExpiresAt ||
        new Date(held.claimExpiresAt).getTime() <= Date.now() ||
        held.status === MediaOperationStatus.Cancelling
      ) {
        controller.abort(new Error('Claim lost or cancelled'));
        return;
      }
      if (
        !(await this.operations.heartbeat(operation.id, claimToken, LEASE_MS)) ||
        !(await this.operations.reportProgress(operation.id, claimToken, {
          status: stage,
          processedUnits: Math.floor(progress),
          totalUnits: 100,
          progress,
        }))
      ) {
        controller.abort(new Error('Claim lost or cancelled'));
      }
    };
    const step = async (status: MediaOperationStatus, value: number) => {
      stage = status;
      progress = value;
      await monitor();
      controller.signal.throwIfAborted();
    };
    const heartbeat = setInterval(() => {
      writing ??= monitor()
        .catch(() => controller.abort(new Error('Claim heartbeat failed')))
        .finally(() => {
          writing = undefined;
        });
    }, TICK_MS);
    const clientId = studioMovieClientId(operation.id);
    let projectId: string | null = null;
    let leased = false;
    let auth: AuthDto | undefined;
    try {
      await step(MediaOperationStatus.Preparing, PROGRESS.moments);
      const snapshot = this.snapshot(operation);
      const owner = await this.owner(operation.ownerId);
      auth = owner.auth;

      // 1. The best moments.
      const assets = await this.movies.getMovieAssets(snapshot.assetIds, operation.ownerId);
      if (assets.length === 0) {
        throw new BadRequestException('The photos and videos of this movie are no longer available');
      }
      const years = snapshot.years;
      // Without smart search there is nothing to tell outdoors by: the movie is made as if nobody asked.
      const outdoors = snapshot.preferOutdoors ? await this.seenLabels.outdoors() : undefined;
      const ranked = years ? [] : rankStudioMovieMoments(assets, snapshot.seed, outdoors);

      // The project first: the music is kept with it.
      const name = snapshot.title || snapshot.sourceName;
      if (snapshot.projectId) {
        projectId = snapshot.projectId;
        await this.studio.acquireLease(auth, projectId, { clientId }).catch((error: unknown) => {
          throw error instanceof ConflictException
            ? new BadRequestException('Close this movie in Studio, then try another version')
            : error;
        });
      } else {
        const project = await this.studio.create(auth, { name, clientId, requestKey: clientId });
        projectId = project.id;
        // A retried attempt finds its project again; take its lease back.
        await this.studio.acquireLease(auth, projectId, { clientId });
      }
      leased = true;

      // 2. The music and its beat.
      await step(MediaOperationStatus.Rendering, PROGRESS.music);
      this.storage.mkdirSync(folder);
      const onMusicProgress = (value: number) => {
        progress = value;
      };
      const mood = snapshot.music?.kind === 'generated' ? snapshot.music.mood : null;
      const styleTemplate = snapshot.styleTemplate ?? null;
      let graph: ReturnType<typeof buildStudioMovieGraph> | ReturnType<typeof buildStudioYearsGraph>;
      let cut: Pick<StudioMovieResult, 'lengthSeconds' | 'bpm' | 'bars' | 'beats' | 'downbeat' | 'shots'>;
      let music: {
        importId: string;
        fileName: string;
        seconds: number;
        beats: StudioMovieBeats;
        source: 'musicgen' | 'builtin' | 'song';
      } | null;
      if (years) {
        // Through the years: the photos first, so a movie that cannot be made fails before any music is.
        const shots = await this.placeYears(auth, years, assets, owner.locale);
        if (shots.length < 2) {
          throw new BadRequestException('The photos of this movie are no longer available');
        }
        const length = studioYearsLength(shots.length);
        music = snapshot.music
          ? await this.music(
              operation,
              auth,
              projectId,
              { ...snapshot, music: snapshot.music, lengthSeconds: Math.max(8, Math.ceil(length)) },
              folder,
              controller.signal,
              onMusicProgress,
            )
          : null;

        // 3 and 4. Every face on the same frame, the year on each, and the project.
        await step(MediaOperationStatus.Rendering, PROGRESS.title);
        graph = buildStudioYearsGraph({
          name,
          shots,
          labels: years.labels,
          music: music && { importId: music.importId, fileName: music.fileName, durationSeconds: music.seconds },
          seed: `${operation.id}:${snapshot.version}`,
          now: Date.now(),
        });
        const clip = length / shots.length;
        cut = {
          lengthSeconds: length,
          bpm: music?.beats.bpm ?? 0,
          bars: [],
          beats: [],
          downbeat: 0,
          shots: shots.map((shot, index) => ({
            assetId: shot.assetId,
            start: round3(index * clip),
            end: round3((index + 1) * clip),
          })),
        };
      } else {
        if (!snapshot.music) {
          throw new BadRequestException('Invalid movie snapshot');
        }
        const made = await this.music(
          operation,
          auth,
          projectId,
          { ...snapshot, music: snapshot.music },
          folder,
          controller.signal,
          onMusicProgress,
        );
        music = made;

        // 3. The cuts.
        await step(MediaOperationStatus.Rendering, PROGRESS.cuts);
        const resolvedStyle =
          styleTemplate && styleTemplate in STUDIO_MOVIE_TEMPLATE_PRESETS
            ? STUDIO_MOVIE_TEMPLATE_PRESETS[styleTemplate]
            : mood
              ? STUDIO_MOVIE_MOOD_STYLES[mood]
              : null;
        const { length, fadeOutSeconds } =
          snapshot.music.kind === 'generated'
            ? { length: snapshot.lengthSeconds, fadeOutSeconds: STUDIO_MOVIE_FADE_SECONDS }
            : studioMovieLength(snapshot.lengthSeconds, made.seconds);
        const bars = studioMovieBars(made.beats, length);
        const shots = await this.placeShots(auth, ranked, assets, {
          bars,
          length,
          mood,
          styleTemplate,
          bpm: made.beats.bpm,
        });
        if (shots.length === 0) {
          throw new BadRequestException('None of these photos or videos can be placed in a movie');
        }

        // 4. The title, and the project. Still rendering: validation begins only once the project is saved.
        await step(MediaOperationStatus.Rendering, PROGRESS.title);
        graph = buildStudioMovieGraph({
          name,
          title: snapshot.title || snapshot.sourceName,
          shots,
          music: { importId: made.importId, fileName: made.fileName, durationSeconds: made.seconds },
          length,
          fadeOutSeconds,
          transition: resolvedStyle ? resolvedStyle.transition : 'Cross dissolve',
          styleTemplate,
          bars,
          seed: `${operation.id}:${snapshot.version}`,
          now: Date.now(),
        });
        cut = {
          lengthSeconds: length,
          bpm: made.beats.bpm,
          bars: [...bars],
          beats: made.beats.beats.filter((beat) => beat <= length),
          downbeat: made.beats.downbeat,
          shots: shots.map((shot) => ({ assetId: shot.moment.asset.id, start: shot.start, end: shot.end })),
        };
      }
      // The music can take longer than a lease lasts.
      await this.studio.acquireLease(auth, projectId, { clientId });
      const head = await this.studio.get(auth, projectId, clientId);
      const saved = await this.studio.save(auth, projectId, {
        envelope: {
          schemaVersion: STUDIO_ENVELOPE_SCHEMA_VERSION,
          engine: STUDIO_ENGINE,
          engineRevision: STUDIO_ENGINE_REVISION,
          graph,
        },
        expectedRevision: head.revision,
        requestKey: clientId,
        clientId,
      });
      clearInterval(heartbeat);
      await writing;
      controller.signal.throwIfAborted();

      const result: StudioMovieResult = StudioMovieResultSchema.parse({
        projectId,
        revision: saved.revision,
        version: snapshot.version,
        title: snapshot.title || snapshot.sourceName,
        sourceName: snapshot.sourceName,
        ...cut,
        music: snapshot.music?.kind ?? null,
        mood,
        ...(styleTemplate && { styleTemplate }),
        ...(music && { musicSource: music.source }),
        musicName: snapshot.music?.kind === 'song' ? snapshot.music.name : '',
        musicImportId: music?.importId ?? null,
        musicSeconds: music?.seconds ?? 0,
      });
      if (!(await this.operations.beginValidation(operation.id, claimToken, true))) {
        throw new Error('Claim lost');
      }
      const outcome = await this.operations.publishValidated(operation.id, claimToken, async (tx) => {
        await tx
          .updateTable('media_operation')
          .set({ result, projectId, processedUnits: 100 })
          .where('id', '=', operation.id)
          .execute();
        return true;
      });
      if (outcome !== 'completed') {
        throw new Error('Claim lost before the movie was recorded');
      }
    } catch (error) {
      const held = await this.operations.getForWorker(operation.id);
      const claimed = held?.claimToken === claimToken;
      const cancelled = claimed && held?.status === MediaOperationStatus.Cancelling;
      const refused = error instanceof BadRequestException;
      if (claimed && auth && projectId && (cancelled || refused)) {
        await this.trashEmpty(auth, projectId, operation, clientId);
      }
      if (cancelled) {
        await this.operations.acknowledgeCancel(operation.id, claimToken, { released: true });
      } else {
        await this.operations.fail(
          operation.id,
          claimToken,
          {
            errorCode: refused ? 'studio_movie_refused' : 'studio_movie_failed',
            error: refused ? (error as Error).message : 'The movie could not be made',
          },
          { retry: !refused },
        );
        if (!refused) {
          this.logger.warn(`Make a movie ${operation.id} failed: ${error}`);
        }
      }
    } finally {
      clearInterval(heartbeat);
      await writing;
      if (this.abort === controller) {
        this.abort = undefined;
      }
      if (leased && auth && projectId) {
        await this.studio.releaseLease(auth, projectId, { clientId }).catch(() => {});
      }
      await this.storage.unlinkDir(folder, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** A movie that ends without one leaves no empty project behind; one that holds a saved movie stays. */
  private async trashEmpty(auth: AuthDto, projectId: string, operation: MediaOperation, clientId: string) {
    if (this.snapshot(operation).projectId) {
      return;
    }
    try {
      // Opened in the editor meanwhile: the person is using it, so it stays.
      const { revision, lease } = await this.studio.get(auth, projectId, clientId);
      if (revision === 0 && !lease.heldByAnother) {
        await this.studio.remove(auth, projectId);
      }
    } catch (error) {
      this.logger.warn(`Make a movie ${operation.id}: its empty project was not taken away: ${error}`);
    }
  }

  /**
   * The music of the movie, kept with the project as an audio import, and its beat. Music an earlier
   * version made is reused when the person asked for the same music again.
   */
  private async music(
    operation: MediaOperation,
    auth: AuthDto,
    projectId: string,
    snapshot: MovieSnapshot & { music: MusicChoice },
    folder: string,
    signal: AbortSignal,
    onProgress: (progress: number) => void,
  ): Promise<{
    importId: string;
    fileName: string;
    seconds: number;
    beats: StudioMovieBeats;
    source: 'musicgen' | 'builtin' | 'song';
  }> {
    const fileName =
      snapshot.music.kind === 'song'
        ? `${snapshot.music.name}.m4a`
        : `${snapshot.title || snapshot.sourceName} music.m4a`;
    const key = musicKey(snapshot.music, snapshot.lengthSeconds, snapshot.styleTemplate);
    if (snapshot.kept && snapshot.kept.key === key) {
      return {
        importId: snapshot.kept.importId,
        fileName,
        seconds: snapshot.kept.seconds,
        beats: snapshot.kept.beats,
        source: snapshot.kept.source ?? (snapshot.music.kind === 'song' ? 'song' : 'musicgen'),
      };
    }

    let source: string;
    let seconds: number;
    let musicSource: 'musicgen' | 'builtin' | 'song';
    if (snapshot.music.kind === 'generated') {
      const style = resolveStudioMovieStyle(snapshot.music.mood, snapshot.styleTemplate);
      source = join(folder, 'music.wav');
      const made = await this.generate(
        operation.id,
        operation.ownerId,
        {
          prompt: style.prompt,
          durationSeconds: snapshot.lengthSeconds,
          seed: snapshot.seed,
          mood: snapshot.music.mood,
          styleTemplate: snapshot.styleTemplate ?? null,
        },
        source,
        signal,
        (done, total) => onProgress(PROGRESS.music + ((PROGRESS.cuts - PROGRESS.music - 5) * done) / total),
      );
      seconds = made.seconds;
      musicSource = made.source;
    } else {
      const song = await this.movies.getSong(operation.ownerId, snapshot.music.assetId);
      if (!song) {
        throw new BadRequestException('That song is no longer in your library');
      }
      source = song.originalPath;
      const found = await this.movies.probeAudioSeconds(source, signal);
      if (!found) {
        throw new BadRequestException(
          snapshot.music.video ? 'That video has no sound to use as music' : 'That song cannot be read',
        );
      }
      seconds = Math.min(found, MAX_SONG_SECONDS);
      musicSource = 'song';
    }

    // Kept with the project as an audio import, like music someone adds in Studio.
    const incoming = studioImportStagePath(operation.ownerId);
    this.storage.mkdirSync(studioImportIncomingFolder(operation.ownerId));
    let size: number;
    try {
      await this.movies.encodeMusic(source, incoming, seconds, signal);
      ({ size } = await this.storage.stat(incoming));
    } catch (error) {
      await this.storage.unlinkIfExists(incoming).catch(() => {});
      throw error;
    }
    const importId = randomUUID();
    await this.imports.upload(auth, projectId, importId, {
      path: incoming,
      size,
      mimetype: 'audio/mp4',
      originalname: fileName,
    } as Express.Multer.File);
    onProgress(PROGRESS.cuts - 4);

    // The beat, found on the decoded audio of the part the movie can use.
    const decoded = await this.movies.decodeForBeats(source, Math.min(seconds, snapshot.lengthSeconds + 10), signal);
    const fallback =
      snapshot.music.kind === 'generated'
        ? resolveStudioMovieStyle(snapshot.music.mood, snapshot.styleTemplate).bpm
        : 90;
    const beats = findStudioMovieBeats(decoded, STUDIO_MOVIE_BEAT_SAMPLE_RATE, fallback);
    return { importId, fileName, seconds: Math.round(seconds * 1000) / 1000, beats, source: musicSource };
  }

  /**
   * New music on the first place in the processing order that can make it ("Where work runs": this
   * server, then the person's computers). Frameleaf Cloud has no music workload (FL-181), so it is
   * never sent the prompt. When no local or home MusicGen worker is available, falls back seamlessly
   * to the built-in royalty-free instrumental soundtrack matched to the movie's template/mood.
   */
  private async generate(
    jobId: string,
    ownerId: string,
    options: {
      prompt: string;
      durationSeconds: number;
      seed: number;
      mood: StudioMovieMood;
      styleTemplate?: StudioMovieStyleTemplate | null;
    },
    wavPath: string,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
  ): Promise<{ seconds: number; source: 'musicgen' | 'builtin' }> {
    const candidates = await this.mlDestinations.resolveRoute(MlWorkload.StudioAi);
    for (const candidate of candidates) {
      if (!candidate.available) {
        continue;
      }
      if (candidate.source === MlProcessingSource.Cloud) {
        continue;
      }
      let selection;
      try {
        selection = await selectMlDestination(
          { mlDestinationRepository: this.mlDestinations, machineLearningRepository: this.machineLearning },
          {
            workload: MlWorkload.StudioAi,
            destinationId: candidate.destinationId,
            jobId,
            jobName: 'studio-movie',
            ...(candidate.desktopPool ? { desktopPool: 'only' as const } : { desktopPool: 'skip' as const }),
          },
        );
        if (candidate.desktopPool && typeof this.machineLearning.selectV3DesktopPool === 'function') {
          selection = await this.machineLearning.selectV3DesktopPool(selection, {
            workloadKey: 'music-gen',
            modelName: 'musicgen-small',
            jobId,
            ownerId,
            priority: 10,
            requireReady: true,
          });
          if (!selection.desktopTask) {
            continue;
          }
        }
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        this.logger.warn(`Make a movie ${jobId}: ${candidate.destinationId} cannot take music now: ${error}`);
        continue;
      }
      try {
        const generated = await this.machineLearning.generateMusic(
          selection,
          { prompt: options.prompt, durationSeconds: options.durationSeconds, seed: options.seed },
          wavPath,
          signal,
          onProgress,
        );
        return { seconds: generated.seconds, source: 'musicgen' };
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        await this.storage.unlinkIfExists(wavPath).catch(() => {});
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Make a movie ${jobId}: ${candidate.destinationId} cannot make music: ${reason}`);
        continue;
      }
    }
    signal.throwIfAborted();
    this.logger.log(
      `Make a movie ${jobId}: no MusicGen worker available, using built-in soundtrack (${options.styleTemplate ?? options.mood})`,
    );
    const built = await writeStudioFallbackWav(wavPath, {
      durationSeconds: options.durationSeconds,
      styleTemplate: options.styleTemplate ?? null,
      mood: options.mood,
      seed: options.seed,
      signal,
    });
    onProgress(100, 100);
    return { seconds: built.seconds, source: 'builtin' };
  }

  /**
   * The shots, cut on the bars, with what placing each needs. A moment whose original cannot be read
   * is dropped and the cut is made again without it.
   */
  private async placeShots(
    auth: AuthDto,
    ranked: ReturnType<typeof rankStudioMovieMoments>,
    assets: StudioMovieAsset[],
    plan: {
      bars: number[];
      length: number;
      mood: StudioMovieMood | null;
      styleTemplate?: StudioMovieStyleTemplate | null;
      bpm: number;
    },
  ): Promise<StudioMovieGraphShot[]> {
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const unusable = new Set<string>();
    const facts = new Map<string, StudioMovieGraphShot['media'] | null>();
    for (let attempt = 0; attempt < 4; attempt++) {
      const moments = ranked.filter((moment) => !unusable.has(moment.asset.id));
      const shots: StudioMovieShot[] = planStudioMovieCuts({ moments, ...plan });
      const placed: StudioMovieGraphShot[] = [];
      for (const shot of shots) {
        const id = shot.moment.asset.id;
        if (!facts.has(id)) {
          facts.set(id, await this.mediaOf(auth, byId.get(id)!));
        }
        const media = facts.get(id);
        if (!media || (shot.moment.kind === 'video' && media.durationSeconds < shot.end - shot.start)) {
          unusable.add(id);
          continue;
        }
        placed.push({ ...shot, media });
      }
      if (placed.length === shots.length) {
        return placed;
      }
    }
    return [];
  }

  /**
   * Through the years: each picked photo with its label and its size as shown. A photo that is no longer
   * usable (trashed, locked or unreadable since the movie was asked for) is left out.
   */
  private async placeYears(
    auth: AuthDto,
    years: YearsSnapshot,
    assets: StudioMovieAsset[],
    locale: string,
  ): Promise<StudioYearsGraphShot[]> {
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const shots: StudioYearsGraphShot[] = [];
    for (const shot of years.shots) {
      const asset = byId.get(shot.assetId);
      const media = asset ? await this.mediaOf(auth, asset) : null;
      if (!media) {
        continue;
      }
      shots.push({
        assetId: shot.assetId,
        label: studioYearsLabel(shot, locale),
        face: shot.face,
        media: { fileName: media.fileName, ...uprightSize(media, shot.aspect) },
      });
    }
    return shots;
  }

  private async mediaOf(auth: AuthDto, asset: StudioMovieAsset): Promise<StudioMovieGraphShot['media'] | null> {
    try {
      const facts = await this.catalog.getMediaFacts(auth, asset.id);
      if (!facts.width || !facts.height) {
        return null;
      }
      if (asset.type === 'VIDEO' && (!facts.fps || !facts.durationSeconds)) {
        return null;
      }
      return {
        fileName: asset.fileName,
        width: facts.width,
        height: facts.height,
        fps: facts.fps,
        durationSeconds: facts.durationSeconds ?? 0,
        frameCount: facts.frameCount ?? null,
        hasAudio: facts.hasAudio === true,
      };
    } catch (error) {
      this.logger.warn(`Make a movie: ${asset.id} cannot be placed: ${error}`);
      return null;
    }
  }

  /** The source's photos and videos, checked against what the person may read. */
  private async sourceIds(auth: AuthDto, dto: StudioMovieCreateDto): Promise<string[]> {
    if (dto.albumId) {
      await requireAccess(this.access, { auth, permission: Permission.AlbumRead, ids: [dto.albumId] });
      return this.movies.getAlbumAssetIds(dto.albumId);
    }
    if (dto.memoryId) {
      await requireAccess(this.access, { auth, permission: Permission.MemoryRead, ids: [dto.memoryId] });
      return this.movies.getMemoryAssetIds(dto.memoryId);
    }
    const ids = [...new Set(dto.assetIds)];
    await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids });
    return ids;
  }

  private snapshot(operation: MediaOperation): MovieSnapshot {
    const snapshot = operation.snapshot as Partial<MovieSnapshot> | null;
    if (
      operation.kind !== MediaOperationKind.StudioMovie ||
      snapshot?.kind !== 'studio-movie' ||
      !Array.isArray(snapshot.assetIds) ||
      typeof snapshot.sourceName !== 'string' ||
      typeof snapshot.title !== 'string' ||
      typeof snapshot.lengthSeconds !== 'number' ||
      (!snapshot.music && !snapshot.years) ||
      (snapshot.years !== undefined && !Array.isArray(snapshot.years.shots)) ||
      !Number.isSafeInteger(snapshot.version) ||
      !Number.isSafeInteger(snapshot.seed)
    ) {
      throw new BadRequestException('Invalid movie snapshot');
    }
    return snapshot as MovieSnapshot;
  }

  private async owner(ownerId: string): Promise<{ auth: AuthDto; locale: string }> {
    const user = await this.users.get(ownerId, { withDeleted: false });
    if (!user) {
      throw new BadRequestException('The movie’s owner is unavailable');
    }
    // The owner's submitted background job, like a Studio export, not a viewer grant.
    return {
      auth: {
        user: {
          id: user.id,
          isAdmin: user.isAdmin,
          name: user.name,
          email: user.email,
          quotaUsageInBytes: user.quotaUsageInBytes,
          quotaSizeInBytes: user.quotaSizeInBytes,
        },
        session: { id: this.workerId, hasElevatedPermission: false },
      },
      // The account's saved language, for the month names on the year labels.
      locale: localeOf(user.metadata),
    };
  }
}
