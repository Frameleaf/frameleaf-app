import { Injectable } from '@nestjs/common';
import type { OCR } from 'src/repositories/machine-learning.repository.js';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { AssetVisibility, JobName, JobStatus, MlWorkload, QueueName } from 'src/enum.js';
import { PHOTO_NOT_READY, jobFailed, publishJobResult } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { BaseService } from 'src/services/base.service.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { tokenizeForSearch } from 'src/utils/database.js';
import {
  type DocumentRegion,
  cropBoxOf,
  hasReadableText,
  isRegionInsideCrop,
  looksLikeDocument,
  printBackSearchText,
} from 'src/utils/documents.js';
import { isOcrEnabled } from 'src/utils/misc.js';

type VisibilityPredicate = (region: DocumentRegion) => boolean;

type ParsedOcrLine = DocumentRegion & {
  assetId: string;
  boxScore: number;
  textScore: number;
  text: string;
  isVisible?: boolean;
};

const QUAD_COORDINATE_COUNT = 8;

const extractQuadRegion = (coords: number[], lineIndex: number): DocumentRegion => {
  const start = lineIndex * QUAD_COORDINATE_COUNT;
  return {
    x1: coords[start],
    y1: coords[start + 1],
    x2: coords[start + 2],
    y2: coords[start + 3],
    x3: coords[start + 4],
    y3: coords[start + 5],
    x4: coords[start + 6],
    y4: coords[start + 7],
  };
};

const buildOcrRecords = (
  assetId: string,
  payload: OCR,
  visibilityCheck?: VisibilityPredicate,
): { records: ParsedOcrLine[]; searchText: string } => {
  const records: ParsedOcrLine[] = [];
  const indexedTokens: string[] = [];

  for (let idx = 0; idx < payload.text.length; idx++) {
    const lineText = payload.text[idx];
    if (!hasReadableText(lineText)) {
      continue;
    }

    const region = extractQuadRegion(payload.box, idx);
    const visible = visibilityCheck ? visibilityCheck(region) : true;
    const entry: ParsedOcrLine = {
      assetId,
      ...region,
      boxScore: payload.boxScore[idx],
      textScore: payload.textScore[idx],
      text: lineText,
      ...(visibilityCheck ? { isVisible: visible } : {}),
    };

    records.push(entry);
    if (visible) {
      indexedTokens.push(...tokenizeForSearch(lineText));
    }
  }

  return { records, searchText: indexedTokens.join(' ') };
};

@Injectable()
export class OcrService extends BaseService {
  @OnJob({ name: JobName.OcrQueueAll, queue: QueueName.Ocr })
  async handleQueueOcr(job: JobOf<JobName.OcrQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isOcrEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    const selection = this.assetJobRepository.selectionForOcrJob(job.force);
    await this.jobRepository.queueSelection(
      JobName.Ocr,
      selection,
      ...processingSetAsideOverride(job.force, job.includeSetAside),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.Ocr, queue: QueueName.Ocr })
  async handleOcr(job: JobOf<JobName.Ocr>): Promise<JobStatus> {
    const assetId = job.id;
    const { machineLearning, smartAlbums } = await this.getConfig({ withCache: true });
    if (!isOcrEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.guardAssetSource(assetId);
    const target = await this.assetJobRepository.getForOcr(assetId);
    if (!target) {
      const removed = await this.assetJobRepository.isGone(assetId);
      return removed ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }

    if (target.visibility === AssetVisibility.Hidden && !target.isPrintBack) {
      return JobStatus.Skipped;
    }

    const run = await this.withMlPreview(assetId, target.previewFile, async (previewPath) => {
      const ownerId = await this.assetJobRepository.getOwnerId(assetId);
      const destination = await this.selectRoutedMlDestination({
        workload: MlWorkload.Ocr,
        jobId: assetId,
        jobName: JobName.Ocr,
        ownerId,
      });

      const detected = await this.machineLearningRepository.ocr(destination, previewPath, machineLearning.ocr);
      const matchesDocument = looksLikeDocument(detected.text.map((line) => ({ text: line })));

      await publishJobResult(async () => {
        const visibilityCheck = await this.buildCropVisibilityCheck(assetId);
        const { records, searchText } = buildOcrRecords(assetId, detected, visibilityCheck);

        await this.ocrRepository.upsert(assetId, records, target.isPrintBack ? '' : searchText);
        if (target.isPrintBack) {
          await this.syncPrintBackIndex(assetId, records);
        }
        await this.assetRepository.upsertJobStatus({ assetId, ocrAt: new Date() });
      });

      if (matchesDocument && smartAlbums.enabled && smartAlbums.builtIn.documents.enabled) {
        await this.jobRepository.collectFollowups(() =>
          this.jobRepository.queue({
            name: JobName.SmartAlbumReevaluate,
            data: { id: assetId, kind: 'documents' },
          }),
        );
      }

      this.logger.debug(`Processed ${detected.text.length} OCR result(s) for ${assetId}`);
      return JobStatus.Success;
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

  private async syncPrintBackIndex(assetId: string, records: ParsedOcrLine[]): Promise<void> {
    const visibleLines = records
      .filter((entry) => entry.isVisible !== false)
      .map((entry, idx) => ({ ...entry, id: `read-${idx}` }));
    const edits = await this.ocrRepository.getDocumentEdits(assetId);
    await this.ocrRepository.setPrintBackSearchText(assetId, printBackSearchText(visibleLines, edits));
  }

  private async buildCropVisibilityCheck(assetId: string): Promise<VisibilityPredicate | undefined> {
    const asset = await this.assetRepository.getForOcr(assetId);
    const cropBox = asset ? cropBoxOf(asset.edits) : undefined;
    if (!asset || !cropBox) {
      return undefined;
    }
    const size = getDimensions(asset);
    return (region: DocumentRegion) => isRegionInsideCrop(region, size, cropBox);
  }
}
