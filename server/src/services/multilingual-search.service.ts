import { Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent } from 'src/decorators.js';
import { MultilingualSearchStatusResponseDto } from 'src/dtos/search.dto.js';
import { FrameleafEnvironment, FrameleafWorker, SystemMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { isSmartSearchEnabled } from 'src/utils/misc.js';
import { isHeavyWorkWindow, nextOvernightStart } from 'src/utils/overnight.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';

export const DEFAULT_MULTILINGUAL_TEXT_MODEL = 'embeddinggemma-300m';
const PROGRESS_KEY = 'multilingual-text-search' as SystemMetadataKey;
const BATCH_SIZE = 100;
const BATCH_PAUSE_MS = 200;
const RETRY_MS = 10 * 60 * 1000;
const MAX_TRANSCRIPT_SUMMARY_CHARS = 800;
const MAX_COMBINED_TEXT_CHARS = 2400;

export type MultilingualSearchProgress = {
  running: boolean;
  waitingForQuietHours: boolean;
  cursor: string | null;
  indexed: number;
  total: number;
  modelKey: string;
  generation?: number;
  failed?: boolean;
};

export const multilingualTextSetting = (
  clip: SystemConfig['machineLearning']['clip'] | undefined,
): { enabled: boolean; modelName: string } => ({
  enabled: Boolean(clip?.multilingualText?.enabled),
  modelName: clip?.multilingualText?.modelName?.trim() || DEFAULT_MULTILINGUAL_TEXT_MODEL,
});

/**
 * Combines an asset's AI/manual description, OCR text, and video transcript summary into a
 * single normalized document for multilingual text embedding (FL-1052).
 */
export const composeMultilingualSearchText = ({
  description,
  ocrText,
  transcript,
}: {
  description?: string | null;
  ocrText?: string | null;
  transcript?: string | null;
}): string | null => {
  const parts: string[] = [];
  const cleanDescription = description?.replaceAll(/\s+/g, ' ').trim();
  if (cleanDescription) {
    parts.push(cleanDescription);
  }
  const cleanOcr = ocrText?.replaceAll(/\s+/g, ' ').trim();
  if (cleanOcr) {
    parts.push(cleanOcr);
  }
  const cleanTranscript = transcript?.replaceAll(/\s+/g, ' ').trim();
  if (cleanTranscript) {
    parts.push(
      cleanTranscript.length > MAX_TRANSCRIPT_SUMMARY_CHARS
        ? cleanTranscript.slice(0, MAX_TRANSCRIPT_SUMMARY_CHARS).trimEnd()
        : cleanTranscript,
    );
  }
  if (parts.length === 0) {
    return null;
  }
  const combined = parts.join('\n');
  return combined.length > MAX_COMBINED_TEXT_CHARS ? combined.slice(0, MAX_COMBINED_TEXT_CHARS).trimEnd() : combined;
};

/**
 * FL-1052: optional multilingual text-embedding channel (EmbeddingGemma) for AI descriptions,
 * OCR text, and video transcript summaries. Off by default; turning it on triggers a background
 * backfill that respects overnight quiet hours.
 */
@Injectable()
export class MultilingualSearchService extends BaseService {
  private passRunning = false;
  private resumeTimer?: ReturnType<typeof setTimeout>;
  private shuttingDown = false;

  @OnEvent({ name: 'AppShutdown' })
  onShutdown(): void {
    this.shuttingDown = true;
    this.clearResumeTimer();
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>): void {
    const before = multilingualTextSetting(oldConfig.machineLearning.clip);
    const after = multilingualTextSetting(newConfig.machineLearning.clip);
    if (!after.enabled) {
      this.clearResumeTimer();
      if (before.enabled) {
        void this.markStopped(after.modelName);
      }
      return;
    }
    if (!before.enabled || before.modelName !== after.modelName) {
      void this.startPass(after.modelName).catch((error) => this.passFailed(error));
    }
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    const { enabled, modelName } = multilingualTextSetting(machineLearning.clip);
    if (!enabled || !isSmartSearchEnabled(machineLearning)) {
      return;
    }
    const progress = await this.getProgress();
    if (!progress || progress.modelKey !== modelName) {
      void this.startPass(modelName).catch((error) => this.passFailed(error));
    } else if (progress.running || progress.waitingForQuietHours || progress.failed) {
      void this.resume().catch((error) => this.passFailed(error));
    }
  }

  async getStatus(auth: AuthDto): Promise<MultilingualSearchStatusResponseDto> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { enabled, modelName } = multilingualTextSetting(machineLearning.clip);
    const progress = await this.getProgress();
    const matchesModel = progress?.modelKey === modelName;
    const running = enabled && matchesModel && Boolean(progress?.running || progress?.failed);
    const waitingForQuietHours = enabled && matchesModel && Boolean(progress?.waitingForQuietHours);
    return {
      enabled,
      modelName,
      running,
      waitingForQuietHours,
      indexed: auth.user.isAdmin && matchesModel ? (progress?.indexed ?? 0) : 0,
      total: auth.user.isAdmin && matchesModel ? (progress?.total ?? 0) : 0,
    };
  }

  /**
   * Embeds one asset's description + OCR + transcript summary if multilingual text search is on.
   * Best-effort: logs and swallows errors so description/OCR pipelines never fail.
   */
  async embedAsset(assetId: string): Promise<void> {
    try {
      const { machineLearning } = await this.getConfig({ withCache: true });
      const { enabled, modelName } = multilingualTextSetting(machineLearning.clip);
      if (!enabled || !isSmartSearchEnabled(machineLearning)) {
        return;
      }
      const source = await this.searchRepository.getAssetMultilingualTextSource(assetId);
      if (!source) {
        await this.searchRepository.deleteSmartSearchTextEmbedding(assetId);
        return;
      }
      const text = composeMultilingualSearchText(source);
      if (!text) {
        await this.searchRepository.deleteSmartSearchTextEmbedding(assetId);
        return;
      }
      const selection = await this.selectClipTextDestination({ ownerId: source.ownerId });
      const embedding = await this.machineLearningRepository.encodeMultilingualText(selection, text, {
        modelName,
        mode: 'document',
      });
      await this.searchRepository.upsertSmartSearchTextEmbedding(assetId, embedding, modelName);
    } catch (error) {
      this.logger.warn(
        `Multilingual text embedding failed for asset ${assetId}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  /**
   * Returns milliseconds until the next overnight window when quiet hours hold backfill work,
   * `-1` when no schedule exists, or `null` when backfill may execute immediately.
   */
  async quietHoursDelayMs(): Promise<number | null> {
    const config = await this.getConfig({ withCache: true });
    const quietHours =
      Boolean(config.nightlyTasks?.quietHours) &&
      this.configRepository.getEnv().environment !== FrameleafEnvironment.Testing;
    if (!quietHours) {
      return null;
    }
    const zone = serverTimeZone(config.server);
    const overnight = await this.systemMetadataRepository.get(SystemMetadataKey.OvernightSequence);
    if (isHeavyWorkWindow(DateTime.now(), config.nightlyTasks, zone, overnight?.quiet?.caughtUpAt)) {
      return null;
    }
    const nextStart = nextOvernightStart(config.nightlyTasks, zone);
    if (!nextStart) {
      return -1;
    }
    return Math.max(1000, nextStart.getTime() - Date.now());
  }

  async startPass(modelKey: string): Promise<void> {
    this.clearResumeTimer();
    const previous = await this.getProgress();
    const total = await this.searchRepository.countMultilingualTextCandidates();
    await this.saveProgress({
      running: true,
      waitingForQuietHours: false,
      cursor: null,
      indexed: 0,
      total,
      modelKey,
      generation: (previous?.generation ?? 0) + 1,
      failed: false,
    });
    await this.resume();
  }

  async resume(): Promise<void> {
    if (this.passRunning || this.shuttingDown) {
      return;
    }
    this.passRunning = true;
    try {
      while (!this.shuttingDown) {
        const progress = await this.getProgress();
        if (!progress || (!progress.running && !progress.waitingForQuietHours && !progress.failed)) {
          return;
        }
        const { machineLearning } = await this.getConfig({ withCache: false });
        const { enabled, modelName } = multilingualTextSetting(machineLearning.clip);
        if (!enabled || !isSmartSearchEnabled(machineLearning) || progress.modelKey !== modelName) {
          await this.saveProgress({ ...progress, running: false, waitingForQuietHours: false, failed: false });
          return;
        }

        const quietDelay = await this.quietHoursDelayMs();
        if (quietDelay !== null) {
          await this.saveProgress({ ...progress, running: false, waitingForQuietHours: true, failed: false });
          if (quietDelay > 0) {
            this.scheduleResume(quietDelay);
          }
          return;
        }

        if (progress.waitingForQuietHours || progress.failed) {
          await this.saveProgress({ ...progress, running: true, waitingForQuietHours: false, failed: false });
        }

        const batch = await this.searchRepository.getMultilingualTextBatch(progress.cursor, BATCH_SIZE);
        if (batch.length === 0) {
          await this.saveProgress({
            ...progress,
            running: false,
            waitingForQuietHours: false,
            failed: false,
            total: Math.max(progress.total, progress.indexed),
          });
          return;
        }

        let indexed = progress.indexed;
        let cursor = progress.cursor;
        for (const row of batch) {
          if (this.shuttingDown) {
            return;
          }
          cursor = row.assetId;
          const text = composeMultilingualSearchText(row);
          if (!text) {
            continue;
          }
          const selection = await this.selectClipTextDestination({ ownerId: row.ownerId });
          const embedding = await this.machineLearningRepository.encodeMultilingualText(selection, text, {
            modelName,
            mode: 'document',
          });
          await this.searchRepository.upsertSmartSearchTextEmbedding(row.assetId, embedding, modelName);
          indexed += 1;
        }

        const latest = await this.getProgress();
        if (latest && latest.generation !== progress.generation) {
          // A newer pass started while this batch ran; loop to follow it.
          continue;
        }
        await this.saveProgress({
          ...progress,
          running: true,
          waitingForQuietHours: false,
          cursor,
          indexed,
          failed: false,
        });
        await delay(BATCH_PAUSE_MS);
      }
    } catch (error) {
      const progress = await this.getProgress();
      if (progress) {
        await this.saveProgress({ ...progress, running: false, waitingForQuietHours: false, failed: true });
      }
      this.scheduleResume(RETRY_MS);
      throw error;
    } finally {
      this.passRunning = false;
    }
  }

  private async getProgress(): Promise<MultilingualSearchProgress | null> {
    return ((await this.systemMetadataRepository.get(PROGRESS_KEY)) as MultilingualSearchProgress | null) ?? null;
  }

  private async saveProgress(progress: MultilingualSearchProgress): Promise<void> {
    await this.systemMetadataRepository.set(PROGRESS_KEY, progress as never);
  }

  private async markStopped(modelKey: string): Promise<void> {
    const progress = await this.getProgress();
    if (progress) {
      await this.saveProgress({
        ...progress,
        modelKey,
        running: false,
        waitingForQuietHours: false,
        failed: false,
      });
    }
  }

  private scheduleResume(ms: number): void {
    this.clearResumeTimer();
    if (this.shuttingDown) {
      return;
    }
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      void this.resume().catch((error) => this.passFailed(error));
    }, ms);
    this.resumeTimer.unref?.();
  }

  private clearResumeTimer(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
  }

  private passFailed(error: unknown): void {
    this.logger.warn(
      `Multilingual text search backfill paused on error: ${error instanceof Error ? error.message : error}`,
    );
  }
}
