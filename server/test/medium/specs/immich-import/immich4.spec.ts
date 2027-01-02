import { randomUUID } from 'node:crypto';
import { assertImmichImportActivated } from 'src/immich-import/state.js';
import { PostgresImportFixture } from 'test/medium/specs/immich-import/postgres-transport.fixture.js';

// FL-2556. Immich 4.0 on real PostgreSQL: the 3.2 catalog with the column changes its migrations and startup make.
describe('offline import of Immich 4', () => {
  let fixture: PostgresImportFixture | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  }, 30_000);

  it('imports widened video columns and halfvec embeddings, and rebuilds what does not fit', async () => {
    const f = (fixture = new PostgresImportFixture('4.0.1'));
    await f.initialize();
    const broken = randomUUID();
    const vector = (size: number) => JSON.stringify([1, ...Array.from({ length: size - 1 }, () => 0)]);
    await f.mutateSource(async (db) => {
      await db.query(`ALTER TABLE public.asset_video ALTER COLUMN bitrate TYPE bigint`);
      await db.query(`ALTER TABLE public.asset_keyframe ALTER COLUMN pts TYPE bigint[],
        ALTER COLUMN "accDuration" TYPE bigint[], ALTER COLUMN "ownDuration" TYPE bigint[],
        ALTER COLUMN "totalDuration" TYPE bigint`);
      await db.query(`ALTER TABLE public.asset_video ADD "timeBaseNum" integer NOT NULL DEFAULT 1,
        ADD "isFragmented" boolean NOT NULL DEFAULT false`);
      await db.query(`ALTER TABLE public.album ADD "isPinned" boolean NOT NULL DEFAULT false`);
      await db.query(`ALTER TABLE public.smart_search ALTER COLUMN embedding TYPE halfvec(768)`);
      await db.query(`ALTER TABLE public.face_search ALTER COLUMN embedding TYPE halfvec(512)`);
      await db.query(`INSERT INTO public.kysely_migrations(name,"timestamp") VALUES
        ('1796032388298-ChangeKeyframeTimesAndVideoBitrateToBigint','2026-12-21T00:00:00Z')`);

      // 3 Gbit/s does not fit Frameleaf's integer bitrate; timestamps past 2^53 must keep every digit.
      await db.query(`UPDATE public.asset_video SET bitrate=3000000000`);
      await db.query(`UPDATE public.asset_keyframe SET pts=ARRAY[-5,9007199254740993]::bigint[],
        "accDuration"=ARRAY[1000,9007199254740993]::bigint[], "totalDuration"=9007199254740993`);
      // A second video whose packet duration is not a real one.
      await db.query(
        String.raw`INSERT INTO public.asset(id,"ownerId",type,"originalPath","originalFileName",checksum,"checksumAlgorithm",
          "fileCreatedAt","fileModifiedAt","localDateTime")
        SELECT $1,"ownerId",'VIDEO',"originalPath",'broken.mkv','\x01',"checksumAlgorithm","fileCreatedAt",
          "fileModifiedAt","localDateTime" FROM public.asset`,
        [broken],
      );
      await db.query(
        `INSERT INTO public.asset_keyframe SELECT $1,pts,"accDuration",ARRAY[1000,4294967296]::bigint[],"totalDuration",
          "packetCount","outputFrames" FROM public.asset_keyframe`,
        [broken],
      );
      await db.query(`INSERT INTO public.smart_search("assetId",embedding) VALUES ($1,$2::text::halfvec)`, [
        f.asset,
        vector(768),
      ]);
    });

    const importer = f.importer();
    const report = await importer.preflight();
    expect(report.embeddings).toEqual([
      expect.objectContaining({ table: 'smart_search', sourceDimensions: 768, action: 'regenerate' }),
      expect.objectContaining({ table: 'face_search', sourceDimensions: 512, action: 'regenerate' }),
    ]);
    await importer.run();
    await importer.verify(async () => {
      // Dispatcher acknowledgement stand-in, as in the transport suite.
      await f.destination.db.query('UPDATE public.frameleaf_immich_import_work SET dispatched_at=now()');
    });
    const db = f.destination.db;
    await expect(assertImmichImportActivated(db)).resolves.toBeUndefined();

    expect(await db.query('SELECT "assetId",bitrate,"timeBase" FROM public.asset_video')).toEqual([
      { assetId: f.asset, bitrate: 0, timeBase: 15_360 },
    ]);
    expect(
      await db.query(`SELECT "assetId",pts::text[],"accDuration"::text[],"ownDuration","totalDuration"::text
        FROM public.asset_keyframe`),
    ).toEqual([
      {
        assetId: f.asset,
        pts: ['-5', '9007199254740993'],
        accDuration: ['1000', '9007199254740993'],
        ownDuration: [1000, 1000],
        totalDuration: '9007199254740993',
      },
    ]);
    // No vector crosses; both assets are read and searched again.
    expect(await db.query('SELECT 1 FROM public.smart_search')).toEqual([]);
    expect(
      await db.query(`SELECT kind,count(*)::int AS count FROM public.frameleaf_immich_import_work
        WHERE kind IN ('metadata','smart-search') GROUP BY kind ORDER BY kind`),
    ).toEqual([
      { kind: 'metadata', count: 2 },
      { kind: 'smart-search', count: 2 },
    ]);
  }, 120_000);
});
