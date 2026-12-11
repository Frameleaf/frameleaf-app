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
        sourceFingerprint: 'x',
        durationMs: 1000,
      });
      expect(result).toEqual({ since, renamed: [] });
      expect(queries.some(({ sql }) => sql.startsWith('delete'))).toBe(false);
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
      const deletes = queries.filter(({ sql }) => sql.startsWith('delete'));
      expect(deletes.map(({ sql }) => sql)).toEqual([
        'delete from "video_chapter" where "assetId" = $1::uuid and "id" < $2',
        'delete from "video_face" where "assetId" = $1::uuid and "id" < $2',
        'delete from "video_chapter" where "assetId" = $1::uuid and "id" >= $2',
        'delete from "video_face" where "assetId" = $1::uuid and "id" >= $2',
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
