import { Kysely } from 'kysely';
import { CLIP_ZERO_SHOT_PROMPT } from 'src/constants/clip-zero-shot-labels.js';
import { FrameleafEnvironment, JobName, JobStatus, SystemMetadataKey } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { QueueExecution } from 'src/queue/types.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { ZeroShotTaggingService } from 'src/services/zero-shot-tagging.service.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;

/** A 768-wide unit vector along one axis, as the index stores it. */
const axis = (index: number) => `[${Array.from({ length: 768 }, (_, i) => (i === index ? 1 : 0)).join(',')}]`;

const setup = () => {
  const service = newMediumService(ZeroShotTaggingService, {
    database,
    real: [
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      SearchRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, MachineLearningRepository],
  });
  const { ctx } = service;
  const config = ctx.get(ConfigRepository);
  vi.spyOn(config, 'getEnv').mockReturnValue({ ...config.getEnv(), environment: FrameleafEnvironment.Testing });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  const ml = ctx.getMock(MachineLearningRepository);
  ml.captureClipRead.mockResolvedValue({
    assertCurrent: () => Promise.resolve(),
    publish: <T>(write: () => Promise<T>) => write(),
  } as never);
  ml.clipCacheKey.mockResolvedValue('cleanup');
  // photos on axis 0 show a beach, and nothing else
  ml.encodeTextBatch.mockImplementation((_, texts) =>
    Promise.resolve(texts.map((text) => axis(text === CLIP_ZERO_SHOT_PROMPT('beach') ? 0 : 1))),
  );
  vi.spyOn(service.sut as any, 'selectClipTextDestination').mockResolvedValue({ destinationId: 'home' });
  return service;
};

type Context = ReturnType<typeof setup>['ctx'];

const tag = async (ctx: Context, ownerId: string, assetId: string, values: string[]) => {
  const tags = await upsertTags(ctx.get(TagRepository), { userId: ownerId, tags: values });
  await ctx.get(TagRepository).upsertAssetIds(tags.map(({ id }) => ({ tagId: id, assetId })));
};

const assetTags = async (assetId: string) => {
  const rows = await database
    .selectFrom('tag_asset')
    .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
    .select('tag.value')
    .where('tag_asset.assetId', '=', assetId)
    .execute();
  return rows.map(({ value }) => value).toSorted();
};

beforeAll(async () => {
  database = await getKyselyDB();
});

beforeEach(async () => {
  await new SystemMetadataRepository(database).delete(SystemMetadataKey.AutomaticTagCleanup);
});

describe('automatic tag clean-up (FL-2507)', () => {
  it('removes automatic tags that no longer pass, keeps the rest, and runs once', async () => {
    const { sut, ctx } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { asset: unindexed } = await ctx.newAsset({ ownerId: user.id });
    await ctx.get(SearchRepository).upsert(asset.id, axis(0));
    await tag(ctx, user.id, asset.id, ['auto/beach', 'auto/lion', 'auto/my own', 'lion', 'Family']);
    await tag(ctx, user.id, unindexed.id, ['auto/tiger']);

    await expect(sut.handleAutomaticTagCleanup()).resolves.toBe(JobStatus.Success);

    // a description's "lion", a person's "Family" and an auto/ tag that is not one of the labels all stay
    expect(await assetTags(asset.id)).toEqual(['Family', 'auto/beach', 'auto/my own', 'lion'].toSorted());
    // nothing to judge it by until visual search has read it
    expect(await assetTags(unindexed.id)).toEqual(['auto/tiger']);
    const values = await database.selectFrom('tag').select('value').where('userId', '=', user.id).execute();
    expect(values.map(({ value }) => value)).not.toContain('auto/lion');
    const exif = await database
      .selectFrom('asset_exif')
      .select('tags')
      .where('assetId', '=', asset.id)
      .executeTakeFirstOrThrow();
    expect(exif.tags).not.toContain('auto/lion');
    const emit = ctx.getMock(EventRepository).emit;
    expect(emit).toHaveBeenCalledExactlyOnceWith('AssetUntag', { assetId: asset.id });

    await expect(sut.handleAutomaticTagCleanup()).resolves.toBe(JobStatus.Skipped);
    await sut.onBootstrap();
    expect(ctx.getMock(JobRepository).queue).not.toHaveBeenCalled();
  });

  it('announces each removal even when the job stops part way, and finishes on the next try', async () => {
    const { sut, ctx } = setup();
    const { user } = await ctx.newUser();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.get(SearchRepository).upsert(asset.id, axis(0));
      await tag(ctx, user.id, asset.id, ['auto/beach', 'auto/lion']);
      ids.push(asset.id);
    }
    const controller = new AbortController();
    const emit = ctx.getMock(EventRepository).emit;
    emit.mockImplementation(() => {
      // outside the job, so what it queues is not thrown away with a failed attempt
      expect(queueExecution.getStore()).toBeUndefined();
      controller.abort(new Error('stopped'));
      return Promise.resolve();
    });
    const run = (signal: AbortSignal) =>
      queueExecution.run({ signal, progress: vi.fn(), progressUnits: 0 } as unknown as QueueExecution, () =>
        sut.handleAutomaticTagCleanup(),
      );

    await expect(run(controller.signal)).rejects.toThrow('stopped');
    expect(emit).toHaveBeenCalledOnce();
    await expect(new SystemMetadataRepository(database).get(SystemMetadataKey.AutomaticTagCleanup)).resolves.toBeNull();

    await expect(run(new AbortController().signal)).resolves.toBe(JobStatus.Success);
    expect(emit.mock.calls.map(([, event]) => (event as { assetId: string }).assetId).toSorted()).toEqual(
      ids.toSorted(),
    );
    for (const id of ids) expect(await assetTags(id)).toEqual(['auto/beach']);
  });

  it('is queued at the first start after the upgrade', async () => {
    const { sut, ctx } = setup();
    await sut.onBootstrap();
    expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({ name: JobName.AutomaticTagCleanup, data: {} });
  });
});
