import { Kysely } from 'kysely';
import { AssetFileType, JobStatus } from 'src/enum.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { OcrService } from 'src/services/ocr.service.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createOcrHarness = (db: Kysely<DB> = sharedDb) => {
  const harness = newMediumService(OcrService, {
    database: db,
    real: [AssetRepository, AssetJobRepository, ConfigRepository, OcrRepository, SystemMetadataRepository],
    mock: [JobRepository, LoggingRepository, MachineLearningRepository, MlDestinationRepository],
  });
  useRealJobPublication(harness.ctx.database, harness.ctx.getMock(JobRepository), [harness.sut]);
  return harness;
};

const seedAssetWithPreview = async (ctx: ReturnType<typeof createOcrHarness>['ctx']) => {
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'preview.jpg' });
  return asset;
};

const findOcrSearchEntry = (db: Kysely<DB>, assetId: string) =>
  db.selectFrom('ocr_search').selectAll().where('assetId', '=', assetId).executeTakeFirst();

const findOcrJobTimestamp = (db: Kysely<DB>, assetId: string) =>
  db.selectFrom('asset_job_status').select('asset_job_status.ocrAt').where('assetId', '=', assetId).executeTakeFirst();

const buildExpectedOcrBox = (
  assetId: string,
  text: string,
  boxScore: number,
  textScore: number,
  coords: readonly [number, number, number, number, number, number, number, number],
) => ({
  assetId,
  boxScore,
  id: expect.any(String),
  updateId: expect.any(String),
  updatedAt: expect.any(Date),
  text,
  textScore,
  isVisible: true,
  x1: coords[0],
  y1: coords[1],
  x2: coords[2],
  y2: coords[3],
  x3: coords[4],
  y3: coords[5],
  x4: coords[6],
  y4: coords[7],
});

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(OcrService.name, () => {
  it('constructs the OCR service cleanly', () => {
    const { sut } = createOcrHarness();
    expect(sut).toBeDefined();
  });

  it('persists single-region OCR detections, search text, and job status', async () => {
    const { sut, ctx } = createOcrHarness();
    const asset = await seedAssetWithPreview(ctx);

    ctx.getMock(MachineLearningRepository).ocr.mockResolvedValue({
      box: [10, 10, 50, 10, 50, 50, 10, 50],
      boxScore: [0.99],
      text: ['Test OCR'],
      textScore: [0.95],
    });

    await expect(sut.handleOcr({ id: asset.id })).resolves.toBe(JobStatus.Success);

    await expect(ctx.get(OcrRepository).getByAssetId(asset.id)).resolves.toEqual([
      buildExpectedOcrBox(asset.id, 'Test OCR', 0.99, 0.95, [10, 10, 50, 10, 50, 50, 10, 50]),
    ]);
    await expect(findOcrSearchEntry(ctx.database, asset.id)).resolves.toEqual({
      assetId: asset.id,
      text: 'Test OCR',
    });
    await expect(findOcrJobTimestamp(ctx.database, asset.id)).resolves.toEqual({ ocrAt: expect.any(Date) });
  });

  it('stores multiple detected bounding boxes and concatenates searchable text', async () => {
    const { sut, ctx } = createOcrHarness();
    const asset = await seedAssetWithPreview(ctx);

    const detectedWords = ['One', 'Two', 'Three', 'Four', 'Five'] as const;
    const boxScores = [0.7, 0.67, 0.65, 0.62, 0.6] as const;
    const textScores = [0.9, 0.89, 0.88, 0.87, 0.86] as const;

    ctx.getMock(MachineLearningRepository).ocr.mockResolvedValue({
      box: Array.from({ length: 8 * detectedWords.length }, (_, idx) => idx),
      boxScore: [...boxScores],
      text: [...detectedWords],
      textScore: [...textScores],
    });

    await expect(sut.handleOcr({ id: asset.id })).resolves.toBe(JobStatus.Success);

    const expectedRows = detectedWords.map((word, index) => {
      const base = index * 8;
      return buildExpectedOcrBox(asset.id, word, boxScores[index], textScores[index], [
        base,
        base + 1,
        base + 2,
        base + 3,
        base + 4,
        base + 5,
        base + 6,
        base + 7,
      ]);
    });

    await expect(ctx.get(OcrRepository).getByAssetId(asset.id)).resolves.toEqual(expectedRows);
    await expect(findOcrSearchEntry(ctx.database, asset.id)).resolves.toEqual({
      assetId: asset.id,
      text: 'One Two Three Four Five',
    });
    await expect(findOcrJobTimestamp(ctx.database, asset.id)).resolves.toEqual({ ocrAt: expect.any(Date) });
  });

  it('completes cleanly and stamps job status when OCR finds no text regions', async () => {
    const { sut, ctx } = createOcrHarness();
    const asset = await seedAssetWithPreview(ctx);

    ctx.getMock(MachineLearningRepository).ocr.mockResolvedValue({
      box: [],
      boxScore: [],
      text: [],
      textScore: [],
    });

    await expect(sut.handleOcr({ id: asset.id })).resolves.toBe(JobStatus.Success);

    await expect(ctx.get(OcrRepository).getByAssetId(asset.id)).resolves.toEqual([]);
    await expect(findOcrSearchEntry(ctx.database, asset.id)).resolves.toBeUndefined();
    await expect(findOcrJobTimestamp(ctx.database, asset.id)).resolves.toEqual({ ocrAt: expect.any(Date) });
  });

  it('replaces previously stored OCR entries when a re-run produces no detections', async () => {
    const { sut, ctx } = createOcrHarness();
    const asset = await seedAssetWithPreview(ctx);
    const mlRepo = ctx.getMock(MachineLearningRepository);

    mlRepo.ocr.mockResolvedValue({
      box: [10, 10, 50, 10, 50, 50, 10, 50],
      boxScore: [0.99],
      text: ['Test OCR'],
      textScore: [0.95],
    });
    await expect(sut.handleOcr({ id: asset.id })).resolves.toBe(JobStatus.Success);

    mlRepo.ocr.mockResolvedValue({ box: [], boxScore: [], text: [], textScore: [] });
    await expect(sut.handleOcr({ id: asset.id })).resolves.toBe(JobStatus.Success);

    await expect(ctx.get(OcrRepository).getByAssetId(asset.id)).resolves.toEqual([]);
    await expect(findOcrSearchEntry(ctx.database, asset.id)).resolves.toBeUndefined();
  });
});
