import { VideoUnderstandingRepository } from 'src/repositories/video-understanding.repository.js';
import { uuidV7Floor } from 'src/utils/video-understanding.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const assetId = '00000000-0000-4000-a000-000000000001';
const readAt = new Date('2026-12-10T12:00:00.123Z');
const since = uuidV7Floor(readAt);

describe(VideoUnderstandingRepository.name, () => {
  it('keeps what an earlier read wrote when a read starts, and returns where the new rows begin', async () => {
    const { db, queries } = scriptedKysely(({ sql }) =>
      sql.startsWith('insert into "video_understanding"') ? { rows: [{ readAt }] } : {},
    );
    try {
      const result = await new VideoUnderstandingRepository(db).startRead(assetId, {
        durationMs: 1000,
        version: '1:cdf',
      });
      expect(result).toEqual({ since, renamed: [] });
      expect(queries.some(({ sql }) => sql.startsWith('delete'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('clears what a read that never ended left behind before reading again', async () => {
    const { db, queries } = scriptedKysely(({ sql }) =>
      sql.startsWith('insert into "video_understanding"') || sql.startsWith('select "readAt"')
        ? { rows: [{ readAt }] }
        : {},
    );
    try {
      await new VideoUnderstandingRepository(db).startRead(assetId, { durationMs: 1000, version: '1:cdf' });
      const deletes = queries.filter(({ sql }) => sql.startsWith('delete'));
      expect(deletes.map(({ sql, parameters }) => [sql, parameters[1]])).toEqual([
        ['delete from "video_chapter" where "assetId" = $1::uuid and "id" >= $2', since],
        ['delete from "video_face" where "assetId" = $1::uuid and "id" >= $2', since],
      ]);
    } finally {
      await db.destroy();
    }
  });

  it('removes the earlier rows only when a read finishes, and only its own rows when one fails', async () => {
    const { db, queries } = scriptedKysely();
    try {
      const sut = new VideoUnderstandingRepository(db);
      await sut.finishRead(assetId, since, { state: 'ready' });
      await sut.dropRead(assetId, since, { state: 'failed' });
      // a part that is switched off keeps what was found (and named) before
      await sut.finishRead(assetId, since, { state: 'ready' }, { chapters: false, faces: true });
      const deletes = queries.filter(({ sql }) => sql.startsWith('delete'));
      expect(deletes.map(({ sql }) => sql)).toEqual([
        'delete from "video_chapter" where "assetId" = $1::uuid and "id" < $2',
        'delete from "video_face" where "assetId" = $1::uuid and "id" < $2',
        'delete from "video_chapter" where "assetId" = $1::uuid and "id" >= $2',
        'delete from "video_face" where "assetId" = $1::uuid and "id" >= $2',
        'delete from "video_chapter" where "assetId" = $1::uuid and "id" < $2',
      ]);
      expect(deletes.every(({ parameters }) => parameters[1] === since)).toBe(true);
    } finally {
      await db.destroy();
    }
  });

  it('reads each scene’s file name, date and place in the search query itself', async () => {
    const { db, queries } = scriptedKysely();
    try {
      await new VideoUnderstandingRepository(db).searchScenes({ ownerId: assetId }, 'lake', 24);
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain('left join "asset_exif" on "asset_exif"."assetId" = "asset"."id"');
      expect(queries[0].sql).toContain('"asset"."originalFileName", "asset"."fileCreatedAt", "asset_exif"."city"');
    } finally {
      await db.destroy();
    }
  });

  it('notes a change for the timelines when a face is matched to someone', async () => {
    const { db, queries } = scriptedKysely();
    try {
      const sut = new VideoUnderstandingRepository(db);
      const noted = () => queries.filter(({ sql }) => sql.includes('insert into timeline_change')).length;
      await sut.insertFaces([{ assetId, personGroupId: null } as never]);
      expect(noted()).toBe(0);
      await sut.insertFaces([{ assetId, personGroupId: assetId } as never]);
      expect(noted()).toBe(1);
      await sut.matchUnmatchedBatch(assetId, assetId, '[1,0]', 0.5, 500);
      expect(noted()).toBe(2);
    } finally {
      await db.destroy();
    }
  });

  it('queues a video read without a part that is wanted now', async () => {
    const { db } = scriptedKysely();
    try {
      const { parameters } = new VideoUnderstandingRepository(db)
        .selectionForQueueAll(false, { chapters: true, captions: false, faces: true })
        .compile();
      expect(parameters).toEqual(expect.arrayContaining(['1:%%', '1:%c%', '1:%f%']));
      expect(parameters).not.toContain('1:%d%');
    } finally {
      await db.destroy();
    }
  });

  it('queues a video being read again only when its read stopped writing long ago', async () => {
    const { db } = scriptedKysely();
    try {
      const { sql } = new VideoUnderstandingRepository(db).selectionForQueueAll().compile();
      expect(sql).toContain(`"video_understanding"."updatedAt" < now() - interval '2 hours'`);
      expect(sql).not.toMatch(/"state" in \(/);
    } finally {
      await db.destroy();
    }
  });
});
