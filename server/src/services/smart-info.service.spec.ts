import { cloneDeep } from 'lodash-es';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { QueueExecution } from 'src/queue/types.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  FrameleafWorker,
  JobName,
  JobStatus,
  MlWorkload,
  VectorIndex,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { CustomClipModelRefusedError } from 'src/repositories/machine-learning.repository.js';
import { SmartInfoService } from 'src/services/smart-info.service.js';
import { CUSTOM_CLIP_MODELS_KEY } from 'src/types.js';
import * as miscUtilsMod from 'src/utils/misc.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import * as configStubMod from 'test/fixtures/system-config.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { getCLIPModelInfo } = miscUtilsMod;
const { AssetFactory } = assetFactoryMod;
const { systemConfigStub } = configStubMod;

const emptyOldConfig = {} as SystemConfig;
const clipConfig = (modelName: string) =>
  ({ machineLearning: { enabled: true, clip: { enabled: true, modelName } } }) as SystemConfig;

const stubCloudRouteFallback = (deps: ServiceMocks) => {
  deps.mlDestination.getById.mockImplementation((id) =>
    Promise.resolve(
      id === mlDestinationStub.local.id ? mlDestinationStub.local : mlDestinationStub.frameleafCloudConsented,
    ),
  );
  deps.mlDestination.getRoute.mockResolvedValue({
    workload: MlWorkload.Clip,
    destinationId: mlDestinationStub.frameleafCloudConsented.id,
    modelId: null,
    updatedAt: new Date(),
  } as never);
  deps.mlDestination.getAll.mockResolvedValue([mlDestinationStub.frameleafCloudConsented, mlDestinationStub.local]);
};

describe('SmartInfoService', suiteBlock_1);
function suiteBlock_1() {
  let service: SmartInfoService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(SmartInfoService);
    service = harness.sut;
    deps = harness.mocks;
    deps.asset.getByIds.mockResolvedValue([AssetFactory.create()]);
    deps.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_5);
  function specCase_5() {
    expect(service).toBeDefined();
  }
  describe('postprocessing image embeddings', suiteBlock_2);
  function suiteBlock_2() {
    const timelineAsset = { id: 'asset', ownerId: 'owner', visibility: AssetVisibility.Timeline };
    it('queues landmark inference after an embedding is stored', specCase_3);
    async function specCase_3() {
      deps.assetJob.getForClipEncoding.mockResolvedValue(timelineAsset as never);
      deps.search.getEmbedding.mockResolvedValue({
        assetId: timelineAsset.id,
        embedding: '[1]',
        producerModelKey: 'producer',
      } as never);
      await service.handlePostprocessClip({ id: timelineAsset.id });
      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.LandmarkInfer,
        data: { id: timelineAsset.id, trigger: 'embedding' },
      });
    }
    it('propagates a computed embedding to live partner copies', specCase_2);
    async function specCase_2() {
      deps.assetJob.getForClipEncoding.mockResolvedValue(timelineAsset as never);
      deps.search.getEmbedding.mockResolvedValue({
        assetId: timelineAsset.id,
        embedding: '[1]',
        producerModelKey: null,
      } as never);
      deps.partnerOrigin.getLiveCopyIds.mockResolvedValue(['copy']);
      await service.handlePostprocessClip({ id: timelineAsset.id });
      expect(deps.partnerOrigin.getLiveCopyIds).toHaveBeenCalledWith(timelineAsset.id);
      expect(deps.job.queueOutsideRun).toHaveBeenCalledWith([{ name: JobName.SmartSearch, data: { id: 'copy' } }]);
    }
    it('rejects adoption when the stored producer model key changed during postprocessing', specCase_4);
    async function specCase_4() {
      deps.assetJob.getForClipEncoding.mockResolvedValue(timelineAsset as never);
      const initialRow = { assetId: timelineAsset.id, embedding: '[1]', producerModelKey: 'producer-before' };
      deps.search.getEmbedding
        .mockResolvedValueOnce(initialRow as never)
        .mockResolvedValue({ ...initialRow, producerModelKey: 'producer-after' } as never);

      const execution = {
        claim: { id: 'job', token: 'token' },
        signal: new AbortController().signal,
        adoptions: [],
        followups: [],
        buffering: false,
      } as unknown as QueueExecution;

      await queueExecution.run(execution, () => service.handlePostprocessClip({ id: timelineAsset.id }));

      await expect(execution.adoptions[0]({} as never)).rejects.toThrow('CLIP embedding changed');
    }
  }

  describe('CLIP configuration validation', suiteBlock_5);
  function suiteBlock_5() {
    it.each(['ViT-B-16__openai', 'immich-app/ViT-B-16__openai'])(
      'accepts built-in CLIP model %s',
      async (modelName) => {
        await expect(
          service.onConfigValidate({
            newConfig: { machineLearning: { clip: { modelName } } } as SystemConfig,
            oldConfig: emptyOldConfig,
          }),
        ).resolves.toBeUndefined();
        expect(deps.machineLearning.assertClipModel).toHaveBeenCalledWith(modelName);
      },
    );

    it('rejects an unrecognized CLIP model name', specCase_6);
    async function specCase_6() {
      const validateInput = {
        newConfig: { machineLearning: { clip: { modelName: 'test-model' } } } as SystemConfig,
        oldConfig: emptyOldConfig,
      };
      await expect(service.onConfigValidate(validateInput)).rejects.toThrow('Unknown CLIP model: test-model');
    }

    it('blocks config saves when the desktop vector index cannot be read', specCase_7);
    async function specCase_7() {
      deps.machineLearning.assertClipModel.mockRejectedValue(new Error('desktop_clip_index_invalid'));
      const validateInput = {
        newConfig: systemConfigStub.machineLearningEnabled as SystemConfig,
        oldConfig: emptyOldConfig,
      };
      await expect(service.onConfigValidate(validateInput)).rejects.toThrow('desktop_clip_index_invalid');
    }
  }
  describe('CLIP configuration initialization', suiteBlock_8);
  function suiteBlock_8() {
    it('aborts startup without clearing vectors if desktop index validation fails', specCase_8);
    async function specCase_8() {
      deps.machineLearning.assertClipModel.mockRejectedValue(new Error('desktop_clip_index_invalid'));
      await expect(
        service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig }),
      ).rejects.toThrow('desktop_clip_index_invalid');
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    }

    it('clears search embeddings when the desktop index is stale for the configured model', specCase_12);
    async function specCase_12() {
      deps.database.getDimensionSize.mockResolvedValue(512);
      deps.machineLearning.clipIndexStale.mockResolvedValue(true);

      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig });

      expect(deps.machineLearning.clipIndexStale).toHaveBeenCalledWith(
        systemConfigStub.machineLearningEnabled.machineLearning!.clip!.modelName,
      );
      expect(deps.database.deleteAllSearchEmbeddings).toHaveBeenCalledOnce();
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
    }

    it('preserves an already-admitted CLIP model on boot when system-config has no explicit clip.modelName', async () => {
      const storedMetadata = new Map<string, unknown>([['system-config', { trash: { days: 45 } }]]);
      deps.systemMetadata.get.mockImplementation((key) => Promise.resolve(storedMetadata.get(key) as never));
      deps.systemMetadata.set.mockImplementation((key, value) => {
        storedMetadata.set(key, value);
        return Promise.resolve();
      });
      deps.machineLearning.admittedClipModelName.mockResolvedValue('ViT-B-32__openai');
      deps.database.getDimensionSize.mockResolvedValue(512);
      deps.machineLearning.clipIndexStale.mockResolvedValue(false);

      const bootConfig = cloneDeep(systemConfigStub.machineLearningEnabled) as SystemConfig;
      bootConfig.machineLearning.clip.modelName = 'ViT-B-16-SigLIP-384__webli';

      await service.onConfigInit({ newConfig: bootConfig });

      expect(storedMetadata.get('system-config')).toMatchObject({
        trash: { days: 45 },
        machineLearning: { clip: { modelName: 'ViT-B-32__openai' } },
      });
      expect(deps.machineLearning.setup).toHaveBeenCalledWith(
        expect.objectContaining({
          clip: expect.objectContaining({ modelName: 'ViT-B-32__openai' }),
        }),
      );
      expect(deps.machineLearning.clipIndexStale).toHaveBeenCalledWith('ViT-B-32__openai');
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    });

    it('still reconciles to an explicitly saved clip.modelName even if an older model was admitted', async () => {
      deps.systemMetadata.get.mockResolvedValue({
        machineLearning: { clip: { modelName: 'ViT-B-16-SigLIP-384__webli' } },
      } as never);
      deps.machineLearning.admittedClipModelName.mockResolvedValue('ViT-B-32__openai');
      deps.database.getDimensionSize.mockResolvedValue(512);
      deps.machineLearning.clipIndexStale.mockResolvedValue(true);

      const bootConfig = cloneDeep(systemConfigStub.machineLearningEnabled) as SystemConfig;
      bootConfig.machineLearning.clip.modelName = 'ViT-B-16-SigLIP-384__webli';

      await service.onConfigInit({ newConfig: bootConfig });

      expect(deps.machineLearning.clipIndexStale).toHaveBeenCalledWith('ViT-B-16-SigLIP-384__webli');
      expect(deps.database.setDimensionSize).toHaveBeenCalledWith(768);
    });

    it('backfills producer keys on legacy local embeddings in batches (FL-2056)', specCase_17);
    async function specCase_17() {
      const storageKey = `clip:${'a'.repeat(64)}`;
      deps.database.getDimensionSize.mockResolvedValue(512);
      deps.machineLearning.localClipStorageKey.mockResolvedValue(storageKey);
      deps.search.keyLegacyEmbeddings.mockResolvedValueOnce(10_000).mockResolvedValueOnce(3).mockResolvedValue(0);

      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig });
      expect(deps.machineLearning.localClipStorageKey).toHaveBeenCalledWith(
        systemConfigStub.machineLearningEnabled.machineLearning!.clip!.modelName,
      );
      expect(deps.search.keyLegacyEmbeddings).toHaveBeenCalledTimes(3);
      expect(deps.search.keyLegacyEmbeddings).toHaveBeenCalledWith(storageKey, 10_000);
    }

    it('skips backfilling legacy embeddings when no pinned local storage key exists (FL-2056)', specCase_9);
    async function specCase_9() {
      deps.database.getDimensionSize.mockResolvedValue(512);
      deps.machineLearning.localClipStorageKey.mockResolvedValue(undefined);
      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig });
      expect(deps.search.keyLegacyEmbeddings).not.toHaveBeenCalled();
    }

    it('does nothing during startup when machine learning is disabled', async () => {
      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningDisabled as SystemConfig });

      expect(deps.database.getDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
      expect(deps.database.prewarm).not.toHaveBeenCalled();
    });

    it('reads the search index into memory without holding up startup (FL-2439)', async () => {
      deps.database.prewarm.mockReturnValue(new Promise(() => {}));
      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig });
      expect(deps.database.prewarm).toHaveBeenCalledExactlyOnceWith(VectorIndex.Clip);
    });

    it('logs an error and continues startup when config names an unknown model (FL-2087)', specCase_1);
    async function specCase_1() {
      const badConfig = cloneDeep(systemConfigStub.machineLearningEnabled) as SystemConfig;
      badConfig.machineLearning.clip.modelName = 'ViT-B-99__typo';
      await expect(service.onConfigInit({ newConfig: badConfig })).resolves.toBeUndefined();
      expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('Unknown CLIP model: ViT-B-99__typo'));
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    }
    it('leaves vector dimensions untouched when DB and model dimensions match', specCase_10);
    async function specCase_10() {
      deps.database.getDimensionSize.mockResolvedValue(512);
      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig });
      expect(deps.database.getDimensionSize).toHaveBeenCalledTimes(1);
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    }
    it('resizes DB vector dimensions when model dimension differs', specCase_11);
    async function specCase_11() {
      deps.database.getDimensionSize.mockResolvedValue(768);
      await service.onConfigInit({ newConfig: systemConfigStub.machineLearningEnabled as SystemConfig });
      expect(deps.database.getDimensionSize).toHaveBeenCalledTimes(1);
      expect(deps.database.setDimensionSize).toHaveBeenCalledWith(512);
    }
  }
  describe('CLIP configuration updates', suiteBlock_12);
  function suiteBlock_12() {
    it('skips dimension checks when machine learning is disabled', specCase_13);
    async function specCase_13() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);
      const disabledConfig = systemConfigStub.machineLearningDisabled as SystemConfig;
      await service.onConfigUpdate({ newConfig: disabledConfig, oldConfig: disabledConfig });
      expect(deps.systemMetadata.get).not.toHaveBeenCalled();
      expect(deps.database.getDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    }
    it('keeps existing embeddings when model and DB dimensions are unchanged', specCase_14);
    async function specCase_14() {
      deps.database.getDimensionSize.mockResolvedValue(512);
      const sameModel = { newConfig: clipConfig('ViT-B-16__openai'), oldConfig: clipConfig('ViT-B-16__openai') };
      await service.onConfigUpdate(sameModel);
      expect(deps.database.getDimensionSize).toHaveBeenCalledTimes(1);
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    }
    it('updates DB vector dimension when switching to a higher-dimension model', specCase_15);
    async function specCase_15() {
      deps.database.getDimensionSize.mockResolvedValue(512);
      const biggerModel = {
        newConfig: clipConfig('ViT-L-14-quickgelu__dfn2b'),
        oldConfig: clipConfig('ViT-B-16__openai'),
      };
      await service.onConfigUpdate(biggerModel);
      expect(deps.database.getDimensionSize).toHaveBeenCalledTimes(1);
      expect(deps.database.setDimensionSize).toHaveBeenCalledWith(768);
    }
    it('clears embeddings when switching to a different model of the same dimension', specCase_16);
    async function specCase_16() {
      deps.database.getDimensionSize.mockResolvedValue(512);
      const sameDimSwap = { newConfig: clipConfig('ViT-B-32__openai'), oldConfig: clipConfig('ViT-B-16__openai') };
      await service.onConfigUpdate(sameDimSwap);
      expect(deps.database.deleteAllSearchEmbeddings).toHaveBeenCalled();
      expect(deps.database.getDimensionSize).toHaveBeenCalledTimes(1);
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
    }
  }

  describe('queuing CLIP encoding jobs', suiteBlock_17);
  function suiteBlock_17() {
    beforeEach(setupHook_18);
    function setupHook_18() {
      deps.database.getDimensionSize.mockResolvedValue(768);
    }

    it('skips queuing when machine learning is disabled', specCase_19);
    async function specCase_19() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(service.handleQueueEncodeClip({})).resolves.toBe(JobStatus.Skipped);

      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.assetJob.selectionForEncodeClip).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).not.toHaveBeenCalled();
    }

    it.each([
      { label: 'queues only assets missing embeddings when force is false', force: false },
      { label: 'queues all assets without wiping existing embeddings when force is true', force: true },
    ])('$label', async ({ force }) => {
      const sample = AssetFactory.create();
      const selection = { selected: [sample] } as never;
      deps.assetJob.selectionForEncodeClip.mockReturnValue(selection);

      await service.handleQueueEncodeClip({ force });

      expect(deps.assetJob.selectionForEncodeClip).toHaveBeenCalledWith(force);
      expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.SmartSearch, selection);
      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      if (force) {
        expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
      }
    });
  }

  describe('encoding CLIP embeddings for assets', suiteBlock_20);
  function suiteBlock_20() {
    it('skips encoding when machine learning is disabled', specCase_21);
    async function specCase_21() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(service.handleEncodeClip({ id: 'asset-123' })).resolves.toEqual(JobStatus.Skipped);

      expect(deps.assetJob.getForClipEncoding).not.toHaveBeenCalled();
      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
      expect(deps.search.upsert).not.toHaveBeenCalled();
    }

    it('skips assets without a preview image file', specCase_22);
    async function specCase_22() {
      const item = AssetFactory.create();
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);

      await expect(service.handleEncodeClip({ id: item.id })).resolves.toEqual(JobStatus.Skipped);

      expect(deps.search.upsert).not.toHaveBeenCalled();
      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
    }

    it.each([true, false])(
      'has a copy given its source embedding checked for duplicates only when it never was: %s (FL-2506)',
      async (needed) => {
        const copy = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
        deps.assetJob.getForClipEncoding.mockResolvedValue(copy);
        deps.partnerOrigin.getLiveSourceId.mockResolvedValue('source');
        deps.partnerOrigin.needsDuplicateCheck.mockResolvedValue(needed);
        deps.search.getEmbedding.mockResolvedValue({
          assetId: 'source',
          embedding: '[1]',
          producerModelKey: null,
        } as never);

        await expect(service.handleEncodeClip({ id: copy.id })).resolves.toEqual(JobStatus.Success);

        const checks = deps.job.queue.mock.calls.filter(([job]) => job.name === JobName.AssetDetectDuplicates);
        expect(checks).toEqual(needed ? [[{ name: JobName.AssetDetectDuplicates, data: { id: copy.id } }]] : []);
      },
    );

    it('reuses the live source embedding for a partner copy instead of re-encoding', specCase_23);
    async function specCase_23() {
      const copy = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(copy);
      deps.partnerOrigin.getLiveSourceId.mockResolvedValue('source');
      deps.search.getEmbedding.mockResolvedValueOnce(undefined);
      await expect(service.handleEncodeClip({ id: copy.id })).resolves.toEqual(JobStatus.Skipped);
      expect(deps.search.upsert).not.toHaveBeenCalled();

      deps.search.getEmbedding.mockResolvedValue({
        assetId: 'source',
        embedding: '[1]',
        producerModelKey: null,
      } as never);
      await expect(service.handleEncodeClip({ id: copy.id })).resolves.toEqual(JobStatus.Success);
      expect(deps.search.getEmbedding).toHaveBeenCalledWith('source');
      expect(deps.search.upsert).toHaveBeenCalledWith(copy.id, '[1]');
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.SmartSearchPostprocess, data: { id: copy.id } });
      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
    }

    it('encodes the preview, upserts the vector, and queues postprocessing', specCase_24);
    async function specCase_24() {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.machineLearning.encodeImage.mockResolvedValue('[0.01, 0.02, 0.03]');
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);

      await expect(service.handleEncodeClip({ id: item.id })).resolves.toEqual(JobStatus.Success);

      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedModel = expect.objectContaining({ modelName: 'ViT-B-16-SigLIP-384__webli' });
      expect(deps.machineLearning.encodeImage).toHaveBeenCalledWith(expectedDest, item.files[0].path, expectedModel);
      expect(deps.search.upsert).toHaveBeenCalledWith(item.id, '[0.01, 0.02, 0.03]');
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.SmartSearchPostprocess, data: { id: item.id } });
    }
    it('skips individual encoding when the route targets Frameleaf Cloud batches (FL-455)', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);
      deps.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);

      await expect(service.handleEncodeClip({ id: item.id })).resolves.toEqual(JobStatus.Skipped);

      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
      expect(deps.search.upsert).not.toHaveBeenCalled();
    });

    it('routes custom search models to local ML even when CLIP is routed to Frameleaf Cloud', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);
      deps.machineLearning.encodeImage.mockResolvedValue('[0.01, 0.02, 0.03]');
      deps.systemMetadata.get.mockResolvedValue({
        machineLearning: { clip: { modelName: 'someone/my-search-model' } },
      });
      stubCloudRouteFallback(deps);

      await expect(service.handleEncodeClip({ id: item.id })).resolves.toEqual(JobStatus.Success);

      expect(deps.machineLearning.encodeImage).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: mlDestinationStub.local.id }),
        item.files[0].path,
        expect.objectContaining({ modelName: 'someone/my-search-model' }),
      );
    });

    it('encodes locally when onThisServer is requested after a Frameleaf Cloud refusal (FL-455)', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);
      deps.machineLearning.encodeImage.mockResolvedValue('[0.01, 0.02, 0.03]');
      stubCloudRouteFallback(deps);

      await expect(service.handleEncodeClip({ id: item.id, onThisServer: true })).resolves.toEqual(JobStatus.Success);

      expect(deps.machineLearning.encodeImage).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: mlDestinationStub.local.id }),
        item.files[0].path,
        expect.anything(),
      );
      expect(deps.search.upsert).toHaveBeenCalledWith(item.id, '[0.01, 0.02, 0.03]');
    });

    it('publishes a Frameleaf Cloud embedding only when previewPath matches (FL-455)', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);
      const payload = { embedding: '[0.5]', modelKey: `clip:${'a'.repeat(64)}` };

      await expect(
        service.publishClipEmbedding(item.id, payload, {
          modelName: 'ViT-B-16-SigLIP-384__webli',
          previewPath: 'other',
        }),
      ).resolves.toBe(JobStatus.Skipped);
      expect(deps.search.upsert).not.toHaveBeenCalled();

      await expect(
        service.publishClipEmbedding(item.id, payload, {
          modelName: 'ViT-B-16-SigLIP-384__webli',
          previewPath: item.files[0].path,
        }),
      ).resolves.toBe(JobStatus.Success);
      expect(deps.search.upsert).toHaveBeenCalledWith(item.id, payload);
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.SmartSearchPostprocess, data: { id: item.id } });
    });

    it('skips hidden assets without calling machine learning', specCase_25);
    async function specCase_25() {
      const previewSpec = { type: AssetFileType.Preview };
      const hidden = AssetFactory.from({ visibility: AssetVisibility.Hidden }).file(previewSpec).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(hidden);
      await expect(service.handleEncodeClip({ id: hidden.id })).resolves.toEqual(JobStatus.Skipped);
      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
      expect(deps.search.upsert).not.toHaveBeenCalled();
    }
    it('waits on missing previews only when a preview may still arrive, and skips hidden or damaged items', async () => {
      const execution = {
        claim: { id: 'job', token: 'token', data: {} },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;
      const runEncode = (id: string) => queueExecution.run(execution, () => service.handleEncodeClip({ id }));

      const hiddenItem = AssetFactory.from({ visibility: AssetVisibility.Hidden }).build();
      deps.assetJob.getForClipEncoding.mockResolvedValue(hiddenItem);
      await expect(runEncode('hidden')).resolves.toBe(JobStatus.Skipped);

      deps.assetJob.getForClipEncoding.mockResolvedValue(AssetFactory.from().build());
      await expect(runEncode('pending')).rejects.toThrow(JobDependencyUnavailable);

      deps.job.previewMayArrive.mockResolvedValue(false);
      await expect(runEncode('damaged')).resolves.toBe(JobStatus.Skipped);
      expect(deps.job.previewMayArrive).toHaveBeenCalledWith('damaged');
      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
    });

    it('makes an ephemeral preview for an on-demand library asset and saves its embedding (FL-2033)', async () => {
      const item = AssetFactory.from().build();
      const payload = '[0.1, 0.2, 0.3]';
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);
      deps.asset.getForOnDemandThumbnail.mockResolvedValue({
        id: item.id,
        ownerId: item.ownerId,
        type: AssetType.Image,
        isEdited: false,
        originalPath: '/library/photo.jpg',
        isLocked: false,
      });
      deps.machineLearning.encodeImage.mockResolvedValue(payload);

      await expect(service.handleEncodeClip({ id: item.id })).resolves.toBe(JobStatus.Success);

      expect(deps.media.generateThumbnail).toHaveBeenCalledOnce();
      expect(deps.machineLearning.encodeImage).toHaveBeenCalledOnce();
      expect(deps.search.upsert).toHaveBeenCalledWith(item.id, payload);
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.SmartSearchPostprocess, data: { id: item.id } });
    });

    it('fails when the asset cannot be found and has not been deleted', specCase_26);
    async function specCase_26() {
      deps.assetJob.getForClipEncoding.mockResolvedValue(undefined);
      deps.assetJob.isGone.mockResolvedValue(false);
      await expect(service.handleEncodeClip({ id: 'missing-id' })).resolves.toEqual(JobStatus.Failed);
      expect(deps.machineLearning.encodeImage).not.toHaveBeenCalled();
      expect(deps.search.upsert).not.toHaveBeenCalled();
    }
    it('waits for a busy database before saving embeddings', specCase_27);
    async function specCase_27() {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      deps.machineLearning.encodeImage.mockResolvedValue('[0.01, 0.02, 0.03]');
      deps.database.isBusy.mockReturnValue(true);
      deps.assetJob.getForClipEncoding.mockResolvedValue(item);
      await expect(service.handleEncodeClip({ id: item.id })).resolves.toEqual(JobStatus.Success);
      expect(deps.database.wait).toHaveBeenCalledWith(512);
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedModel = expect.objectContaining({ modelName: 'ViT-B-16-SigLIP-384__webli' });
      expect(deps.machineLearning.encodeImage).toHaveBeenCalledWith(expectedDest, item.files[0].path, expectedModel);
      expect(deps.search.upsert).toHaveBeenCalledWith(item.id, '[0.01, 0.02, 0.03]');
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.SmartSearchPostprocess, data: { id: item.id } });
    }
  }
  describe('custom Hugging Face CLIP models', () => {
    const customModel = 'someone/my-search-model';
    const publishedConfig = clipConfig('ViT-B-32__openai');

    beforeEach(() => {
      deps.machineLearning.getCustomClipDimSize.mockResolvedValue(640);
    });

    it('validates a new custom model and caches its learned dimension size', async () => {
      deps.systemMetadata.get.mockResolvedValue({ 'other/model': 256 });

      await expect(
        service.onConfigValidate({ newConfig: clipConfig(customModel), oldConfig: publishedConfig }),
      ).resolves.toBeUndefined();

      expect(deps.machineLearning.getCustomClipDimSize).toHaveBeenCalledWith(expect.anything(), customModel);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(CUSTOM_CLIP_MODELS_KEY, {
        'other/model': 256,
        [customModel]: 640,
      });
    });

    it('surfaces the refusal message when the worker rejects a custom repository', async () => {
      const reason = "The Hugging Face model 'someone/my-search-model' can't be used for search: it's missing x.";
      deps.machineLearning.getCustomClipDimSize.mockRejectedValue(new CustomClipModelRefusedError(reason));

      await expect(
        service.onConfigValidate({ newConfig: clipConfig(customModel), oldConfig: publishedConfig }),
      ).rejects.toThrow(reason);
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('surfaces a friendly error when the ML worker is unreachable during validation', async () => {
      deps.machineLearning.getCustomClipDimSize.mockRejectedValue(new Error('fetch failed'));

      await expect(
        service.onConfigValidate({ newConfig: clipConfig(customModel), oldConfig: publishedConfig }),
      ).rejects.toThrow("Frameleaf couldn't check 'someone/my-search-model'");
    });

    it('skips querying the worker when the custom model name did not change', async () => {
      await expect(
        service.onConfigValidate({ newConfig: clipConfig(customModel), oldConfig: clipConfig(customModel) }),
      ).resolves.toBeUndefined();

      expect(deps.machineLearning.getCustomClipDimSize).not.toHaveBeenCalled();
    });

    it('treats published namespaced models as built-in and rejects path traversal names', async () => {
      await expect(
        service.onConfigValidate({
          newConfig: clipConfig('immich-app/ViT-B-32__openai'),
          oldConfig: publishedConfig,
        }),
      ).resolves.toBeUndefined();
      await expect(
        service.onConfigValidate({ newConfig: clipConfig('../etc/passwd'), oldConfig: publishedConfig }),
      ).rejects.toThrow('Unknown CLIP model');

      expect(deps.machineLearning.getCustomClipDimSize).not.toHaveBeenCalled();
    });

    it('resizes vector columns to the cached custom dimension on model switch', async () => {
      deps.systemMetadata.get.mockResolvedValue({ [customModel]: 640 });
      deps.database.getDimensionSize.mockResolvedValue(512);

      await service.onConfigUpdate({ newConfig: clipConfig(customModel), oldConfig: publishedConfig });

      expect(deps.database.setDimensionSize).toHaveBeenCalledWith(640);
    });

    it('clears embeddings when switching to a custom model with the same dimension', async () => {
      deps.systemMetadata.get.mockResolvedValue({ [customModel]: 512 });
      deps.database.getDimensionSize.mockResolvedValue(512);

      await service.onConfigUpdate({ newConfig: clipConfig(customModel), oldConfig: publishedConfig });

      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).toHaveBeenCalled();
    });

    it('re-learns missing custom model dimension during a queue-all run once the worker responds', async () => {
      let storedSizes: Record<string, number> = {};
      deps.systemMetadata.get.mockImplementation(
        (key) =>
          Promise.resolve(
            key === CUSTOM_CLIP_MODELS_KEY
              ? storedSizes
              : { machineLearning: { enabled: true, clip: { enabled: true, modelName: customModel } } },
          ) as never,
      );
      deps.systemMetadata.set.mockImplementation((_key, value) => {
        storedSizes = value as Record<string, number>;
        return Promise.resolve();
      });
      deps.database.getDimensionSize.mockResolvedValue(640);
      deps.assetJob.selectionForEncodeClip.mockReturnValue({} as never);

      await expect(service.handleQueueEncodeClip({})).resolves.toBe(JobStatus.Success);

      expect(deps.machineLearning.getCustomClipDimSize).toHaveBeenCalled();
      expect(deps.job.queueSelection).toHaveBeenCalled();
    });

    it('repairs a lingering vector dimension mismatch on the next queue-all run', async () => {
      deps.systemMetadata.get.mockResolvedValue(clipConfig('ViT-B-32__openai'));
      deps.database.getDimensionSize.mockResolvedValueOnce(768).mockResolvedValueOnce(768).mockResolvedValue(512);
      deps.assetJob.selectionForEncodeClip.mockReturnValue({} as never);

      await expect(service.handleQueueEncodeClip({})).resolves.toBe(JobStatus.Success);

      expect(deps.database.setDimensionSize).toHaveBeenCalledWith(512);
      expect(deps.job.queueSelection).toHaveBeenCalled();
    });

    it('skips index changes if a config update changed the model before acquiring the lock', async () => {
      deps.systemMetadata.get
        .mockResolvedValueOnce(clipConfig('ViT-B-32__openai'))
        .mockResolvedValue(clipConfig('ViT-B-16-SigLIP-384__webli'));
      deps.database.getDimensionSize.mockResolvedValue(768);

      await service.handleQueueEncodeClip({});

      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).not.toHaveBeenCalled();
    });

    it('does not crash startup when custom dimension lookup fails', async () => {
      deps.systemMetadata.get.mockResolvedValue({});
      deps.machineLearning.getCustomClipDimSize.mockRejectedValue(new Error('fetch failed'));

      await expect(service.onConfigInit({ newConfig: clipConfig(customModel) })).resolves.toBeUndefined();

      expect(deps.database.setDimensionSize).not.toHaveBeenCalled();
      expect(deps.database.deleteAllSearchEmbeddings).not.toHaveBeenCalled();
    });

    it('fails queue-all without queuing assets while custom model dimension remains unknown', async () => {
      deps.systemMetadata.get.mockResolvedValueOnce({ machineLearning: clipConfig(customModel).machineLearning });
      deps.systemMetadata.get.mockResolvedValue({});

      await expect(service.handleQueueEncodeClip({ force: false })).resolves.toBe(JobStatus.Failed);

      expect(deps.job.queueSelection).not.toHaveBeenCalled();
    });
  });

  describe('CLIP model catalog lookup', suiteBlock_28);
  function suiteBlock_28() {
    it.each([
      { model: 'ViT-B-32__openai', dimSize: 512 },
      { model: 'M-CLIP/XLM-Roberta-Large-Vit-L-14', dimSize: 768 },
      { model: 'ViT-B-32::openai', dimSize: 512 },
    ])('resolves $dimSize dimensions for $model', ({ model, dimSize }) => {
      expect(getCLIPModelInfo(model)).toEqual({ dimSize });
    });

    it('throws for models absent from the catalog', specCase_29);
    function specCase_29() {
      const missing = 'test-model';
      expect(() => getCLIPModelInfo(missing)).toThrow(`Unknown CLIP model: ${missing}`);
    }
  }
}
