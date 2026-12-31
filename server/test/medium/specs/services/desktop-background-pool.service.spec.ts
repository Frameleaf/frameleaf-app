import { type Kysely, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueueExecution } from 'src/queue/types.js';
import type { DesktopWorkerGrant } from 'src/repositories/desktop-worker.repository.js';
import type { MlSelection } from 'src/repositories/machine-learning.repository.js';
import type { DB } from 'src/schema/index.js';
import { defaults } from 'src/config.js';
import {
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  JobName,
  JobStatus,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkload,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DesktopClipIndexRepository } from 'src/repositories/desktop-clip-index.repository.js';
import { DesktopDeviceRepository } from 'src/repositories/desktop-device.repository.js';
import { DesktopMlRepository } from 'src/repositories/desktop-ml.repository.js';
import { DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { DesktopMlService } from 'src/services/desktop-ml.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { DESCRIPTION_TASK } from 'src/utils/description-result.js';
import { desktopDescriptionProfile } from 'src/utils/desktop-description.js';
import { loadDesktopV3ModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { EFFECTIVE_CONFIG_LOCK } from 'src/utils/effective-config-lock.js';
import { useRealJobPublication } from 'test/fixtures/job-publication.js';
import { mlProbeStub } from 'test/fixtures/ml-destination.stub.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
let jobs: JobRepository;
let context: QueueExecution;
beforeEach(async () => {
  db = await getKyselyDB();
  jobs = new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
  context = {
    claim: {
      id: 'job',
      token: 'claim',
      name: JobName.SmartSearch,
      data: {},
      queue: 'smart-search',
      workerId: 'worker',
      attempt: 1,
      runId: null,
      itemKey: null,
      deadlineMs: 60_000,
      startedAt: new Date(),
    },
    signal: new AbortController().signal,
    progress: vi.fn(),
    followups: [],
    adoptions: [],
    buffering: false,
    progressUnits: 0,
  };
});
afterEach(async () => db.destroy());
const assetFixture = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser({ isAdmin: true });
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  return { ctx, user, asset };
};
it('retains database ownership separately for each asset and refuses ownership changes before disclosure', async () => {
  const { ctx, user, asset } = await assetFixture();
  const { user: other } = await ctx.newUser();
  const { asset: second } = await ctx.newAsset({ ownerId: other.id });
  await queueExecution.run(context, async () => {
    await jobs.guardAssetSource(asset.id);
    await jobs.guardAssetSource(second.id);
    expect(context.sourceAuthorities!.get(asset.id)!.ownerId).toBe(user.id);
    expect(context.sourceAuthorities!.get(second.id)!.ownerId).toBe(other.id);
    const authority = context.sourceAuthorities!.get(asset.id)!;
    await authority.assertCurrent();
    await db.updateTable('asset').set({ ownerId: other.id }).where('id', '=', asset.id).execute();
    await expect(authority.assertCurrent()).rejects.toThrow('Asset inputs changed');
    await context.sourceAuthorities!.get(second.id)!.assertCurrent();
  });
});
it('reconstructs the actual policy and destination from storage and refuses their changes before adoption', async () => {
  const { user, asset } = await assetFixture();
  const policies = new DesktopAssistancePolicyService(new SystemMetadataRepository(db));
  const account = await policies.enable(user.id);
  const routes = new MlDestinationRepository(db);
  const destination = await routes.create({
    kind: MlDestinationKind.Local,
    name: 'synthetic NAS',
    url: 'https://unused.invalid',
    authToken: null,
    enabled: true,
    workloads: [MlWorkload.Clip],
    budgetLimitUsd: null,
    maxRuntimeMinutes: null,
    maxUploadBytes: null,
  });
  await routes.setDefaultRoute(MlWorkload.Clip, destination.id);
  const space = JSON.parse(
    readFileSync(new URL('../../../../resources/desktop/model-spaces.json', import.meta.url), 'utf8'),
  ).spaces[0];
  const index = { selectProfile: vi.fn().mockResolvedValue({ binding: { revisionId: 'index', space } }) };
  const service = new DesktopMlService({} as never, index as never, policies, routes);
  const selection: MlSelection = {
    destinationId: destination.id,
    kind: MlDestinationKind.Local,
    workload: MlWorkload.Clip,
    endpoint: { url: 'https://unused.invalid', assertAuthority: vi.fn() },
    record: vi.fn(),
  };
  const factory = vi.spyOn(service, 'selectClipPool').mockReturnValue(selection);
  await queueExecution.run(context, async () => {
    await jobs.guardAssetSource(asset.id);
    await service.selectBackgroundPool(selection, {
      jobId: asset.id,
      modelName: 'ViT-B-16-SigLIP-384__webli', // a search model the desktop catalogue has profiles for
      assertConfig: () => Promise.resolve(),
    });
    expect(factory.mock.calls[0][1].ownerId).toBe(user.id);
    expect(factory.mock.calls[0][1].authorityKey).toContain(account.revisionId);
    await db.transaction().execute(async (tx) => {
      await factory.mock.calls[0][1].assertAuthority(tx);
      await db.transaction().execute(async (otherTx) => {
        const {
          rows: [config],
        } = await sql<{
          acquired: boolean;
        }>`select pg_try_advisory_xact_lock(hashtextextended(${EFFECTIVE_CONFIG_LOCK},0)) acquired`.execute(otherTx);
        // FL-2202: nor are the settings: a job saving a result must not hold up a change until it commits.
        expect(config.acquired).toBe(true);
        const {
          rows: [route],
        } = await sql<{
          acquired: boolean;
        }>`select pg_try_advisory_xact_lock(hashtextextended('frameleaf:ml-route:' || ${MlWorkload.Clip}::text,0)) acquired`.execute(
          otherTx,
        );
        // Routes are not locked: changing one does not hold up, or stop, desktop work.
        expect(route.acquired).toBe(true);
      });
    });
    await routes.update(destination.id, { enabled: false });
    await expect(factory.mock.calls[0][1].assertAuthority()).rejects.toThrow('desktop_pool_destination_changed');
    await routes.update(destination.id, { enabled: true });
    await routes.update(destination.id, { url: 'https://changed.invalid' });
    await expect(factory.mock.calls[0][1].assertAuthority()).rejects.toThrow('desktop_pool_destination_changed');
    await routes.update(destination.id, { url: selection.endpoint.url, authToken: 'synthetic-changed-token' });
    await expect(factory.mock.calls[0][1].assertAuthority()).rejects.toThrow('desktop_pool_destination_changed');
    await routes.update(destination.id, { authToken: null });
    await routes.clearRoute(MlWorkload.Clip);
    await expect(factory.mock.calls[0][1].assertAuthority()).resolves.toBeUndefined();
  });
});

/**
 * A description or Locked-content check from its job (or plan) to its published result, on a computer: the job's own
 * code records the photo, the real pool picks the computer, the computer claims and reads it, its answer is published.
 * Nothing here fills in `sourceAuthorities`.
 */
describe('descriptions and Locked-content checks on a computer', () => {
  const picture = Buffer.from('synthetic preview');
  const descriptionKey = desktopDescriptionProfile(defaults.machineLearning.imageDescription.modelName).modelKey;
  const checkKey = loadDesktopV3ModelCatalogue().profiles.find((item) => item.workload === 'nsfw-detection')!.modelKey;
  const sentence = {
    description: 'A red bicycle by a wall.',
    people: [],
    environment: '',
    objects: [],
    visible_text: [],
    context: '',
    tags: [],
  };
  let root: string;
  let stop: AbortController;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'frameleaf-desktop-description-'));
    stop = new AbortController();
    // each test has its own database, and the settings are cached for the process
    clearConfigCache();
  });
  afterEach(async () => {
    stop.abort();
    await rm(root, { recursive: true, force: true });
  });

  const setup = async ({ checks = false } = {}) => {
    const metadata = new SystemMetadataRepository(db);
    const configRepo = new ConfigRepository();
    const routes = new MlDestinationRepository(db);
    const index = new DesktopClipIndexRepository(db);
    const { sut, ctx } = newMediumService(ImageEnrichmentService, {
      database: db,
      real: [AssetRepository, AssetJobRepository, DatabaseRepository, PersonRepository, TagRepository],
      mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
    });
    const config = structuredClone(defaults);
    config.machineLearning.urls = ['http://127.0.0.1:9'];
    config.machineLearning.imageDescription.enabled = true;
    config.machineLearning.nsfwDetection.enabled = checks;
    // a description is also embedded for search; that is not what these tests are about
    config.machineLearning.clip.enabled = false;
    const ml = new MachineLearningRepository(LoggingRepository.create(), routes, configRepo, metadata, index);
    ml.setup(config.machineLearning);
    Object.assign(sut, {
      configRepository: configRepo,
      systemMetadataRepository: metadata,
      mlDestinationRepository: routes,
      machineLearningRepository: ml,
      db,
    });
    const mockedJobs = ctx.getMock(JobRepository);
    useRealJobPublication(db, mockedJobs, [sut]);
    mockedJobs.queue.mockResolvedValue();
    mockedJobs.queueAll.mockResolvedValue();
    ctx.getMock(EventRepository).emit.mockResolvedValue();
    await metadata.withConfigTransaction((metadataRepo) =>
      sut.updateConfig(config, { configRepo, metadataRepo, logger: LoggingRepository.create() }),
    );
    const policies = new DesktopAssistancePolicyService(metadata);
    const broker = new DesktopMlRepository(db);
    const desktops = new DesktopMlService(broker, index, policies, routes, ml, metadata);
    desktops.onBootstrap();
    // This server itself does not answer: whatever is done here was done by a computer.
    const destination = await routes.create({
      kind: MlDestinationKind.Local,
      name: 'synthetic server',
      url: config.machineLearning.urls[0],
      authToken: null,
      enabled: true,
      workloads: [MlWorkload.Enrichment],
      budgetLimitUsd: null,
      maxRuntimeMinutes: null,
      maxUploadBytes: null,
    });
    await routes.setDefaultRoute(MlWorkload.Enrichment, destination.id);
    await routes.setProcessingOrder(MlWorkload.Enrichment, [MlProcessingSource.Desktops, MlProcessingSource.Local]);

    const { user: administrator } = await ctx.newUser({ isAdmin: true });
    const { session: adminSession } = await ctx.newSession({ userId: administrator.id });
    const auth = { user: administrator, session: adminSession } as never;
    await policies.enable(administrator.id);

    /** A computer of `userId`; with `everyone`, one that helps every account. */
    const computer = async (userId: string, everyone = false) => {
      const { session } = await ctx.newSession({ userId });
      const device = await new DesktopDeviceRepository(db).enroll({
        userId,
        installationId: randomUUID(),
        publicKey: randomUUID(),
        name: 'Synthetic computer',
        platform: 'linux',
        architecture: 'x86_64',
        mode: 'client-worker',
        state: 'preparing',
      });
      if (everyone) await policies.setHousehold(auth, device!.id, true);
      const { authorizationEpoch } = await db
        .selectFrom('desktop_device')
        .select('authorizationEpoch')
        .where('id', '=', device!.id)
        .executeTakeFirstOrThrow();
      const workers = new DesktopWorkerRepository(db);
      const tokenHash = createHash('sha256').update(randomUUID()).digest();
      const worker = await workers.issue({
        deviceId: device!.id,
        authorizationEpoch,
        photoSessionId: session.id!,
        tokenHash,
        modelKeys: [descriptionKey, checkKey],
      });
      await workers.consume(worker!.id, tokenHash, 1);
      return { deviceId: device!.id, authorizationEpoch, sessionId: worker!.id, credentialHash: tokenHash };
    };

    /** Takes whatever it is offered and answers it, as a running Desktop does. */
    const work = (grant: DesktopWorkerGrant, answers: { score?: number; during?: () => Promise<unknown> } = {}) => {
      const done: { modelKey: string; input: Buffer | undefined }[] = [];
      void (async () => {
        while (!stop.signal.aborted) {
          const [claim] = await broker.claimMany(grant, [descriptionKey, checkKey], { protocolVersion: 3 });
          if (!claim) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            continue;
          }
          const input = await desktops.input(grant, claim.attempt.id);
          await answers.during?.();
          done.push({ modelKey: claim.task.modelKey, input });
          const described = claim.task.modelKey === descriptionKey;
          await broker.complete(
            grant,
            claim.attempt.id,
            described
              ? { [DESCRIPTION_TASK]: sentence }
              : { 'nsfw-detection': { isNsfw: false, score: answers.score ?? 0.01, labels: {} } },
          );
        }
      })().catch(() => {});
      return done;
    };

    const photo = async (ownerId: string) => {
      const { asset } = await ctx.newAsset({ ownerId });
      const path = join(root, `${asset.id}.jpg`);
      await writeFile(path, picture);
      await ctx.newAssetFile({ assetId: asset.id, path, type: AssetFileType.Preview });
      await ctx.newExif({ assetId: asset.id, description: '' });
      return asset;
    };

    /** Claims a real queued job, runs its handler and commits what it published, as the worker does. */
    const run = async (name: JobName.ImageDescription | JobName.NsfwDetection, id: string) => {
      const store = new SqlQueueStore(db);
      const workerId = randomUUID();
      const queue = `enrichment-${randomUUID()}`;
      await store.initialize([queue], workerId);
      await store.enqueue([{ queue, name, data: { id }, safeToRetry: true, sensitive: false, deadlineMs: 600_000 }]);
      const [claim] = await store.claim(queue, workerId);
      const execution: QueueExecution = { ...context, claim };
      execution.adoptions = [];
      execution.followups = [];
      const status = await queueExecution.run(execution, () =>
        name === JobName.ImageDescription ? sut.handleImageDescription({ id }) : sut.handleNsfwDetection({ id }),
      );
      const commit = () =>
        queueExecution.run(execution, () =>
          store.complete(claim, execution.followups, async (tx) => {
            await publicationTransaction.run(tx, async () => {
              execution.buffering = true;
              for (const adopt of execution.adoptions) await adopt(tx);
            });
          }),
        );
      return { status, waits: execution.dependencyReason, commit };
    };
    const enrichment = async (id: string) =>
      (await ctx.get(AssetRepository).getMetadataByKey(id, AssetMetadataKey.MlEnrichment))?.value as
        | { description?: { status: string; result?: { description: string } }; nsfwDetection?: { status: string } }
        | undefined;
    return { sut, ctx, ml, administrator, destination, computer, work, photo, run, enrichment };
  };

  it('describes a queued photo on its owner’s computer and publishes the sentence', async () => {
    const { administrator, computer, work, photo, run, enrichment } = await setup();
    const asset = await photo(administrator.id);
    const done = work(await computer(administrator.id));
    const job = await run(JobName.ImageDescription, asset.id);
    expect(job).toMatchObject({ status: JobStatus.Success, waits: undefined });
    await job.commit();
    expect(done).toEqual([{ modelKey: descriptionKey, input: picture }]);
    expect(await enrichment(asset.id)).toMatchObject({
      description: { status: 'success', result: { description: sentence.description } },
    });
  });

  it('keeps a description when another file of the photo is made while the model works', async () => {
    const { ctx, administrator, computer, work, photo, run, enrichment } = await setup();
    const asset = await photo(administrator.id);
    work(await computer(administrator.id), {
      during: () =>
        ctx.newAssetFile({ assetId: asset.id, path: join(root, 'thumbnail.webp'), type: AssetFileType.Thumbnail }),
    });
    const job = await run(JobName.ImageDescription, asset.id);
    await job.commit();
    expect(await enrichment(asset.id)).toMatchObject({ description: { status: 'success' } });
  });

  it('does not publish a description of a photo Locked while the model worked', async () => {
    const { administrator, computer, work, photo, run, enrichment } = await setup();
    const asset = await photo(administrator.id);
    work(await computer(administrator.id), {
      during: () => db.insertInto('asset_lock').values({ assetId: asset.id, reason: AssetLockReason.Marked }).execute(),
    });
    const outcome = await run(JobName.ImageDescription, asset.id)
      .then((job) => job.commit())
      .then(() => 'committed')
      .catch(() => 'refused');
    expect(outcome).toBe('refused');
    expect((await enrichment(asset.id))?.description?.status).not.toBe('success');
  });

  it('checks a queued photo for Locked content on a computer, by the threshold in the settings', async () => {
    const { administrator, computer, work, photo, run, enrichment } = await setup({ checks: true });
    const asset = await photo(administrator.id);
    // the model's own verdict in the answer is "no"; the score is over this server's threshold
    const done = work(await computer(administrator.id), { score: 0.97 });
    const job = await run(JobName.NsfwDetection, asset.id);
    expect(job).toMatchObject({ status: JobStatus.Success, waits: undefined });
    await job.commit();
    expect(done).toEqual([{ modelKey: checkKey, input: picture }]);
    expect(await enrichment(asset.id)).toMatchObject({
      nsfwDetection: { status: 'success', result: { isNsfw: true, score: 0.97 } },
    });
  });

  it('runs both for an enrichment plan, which has no queued job', async () => {
    const { sut, ml, administrator, destination, computer, work, photo, enrichment } = await setup({ checks: true });
    // a plan asks the destination it pinned to admit the check, and then offers it to a computer
    vi.spyOn(ml, 'probe').mockResolvedValue(mlProbeStub.healthy);
    const asset = await photo(administrator.id);
    const done = work(await computer(administrator.id));
    const options = { enrichmentDestinationId: destination.id, jobId: randomUUID(), planRun: true };
    expect(await sut.detectLockedContent(asset.id, options)).toMatchObject({ status: JobStatus.Success });
    expect(await sut.describeAsset(asset.id, options)).toMatchObject({ status: JobStatus.Success });
    expect(done.map((item) => item.modelKey)).toEqual([checkKey, descriptionKey]);
    expect(await enrichment(asset.id)).toMatchObject({
      description: { status: 'success' },
      nsfwDetection: { status: 'success' },
    });
  });

  it('lets a computer that helps everyone do another account’s photo, including a Locked one', async () => {
    const { sut, ctx, ml, administrator, destination, computer, work, photo, run, enrichment } = await setup();
    vi.spyOn(ml, 'probe').mockResolvedValue(mlProbeStub.healthy);
    const { user: member } = await ctx.newUser();
    const done = work(await computer(administrator.id, true));
    const open = await photo(member.id);
    const job = await run(JobName.ImageDescription, open.id);
    expect(job.status).toBe(JobStatus.Success);
    await job.commit();
    expect(done).toHaveLength(1);

    const locked = await photo(member.id);
    await db.insertInto('asset_lock').values({ assetId: locked.id, reason: AssetLockReason.Marked }).execute();
    const lockedJob = await run(JobName.ImageDescription, locked.id);
    expect(lockedJob.status).toBe(JobStatus.Success);
    await lockedJob.commit();
    expect(done).toHaveLength(2);
    expect(await enrichment(locked.id)).toMatchObject({ description: { status: 'success' } });

    const planResult = await sut.describeAsset(locked.id, {
      enrichmentDestinationId: destination.id,
      jobId: randomUUID(),
      planRun: true,
    });
    expect(planResult).toMatchObject({ status: JobStatus.Success });
    expect(done).toHaveLength(3);
  });
});
