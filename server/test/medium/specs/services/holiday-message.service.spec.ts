import { Kysely } from 'kysely';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetFileType, AssetVisibility, JobStatus } from 'src/enum.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { HolidayMessageService } from 'src/services/holiday-message.service.js';
import { holidayFolder } from 'src/utils/holiday-photos.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2415: prepares a message from real files, once, and serves only what may still be shown. */
let db: Kysely<DB>;
let media: string;
beforeAll(async () => {
  db = await getKyselyDB();
  media = await mkdtemp(path.join(tmpdir(), 'holiday-message-'));
  StorageCore.setMediaLocation(media);
});
afterAll(() => rm(media, { recursive: true, force: true }));

it('prepares, serves and forgets', async () => {
  const { sut, ctx } = newMediumService(HolidayMessageService, {
    database: db,
    real: [
      AssetJobRepository,
      ConfigRepository,
      MediaRepository,
      MemoryRepository,
      StorageRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [JobRepository, LoggingRepository, MachineLearningRepository],
  });
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  // No machine learning service here, and no use waiting for one.
  vi.spyOn(sut as unknown as { waitForModel: () => Promise<void> }, 'waitForModel').mockResolvedValue();
  const { user } = await ctx.newUser();
  const auth = factory.auth({ user: { id: user.id } });
  const ids: string[] = [];
  for (const year of [2019, 2020, 2021, 2022]) {
    const originalPath = path.join(media, `${year}.jpg`);
    await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#8a5a3c' } })
      .jpeg()
      .toFile(originalPath);
    const date = new Date(`${year}-12-25T09:00:00Z`);
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      isFavorite: true,
      originalPath,
      originalFileName: 'IMG_1.jpg',
      localDateTime: date,
      fileCreatedAt: date,
    });
    await ctx.newExif({ assetId: asset.id, make: 'Canon', dateTimeOriginal: date });
    await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: originalPath });
    ids.push(asset.id);
  }

  await expect(sut.get(auth, { year: 2026 })).resolves.toMatchObject({ show: false, preparing: true });
  await expect(sut.handlePrepare({ id: user.id })).resolves.toBe(JobStatus.Success);

  const message = await sut.get(auth, { year: 2026 });
  expect(message).toMatchObject({ show: true, preparing: false });
  expect(message.photos.map(({ id }) => id).toSorted()).toEqual(ids.toSorted());
  const file = await sut.getPhoto(auth, ids[0]);
  await expect(sharp(file.path).metadata()).resolves.toMatchObject({ format: 'jpeg', width: 1920, height: 1280 });
  await expect(readdir(holidayFolder(user.id))).resolves.toHaveLength(4);

  await db.updateTable('asset').set({ visibility: AssetVisibility.Locked }).where('id', '=', ids[0]).execute();
  await expect(sut.getPhoto(auth, ids[0])).rejects.toThrow('Photo not found');
  await expect(sut.get(auth, { year: 2026 })).resolves.toMatchObject({ photos: { length: 3 } });

  // Prepared again on request, without it.
  await expect(sut.handlePrepare({ id: user.id, force: true })).resolves.toBe(JobStatus.Success);
  await expect(readdir(holidayFolder(user.id))).resolves.toHaveLength(3);
});
