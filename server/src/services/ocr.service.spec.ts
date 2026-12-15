import type { QueueExecution } from 'src/queue/types.js';
import { AssetFileType, AssetVisibility, FrameleafWorker, JobName, JobStatus } from 'src/enum.js';
import { PHOTO_NOT_READY, queueExecution } from 'src/queue/context.js';
import { OcrService } from 'src/services/ocr.service.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { systemConfigStub } from 'test/fixtures/system-config.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(OcrService.name, () => {
  let sut: OcrService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(OcrService));

    mocks.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
    mocks.assetJob.getForOcr.mockResolvedValue({
      isPrintBack: false,
      visibility: AssetVisibility.Timeline,
      previewFile: '/uploads/user-id/thumbs/path.jpg',
    });
  });

  const mockOcrResult = (...texts: string[]) => {
    mocks.machineLearning.ocr.mockResolvedValue({
      box: texts.flatMap((_, i) => Array.from({ length: 8 }, (_, j) => i * 10 + j)),
      boxScore: texts.map(() => 0.9),
      text: texts,
      textScore: texts.map(() => 0.95),
    });
  };

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('the back of a print (FL-967)', () => {
    const back = { visibility: AssetVisibility.Hidden, previewFile: '/uploads/back.jpg', isPrintBack: true };

    it('reads a hidden back, keeps its text out of its own search row and files it for the front', async () => {
      mocks.assetJob.getForOcr.mockResolvedValue(back);
      mocks.ocr.getDocumentEdits.mockResolvedValue([]);
      mockOcrResult('Bonfire night');

      await expect(sut.handleOcr({ id: 'back' })).resolves.toBe(JobStatus.Success);

      expect(mocks.ocr.upsert).toHaveBeenCalledWith('back', expect.any(Array), '');
      expect(mocks.ocr.setPrintBackSearchText).toHaveBeenCalledWith('back', 'Bonfire night');
    });

    it("keeps the owner's correction when the back is read again", async () => {
      mocks.assetJob.getForOcr.mockResolvedValue(back);
      const region = { x1: 0, y1: 1, x2: 2, y2: 3, x3: 4, y3: 5, x4: 6, y4: 7 };
      mocks.ocr.getDocumentEdits.mockResolvedValue([
        {
          id: 'e',
          key: 'line:gone',
          action: 'correct',
          value: 'Bonfire',
          sourceText: 'Bonfrie',
          revision: 1,
          ...region,
        },
      ] as never);
      mockOcrResult('Bonfrie');

      await sut.handleOcr({ id: 'back' });

      expect(mocks.ocr.setPrintBackSearchText).toHaveBeenCalledWith('back', 'Bonfire');
    });

    it('still skips a Live Photo motion part', async () => {
      mocks.assetJob.getForOcr.mockResolvedValue({ ...back, isPrintBack: false });

      await expect(sut.handleOcr({ id: 'motion' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.machineLearning.ocr).not.toHaveBeenCalled();
    });
  });

  describe('handleQueueOcr', () => {
    it('should do nothing if machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleQueueOcr({ force: false })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.assetJob.selectionForOcrJob).not.toHaveBeenCalled();
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
    });

    it('should queue the assets without ocr', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForOcrJob.mockReturnValue({ selected: [asset] } as never);

      await sut.handleQueueOcr({ force: false });

      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.Ocr,
        mocks.assetJob.selectionForOcrJob.mock.results[0].value,
      );
      expect(mocks.assetJob.selectionForOcrJob).toHaveBeenCalledWith(false);
    });

    it('should queue all the assets', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForOcrJob.mockReturnValue({ selected: [asset] } as never);

      await sut.handleQueueOcr({ force: true });

      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.Ocr,
        mocks.assetJob.selectionForOcrJob.mock.results[0].value,
      );
      expect(mocks.assetJob.selectionForOcrJob).toHaveBeenCalledWith(true);
      expect(mocks.ocr.deleteAll).not.toHaveBeenCalled();
    });
  });

  describe('handleOcr', () => {
    it('should do nothing if machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      expect(await sut.handleOcr({ id: '123' })).toEqual(JobStatus.Skipped);

      expect(mocks.assetJob.getForOcr).not.toHaveBeenCalled();
      expect(mocks.machineLearning.ocr).not.toHaveBeenCalled();
      expect(mocks.ocr.upsert).not.toHaveBeenCalled();
    });

    it('should skip assets without a resize path', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForOcr.mockResolvedValue({
        isPrintBack: false,
        visibility: AssetVisibility.Timeline,
        previewFile: null,
      });

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Skipped);

      expect(mocks.ocr.upsert).not.toHaveBeenCalled();
      expect(mocks.machineLearning.ocr).not.toHaveBeenCalled();
    });

    it('skips a hidden motion part without waiting for a preview it never gets', async () => {
      mocks.assetJob.getForOcr.mockResolvedValue({
        isPrintBack: false,
        visibility: AssetVisibility.Hidden,
        previewFile: null,
      });

      expect(await sut.handleOcr({ id: 'motion-part' })).toEqual(JobStatus.Skipped);

      expect(mocks.job.previewMayArrive).not.toHaveBeenCalled();
    });

    it('should save the returned objects', async () => {
      const asset = AssetFactory.create();
      mocks.machineLearning.ocr.mockResolvedValue({
        box: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160],
        boxScore: [0.9, 0.8],
        text: ['One Two Three', 'Four Five'],
        textScore: [0.95, 0.85],
      });

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Success);

      expect(mocks.machineLearning.ocr).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) }),
        '/uploads/user-id/thumbs/path.jpg',
        expect.objectContaining({
          modelName: 'PP-OCRv5_mobile',
          minDetectionScore: 0.5,
          minRecognitionScore: 0.8,
          maxResolution: 736,
        }),
      );
      expect(mocks.ocr.upsert).toHaveBeenCalledWith(
        asset.id,
        [
          {
            assetId: asset.id,
            boxScore: 0.9,
            text: 'One Two Three',
            textScore: 0.95,
            x1: 10,
            y1: 20,
            x2: 30,
            y2: 40,
            x3: 50,
            y3: 60,
            x4: 70,
            y4: 80,
          },
          {
            assetId: asset.id,
            boxScore: 0.8,
            text: 'Four Five',
            textScore: 0.85,
            x1: 90,
            y1: 100,
            x2: 110,
            y2: 120,
            x3: 130,
            y3: 140,
            x4: 150,
            y4: 160,
          },
        ],
        'One Two Three Four Five',
      );
    });

    it('drops a shape read as a mark: a line with no letter or digit is not text', async () => {
      const asset = AssetFactory.create();
      mockOcrResult('-', 'COKE', '—', '.', '日本');

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Success);

      expect(mocks.ocr.upsert).toHaveBeenCalledWith(
        asset.id,
        [expect.objectContaining({ text: 'COKE', x1: 10 }), expect.objectContaining({ text: '日本', x1: 40 })],
        expect.stringContaining('COKE'),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('asks the Documents album to look again at a photo that reads as a page', async () => {
      const asset = AssetFactory.create();
      mockOcrResult('CORNER MARKET', '12 Main Street', 'Milk 2L 4.99', 'Bread 3.49', 'Subtotal 8.48', 'Total 8.90');
      mocks.systemMetadata.get.mockResolvedValue({ smartAlbums: { enabled: true } });
      mocks.job.collectFollowups.mockImplementation((action) => action());

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Success);

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SmartAlbumReevaluate,
        data: { id: asset.id, kind: 'documents' },
      });
    });

    it('keeps text a crop removed hidden and out of search when the photo is read again', async () => {
      const asset = AssetFactory.create();
      mocks.asset.getForOcr.mockResolvedValue({
        edits: [{ action: 'crop', parameters: { x: 0, y: 0, width: 100, height: 100 } }],
        exifImageWidth: 200,
        exifImageHeight: 200,
        orientation: null,
      } as never);
      mocks.machineLearning.ocr.mockResolvedValue({
        box: [0.05, 0.05, 0.4, 0.05, 0.4, 0.1, 0.05, 0.1, 0.6, 0.8, 0.9, 0.8, 0.9, 0.85, 0.6, 0.85],
        boxScore: [0.9, 0.9],
        text: ['Kept', 'Cropped'],
        textScore: [0.9, 0.9],
      });

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Success);

      expect(mocks.ocr.upsert).toHaveBeenCalledWith(
        asset.id,
        [
          expect.objectContaining({ text: 'Kept', isVisible: true }),
          expect.objectContaining({ text: 'Cropped', isVisible: false }),
        ],
        'Kept',
      );
    });

    it('should apply config settings', async () => {
      const asset = AssetFactory.create();
      mocks.systemMetadata.get.mockResolvedValue({
        machineLearning: {
          enabled: true,
          ocr: {
            modelName: 'PP-OCRv5_server',
            enabled: true,
            minDetectionScore: 0.8,
            minRecognitionScore: 0.9,
            maxResolution: 1500,
          },
        },
      });
      mockOcrResult();

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Success);

      expect(mocks.machineLearning.ocr).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) }),
        '/uploads/user-id/thumbs/path.jpg',
        expect.objectContaining({
          modelName: 'PP-OCRv5_server',
          minDetectionScore: 0.8,
          minRecognitionScore: 0.9,
          maxResolution: 1500,
        }),
      );
      expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, [], '');
    });

    it('should skip invisible assets', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
      mocks.assetJob.getForOcr.mockResolvedValue({
        isPrintBack: false,
        visibility: AssetVisibility.Hidden,
        previewFile: asset.files[0].path,
      });

      expect(await sut.handleOcr({ id: asset.id })).toEqual(JobStatus.Skipped);

      expect(mocks.machineLearning.ocr).not.toHaveBeenCalled();
      expect(mocks.ocr.upsert).not.toHaveBeenCalled();
    });

    it('should fail if asset could not be found', async () => {
      mocks.assetJob.getForOcr.mockResolvedValue(void 0);
      mocks.assetJob.isGone.mockResolvedValue(false);
      const context = {} as QueueExecution;

      await queueExecution.run(context, async () => {
        expect(await sut.handleOcr({ id: 'non-existent' })).toEqual(JobStatus.Failed);
      });

      // FL-2109: the reason is recorded, not only that it failed
      expect(context.lastProblem).toBe(PHOTO_NOT_READY);
      expect(mocks.machineLearning.ocr).not.toHaveBeenCalled();
      expect(mocks.ocr.upsert).not.toHaveBeenCalled();
    });

    it('skips a photo that was removed while it waited (FL-2109)', async () => {
      mocks.assetJob.getForOcr.mockResolvedValue(void 0);
      mocks.assetJob.isGone.mockResolvedValue(true);

      expect(await sut.handleOcr({ id: 'removed' })).toEqual(JobStatus.Skipped);
    });

    describe('search tokenization', () => {
      it('should generate bigrams for Chinese text', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('機器學習');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), '機器 器學 學習');
      });

      it('should generate bigrams for Japanese text', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('テスト');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), 'テス スト');
      });

      it('should generate bigrams for Korean text', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('한국어');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), '한국 국어');
      });

      it('should pass through Latin text unchanged', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('Hello World');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), 'Hello World');
      });

      it('should handle mixed CJK and Latin text', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('機器學習Model');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), '機器 器學 學習 Model');
      });

      it('should handle year followed by CJK', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('2024年レポート');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), '2024 年レ レポ ポー ート');
      });

      it('should join multiple OCR boxes', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('機器', 'Learning');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), '機器 Learning');
      });

      it('should normalize whitespace', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('  Hello   World  ');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), 'Hello World');
      });

      it('should keep single CJK characters', async () => {
        const asset = AssetFactory.create();
        mockOcrResult('A', '中', 'B');

        await sut.handleOcr({ id: asset.id });

        expect(mocks.ocr.upsert).toHaveBeenCalledWith(asset.id, expect.any(Array), 'A 中 B');
      });
    });
  });
});
