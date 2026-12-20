import { Kysely } from 'kysely';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { StorageService } from 'src/services/storage.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createStorageHarness = (db: Kysely<DB> = sharedDb) =>
  newMediumService(StorageService, {
    database: db,
    real: [AssetRepository, DatabaseRepository, SystemMetadataRepository],
    mock: [StorageRepository, ConfigRepository, LoggingRepository],
  });

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(StorageService.name, () => {
  describe('onBootstrap', () => {
    it('verifies configured storage paths and finishes bootstrap cleanly', async () => {
      const { sut, ctx } = createStorageHarness();

      ctx.getMock(ConfigRepository).getEnv.mockReturnValue(mockEnvData({}));

      const storageRepo = ctx.getMock(StorageRepository);
      storageRepo.mkdirSync.mockReturnValue(undefined);
      storageRepo.existsSync.mockReturnValue(true);
      storageRepo.createFile.mockResolvedValue(undefined);
      storageRepo.overwriteFile.mockResolvedValue(undefined);
      storageRepo.readFile.mockResolvedValue(Buffer.from('test content'));

      await expect(sut.onBootstrap()).resolves.toBeUndefined();
    });
  });
});
