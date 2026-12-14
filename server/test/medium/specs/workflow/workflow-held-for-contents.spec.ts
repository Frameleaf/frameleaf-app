import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { AssetMetadataKey, AssetType, JobName, QueueName, UserMetadataKey } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { addedByContentsChainId, heldForContentsChainId } from 'src/services/workflow-execution.service.js';
import { toDefinition } from 'src/utils/workflow-definition.js';
import { newMediumService } from 'test/medium.factory.js';
import { newEmbedding } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
const setup = () => newMediumService(BaseService, { database, real: [WorkflowRepository], mock: [LoggingRepository] });

describe('a photo held until it has been looked at (FL-1970)', () => {
  it('is held, run once by the first claim, refused to a second claim, and released', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const definition = toDefinition({ trigger: 'AssetCreate', source: { filter: {} }, steps: [] });
    const workflow = await repository.create(
      { ownerId: user.id, trigger: WorkflowTrigger.AssetCreate, enabled: true },
      definition,
      [],
    );
    const held = heldForContentsChainId(asset.id);
    const added = addedByContentsChainId(asset.id);

    await repository.holdForContents(held, asset.id, [workflow.id]);
    // holding twice (a replayed "added" event) keeps one hold
    await repository.holdForContents(held, asset.id, [workflow.id]);
    expect(await repository.getHeldForContents(held, asset.id)).toEqual([workflow.id]);

    expect(await repository.getHeldPhotos()).toEqual([asset.id]);

    const firstRun = randomUUID();
    const secondRun = randomUUID();
    await expect(repository.claimCausation(added, workflow.id, asset.id, firstRun)).resolves.toBe(true);
    await expect(repository.claimCausation(added, workflow.id, asset.id, secondRun)).resolves.toBe(false);
    // the run that holds the claim may claim again (a replay of the same job)
    await expect(repository.claimCausation(added, workflow.id, asset.id, firstRun)).resolves.toBe(true);

    await repository.releaseHeldForContents(held, asset.id, [workflow.id]);
    expect(await repository.getHeldForContents(held, asset.id)).toEqual([]);
    expect(await repository.getHeldPhotos()).toEqual([]);
    // releasing the hold leaves the claim: the photo still runs only once
    await expect(repository.claimCausation(added, workflow.id, asset.id, secondRun)).resolves.toBe(false);
  });
});

describe('the analyses that are over for a photo (FL-2025)', () => {
  const queueJob = async (queue: QueueName, name: JobName, id: string) => {
    const jobId = randomUUID();
    await database
      .insertInto('job_queue')
      .values({ name: queue } as never)
      .onConflict((oc) => oc.doNothing())
      .execute();
    await database
      .insertInto('job')
      .values({
        id: jobId,
        name,
        queue,
        data: { id },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 60_000,
        state: 'pending',
      } as never)
      .execute();
    return () => database.deleteFrom('job').where('id', '=', jobId).execute();
  };

  it('lists nothing for a photo that has just arrived', async () => {
    const { ctx } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    expect(await ctx.get(WorkflowRepository).getFinishedAnalyses(asset.id)).toEqual([]);
    expect(await ctx.get(WorkflowRepository).getFinishedAnalyses(randomUUID())).toEqual([]);
    // a font is never read, so nothing waits for it
    const { asset: font } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Other });
    expect(await ctx.get(WorkflowRepository).getFinishedAnalyses(font.id)).toEqual([
      'description',
      'sensitive',
      'faces',
      'text',
      'quality',
      'pets',
      'landmarks',
      'colors',
    ]);
  });

  it('counts the check for sensitive content once it succeeded, and never waits for a video', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const { asset: video } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
    expect(await repository.getFinishedAnalyses(video.id)).toEqual(['description', 'sensitive']);
    for (const [value, done] of [
      [{ description: { status: 'failed' } }, []],
      [{ nsfwDetection: { status: 'failed' } }, []],
      [{ description: { status: 'success' }, nsfwDetection: { status: 'failed' } }, ['description']],
      [{ nsfwDetection: { status: 'success' } }, ['sensitive']],
    ] as const) {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MlEnrichment, value });
      expect(await repository.getFinishedAnalyses(asset.id)).toEqual(done);
    }
  });

  it('counts faces as known once every face of the photo has been matched, and text once it was read', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
    await ctx.newJobStatus({ assetId: asset.id, facesRecognizedAt: new Date(), ocrAt: new Date() });
    const finish = await queueJob(QueueName.FacialRecognition, JobName.FacialRecognition, assetFace.id);

    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['text']);
    await finish();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['faces', 'text']);
  });

  it('counts pets and landmarks as known once the follow-up work is done', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await database
      .insertInto('smart_search')
      .values({ assetId: asset.id, embedding: newEmbedding(768) })
      .execute();
    const followUp = await queueJob(QueueName.SmartSearch, JobName.SmartSearchPostprocess, asset.id);
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['search']);
    const pets = await queueJob(QueueName.PetRecognition, JobName.PetRecognition, asset.id);
    const landmarks = await queueJob(QueueName.BackgroundTask, JobName.LandmarkInfer, asset.id);
    await followUp();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['search']);
    await landmarks();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['search', 'landmarks']);
    await pets();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['search', 'pets', 'landmarks']);

    // a suggestion the owner has not answered
    const pet = await database
      .insertInto('pet')
      .values({ ownerId: user.id, name: 'Rex' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const detection = await database
      .insertInto('pet_detection')
      .values({ assetId: asset.id, modelName: 'model', modelRevision: '1' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await database.insertInto('pet_candidate').values({ detectionId: detection.id, petId: pet.id }).execute();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['search', 'landmarks']);
  });

  it('counts quality and colors once they are stored, and quality when the owner has Best Photos off', async () => {
    const { ctx } = setup();
    const repository = ctx.get(WorkflowRepository);
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const palette = {
      assetId: asset.id,
      version: 1,
      sourceRevision: 'a',
      swatches: [],
      hasTransparency: false,
      representative: 'image',
    };
    await database
      .insertInto('asset_palette')
      .values({ ...palette, status: 'pending' } as never)
      .execute();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual([]);
    await database.updateTable('asset_palette').set({ status: 'failed' }).where('assetId', '=', asset.id).execute();
    await database
      .insertInto('asset_best_photo_score')
      .values({ assetId: asset.id, ownerId: user.id, score: 0.5, scoreVersion: 1, computedAt: new Date() })
      .execute();
    expect(await repository.getFinishedAnalyses(asset.id)).toEqual(['quality', 'colors']);

    const { user: off } = await ctx.newUser();
    const { asset: unscored } = await ctx.newAsset({ ownerId: off.id });
    await database
      .insertInto('user_metadata')
      .values({ userId: off.id, key: UserMetadataKey.Preferences, value: { bestPhotos: { enabled: false } } })
      .execute();
    expect(await repository.getFinishedAnalyses(unscored.id)).toEqual(['quality']);
  });
});
