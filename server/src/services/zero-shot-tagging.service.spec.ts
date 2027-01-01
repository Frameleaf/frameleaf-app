import { CLIP_PEOPLE_PROMPTS, CLIP_ZERO_SHOT_LABELS } from 'src/constants/clip-zero-shot-labels.js';
import { ZERO_SHOT_TAG_NAMESPACE } from 'src/constants/zero-shot-tag.js';
import { JobName, JobStatus } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { QueueExecution } from 'src/queue/types.js';
import { ZeroShotTaggingService, pickLabels } from 'src/services/zero-shot-tagging.service.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const ASSET_ID = 'asset-1';
const OWNER_ID = 'owner-1';
const EMBEDDING = '[1, 0]';
const PROMPT_COUNT = CLIP_ZERO_SHOT_LABELS.length + CLIP_PEOPLE_PROMPTS.length;

const withConfig = (mocks: ServiceMocks, machineLearning: object) => {
  mocks.systemMetadata.get.mockResolvedValue({ machineLearning });
};

const mockTagUpserts = (mocks: ServiceMocks) => {
  mocks.tag.upsertValue.mockImplementation(({ value }) => Promise.resolve({ id: `tag-${value}`, value } as never));
  mocks.tag.upsertAssetIds.mockImplementation((items) => Promise.resolve(items as never));
};

const queueContext = (signal = new AbortController().signal): QueueExecution => ({
  claim: {
    id: 'job',
    token: 'token',
    queue: 'smart-search',
    name: 'smart-search-postprocess',
    data: {},
    workerId: 'worker',
    attempt: 1,
    runId: null,
    itemKey: null,
    deadlineMs: 1000,
    startedAt: new Date(),
  },
  signal,
  progress: vi.fn(),
  progressUnits: 0,
  adoptions: [],
  followups: [],
  buffering: false,
});

describe('pickLabels (FL-2507)', () => {
  // Scores measured with the real models on real photos: `person` is the best of the people prompts.
  const pick = (scores: Record<string, number>, person: number, maxTags = 12) =>
    pickLabels(
      Object.entries(scores).map(([label, score]) => ({ label, score })),
      person,
      { minSimilarity: 0.07, maxTags },
    ).map(({ label }) => label);

  it('gives two children with a dog no lizard, kangaroo, koala or lion (large SigLIP 2)', () => {
    const scores = { hiking: 0.104, child: 0.099, teenager: 0.091, lizard: 0.084, kangaroo: 0.079, koala: 0.077 };
    expect(pick({ ...scores, lion: 0.062 }, 0.083)).toEqual(['hiking', 'child', 'teenager']);
  });

  it('tags a sleeping golden retriever as a dog, not a lion, piano or sandwich (large SigLIP 2)', () => {
    const scores = { 'pet portrait': 0.101, dog: 0.08, ferry: 0.074, lion: 0.071, piano: 0.069, sandwich: 0.067 };
    const tags = pick(scores, 0.017);
    expect(tags).toEqual(expect.arrayContaining(['pet portrait', 'dog']));
    for (const wrong of ['lion', 'piano', 'sandwich']) {
      expect(tags).not.toContain(wrong);
    }
  });

  it('tags a man hugging his dog as a dog, though moose and bear score a little higher (default model)', () => {
    expect(pick({ moose: 0.081, bear: 0.078, cliff: 0.076, dog: 0.075 }, 0.048)).toEqual(['cliff', 'dog']);
  });

  it('never tags a person with an animal they only just resemble', () => {
    // a long-haired person: no label names an adult, so the people prompts have to win
    expect(pick({ lion: 0.095, 'portrait photography': 0.08 }, 0.1)).toEqual(['portrait photography']);
    expect(pick({ lion: 0.095, teenager: 0.1 }, 0.05)).toEqual(['teenager']);
  });

  it('keeps a real wild animal, and only the one it is', () => {
    expect(pick({ elk: 0.134, moose: 0.095, deer: 0.093, bear: 0.062 }, 0.003)).toEqual(['elk']);
    expect(pick({ lion: 0.13, tiger: 0.1, grass: 0.105 }, 0.02)).toEqual(['lion', 'grass']);
  });

  it('tags no animal when a wild one barely passes and a pet just under the bar is as likely', () => {
    expect(pick({ lion: 0.075, dog: 0.068, grass: 0.08 }, 0.02)).toEqual(['grass']);
  });

  it('keeps a real pet beside people', () => {
    expect(pick({ child: 0.1, dog: 0.085 }, 0.1)).toEqual(['child', 'dog']);
  });

  it('keeps only labels close to the best match, up to the most tags allowed', () => {
    expect(pick({ 'birthday party': 0.12, cake: 0.1, shop: 0.08 }, 0)).toEqual(['birthday party', 'cake']);
    expect(pick({ lake: 0.1, river: 0.099, hill: 0.098 }, 0, 2)).toEqual(['lake', 'river']);
    expect(pick({ lake: 0.069 }, 0)).toEqual([]);
  });
});

describe(ZeroShotTaggingService.name, () => {
  it('notifies direct callers only after the guarded database commit', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'guarded-commit-notification' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);
    let committed = false;
    const observed: boolean[] = [];
    mocks.event.emit.mockImplementation(() => {
      observed.push(committed);
      return Promise.resolve();
    });
    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING, {
      assertCurrent: () => Promise.resolve(),
      publish: async (write) => {
        const result = await write();
        committed = true;
        return result;
      },
    });
    expect(observed).toEqual([true]);
  });

  it('retains the caller snapshot when a stored embedding was read before admission', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'caller-snapshot-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);
    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING, {
      assertCurrent: () => Promise.reject(new Error('desktop_clip_index_changed')),
      publish: () => Promise.reject(new Error('desktop_clip_index_changed')),
    });
    expect(mocks.tag.upsertAssetIds).not.toHaveBeenCalled();
  });

  it('prepares queued ML tags without writes and publishes tags only inside accepted adoption', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'queued-publication-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);
    const context = queueContext();
    await queueExecution.run(context, () => sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING));
    expect(mocks.tag.upsertAssetIds).not.toHaveBeenCalled();
    expect(mocks.event.emit).not.toHaveBeenCalled();
    expect(context.adoptions).toHaveLength(1);
    await queueExecution.run(context, () =>
      publicationTransaction.run({} as never, () => context.adoptions[0]({} as never)),
    );
    expect(mocks.tag.upsertAssetIds).toHaveBeenCalledOnce();
    expect(mocks.event.emit).not.toHaveBeenCalled();
    for (const notify of context.afterCommit ?? []) await notify();
    expect(mocks.event.emit).toHaveBeenCalledWith('AssetTag', { assetId: ASSET_ID, userId: OWNER_ID });
  });

  it('does nothing when smart search is disabled', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { enabled: false });

    await expect(sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING)).resolves.toBeUndefined();

    expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
    expect(mocks.tag.upsertValue).not.toHaveBeenCalled();
  });

  it('does nothing when zero-shot tagging is disabled', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { zeroShotTagging: { enabled: false } } });

    await expect(sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING)).resolves.toBeUndefined();

    expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
  });

  it('does not reuse legacy vocabulary after an index is admitted with the same model name', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'admission-model' } });
    mocks.machineLearning.clipCacheKey.mockResolvedValue('legacy');
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);
    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);
    mocks.machineLearning.clipCacheKey.mockResolvedValue('admitted:exact-producer');
    await sut.tagAsset('asset-after-admission', OWNER_ID, EMBEDDING);
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(2 * PROMPT_COUNT);
  });

  it('shares one in-flight vocabulary encode between queued jobs that start together (FL-2361)', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'shared-queue-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);

    await Promise.all(
      ['asset-a', 'asset-b', 'asset-c'].map((id) =>
        queueExecution.run(queueContext(), () => sut.tagAsset(id, OWNER_ID, EMBEDDING)),
      ),
    );

    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(PROMPT_COUNT);
  });

  it('starts its own encode when the shared one was cancelled with the job that started it', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'cancelled-owner-model' } });
    const owner = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    mocks.machineLearning.encodeText.mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        await held;
        owner.abort(new Error('owner cancelled'));
        throw new Error('owner cancelled');
      }
      return EMBEDDING;
    });
    mockTagUpserts(mocks);

    const owned = queueExecution.run(queueContext(owner.signal), () => sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING));
    const waiter = queueExecution.run(queueContext(), () => sut.tagAsset('asset-2', OWNER_ID, EMBEDDING));
    await vi.waitFor(() => expect(calls).toBe(1));
    release();

    await expect(owned).rejects.toThrow('owner cancelled');
    await expect(waiter).resolves.toBeUndefined();
    expect(calls).toBe(1 + PROMPT_COUNT);
  });

  it('passes a real ML failure to queued jobs that waited, without each retrying it', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'shared-failure-model' } });
    mocks.machineLearning.encodeText.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error('fetch failed');
    });

    const results = await Promise.allSettled(
      ['asset-a', 'asset-b', 'asset-c'].map((id) =>
        queueExecution.run(queueContext(), () => sut.tagAsset(id, OWNER_ID, EMBEDDING)),
      ),
    );

    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledOnce();
  });

  it('defers every waiting job, not only the owner, when the shared encode waits on a busy ML worker', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'shared-busy-model' } });
    mocks.machineLearning.encodeText.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      deferJobUntilDependency('destination-unavailable');
      return EMBEDDING;
    });
    const contexts = [queueContext(), queueContext(), queueContext()];

    const results = await Promise.allSettled(
      contexts.map((context, index) =>
        queueExecution.run(context, () => sut.tagAsset(`asset-${index}`, OWNER_ID, EMBEDDING)),
      ),
    );

    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledOnce();
    expect(contexts.map((context) => context.dependencyReason)).toEqual([
      'destination-unavailable',
      'destination-unavailable',
      'destination-unavailable',
    ]);
  });

  it('memoizes the vocabulary: one ML round-trip per model across calls', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'memo-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);

    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);
    await sut.tagAsset('asset-2', OWNER_ID, EMBEDDING);

    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(PROMPT_COUNT);
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledWith(
      expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) }),
      expect.any(String),
      { modelName: 'memo-model' },
    );
  });

  it('logs ML failures without throwing, and retries on the next call', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'failing-model' } });
    mocks.machineLearning.encodeText.mockRejectedValue(new Error('ml down'));

    await expect(sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING)).resolves.toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('ml down'));
    expect(mocks.tag.upsertValue).not.toHaveBeenCalled();

    // The failed vocabulary promise is evicted, so the next call retries ML.
    await expect(sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING)).resolves.toBeUndefined();
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(2);
  });

  it('upserts matched tags under the zero-shot namespace and emits AssetTag', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'namespace-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);

    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);

    // hierarchical upsert: namespace root first, then namespaced label
    expect(mocks.tag.upsertValue).toHaveBeenCalledWith({
      userId: OWNER_ID,
      value: ZERO_SHOT_TAG_NAMESPACE,
      parentId: undefined,
    });
    expect(mocks.tag.upsertValue).toHaveBeenCalledWith({
      userId: OWNER_ID,
      value: `${ZERO_SHOT_TAG_NAMESPACE}/${CLIP_ZERO_SHOT_LABELS[0]}`,
      parentId: `tag-${ZERO_SHOT_TAG_NAMESPACE}`,
    });
    // default maxTags caps the number of applied tags
    expect(mocks.tag.upsertAssetIds).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ assetId: ASSET_ID })]),
    );
    expect(mocks.tag.upsertAssetIds.mock.calls[0][0]).toHaveLength(6);
    expect(mocks.event.emit).toHaveBeenCalledWith('AssetTag', { assetId: ASSET_ID, userId: OWNER_ID });
  });

  it("refreshes the photo's stored tags after the new ones are added, not between", async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'refresh-order-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(mocks);
    mocks.tag.removeAssetTagValues.mockResolvedValue(1);

    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);

    expect(mocks.asset.updateTagsForAssets).toHaveBeenCalledExactlyOnceWith([ASSET_ID]);
    expect(mocks.asset.updateTagsForAssets.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.tag.upsertAssetIds.mock.invocationCallOrder[0],
    );
  });

  it.each([
    ['a direct call', undefined],
    ['a queued job', queueContext()],
  ])('asks the model again after an incomplete answer in %s', async (name, context) => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: `incomplete-then-complete ${name}` } });
    mockTagUpserts(mocks);
    const tag = () =>
      context
        ? queueExecution.run(context, () => sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING))
        : sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);
    // only a people prompt is unreadable
    mocks.machineLearning.encodeText.mockImplementation((_, text) =>
      Promise.resolve(text === CLIP_PEOPLE_PROMPTS[0] ? 'broken' : EMBEDDING),
    );
    await tag();
    expect(mocks.tag.removeAssetTagValues).not.toHaveBeenCalled();
    expect(context?.adoptions ?? []).toHaveLength(0);

    mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    await tag();
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(2 * PROMPT_COUNT);
    if (context) {
      expect(context.adoptions).toHaveLength(1);
    } else {
      expect(mocks.tag.upsertAssetIds).toHaveBeenCalledOnce();
    }
  });

  it('skips tagging for a malformed asset embedding', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'malformed-model' } });

    await expect(sut.tagAsset(ASSET_ID, OWNER_ID, 'not-a-vector')).resolves.toBeUndefined();

    expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
    expect(mocks.tag.upsertValue).not.toHaveBeenCalled();
  });

  it('calibrates default 0.25 minSimilarity for SigLIP models while keeping CLIP thresholds unchanged', async () => {
    // Cosine similarity between [1, 0] and [0.11, sqrt(1 - 0.11^2)] is 0.11 — typical strong SigLIP match,
    // well below CLIP's 0.25.
    const lowCosineEmbedding = `[0.11, ${Math.sqrt(1 - 0.11 * 0.11)}]`;

    const siglip = newTestService(ZeroShotTaggingService);
    withConfig(siglip.mocks, {
      clip: {
        modelName: 'ViT-B-16-SigLIP-384__webli',
        zeroShotTagging: { enabled: true, minSimilarity: 0.25, maxTags: 6 },
      },
    });
    siglip.mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(siglip.mocks);

    await siglip.sut.tagAsset(ASSET_ID, OWNER_ID, lowCosineEmbedding);
    expect(siglip.mocks.tag.upsertAssetIds).toHaveBeenCalledOnce();

    const clip = newTestService(ZeroShotTaggingService);
    withConfig(clip.mocks, {
      clip: {
        modelName: 'ViT-B-32__openai',
        zeroShotTagging: { enabled: true, minSimilarity: 0.25, maxTags: 6 },
      },
    });
    clip.mocks.machineLearning.encodeText.mockResolvedValue(EMBEDDING);
    mockTagUpserts(clip.mocks);

    await clip.sut.tagAsset(ASSET_ID, OWNER_ID, lowCosineEmbedding);
    expect(clip.mocks.tag.upsertAssetIds).not.toHaveBeenCalled();
  });

  it('takes away automatic tags that no longer pass when a photo is processed again (FL-2507)', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'reprocess-model' } });
    // only the first label matches the photo
    mocks.machineLearning.encodeText.mockImplementation((_, text) =>
      Promise.resolve(text === `a photo of ${CLIP_ZERO_SHOT_LABELS[0]}` ? '[1, 0]' : '[0, 1]'),
    );
    mockTagUpserts(mocks);
    mocks.tag.removeAssetTagValues.mockResolvedValue(1);

    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);

    const [, owner, removed] = mocks.tag.removeAssetTagValues.mock.calls[0];
    expect(owner).toBe(OWNER_ID);
    expect(removed).toContain('auto/lion');
    expect(removed).not.toContain(`auto/${CLIP_ZERO_SHOT_LABELS[0]}`);
    // a tag without the prefix came from a description or a person
    expect(removed.every((value) => value.startsWith('auto/'))).toBe(true);
    expect(mocks.asset.updateTagsForAssets).toHaveBeenCalledWith([ASSET_ID]);
    expect(mocks.event.emit).toHaveBeenCalledWith('AssetUntag', { assetId: ASSET_ID });
  });

  it('clears the automatic tags of a photo that now matches nothing', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    withConfig(mocks, { clip: { modelName: 'nothing-model' } });
    mocks.machineLearning.encodeText.mockResolvedValue('[0, 1]');
    mocks.tag.removeAssetTagValues.mockResolvedValue(3);

    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);

    expect(mocks.tag.removeAssetTagValues.mock.calls[0][2]).toHaveLength(CLIP_ZERO_SHOT_LABELS.length);
    expect(mocks.tag.upsertAssetIds).not.toHaveBeenCalled();
    expect(mocks.event.emit).toHaveBeenCalledWith('AssetUntag', { assetId: ASSET_ID });
  });

  it('takes nothing away when the search model did not return every label', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    mocks.systemMetadata.get.mockResolvedValue({
      machineLearning: { clip: { modelName: 'partial-model' } },
      nightlyTasks: { quietHours: false },
    });
    mocks.machineLearning.encodeText.mockImplementation((_, text) =>
      Promise.resolve(text === `a photo of ${CLIP_ZERO_SHOT_LABELS[3]}` ? '' : EMBEDDING),
    );
    mocks.tag.getTaggedEmbeddings.mockResolvedValue([{ assetId: ASSET_ID, ownerId: OWNER_ID, embedding: EMBEDDING }]);

    await sut.tagAsset(ASSET_ID, OWNER_ID, EMBEDDING);
    await expect(sut.handleAutomaticTagCleanup()).resolves.toBe(JobStatus.Failed);

    expect(mocks.tag.removeAssetTagValues).not.toHaveBeenCalled();
    expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
  });

  it('defers automatic tag cleanup outside quiet hours (FL-2529)', async () => {
    const { sut, mocks } = newTestService(ZeroShotTaggingService);
    mocks.systemMetadata.get.mockImplementation((key) => {
      if (key === 'system-config') {
        return Promise.resolve({
          machineLearning: { clip: { modelName: 'quiet-model' } },
          nightlyTasks: { quietHours: true, startTime: '02:00', endTime: '05:00' },
        } as never);
      }
      return Promise.resolve(null);
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-31T15:00:00.000Z'));
      await expect(sut.handleAutomaticTagCleanup()).resolves.toBe(JobStatus.Skipped);
      expect(mocks.tag.getTaggedEmbeddings).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith(
        expect.objectContaining({
          name: JobName.AutomaticTagCleanup,
          data: expect.objectContaining({ delay: expect.any(Number) }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
