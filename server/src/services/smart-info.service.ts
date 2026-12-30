import { Injectable } from '@nestjs/common';
import { cloneDeep } from 'lodash-es';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { ClipEmbedding } from 'src/utils/clip-embedding.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  AssetVisibility,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  MlWorkload,
  QueueName,
  SystemMetadataKey,
  VectorIndex,
} from 'src/enum.js';
import { PHOTO_NOT_READY, deferJobAdoption, jobFailed } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { CustomClipModelRefusedError } from 'src/repositories/machine-learning.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { ClassificationService } from 'src/services/classification.service.js';
import { WildlifeService } from 'src/services/wildlife.service.js';
import { ZeroShotTaggingService } from 'src/services/zero-shot-tagging.service.js';
import { CUSTOM_CLIP_MODELS_KEY, type JobOf } from 'src/types.js';
import { CloudLibraryQueueWriter, cloudLibraryDestination } from 'src/utils/cloud-library-batch.js';
import { readConfig, updateConfig, withEffectiveConfigWrite } from 'src/utils/config.js';
import { getCLIPModelInfo, isCustomClipModelName, isSmartSearchEnabled } from 'src/utils/misc.js';
import { homeMlDestinationId } from 'src/utils/ml-destination.js';

const LEGACY_EMBEDDING_KEY_BATCH_SIZE = 10_000;

@Injectable()
export class SmartInfoService extends BaseService {
  private classification?: ClassificationService;
  private zeroShotTagging?: ZeroShotTaggingService;
  private wildlife?: WildlifeService;

  private readonly cloudBatchQueue = new CloudLibraryQueueWriter(
    () => ({
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    }),
    (warning) => this.logger.warn(warning),
  );

  @OnEvent({ name: 'AppShutdown' })
  async onShutdownFlushCloudLibraryQueue(): Promise<void> {
    try {
      await this.cloudBatchQueue.flush();
    } catch (error) {
      this.logger.warn(`The Frameleaf Cloud smart search queue was not written: ${error}`);
    }
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit(event: ArgOf<'ConfigInit'>): Promise<void> {
    const effectiveConfig = await this.preserveAdmittedClipModelIfUnpinned(event.newConfig);
    if (effectiveConfig.machineLearning?.clip?.modelName !== event.newConfig.machineLearning?.clip?.modelName) {
      this.machineLearningRepository.setup?.(effectiveConfig.machineLearning);
    }
    const ml = effectiveConfig.machineLearning;
    if (isSmartSearchEnabled(ml) && !isCustomClipModelName(ml.clip.modelName)) {
      try {
        getCLIPModelInfo(ml.clip.modelName);
      } catch (error) {
        this.logger.error(`Smart search is not available until its model is corrected. ${error}`);
        return;
      }
    }
    await this.reconcileClipIndex(effectiveConfig);
    if (isSmartSearchEnabled(ml)) {
      // not awaited: on a slow disk a large index takes minutes to read
      void this.databaseRepository.prewarm(VectorIndex.Clip);
    }
  }

  /**
   * When an existing database-managed server upgrades to a release with a different default CLIP
   * model, a `system-config` written by an older release may omit `machineLearning.clip.modelName`
   * because it matched the previous default. Recheck preconditions under the effective-config
   * write lock and persist only the admitted CLIP pin rather than silently switching to the new
   * default and wiping every smart search embedding.
   */
  private async preserveAdmittedClipModelIfUnpinned(config: SystemConfig): Promise<SystemConfig> {
    if (!isSmartSearchEnabled(config.machineLearning) || this.configRepository.getEnv()?.configFile) {
      return config;
    }
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.SystemConfig);
    const storedModelName = stored?.machineLearning?.clip?.modelName;
    if (typeof storedModelName === 'string' && storedModelName.length > 0) {
      return config;
    }
    const admitted = await this.machineLearningRepository.admittedClipModelName?.();
    if (!admitted || admitted === config.machineLearning.clip.modelName) {
      return config;
    }
    if (!isCustomClipModelName(admitted)) {
      try {
        getCLIPModelInfo(admitted);
      } catch {
        return config;
      }
    }
    if (typeof this.systemMetadataRepository.withConfigTransaction === 'function') {
      const repos = {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      };
      return withEffectiveConfigWrite(repos, async (bound) => {
        const latestStored = await bound.metadataRepo.get(SystemMetadataKey.SystemConfig);
        const latestStoredModel = latestStored?.machineLearning?.clip?.modelName;
        if (typeof latestStoredModel === 'string' && latestStoredModel.length > 0) {
          return readConfig(bound);
        }
        const latestConfig = await readConfig(bound);
        if (
          !isSmartSearchEnabled(latestConfig.machineLearning) ||
          latestConfig.machineLearning.clip.modelName === admitted
        ) {
          return latestConfig;
        }
        const preserved = cloneDeep(latestConfig);
        preserved.machineLearning.clip.modelName = admitted;
        this.logger.log(
          `Preserving existing smart search model ${admitted} instead of switching to default ${latestConfig.machineLearning.clip.modelName}`,
        );
        return updateConfig(bound, preserved);
      });
    }
    const preserved = cloneDeep(config);
    preserved.machineLearning.clip.modelName = admitted;
    this.logger.log(
      `Preserving existing smart search model ${admitted} instead of switching to default ${config.machineLearning.clip.modelName}`,
    );
    return preserved;
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate(event: ArgOf<'ConfigUpdate'>): Promise<void> {
    await this.reconcileClipIndex(event.newConfig, event.oldConfig);
  }

  @OnEvent({ name: 'ConfigValidate' })
  async onConfigValidate(event: ArgOf<'ConfigValidate'>): Promise<void> {
    const chosenModel = event.newConfig.machineLearning.clip.modelName;
    if (isCustomClipModelName(chosenModel)) {
      await this.machineLearningRepository.assertClipModel(chosenModel);
      if (event.oldConfig.machineLearning?.clip.modelName !== chosenModel) {
        await this.probeCustomClipDimensions(chosenModel);
      }
      return;
    }

    try {
      getCLIPModelInfo(chosenModel);
    } catch {
      throw new Error(
        `Unknown CLIP model: ${chosenModel}. Please check the model name for typos and confirm this is a supported model.`,
      );
    }
    await this.machineLearningRepository.assertClipModel(chosenModel);
  }

  @OnJob({ name: JobName.SmartSearchQueueAll, queue: QueueName.SmartSearch })
  async handleQueueEncodeClip(job: JobOf<JobName.SmartSearchQueueAll>): Promise<JobStatus> {
    const latestConfig = await this.getConfig({ withCache: false });
    const ml = latestConfig.machineLearning;
    if (!isSmartSearchEnabled(ml)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    const activeModel = ml.clip.modelName;
    if (!(await this.isSearchIndexAligned(activeModel))) {
      try {
        await this.reconcileClipIndex(latestConfig, undefined, { verifyStillSaved: true });
      } catch (error) {
        this.logger.warn(`Could not prepare smart search for ${activeModel}: ${error}`);
      }
    }

    if (!(await this.isSearchIndexAligned(activeModel))) {
      deferJobUntilDependency('destination-configuration');
      return JobStatus.Failed;
    }

    const selection = this.assetJobRepository.selectionForEncodeClip(job.force);
    await this.jobRepository.queueSelection(
      JobName.SmartSearch,
      selection,
      ...processingSetAsideOverride(job.force, job.includeSetAside),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.SmartSearch, queue: QueueName.SmartSearch })
  async handleEncodeClip(job: JobOf<JobName.SmartSearch>): Promise<JobStatus> {
    const { id: assetId, onThisServer } = job;
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.guardAssetSource(assetId);
    const asset = await this.assetJobRepository.getForClipEncoding(assetId);
    if (!asset) {
      const deleted = await this.assetJobRepository.isGone(assetId);
      return deleted ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    if (asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    const partnerResult = await this.tryCopyPartnerEmbedding(assetId);
    if (partnerResult !== undefined) {
      return partnerResult;
    }

    const storedPreview = asset.files.length === 1 ? asset.files[0].path : null;
    const clipConfig = machineLearning.clip;
    const isCustom = isCustomClipModelName(clipConfig.modelName);
    const stayHome = await this.keepsPhotosHome(asset.ownerId);

    if (
      storedPreview &&
      !onThisServer &&
      !isCustom &&
      !stayHome &&
      (await cloudLibraryDestination(this.mlDestinationRepository, MlWorkload.Clip))
    ) {
      await this.cloudBatchQueue.add({
        assetId: asset.id,
        ownerId: asset.ownerId,
        workload: 'clip',
      });
      return JobStatus.Skipped;
    }

    const run = await this.withMlPreview(assetId, storedPreview, async (previewPath, ephemeral) => {
      const destination = await this.resolveEncodeDestination({
        assetId,
        ownerId: asset.ownerId,
        forceLocal: Boolean(onThisServer || isCustom),
      });

      const encoded = await this.machineLearningRepository.encodeImage(destination, previewPath, clipConfig);
      return this.publishClipEmbedding(asset.id, encoded, {
        modelName: clipConfig.modelName,
        previewPath,
        ephemeral,
      });
    });

    if (run.status === 'no-preview') {
      if (await this.jobRepository.previewMayArrive(assetId)) {
        deferJobUntilDependency('source-unavailable');
      }
      return JobStatus.Skipped;
    }
    if (run.status === 'unavailable') {
      return JobStatus.Skipped;
    }
    return run.value;
  }

  async publishClipEmbedding(
    assetId: string,
    embedding: ClipEmbedding,
    made: { modelName: string; previewPath: string; ephemeral?: boolean },
  ): Promise<JobStatus> {
    const latestAsset = await this.assetJobRepository.getForClipEncoding(assetId);
    if (
      !latestAsset ||
      latestAsset.visibility === AssetVisibility.Hidden ||
      (!made.ephemeral && (latestAsset.files.length !== 1 || latestAsset.files[0].path !== made.previewPath))
    ) {
      return JobStatus.Skipped;
    }

    if (this.databaseRepository.isBusy(DatabaseLock.CLIPDimSize)) {
      this.logger.verbose('Waiting for CLIP dimension size to be updated');
      await this.databaseRepository.wait(DatabaseLock.CLIPDimSize);
    }

    const currentConfig = await this.getConfig({ withCache: true });
    if (made.modelName !== currentConfig.machineLearning.clip.modelName) {
      return JobStatus.Skipped;
    }

    await this.searchRepository.upsert(assetId, embedding);
    await this.jobRepository.collectFollowups(() =>
      this.jobRepository.queue({
        name: JobName.SmartSearchPostprocess,
        data: { id: assetId },
      }),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.SmartSearchPostprocess, queue: QueueName.SmartSearch })
  async handlePostprocessClip(job: JobOf<JobName.SmartSearchPostprocess>): Promise<JobStatus> {
    const assetId = job.id;
    await this.jobRepository.guardAssetSource(assetId);

    const clipRead = await this.machineLearningRepository.captureClipRead();
    const asset = await this.assetJobRepository.getForClipEncoding(assetId);
    const stored = await this.searchRepository.getEmbedding(assetId);
    if (!asset || !stored || asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    deferJobAdoption(async () => {
      const latest = await this.searchRepository.getEmbedding(assetId);
      if (latest?.embedding !== stored.embedding || latest?.producerModelKey !== stored.producerModelKey) {
        throw new Error('CLIP embedding changed before postprocessing publication');
      }
    });

    await this.getZeroShotTaggingService().tagAsset(asset.id, asset.ownerId, stored.embedding, clipRead);
    await this.getWildlifeService().nameAsset(asset.id, stored.embedding, clipRead);
    await this.getClassificationService().evaluateAsset(asset.id, asset.ownerId);

    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled) {
      await this.jobRepository.queue({
        name: JobName.LandmarkInfer,
        data: { id: assetId, trigger: 'embedding' },
      });
    }

    const partnerCopyIds = await this.partnerOriginRepository.getLiveCopyIds(assetId);
    if (partnerCopyIds.length > 0) {
      await this.jobRepository.queueOutsideRun(
        partnerCopyIds.map((copyId) => ({ name: JobName.SmartSearch, data: { id: copyId } })),
      );
    }

    return JobStatus.Success;
  }

  private getClassificationService(): ClassificationService {
    this.classification ??= BaseService.create(ClassificationService, this);
    return this.classification;
  }

  private getZeroShotTaggingService(): ZeroShotTaggingService {
    this.zeroShotTagging ??= BaseService.create(ZeroShotTaggingService, this);
    return this.zeroShotTagging;
  }

  private getWildlifeService(): WildlifeService {
    this.wildlife ??= BaseService.create(WildlifeService, this);
    return this.wildlife;
  }

  private async tryCopyPartnerEmbedding(assetId: string): Promise<JobStatus | undefined> {
    const originAssetId = await this.partnerOriginRepository.getLiveSourceId(assetId);
    if (!originAssetId) {
      return undefined;
    }

    const originEmbedding = await this.searchRepository.getEmbedding(originAssetId);
    if (!originEmbedding) {
      return JobStatus.Skipped;
    }

    const payload = originEmbedding.producerModelKey
      ? { embedding: originEmbedding.embedding, modelKey: originEmbedding.producerModelKey }
      : originEmbedding.embedding;
    await this.searchRepository.upsert(assetId, payload);
    const needsDuplicateCheck = await this.partnerOriginRepository.needsDuplicateCheck(assetId);
    await this.jobRepository.collectFollowups(async () => {
      await this.jobRepository.queue({ name: JobName.SmartSearchPostprocess, data: { id: assetId } });
      // FL-2506: a copy made before its source was read could not be compared with its own library until now
      if (needsDuplicateCheck) {
        await this.jobRepository.queue({ name: JobName.AssetDetectDuplicates, data: { id: assetId } });
      }
    });
    return JobStatus.Success;
  }

  private async resolveEncodeDestination(params: { assetId: string; ownerId: string; forceLocal: boolean }) {
    if (params.forceLocal) {
      const destinationId = await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.Clip);
      return this.selectMlDestination({
        workload: MlWorkload.Clip,
        jobId: params.assetId,
        jobName: JobName.SmartSearch,
        destinationId,
        ownerId: params.ownerId,
      });
    }

    return this.selectRoutedMlDestination({
      workload: MlWorkload.Clip,
      jobId: params.assetId,
      jobName: JobName.SmartSearch,
      ownerId: params.ownerId,
    });
  }

  private async isSearchIndexAligned(modelName: string): Promise<boolean> {
    const expectedDims = await this.resolveClipDimensionSize(modelName);
    if (expectedDims === undefined) {
      return false;
    }
    const currentDims = await this.databaseRepository.getDimensionSize('smart_search');
    return currentDims === expectedDims;
  }

  private async probeCustomClipDimensions(modelName: string): Promise<number> {
    let dimensions: number;
    try {
      const destination = await this.selectClipTextDestination();
      dimensions = await this.machineLearningRepository.getCustomClipDimSize(destination, modelName);
    } catch (error) {
      if (error instanceof CustomClipModelRefusedError) {
        throw error;
      }
      this.logger.warn(`Could not check the search model ${modelName}: ${error}`);
      throw new Error(
        `Frameleaf couldn't check '${modelName}' because its machine learning service isn't answering. Make sure it's running, then try again.`,
        { cause: error },
      );
    }

    const existing = await this.systemMetadataRepository.get(CUSTOM_CLIP_MODELS_KEY);
    await this.systemMetadataRepository.set(CUSTOM_CLIP_MODELS_KEY, {
      ...existing,
      [modelName]: dimensions,
    });
    return dimensions;
  }

  private async resolveClipDimensionSize(modelName: string): Promise<number | undefined> {
    if (!isCustomClipModelName(modelName)) {
      return getCLIPModelInfo(modelName).dimSize;
    }
    const stored = (await this.systemMetadataRepository.get(CUSTOM_CLIP_MODELS_KEY)) as Record<string, number> | null;
    return stored?.[modelName];
  }

  private async reconcileClipIndex(
    nextConfig: SystemConfig,
    previousConfig?: SystemConfig,
    options: { verifyStillSaved?: boolean } = {},
  ): Promise<void> {
    if (!isSmartSearchEnabled(nextConfig.machineLearning)) {
      return;
    }

    const targetModel = nextConfig.machineLearning.clip.modelName;
    await this.machineLearningRepository.assertClipModel(targetModel);

    await this.databaseRepository.withLock(DatabaseLock.CLIPDimSize, async () => {
      if (options.verifyStillSaved) {
        const persisted = await this.getConfig({ withCache: false });
        if (persisted.machineLearning.clip.modelName !== targetModel) {
          return;
        }
      }

      let expectedDims = await this.resolveClipDimensionSize(targetModel);
      if (expectedDims === undefined) {
        try {
          expectedDims = await this.probeCustomClipDimensions(targetModel);
        } catch (error) {
          this.logger.warn(`Smart search will wait for the search model ${targetModel}: ${error}`);
          return;
        }
      }

      const currentDims = await this.databaseRepository.getDimensionSize('smart_search');
      this.logger.verbose(`Current smart search database CLIP dimension size is ${currentDims}`);

      const modelSwitched = Boolean(previousConfig && previousConfig.machineLearning.clip.modelName !== targetModel);
      const dimsChanged = currentDims !== expectedDims;
      const indexStale = await this.machineLearningRepository.clipIndexStale(targetModel);

      if (!modelSwitched && !dimsChanged && !indexStale) {
        await this.backfillLegacyProducerKeys(targetModel);
        return;
      }

      if (dimsChanged) {
        this.logger.log(
          `Dimension size of model ${targetModel} is ${expectedDims}, but database dimension is smart_search=${currentDims}.`,
        );
        this.logger.log(`Updating database CLIP dimension size to ${expectedDims}.`);
        await this.databaseRepository.setDimensionSize(expectedDims);
        this.logger.log(`Successfully updated database CLIP dimension size to ${expectedDims}.`);
      } else {
        await this.databaseRepository.deleteAllSearchEmbeddings();
      }
    });
  }

  private async backfillLegacyProducerKeys(modelName: string): Promise<void> {
    const producerKey = await this.machineLearningRepository.localClipStorageKey(modelName);
    if (!producerKey) {
      return;
    }

    let totalUpdated = 0;
    while (true) {
      const updated = await this.searchRepository.keyLegacyEmbeddings(producerKey, LEGACY_EMBEDDING_KEY_BATCH_SIZE);
      if (updated <= 0) {
        break;
      }
      totalUpdated += updated;
    }

    if (totalUpdated > 0) {
      this.logger.log(`Recorded the search model of ${totalUpdated} photos' smart search vectors`);
    }
  }
}
