import { Injectable } from '@nestjs/common';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetVisibility, DatabaseLock, FrameleafWorker, JobName, JobStatus, MlWorkload, QueueName } from 'src/enum.js';
import { PHOTO_NOT_READY, deferJobAdoption, jobFailed } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { CustomClipModelRefusedError } from 'src/repositories/machine-learning.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { ClassificationService } from 'src/services/classification.service.js';
import { WildlifeService } from 'src/services/wildlife.service.js';
import { ZeroShotTaggingService } from 'src/services/zero-shot-tagging.service.js';
import { CUSTOM_CLIP_MODELS_KEY, type JobOf } from 'src/types.js';
import { type ClipEmbedding } from 'src/utils/clip-embedding.js';
import { CloudLibraryQueueWriter, cloudLibraryDestination } from 'src/utils/cloud-library-batch.js';
import { getCLIPModelInfo, isCustomClipModelName, isSmartSearchEnabled } from 'src/utils/misc.js';
import { homeMlDestinationId } from 'src/utils/ml-destination.js';

@Injectable()
export class SmartInfoService extends BaseService {
  private _classificationService: ClassificationService | undefined;
  /** FL-455: photos whose smart search is routed to Frameleaf Cloud wait here for a batch. */
  private readonly cloudLibraryQueue = new CloudLibraryQueueWriter(
    () => ({ databaseRepository: this.databaseRepository, systemMetadataRepository: this.systemMetadataRepository }),
    (message) => this.logger.warn(message),
  );

  @OnEvent({ name: 'AppShutdown' })
  async onShutdownFlushCloudLibraryQueue() {
    try {
      await this.cloudLibraryQueue.flush();
    } catch (error) {
      this.logger.warn(`The Frameleaf Cloud smart search queue was not written: ${error}`);
    }
  }

  private get classificationService(): ClassificationService {
    this._classificationService ??= BaseService.create(ClassificationService, this);
    return this._classificationService;
  }

  private get zeroShotTaggingService(): ZeroShotTaggingService {
    // Constructed lazily via BaseService.create so we reuse the same repo
    // singletons without threading a new dep through BaseService's ctor.
    this.zeroShotTaggingServiceInstance ??= BaseService.create(ZeroShotTaggingService, this);
    return this.zeroShotTaggingServiceInstance;
  }
  private zeroShotTaggingServiceInstance?: ZeroShotTaggingService;

  private get wildlifeService(): WildlifeService {
    this.wildlifeServiceInstance ??= BaseService.create(WildlifeService, this);
    return this.wildlifeServiceInstance;
  }
  private wildlifeServiceInstance?: WildlifeService;

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    const { machineLearning } = newConfig;
    if (isSmartSearchEnabled(machineLearning) && !isCustomClipModelName(machineLearning.clip.modelName)) {
      try {
        getCLIPModelInfo(machineLearning.clip.modelName);
      } catch (error) {
        // FL-2087: a name mistyped in a config file was never checked by a save, and must not stop every start
        this.logger.error(`Smart search is not available until its model is corrected. ${error}`);
        return;
      }
    }
    await this.init(newConfig);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    await this.init(newConfig, oldConfig);
  }

  @OnEvent({ name: 'ConfigValidate' })
  async onConfigValidate({ newConfig, oldConfig }: ArgOf<'ConfigValidate'>) {
    const { modelName } = newConfig.machineLearning.clip;
    if (isCustomClipModelName(modelName)) {
      await this.machineLearningRepository.assertClipModel(modelName);
      // Only a new name is checked, so an unrelated setting still saves while the model's worker is away.
      if (oldConfig.machineLearning?.clip.modelName !== modelName) {
        await this.learnCustomClipDimSize(modelName);
      }
      return;
    }
    try {
      getCLIPModelInfo(modelName);
    } catch {
      throw new Error(
        `Unknown CLIP model: ${modelName}. Please check the model name for typos and confirm this is a supported model.`,
      );
    }
    await this.machineLearningRepository.assertClipModel(modelName);
  }

  /** Ask this server's own worker for a person's model's embedding size and remember it. Throws a message for them. */
  private async learnCustomClipDimSize(modelName: string): Promise<number> {
    let dimSize: number;
    try {
      const selection = await this.selectClipTextDestination();
      dimSize = await this.machineLearningRepository.getCustomClipDimSize(selection, modelName);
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
    const known = await this.systemMetadataRepository.get(CUSTOM_CLIP_MODELS_KEY);
    await this.systemMetadataRepository.set(CUSTOM_CLIP_MODELS_KEY, { ...known, [modelName]: dimSize });
    return dimSize;
  }

  /** The embedding size of `modelName`; undefined for a person's own model whose size isn't known yet. */
  private async getClipDimSize(modelName: string): Promise<number | undefined> {
    if (!isCustomClipModelName(modelName)) {
      return getCLIPModelInfo(modelName).dimSize;
    }
    const known = (await this.systemMetadataRepository.get(CUSTOM_CLIP_MODELS_KEY)) as Record<string, number> | null;
    return known?.[modelName];
  }

  private async init(newConfig: SystemConfig, oldConfig?: SystemConfig, { onlyIfStillSaved = false } = {}) {
    if (!isSmartSearchEnabled(newConfig.machineLearning)) {
      return;
    }
    await this.machineLearningRepository.assertClipModel(newConfig.machineLearning.clip.modelName);

    await this.databaseRepository.withLock(DatabaseLock.CLIPDimSize, async () => {
      const { modelName } = newConfig.machineLearning.clip;
      if (
        onlyIfStillSaved &&
        (await this.getConfig({ withCache: false })).machineLearning.clip.modelName !== modelName
      ) {
        // A save got the lock first, and this run's model is no longer the one to size the index for.
        return;
      }
      let dimSize = await this.getClipDimSize(modelName);
      if (dimSize === undefined) {
        // Set by a config file or restored from a backup, so it was never checked at save time.
        try {
          dimSize = await this.learnCustomClipDimSize(modelName);
        } catch (error) {
          this.logger.warn(`Smart search will wait for the search model ${modelName}: ${error}`);
          return;
        }
      }
      const smartSearchDimSize = await this.databaseRepository.getDimensionSize('smart_search');
      this.logger.verbose(`Current smart search database CLIP dimension size is ${smartSearchDimSize}`);

      const modelChange =
        oldConfig && oldConfig.machineLearning.clip.modelName !== newConfig.machineLearning.clip.modelName;
      const isDimSizeChange = smartSearchDimSize !== dimSize;
      // A desktop vector index still admitted for another model (a change saved while this server was down).
      const staleIndex = await this.machineLearningRepository.clipIndexStale(modelName);
      if (!modelChange && !isDimSizeChange && !staleIndex) {
        // after a model change there is nothing to key: every vector went
        await this.keyLegacyEmbeddings(modelName);
        return;
      }

      if (isDimSizeChange) {
        this.logger.log(
          `Dimension size of model ${newConfig.machineLearning.clip.modelName} is ${dimSize}, but database dimension is smart_search=${smartSearchDimSize}.`,
        );
        this.logger.log(`Updating database CLIP dimension size to ${dimSize}.`);
        await this.databaseRepository.setDimensionSize(dimSize);
        this.logger.log(`Successfully updated database CLIP dimension size to ${dimSize}.`);
      } else {
        await this.databaseRepository.deleteAllSearchEmbeddings();
      }

      // TODO: A job to reindex all assets should be scheduled, though user
      // confirmation should probably be requested before doing that.
    });
  }

  /**
   * FL-2056: search vectors this server's own AI stored before it recorded their producer key are all of the saved
   * model (a model change empties the index), so they take the key it stores them under now. Without one, Need a
   * date, landmark inference and album suggestions never read them. A model the release does not pin keeps none.
   * ponytail: runs inside the dimension lock at startup, in shares, so a large library delays the worker's start
   * once; move it to a job if that is ever too long.
   */
  private async keyLegacyEmbeddings(modelName: string) {
    const modelKey = await this.machineLearningRepository.localClipStorageKey(modelName);
    if (!modelKey) {
      return;
    }
    let keyed = 0;
    for (let share; (share = await this.searchRepository.keyLegacyEmbeddings(modelKey, 10_000)) > 0;) {
      keyed += share;
    }
    if (keyed > 0) {
      this.logger.log(`Recorded the search model of ${keyed} photos' smart search vectors`);
    }
  }

  @OnJob({ name: JobName.SmartSearchQueueAll, queue: QueueName.SmartSearch })
  async handleQueueEncodeClip({ force, includeSetAside }: JobOf<JobName.SmartSearchQueueAll>): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    const { machineLearning } = config;
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    // Configuration initialization owns dimensional DDL. A rerun must retain working vectors
    // until each accepted replacement is ready, rather than clearing the entire index.
    const { modelName } = machineLearning.clip;
    const indexIsReady = async () => {
      const dimSize = await this.getClipDimSize(modelName);
      return dimSize !== undefined && (await this.databaseRepository.getDimensionSize('smart_search')) === dimSize;
    };
    if (!(await indexIsReady())) {
      // Startup or the last save couldn't finish (the worker was away, or the resize failed): try again now.
      try {
        await this.init(config, undefined, { onlyIfStillSaved: true });
      } catch (error) {
        this.logger.warn(`Could not prepare smart search for ${modelName}: ${error}`);
      }
    }
    if (!(await indexIsReady())) {
      deferJobUntilDependency('destination-configuration');
      return JobStatus.Failed;
    }

    await this.jobRepository.queueSelection(
      JobName.SmartSearch,
      this.assetJobRepository.selectionForEncodeClip(force),
      ...processingSetAsideOverride(force, includeSetAside),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.SmartSearch, queue: QueueName.SmartSearch })
  async handleEncodeClip({ id, onThisServer }: JobOf<JobName.SmartSearch>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.guardAssetSource(id);
    const asset = await this.assetJobRepository.getForClipEncoding(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    // Before the preview: a hidden asset (a Live Photo's motion part) never gets one.
    if (asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    // A partner copy shows its source's picture (FL-1287), so it takes the source's embedding instead of
    // encoding the same preview again. A source without one yet hands it over once it has (postprocess).
    const sourceId = await this.partnerOriginRepository.getLiveSourceId(id);
    if (sourceId) {
      const source = await this.searchRepository.getEmbedding(sourceId);
      if (!source) {
        return JobStatus.Skipped;
      }
      await this.searchRepository.upsert(
        id,
        source.producerModelKey ? { embedding: source.embedding, modelKey: source.producerModelKey } : source.embedding,
      );
      await this.jobRepository.collectFollowups(() =>
        this.jobRepository.queue({ name: JobName.SmartSearchPostprocess, data: { id } }),
      );
      return JobStatus.Success;
    }

    if (asset.files.length !== 1) {
      if (await this.jobRepository.previewMayArrive(id)) deferJobUntilDependency('source-unavailable');
      // No preview is coming: the thumbnail step already listed the photo (Library care, RAW support). Skipped,
      // not failed; a later preview's follow-ups encode it.
      return JobStatus.Skipped;
    }

    // FL-455: routed to Frameleaf Cloud, the photo waits for a batch; one job never sends one photo. A
    // Frameleaf Cloud result that was refused is made here instead (`onThisServer`), never on the cloud.
    // A person's own search model is never offered to Frameleaf Cloud, so it always runs at home.
    const customModel = isCustomClipModelName(machineLearning.clip.modelName);
    // FL-1484: the photos of someone who keeps theirs at home are read here, never on Frameleaf Cloud
    const home = await this.keepsPhotosHome(asset.ownerId);
    if (
      !onThisServer &&
      !customModel &&
      !home &&
      (await cloudLibraryDestination(this.mlDestinationRepository, MlWorkload.Clip))
    ) {
      await this.cloudLibraryQueue.add({ assetId: asset.id, ownerId: asset.ownerId, workload: 'clip' });
      return JobStatus.Skipped;
    }

    const selection =
      onThisServer || customModel
        ? await this.selectMlDestination({
            workload: MlWorkload.Clip,
            jobId: id,
            jobName: JobName.SmartSearch,
            destinationId: await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.Clip),
            ownerId: asset.ownerId,
          })
        : await this.selectRoutedMlDestination({
            workload: MlWorkload.Clip,
            jobId: id,
            jobName: JobName.SmartSearch,
            ownerId: asset.ownerId,
          });
    const embedding = await this.machineLearningRepository.encodeImage(
      selection,
      asset.files[0].path,
      machineLearning.clip,
    );
    return this.publishClipEmbedding(asset.id, embedding, {
      modelName: machineLearning.clip.modelName,
      previewPath: asset.files[0].path,
    });
  }

  /**
   * Store one photo's smart search embedding and queue its postprocessing, the same way for this server's
   * own result and a Frameleaf Cloud result (FL-455). Skipped when the model changed since the embedding was
   * made, or the photo's preview is not the one it was made from any more.
   */
  async publishClipEmbedding(
    assetId: string,
    embedding: ClipEmbedding,
    made: { modelName: string; previewPath: string },
  ): Promise<JobStatus> {
    const current = await this.assetJobRepository.getForClipEncoding(assetId);
    if (!current || current.files.length !== 1 || current.files[0].path !== made.previewPath) {
      return JobStatus.Skipped;
    }
    if (current.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    if (this.databaseRepository.isBusy(DatabaseLock.CLIPDimSize)) {
      this.logger.verbose(`Waiting for CLIP dimension size to be updated`);
      await this.databaseRepository.wait(DatabaseLock.CLIPDimSize);
    }

    const newConfig = await this.getConfig({ withCache: true });
    if (made.modelName !== newConfig.machineLearning.clip.modelName) {
      // Skip the job if the model has changed since the embedding was generated.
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
  async handlePostprocessClip({ id }: JobOf<JobName.SmartSearchPostprocess>): Promise<JobStatus> {
    await this.jobRepository.guardAssetSource(id);
    const read = await this.machineLearningRepository.captureClipRead();
    const asset = await this.assetJobRepository.getForClipEncoding(id);
    const persisted = await this.searchRepository.getEmbedding(id);
    if (!asset || !persisted || asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }
    deferJobAdoption(async () => {
      const current = await this.searchRepository.getEmbedding(id);
      if (current?.embedding !== persisted.embedding || current?.producerModelKey !== persisted.producerModelKey) {
        throw new Error('CLIP embedding changed before postprocessing publication');
      }
    });
    await this.zeroShotTaggingService.tagAsset(asset.id, asset.ownerId, persisted.embedding, read);
    await this.wildlifeService.nameAsset(asset.id, persisted.embedding, read);
    await this.classificationService.evaluateAsset(asset.id, asset.ownerId);
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled) {
      await this.jobRepository.queue({ name: JobName.LandmarkInfer, data: { id, trigger: 'embedding' } });
    }
    // each partner copy of this photo takes the embedding (`handleEncodeClip`), and hands it on to its own;
    // outside any run, since the copy may already have been skipped in this one before the source had it
    const copies = await this.partnerOriginRepository.getLiveCopyIds(id);
    if (copies.length > 0) {
      await this.jobRepository.queueOutsideRun(
        copies.map((copyId) => ({ name: JobName.SmartSearch, data: { id: copyId } })),
      );
    }
    return JobStatus.Success;
  }
}
