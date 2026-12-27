import { CompiledQuery, Kysely, sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import { AssetFileType, AssetOrder, AssetOrderBy, AssetVisibility, CalendarHeatmapType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

function createAssetHarness(db: Kysely<DB> = sharedDb) {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, repo: ctx.get(AssetRepository) };
}

function buildAudioFixture(assetId: string, variant: number) {
  return {
    assetId,
    bitrate: 100_000 + variant,
    index: variant,
    profile: variant,
    codecName: `codec-${variant}`,
    // FL-102: channel metadata persisted alongside codec info.
    channels: 2 * variant,
    channelLayout: variant === 1 ? 'stereo' : '5.1',
    sampleRate: 48_000 * variant,
  };
}

function buildVideoFixture(assetId: string, variant: number) {
  return {
    assetId,
    bitrate: 200_000 + variant,
    frameCount: 300 + variant,
    timeBase: 600 + variant,
    index: variant,
    profile: variant,
    level: variant,
    colorPrimaries: variant,
    colorTransfer: variant,
    colorMatrix: variant,
    dvProfile: variant,
    dvLevel: variant,
    dvBlSignalCompatibilityId: variant,
    codecName: `vcodec-${variant}`,
    formatName: `format-${variant}`,
    formatLongName: `format long ${variant}`,
    pixelFormat: `pixfmt-${variant}`,
    sourceTimecode: null,
  };
}

function buildKeyframeFixture(assetId: string, variant: number) {
  return {
    assetId,
    pts: [variant],
    accDuration: [variant],
    ownDuration: [variant],
    totalDuration: 1000 + variant,
    packetCount: 10 + variant,
    outputFrames: 20 + variant,
  };
}

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(AssetRepository.name, () => {
  it('updates non-key columns concurrently while another transaction holds FOR KEY SHARE', async () => {
    const { ctx } = createAssetHarness();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await ctx.newExif({ assetId: asset.id, description: 'retained description' });

    await sharedDb.transaction().execute(async (fkTx) => {
      await sql`select id from asset where id = ${asset.id}::uuid for key share`.execute(fkTx);

      await sharedDb.transaction().execute(async (editTx) => {
        await sql`set local lock_timeout = '250ms'`.execute(editTx);
        const updated = await new AssetRepository(editTx).update({ id: asset.id, isFavorite: true });
        expect(updated).toEqual(expect.objectContaining({ id: asset.id, isFavorite: true }));
        expect(updated?.exifInfo).toEqual(expect.objectContaining({ description: 'retained description' }));
      });
    });
  });

  describe('getByDayOfYear', () => {
    it('returns matching anniversaries while ignoring non-existent leap days', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const byDay = new Map<string, string>();

      for (const isoDay of ['2019-02-28', '2020-02-28', '2020-02-29', '2020-03-01']) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, localDateTime: new Date(`${isoDay}T12:00:00Z`) });
        await ctx.database.insertInto('asset_job_status').values({ assetId: asset.id }).execute();
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `${asset.id}.jpg` });
        byDay.set(isoDay, asset.id);
      }

      const feb28 = await repo.getByDayOfYear([user.id], { year: 2024, month: 2, day: 28 });
      expect(feb28.map(({ year }) => year)).toEqual([2020, 2019]);

      const feb29 = await repo.getByDayOfYear([user.id], { year: 2024, month: 2, day: 29 });
      expect(feb29).toHaveLength(1);
      expect(feb29[0]).toMatchObject({
        year: 2020,
        assets: [expect.objectContaining({ id: byDay.get('2020-02-29') })],
      });
    });

    it('excludes camera clock reset dates unless dateTimeOriginal is locked (FL-1410)', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();

      const seedPhoto = async (isoDay: string, locked = false) => {
        const timestamp = new Date(`${isoDay}T12:00:00Z`);
        const { asset } = await ctx.newAsset({ ownerId: user.id, localDateTime: timestamp, fileCreatedAt: timestamp });
        await ctx.database.insertInto('asset_job_status').values({ assetId: asset.id }).execute();
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `${asset.id}.jpg` });
        await ctx.newExif({
          assetId: asset.id,
          make: 'Canon',
          ...(locked && { lockedProperties: ['dateTimeOriginal'] as never }),
        });
        return asset.id;
      };

      await seedPhoto('2000-01-01', false);
      const lockedResetDateId = await seedPhoto('2000-01-01', true);
      const normalDateId = await seedPhoto('2010-01-01', false);

      const results = await repo.getByDayOfYear([user.id], { year: 2026, month: 1, day: 1 });
      expect(results.map(({ year }) => year)).toEqual([2010, 2000]);
      expect(results[0].assets).toEqual([expect.objectContaining({ id: normalDateId })]);
      expect(results[1].assets).toEqual([expect.objectContaining({ id: lockedResetDateId })]);
    });
  });

  it('returns matching NSFW asset IDs as a Set across multi-chunk parameter lists', async () => {
    const { ctx, repo } = createAssetHarness();
    const { user } = await ctx.newUser();
    const { asset: firstNsfw } = await ctx.newAsset({ ownerId: user.id, is_nsfw: true });
    const { asset: lastNsfw } = await ctx.newAsset({ ownerId: user.id, is_nsfw: true });
    const { asset: safeAsset } = await ctx.newAsset({ ownerId: user.id });

    expect(await repo.getNsfwAssetIds([])).toEqual(new Set());
    expect(await repo.getNsfwAssetIds([firstNsfw.id, safeAsset.id])).toEqual(new Set([firstNsfw.id]));

    const oversizedIds = [
      firstNsfw.id,
      ...Array.from({ length: 65_499 }, () => safeAsset.id),
      lastNsfw.id,
      safeAsset.id,
    ];
    expect(await repo.getNsfwAssetIds(oversizedIds)).toEqual(new Set([firstNsfw.id, lastNsfw.id]));
  });

  it.each(['/archive/photos', String.raw`/archive/100%_done\album`])(
    'enforces literal folder prefix boundaries and exclusion globs for import root %s',
    async (importRoot) => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();

      const library = await ctx.database
        .insertInto('library')
        .values({
          name: 'Literal folder fixture',
          ownerId: user.id,
          importPaths: [importRoot],
          exclusionPatterns: [],
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const seedExternal = (originalPath: string, overrides = {}) =>
        ctx.newAsset({
          ownerId: user.id,
          libraryId: library.id,
          isExternal: true,
          originalPath,
          ...overrides,
        });

      const { asset: directChild } = await seedExternal(`${importRoot}/inside.jpg`);
      const { asset: nestedChild } = await seedExternal(`${importRoot}/nested/inside.jpg`);
      const { asset: siblingPrefix } = await seedExternal(`${importRoot}-old/other.jpg`);
      const { asset: excludedByGlob } = await seedExternal(`${importRoot}/blocked.jpg`);
      const { asset: offlineAsset } = await seedExternal(`${importRoot}-old/offline.jpg`, { isOffline: true });
      const { asset: internalAsset } = await seedExternal(`${importRoot}-old/internal.jpg`, { isExternal: false });

      const allIds = [directChild, nestedChild, siblingPrefix, excludedByGlob, offlineAsset, internalAsset].map(
        ({ id }) => id,
      );

      for (const normalizedRoot of [importRoot, `${importRoot}/`]) {
        const excluded = await repo.getExcludedExternalAssetIds(
          library.id,
          allIds,
          [normalizedRoot],
          ['**/blocked.jpg'],
        );
        expect(excluded.sort()).toEqual([siblingPrefix.id, excludedByGlob.id].sort());
      }

      expect((await repo.getExcludedExternalAssetIds(library.id, allIds, ['/'], [])).sort()).toEqual([]);
      expect((await repo.getExcludedExternalAssetIds(library.id, allIds, [], [])).sort()).toEqual(
        [directChild.id, nestedChild.id, siblingPrefix.id, excludedByGlob.id].sort(),
      );
      expect(
        await repo.getExcludedExternalAssetIds(library.id, [directChild.id], [importRoot], ['**/blocked.jpg']),
      ).toEqual([]);
    },
  );

  describe('getTimeBucket', () => {
    it('excludes standalone partner copies when withPartners is false while keeping partner-album copies', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });
      const capturedAt = {
        fileCreatedAt: new Date('2026-04-02T12:00:00Z'),
        localDateTime: new Date('2026-04-02T12:00:00Z'),
      };

      const [{ asset: ownAsset }, { asset: loosePartnerCopy }, { asset: albumPartnerCopy }] = await Promise.all([
        ctx.newAsset({ ownerId: user.id, ...capturedAt }),
        ctx.newAsset({ ownerId: user.id, ...capturedAt }),
        ctx.newAsset({ ownerId: user.id, ...capturedAt }),
      ]);

      await Promise.all(
        [ownAsset, loosePartnerCopy, albumPartnerCopy].map(({ id }) => ctx.newExif({ assetId: id, timeZone: 'UTC' })),
      );
      const { album } = await ctx.newAlbum({ ownerId: user.id }, [albumPartnerCopy.id]);

      for (const copyId of [loosePartnerCopy.id, albumPartnerCopy.id]) {
        await sql`INSERT INTO public.asset_origin ("assetId", "ownerId", "rootOwnerId", "partnerSharedById")
          VALUES (${copyId}, ${user.id}, ${partner.id}, ${partner.id})`.execute(ctx.database);
      }
      await sql`INSERT INTO public.album_origin ("albumId", "ownerId", "rootOwnerId", "partnerSharedById")
        VALUES (${album.id}, ${user.id}, ${partner.id}, ${partner.id})`.execute(ctx.database);

      const queryBucketIds = async (withPartners?: boolean) => {
        const bucket = await repo.getTimeBucket(
          '2026-04-01',
          { userIds: [user.id], visibility: AssetVisibility.Timeline, withPartners },
          auth,
        );
        return (JSON.parse(bucket.assets).id as string[]).toSorted();
      };

      expect(await queryBucketIds()).toEqual([ownAsset.id, loosePartnerCopy.id, albumPartnerCopy.id].toSorted());
      expect(await queryBucketIds(false)).toEqual([ownAsset.id, albumPartnerCopy.id].toSorted());
    });

    it('sorts bucket items by local calendar day first and fileCreatedAt within each day', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      const [{ asset: priorLocalDay }, { asset: nextLocalDayFirst }, { asset: nextLocalDaySecond }] = await Promise.all(
        [
          ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('2026-03-09T00:30:00.000Z'),
            localDateTime: new Date('2026-03-08T22:30:00.000Z'),
          }),
          ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('2026-03-08T23:30:00.000Z'),
            localDateTime: new Date('2026-03-09T01:30:00.000Z'),
          }),
          ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('2026-03-08T23:45:00.000Z'),
            localDateTime: new Date('2026-03-09T01:45:00.000Z'),
          }),
        ],
      );

      await Promise.all([
        ctx.newExif({ assetId: priorLocalDay.id, timeZone: 'UTC-2' }),
        ctx.newExif({ assetId: nextLocalDayFirst.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: nextLocalDaySecond.id, timeZone: 'UTC+2' }),
      ]);

      const descBucket = await repo.getTimeBucket(
        '2026-03-01',
        { order: AssetOrder.Desc, userIds: [user.id], visibility: AssetVisibility.Timeline },
        auth,
      );
      expect(JSON.parse(descBucket.assets)).toEqual(
        expect.objectContaining({ id: [nextLocalDaySecond.id, nextLocalDayFirst.id, priorLocalDay.id] }),
      );

      const ascBucket = await repo.getTimeBucket(
        '2026-03-01',
        { order: AssetOrder.Asc, userIds: [user.id], visibility: AssetVisibility.Timeline },
        auth,
      );
      expect(JSON.parse(ascBucket.assets)).toEqual(
        expect.objectContaining({ id: [priorLocalDay.id, nextLocalDayFirst.id, nextLocalDaySecond.id] }),
      );
    });

    it.each([
      { orderBy: AssetOrderBy.TakenAt, includeCreatedAt: false, label: 'takenAt' },
      { orderBy: AssetOrderBy.CreatedAt, includeCreatedAt: true, label: 'createdAt' },
    ])(
      'breaks timestamp ties using originalFileName when ordering by $label',
      async ({ orderBy, includeCreatedAt }) => {
        const { ctx, repo } = createAssetHarness();
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user: { id: user.id } });

        const specs = [
          { ts: '2026-03-09T00:30:00.000Z', name: 'DSC0001.jpg' },
          { ts: '2026-03-09T00:30:00.000Z', name: 'DSC0002.jpg' },
          { ts: '2026-03-09T01:45:00.000Z', name: 'DSC0003.jpg' },
          { ts: '2026-03-09T01:45:00.000Z', name: 'DSC0004.jpg' },
        ];

        const created = await Promise.all(
          specs.map(({ ts, name }) => {
            const date = new Date(ts);
            return ctx.newAsset({
              ownerId: user.id,
              fileCreatedAt: date,
              localDateTime: date,
              ...(includeCreatedAt && { createdAt: date }),
              originalFileName: name,
            });
          }),
        );
        const [a1, a2, a3, a4] = created.map(({ asset }) => asset);

        await Promise.all([a1, a2, a3, a4].map(({ id }) => ctx.newExif({ assetId: id, timeZone: 'UTC+2' })));

        const descBucket = await repo.getTimeBucket(
          '2026-03-01',
          { order: AssetOrder.Desc, userIds: [user.id], visibility: AssetVisibility.Timeline, orderBy },
          auth,
        );
        expect(JSON.parse(descBucket.assets)).toEqual(expect.objectContaining({ id: [a4.id, a3.id, a2.id, a1.id] }));

        const ascBucket = await repo.getTimeBucket(
          '2026-03-01',
          { order: AssetOrder.Asc, userIds: [user.id], visibility: AssetVisibility.Timeline, orderBy },
          auth,
        );
        expect(JSON.parse(ascBucket.assets)).toEqual(expect.objectContaining({ id: [a1.id, a2.id, a3.id, a4.id] }));
      },
    );
  });

  describe('upsertExif', () => {
    it('updates imageEncoding while preserving it across unrelated EXIF overrides', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const sdrEncoding = { dynamicRange: 'sdr' as const, gainMap: 'none', reconstructionAvailable: false };
      const hdrEncoding = { dynamicRange: 'hdr' as const, gainMap: 'ultra-hdr', reconstructionAvailable: true };

      for (const imageEncoding of [sdrEncoding, hdrEncoding]) {
        await repo.upsertExif({ exif: { assetId: asset.id, imageEncoding }, lockedPropertiesBehavior: 'skip' });
        const stored = await ctx.database
          .selectFrom('asset_exif')
          .select('imageEncoding')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();
        expect(stored.imageEncoding).toEqual(imageEncoding);
      }

      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'Edited caption' },
        lockedPropertiesBehavior: 'override',
      });

      const finalRow = await ctx.database
        .selectFrom('asset_exif')
        .select(['imageEncoding', 'description'])
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect(finalRow).toEqual({ imageEncoding: hdrEncoding, description: 'Edited caption' });
    });

    it.each(['make', 'model', null] as const)(
      'writes camera evidence atomically with optimistic revision checks and lock=%s',
      async (lockedField) => {
        const { ctx, repo } = createAssetHarness();
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id });

        const initialEvidence = {
          version: 1 as const,
          recorded: { make: 'A', model: 'one', source: 'original' as const },
          alternatives: [],
          suggestion: null,
        };

        await repo.upsertExif({
          exif: { assetId: asset.id, make: 'A', model: 'one' },
          cameraEvidence: initialEvidence,
          expectedUpdateId: null,
          lockedPropertiesBehavior: 'skip',
        });

        const readUpdateId = async () =>
          (
            await ctx.database
              .selectFrom('asset_exif')
              .select('updateId')
              .where('assetId', '=', asset.id)
              .executeTakeFirstOrThrow()
          ).updateId;

        const firstRevision = await readUpdateId();

        if (lockedField) {
          await ctx.database
            .updateTable('asset_exif')
            .set({ make: null, model: null, lockedProperties: sql`array[${lockedField}]::varchar[]` })
            .where('assetId', '=', asset.id)
            .execute();
        }

        const currentRevision = await readUpdateId();
        const updatedEvidence = {
          ...initialEvidence,
          recorded: { ...initialEvidence.recorded, model: 'two' },
        };

        await repo.upsertExif({
          exif: { assetId: asset.id, make: 'A', model: 'two' },
          cameraEvidence: updatedEvidence,
          expectedUpdateId: currentRevision,
          lockedPropertiesBehavior: 'skip',
        });

        const expectedEvidence = lockedField ? initialEvidence : updatedEvidence;
        expect((await repo.getMetadata(asset.id))[0].value).toEqual(expectedEvidence);

        if (lockedField) {
          const lockedRow = await ctx.database
            .selectFrom('asset_exif')
            .select(lockedField)
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow();
          expect(lockedRow).toEqual({ [lockedField]: null });
        }

        // Writing with the superseded revision must be ignored.
        await repo.upsertExif({
          exif: { assetId: asset.id, model: 'stale' },
          cameraEvidence: { ...updatedEvidence, recorded: { ...updatedEvidence.recorded, model: 'stale' } },
          expectedUpdateId: firstRevision,
          lockedPropertiesBehavior: 'skip',
        });
        expect((await repo.getMetadata(asset.id))[0].value).toEqual(expectedEvidence);
      },
    );

    it('persists audio, video, and keyframe CTE rows alongside camera evidence and enforces FK cascade', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const expectedAudio = buildAudioFixture(asset.id, 1);
      const expectedVideo = buildVideoFixture(asset.id, 1);
      const expectedKeyframes = buildKeyframeFixture(asset.id, 1);

      await repo.upsertExif({
        exif: { assetId: asset.id, model: 'recorded' },
        cameraEvidence: {
          version: 1,
          recorded: { make: null, model: 'recorded', source: 'original' },
          alternatives: [],
          suggestion: null,
        },
        audio: expectedAudio,
        video: expectedVideo,
        keyframes: expectedKeyframes,
        lockedPropertiesBehavior: 'skip',
        expectedUpdateId: null,
      });

      await expect(
        ctx.database.selectFrom('asset_audio').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(expectedAudio);
      await expect(
        ctx.database.selectFrom('asset_video').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(expectedVideo);
      await expect(
        ctx.database.selectFrom('asset_keyframe').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(expectedKeyframes);

      await ctx.database.deleteFrom('asset').where('id', '=', asset.id).execute();
      for (const table of ['asset_audio', 'asset_video', 'asset_keyframe'] as const) {
        await expect(
          ctx.database.selectFrom(table).selectAll().where('assetId', '=', asset.id).execute(),
        ).resolves.toEqual([]);
      }

      await expect(ctx.database.insertInto('asset_audio').values(expectedAudio).execute()).rejects.toThrow();
      await expect(ctx.database.insertInto('asset_video').values(expectedVideo).execute()).rejects.toThrow();
      await expect(ctx.database.insertInto('asset_keyframe').values(expectedKeyframes).execute()).rejects.toThrow();
    });

    it('ignores stale camera evidence when an EXIF row appeared after an empty snapshot', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, model: 'owner edit' });

      await repo.upsertExif({
        exif: { assetId: asset.id, model: 'stale' },
        cameraEvidence: { version: 1, recorded: null, alternatives: [], suggestion: null },
        expectedUpdateId: null,
        lockedPropertiesBehavior: 'skip',
      });

      expect(await repo.getMetadata(asset.id)).toEqual([]);
      await expect(
        ctx.database.selectFrom('asset_exif').select('model').where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual({ model: 'owner edit' });
    });

    it('overwrites existing audio metadata on re-extraction', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        audio: buildAudioFixture(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        audio: buildAudioFixture(asset.id, 1),
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_audio').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(buildAudioFixture(asset.id, 1));
    });

    it('overwrites existing video metadata on re-extraction', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        video: buildVideoFixture(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        video: buildVideoFixture(asset.id, 1),
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_video').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(buildVideoFixture(asset.id, 1));
    });

    it('overwrites existing keyframe metadata on re-extraction', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        keyframes: buildKeyframeFixture(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        keyframes: buildKeyframeFixture(asset.id, 1),
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_keyframe').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(buildKeyframeFixture(asset.id, 1));
    });

    it('retains previously stored audio metadata when a later extraction omits audio', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        audio: buildAudioFixture(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await repo.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_audio').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(buildAudioFixture(asset.id, 2));
    });

    it('appends newly locked property names to existing lockedProperties', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal'],
      });

      const readLocked = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['dateTimeOriginal'] });

      await repo.upsertExif({
        exif: { assetId: asset.id, lockedProperties: ['description'] },
        lockedPropertiesBehavior: 'append',
      });

      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['description', 'dateTimeOriginal'] });
    });

    it('deduplicates property names when appending already-locked columns', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal', 'description'],
      });

      const readLocked = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['dateTimeOriginal', 'description'] });

      await repo.upsertExif({
        exif: { assetId: asset.id, lockedProperties: ['description'] },
        lockedPropertiesBehavior: 'append',
      });

      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['description', 'dateTimeOriginal'] });
    });
  });

  describe('unlockProperties', () => {
    it('removes a single property from lockedProperties', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal', 'description'],
      });

      const readLocked = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['dateTimeOriginal', 'description'] });
      await repo.unlockProperties(asset.id, ['dateTimeOriginal']);
      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['description'] });
    });

    it('sets lockedProperties to null when every locked column is removed', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal', 'description'],
      });

      const readLocked = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      await expect(readLocked()).resolves.toEqual({ lockedProperties: ['dateTimeOriginal', 'description'] });
      await repo.unlockProperties(asset.id, ['description', 'dateTimeOriginal']);
      await expect(readLocked()).resolves.toEqual({ lockedProperties: null });
    });
  });

  describe('unlockProperties with an expected revision', () => {
    it('keeps the locks of an edit made since that revision was read', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, rating: 3, lockedProperties: ['rating'] });
      const read = () =>
        ctx.database
          .selectFrom('asset_exif')
          .select(['lockedProperties', 'updateId'])
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow();

      const { updateId } = await read();
      await ctx.database.updateTable('asset_exif').set({ rating: 5 }).where('assetId', '=', asset.id).execute();
      await expect(repo.unlockProperties(asset.id, ['rating'], undefined, updateId)).resolves.toBe(false);
      await expect(read()).resolves.toMatchObject({ lockedProperties: ['rating'] });

      const { updateId: current } = await read();
      await expect(repo.unlockProperties(asset.id, ['rating'], undefined, current)).resolves.toBe(true);
      await expect(read()).resolves.toMatchObject({ lockedProperties: null });
    });
  });

  describe('createAll', () => {
    it('returns an empty array for empty batch input', async () => {
      const { repo } = createAssetHarness();
      await expect(repo.createAll([])).resolves.toStrictEqual([]);
    });
  });

  describe('locked asset access boundaries (FL-34)', () => {
    it('hides locked live-photo motion videos from partners and non-elevated owner sessions (FL-326)', async () => {
      const { ctx } = createAssetHarness();
      const accessRepo = ctx.get(AccessRepository);
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });

      const { asset: lockedMotion } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Hidden });
      const { asset: normalMotion } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Hidden });
      await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked, livePhotoVideoId: lockedMotion.id });
      await ctx.newAsset({ ownerId: owner.id, livePhotoVideoId: normalMotion.id });

      const motionIds = new Set([lockedMotion.id, normalMotion.id]);
      await expect(accessRepo.asset.checkOwnerAccess(partner.id, motionIds, false)).resolves.toEqual(new Set());
      await expect(accessRepo.asset.checkOwnerAccess(owner.id, motionIds, false)).resolves.toEqual(
        new Set([normalMotion.id]),
      );
      await expect(accessRepo.asset.checkOwnerAccess(owner.id, motionIds, true)).resolves.toEqual(motionIds);
    });

    it('includes locked assets in checksum duplicate lookups only for elevated owner sessions', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

      await expect(repo.getByChecksums(user.id, [lockedAsset.checksum])).resolves.toEqual([]);
      await expect(repo.getUploadAssetIdByChecksum(user.id, lockedAsset.checksum)).resolves.toBeUndefined();

      await expect(repo.getByChecksums(user.id, [lockedAsset.checksum], { lockedOwnerId: user.id })).resolves.toEqual([
        expect.objectContaining({ id: lockedAsset.id }),
      ]);
      await expect(
        repo.getUploadAssetIdByChecksum(user.id, lockedAsset.checksum, { lockedOwnerId: user.id }),
      ).resolves.toBe(lockedAsset.id);
    });

    it('counts locked assets in getCalendarHeatmap only when lockedOwnerId matches the owner', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const now = new Date();

      await ctx.newAsset({ ownerId: user.id, createdAt: now });
      await ctx.newAsset({ ownerId: user.id, createdAt: now, visibility: AssetVisibility.Archive });
      await ctx.newAsset({ ownerId: user.id, createdAt: now, visibility: AssetVisibility.Locked });

      const window = {
        from: new Date(now.getTime() - 86_400_000),
        to: new Date(now.getTime() + 86_400_000),
        type: CalendarHeatmapType.Upload,
      };
      const countFor = async (lockedOwnerId?: string) => {
        const buckets = await repo.getCalendarHeatmap(user.id, { ...window, lockedOwnerId });
        return buckets.reduce((acc, entry) => acc + Number(entry.count), 0);
      };

      await expect(countFor()).resolves.toBe(2);
      await expect(countFor(factory.uuid())).resolves.toBe(2);
      await expect(countFor(user.id)).resolves.toBe(3);
    });
  });

  describe('getByChecksumsForAnyOwner (FL-2458)', () => {
    it('finds the photos of every account with these contents, and says whose they are and which are Locked', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user: one } = await ctx.newUser();
      const { user: two } = await ctx.newUser();
      const checksum = randomBytes(32);
      const { asset: open } = await ctx.newAsset({ ownerId: one.id, checksum });
      const { asset: locked } = await ctx.newAsset({ ownerId: two.id, checksum, visibility: AssetVisibility.Locked });
      await ctx.newAsset({ ownerId: one.id });

      const rows = await repo.getByChecksumsForAnyOwner([randomBytes(20), checksum]);

      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: open.id, ownerId: one.id, isLocked: false }),
          expect.objectContaining({ id: locked.id, ownerId: two.id, isLocked: true }),
        ]),
      );
    });

    it('looks the contents up in the checksum index', async () => {
      const queries: CompiledQuery[] = [];
      const db = await getKyselyDB(undefined, (event) => {
        if (event.level === 'query') {
          queries.push(event.query);
        }
      });
      try {
        await new AssetRepository(db).getByChecksumsForAnyOwner([randomBytes(20), randomBytes(32)]);
        const query = queries.find(({ sql }) => sql.includes('"checksum" in'))!;
        const plan = await db.transaction().execute(async (tx) => {
          await sql`set local enable_seqscan = off`.execute(tx);
          const { rows } = await tx.executeQuery<Record<string, string>>(
            CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters]),
          );
          return rows.map((row) => row['QUERY PLAN']).join('\n');
        });
        expect(plan).toContain('asset_checksum_idx');
      } finally {
        await db.destroy();
      }
    });
  });

  describe('HDR Develop revision deletion', () => {
    it('rolls back removal when queuing derived deletion paths fails, then removes all renditions on retry', async () => {
      const { ctx, repo } = createAssetHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const renditionPaths = [
        '/hdr-delete/master.jpg',
        '/hdr-delete/preview.jpg',
        '/hdr-delete/master-hdr.jpg',
        '/hdr-delete/preview-hdr.jpg',
      ];

      await sql`INSERT INTO public.asset_develop_revision ("assetId", "ownerId", revision, recipe,
        "masterPath", "previewPath", "hdrMasterPath", "hdrPreviewPath", "hdrRenditionChecksum")
        VALUES (${asset.id}::uuid, ${user.id}::uuid, 1, ${{ version: 3 }}::jsonb,
          ${renditionPaths[0]}, ${renditionPaths[1]}, ${renditionPaths[2]}, ${renditionPaths[3]}, ${Buffer.alloc(32, 1)})`.execute(
        sharedDb,
      );

      const collectFiles = ({ originalPath, derivedPaths }: { originalPath: string; derivedPaths: string[] }) => [
        originalPath,
        ...derivedPaths,
      ];
      const countRevisions = async () =>
        (await sql`SELECT 1 FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid`.execute(sharedDb))
          .rows.length;

      await expect(
        repo.remove(
          { id: asset.id },
          { files: collectFiles, queue: () => Promise.reject(new Error('queue unavailable')) },
        ),
      ).rejects.toThrow('queue unavailable');

      expect(await countRevisions()).toBe(1);
      expect(await repo.getById(asset.id)).toBeDefined();

      const enqueueDelete = vi.fn().mockResolvedValue(undefined);
      await repo.remove({ id: asset.id }, { files: collectFiles, queue: enqueueDelete });

      expect(enqueueDelete).toHaveBeenCalledWith(expect.arrayContaining(renditionPaths));
      expect(await countRevisions()).toBe(0);
    });
  });
});
