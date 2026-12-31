import { Inject, Injectable } from '@nestjs/common';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { MachineLearningConfig } from 'src/dtos/config.dto.js';
import type {
  AssetRotationSuggestionResponseDto,
  RotationSuggestionActionDto,
  RotationSuggestionApplyResponseDto,
  RotationSuggestionDismissResponseDto,
  RotationSuggestionItemDto,
  RotationSuggestionListResponseDto,
} from 'src/dtos/rotation-suggestion.dto.js';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { AssetEditAction, type AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { AssetType, AssetVisibility, JobName, JobStatus, MlWorkload, QueueName } from 'src/enum.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import {
  RotationSuggestionRepository,
  type RotationSuggestionRow,
} from 'src/repositories/rotation-suggestion.repository.js';
import { AssetService } from 'src/services/asset.service.js';
import { BaseService } from 'src/services/base.service.js';
import { parseEmbedding } from 'src/utils/embedding.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { makeWorkDir, withPlainCopy } from 'src/utils/locked-read.js';
import { isSmartSearchEnabled } from 'src/utils/misc.js';
import { homeMlDestinationId } from 'src/utils/ml-destination.js';
import {
  ROTATION_ROTATED_PROMPTS,
  ROTATION_UPRIGHT_PROMPTS,
  type RotationCandidateAngle,
  hasExplicitExifOrientation,
  scoreRotationEmbeddings,
} from 'src/utils/rotation-detection.js';

type PromptEmbeddings = {
  upright: Float32Array[];
  rotated: Float32Array[];
};

const PROMPT_CACHE = new Map<string, Promise<PromptEmbeddings>>();
const SCAN_BATCH_LIMIT = 5000;

const mapSuggestionItem = (row: RotationSuggestionRow): RotationSuggestionItemDto => ({
  assetId: row.assetId,
  degrees: ([90, 180, 270].includes(row.degrees) ? row.degrees : 90) as 90 | 180 | 270,
  confidence: row.confidence,
  originalFileName: row.originalFileName,
  thumbhash: row.thumbhash ? row.thumbhash.toString('base64') : null,
  fileCreatedAt: row.fileCreatedAt.toISOString(),
  width: row.width,
  height: row.height,
  createdAt: row.createdAt.toISOString(),
});

const extractEmbeddingString = (value: string | { embedding: string }): string =>
  typeof value === 'string' ? value : value.embedding;

@Injectable()
export class RotationSuggestionService extends BaseService {
  @Inject(RotationSuggestionRepository)
  private rotationSuggestionRepository!: RotationSuggestionRepository;

  @Inject(AssetService)
  private assetService!: AssetService;

  private async getPromptEmbeddings(
    clipConfig: MachineLearningConfig['clip'],
    ownerId: string,
  ): Promise<PromptEmbeddings> {
    const key = clipConfig.modelName;
    const cached = PROMPT_CACHE.get(key);
    if (cached) {
      return cached;
    }

    const promise = (async () => {
      const destinationId = await homeMlDestinationId(this.mlDestinationRepository, MlWorkload.Clip);
      const destination = await this.selectMlDestination({
        workload: MlWorkload.Clip,
        jobId: `rotation-prompts:${key}`,
        jobName: JobName.AssetDetectRotation,
        destinationId,
        ownerId,
      });

      const allPrompts = [...ROTATION_UPRIGHT_PROMPTS, ...ROTATION_ROTATED_PROMPTS];
      const encoded = await this.machineLearningRepository.encodeTextBatch(
        destination,
        allPrompts,
        { modelName: clipConfig.modelName },
        executionSignal(),
      );

      const vectors = encoded.map((raw) => parseEmbedding(raw)).filter((v): v is Float32Array => v !== null);

      if (vectors.length !== allPrompts.length) {
        throw new Error('Could not parse CLIP prompt embeddings for rotation detection');
      }

      return {
        upright: vectors.slice(0, ROTATION_UPRIGHT_PROMPTS.length),
        rotated: vectors.slice(ROTATION_UPRIGHT_PROMPTS.length),
      };
    })();

    PROMPT_CACHE.set(key, promise);
    promise.catch(() => {
      if (PROMPT_CACHE.get(key) === promise) {
        PROMPT_CACHE.delete(key);
      }
    });
    return promise;
  }

  @OnJob({ name: JobName.AssetDetectRotationQueueAll, queue: QueueName.SmartSearch })
  async handleQueueAll(job: JobOf<JobName.AssetDetectRotationQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    const ids = await this.rotationSuggestionRepository.listCandidateAssetIds({
      userId: job?.userId,
      force: job?.force,
      limit: SCAN_BATCH_LIMIT,
    });

    if (ids.length === 0) {
      return JobStatus.Success;
    }

    await this.jobRepository.queueAll(
      ids.map((id) => ({
        name: JobName.AssetDetectRotation as const,
        data: { id, force: job?.force },
      })),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDetectRotation, queue: QueueName.SmartSearch })
  async handleDetectRotation(job: JobOf<JobName.AssetDetectRotation>): Promise<JobStatus> {
    const { id: assetId, force } = job;
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    const asset = await this.rotationSuggestionRepository.getAssetForDetection(assetId);
    if (!asset) {
      return JobStatus.Skipped;
    }

    if (
      asset.type !== AssetType.Image ||
      asset.visibility === AssetVisibility.Hidden ||
      asset.livePhotoVideoId ||
      asset.projectionType
    ) {
      return JobStatus.Skipped;
    }

    const lowerPath = asset.originalPath.toLowerCase();
    if (lowerPath.endsWith('.gif') || lowerPath.endsWith('.svg')) {
      return JobStatus.Skipped;
    }

    // Spec: only for photos without EXIF orientation or existing edits
    if (hasExplicitExifOrientation(asset.orientation) || asset.hasEdits) {
      await this.rotationSuggestionRepository.deleteIfPending(assetId);
      return JobStatus.Skipped;
    }

    if (asset.dismissedAt && !force) {
      return JobStatus.Skipped;
    }

    const clipConfig = machineLearning.clip;
    const prompts = await this.getPromptEmbeddings(clipConfig, asset.ownerId);

    const run = await this.withMlPreview(assetId, asset.previewPath, async (previewPath) => {
      // Locked items are processed strictly through the Locked read path (0700 workdir + plain copy)
      const workDir = await makeWorkDir('rotation-detect', asset.isLocked);
      try {
        const rotatedPaths = await withPlainCopy(previewPath, async (plainPreviewPath) => {
          const path0 = join(workDir, 'rot-0.jpg');
          const path90 = join(workDir, 'rot-90.jpg');
          const path180 = join(workDir, 'rot-180.jpg');
          const path270 = join(workDir, 'rot-270.jpg');

          await Promise.all([
            sharp(plainPreviewPath)
              .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 85 })
              .toFile(path0),
            sharp(plainPreviewPath)
              .rotate(90)
              .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 85 })
              .toFile(path90),
            sharp(plainPreviewPath)
              .rotate(180)
              .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 85 })
              .toFile(path180),
            sharp(plainPreviewPath)
              .rotate(270)
              .resize(384, 384, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 85 })
              .toFile(path270),
          ]);

          return [path0, path90, path180, path270] as const;
        });

        // Uses standard CLIP routing (Local -> Desktops -> Cloud)
        const destination = await this.selectRoutedMlDestination({
          workload: MlWorkload.Clip,
          jobId: assetId,
          jobName: JobName.AssetDetectRotation,
          ownerId: asset.ownerId,
        });

        const encoded = await this.machineLearningRepository.encodeImages(
          destination,
          rotatedPaths,
          clipConfig,
          executionSignal(),
        );

        const parsed = encoded.map((item) => parseEmbedding(extractEmbeddingString(item)));
        if (parsed.some((vec) => vec === null) || parsed.length !== 4) {
          return JobStatus.Skipped;
        }

        const embeddings: Record<RotationCandidateAngle, Float32Array> = {
          0: parsed[0]!,
          90: parsed[1]!,
          180: parsed[2]!,
          270: parsed[3]!,
        };

        const detection = scoreRotationEmbeddings(embeddings, prompts.upright, prompts.rotated);
        if (detection) {
          await this.rotationSuggestionRepository.upsert(assetId, detection.degrees, detection.confidence);
        } else {
          await this.rotationSuggestionRepository.deleteIfPending(assetId);
        }

        return JobStatus.Success;
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    if (run.status !== 'ran') {
      return JobStatus.Skipped;
    }

    return run.value;
  }

  async list(auth: AuthDto): Promise<RotationSuggestionListResponseDto> {
    const rows = await this.rotationSuggestionRepository.listForUser(auth.user.id, {
      includeLocked: Boolean(auth.session?.hasElevatedPermission),
    });
    const status = await this.jobRepository.getJobCounts(QueueName.SmartSearch).catch(() => null);
    const scanning = Boolean(status && (status.active > 0 || status.waiting > 0));

    return {
      items: rows.map(mapSuggestionItem),
      total: rows.length,
      scanning,
    };
  }

  async getForAsset(auth: AuthDto, assetId: string): Promise<AssetRotationSuggestionResponseDto> {
    const row = await this.rotationSuggestionRepository.getForUserAsset(auth.user.id, assetId, {
      includeLocked: Boolean(auth.session?.hasElevatedPermission),
    });

    return {
      suggestion: row ? mapSuggestionItem(row) : null,
    };
  }

  async scan(auth: AuthDto): Promise<void> {
    await this.jobRepository.queue({
      name: JobName.AssetDetectRotationQueueAll,
      data: { userId: auth.user.id },
    });
  }

  async apply(auth: AuthDto, dto: RotationSuggestionActionDto): Promise<RotationSuggestionApplyResponseDto> {
    const applied: string[] = [];
    const skipped: string[] = [];
    const includeLocked = Boolean(auth.session?.hasElevatedPermission);

    for (const assetId of dto.assetIds) {
      const suggestion = await this.rotationSuggestionRepository.getForUserAsset(auth.user.id, assetId, {
        includeLocked,
      });
      if (!suggestion || (suggestion.degrees !== 90 && suggestion.degrees !== 180 && suggestion.degrees !== 270)) {
        skipped.push(assetId);
        continue;
      }

      try {
        const existing = await this.assetService.getAssetEdits(auth, assetId);
        const preserved: AssetEditActionItem[] = (existing.edits as AssetEditActionItem[]).filter(
          (entry) => entry.action !== AssetEditAction.Rotate,
        );
        const nextEdits: AssetEditActionItem[] = [
          ...preserved,
          {
            action: AssetEditAction.Rotate,
            parameters: { angle: suggestion.degrees },
          },
        ];

        await this.assetService.editAsset(auth, assetId, { edits: nextEdits });
        applied.push(assetId);
      } catch (error) {
        this.logger.warn(
          `Could not apply rotation suggestion for asset ${assetId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        skipped.push(assetId);
      }
    }

    if (applied.length > 0) {
      await this.rotationSuggestionRepository.deleteForAssets(applied);
    }

    return { applied, skipped };
  }

  async dismiss(auth: AuthDto, dto: RotationSuggestionActionDto): Promise<RotationSuggestionDismissResponseDto> {
    const dismissed = await this.rotationSuggestionRepository.dismissForUser(auth.user.id, dto.assetIds);
    return { dismissed };
  }
}
