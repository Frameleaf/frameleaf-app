import { Injectable } from '@nestjs/common';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { AssetVisibility, JobName, JobStatus, MlWorkload, QueueName } from 'src/enum.js';
import { PHOTO_NOT_READY, jobFailed, publishJobResult } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { processingSetAsideOverride } from 'src/queue/processing-failure.js';
import { OCR } from 'src/repositories/machine-learning.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { getDimensions } from 'src/utils/asset.util.js';
import { tokenizeForSearch } from 'src/utils/database.js';
import {
  DocumentRegion,
  cropBoxOf,
  hasReadableText,
  isRegionInsideCrop,
  looksLikeDocument,
  printBackSearchText,
} from 'src/utils/documents.js';
import { isOcrEnabled } from 'src/utils/misc.js';

@Injectable()
export class OcrService extends BaseService {
  @OnJob({ name: JobName.OcrQueueAll, queue: QueueName.Ocr })
  async handleQueueOcr({ force, includeSetAside }: JobOf<JobName.OcrQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isOcrEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.queueSelection(
      JobName.Ocr,
      this.assetJobRepository.selectionForOcrJob(force),
      ...processingSetAsideOverride(force, includeSetAside),
    );

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.Ocr, queue: QueueName.Ocr })
  async handleOcr({ id }: JobOf<JobName.Ocr>): Promise<JobStatus> {
    const { machineLearning, smartAlbums } = await this.getConfig({ withCache: true });
    if (!isOcrEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }

    await this.jobRepository.guardAssetSource(id);
    const asset = await this.assetJobRepository.getForOcr(id);
    if (!asset) {
      return (await this.assetJobRepository.isGone(id)) ? JobStatus.Skipped : jobFailed(PHOTO_NOT_READY);
    }
    // Hidden first: a Live Photo's motion part never gets a preview, so waiting for one would never end
    if (asset.visibility === AssetVisibility.Hidden && !asset.isPrintBack) {
      return JobStatus.Skipped;
    }
    if (!asset.previewFile) {
      // like search and faces: once this run's thumbnail step ended without a preview, none is coming
      if (await this.jobRepository.previewMayArrive(id)) deferJobUntilDependency('source-unavailable');
      return JobStatus.Skipped;
    }

    const selection = await this.selectRoutedMlDestination({
      workload: MlWorkload.Ocr,
      jobId: id,
      jobName: JobName.Ocr,
      // FL-1484: the photo's owner may keep their photos at home
      ownerId: await this.assetJobRepository.getOwnerId(id),
    });
    const ocrResults = await this.machineLearningRepository.ocr(selection, asset.previewFile, machineLearning.ocr);
    // Decided before the publication, which a queue job defers past this handler. A crop is not
    // weighed here: the album's own check reads the stored, visible lines.
    const isDocument = looksLikeDocument(ocrResults.text.map((text) => ({ text })));
    await publishJobResult(async () => {
      const { ocrDataList, searchText } = this.parseOcrResults(id, ocrResults, await this.getCropVisibility(id));
      // FL-967: a back's text is filed under its front, with the owner's corrections, and never under the back
      await this.ocrRepository.upsert(id, ocrDataList, asset.isPrintBack ? '' : searchText);
      if (asset.isPrintBack) {
        const lines = ocrDataList
          .filter((line) => line.isVisible !== false)
          .map((line, index) => ({ ...line, id: `read-${index}` }));
        const edits = await this.ocrRepository.getDocumentEdits(id);
        await this.ocrRepository.setPrintBackSearchText(id, printBackSearchText(lines, edits));
      }
      await this.assetRepository.upsertJobStatus({ assetId: id, ocrAt: new Date() });
    });
    // The Documents album only takes a photo whose text was read as a page. One described before
    // its text was read is looked at again now.
    if (isDocument && smartAlbums.enabled && smartAlbums.builtIn.documents.enabled) {
      await this.jobRepository.collectFollowups(() =>
        this.jobRepository.queue({ name: JobName.SmartAlbumReevaluate, data: { id, kind: 'documents' } }),
      );
    }

    this.logger.debug(`Processed ${ocrResults.text.length} OCR result(s) for ${id}`);
    return JobStatus.Success;
  }

  /**
   * FL-63: the preview is read uncropped, so a cropped photo's lines are checked against the crop as
   * they are stored, the way an edit checks them (`checkOcrVisibility`). Reading a cropped photo again
   * must not make the text the crop removed visible or searchable again.
   */
  private async getCropVisibility(id: string) {
    const asset = await this.assetRepository.getForOcr(id);
    const crop = asset ? cropBoxOf(asset.edits) : undefined;
    if (!asset || !crop) {
      return;
    }
    const dimensions = getDimensions(asset);
    return (region: DocumentRegion) => isRegionInsideCrop(region, dimensions, crop);
  }

  private parseOcrResults(
    id: string,
    { box, boxScore, text, textScore }: OCR,
    isVisible?: (region: DocumentRegion) => boolean,
  ) {
    const ocrDataList = [];
    const searchTokens = [];
    for (let i = 0; i < text.length; i++) {
      const rawText = text[i];
      if (!hasReadableText(rawText)) {
        continue;
      }
      const boxOffset = i * 8;
      const region = {
        x1: box[boxOffset],
        y1: box[boxOffset + 1],
        x2: box[boxOffset + 2],
        y2: box[boxOffset + 3],
        x3: box[boxOffset + 4],
        y3: box[boxOffset + 5],
        x4: box[boxOffset + 6],
        y4: box[boxOffset + 7],
      };
      const visible = isVisible ? isVisible(region) : true;
      ocrDataList.push({
        assetId: id,
        ...region,
        boxScore: boxScore[i],
        textScore: textScore[i],
        text: rawText,
        ...(isVisible && { isVisible: visible }),
      });
      if (visible) {
        searchTokens.push(...tokenizeForSearch(rawText));
      }
    }

    return { ocrDataList, searchText: searchTokens.join(' ') };
  }
}
