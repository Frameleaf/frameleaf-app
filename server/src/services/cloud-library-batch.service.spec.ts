import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaOperation } from 'src/repositories/media-operation.repository.js';
import {
  JobName,
  JobStatus,
  MediaOperationKind,
  MlAdmissionRefusal,
  MlWorkload,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { CloudLibraryBatchService } from 'src/services/cloud-library-batch.service.js';
import { SmartInfoService } from 'src/services/smart-info.service.js';
import {
  type CloudLibraryItem,
  type CloudLibrarySnapshot,
  emptyCloudLibraryResult,
} from 'src/utils/cloud-library-batch.js';
import { localPinnedIdentity, localPinnedProfile } from 'src/utils/cloud-model-identity.js';
import { FrameleafCloudError, errorEnvelopeSchema } from 'src/utils/frameleaf-cloud.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const SIGLIP = 'ViT-B-16-SigLIP-384__webli';
const now = new Date('2026-10-18T12:00:00.000Z');

const f32 = (values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  for (const [index, value] of values.entries()) {
    bytes.writeFloatLE(value, index * 4);
  }
  return { dim: values.length, encoding: 'f32le-base64' as const, data: bytes.toString('base64') };
};

const snapshot = (overrides: Partial<CloudLibrarySnapshot> = {}): CloudLibrarySnapshot => ({
  version: 1,
  workload: 'clip',
  destinationId: mlDestinationStub.frameleafCloudConsented.id,
  assetIds: ['asset-1'],
  modelSku: 'ms_C11P0000',
  modelName: SIGLIP,
  packKey: 'clip-ms_C11P0000',
  ...overrides,
});

/** The cloud destination as a check that found this server's own models left it. */
const matchedCloud = {
  ...mlDestinationStub.frameleafCloudConsented,
  workloads: [...mlDestinationStub.frameleafCloudConsented.workloads, MlWorkload.Clip, MlWorkload.Face],
  lastProbeCloud: {
    ...mlDestinationStub.frameleafCloudConsented.lastProbeCloud!,
    localModels: { [MlWorkload.Clip]: 'ms_C11P0000' },
  },
};

describe(CloudLibraryBatchService.name, () => {
  let sut: CloudLibraryBatchService;
  let mocks: ServiceMocks;
  let queue: { items: Array<{ assetId: string; ownerId: string; workload: 'clip' | 'face'; queuedAt: string }> };

  const routeTo = (destination: typeof mlDestinationStub.local) => {
    mocks.mlDestination.getRoute.mockImplementation((workload) =>
      Promise.resolve({ workload, destinationId: destination.id, modelId: null, updatedAt: new Date() }),
    );
    mocks.mlDestination.getById.mockResolvedValue(destination);
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(CloudLibraryBatchService));
    queue = { items: [] };
    mocks.systemMetadata.get.mockImplementation(
      (key) =>
        Promise.resolve(
          key === SystemMetadataKey.FrameleafCloudLibraryQueue
            ? queue
            : key === SystemMetadataKey.SystemConfig
              ? { machineLearning: { clip: { modelName: SIGLIP } } } // a search model Frameleaf Cloud runs
              : null,
        ) as never,
    );
    mocks.mediaOperation.createCloudDescriptionBatches.mockResolvedValue([]);
    mocks.mediaOperation.getOpenCloudLibraryAssetIds.mockResolvedValue(new Set());
    mocks.mediaOperation.fail.mockResolvedValue('failed');
  });

  describe('the timer (FL-2109)', () => {
    const url = 'https://cloud.example.test';
    const tick = async (link: object | null, unfinished: string[] = []) => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ frameleafCloud: { ...mockEnvData({}).frameleafCloud, url } }));
      mocks.systemMetadata.get.mockImplementation(
        (key) => Promise.resolve(key === SystemMetadataKey.FrameleafCloudLink ? link : null) as never,
      );
      mocks.mediaOperation.listUnfinishedOfKinds.mockResolvedValue(unfinished.map((id) => ({ id })) as never);
      mocks.cron.create.mockReturnValue();
      mocks.job.queue.mockResolvedValue();
      mocks.job.clearRepeatedFailures.mockResolvedValue(0);
      sut.onBootstrap();
      const { onTick } = mocks.cron.create.mock.calls[0][0];
      await (onTick as () => unknown)();
      await new Promise((resolve) => setImmediate(resolve));
    };
    const pass = { name: JobName.CloudMlLibraryBatch, data: {} };

    it('queues a pass while linked', async () => {
      await tick({ status: 'linked', cloudUrl: url, instanceId: 'x' });
      expect(mocks.job.queue).toHaveBeenCalledWith(pass);
    });

    it.each([null, { status: 'revoked', cloudUrl: url }])(
      'queues none without a link, and clears old failures',
      async (link) => {
        await tick(link);
        expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(mocks.job.clearRepeatedFailures).toHaveBeenCalledWith(JobName.CloudMlLibraryBatch);
      },
    );

    it('keeps going after an unlink until the batches left behind are settled', async () => {
      await tick({ status: 'revoked', cloudUrl: url }, ['batch']);
      expect(mocks.job.queue).toHaveBeenCalledWith(pass);
    });
  });

  describe('making batches', () => {
    it("batches an owner's waiting photos with the catalogue model matching this server's own", async () => {
      routeTo(matchedCloud);
      queue.items = Array.from({ length: 50 }, (_, index) => ({
        assetId: `a${index}`,
        ownerId: 'owner',
        workload: 'clip' as const,
        queuedAt: now.toISOString(),
      }));

      await sut.batchQueued(now);

      const [operations] = mocks.mediaOperation.createCloudDescriptionBatches.mock.calls[0];
      expect(operations).toHaveLength(1);
      expect(operations[0]).toMatchObject({
        kind: MediaOperationKind.CloudLibraryBatch,
        ownerId: 'owner',
        snapshot: { workload: 'clip', modelSku: 'ms_C11P0000', modelName: SIGLIP },
      });
      expect((operations[0].snapshot as unknown as CloudLibrarySnapshot).assetIds).toHaveLength(50);
    });

    it('waits while too few photos have waited too little, and while no model matches this server', async () => {
      routeTo(matchedCloud);
      queue.items = [{ assetId: 'a', ownerId: 'owner', workload: 'clip', queuedAt: now.toISOString() }];
      await sut.batchQueued(now);
      expect(mocks.mediaOperation.createCloudDescriptionBatches).not.toHaveBeenCalled();

      routeTo({ ...matchedCloud, lastProbeCloud: { ...matchedCloud.lastProbeCloud, localModels: {} } });
      queue.items = [{ assetId: 'a', ownerId: 'owner', workload: 'clip', queuedAt: '2026-10-18T00:00:00.000Z' }];
      await sut.batchQueued(now);
      expect(mocks.mediaOperation.createCloudDescriptionBatches).not.toHaveBeenCalled();
    });

    it("gives photos back to their own jobs when search uses a person's own model", async () => {
      routeTo(matchedCloud);
      mocks.systemMetadata.get.mockImplementation(
        (key) =>
          Promise.resolve(
            key === SystemMetadataKey.FrameleafCloudLibraryQueue
              ? queue
              : key === SystemMetadataKey.SystemConfig
                ? { machineLearning: { clip: { modelName: 'someone/my-model' } } }
                : null,
          ) as never,
      );
      queue.items = [{ assetId: 'a', ownerId: 'owner', workload: 'clip', queuedAt: '2026-10-18T00:00:00.000Z' }];

      await sut.batchQueued(now);

      expect(mocks.mediaOperation.createCloudDescriptionBatches.mock.calls[0][0]).toEqual([]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SmartSearch, data: { id: 'a' } }]);
    });

    it('gives the photos of someone who now keeps theirs at home back to their own jobs (FL-1484)', async () => {
      routeTo(matchedCloud);
      mocks.user.getCloudProcessingOptOuts.mockResolvedValue(new Set(['emma']));
      queue.items = [
        ...Array.from({ length: 50 }, (_, index) => ({
          assetId: `t${index}`,
          ownerId: 'taylor',
          workload: 'clip' as const,
          queuedAt: now.toISOString(),
        })),
        { assetId: 'e', ownerId: 'emma', workload: 'clip', queuedAt: now.toISOString() },
      ];

      await sut.batchQueued(now);

      const [operations] = mocks.mediaOperation.createCloudDescriptionBatches.mock.calls[0];
      expect(operations.map(({ ownerId }) => ownerId)).toEqual(['taylor']);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SmartSearch, data: { id: 'e' } }]);
    });

    it('gives the photos back to their own jobs once the work is routed home', async () => {
      routeTo(mlDestinationStub.local);
      queue.items = [{ assetId: 'a', ownerId: 'owner', workload: 'face', queuedAt: now.toISOString() }];

      await sut.batchQueued(now);

      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.AssetDetectFaces, data: { id: 'a' } }]);
    });
  });

  describe('queues paused in Job manager', () => {
    const batch = (workload: 'clip' | 'face') =>
      ({
        id: `batch-${workload}`,
        ownerId: 'owner',
        kind: MediaOperationKind.CloudLibraryBatch,
        snapshot: snapshot({ workload }),
        result: emptyCloudLibraryResult(['asset-1']),
      }) as unknown as MediaOperation;

    beforeEach(() => {
      mocks.mediaOperation.getUnreleasedRemoteOperations.mockResolvedValue([]);
      mocks.mediaOperation.listCloudDescriptionPendingReleases.mockResolvedValue([]);
    });

    it('claims nothing while both Smart search and Face detection are paused', async () => {
      mocks.job.isPaused.mockResolvedValue(true);
      await sut.runPass(now);
      expect(mocks.mediaOperation.claimNext).not.toHaveBeenCalled();
    });

    it("claims only the other kind's batches while one queue is paused, so paused ones never use up a pass", async () => {
      mocks.job.isPaused.mockImplementation((name) => Promise.resolve(name === QueueName.FaceDetection));
      mocks.mediaOperation.claimNext
        .mockResolvedValueOnce({ operation: batch('clip'), claimToken: 'claim-clip' })
        .mockResolvedValue(undefined);
      const step = vi.spyOn(sut, 'step').mockResolvedValue(undefined as never);

      await sut.runPass(now);

      expect(mocks.mediaOperation.claimNext).toHaveBeenCalledWith(
        expect.objectContaining({ snapshotWorkloads: ['clip'] }),
      );
      expect(mocks.mediaOperation.requeue).not.toHaveBeenCalled();
      expect(step).toHaveBeenCalledTimes(1);
      expect(step).toHaveBeenCalledWith(expect.objectContaining({ id: 'batch-clip' }), 'claim-clip', now);
      step.mockRestore();
    });

    it('claims every kind when neither queue is paused', async () => {
      mocks.job.isPaused.mockResolvedValue(false);
      mocks.mediaOperation.claimNext.mockResolvedValue(undefined);

      await sut.runPass(now);

      expect(mocks.mediaOperation.claimNext).toHaveBeenCalledWith(
        expect.not.objectContaining({ snapshotWorkloads: expect.anything() }),
      );
    });
  });

  describe('steps', () => {
    it('stops a batch whose work is routed elsewhere now, sending nothing and giving the photos back', async () => {
      routeTo(mlDestinationStub.local);
      const operation = {
        id: 'batch-1',
        ownerId: 'owner',
        kind: MediaOperationKind.CloudLibraryBatch,
        snapshot: snapshot(),
        result: emptyCloudLibraryResult(['asset-1']),
      } as unknown as MediaOperation;

      await sut.step(operation, 'claim-1', now);

      expect(mocks.mediaOperation.fail).toHaveBeenCalledWith(
        'batch-1',
        'claim-1',
        expect.objectContaining({ errorCode: 'cloud_library_turned_off' }),
        { retry: false },
      );
      expect(mocks.frameleafCloudMl.createEstimate).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.SmartSearch, data: { id: 'asset-1' } }]);
    });
  });

  describe('refusals', () => {
    type Refuse = (run: unknown, refusal: unknown) => Promise<void>;
    const refuse = () => (sut as unknown as { refuse: Refuse }).refuse.bind(sut);
    const run = () => ({
      operation: { id: 'batch-1', ownerId: 'owner' },
      claimToken: 'claim-1',
      snapshot: snapshot({ assetIds: ['asset-1', 'asset-2', 'asset-3'] }),
      result: {
        ...emptyCloudLibraryResult(['asset-1', 'asset-2', 'asset-3']),
        items: [
          { assetId: 'asset-1', inputId: 'p1' },
          { assetId: 'asset-2', inputId: 'p2', refused: 'locked' },
          { assetId: 'asset-3', inputId: 'p3', outcome: 'stored' },
        ],
      },
      now,
    });
    const refusal = (transient: boolean) =>
      Object.assign(new Error('Frameleaf Cloud is unavailable'), { code: 'cloud_library_unavailable', transient });

    beforeEach(() => {
      mocks.mediaOperation.setBulkResult.mockResolvedValue({ status: 'rendering' } as never);
    });

    it('takes the one automatic retry for a transient refusal, giving nothing back yet', async () => {
      mocks.mediaOperation.fail.mockResolvedValue('retrying');

      await refuse()(run(), refusal(true));

      expect(mocks.mediaOperation.fail).toHaveBeenCalledWith(
        'batch-1',
        'claim-1',
        expect.objectContaining({ errorCode: 'cloud_library_unavailable' }),
        { retry: true, resumable: true },
      );
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('waits out the AI Wallet velocity limit as the cloud asked, instead of failing and giving photos back', () => {
      type PausedWait = (run: unknown, error: unknown) => { until: Date; message: string } | null;
      const velocity = new FrameleafCloudError(
        MlAdmissionRefusal.QuotaExceeded,
        429,
        'Try again later.',
        {
          code: 'velocity-limit',
          message: 'Try again later.',
          retryable: true,
          refusal: 'budget-exceeded',
          detail: null,
          data: {},
          requestId: null,
        },
        null,
        600,
      );

      const wait = (sut as unknown as { pausedWait: PausedWait }).pausedWait.bind(sut)(run(), velocity);

      expect(wait).toMatchObject({ until: new Date(now.getTime() + 600_000), message: 'Try again later.' });
    });

    it('waits out a rate limit in the middle of an upload, keeping its cloud job and what is uploaded (FL-2414)', async () => {
      type PausedWait = (run: unknown, error: unknown) => Error | null;
      const limited = new FrameleafCloudError(
        MlAdmissionRefusal.QuotaExceeded,
        429,
        'Try again in a minute.',
        errorEnvelopeSchema.parse({ code: 'rate-limited', retryable: true }),
        null,
        37,
      );
      const uploading = run() as { result: object };
      const uploads = { p1: { done: true, parts: [] } };
      uploading.result = { ...uploading.result, phase: 'submitted', job: { jobId: 'job-1' }, uploads };

      const wait = (sut as unknown as { pausedWait: PausedWait }).pausedWait.bind(sut)(uploading, limited);
      await refuse()(uploading, wait!);

      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.requeue).toHaveBeenCalledWith('batch-1', 'claim-1', {
        delayMs: 37_000,
        returnAttempt: true,
      });
      expect(uploading.result).toMatchObject({ phase: 'submitted', job: { jobId: 'job-1' }, uploads });
    });

    it('cancels a running cloud job and releases it only once it ended, leaving it to the cleanup pass', async () => {
      type Release = (gateway: unknown, operationId: string, jobId: string, cancel: boolean) => Promise<boolean>;
      const release = (sut as unknown as { release: Release }).release.bind(sut);
      mocks.frameleafCloudMl.cancelJob.mockResolvedValue();
      mocks.frameleafCloudMl.deleteJob.mockResolvedValue();
      mocks.frameleafCloudMl.getJob.mockResolvedValueOnce({ status: 'running' } as never);

      await expect(release({}, 'batch-1', 'job-1', true)).resolves.toBe(false);
      expect(mocks.frameleafCloudMl.cancelJob).toHaveBeenCalledWith({}, 'job-1');
      expect(mocks.frameleafCloudMl.deleteJob).not.toHaveBeenCalled();
      expect(mocks.logger.warn).not.toHaveBeenCalled();

      mocks.frameleafCloudMl.getJob.mockResolvedValueOnce({ status: 'cancelled' } as never);
      await expect(release({}, 'batch-1', 'job-1', true)).resolves.toBe(true);
      expect(mocks.frameleafCloudMl.deleteJob).toHaveBeenCalledWith({}, 'job-1');
      expect(mocks.mediaOperation.markRemoteReleased).toHaveBeenCalledWith('batch-1');
    });

    it('gives a photo whose preview could not be prepared back to its own job on this server', async () => {
      type Estimate = (run: unknown, gateway: unknown) => Promise<void>;
      mocks.mediaOperation.getLockedAssetIds.mockResolvedValue(new Set());
      mocks.assetJob.getForImageEnrichment.mockResolvedValue({
        ownerId: 'owner',
        deletedAt: null,
        status: 'active',
        visibility: 'timeline',
      } as never);
      mocks.assetJob.getForClipEncoding.mockResolvedValue({ files: [{ path: '/preview.jpeg' }] } as never);
      mocks.storage.readFile.mockRejectedValue(new Error('EIO'));
      const batch = { ...run(), result: emptyCloudLibraryResult(['asset-1']), snapshot: snapshot() };

      await (sut as unknown as { estimate: Estimate }).estimate.bind(sut)(batch, {});

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.SmartSearch, data: { id: 'asset-1', onThisServer: true } },
      ]);
      expect(mocks.frameleafCloudMl.createEstimate).not.toHaveBeenCalled();
    });

    it('gives the photos a failed batch made nothing for back to their own jobs on this server', async () => {
      await refuse()(run(), refusal(false));

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.SmartSearch, data: { id: 'asset-1', onThisServer: true } },
      ]);
    });

    it('tells administrators when photos set to Frameleaf Cloud are read on this server instead', async () => {
      mocks.user.getList.mockResolvedValue([{ id: 'admin-1', isAdmin: true, deletedAt: null }] as never);

      await refuse()(run(), refusal(false));

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'admin-1',
          title: 'Visual search used this server for some photos',
          data: { link: '/user-settings?area=processing&section=computers' },
          description: expect.stringContaining('1 photo is being read on this server'),
        }),
      );
    });
  });

  describe('results (the identity guard)', () => {
    type WriteResult = (
      snapshot: CloudLibrarySnapshot,
      item: CloudLibraryItem,
      document: unknown,
    ) => Promise<CloudLibraryItem>;
    const writeResult = () => (sut as unknown as { writeResult: WriteResult }).writeResult.bind(sut);
    const item: CloudLibraryItem = { assetId: 'asset-1', inputId: 'p1', previewPath: '/preview.jpeg', checksum: '' };
    const document = (identity: unknown) => {
      const values = Array.from({ length: 768 }, (_, index) => Math.fround(index / 1000));
      const result = {
        schema: 'frameleaf.clip/v1',
        modelSku: 'ms_C11P0000',
        modelRev: 'mr_B2H147RBJBQ0',
        identity,
        items: [{ inputId: 'p1', image: { width: 1440, height: 1080 }, embedding: f32(values), warnings: [] }],
      };
      return { workload: 'clip', result, item: result.items[0] };
    };

    it("stores a result made by this server's own model exactly as its own", async () => {
      const publish = vi.spyOn(SmartInfoService.prototype, 'publishClipEmbedding').mockResolvedValue(JobStatus.Success);

      const written = await writeResult()(snapshot(), item, document(localPinnedIdentity(MlWorkload.Clip, SIGLIP)));

      expect(written.outcome).toBe('stored');
      expect(publish).toHaveBeenCalledWith(
        'asset-1',
        expect.objectContaining({ modelKey: expect.stringMatching(/^clip:[\da-f]{64}$/) }),
        { modelName: SIGLIP, previewPath: '/preview.jpeg' },
      );
      publish.mockRestore();
    });

    it('stores it under the producer key the library already uses, not the newest key of the release', async () => {
      const publish = vi.spyOn(SmartInfoService.prototype, 'publishClipEmbedding').mockResolvedValue(JobStatus.Success);
      const kept = `clip:${'a'.repeat(64)}`;
      mocks.machineLearning.cloudClipStorageKey.mockResolvedValue(kept);

      const written = await writeResult()(snapshot(), item, document(localPinnedIdentity(MlWorkload.Clip, SIGLIP)));

      expect(written.outcome).toBe('stored');
      expect(mocks.machineLearning.cloudClipStorageKey).toHaveBeenCalledWith(
        localPinnedProfile(MlWorkload.Clip, SIGLIP)!.modelKey,
      );
      expect(publish).toHaveBeenCalledWith('asset-1', expect.objectContaining({ modelKey: kept }), expect.anything());
      publish.mockRestore();
    });

    it('leaves the photo to this server when the library’s index is another build of the model', async () => {
      const publish = vi.spyOn(SmartInfoService.prototype, 'publishClipEmbedding');
      mocks.machineLearning.cloudClipStorageKey.mockResolvedValue(undefined);

      const written = await writeResult()(snapshot(), item, document(localPinnedIdentity(MlWorkload.Clip, SIGLIP)));

      expect(written.outcome).toBe('local');
      expect(written.error).toMatch(/another model build/);
      expect(publish).not.toHaveBeenCalled();
      publish.mockRestore();
    });

    it('refuses a result made by another model and leaves the photo to this server', async () => {
      const publish = vi.spyOn(SmartInfoService.prototype, 'publishClipEmbedding');
      const other = { ...localPinnedIdentity(MlWorkload.Clip, SIGLIP)!, revision: 'f'.repeat(40) };

      const written = await writeResult()(snapshot(), item, document(other));

      expect(written.outcome).toBe('local');
      expect(written.error).toMatch(/revision/);
      expect(publish).not.toHaveBeenCalled();
      publish.mockRestore();
    });

    it('leaves a photo without a readable result to this server', async () => {
      const written = await writeResult()(snapshot(), item, { invalid: true });
      expect(written.outcome).toBe('local');
    });
  });
});
