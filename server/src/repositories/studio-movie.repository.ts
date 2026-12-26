import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { superviseMediaProcess } from 'src/queue/process-lifetime.js';
import { assertSafeMediaFormat } from 'src/repositories/internal/media-probe.js';
import { DB } from 'src/schema/index.js';
import { hiddenByOwnerRules, withHiddenContentFilter } from 'src/utils/database.js';
import { isNotLocked } from 'src/utils/locked.js';
import {
  STUDIO_YEARS_MAX_CANDIDATES,
  STUDIO_YEARS_MIN_FACE,
  StudioYearsCandidate,
} from 'src/utils/studio-movie-years.js';
import { STUDIO_MOVIE_BEAT_SAMPLE_RATE, StudioMovieAsset } from 'src/utils/studio-movie.js';

/** A movie is made from at most this many photos and videos; a larger set gives the best of each month. */
export const STUDIO_MOVIE_MAX_SOURCE = 2000;
/** Videos offered as songs must run at least this long. */
export const STUDIO_MOVIE_MIN_SONG_SECONDS = 20;

export type StudioMovieSong = {
  id: string;
  type: AssetType;
  name: string;
  durationSeconds: number;
  originalPath: string;
};

/**
 * The order a source over the limit is thinned in (FL-2454): the best item of each month, then each month's
 * second, and so on, so no part of a long source is dropped. Needs `asset` and `asset_best_photo_score`.
 */
const monthTurn = sql<number>`row_number() over (
  partition by date_trunc('month', asset."fileCreatedAt" at time zone 'UTC')
  order by asset."isFavorite" desc, asset_best_photo_score.score desc nulls last, asset.id
)`;

const parseEmbedding = (value: unknown): number[] | null => {
  if (typeof value !== 'string' || !value.startsWith('[')) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'number') ? parsed : null;
  } catch {
    return null;
  }
};

const seconds = (milliseconds: number | null) =>
  typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds / 1000 : null;

const share = (value: number) => Math.max(0, Math.min(1, value));
/** A stored face box (pixels of the picture it was found on) as shares of that picture, kept inside it. */
const faceShare = (row: {
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
}) => {
  const x = share(row.boundingBoxX1 / row.imageWidth);
  const y = share(row.boundingBoxY1 / row.imageHeight);
  return {
    x,
    y,
    width: share(row.boundingBoxX2 / row.imageWidth) - x,
    height: share(row.boundingBoxY2 / row.imageHeight) - y,
  };
};

const nameOf = (fileName: string) => fileName.replace(/\.[^./]+$/, '') || fileName;

/**
 * Make a movie (FL-561): what the server already knows about a source's photos and videos, and the
 * local FFmpeg work on its music. Callers have checked access to every id they pass.
 */
@Injectable()
export class StudioMovieRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** The album's items; of a very large album, the best of each month. */
  async getAlbumAssetIds(albumId: string, limit = STUDIO_MOVIE_MAX_SOURCE * 2): Promise<string[]> {
    const rows = await this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .select('asset.id')
      .where('album_asset.albumId', '=', albumId)
      .where('asset.deletedAt', 'is', null)
      .orderBy(monthTurn)
      .orderBy('asset.id')
      .limit(limit)
      .execute();
    return rows.map(({ id }) => id);
  }

  /** The memory's items; of a very large memory, the best of each month. */
  async getMemoryAssetIds(memoryId: string, limit = STUDIO_MOVIE_MAX_SOURCE * 2): Promise<string[]> {
    const rows = await this.db
      .selectFrom('memory_asset')
      .innerJoin('asset', 'asset.id', 'memory_asset.assetId')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .select('asset.id')
      .where('memory_asset.memoriesId', '=', memoryId)
      .where('asset.deletedAt', 'is', null)
      .orderBy(monthTurn)
      .orderBy('asset.id')
      .limit(limit)
      .execute();
    return rows.map(({ id }) => id);
  }

  /**
   * The photos and videos among `ids` that may go in a movie, with what picking moments uses: Best
   * Photos scores and best video frame, favourites, ratings, visible faces and the smart search
   * embedding. Locked items, hidden items, other people's items their owner's Locked rules hide from
   * `viewerId`, and anything in the trash are left out (owner decisions FL-195, FL-446). `options`
   * (`getHiddenContentQueryOptions`) also leaves out the viewer's own items their session does not show:
   * those their own Locked rules hide, and sensitive items, while the session is not unlocked. Oldest first;
   * past `limit`, the best of each month.
   */
  async getMovieAssets(
    ids: string[],
    viewerId: string,
    options: HiddenContentQueryOptions = {},
    limit = STUDIO_MOVIE_MAX_SOURCE,
  ): Promise<StudioMovieAsset[]> {
    if (ids.length === 0) {
      return [];
    }
    const query = this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .leftJoin('smart_search', 'smart_search.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.type',
        'asset.originalFileName',
        'asset.fileCreatedAt',
        'asset.isFavorite',
        'asset.duration',
        'asset_exif.rating',
        'asset_best_photo_score.score',
        'asset_best_photo_score.bestFrameTimestampMs',
        sql<string | null>`smart_search.embedding::text`.as('embedding'),
        (eb) =>
          eb
            .selectFrom('asset_face')
            .select((face) => face.fn.countAll<number>().as('count'))
            .whereRef('asset_face.assetId', '=', 'asset.id')
            .where('asset_face.deletedAt', 'is', null)
            .where('asset_face.isVisible', 'is', true)
            .as('faceCount'),
      ])
      .where('asset.id', 'in', ids)
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(isNotLocked('asset'))
      .orderBy(monthTurn)
      .orderBy('asset.id')
      .limit(limit);
    const rows = await withHiddenContentFilter(query, { ...options, othersRulesViewerId: viewerId }).execute();
    const assets = rows.map((row) => ({
      id: row.id,
      type: row.type === AssetType.Video ? ('VIDEO' as const) : ('IMAGE' as const),
      fileName: row.originalFileName,
      takenAt: new Date(row.fileCreatedAt as unknown as string).toISOString(),
      isFavorite: !!row.isFavorite,
      rating: row.rating ?? null,
      durationSeconds: row.type === AssetType.Video ? seconds(row.duration) : null,
      bestScore: typeof row.score === 'number' ? row.score : null,
      bestFrameSeconds: seconds(row.bestFrameTimestampMs ?? null),
      faceCount: Number(row.faceCount ?? 0),
      embedding: parseEmbedding(row.embedding),
    }));
    return assets.toSorted((a, b) => a.takenAt.localeCompare(b.takenAt) || a.id.localeCompare(b.id));
  }

  /** Through the years (FL-1026): one of the viewer's people, with the date of birth as `YYYY-MM-DD` and whether it is a guess (FL-1814). */
  async getYearsPerson(
    viewerId: string,
    personGroupId: string,
  ): Promise<{ name: string; birthDate: string | null; birthIsGuess: boolean } | undefined> {
    return this.db
      .selectFrom('person')
      .leftJoin('person_profile', (join) =>
        join
          .onRef('person_profile.ownerId', '=', 'person.ownerId')
          .onRef('person_profile.personId', '=', 'person.personGroupId'),
      )
      .select([
        'person.name',
        sql<string | null>`to_char(person."birthDate", 'YYYY-MM-DD')`.as('birthDate'),
        sql<boolean>`coalesce(person_profile."birthDatePrecision" = 'about', false)`.as('birthIsGuess'),
      ])
      .where('person.ownerId', '=', viewerId)
      .where('person.personGroupId', '=', personGroupId)
      .executeTakeFirst();
  }

  /**
   * Through the years (FL-1026): the photos of one of the viewer's people to pick from, in one read. Only
   * photos in the viewer's own library, which is where partner sharing puts what a partner shares (their
   * copies, FL-326); nobody else's library is read. Locked photos and photos the viewer's own Locked rules
   * hide are left out whatever the session, as are the trash, photos whose original file is offline and,
   * through `options` (`getHiddenContentQueryOptions`), what the session does not show. A face shorter
   * than `STUDIO_YEARS_MIN_FACE` of its photo's shorter side is not a candidate, nor is a photo cropped,
   * turned, mirrored or straightened in the editor: its face was measured on the photo before that.
   *
   * At most `STUDIO_YEARS_MAX_CANDIDATES` come back: the largest well-rated face of each month first, then
   * each month's second, and so on; within a round the best of each year comes first. So the cap thins
   * every year evenly and never drops a whole year (short of 500 years), the newest included.
   */
  async getYearsCandidates(
    personGroupId: string,
    viewerId: string,
    options: HiddenContentQueryOptions = {},
  ): Promise<StudioYearsCandidate[]> {
    const faceHeight = sql<number>`(asset_face."boundingBoxY2" - asset_face."boundingBoxY1")::double precision / asset_face."imageHeight"`;
    const ranked = this.db
      .selectFrom('asset_face')
      .innerJoin('asset', 'asset.id', 'asset_face.assetId')
      .leftJoin('asset_best_photo_score', 'asset_best_photo_score.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.originalFileName',
        'asset_face.imageWidth',
        'asset_face.imageHeight',
        'asset_face.boundingBoxX1',
        'asset_face.boundingBoxY1',
        'asset_face.boundingBoxX2',
        'asset_face.boundingBoxY2',
        'asset_face.eyesOpen',
        'asset_face.eyeSharpness',
        'asset_best_photo_score.score',
        sql<string>`to_char(asset."localDateTime" at time zone 'UTC', 'YYYY-MM-DD')`.as('day'),
        sql<number>`row_number() over (
          partition by date_trunc('month', asset."localDateTime" at time zone 'UTC')
          order by ${faceHeight} * coalesce(asset_best_photo_score.score, 0.5) desc, asset.id
        )`.as('monthRank'),
        sql<number>`row_number() over (
          partition by date_trunc('year', asset."localDateTime" at time zone 'UTC')
          order by ${faceHeight} * coalesce(asset_best_photo_score.score, 0.5) desc, asset.id
        )`.as('yearRank'),
      ])
      .where('asset_face.personGroupId', '=', personGroupId)
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .where('asset_face.imageWidth', '>', 0)
      .where('asset_face.imageHeight', '>', 0)
      .where(
        sql<boolean>`(asset_face."boundingBoxY2" - asset_face."boundingBoxY1") >= ${STUDIO_YEARS_MIN_FACE}::double precision * least(asset_face."imageWidth", asset_face."imageHeight")`,
      )
      .where('asset.ownerId', '=', viewerId)
      .where('asset.isOffline', '=', false)
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(isNotLocked('asset'))
      .where(sql<boolean>`not ${hiddenByOwnerRules('asset')}`)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('asset_edit')
              .select('asset_edit.id')
              .whereRef('asset_edit.assetId', '=', 'asset.id')
              .where('asset_edit.action', 'in', [
                AssetEditAction.Crop,
                AssetEditAction.Rotate,
                AssetEditAction.Mirror,
                AssetEditAction.Straighten,
              ]),
          ),
        ),
      );
    const rows = await this.db
      .selectFrom(withHiddenContentFilter(ranked, options).as('candidate'))
      .selectAll()
      .orderBy('candidate.monthRank', 'asc')
      .orderBy('candidate.yearRank', 'asc')
      .orderBy('candidate.day', 'asc')
      .limit(STUDIO_YEARS_MAX_CANDIDATES)
      .execute();
    return rows.map((row) => ({
      assetId: row.id,
      fileName: row.originalFileName,
      day: row.day,
      face: faceShare(row),
      aspect: row.imageWidth / row.imageHeight,
      bestScore: row.score === null ? null : Number(row.score),
      eyesOpen: row.eyesOpen === null ? null : Number(row.eyesOpen),
      eyeSharpness: row.eyeSharpness === null ? null : Number(row.eyeSharpness),
    }));
  }

  /**
   * Songs for a movie: the owner's audio files, then their videos long enough to lend their
   * soundtrack, newest first, optionally matching `query` in the file name.
   */
  async listSongs(ownerId: string, options: { query?: string; limit: number }): Promise<StudioMovieSong[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.type', 'asset.originalFileName', 'asset.originalPath', 'asset.duration'])
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.status', '=', AssetStatus.Active)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where(isNotLocked('asset'))
      .where((eb) =>
        eb.or([
          eb('asset.type', '=', AssetType.Audio),
          eb.and([
            eb('asset.type', '=', AssetType.Video),
            eb('asset.duration', '>=', STUDIO_MOVIE_MIN_SONG_SECONDS * 1000),
          ]),
        ]),
      )
      .$if(!!options.query, (qb) =>
        qb.where('asset.originalFileName', 'ilike', `%${options.query!.replaceAll(/[%_\\]/g, String.raw`\$&`)}%`),
      )
      .orderBy(sql`case when asset.type = ${AssetType.Audio} then 0 else 1 end`)
      .orderBy('asset.fileCreatedAt', 'desc')
      .limit(options.limit)
      .execute();
    return rows
      .map((row) => ({
        id: row.id,
        type: row.type,
        name: nameOf(row.originalFileName),
        durationSeconds: seconds(row.duration) ?? 0,
        originalPath: row.originalPath,
      }))
      .filter((song) => song.durationSeconds > 0);
  }

  /** One of the owner's songs (an audio file or a video), or undefined. */
  async getSong(ownerId: string, id: string): Promise<StudioMovieSong | undefined> {
    const [song] = (await this.listSongsById(ownerId, [id])) ?? [];
    return song;
  }

  private async listSongsById(ownerId: string, ids: string[]): Promise<StudioMovieSong[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.type', 'asset.originalFileName', 'asset.originalPath', 'asset.duration'])
      .where('asset.id', 'in', ids)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.type', 'in', [AssetType.Audio, AssetType.Video])
      .where(isNotLocked('asset'))
      .execute();
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      name: nameOf(row.originalFileName),
      durationSeconds: seconds(row.duration) ?? 0,
      originalPath: row.originalPath,
    }));
  }

  /**
   * The first `maxSeconds` of the first audio stream of `input`, as mono float samples at the beat
   * finder's rate (`STUDIO_MOVIE_BEAT_SAMPLE_RATE`).
   */
  async decodeForBeats(input: string, maxSeconds: number, signal: AbortSignal): Promise<Float32Array> {
    const output = await this.ffmpeg(
      [
        '-i',
        input,
        '-t',
        String(maxSeconds),
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-ac',
        '1',
        '-ar',
        String(STUDIO_MOVIE_BEAT_SAMPLE_RATE),
        '-f',
        'f32le',
        'pipe:1',
      ],
      signal,
      Math.ceil(maxSeconds + 5) * STUDIO_MOVIE_BEAT_SAMPLE_RATE * 4,
    );
    return new Float32Array(output.buffer, output.byteOffset, Math.floor(output.byteLength / 4));
  }

  /**
   * The movie's music as an AAC `.m4a` (48 kHz stereo): the first audio stream of `input`, cut to its
   * first `maxSeconds`. Pictures, subtitles and metadata are dropped.
   */
  async encodeMusic(input: string, output: string, maxSeconds: number, signal: AbortSignal): Promise<void> {
    await this.ffmpeg(
      [
        '-i',
        input,
        '-t',
        String(maxSeconds),
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-map_metadata',
        '-1',
        '-ac',
        '2',
        '-ar',
        '48000',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-f',
        'ipod',
        '-y',
        output,
      ],
      signal,
      1024 * 1024,
    );
  }

  /** The length of the first audio stream of a file, in seconds, or null when it has none. */
  async probeAudioSeconds(input: string, signal: AbortSignal): Promise<number | null> {
    signal.throwIfAborted();
    const { stdout } = await promisify(execFile)(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=duration:format=format_name,duration',
        '-of',
        'json',
        input,
      ],
      { maxBuffer: 1024 * 1024, signal },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ duration?: string }>;
      format?: { format_name?: string; duration?: string };
    };
    assertSafeMediaFormat(parsed.format?.format_name);
    if (!parsed.streams?.length) {
      return null;
    }
    const value = Number(parsed.streams[0].duration ?? parsed.format?.duration);
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  private async ffmpeg(args: string[], signal: AbortSignal, maxBuffer: number): Promise<Buffer> {
    signal.throwIfAborted();
    const run = promisify(execFile)(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', ...args],
      { maxBuffer, encoding: 'buffer' },
    );
    const closed = new Promise<void>((resolve) => run.child.once('close', () => resolve()));
    const lifetime = superviseMediaProcess(run.child, { signal });
    try {
      const { stdout } = await run;
      return stdout;
    } catch (error) {
      throw lifetime.error() ?? error;
    } finally {
      await closed;
    }
  }
}
