import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AssetStatus, AssetType, AssetVisibility, VideoUnderstandingState } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import {
  VideoChapterTable,
  VideoFaceTable,
  VideoUnderstandingTable,
  VideoUnderstandingTables,
} from 'src/schema/tables/video-understanding.table.js';
import { anyUuid, asUuid, withHiddenContentFilter } from 'src/utils/database.js';
import { notLockedOrOwnedBy } from 'src/utils/locked.js';
import { VIDEO_UNDERSTANDING_VERSION } from 'src/utils/video-understanding.js';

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

/** States that count as read: the video is not waiting for Frameleaf any more. */
const DONE_STATES = [VideoUnderstandingState.Ready, VideoUnderstandingState.Short, VideoUnderstandingState.Failed];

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
   * Starts a read: what an earlier read wrote is removed, so a re-run never doubles anything. Returns the
   * renamed chapters, so their titles can be carried over to the new ones.
   */
  startRead(
    assetId: string,
    state: { sourceFingerprint: string; durationMs: number },
  ): Promise<Array<Pick<VideoChapter, 'startMs' | 'endMs'> & { title: string }>> {
    return this.db.transaction().execute(async (trx) => {
      const renamed = await trx
        .selectFrom('video_chapter')
        .select(['startMs', 'endMs', 'title'])
        .where('assetId', '=', asUuid(assetId))
        .where('title', 'is not', null)
        .execute();
      await trx.deleteFrom('video_chapter').where('assetId', '=', asUuid(assetId)).execute();
      await trx.deleteFrom('video_face').where('assetId', '=', asUuid(assetId)).execute();
      const values = {
        state: VideoUnderstandingState.Reading,
        progress: 0,
        readUpToMs: 0,
        durationMs: state.durationMs,
        sourceFingerprint: state.sourceFingerprint,
        version: VIDEO_UNDERSTANDING_VERSION,
        failureReason: null,
      };
      await trx
        .insertInto('video_understanding')
        .values({ assetId, ...values })
        .onConflict((oc) => oc.column('assetId').doUpdateSet({ ...values, updatedAt: sql`now()` }))
        .execute();
      return renamed.map((row) => ({ ...row, title: row.title! }));
    });
  }

  async insertChapter(chapter: Insertable<VideoChapterTable>): Promise<void> {
    await this.db.insertInto('video_chapter').values(chapter).execute();
  }

  async insertFaces(faces: VideoFaceInsert[]): Promise<void> {
    if (faces.length > 0) {
      await this.db.insertInto('video_face').values(faces).execute();
    }
  }

  getChapters(assetId: string): Promise<VideoChapter[]> {
    return this.db
      .selectFrom('video_chapter')
      .selectAll()
      .where('assetId', '=', asUuid(assetId))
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

  getFaces(assetIds: string[]): Promise<VideoFace[]> {
    if (assetIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('video_face')
      .select(['id', 'assetId', 'timestampMs', 'personGroupId', 'clusterKey'])
      .where('assetId', '=', anyUuid(assetIds))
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

  /** Names an unknown face for the whole video. */
  async assignCluster(assetId: string, clusterKey: string, personGroupId: string): Promise<number> {
    const result = await this.db
      .updateTable('video_face')
      .set({ personGroupId, matchedAt: sql`now()` })
      .where('assetId', '=', asUuid(assetId))
      .where('clusterKey', '=', clusterKey)
      .where('personGroupId', 'is', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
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
      .orderBy('startMs')
      .execute();
    for (const { assetId, frameMs } of rows) {
      frames.set(assetId, [...(frames.get(assetId) ?? []), { frameMs }]);
    }
    return frames;
  }

  /**
   * After naming: the owner's other faces in videos that nobody matched yet, near any face of the named
   * cluster, become that person too.
   */
  async rematchUnmatched(
    ownerId: string,
    named: { assetId: string; clusterKey: string; personGroupId: string },
    maxDistance: number,
  ): Promise<number> {
    const result = await sql`
      update video_face vf set "personGroupId" = ${named.personGroupId}::uuid, "matchedAt" = now()
      from asset a
      where a.id = vf."assetId"
        and a."ownerId" = ${ownerId}::uuid
        and a."deletedAt" is null
        and vf."personGroupId" is null
        and exists (
          select 1 from video_face c
          where c."assetId" = ${named.assetId}::uuid
            and c."clusterKey" = ${named.clusterKey}
            and (c.embedding <=> vf.embedding) <= ${maxDistance}
        )`.execute(this.db);
    return Number(result.numAffectedRows ?? 0);
  }

  hasCluster(assetId: string, clusterKey: string): Promise<boolean> {
    return this.db
      .selectFrom('video_face')
      .select('id')
      .where('assetId', '=', asUuid(assetId))
      .where('clusterKey', '=', clusterKey)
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
        .select(['asset.id', 'asset.duration', 'asset.fileCreatedAt', 'asset_exif.city'])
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
      .select([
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

  /** Videos still to be read: never read, interrupted, read by older rules, or stopped by an unreachable model. */
  selectionForQueueAll(force?: boolean) {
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
            eb('video_understanding.version', 'is distinct from', VIDEO_UNDERSTANDING_VERSION),
            eb('video_understanding.state', 'in', [VideoUnderstandingState.Waiting, VideoUnderstandingState.Reading]),
            eb.and([
              eb('video_understanding.state', '=', VideoUnderstandingState.Failed),
              eb('video_understanding.failureReason', '=', 'model-error'),
            ]),
          ]),
        ),
      );
  }
}
