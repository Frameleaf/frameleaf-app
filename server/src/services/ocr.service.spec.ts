import type { QueueExecution } from 'src/queue/types.js';
import { AssetFileType, AssetType, AssetVisibility, FrameleafWorker, JobName, JobStatus } from 'src/enum.js';
import { PHOTO_NOT_READY, queueExecution } from 'src/queue/context.js';
import { OcrService } from 'src/services/ocr.service.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as configStubMod from 'test/fixtures/system-config.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { AssetFactory } = assetFactoryMod;
const { systemConfigStub } = configStubMod;

describe('OcrService', suiteBlock_1);
function suiteBlock_1() {
  let service: OcrService;
  let deps: ServiceMocks;

  function stubDetectedLines(...lines: string[]) {
    const payload = {
      box: lines.flatMap((_, lineIdx) => Array.from({ length: 8 }, (_, coordIdx) => lineIdx * 10 + coordIdx)),
      boxScore: lines.map(() => 0.9),
      text: lines,
      textScore: lines.map(() => 0.95),
    };
    deps.machineLearning.ocr.mockResolvedValue(payload);
  }
  const defaultPreviewPath = '/uploads/user-id/thumbs/path.jpg';
  function makeBoxRow(assetId: string, text: string, boxScore: number, textScore: number, origin: number) {
    return {
      assetId,
      boxScore,
      text,
      textScore,
      x1: origin,
      y1: origin + 10,
      x2: origin + 20,
      y2: origin + 30,
      x3: origin + 40,
      y3: origin + 50,
      x4: origin + 60,
      y4: origin + 70,
    };
  }
  function initHarness() {
    const harness = newTestService(OcrService);
    service = harness.sut;
    deps = harness.mocks;
    deps.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
    const defaultAsset = {
      isPrintBack: false,
      previewFile: defaultPreviewPath,
      visibility: AssetVisibility.Timeline as AssetVisibility,
    };
    deps.assetJob.getForOcr.mockResolvedValue(defaultAsset);
  }
  beforeEach(initHarness);
  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }

  describe('print back OCR (FL-967)', runPrintBackOcrSpecs);
  function runPrintBackOcrSpecs() {
    const hiddenPrintBack = {
      visibility: AssetVisibility.Hidden,
      previewFile: '/uploads/back.jpg',
      isPrintBack: true,
    };
    it('reads a hidden print back and indexes its text for the front side only', runPrintBackFront);
    async function runPrintBackFront() {
      deps.assetJob.getForOcr.mockResolvedValue(hiddenPrintBack);
      deps.ocr.getDocumentEdits.mockResolvedValue([]);
      stubDetectedLines('Bonfire night');
      await expect(service.handleOcr({ id: 'back' })).resolves.toBe(JobStatus.Success);
      expect(deps.ocr.upsert).toHaveBeenCalledWith('back', expect.any(Array), '');
      expect(deps.ocr.setPrintBackSearchText).toHaveBeenCalledWith('back', 'Bonfire night');
    }
    it('preserves owner text corrections when re-reading a print back', runPrintBackEdits);
    async function runPrintBackEdits() {
      deps.assetJob.getForOcr.mockResolvedValue(hiddenPrintBack);
      deps.ocr.getDocumentEdits.mockResolvedValue([
        {
          id: 'edit-1',
          key: 'line:gone',
          action: 'correct',
          value: 'Bonfire',
          sourceText: 'Bonfrie',
          revision: 1,
          x1: 0,
          y1: 1,
          x2: 2,
          y2: 3,
          x3: 4,
          y3: 5,
          x4: 6,
          y4: 7,
        },
      ] as never);
      stubDetectedLines('Bonfrie');
      await service.handleOcr({ id: 'back' });
      expect(deps.ocr.setPrintBackSearchText).toHaveBeenCalledWith('back', 'Bonfire');
    }
    it('skips hidden Live Photo motion parts that are not print backs', runSkipHiddenMotion);
    async function runSkipHiddenMotion() {
      deps.assetJob.getForOcr.mockResolvedValue({ ...hiddenPrintBack, isPrintBack: false });
      await expect(service.handleOcr({ id: 'motion' })).resolves.toBe(JobStatus.Skipped);
      expect(deps.machineLearning.ocr).not.toHaveBeenCalled();
    }
  }
  describe('queueing OCR jobs', suiteBlock_3);
  function suiteBlock_3() {
    it('skips queuing when machine learning is disabled', specCase_4);
    async function specCase_4() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(service.handleQueueOcr({ force: false })).resolves.toBe(JobStatus.Skipped);

      expect(deps.assetJob.selectionForOcrJob).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).not.toHaveBeenCalled();
    }

    const queueOcrCases = [
      { label: 'queues only assets missing OCR when force is false', force: false },
      { label: 'queues all eligible assets without deleting existing rows when force is true', force: true },
    ];
    for (const { label, force } of queueOcrCases) {
      it(label, runQueueOcrCase);
      async function runQueueOcrCase() {
        const sample = AssetFactory.create();
        const selection = { selected: [sample] } as never;
        deps.assetJob.selectionForOcrJob.mockReturnValue(selection);
        await service.handleQueueOcr({ force });
        expect(deps.assetJob.selectionForOcrJob).toHaveBeenCalledWith(force);
        expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.Ocr, selection);
        if (force) {
          expect(deps.ocr.deleteAll).not.toHaveBeenCalled();
        }
      }
    }
  }
  describe('running OCR on an asset', suiteBlock_5);
  function suiteBlock_5() {
    it('skips processing when machine learning is disabled', specCase_6);
    async function specCase_6() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);
      await expect(service.handleOcr({ id: 'asset-123' })).resolves.toEqual(JobStatus.Skipped);
      expect(deps.assetJob.getForOcr).not.toHaveBeenCalled();
      expect(deps.machineLearning.ocr).not.toHaveBeenCalled();
      expect(deps.ocr.upsert).not.toHaveBeenCalled();
    }
    it('skips assets lacking a preview path', specCase_7);
    async function specCase_7() {
      const item = AssetFactory.create();
      deps.assetJob.getForOcr.mockResolvedValue({
        isPrintBack: false,
        visibility: AssetVisibility.Timeline,
        previewFile: null,
      });
      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Skipped);
      expect(deps.ocr.upsert).not.toHaveBeenCalled();
      expect(deps.machineLearning.ocr).not.toHaveBeenCalled();
    }
    it('makes an ephemeral preview for an on-demand library asset lacking a stored preview (FL-2033)', async () => {
      const item = AssetFactory.create();
      deps.assetJob.getForOcr.mockResolvedValue({
        isPrintBack: false,
        visibility: AssetVisibility.Timeline,
        previewFile: null,
      });
      deps.asset.getForOnDemandThumbnail.mockResolvedValue({
        id: item.id,
        ownerId: item.ownerId,
        type: AssetType.Image,
        isEdited: false,
        originalPath: '/library/receipt.jpg',
        isLocked: false,
      });
      deps.machineLearning.ocr.mockResolvedValue({
        box: Array.from({ length: 8 }, (_, idx) => (idx + 1) * 10),
        boxScore: [0.9],
        text: ['Receipt Total'],
        textScore: [0.95],
      });

      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Success);

      expect(deps.media.generateThumbnail).toHaveBeenCalledOnce();
      expect(deps.machineLearning.ocr).toHaveBeenCalledOnce();
      expect(deps.ocr.upsert).toHaveBeenCalledOnce();
    });
    it('skips a hidden motion asset without waiting for a preview', async () => {
      deps.assetJob.getForOcr.mockResolvedValue({
        isPrintBack: false,
        visibility: AssetVisibility.Hidden,
        previewFile: null,
      });

      await expect(service.handleOcr({ id: 'motion-part' })).resolves.toEqual(JobStatus.Skipped);

      expect(deps.job.previewMayArrive).not.toHaveBeenCalled();
    });

    it('persists recognized OCR boxes and concatenated search text', specCase_8);
    async function specCase_8() {
      const item = AssetFactory.create();
      const coords = Array.from({ length: 16 }, (_, idx) => (idx + 1) * 10);
      const scores = { boxScore: [0.9, 0.8], text: ['One Two Three', 'Four Five'], textScore: [0.95, 0.85] };
      deps.machineLearning.ocr.mockResolvedValue({ box: coords, ...scores });

      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Success);

      const expectedModelParams = {
        modelName: 'PP-OCRv6_small',
        minDetectionScore: 0.5,
        minRecognitionScore: 0.8,
        maxResolution: 736,
      };
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedOpts = expect.objectContaining(expectedModelParams);
      expect(deps.machineLearning.ocr).toHaveBeenCalledWith(expectedDest, defaultPreviewPath, expectedOpts);
      const expectedRows = [
        makeBoxRow(item.id, 'One Two Three', 0.9, 0.95, 10),
        makeBoxRow(item.id, 'Four Five', 0.8, 0.85, 90),
      ];
      expect(deps.ocr.upsert).toHaveBeenCalledWith(item.id, expectedRows, ['One Two Three', 'Four Five'].join(' '));
    }
    it('discards punctuation-only detections that contain no letter or digit', async () => {
      const item = AssetFactory.create();
      stubDetectedLines('-', 'COKE', '—', '.', '日本');

      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Success);

      expect(deps.ocr.upsert).toHaveBeenCalledWith(
        item.id,
        [expect.objectContaining({ text: 'COKE', x1: 10 }), expect.objectContaining({ text: '日本', x1: 40 })],
        expect.stringContaining('COKE'),
      );
      expect(deps.job.queue).not.toHaveBeenCalled();
    });

    it('queues a Documents smart-album reevaluation for document-like OCR output', async () => {
      const item = AssetFactory.create();
      stubDetectedLines('CORNER MARKET', '12 Main Street', 'Milk 2L 4.99', 'Bread 3.49', 'Subtotal 8.48', 'Total 8.90');
      deps.systemMetadata.get.mockResolvedValue({ smartAlbums: { enabled: true } });
      deps.job.collectFollowups.mockImplementation((action) => action());

      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Success);

      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.SmartAlbumReevaluate,
        data: { id: item.id, kind: 'documents' },
      });
    });

    it('marks boxes outside a crop edit invisible and excludes them from search text', async () => {
      const item = AssetFactory.create();
      deps.asset.getForOcr.mockResolvedValue({
        edits: [{ action: 'crop', parameters: { x: 0, y: 0, width: 100, height: 100 } }],
        exifImageWidth: 200,
        exifImageHeight: 200,
        orientation: null,
      } as never);
      deps.machineLearning.ocr.mockResolvedValue({
        box: [0.05, 0.05, 0.4, 0.05, 0.4, 0.1, 0.05, 0.1, 0.6, 0.8, 0.9, 0.8, 0.9, 0.85, 0.6, 0.85],
        boxScore: [0.9, 0.9],
        text: ['Kept', 'Cropped'],
        textScore: [0.9, 0.9],
      });

      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Success);

      expect(deps.ocr.upsert).toHaveBeenCalledWith(
        item.id,
        [
          expect.objectContaining({ text: 'Kept', isVisible: true }),
          expect.objectContaining({ text: 'Cropped', isVisible: false }),
        ],
        'Kept',
      );
    });

    it('forwards custom OCR configuration parameters to machine learning', specCase_9);
    async function specCase_9() {
      const item = AssetFactory.create();
      const customOcr = {
        modelName: 'PP-OCRv5_server',
        minDetectionScore: 0.8,
        minRecognitionScore: 0.9,
        maxResolution: 1500,
      };
      const ocrConfig = { machineLearning: { enabled: true, ocr: { ...customOcr, enabled: true } } };
      deps.systemMetadata.get.mockResolvedValue(ocrConfig);
      stubDetectedLines();
      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Success);
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedOpts = expect.objectContaining(customOcr);
      expect(deps.machineLearning.ocr).toHaveBeenCalledWith(expectedDest, defaultPreviewPath, expectedOpts);
      expect(deps.ocr.upsert).toHaveBeenCalledWith(item.id, [], '');
    }

    it('skips hidden non-print-back assets even when a preview exists', specCase_10);
    async function specCase_10() {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      const hiddenVisibility = AssetVisibility.Hidden;
      const hiddenMeta = { isPrintBack: false, previewFile: item.files[0].path, visibility: hiddenVisibility };
      deps.assetJob.getForOcr.mockResolvedValue(hiddenMeta);
      await expect(service.handleOcr({ id: item.id })).resolves.toEqual(JobStatus.Skipped);
      expect(deps.machineLearning.ocr).not.toHaveBeenCalled();
      expect(deps.ocr.upsert).not.toHaveBeenCalled();
    }
    it('records PHOTO_NOT_READY and fails when the asset row is missing but not deleted (FL-2109)', specCase_11);
    async function specCase_11() {
      deps.assetJob.getForOcr.mockResolvedValue(undefined);
      deps.assetJob.isGone.mockResolvedValue(false);
      const execution = {} as QueueExecution;
      async function runMissingAsset() {
        await expect(service.handleOcr({ id: 'missing-id' })).resolves.toEqual(JobStatus.Failed);
      }
      await queueExecution.run(execution, runMissingAsset);
      expect(execution.lastProblem).toBe(PHOTO_NOT_READY);
      expect(deps.machineLearning.ocr).not.toHaveBeenCalled();
      expect(deps.ocr.upsert).not.toHaveBeenCalled();
    }
    it('skips cleanly when the asset was already deleted before processing (FL-2109)', async () => {
      deps.assetJob.getForOcr.mockResolvedValue(undefined);
      deps.assetJob.isGone.mockResolvedValue(true);

      await expect(service.handleOcr({ id: 'removed-id' })).resolves.toEqual(JobStatus.Skipped);
    });

    describe('search text tokenization', suiteBlock_12);
    function suiteBlock_12() {
      const tokenCases = [
        { label: 'Chinese bigrams', input: ['機器學習'], expected: '機器 器學 學習' },
        { label: 'Japanese bigrams', input: ['テスト'], expected: 'テス スト' },
        { label: 'Korean bigrams', input: ['한국어'], expected: '한국 국어' },
        { label: 'Latin passthrough', input: ['Hello World'], expected: 'Hello World' },
        { label: 'mixed CJK and Latin', input: ['機器學習Model'], expected: '機器 器學 學習 Model' },
        { label: 'digits followed by CJK', input: ['2024年レポート'], expected: '2024 年レ レポ ポー ート' },
        { label: 'multiple OCR boxes', input: ['機器', 'Learning'], expected: '機器 Learning' },
        { label: 'whitespace normalization', input: ['  Hello   World  '], expected: 'Hello World' },
        { label: 'single CJK character', input: ['A', '中', 'B'], expected: 'A 中 B' },
      ];
      for (const { label, input, expected } of tokenCases) {
        it(`tokenizes ${label}`, runTokenCase);
        async function runTokenCase() {
          const item = AssetFactory.create();
          stubDetectedLines(...input);
          await service.handleOcr({ id: item.id });
          expect(deps.ocr.upsert).toHaveBeenCalledWith(item.id, expect.any(Array), expected);
        }
      }
    }
  }
}
