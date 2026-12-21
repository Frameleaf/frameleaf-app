import { Kysely } from 'kysely';
import { serverVersion } from 'src/constants.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { VersionHistoryRepository } from 'src/repositories/version-history.repository.js';
import { DB } from 'src/schema/index.js';
import { VersionService } from 'src/services/version.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createVersionHarness = (db: Kysely<DB> = sharedDb) =>
  newMediumService(VersionService, {
    database: db,
    real: [DatabaseRepository, VersionHistoryRepository],
    mock: [LoggingRepository, JobRepository, CronRepository],
  });

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(VersionService.name, () => {
  describe('onBootstrap', () => {
    it('writes the active server version into version history on initial startup', async () => {
      const { sut, ctx } = createVersionHarness();
      const historyRepo = ctx.get(VersionHistoryRepository);

      expect(await historyRepo.getAll()).toHaveLength(0);

      await sut.onBootstrap();

      const recorded = await historyRepo.getAll();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toEqual({
        createdAt: expect.any(Date),
        id: expect.any(String),
        version: serverVersion.toString(),
      });
    });

    it.each(['v0.9.0', 'v1.128.0', 'v1.129.0', 'v3.2.0'])(
      'appends the active version after %s without queueing deprecated migration jobs',
      async (priorVersion) => {
        const { sut, ctx } = createVersionHarness();
        const jobs = ctx.getMock(JobRepository);
        const historyRepo = ctx.get(VersionHistoryRepository);

        const initialLength = (await historyRepo.getAll()).length;
        await historyRepo.create({ version: priorVersion });
        await sut.onBootstrap();

        expect(jobs.queue).not.toHaveBeenCalled();
        const updatedHistory = await historyRepo.getAll();
        expect(updatedHistory).toHaveLength(initialLength + 2);
        expect(updatedHistory.map((entry) => entry.version)).toContain(serverVersion.toString());
      },
    );
  });
});
