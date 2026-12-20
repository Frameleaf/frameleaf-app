import { Kysely } from 'kysely';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { getKyselyConfig } from 'src/utils/database.js';

const TEMPLATE_DATABASE = 'frameleaf';
const POSTGRES_PORT = 5432;
// Allocate 1 GiB of /dev/shm so parallel queries across medium test workers do not exhaust Docker's 64 MiB default.
const POSTGRES_SHM_BYTES = 1024 * 1024 * 1024;
const QUALIFICATION_RUN_ID_PATTERN = /^\d+-\d+$/u;

const postgresImageContext = fileURLToPath(new URL('../../../docker/postgres', import.meta.url));

const POSTGRES_TUNING_ARGS = [
  'postgres',
  '-c',
  'max_wal_size=2GB',
  '-c',
  'shared_buffers=512MB',
  '-c',
  'fsync=off',
  '-c',
  'full_page_writes=off',
  '-c',
  'synchronous_commit=off',
];

type QualificationScope = { active: false; imageTag: string } | { active: true; imageTag: string; runId: string };

const resolveQualificationScope = (env: NodeJS.ProcessEnv): QualificationScope => {
  if (!env.FRAMELEAF_PHOTOPRISM_APPLICATION_CONFIG) {
    return { active: false, imageTag: 'frameleaf-postgres:medium' };
  }

  const runId = env.FRAMELEAF_PHOTOPRISM_RUN_ID ?? '';
  if (!QUALIFICATION_RUN_ID_PATTERN.test(runId)) {
    throw new Error('Invalid native qualification scope');
  }

  return {
    active: true,
    runId,
    imageTag: `frameleaf-postgres:photoprism-${runId}`,
  };
};

const buildTemplateContainer = async (scope: QualificationScope, baseImageOverride?: string) => {
  const buildArgs: Record<string, string> = baseImageOverride ? { POSTGRES_IMAGE: baseImageOverride } : {};
  const image = await GenericContainer.fromDockerfile(postgresImageContext)
    .withBuildArgs(buildArgs)
    .build(scope.imageTag, { deleteOnExit: false });

  if (scope.active) {
    image.withLabels({
      'app.frameleaf.qualification-family': 'photoprism',
      'app.frameleaf.qualification-run': scope.runId,
    });
  }

  return image
    .withExposedPorts(POSTGRES_PORT)
    .withSharedMemorySize(POSTGRES_SHM_BYTES)
    .withEnvironment({
      POSTGRES_USER: 'postgres',
      POSTGRES_PASSWORD: 'postgres',
      POSTGRES_DB: TEMPLATE_DATABASE,
    })
    .withCommand(POSTGRES_TUNING_ARGS)
    .withWaitStrategy(Wait.forAll([Wait.forLogMessage('database system is ready to accept connections', 2)]))
    .start();
};

const migrateTemplateDatabase = async (postgresUrl: string): Promise<void> => {
  const db = new Kysely<DB>(getKyselyConfig({ connectionType: 'url', url: postgresUrl }));
  try {
    const databaseRepository = new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository());
    await databaseRepository.runMigrations();
  } finally {
    await db.destroy();
  }
};

const stopTemplateContainer = async (container: StartedTestContainer): Promise<void> => {
  await container.stop({ remove: true, removeVolumes: true });
};

export default async function globalSetup() {
  const scope = resolveQualificationScope(process.env);
  const container = await buildTemplateContainer(scope, process.env.FRAMELEAF_CI_POSTGRES_IMAGE);
  const mappedPort = container.getMappedPort(POSTGRES_PORT);
  const postgresUrl = `postgres://postgres:postgres@localhost:${mappedPort}/${TEMPLATE_DATABASE}`;

  process.env.FRAMELEAF_TEST_POSTGRES_URL = postgresUrl;

  // Explicitly tear down the container on exit so local runs without Ryuk never leave orphaned Postgres instances.
  const teardown = () => stopTemplateContainer(container);

  try {
    await migrateTemplateDatabase(postgresUrl);
  } catch (error) {
    await teardown();
    throw error;
  }

  return teardown;
}
