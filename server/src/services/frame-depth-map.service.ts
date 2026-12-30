import { Inject, Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FrameSettings } from 'src/dtos/frame.dto.js';
import type { JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnJob } from 'src/decorators.js';
import { mergeFrameSettings } from 'src/dtos/frame.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  FrameleafEnvironment,
  JobName,
  JobStatus,
  MlWorkload,
  QueueName,
  StorageFolder,
} from 'src/enum.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { FRAMES_SETTINGS_KEY } from 'src/types.js';
import { isHeavyWorkWindow } from 'src/utils/overnight.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';

export const FRAME_DEPTH_MAP_DAILY_LIMIT = 500;
export const DEPTH_ESTIMATION_MODEL_NAME = 'depth-anything-v2-small';

const startOfUtcDay = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/**
 * FL-1021: Lazy depth map generation for photos appearing in frame feeds.
 * - Respects the household frames parallax setting (`look.depthMotion`).
 * - Never generates depth maps for locked items or non-images.
 * - Respects daily budget (max 500/day) and quiet hours.
 * - Routes ML inference through `selectRoutedMlDestination` (Local -> Desktops -> Cloud).
 */
@Injectable()
export class FrameDepthMapService extends BaseService {
  @Inject(FrameRepository)
  private frameRepository!: FrameRepository;

  private async isParallaxEnabled(): Promise<boolean> {
    const saved = await this.systemMetadataRepository.get(FRAMES_SETTINGS_KEY);
    return mergeFrameSettings(saved as Partial<FrameSettings> | null).look.depthMotion;
  }

  private async isWithinAllowedWindow(now: Date): Promise<boolean> {
    const config = await this.getConfig({ withCache: true });
    const quietHours =
      config.nightlyTasks.quietHours &&
      this.configRepository.getEnv().environment !== FrameleafEnvironment.Testing;
    if (!quietHours) {
      return true;
    }
    const zone = serverTimeZone(config.server);
    return isHeavyWorkWindow(DateTime.fromJSDate(now), config.nightlyTasks, zone);
  }

  /** Lazily queue `JobName.FrameDepthMap` for feed assets that lack a stored depth map. */
  async queueMissingForFeed(assetIds: string[], now = new Date()): Promise<number> {
    const uniqueIds = [...new Set(assetIds)];
    if (uniqueIds.length === 0) {
      return 0;
    }
    if (!(await this.isParallaxEnabled())) {
      return 0;
    }
    if (!(await this.isWithinAllowedWindow(now))) {
      return 0;
    }
    const countToday = await this.frameRepository.countDepthMapsCreatedSince(startOfUtcDay(now));
    const remaining = FRAME_DEPTH_MAP_DAILY_LIMIT - countToday;
    if (remaining <= 0) {
      return 0;
    }
    const existing = await this.frameRepository.getExistingDepthMapAssetIds(uniqueIds);
    const missing = uniqueIds.filter((id) => !existing.has(id)).slice(0, remaining);
    if (missing.length === 0) {
      return 0;
    }
    await this.jobRepository.queueAll(missing.map((id) => ({ name: JobName.FrameDepthMap, data: { id } })));
    return missing.length;
  }

  @OnJob({ name: JobName.FrameDepthMap, queue: QueueName.BackgroundTask })
  async handleFrameDepthMap({ id }: JobOf<JobName.FrameDepthMap>): Promise<JobStatus> {
    if (!(await this.isParallaxEnabled())) {
      return JobStatus.Skipped;
    }
    const now = new Date();
    if (!(await this.isWithinAllowedWindow(now))) {
      return JobStatus.Skipped;
    }
    const countToday = await this.frameRepository.countDepthMapsCreatedSince(startOfUtcDay(now));
    if (countToday >= FRAME_DEPTH_MAP_DAILY_LIMIT) {
      return JobStatus.Skipped;
    }
    if (await this.frameRepository.getDepthMap(id)) {
      return JobStatus.Skipped;
    }

    const asset = await this.assetRepository.getById(id, { files: true });
    if (
      !asset ||
      asset.deletedAt ||
      asset.type !== AssetType.Image ||
      asset.isLocked ||
      asset.visibility === AssetVisibility.Locked
    ) {
      return JobStatus.Skipped;
    }

    const preview =
      asset.files?.find((file) => file.type === AssetFileType.Preview && !file.isEdited) ??
      asset.files?.find((file) => file.type === AssetFileType.Preview) ??
      asset.files?.find((file) => file.type === AssetFileType.Thumbnail);
    if (!preview?.path) {
      return JobStatus.Skipped;
    }

    const selection = await this.selectRoutedMlDestination({
      workload: MlWorkload.Enrichment,
      jobId: id,
      jobName: JobName.FrameDepthMap,
      ownerId: asset.ownerId,
    });
    const result = await this.machineLearningRepository.estimateDepth(selection, preview.path, {
      modelName: DEPTH_ESTIMATION_MODEL_NAME,
    });

    // Re-check lock state after ML inference before persisting any depth map artifact.
    const latest = await this.assetRepository.getById(id);
    if (!latest || latest.deletedAt || latest.isLocked || latest.visibility === AssetVisibility.Locked) {
      return JobStatus.Skipped;
    }

    const outputPath = StorageCore.getNestedPath(StorageFolder.Thumbnails, asset.ownerId, `${asset.id}_depth.png`);
    this.storageRepository.mkdirSync(dirname(outputPath));
    await writeFile(outputPath, result.png);

    await this.frameRepository.upsertDepthMap({
      assetId: id,
      path: outputPath,
      width: result.width,
      height: result.height,
      modelVersion: result.modelVersion,
    });

    return JobStatus.Success;
  }
}
