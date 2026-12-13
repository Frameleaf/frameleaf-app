import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AssetStatus, AssetType, AssetVisibility, LibraryScope, VideoUnderstandingState } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import {
  VideoChapterTable,
  VideoFaceTable,
  VideoUnderstandingTable,
  VideoUnderstandingTables,
} from 'src/schema/tables/video-understanding.table.js';
import { anyUuid, asUuid, noteTimelineChange, withHiddenContentFilter } from 'src/utils/database.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { notLockedOrOwnedBy } from 'src/utils/locked.js';
import { ReadCoverage, readVersionPatterns, uuidV7Floor } from 'src/utils/video-understanding.js';

/**
 * FL-1022 / FL-1044: typed on their own. ponytail: kept out of `DB`, because one more table there takes the
 * server over TypeScript's union limit (TS2590); move them into `DB` once that ceiling is dealt with.
 */
type VideoUnderstandingDB = Pick<DB, 'asset' | 'asset_exif' | 'person' | 'user'> & VideoUnderstandingTables;

export type VideoUnderstandingRow = Selectable<VideoUnderstandingTable>;
export type VideoChapter = Selectable<VideoChapterTable>;
export type VideoFace = Pick<
  Selectable<VideoFaceTable>,
  'id' | 'assetId' | 'timestampMs' | 'personGroupId' | 'clusterKey'
>;
export type VideoFaceInsert = Insertable<VideoFaceTable>;

/** Whose library a list reads, and what the session may see of it (as moment search scopes it). */
export type VideoUnderstandingScope = {
  ownerId: string;
  /** The same owner, only when their session is unlocked; otherwise Locked videos are left out. */
  lockedOwnerId?: string;
  privacy?: HiddenContentQueryOptions;
};

type StatePatch = Partial<Omit<Insertable<VideoUnderstandingTable>, 'assetId' | 'updatedAt'>>;

/** States that count as read: the video is not waiting for Frameleaf any more. */
const DONE_STATES = [VideoUnderstandingState.Ready, VideoUnderstandingState.Short, VideoUnderstandingState.Failed];

/** A face the video's owner has nobody for: never matched, or matched to someone who is not theirs any more. */
const unnamedFace = sql<boolean>`(video_face."personGroupId" is null or not exists (
    select 1 from person
    inner join asset on asset."ownerId" = person."ownerId"
    where asset.id = video_face."assetId" and person."personGroupId" = video_face."personGroupId"
  ))`;

/** Lists show an earlier read's chapters until the read under way finishes, never both. */
const settledChapter = sql<boolean>`not exists (
    select 1 from video_understanding reading
    where reading."assetId" = video_chapter."assetId"
      and reading.state = ${sql.lit(VideoUnderstandingState.Reading)}
      and video_chapter."createdAt" >= reading."readAt"
      and exists (
        select 1 from video_chapter earlier
        where earlier."assetId" = reading."assetId" and earlier."createdAt" < reading."readAt"
      )
  )`;

const NOTHING_WANTED: ReadCoverage = { chapters: false, captions: false, faces: false };

@Injectable()
export class VideoUnderstandingRepository {
  private db: Kysely<VideoUnderstandingDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db as unknown as Kysely<VideoUnderstandingDB>;
  }

  getState(assetId: string): Promise<VideoUnderstandingRow | undefined> {
    return this.db
      .selectFrom('video_understanding')
      .selectAll()
      .where('assetId', '=', asUuid(assetId))
      .executeTakeFirst();
  }

  async setState(
    assetId: string,
    patch: Partial<Omit<Insertable<VideoUnderstandingTable>, 'assetId' | 'updatedAt'>>,
  ): Promise<void> {
    await this.db
      .insertInto('video_understanding')
      .values({ assetId, ...patch })
      .onConflict((oc) => oc.column('assetId').doUpdateSet({ ...patch, updatedAt: sql`now()` }))
      .execute();
  }

  /**
   * Starts a read. What an earlier read wrote stays until this one finishes (`finishRead`), so a failed or
   * interrupted read loses no rename and no naming. Rows of this read are told apart by their v7 ids: every
   * row at or after `since` (from the read's start, kept in `readAt` while reading) belongs to it. What a read
   * that never ended (its server stopped) left behind goes first. The original's fingerprint is saved only when
   * a read finishes, so what is kept is never taken for a replaced file's.
   */
  startRead(
    assetId: string,
    state: { durationMs: number; version: string },
  ): Promise<{ since: string; renamed: Array<Pick<VideoChapter, 'startMs' | 'endMs'> & { title: string }> }> {
    return this.db.transaction().execute(async (trx) => {
      const unfinished = await trx
        .selectFrom('video_understanding')
        .select('readAt')
        .where('assetId', '=', asUuid(assetId))
        .where('state', '=', VideoUnderstandingState.Reading)
        .forUpdate()
        .executeTakeFirst();
      if (unfinished?.readAt) {
        const left = uuidV7Floor(unfinished.readAt);
        await trx.deleteFrom('video_chapter').where('assetId', '=', asUuid(assetId)).where('id', '>=', left).execute();
        await trx.deleteFrom('video_face').where('assetId', '=', asUuid(assetId)).where('id', '>=', left).execute();
        await noteTimelineChange.execute(trx);
      }
      const renamed = await trx
        .selectFrom('video_chapter')
        .select(['startMs', 'endMs', 'title'])
        .where('assetId', '=', asUuid(assetId))
        .where('title', 'is not', null)
        .execute();
      const values = {
        state: VideoUnderstandingState.Reading,
        progress: 0,
        readUpToMs: 0,
        durationMs: state.durationMs,
        version: state.version,
        failureReason: null,
        readAt: sql<Date>`now()`,
      };
      const { readAt } = await trx
        .insertInto('video_understanding')
        .values({ assetId, ...values })
        .onConflict((oc) => oc.column('assetId').doUpdateSet({ ...values, updatedAt: sql`now()` }))
        .returning('readAt')
        .executeTakeFirstOrThrow();
      return { since: uuidV7Floor(readAt!), renamed: renamed.map((row) => ({ ...row, title: row.title! })) };
    });
  }

  /**
   * A read that finished: what earlier reads wrote goes, in the same transaction as the new state. `keep` names
   * what this read did not look for (that part is switched off), so the names and titles given before stay.
   */
  finishRead(
    assetId: string,
    since: string,
    patch: StatePatch,
    keep?: { chapters: boolean; faces: boolean },
  ): Promise<void> {
    return this.replaceRows(assetId, '<', since, patch, keep);
  }

  /** A read that failed or stopped: what it wrote goes, what earlier reads wrote stays. */
  dropRead(assetId: string, since: string, patch: StatePatch): Promise<void> {
    return this.replaceRows(assetId, '>=', since, patch);
  }

  private replaceRows(
    assetId: string,
    op: '<' | '>=',
    since: string,
    patch: StatePatch,
    keep?: { chapters: boolean; faces: boolean },
  ): Promise<void> {
    return this.db.transaction().execute(async (trx) => {
      if (!keep?.chapters) {
        await trx.deleteFrom('video_chapter').where('assetId', '=', asUuid(assetId)).where('id', op, since).execute();
      }
      if (!keep?.faces) {
        await trx.deleteFrom('video_face').where('assetId', '=', asUuid(assetId)).where('id', op, since).execute();
        await noteTimelineChange.execute(trx);
      }
      await trx
        .updateTable('video_understanding')
        .set({ ...patch, updatedAt: sql`now()` })
        .where('assetId', '=', asUuid(assetId))
        .execute();
    });
  }

  /** The person an earlier read (or the owner, naming it) gave the nearest face of this video, if near enough. */
  async getEarlierPerson(
    assetId: string,
    since: string,
    embedding: string,
    maxDistance: number,
  ): Promise<string | undefined> {
    const { rows } = await sql<{ personGroupId: string }>`
      select vf."personGroupId" from video_face vf
      where vf."assetId" = ${asUuid(assetId)} and vf.id < ${since}::uuid and vf."personGroupId" is not null
        and (vf.embedding <=> ${embedding}::vector) <= ${maxDistance}
      order by vf.embedding <=> ${embedding}::vector
      limit 1`.execute(this.db);
    return rows[0]?.personGroupId;
  }

  async insertChapter(chapter: Insertable<VideoChapterTable>): Promise<void> {
    await this.db.insertInto('video_chapter').values(chapter).execute();
  }

  async insertFaces(faces: VideoFaceInsert[]): Promise<void> {
    if (faces.length === 0) {
      return;
    }
    await this.db.transaction().execute(async (trx) => {
      await trx.insertInto('video_face').values(faces).execute();
      if (faces.some(({ personGroupId }) => personGroupId)) {
        await noteTimelineChange.execute(trx);
      }
    });
  }

  /** `since`: only the rows of the read under way. */
  getChapters(assetId: string, since?: string): Promise<VideoChapter[]> {
    return this.db
      .selectFrom('video_chapter')
      .selectAll()
      .where('assetId', '=', asUuid(assetId))
      .$if(!!since, (qb) => qb.where('id', '>=', since!))
      .orderBy('startMs')
      .execute();
  }

  getChapter(assetId: string, chapterId: string): Promise<VideoChapter | undefined> {
    return this.db
      .selectFrom('video_chapter')
      .selectAll()
      .where('assetId', '=', asUuid(assetId))
      .where('id', '=', asUuid(chapterId))
      .executeTakeFirst();
  }

  renameChapter(assetId: string, chapterId: string, title: string | null): Promise<VideoChapter | undefined> {
    return this.db
      .updateTable('video_chapter')
      .set({ title })
      .where('assetId', '=', asUuid(assetId))
      .where('id', '=', asUuid(chapterId))
      .returningAll()
      .executeTakeFirst();
  }

  getFaces(assetIds: string[], since?: string): Promise<VideoFace[]> {
    if (assetIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('video_face')
      .select(['id', 'assetId', 'timestampMs', 'personGroupId', 'clusterKey'])
      .where('assetId', '=', anyUuid(assetIds))
      .$if(!!since, (qb) => qb.where('id', '>=', since!))
      .orderBy('timestampMs')
      .execute();
  }

  /** The viewer's own people among these groups: names come only from the viewer's own person rows. */
  async getPeople(viewerId: string, personGroupIds: string[]) {
    if (personGroupIds.length === 0) {
      return [];
    }
    return this.db
      .selectFrom('person')
      .select(['personGroupId', 'name', 'isHidden'])
      .where('ownerId', '=', asUuid(viewerId))
      .where('personGroupId', '=', anyUuid(personGroupIds))
      .execute();
  }

  async getClusterGroupId(ownerId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('user')
      .select('clusterGroupId')
      .where('id', '=', asUuid(ownerId))
      .executeTakeFirst();
    return row?.clusterGroupId;
  }

  getAsset(assetId: string) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'type', 'duration'])
      .where('id', '=', asUuid(assetId))
      .executeTakeFirst();
  }

  /** Names an unknown face for the whole video; 0 when there was no such face left to name. */
  assignCluster(assetId: string, clusterKey: string, personGroupId: string, since?: string): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const result = await trx
        .updateTable('video_face')
        .set({ personGroupId, matchedAt: sql`now()` })
        .where('assetId', '=', asUuid(assetId))
        .where('clusterKey', '=', clusterKey)
        .$if(!!since, (qb) => qb.where('id', '>=', since!))
        .where(unnamedFace)
        .executeTakeFirst();
      await noteTimelineChange.execute(trx);
      return Number(result.numUpdatedRows);
    });
  }

  /** The chapter frame times of each video, where its faces were looked for. */
  async getChapterFrames(assetIds: string[]): Promise<Map<string, Array<Pick<VideoChapter, 'frameMs'>>>> {
    const frames = new Map<string, Array<Pick<VideoChapter, 'frameMs'>>>();
    if (assetIds.length === 0) {
      return frames;
    }
    const rows = await this.db
      .selectFrom('video_chapter')
      .select(['assetId', 'frameMs'])
      .where('assetId', '=', anyUuid(assetIds))
      .where(settledChapter)
      .orderBy('startMs')
      .execute();
    for (const { assetId, frameMs } of rows) {
      frames.set(assetId, [...(frames.get(assetId) ?? []), { frameMs }]);
    }
    return frames;
  }

  /** The face vectors of one person in one video, to match the owner's other videos against. */
  async getPersonEmbeddings(assetId: string, personGroupId: string): Promise<string[]> {
    const { rows } = await sql<{ embedding: string }>`
      select embedding::text as embedding from video_face
      where "assetId" = ${asUuid(assetId)} and "personGroupId" = ${asUuid(personGroupId)}`.execute(this.db);
    return rows.map(({ embedding }) => embedding);
  }

  /** The centre of a person's faces in the owner's photos, read from 500 of them, or undefined without any. */
  async getPhotoCentre(ownerId: string, personGroupId: string): Promise<string | undefined> {
    const { rows } = await sql<{ centre: string | null }>`
      select avg(sample.embedding)::text as centre from (
        select face_search.embedding from asset_face
        inner join asset on asset.id = asset_face."assetId"
        inner join face_search on face_search."faceId" = asset_face.id
        where asset."ownerId" = ${asUuid(ownerId)}
          and asset_face."personGroupId" = ${asUuid(personGroupId)}
          and asset_face."deletedAt" is null
          and asset_face."isVisible" is true
        order by asset_face.id
        limit 500
      ) as sample`.execute(this.db);
    return rows[0]?.centre ?? undefined;
  }

  /**
   * One batch of the owner's faces in videos that nobody matched yet, near `centroid`, become that person.
   * Returns the video of each face matched.
   * ponytail: each batch scans the owner's unmatched video faces (video_face has no vector index); add an HNSW
   * index when libraries outgrow it.
   */
  async matchUnmatchedBatch(
    ownerId: string,
    personGroupId: string,
    centroid: string,
    maxDistance: number,
    batchSize: number,
  ): Promise<string[]> {
    const { rows } = await sql<{ assetId: string }>`
      with noted as (${noteTimelineChange})
      update video_face set "personGroupId" = ${asUuid(personGroupId)}, "matchedAt" = now()
      where id in (
        select vf.id from video_face vf
        inner join asset a on a.id = vf."assetId"
        where a."ownerId" = ${asUuid(ownerId)}
          and a."deletedAt" is null
          and vf."personGroupId" is null
          and (vf.embedding <=> ${centroid}::vector) <= ${maxDistance}
        limit ${batchSize}
      )
      returning "assetId"`.execute(this.db);
    return rows.map(({ assetId }) => assetId);
  }

  /** Whether the video has such a face that still needs a name. */
  hasCluster(assetId: string, clusterKey: string, since?: string): Promise<boolean> {
    return this.db
      .selectFrom('video_face')
      .select('id')
      .where('assetId', '=', asUuid(assetId))
      .where('clusterKey', '=', clusterKey)
      .$if(!!since, (qb) => qb.where('id', '>=', since!))
      .where(unnamedFace)
      .limit(1)
      .executeTakeFirst()
      .then(Boolean);
  }

  private eligibleVideos(scope: VideoUnderstandingScope) {
    return this.db
      .selectFrom('asset')
      .where('asset.ownerId', '=', asUuid(scope.ownerId))
      .where('asset.type', '=', sql.lit(AssetType.Video))
      .where('asset.status', '=', sql.lit(AssetStatus.Active))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where(notLockedOrOwnedBy(scope.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, scope.privacy));
  }

  /** The library's videos the session may see, and how many of them are still to be read. */
  async countLibrary(scope: VideoUnderstandingScope): Promise<{ total: number; remaining: number }> {
    const row = await this.eligibleVideos(scope)
      .leftJoin('video_understanding', 'video_understanding.assetId', 'asset.id')
      .select((eb) => [
        eb.fn.countAll<string>().as('total'),
        eb.fn
          .count<string>('asset.id')
          .filterWhere((eb) =>
            eb.or([
              eb('video_understanding.state', 'is', null),
              eb('video_understanding.state', 'not in', DONE_STATES),
            ]),
          )
          .as('remaining'),
      ])
      .executeTakeFirstOrThrow();
    return { total: Number(row.total), remaining: Number(row.remaining) };
  }

  /** One page of the person's videos in the session's view of the library, newest first. */
  async getPersonVideos(scope: VideoUnderstandingScope, personGroupId: string, page: number, size: number) {
    const base = this.eligibleVideos(scope).where((eb) =>
      eb.exists(
        eb
          .selectFrom('video_face')
          .select('video_face.id')
          .whereRef('video_face.assetId', '=', 'asset.id')
          .where('video_face.personGroupId', '=', asUuid(personGroupId)),
      ),
    );
    const [items, count] = await Promise.all([
      base
        .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select(['asset.id', 'asset.originalFileName', 'asset.duration', 'asset.fileCreatedAt', 'asset_exif.city'])
        .orderBy('asset.fileCreatedAt', 'desc')
        .orderBy('asset.id', 'desc')
        .limit(size + 1)
        .offset((page - 1) * size)
        .execute(),
      base.select((eb) => eb.fn.countAll<string>().as('count')).executeTakeFirstOrThrow(),
    ]);
    return { items: items.slice(0, size), hasNextPage: items.length > size, total: Number(count.count) };
  }

  /** Chapters whose title (a rename wins over Frameleaf's) or caption has the words, best first. */
  searchScenes(scope: VideoUnderstandingScope, query: string, limit: number) {
    const pattern = `%${query.replaceAll(/[\\%_]/g, (match) => `\\${match}`)}%`;
    return this.eligibleVideos(scope)
      .innerJoin('video_chapter', 'video_chapter.assetId', 'asset.id')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.originalFileName',
        'asset.fileCreatedAt',
        'asset_exif.city',
        'video_chapter.id',
        'video_chapter.assetId',
        'video_chapter.startMs',
        'video_chapter.frameMs',
        'video_chapter.generatedTitle',
        'video_chapter.title',
        'video_chapter.caption',
      ])
      .where((eb) =>
        eb.or([
          eb(eb.fn.coalesce('video_chapter.title', 'video_chapter.generatedTitle'), 'ilike', pattern),
          eb('video_chapter.caption', 'ilike', pattern),
        ]),
      )
      .where(settledChapter)
      .orderBy(
        (eb) =>
          eb
            .case()
            .when(eb.fn.coalesce('video_chapter.title', 'video_chapter.generatedTitle'), 'ilike', pattern)
            .then(0)
            .else(1)
            .end(),
        'asc',
      )
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('video_chapter.startMs', 'asc')
      .limit(limit)
      .execute();
  }

  /**
   * Videos still to be read: never read, interrupted, read by older rules or without a part that is `wanted` now,
   * changed since they were read, or stopped by an unreachable model.
   */
  selectionForQueueAll(force?: boolean, wanted: ReadCoverage = NOTHING_WANTED) {
    return this.db
      .selectFrom('asset')
      .leftJoin('video_understanding', 'video_understanding.assetId', 'asset.id')
      .select('asset.id')
      .where('asset.type', '=', sql.lit(AssetType.Video))
      .where('asset.status', '=', sql.lit(AssetStatus.Active))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden))
      .$if(!force, (qb) =>
        qb.where((eb) =>
          eb.or([
            eb('video_understanding.assetId', 'is', null),
            eb('video_understanding.version', 'is', null),
            ...readVersionPatterns(wanted).map((pattern) => eb('video_understanding.version', 'not like', pattern)),
            // the original may have been replaced while reading videos was off; the job compares it
            sql<boolean>`asset."updatedAt" > video_understanding."readAt"`,
            eb('video_understanding.state', '=', VideoUnderstandingState.Waiting),
            // a read under way is left alone unless it stopped writing long ago (its worker went away)
            eb.and([
              eb('video_understanding.state', '=', VideoUnderstandingState.Reading),
              eb('video_understanding.updatedAt', '<', sql<Date>`now() - interval '2 hours'`),
            ]),
            eb.and([
              eb('video_understanding.state', '=', VideoUnderstandingState.Failed),
              eb('video_understanding.failureReason', '=', 'model-error'),
            ]),
          ]),
        ),
      );
  }
}
