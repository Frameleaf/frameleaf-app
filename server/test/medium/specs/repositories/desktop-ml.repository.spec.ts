import { Kysely, type Updateable, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueueExecution } from 'src/queue/types.js';
import { defaults } from 'src/config.js';
import {
  AssetLockReason,
  AssetType,
  AssetVisibility,
  JobName,
  MlDestinationKind,
  MlWorkload,
  SystemMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DesktopClipIndexRepository } from 'src/repositories/desktop-clip-index.repository.js';
import { DesktopDeviceRepository } from 'src/repositories/desktop-device.repository.js';
import {
  DesktopMlRepository,
  type DesktopMlTables,
  MAX_DESKTOP_LEASES,
} from 'src/repositories/desktop-ml.repository.js';
import { DesktopWorkerRepository, type DesktopWorkerTables } from 'src/repositories/desktop-worker.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { DesktopMlService } from 'src/services/desktop-ml.service.js';
import { DESKTOP_CATEGORIES_METADATA_KEY } from 'src/utils/desktop-gpu-policy.js';
import { type DesktopModelProfile, parseDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import { desktopImageModelKey } from 'src/utils/desktop-model-catalogue.js';
import { equivalentDesktopModelKeys } from 'src/utils/desktop-model-equivalents.js';
import {
  DESKTOP_CANCELS_BEFORE_FAILURE,
  DESKTOP_CANCELS_PER_TASK,
  DESKTOP_CANCEL_WINDOW_SECONDS,
  DESKTOP_LEASE_SECONDS,
  DESKTOP_PRESENCE_SECONDS,
  DESKTOP_REQUALIFY_HOLD_SECONDS,
} from 'src/utils/desktop-worker-timing.js';
import { lockEffectiveConfig } from 'src/utils/effective-config-lock.js';
import { seedDesktopQualification } from 'test/desktop-qualification.js';
import { mediumFactory, newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
let brokerDb: Kysely<DB & DesktopMlTables & DesktopWorkerTables>;
const desktopProfiles: DesktopModelProfile[] = parseDesktopModelCatalogue(
  JSON.parse(readFileSync(join(process.cwd(), 'resources/desktop/model-catalogue.json'), 'utf8')),
).profiles;
const desktopSpaces: { visualModelKey: string; spaceKey: string }[] = JSON.parse(
  readFileSync(join(process.cwd(), 'resources/desktop/model-spaces.json'), 'utf8'),
).spaces;
beforeAll(async () => {
  db = await getKyselyDB();
  brokerDb = db.withTables<DesktopMlTables & DesktopWorkerTables>();
});
afterAll(async () => {
  await db?.destroy();
});
const setup = async (withQualification = true, profile?: DesktopModelProfile, member = false) => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser({ isAdmin: !member });
  const policies = new DesktopAssistancePolicyService(new SystemMetadataRepository(db));
  await policies.enable(user.id);
  const { session: photoSession } = await ctx.newSession({ userId: user.id });
  const modelKey = profile?.modelKey ?? randomUUID();
  const devices = new DesktopDeviceRepository(db);
  const workers = await Promise.all(
    [1, 2].map((n) =>
      devices.enroll({
        userId: user.id,
        installationId: randomUUID(),
        publicKey: Buffer.alloc(32, n).toString('base64'),
        name: 'Synthetic worker',
        platform: 'linux',
        architecture: 'x86_64',
        mode: 'client-worker',
        state: 'preparing',
      }),
    ),
  );
  const sessions = await Promise.all(
    workers.map((row) =>
      new DesktopWorkerRepository(db).issue({
        deviceId: row!.id,
        authorizationEpoch: row!.authorizationEpoch,
        photoSessionId: photoSession.id!,
        tokenHash: createHash('sha256').update(randomUUID()).digest(),
        modelKeys: [modelKey],
      }),
    ),
  );
  const grants = workers.map((row, index) => ({
    deviceId: row!.id,
    authorizationEpoch: row!.authorizationEpoch,
    sessionId: sessions[index]!.id,
    credentialHash: sessions[index]!.tokenHash,
  }));
  const request = {
    ownerId: user.id,
    modelKey,
    authorityKey: 'asset-and-route-generation-1',
    config: profile?.spec.entries ?? { clip: { textual: { modelName: 'fixture' } } },
    input: profile ? Buffer.from(profile.fixtureBase64, 'base64') : Buffer.from('fixture input'),
    inputKind: profile?.spec.fixtureKind ?? ('text' as const),
    deadlineAt: new Date(Date.now() + 120_000),
  };
  await Promise.all(
    grants.map((grant) => new DesktopWorkerRepository(db).consume(grant.sessionId, grant.credentialHash, 1)),
  );
  if (withQualification) await Promise.all(grants.map((grant) => seedDesktopQualification(db, grant, request)));
  /** A new, qualified session for a computer at its current authorization epoch (FL-1484). */
  const regrant = async (deviceId: string) => {
    const { authorizationEpoch } = await db
      .selectFrom('desktop_device')
      .select('authorizationEpoch')
      .where('id', '=', deviceId)
      .executeTakeFirstOrThrow();
    const session = await new DesktopWorkerRepository(db).issue({
      deviceId,
      authorizationEpoch,
      photoSessionId: photoSession.id!,
      tokenHash: createHash('sha256').update(randomUUID()).digest(),
      modelKeys: [modelKey],
    });
    const grant = { deviceId, authorizationEpoch, sessionId: session!.id, credentialHash: session!.tokenHash };
    await new DesktopWorkerRepository(db).consume(grant.sessionId, grant.credentialHash, 1);
    await seedDesktopQualification(db, grant, request);
    return grant;
  };
  return { sut: new DesktopMlRepository(db), second: new DesktopMlRepository(db), devices, grants, request, regrant };
};

/** Says which photo a task is from, as every task made from one does: what a computer helping everyone needs. */
const fromPhoto = async (taskId: string, ownerId: string) => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { asset } = await ctx.newAsset({ ownerId });
  await brokerDb
    .updateTable('desktop_ml_task')
    .set({ disclosure: sql`jsonb_build_object('source', jsonb_build_object('assetId', ${asset.id}::text))` })
    .where('id', '=', taskId)
    .execute();
  return asset;
};

/** Jobs make tasks and wait for results in one process; desktops claim and answer through another (the API). */
it('wakes a waiter in another process when work is made and when its result arrives', async () => {
  const { grants, request } = await setup();
  const {
    rows: [{ name }],
  } = await sql<{ name: string }>`select current_database() name`.execute(db);
  const url = new URL(process.env.FRAMELEAF_TEST_POSTGRES_URL!);
  url.pathname = `/${name}`;
  const config = {
    getEnv: () => ({ database: { config: { connectionType: 'url', url: url.href } } }),
  } as unknown as ConfigRepository;
  const api = new DesktopMlRepository(db, config);
  const jobs = new DesktopMlRepository(db, config);
  try {
    await Promise.all([api.listen(), jobs.listen()]);
    const started = performance.now();
    const work = api.waitForWork(20_000, undefined, [request.modelKey]);
    const task = await jobs.create(request);
    await work;
    const result = jobs.waitForResult(task.id, 20_000);
    const claim = (await api.claim(grants[0], [request.modelKey]))!;
    expect(await api.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(true);
    await result;
    // Far inside either timeout: both waits were woken, neither ran out.
    expect(performance.now() - started).toBeLessThan(10_000);
  } finally {
    await Promise.all([api.onModuleDestroy(), jobs.onModuleDestroy()]);
  }
});

it('lets a member claim its own work and never another account with the same model', async () => {
  const own = await setup(true, undefined, true);
  const other = await setup();
  await own.sut.create({ ...other.request, modelKey: own.request.modelKey });
  expect(await own.sut.claim(own.grants[0], [own.request.modelKey])).toBeUndefined();
  const task = await own.sut.create(own.request);
  const claimed = await own.sut.claim(own.grants[0], [own.request.modelKey]);
  expect(claimed?.task.id).toBe(task.id);
  expect(await own.sut.hasLiveAttempt(task.id)).toBe(true);
});

it('knows when an online, qualified helper of the owner is ready for a model (FL-456)', async () => {
  const own = await setup();
  const other = await setup();
  expect(await own.sut.hasReadyWorker(own.request.ownerId, own.request.modelKey)).toBe(true);
  // another account's helpers, or another model, never count
  expect(await own.sut.hasReadyWorker(other.request.ownerId, own.request.modelKey)).toBe(false);
  expect(await own.sut.hasReadyWorker(own.request.ownerId, randomUUID())).toBe(false);
  const counts = await new MlDestinationRepository(db).getDesktopCounts();
  expect(counts.ready).toBeGreaterThanOrEqual(4);
  const ownIds = new Set(own.grants.map((grant) => grant.deviceId));
  const listed = async () =>
    (await new MlDestinationRepository(db).getDesktopHelpers()).filter((helper) => ownIds.has(helper.id));
  // the Computers page lists each helper by name and platform, ready while it checks in
  expect(await listed()).toHaveLength(ownIds.size);
  expect((await listed()).every((helper) => helper.ready && helper.lastSeenAt instanceof Date)).toBe(true);
  expect((await listed())[0]).toMatchObject({ name: 'Synthetic worker', platform: 'linux' });

  // not seen for a while: not ready
  await sql`UPDATE desktop_worker_session SET "lastSeenAt" = clock_timestamp() - interval '5 minutes'
    WHERE "deviceId" IN (${sql.join(own.grants.map((grant) => grant.deviceId))})`.execute(db);
  expect(await own.sut.hasReadyWorker(own.request.ownerId, own.request.modelKey)).toBe(false);
  // still listed, as not answering
  expect((await listed()).map((helper) => helper.ready)).toEqual([...ownIds].map(() => false));

  // Direct-mode sessions with a registered model key are ready without qualification evidence
  // (for both task admission and Computers/routing status), and stop being ready once the model
  // keys are removed from the session.
  const unqualified = await setup(false);
  const unqualifiedIds = new Set(unqualified.grants.map((grant) => grant.deviceId));
  const listedUnqualified = async () =>
    (await new MlDestinationRepository(db).getDesktopHelpers()).filter((helper) => unqualifiedIds.has(helper.id));
  expect(await unqualified.sut.hasReadyWorker(unqualified.request.ownerId, unqualified.request.modelKey)).toBe(true);
  expect((await listedUnqualified()).map((helper) => helper.ready)).toEqual([...unqualifiedIds].map(() => true));
  expect((await new MlDestinationRepository(db).getDesktopCounts()).ready).toBeGreaterThan(0);
  await sql`UPDATE desktop_worker_session SET "modelKeys" = '[]'::jsonb
    WHERE "deviceId" IN (${sql.join(unqualified.grants.map((grant) => grant.deviceId))})`.execute(db);
  expect(await unqualified.sut.hasReadyWorker(unqualified.request.ownerId, unqualified.request.modelKey)).toBe(false);
  expect((await listedUnqualified()).map((helper) => helper.ready)).toEqual([...unqualifiedIds].map(() => false));
});

it('says what each desktop is working on, and which one holds a queue job (FL-2537)', async () => {
  const { sut, grants, request } = await setup();
  const destinations = new MlDestinationRepository(db);
  const working = async () =>
    (await destinations.getDesktopWork())
      .filter(({ deviceId }) => deviceId === grants[0].deviceId)
      .map(({ workload, active }) => ({ workload, active }));
  expect(await working()).toEqual([]);

  const task = await sut.create(request);
  const jobId = randomUUID();
  await brokerDb
    .updateTable('desktop_ml_task')
    .set({ disclosure: { job: { id: jobId } } })
    .where('id', '=', task.id)
    .execute();
  // waiting for a desktop is not being worked on
  expect(await destinations.getDesktopJobNames([jobId])).toEqual(new Map());
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await working()).toEqual([{ workload: request.modelKey, active: 1 }]);
  expect(await destinations.getDesktopJobNames([jobId, randomUUID()])).toEqual(new Map([[jobId, 'Synthetic worker']]));

  // a lease that ran out is no longer work
  await sql`UPDATE desktop_ml_attempt SET "expiresAt" = clock_timestamp() - interval '1 second'
    WHERE id = ${claim.attempt.id}`.execute(db);
  expect(await working()).toEqual([]);
  expect(await destinations.getDesktopJobNames([jobId])).toEqual(new Map());
});

it('offers photo work given to one computer to that computer alone (FL-2538)', async () => {
  const face = desktopProfiles.find((profile) => profile.workload === 'face')!;
  const { sut, grants, request } = await setup(true, face);
  const destinations = new MlDestinationRepository(db);
  const [chosen, other] = grants;
  const claim = (grant: (typeof grants)[number]) => sut.claim(grant, [request.modelKey]);
  const waiting = async (grant: (typeof grants)[number]) =>
    (await sut.pendingCounts(grant, [request.modelKey]))[request.modelKey] ?? 0;
  try {
    const photo = await sut.create(request);
    await fromPhoto(photo.id, request.ownerId);
    await destinations.setDesktopChoice(MlWorkload.Face, { deviceId: chosen.deviceId });
    expect(await waiting(other)).toBe(0);
    expect(await claim(other)).toBeUndefined();
    expect(await waiting(chosen)).toBe(1);

    // a kind of work turned off for desktops is given to none of them
    const categories = { ai: false, descriptions: true, speech: true, studio: true, restoration: true };
    await new SystemMetadataRepository(db).set(
      DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey,
      categories as never,
    );
    expect(await waiting(chosen)).toBe(0);
    expect(await claim(chosen)).toBeUndefined();
    await new SystemMetadataRepository(db).delete(DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey);
    expect((await claim(chosen))?.task.id).toBe(photo.id);

    // the chosen one is away: others being awake does not make it ready, except for the owner's own words
    await sql`UPDATE desktop_worker_session SET "lastSeenAt" = clock_timestamp() - interval '5 minutes'
      WHERE "deviceId" = ${chosen.deviceId}`.execute(db);
    expect(await sut.hasReadyWorker(request.ownerId, request.modelKey)).toBe(false);
    expect(await sut.hasReadyWorker(request.ownerId, request.modelKey, { household: false })).toBe(true);
    const unnamed = await sut.create({ ...request, authorityKey: 'no-photo' });
    expect((await claim(other))?.task.id).toBe(unnamed.id);
  } finally {
    await destinations.setProcessingOrder(MlWorkload.Face, null);
  }
});

it('two repository instances racing claim one task once and preserve scoped input', async () => {
  const { sut, second, grants, request } = await setup();
  // Inside the lease length: a deadline of exactly one lease ends after the lease whenever the database
  // clock is behind this process's clock.
  request.deadlineAt = new Date(Date.now() + 60_000);
  const task = await sut.create(request);
  const claims = await Promise.all([
    sut.claim(grants[0], [request.modelKey]),
    second.claim(grants[1], [request.modelKey]),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const index = claims.findIndex(Boolean);
  const claim = claims[index]!;
  expect(claim.task.id).toBe(task.id);
  expect(new Date(claim.attempt.expiresAt)).toEqual(request.deadlineAt);
  expect(claim.task).not.toHaveProperty('input');
  expect(await sut.result(task.id)).not.toHaveProperty('input');
  expect(await sut.input(grants[index], claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
  expect(await sut.input(grants[1 - index], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(
    await brokerDb.selectFrom('desktop_ml_attempt').selectAll().where('taskId', '=', task.id).execute(),
  ).toHaveLength(1);
});

it('expired attempts cannot read, renew or complete after another worker takes over', async () => {
  const { sut, second, grants, request } = await setup();
  const task = await sut.create(request);
  const first = (await sut.claim(grants[0], [request.modelKey]))!;
  await brokerDb
    .updateTable('desktop_ml_attempt')
    .set({ expiresAt: sql`now() - interval '1 second'` })
    .where('id', '=', first.attempt.id)
    .execute();
  const replacement = (await second.claim(grants[1], [request.modelKey]))!;
  expect(replacement.task.generation).toBe(first.task.generation + 1);
  expect(await sut.input(grants[0], first.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(grants[0], first.attempt.id)).toBe(false);
  expect(await sut.complete(grants[0], first.attempt.id, { vector: [1, 2] })).toBe(false);
  expect(await second.complete(grants[1], replacement.attempt.id, { vector: [3, 4] })).toBe(true);
  expect(await second.complete(grants[1], replacement.attempt.id, { vector: [9, 9] })).toBe(false);
  expect(await sut.result(task.id)).toMatchObject({ state: 'completed', result: { vector: [3, 4] } });
  expect(
    await brokerDb.selectFrom('desktop_ml_task').select('input').where('id', '=', task.id).executeTakeFirst(),
  ).toEqual({
    input: null,
  });
});

it('sign-out and permanent revocation invalidate leases even after a fresh sign-in', async () => {
  const { sut, devices, grants, request } = await setup();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  await devices.endSession(request.ownerId, grants[0].deviceId);
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.complete(grants[0], claim.attempt.id, {})).toBe(false);
  expect(await sut.claim(grants[0], [request.modelKey])).toBeUndefined();
  const paused = (await devices.list(request.ownerId)).find((row) => row.id === grants[0].deviceId)!;
  const resumed = await devices.enroll({
    userId: paused.userId,
    installationId: paused.installationId,
    publicKey: paused.publicKey,
    name: paused.name,
    platform: paused.platform,
    architecture: paused.architecture,
    mode: paused.mode,
    state: 'preparing',
  });
  expect(resumed!.authorizationEpoch).toBe(grants[0].authorizationEpoch + 1);
  expect(await sut.complete(grants[0], claim.attempt.id, {})).toBe(false);
  await devices.revoke(request.ownerId, grants[1].deviceId);
  expect(await sut.claim(grants[1], [request.modelKey])).toBeUndefined();
});

it('cancellation releases private input and rejects a late completion', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await sut.cancel(task.id)).toBe(true);
  expect(await sut.complete(grants[0], claim.attempt.id, {})).toBe(false);
  expect(await sut.result(task.id)).toMatchObject({ state: 'cancelled', result: null });
  expect(
    await brokerDb.selectFrom('desktop_ml_task').select('input').where('id', '=', task.id).executeTakeFirst(),
  ).toEqual({
    input: null,
  });
});

it('only an exact qualified model key may claim a task; a deadline bounds renewal and publication', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  expect(await sut.claim(grants[0], ['different-model-artifact'])).toBeUndefined();
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  await brokerDb
    .updateTable('desktop_ml_task')
    .set({ deadlineAt: sql`now() - interval '1 second'` })
    .where('id', '=', task.id)
    .execute();
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.complete(grants[0], claim.attempt.id, {})).toBe(false);
});

it('refuses oversized and non-finite output without consuming the current lease', async () => {
  const { sut, grants, request } = await setup();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  await expect(sut.complete(grants[0], claim.attempt.id, { vector: [NaN] })).rejects.toThrow();
  await expect(sut.complete(grants[0], claim.attempt.id, { text: 'x'.repeat(4 * 1024 * 1024) })).rejects.toThrow(
    'desktop_result_too_large',
  );
  expect(await sut.complete(grants[0], claim.attempt.id, { vector: [1, 2] })).toBe(true);
});

it('records a failed lease and retries with a new generation, stopping after three failures', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  for (let n = 0; n < 3; n++) {
    const claim = (await sut.claim(grants[0], [request.modelKey]))!;
    expect(claim.task.generation).toBe(n + 1);
    expect(await sut.fail(grants[0], claim.attempt.id)).toBe(true);
    expect(await sut.complete(grants[0], claim.attempt.id, {})).toBe(false);
  }
  expect(await sut.claim(grants[0], [request.modelKey])).toBeUndefined();
  expect(await sut.result(task.id)).toMatchObject({ state: 'failed', result: null });
});

it('one worker cannot drain queued tasks while it has an active lease', async () => {
  const { sut, grants, request } = await setup();
  await sut.create(request);
  await sut.create(request);
  const first = (await sut.claim(grants[0], [request.modelKey]))!;
  expect((await sut.claim(grants[0], [request.modelKey]))?.attempt.id).toBe(first.attempt.id);
  expect(await sut.claim(grants[1], [request.modelKey])).toBeDefined();
});

it('rechecks device authority after result staging and rejects a changed immutable task identity', async () => {
  const { sut, devices, grants, request } = await setup();
  const task = await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await sut.complete(grants[0], claim.attempt.id, { vector: [1, 2] })).toBe(true);
  await expect(sut.assertAdoption(task.id, task)).resolves.toBeUndefined();
  await db.transaction().execute((tx) => sut.assertAdoption(task.id, task, tx));
  await brokerDb
    .updateTable('desktop_ml_task')
    .set({ authorityKey: 'changed-source' })
    .where('id', '=', task.id)
    .execute();
  await expect(sut.assertAdoption(task.id, task)).rejects.toThrow('desktop_result_authority_lost');
  await brokerDb
    .updateTable('desktop_ml_task')
    .set({ authorityKey: request.authorityKey })
    .where('id', '=', task.id)
    .execute();
  await devices.endSession(request.ownerId, grants[0].deviceId);
  await expect(sut.assertAdoption(task.id, task)).rejects.toThrow('desktop_result_authority_lost');
});

it('dispatches a bounded request through a second worker connection and deletes consumed private data', async () => {
  const { sut, second, grants, request } = await setup();
  const ready = Promise.withResolvers<Awaited<ReturnType<typeof sut.create>>>();
  const create = sut.create.bind(sut);
  vi.spyOn(sut, 'create').mockImplementation(async (input) => {
    const task = await create(input);
    ready.resolve(task);
    return task;
  });
  const authority = vi.fn().mockResolvedValue(undefined);
  const dispatch = new DesktopMlService(sut, new DesktopClipIndexRepository(db)).dispatch({
    request,
    assertAuthority: authority,
    decodeResult: (value) => value,
  });
  const task = await ready.promise;
  const claim = (await second.claim(grants[0], [request.modelKey]))!;
  expect(await second.input(grants[0], claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
  expect(await second.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(true);
  expect(await dispatch).toEqual({ clip: [1, 2] });
  expect(authority).toHaveBeenCalledTimes(2);
  expect(await sut.result(task.id)).toBeUndefined();
  expect(await second.complete(grants[0], claim.attempt.id, { clip: [9, 9] })).toBe(false);
});

it('NAS cancellation removes task input and fences a worker already holding the attempt', async () => {
  const { sut, second, grants, request } = await setup();
  const ready = Promise.withResolvers<Awaited<ReturnType<typeof sut.create>>>();
  const create = sut.create.bind(sut);
  vi.spyOn(sut, 'create').mockImplementation(async (input) => {
    const task = await create(input);
    ready.resolve(task);
    return task;
  });
  const controller = new AbortController();
  const dispatch = new DesktopMlService(sut, new DesktopClipIndexRepository(db)).dispatch({
    request,
    assertAuthority: async () => {},
    decodeResult: (value) => value,
    signal: controller.signal,
  });
  const rejection = expect(dispatch).rejects.toThrow();
  const task = await ready.promise;
  const claim = (await second.claim(grants[0], [request.modelKey]))!;
  controller.abort();
  await rejection;
  expect(await sut.result(task.id)).toBeUndefined();
  expect(await second.input(grants[0], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await second.complete(grants[0], claim.attempt.id, {})).toBe(false);
});

it('returns an identical result acknowledgment after NAS consumption, without retaining the private output', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(true);
  await sut.discard(task.id);
  expect(await sut.result(task.id)).toBeUndefined();
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(true);
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: [9, 9] })).toBe(false);
  const receipt = await brokerDb
    .selectFrom('desktop_ml_task')
    .select(['input', 'result', 'config'])
    .where('id', '=', task.id)
    .executeTakeFirst();
  expect(receipt).toEqual({ input: null, result: null, config: {} });
});

it('requires an exact NAS-approved model and rechecks scope for every lease operation', async () => {
  const { sut, grants, request } = await setup();
  await sut.create({ ...request, modelKey: request.modelKey.slice(0, -1) });
  expect(await sut.claim(grants[0], [request.modelKey.slice(0, -1)])).toBeUndefined();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  await brokerDb
    .updateTable('desktop_worker_session')
    .set({ modelKeys: sql<string[]>`'[]'::jsonb` })
    .where('id', '=', grants[0].sessionId)
    .execute();
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.complete(grants[0], claim.attempt.id, { vector: [1] })).toBe(false);
});

it('returns the exact renewed lease expiry for the outbound heartbeat response', async () => {
  const { sut, grants, request } = await setup();
  request.deadlineAt = new Date(Date.now() + 300_000);
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  const expiresAt = await sut.heartbeatLease(grants[0], claim.attempt.id);
  expect(expiresAt).toBeDefined();
  const stored = await brokerDb
    .selectFrom('desktop_ml_attempt')
    .select('expiresAt')
    .where('id', '=', claim.attempt.id)
    .executeTakeFirstOrThrow();
  expect(new Date(expiresAt!)).toEqual(new Date(stored.expiresAt));
  await new DesktopWorkerRepository(db).revoke(grants[0]);
  expect(await sut.heartbeatLease(grants[0], claim.attempt.id)).toBeUndefined();
});

it('fences stale authenticated broker operations across renewal while a fresh credential resumes its lease', async () => {
  const { sut, grants, request } = await setup();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  const session = await brokerDb
    .selectFrom('desktop_worker_session')
    .selectAll()
    .where('id', '=', grants[0].sessionId)
    .executeTakeFirstOrThrow();
  const sessions = new DesktopWorkerRepository(db);
  const nextHash = Buffer.alloc(32, 29);
  expect(await sessions.rotate(grants[0], session.tokenHash, nextHash)).toBeDefined();
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(false);
  expect(await sut.fail(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.claim(grants[0], [request.modelKey])).toBeUndefined();
  const current = (await sessions.consume(session.id, nextHash, 1))!;
  for (const credentialHash of [Buffer.alloc(0), Buffer.alloc(31), Buffer.alloc(32, 99), undefined]) {
    const malformed = { ...current, credentialHash } as typeof current;
    expect(await sut.input(malformed, claim.attempt.id, () => Promise.resolve())).toBeUndefined();
    expect(await sut.claim(malformed, [request.modelKey])).toBeUndefined();
  }
  expect(await sut.input(current, claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
  expect(await sut.heartbeat(current, claim.attempt.id)).toBe(true);
  expect(await sut.complete(current, claim.attempt.id, { clip: [1, 2] })).toBe(true);
});

it('preserves NAS adoption of a staged result through token renewal and still rechecks revoked model scope', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(true);
  const session = await brokerDb
    .selectFrom('desktop_worker_session')
    .selectAll()
    .where('id', '=', grants[0].sessionId)
    .executeTakeFirstOrThrow();
  expect(
    await new DesktopWorkerRepository(db).rotate(grants[0], session.tokenHash, Buffer.alloc(32, 30)),
  ).toBeDefined();
  await expect(sut.assertAdoption(task.id, task)).resolves.toBeUndefined();
  await brokerDb
    .updateTable('desktop_worker_session')
    .set({ modelKeys: sql<string[]>`'[]'::jsonb` })
    .where('id', '=', grants[0].sessionId)
    .execute();
  await expect(sut.assertAdoption(task.id, task)).rejects.toThrow('desktop_result_authority_lost');
});

it('a new photo association cannot resume or publish an old attempt when the same model is reapproved', async () => {
  const { sut, grants, request } = await setup();
  const running = await sut.create(request);
  const active = (await sut.claim(grants[0], [request.modelKey]))!;
  const staged = await sut.create(request);
  const other = (await sut.claim(grants[1], [request.modelKey]))!;
  expect(await sut.complete(grants[1], other.attempt.id, { clip: [1, 2] })).toBe(true);
  const sessions = new DesktopWorkerRepository(db);
  const replacements = [];
  for (const grant of grants) {
    const previous = await brokerDb
      .selectFrom('desktop_worker_session')
      .selectAll()
      .where('id', '=', grant.sessionId)
      .executeTakeFirstOrThrow();
    const session = (await sessions.issue({
      deviceId: grant.deviceId,
      authorizationEpoch: grant.authorizationEpoch,
      photoSessionId: previous.photoSessionId,
      tokenHash: createHash('sha256').update(randomUUID()).digest(),
      modelKeys: [request.modelKey],
    }))!;
    const current = (await sessions.consume(session.id, session.tokenHash, 1))!;
    await seedDesktopQualification(db, current, request);
    replacements.push(current);
  }
  expect(await sut.input(replacements[0], active.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(replacements[0], active.attempt.id)).toBe(false);
  expect(await sut.complete(replacements[0], active.attempt.id, { clip: [9, 9] })).toBe(false);
  expect(await sut.fail(replacements[0], active.attempt.id)).toBe(false);
  expect(await sut.claim(replacements[0], [request.modelKey])).toBeUndefined();
  await expect(sut.assertAdoption(staged.id, staged)).rejects.toThrow('desktop_result_authority_lost');
  expect((await sut.result(running.id))?.state).toBe('running');
});

it('a registered model key authorizes a direct claim without qualification evidence', async () => {
  const { sut, grants, request } = await setup(false);
  await sut.create(request);
  const claim = await sut.claim(grants[0], [request.modelKey]);
  expect(claim).toBeDefined();
  expect(claim?.qualificationId).toBeNull();
});

it('session model revocation fences input, renewal, completion and staged publication', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(true);
  expect(await sut.hasLiveAttempt(task.id)).toBe(true);
  // Removing the model key from the worker session fences all attempt operations immediately.
  await brokerDb
    .updateTable('desktop_worker_session')
    .set({ modelKeys: sql<string[]>`'[]'::jsonb` })
    .where('id', '=', grants[0].sessionId)
    .execute();
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toBeUndefined();
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(false);
  expect(await sut.fail(grants[0], claim.attempt.id)).toBe(false);
  expect(await sut.hasLiveAttempt(task.id)).toBe(false);
  // Re-registering the model key allows the attempt in flight to proceed.
  await brokerDb
    .updateTable('desktop_worker_session')
    .set({ modelKeys: sql<string[]>`${[request.modelKey]}::jsonb` })
    .where('id', '=', grants[0].sessionId)
    .execute();
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
  const held = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(held.attempt.id).toBe(claim.attempt.id);
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(true);
  expect(await sut.hasLiveAttempt(task.id)).toBe(true);
  const secondTask = await sut.create(request);
  const second = (await sut.claim(grants[1], [request.modelKey]))!;
  expect(second.task.id).toBe(secondTask.id);
  expect(await sut.complete(grants[1], second.attempt.id, { clip: [3, 4] })).toBe(true);
  await expect(sut.assertAdoption(secondTask.id, secondTask)).resolves.toBeUndefined();
  await brokerDb
    .updateTable('desktop_worker_session')
    .set({ modelKeys: sql<string[]>`'[]'::jsonb` })
    .where('id', '=', grants[1].sessionId)
    .execute();
  await expect(sut.assertAdoption(secondTask.id, secondTask)).rejects.toThrow('desktop_result_authority_lost');
  expect((await sut.result(task.id))?.state).toBe('running');
  await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
});

it('keeps a lease good for a desktop that says nothing for most of it, and no longer', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  const silentFor = (seconds: number) =>
    sql`UPDATE desktop_worker_session SET "lastSeenAt" = clock_timestamp() - make_interval(secs => ${seconds})
      WHERE id = ${grants[0].sessionId}::uuid`.execute(db);
  // 91 seconds of silence under a 120-second lease used to lose the job
  await silentFor(91);
  expect(await sut.hasLiveAttempt(task.id)).toBe(true);
  expect(DESKTOP_PRESENCE_SECONDS).toBeGreaterThan(DESKTOP_LEASE_SECONDS);
  await silentFor(DESKTOP_LEASE_SECONDS + 1);
  expect(await sut.hasLiveAttempt(task.id)).toBe(true);
  expect(await sut.hasReadyWorker(request.ownerId, request.modelKey)).toBe(true);
  await silentFor(DESKTOP_PRESENCE_SECONDS + 1);
  expect(await sut.hasLiveAttempt(task.id)).toBe(false);
  // the lease itself decides what the desktop may still do
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(true);
  const lease = await brokerDb
    .selectFrom('desktop_ml_attempt')
    .select(sql<number>`extract(epoch from "expiresAt" - clock_timestamp())`.as('seconds'))
    .where('id', '=', claim.attempt.id)
    .executeTakeFirstOrThrow();
  expect(Number(lease.seconds)).toBeGreaterThan(DESKTOP_LEASE_SECONDS - 10);
  expect(Number(lease.seconds)).toBeLessThanOrEqual(DESKTOP_LEASE_SECONDS);
  await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
});

it('puts a task a paused desktop gave back straight in line, and counts only real failures', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  // the person pauses the desktop, again and again: the task never fails for it
  for (let n = 0; n < 4; n++) {
    const claim = (await sut.claim(grants[0], [request.modelKey]))!;
    expect(await sut.fail(grants[0], claim.attempt.id, 'cancelled')).toBe(true);
    expect((await sut.result(task.id))?.state).toBe('pending');
  }
  for (const code of ['inference-failed', 'model-unavailable'] as const) {
    const claim = (await sut.claim(grants[1], [request.modelKey]))!;
    expect(await sut.fail(grants[1], claim.attempt.id, code)).toBe(true);
    expect((await sut.result(task.id))?.state).toBe('pending');
  }
  const last = (await sut.claim(grants[1], [request.modelKey]))!;
  expect(last.task.generation).toBe(7);
  expect(await sut.fail(grants[1], last.attempt.id, 'input-invalid')).toBe(true);
  expect(await sut.result(task.id)).toMatchObject({ state: 'failed', result: null });
  await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
});

it('takes a model away from a desktop that keeps failing it, until it qualifies again', async () => {
  const { sut, grants, request } = await setup();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  expect(await sut.attemptModelKey(grants[0], claim.attempt.id)).toBe(request.modelKey);
  expect(await sut.attemptModelKey(grants[1], claim.attempt.id)).toBeUndefined();
  expect(await sut.fail(grants[0], claim.attempt.id)).toBe(true);
  expect(await sut.withdraw(grants[0], request.modelKey)).toBe(true);
  // no longer offered that work, nor counted as ready for it; the other desktop is untouched
  expect(await sut.claim(grants[0], [request.modelKey])).toBeUndefined();
  expect(
    (await new DesktopWorkerRepository(db).session(grants[0].sessionId, grants[0].credentialHash))?.modelKeys,
  ).toEqual([]);
  await sql`UPDATE desktop_worker_session SET "lastSeenAt" = clock_timestamp() - interval '1 hour'
    WHERE id = ${grants[1].sessionId}::uuid`.execute(db);
  expect(await sut.hasReadyWorker(request.ownerId, request.modelKey)).toBe(false);
  expect(await sut.withdraw(grants[0], request.modelKey)).toBe(false);
  // it qualifies again and is granted the model again
  const qualification = await seedDesktopQualification(db, grants[0], request);
  await db
    .transaction()
    .execute((tx) =>
      new DesktopWorkerRepository(db).grantQualifiedModel(
        { grant: grants[0], ownerId: request.ownerId, qualification, modelKeys: [request.modelKey] },
        tx,
      ),
    );
  expect((await sut.claim(grants[0], [request.modelKey]))?.attempt.generation).toBe(2);
  await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
});

it('gives a desktop that asks several leases at once, up to the Jobs setting of that work', async () => {
  const profiles = desktopProfiles;
  const { sut, grants, request } = await setup(
    true,
    profiles.find((p) => p.workload === 'clip' && p.spec.fixtureKind === 'text')!,
  );
  const [desktop, other] = grants;
  const setting = (concurrency: number) =>
    sql`INSERT INTO job_queue (name, concurrency) VALUES ('smartSearch', ${concurrency})
      ON CONFLICT (name) DO UPDATE SET concurrency = EXCLUDED.concurrency`.execute(db);
  await setting(3);
  expect(await sut.workloadConcurrency()).toMatchObject({ clip: 3 });
  const tasks = [];
  for (let n = 0; n < 5; n++) tasks.push(await sut.create(request));
  // each claim with free slots returns one new lease, oldest task first, never one it already holds
  const leases = [];
  for (let n = 0; n < 3; n++) leases.push((await sut.claim(desktop, [request.modelKey], 4))!);
  expect(leases.map((lease) => lease.task.id)).toEqual(tasks.slice(0, 3).map((task) => task.id));
  expect(leases.every((lease) => !lease.resumed)).toBe(true);
  // the administrator's setting is the ceiling, whatever the desktop says it can take
  expect(await sut.claim(desktop, [request.modelKey], 4)).toBeUndefined();
  // another desktop has its own three
  expect((await sut.claim(other, [request.modelKey], 1))?.task.id).toBe(tasks[3].id);
  // every lease stands alone: heartbeat, input, result and failure of one leave the others as they were
  expect(await sut.heartbeat(desktop, leases[0].attempt.id)).toBe(true);
  expect(await sut.input(desktop, leases[1].attempt.id, () => Promise.resolve())).toEqual(request.input);
  expect(await sut.complete(desktop, leases[0].attempt.id, { clip: '[1]' })).toBe(true);
  expect(await sut.fail(desktop, leases[1].attempt.id, 'cancelled')).toBe(true);
  expect(await sut.heartbeat(desktop, leases[2].attempt.id)).toBe(true);
  expect(await sut.hasLiveAttempt(tasks[2].id)).toBe(true);
  // the two free places are filled again: the task it handed back, then the next one
  const again = [
    (await sut.claim(desktop, [request.modelKey], 2))!,
    (await sut.claim(desktop, [request.modelKey], 1))!,
  ];
  expect(again.map((lease) => lease.task.id)).toEqual([tasks[1].id, tasks[4].id]);
  // a lower setting stops new leases and leaves the held ones alone
  await setting(1);
  expect(await sut.claim(desktop, [request.modelKey], 4)).toBeUndefined();
  expect(await sut.heartbeat(desktop, leases[2].attempt.id)).toBe(true);
  // a desktop that says nothing about slots still holds one lease, and is given it again
  const single = (await sut.claim(other, [request.modelKey]))!;
  expect([single.task.id, single.resumed]).toEqual([tasks[3].id, true]);
  // taking the model away ends that desktop's leases of that model, and the tasks go straight back in line
  // for another desktop instead of waiting for those leases to run out
  expect((await sut.result(tasks[2].id))?.state).toBe('running');
  await sut.withdraw(desktop, request.modelKey);
  expect(await sut.heartbeat(desktop, leases[2].attempt.id)).toBe(false);
  expect(await sut.complete(desktop, again[0].attempt.id, { clip: '[1]' })).toBe(false);
  expect(
    await Promise.all([tasks[1], tasks[2], tasks[4]].map(async (task) => (await sut.result(task.id))?.state)),
  ).toEqual(['pending', 'pending', 'pending']);
  expect(await sut.heartbeat(other, single.attempt.id)).toBe(true);
  await setting(3);
  expect((await sut.claim(other, [request.modelKey], 2))?.task.id).toBe(tasks[1].id);
  await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
  await sql`DELETE FROM job_queue WHERE name = 'smartSearch'`.execute(db);
});

it('never gives one desktop more than 64 leases, and bounds open tasks by their bytes as well as their number', async () => {
  const profiles = desktopProfiles;
  const { sut, grants, request } = await setup(
    true,
    profiles.find((p) => p.workload === 'clip' && p.spec.fixtureKind === 'text')!,
  );
  await brokerDb.deleteFrom('desktop_ml_task').execute();
  await sql`INSERT INTO job_queue (name, concurrency) VALUES ('smartSearch', 500)
    ON CONFLICT (name) DO UPDATE SET concurrency = EXCLUDED.concurrency`.execute(db);
  for (let n = 0; n < MAX_DESKTOP_LEASES + 2; n++) await sut.create(request);
  let leased = 0;
  while (await sut.claim(grants[0], [request.modelKey], 64)) leased++;
  // the Jobs setting would allow 500 and the desktop asked for 64 more each time
  expect(leased).toBe(MAX_DESKTOP_LEASES);
  expect(await sut.claim(grants[1], [request.modelKey], 1)).toBeDefined();
  // the inputs the open tasks hold are bounded together; a task alone always fits
  const open = (MAX_DESKTOP_LEASES + 2) * request.input.length;
  await expect(sut.create(request, open + request.input.length - 1)).rejects.toThrow('desktop_broker_busy');
  await expect(sut.create(request, open + request.input.length)).resolves.toBeDefined();
  await brokerDb.deleteFrom('desktop_ml_task').execute();
  await expect(sut.create(request, 1)).resolves.toBeDefined();
  await brokerDb.deleteFrom('desktop_ml_task').execute();
  await sql`DELETE FROM job_queue WHERE name = 'smartSearch'`.execute(db);
});

it('counts failures in a row in the database, per desktop and model, and holds a withdrawn model back', async () => {
  const { sut, second, grants, request } = await setup();
  const [one, two] = grants;
  // another API process, or the same one after a restart, sees the same count
  expect(await sut.countFailure(one, request.modelKey)).toBe(1);
  expect(await second.countFailure(one, request.modelKey)).toBe(2);
  expect(await new DesktopMlRepository(db).countFailure(two, request.modelKey)).toBe(1);
  expect(await sut.countFailure(one, 'another-model')).toBe(1);
  // a new worker session for the same computer does not start the count again
  expect(await sut.countFailure({ deviceId: one.deviceId }, request.modelKey)).toBe(3);
  // a result it got right does
  await second.clearFailures(one, request.modelKey);
  expect(await sut.countFailure(one, request.modelKey)).toBe(1);
  expect(await sut.countFailure(two, request.modelKey)).toBe(2);

  expect(await sut.heldUntil(one.deviceId, [request.modelKey])).toBeUndefined();
  expect(await sut.withdraw(one, request.modelKey)).toBe(true);
  const until = (await second.heldUntil(one.deviceId, ['unrelated', request.modelKey]))!;
  const seconds = (until.getTime() - Date.now()) / 1000;
  expect(seconds).toBeGreaterThan(DESKTOP_REQUALIFY_HOLD_SECONDS - 30);
  expect(seconds).toBeLessThanOrEqual(DESKTOP_REQUALIFY_HOLD_SECONDS + 5);
  // only that computer, only that model; and the count starts again once it is back
  expect(await sut.heldUntil(two.deviceId, [request.modelKey])).toBeUndefined();
  expect(await sut.heldUntil(one.deviceId, ['another-model'])).toBeUndefined();
  await sut.clearFailures(one, request.modelKey);
  expect(await sut.heldUntil(one.deviceId, [request.modelKey])).toEqual(until);
  expect(await sut.countFailure(one, request.modelKey)).toBe(1);
  // the Computers data says so too (a made-up model key names no kind of work, so nothing is listed for it)
  const listed = (await new MlDestinationRepository(db).getDesktopHelpers()).find((row) => row.id === one.deviceId)!;
  expect(listed.withdrawn).toEqual([]);
  await sut.withdraw(one, `face:${'f'.repeat(64)}`);
  const held = (await new MlDestinationRepository(db).getDesktopHelpers()).find((row) => row.id === one.deviceId)!;
  expect(held.withdrawn).toEqual([{ workload: 'face', until: expect.any(Date) }]);
  await second.clearWithdrawal(one.deviceId, `face:${'f'.repeat(64)}`);
  // the desktop can be told which of its models were taken away, under any runtime revision's key
  expect(await second.withdrawnModels(one.deviceId, ['another-model', request.modelKey])).toEqual([request.modelKey]);
  expect(await sut.withdrawnModels(two.deviceId, [request.modelKey])).toEqual([]);
  // the hold ends by itself
  await sql`UPDATE system_metadata SET value = jsonb_set(value, ${`{${one.deviceId}:${request.modelKey},heldUntil}`}::text[],
    to_jsonb(to_char(now() AT TIME ZONE 'UTC' - interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
  expect(await sut.heldUntil(one.deviceId, [request.modelKey])).toBeUndefined();
  // after the hold it is still known as withdrawn, until a report grants it again
  expect(await sut.withdrawnModels(one.deviceId, [request.modelKey])).toEqual([request.modelKey]);
  await second.clearWithdrawal(one.deviceId, request.modelKey);
  expect(await sut.withdrawnModels(one.deviceId, [request.modelKey])).toEqual([]);
  expect(await sut.countFailure(two, request.modelKey)).toBe(3);
});

describe('failures and hand-backs of a desktop holding several tasks', () => {
  const several = async () => {
    const profiles = desktopProfiles;
    const made = await setup(
      true,
      profiles.find((p) => p.workload === 'clip' && p.spec.fixtureKind === 'text')!,
    );
    await brokerDb.deleteFrom('desktop_ml_task').execute();
    await sql`DELETE FROM system_metadata WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
    await sql`INSERT INTO job_queue (name, concurrency) VALUES ('smartSearch', 4)
      ON CONFLICT (name) DO UPDATE SET concurrency = EXCLUDED.concurrency`.execute(db);
    const lease = async () => {
      await made.sut.create(made.request);
      return (await made.sut.claim(made.grants[0], [made.request.modelKey], 4))!.attempt.id;
    };
    return { ...made, lease };
  };
  afterEach(async () => {
    await brokerDb.deleteFrom('desktop_ml_task').execute();
    await sql`DELETE FROM job_queue WHERE name = 'smartSearch'`.execute(db);
  });

  it('counts every failure, with several tasks in hand and a refill between them', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    // four tasks in hand, each fails by itself and its place is filled again: three failures are three
    const held = [await lease(), await lease(), await lease(), await lease()];
    for (const [index, id] of held.slice(0, 3).entries()) {
      expect(await sut.fail(desktop, id, 'inference-failed')).toBe(true);
      expect(await sut.countFailure(desktop, request.modelKey)).toBe(index + 1);
      await lease();
    }
  });

  it('counts hand-backs with no lease in between once, each later one again, and starts over after the window', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    // a stop with three tasks in hand is one hand-back
    for (const [index, id] of [await lease(), await lease(), await lease()].entries()) {
      expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(index === 0 ? 1 : 0);
    }
    // a desktop that takes a task and hands it back, again and again, with other tasks still in hand
    const kept = [await lease(), await lease()];
    for (const expected of [2, 3, 4]) {
      const id = await lease();
      expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(expected);
    }
    // handing back the ones it kept, with no lease since, belongs to the last hand-back
    for (const id of kept) {
      expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(0);
    }
    // a result it got right ends the run
    await sut.clearFailures(desktop, request.modelKey);
    await lease();
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(1);
    await lease();
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(2);
    // and so does the end of the window
    await sql`UPDATE system_metadata SET value = jsonb_set(value, ${`{${desktop.deviceId}:${request.modelKey},cancelsFrom}`}::text[],
      to_jsonb(to_char(now() AT TIME ZONE 'UTC' - interval '${sql.raw(String(DESKTOP_CANCEL_WINDOW_SECONDS + 1))} seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
    await lease();
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(1);
  });

  it('counts one stop once above the cap too', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    // five pauses, each with one task in hand
    for (let expected = 1; expected <= DESKTOP_CANCELS_BEFORE_FAILURE; expected++) {
      expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(expected);
    }
    // then one stop with three in hand: one hand-back past the cap, not three
    const counts: number[] = [];
    for (const id of [await lease(), await lease(), await lease()]) {
      expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
      counts.push(await sut.countCancel(desktop, request.modelKey));
    }
    expect(counts).toEqual([DESKTOP_CANCELS_BEFORE_FAILURE + 1, 0, 0]);
  });

  it('counts the tasks a crash hands back as part of its one failure, and the next hand-back again', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    for (let expected = 1; expected <= DESKTOP_CANCELS_BEFORE_FAILURE; expected++) {
      expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(expected);
    }
    // a crash with three in hand: `model-unavailable` for one, `cancelled` for the others
    const [crashed, ...rest] = [await lease(), await lease(), await lease()];
    expect(await sut.fail(desktop, crashed, 'model-unavailable')).toBe(true);
    expect(await sut.countFailure(desktop, request.modelKey, true)).toBe(1);
    for (const id of rest) {
      expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(0);
    }
    expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(DESKTOP_CANCELS_BEFORE_FAILURE + 1);
  });

  it('counts a crash once when its hand-backs are reported before its model-unavailable', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    for (let expected = 1; expected <= DESKTOP_CANCELS_BEFORE_FAILURE; expected++) {
      expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(expected);
    }
    const [crashed, other] = [await lease(), await lease()];
    // the hand-back is past the cap: the service counts it as a failure
    expect(await sut.fail(desktop, other, 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(DESKTOP_CANCELS_BEFORE_FAILURE + 1);
    expect(await sut.countFailure(desktop, request.modelKey)).toBe(1);
    // the crash report of the same stop adds nothing; a second one for another task it held does
    expect(await sut.fail(desktop, crashed, 'model-unavailable')).toBe(true);
    expect(await sut.countFailure(desktop, request.modelKey, true)).toBe(1);
    expect(await sut.countFailure(desktop, request.modelKey, true)).toBe(2);
    expect(await sut.fail(desktop, await lease(), 'model-unavailable')).toBe(true);
    expect(await sut.countFailure(desktop, request.modelKey, true)).toBe(3);
  });

  it('takes back the hand-back of a crash reported before its model-unavailable, below the cap', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    for (let expected = 1; expected < DESKTOP_CANCELS_BEFORE_FAILURE; expected++) {
      expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
      expect(await sut.countCancel(desktop, request.modelKey)).toBe(expected);
    }
    // a crash with two in hand, the hand-back reported first: one failure, no hand-back
    const [crashed, other] = [await lease(), await lease()];
    expect(await sut.fail(desktop, other, 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(DESKTOP_CANCELS_BEFORE_FAILURE);
    expect(await sut.fail(desktop, crashed, 'model-unavailable')).toBe(true);
    expect(await sut.countFailure(desktop, request.modelKey, true)).toBe(1);
    // so the next hand-back is the fifth, not a failure
    expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(DESKTOP_CANCELS_BEFORE_FAILURE);
  });

  it('starts the window at the next hand-back when a crash takes back the only one', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    const [crashed, other] = [await lease(), await lease()];
    expect(await sut.fail(desktop, other, 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(1);
    expect(await sut.fail(desktop, crashed, 'model-unavailable')).toBe(true);
    expect(await sut.countFailure(desktop, request.modelKey, true)).toBe(1);
    const record = async () => {
      const { rows } = await sql<{ entry: { cancels?: number; cancelsFrom?: string } }>`
        SELECT value -> ${`${desktop.deviceId}:${request.modelKey}`} AS entry FROM system_metadata
        WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
      return rows[0].entry;
    };
    const crash = await record();
    expect(crash.cancels).toBe(0);
    expect(crash.cancelsFrom).toBeUndefined();
    expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(1);
    expect((await record()).cancelsFrom).toBeDefined();
  });

  it('counts the hand-back of a lease made while the stop before it was being counted', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    expect(await sut.fail(desktop, await lease(), 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(1);
    // the stop was written after this lease was made: the record says so
    const id = await lease();
    await sql`UPDATE system_metadata SET value = jsonb_set(value, ${`{${desktop.deviceId}:${request.modelKey},cancelAt}`}::text[],
      to_jsonb(to_char(now() AT TIME ZONE 'UTC' + interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
    expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(2);
  });

  it('reads the newest lease under the lock, so a crash counted late does not put an older lease in the record', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    await lease();
    let crash!: Promise<number>;
    const id = await db.transaction().execute(async (held) => {
      await sql`SELECT pg_advisory_xact_lock(912740, 2)`.execute(held);
      crash = sut.countFailure(desktop, request.modelKey, true);
      await vi.waitFor(async () => {
        const { rows } = await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`.execute(db);
        expect(rows).toHaveLength(1);
      });
      // a lease made while the crash report waits its turn
      return lease();
    });
    expect(await crash).toBe(1);
    // the crash is counted with that lease in hand: its hand-back is part of the crash, not a stop of its own
    expect(await sut.fail(desktop, id, 'cancelled')).toBe(true);
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(0);
  });

  it('keeps the hand-backs of an open window when the failure they sit beside is an hour old', async () => {
    const { sut, grants, request, lease } = await several();
    const [desktop] = grants;
    expect(await sut.countFailure(desktop, request.modelKey)).toBe(1);
    await lease();
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(1);
    await sql`UPDATE system_metadata SET value = jsonb_set(value, ${`{${desktop.deviceId}:${request.modelKey},at}`}::text[],
      to_jsonb(to_char(now() AT TIME ZONE 'UTC' - interval '61 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
    // the old failure is forgotten, the hand-backs of the last ten minutes are not
    await lease();
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(2);
    await lease();
    expect(await sut.countCancel(desktop, request.modelKey)).toBe(3);
    expect(await sut.countFailure(desktop, request.modelKey)).toBe(1);
  });

  it('fails a task that is only ever handed back, after the hand-backs a person stopping would make', async () => {
    const { sut, grants, request } = await several();
    const task = await sut.create(request);
    for (let n = 0; n < DESKTOP_CANCELS_PER_TASK + 3; n++) {
      expect((await sut.result(task.id))?.state).toBe('pending');
      const claim = (await sut.claim(grants[n % 2], [request.modelKey], 1))!;
      expect(await sut.fail(grants[n % 2], claim.attempt.id, 'cancelled')).toBe(true);
    }
    expect(await sut.result(task.id)).toMatchObject({ state: 'failed', result: null });
  });

  it('locks the task before its attempt when a model is withdrawn, as a cancelled job does', async () => {
    const { sut, grants, request } = await several();
    const [desktop] = grants;
    const task = await sut.create(request);
    const claim = (await sut.claim(desktop, [request.modelKey], 1))!;
    // a job being cancelled holds the task row; the withdrawal must wait for it without holding the attempt
    let withdrawn: Promise<boolean> | undefined;
    await db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM desktop_ml_task WHERE id = ${task.id}::uuid FOR UPDATE`.execute(tx);
      withdrawn = sut.withdraw(desktop, request.modelKey);
      // wait until the withdrawal is seen waiting for the task row, however slow the machine
      for (let waited = 0; ; waited++) {
        // the activity view is a snapshot kept for the whole transaction unless it is cleared
        await sql`SELECT pg_stat_clear_snapshot()`.execute(tx);
        const { rows } = await sql<{ waiting: string }>`SELECT count(*) AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%desktop_ml_task%'`.execute(
          tx,
        );
        if (Number(rows[0].waiting) > 0) break;
        if (waited > 300) throw new Error('the withdrawal never waited for the task row');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await expect(
        sql`SELECT 1 FROM desktop_ml_attempt WHERE id = ${claim.attempt.id}::uuid FOR UPDATE NOWAIT`.execute(tx),
      ).resolves.toBeDefined();
    });
    expect(await withdrawn).toBe(true);
    expect((await sut.result(task.id))?.state).toBe('pending');
    // and both at once, many times over, never deadlock
    for (let n = 0; n < 10; n++) {
      await sut.clearWithdrawal(desktop.deviceId, request.modelKey);
      const again = await several();
      const tasks = await Promise.all([1, 2, 3].map(() => again.sut.create(again.request)));
      for (let slot = 0; slot < 3; slot++) await again.sut.claim(again.grants[0], [again.request.modelKey], 4);
      await expect(
        Promise.all([
          again.sut.withdraw(again.grants[0], again.request.modelKey),
          ...tasks.toReversed().map((item) => again.sut.cancel(item.id)),
        ]),
      ).resolves.toBeDefined();
    }
  }, 60_000);
});

it('leases a search task to a desktop on another runtime revision, under the key that desktop holds', async () => {
  const profiles = desktopProfiles;
  const spaces = desktopSpaces;
  const visual = (index: number) => profiles.find((p) => p.modelKey === spaces[index].visualModelKey)!;
  // the same model under two desktop runtime revisions: different keys, the same request and the same vectors
  const taskProfile = visual(0);
  const held = spaces
    .map((_, index) => visual(index))
    .find((p) => p.modelName === taskProfile.modelName && p.modelKey !== taskProfile.modelKey)!;
  const other = spaces.map((_, index) => visual(index)).find((p) => p.modelName !== taskProfile.modelName)!;
  const { sut, grants, request } = await setup(false, held);
  await Promise.all(grants.map((grant) => seedDesktopQualification(db, grant, request)));
  expect(await sut.hasReadyWorker(request.ownerId, taskProfile.modelKey)).toBe(true);
  expect(await sut.hasReadyWorker(request.ownerId, other.modelKey)).toBe(false);
  // a task of another model is never this desktop's, whatever its request looks like
  await sut.create({ ...request, modelKey: other.modelKey });
  expect(await sut.claim(grants[0], [held.modelKey])).toBeUndefined();
  const task = await sut.create({ ...request, modelKey: taskProfile.modelKey });
  const claim = (await sut.claim(grants[0], [held.modelKey]))!;
  expect(claim.task).toMatchObject({ id: task.id, modelKey: taskProfile.modelKey });
  expect(claim.workerModelKey).toBe(held.modelKey);
  expect(await sut.hasLiveAttempt(task.id)).toBe(true);
  expect(await sut.heartbeat(grants[0], claim.attempt.id)).toBe(true);
  expect(await sut.input(grants[0], claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
  expect(await sut.complete(grants[0], claim.attempt.id, { clip: '[1]' })).toBe(true);
  // the result is adopted for the task as it was made: one producer key across the library
  await expect(sut.assertAdoption(task.id, task)).resolves.toBeUndefined();
  await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
});

it('qualification authorizes only the exact request configuration and input kind', async () => {
  const { sut, grants, request } = await setup();
  await sut.create({ ...request, config: { clip: { textual: { modelName: 'different' } } } });
  await sut.create({ ...request, inputKind: 'image' });
  expect(await sut.claim(grants[0], [request.modelKey])).toBeUndefined();
  const task = await sut.create(request);
  expect((await sut.claim(grants[0], [request.modelKey]))?.task.id).toBe(task.id);
});

it('publishes a synthetic pool result only with the real index and broker transaction fences', async () => {
  const profiles = desktopProfiles;
  const profile = profiles.find((p) => p.spec.fixtureKind === 'image')!;
  const space = desktopSpaces[0];
  for (const table of ['smart_search', 'smart_search_description', 'video_moment_frame_embedding'])
    await sql`ALTER TABLE ${sql.table(table)} ALTER COLUMN embedding TYPE vector(768)`.execute(db);
  const index = new DesktopClipIndexRepository(db);
  const binding = await index.admit(space.spaceKey);
  const { sut, second, grants, request } = await setup(true, profile);
  const asset = mediumFactory.assetInsert({ ownerId: request.ownerId, type: AssetType.Image });
  await new AssetRepository(db).create(asset);
  const root = await mkdtemp(join(tmpdir(), 'frameleaf-pool-database-'));
  const path = join(root, 'fixture.png');
  const ready = Promise.withResolvers<Awaited<ReturnType<typeof sut.create>>>();
  const create = sut.create.bind(sut);
  vi.spyOn(sut, 'create').mockImplementation(async (input) => {
    const row = await create(input);
    ready.resolve(row);
    return row;
  });
  const context: QueueExecution = {
    claim: {
      id: randomUUID(),
      token: randomUUID(),
      queue: 'smart-search',
      name: JobName.SmartSearch,
      data: { id: asset.id },
      workerId: 'synthetic-NAS',
      attempt: 1,
      runId: null,
      itemKey: null,
      deadlineMs: 120_000,
      startedAt: new Date(),
    },
    signal: new AbortController().signal,
    progress: vi.fn(),
    progressUnits: 0,
    adoptions: [],
    followups: [],
    buffering: false,
  };
  const ml = new MachineLearningRepository(LoggingRepository.create(), undefined, undefined, undefined, index);
  ml.setup(defaults.machineLearning);
  const pool = new DesktopMlService(sut, index);
  const search = new SearchRepository(db);
  const authority = vi.fn().mockResolvedValue(undefined);
  try {
    await writeFile(path, request.input);
    const prepared = queueExecution.run(context, async () => {
      const selected = pool.selectClipPool(
        {
          destinationId: 'synthetic-NAS-route',
          kind: MlDestinationKind.Local,
          workload: MlWorkload.Clip,
          endpoint: { url: 'https://unused.invalid', assertAuthority: authority },
          record: vi.fn(),
        },
        {
          ownerId: request.ownerId,
          authorityKey: 'synthetic-explicit-pool-policy',
          binding,
          assertAuthority: authority,
        },
      );
      const result = await ml.encodeImage(selected, path, {
        ...defaults.machineLearning.clip,
        modelName: profile.modelName,
      });
      await search.upsert(asset.id!, result);
    });
    const task = await ready.promise;
    const claim = (await second.claim(grants[0], [profile.modelKey]))!;
    expect(await second.input(grants[0], claim.attempt.id, () => Promise.resolve())).toEqual(request.input);
    expect(await second.complete(grants[0], claim.attempt.id, profile.spec.expectedOutput)).toBe(true);
    await prepared;
    expect(await search.getEmbedding(asset.id!)).toBeUndefined();
    expect(context.adoptions).toHaveLength(2);
    await db.transaction().execute((tx) =>
      queueExecution.run(context, () =>
        publicationTransaction.run(tx, async () => {
          for (const adopt of context.adoptions) await adopt(tx);
        }),
      ),
    );
    for (const after of context.afterCommit ?? []) await after();
    const persisted = await search.getEmbedding(asset.id!);
    expect(persisted?.producerModelKey).toBe(profile.modelKey);
    expect(JSON.parse(persisted!.embedding).map((v: number) => Math.fround(v))).toEqual(
      JSON.parse(String(profile.spec.expectedOutput.clip)).map((v: number) => Math.fround(v)),
    );
    expect(await sut.result(task.id)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['unclaimed', 'stale-worker'] as const)(
  'durably waits for %s, restarts, and completes the same pinned job without retry-credit loss',
  async (mode) => {
    const { sut: broker, second: helper, grants, request } = await setup();
    const queue = `desktop-wait-${randomUUID()}`;
    let worker = randomUUID();
    let store = new SqlQueueStore(db);
    await store.initialize([queue], worker);
    const pinned = randomUUID();
    const runId = await store.createRun('desktop-helper-wait', {});
    await store.enqueue([
      {
        queue,
        name: JobName.SmartSearch,
        data: { id: randomUUID(), _queueDestinations: { clip: pinned } },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 120_000,
        runId,
        itemKey: request.ownerId,
        rootItemKey: request.ownerId,
      },
    ]);
    await store.finishEnumeration(runId);
    const executor = (repository: DesktopMlRepository) => {
      const service = new DesktopMlService(repository, new DesktopClipIndexRepository(db));
      const jobs = new JobRepository(
        {} as never,
        {} as never,
        {
          emit: async () => {
            expect(await jobs.pinDestination(MlWorkload.Clip, randomUUID())).toBe(pinned);
            await service.dispatch({
              request: { ...request, deadlineAt: new Date(Date.now() + 120_000) },
              assertAuthority: async () => {},
              decodeResult: (value) => value,
            });
          },
        } as never,
        LoggingRepository.create(),
        db,
      );
      return jobs;
    };
    const firstReady = Promise.withResolvers<Awaited<ReturnType<typeof broker.create>>>();
    const createFirst = broker.create.bind(broker);
    vi.spyOn(broker, 'create').mockImplementation(async (input) => {
      const task = await createFirst(input);
      firstReady.resolve(task);
      return task;
    });
    const [first] = await store.claim(queue, worker);
    const firstExecution = executor(broker)['execute'](first, new AbortController());
    if (mode === 'stale-worker') {
      const task = await firstReady.promise;
      const held = (await helper.claim(grants[0], [request.modelKey]))!;
      expect(held.task.id).toBe(task.id);
      await sql`update desktop_worker_session set "lastSeenAt"=clock_timestamp()-make_interval(secs => ${DESKTOP_PRESENCE_SECONDS + 1})
      where id=${grants[0].sessionId}::uuid`.execute(db);
      await firstExecution;
      expect(await helper.input(grants[0], held.attempt.id, () => Promise.resolve())).toBeUndefined();
      expect(await helper.complete(grants[0], held.attempt.id, { clip: [9, 9] })).toBe(false);
    } else await firstExecution;
    const blocked = await db
      .selectFrom('job')
      .select(['state', 'dependencyReason', 'retryBaseAttempt', 'data'])
      .where('id', '=', first.id)
      .executeTakeFirstOrThrow();
    expect(blocked).toMatchObject({
      state: 'pending',
      dependencyReason: 'destination-unavailable',
      retryBaseAttempt: 1,
    });
    expect(blocked.data).toMatchObject({ _queueDestinations: { clip: pinned } });
    expect((await store.listRuns(100, 0)).find((run) => run.id === runId)).toMatchObject({
      state: 'blocked',
      blocked: 1,
      failed: 0,
      completed: 0,
    });
    expect(
      await brokerDb.selectFrom('desktop_ml_task').selectAll().where('ownerId', '=', request.ownerId).execute(),
    ).toEqual([]);

    // New queue and broker facades use only persisted state, as after a NAS process restart.
    worker = randomUUID();
    store = new SqlQueueStore(db);
    await store.initialize([queue], worker);
    await sql`update job set "availableAt" = now() where id = ${first.id}::uuid`.execute(db);
    expect(
      await new DesktopWorkerRepository(db).consume(grants[0].sessionId, grants[0].credentialHash, 2),
    ).toBeDefined();
    const [resumed] = await store.claim(queue, worker);
    expect(resumed.id).toBe(first.id);
    const reloaded = new DesktopMlRepository(db);
    const ready = Promise.withResolvers<Awaited<ReturnType<typeof reloaded.create>>>();
    const create = reloaded.create.bind(reloaded);
    vi.spyOn(reloaded, 'create').mockImplementation(async (input) => {
      const task = await create(input);
      ready.resolve(task);
      return task;
    });
    const executing = executor(reloaded)['execute'](resumed, new AbortController());
    const task = await ready.promise;
    const assigned = (await helper.claim(grants[0], [request.modelKey]))!;
    expect(assigned.task.id).toBe(task.id);
    expect(await helper.complete(grants[0], assigned.attempt.id, { clip: [1, 2] })).toBe(true);
    await executing;
    expect((await store.listRuns(100, 0)).find((run) => run.id === runId)).toMatchObject({
      state: 'completed',
      failed: 0,
      completed: 1,
    });
    expect(
      await db
        .selectFrom('job')
        .select(['state', 'attempt', 'retryBaseAttempt'])
        .where('id', '=', first.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ state: 'completed', attempt: 2, retryBaseAttempt: 1 });
    expect(await reloaded.result(task.id)).toBeUndefined();
  },
  20_000,
);

it.each([
  'unknown',
  'stale',
  'revoked-worker',
  'revoked-device',
  'expired-photo',
  'removed-model',
  'expired-attempt',
] as const)('does not treat %s as a live admitted attempt', async (reason) => {
  const { sut, grants, request, devices } = await setup();
  const task = await sut.create(request);
  const grant = grants[0];
  const claimed = (await sut.claim(grant, [request.modelKey]))!;
  try {
    expect(await sut.hasLiveAttempt(task.id)).toBe(true);
    switch (reason) {
      case 'unknown': {
        await workerDbUpdate({ lastSeenAt: null });
        break;
      }
      case 'stale': {
        await workerDbUpdate({ lastSeenAt: new Date(Date.now() - (DESKTOP_PRESENCE_SECONDS + 1) * 1000) });
        break;
      }
      case 'revoked-worker': {
        await workerDbUpdate({ revokedAt: new Date() });
        break;
      }
      case 'revoked-device': {
        await devices.revoke(request.ownerId, grant.deviceId);
        break;
      }
      case 'expired-photo': {
        await sql`update session set "expiresAt"=clock_timestamp()-interval '1 second' where id=(
            select "photoSessionId" from desktop_worker_session where id=${grant.sessionId}::uuid)`.execute(db);
        break;
      }
      case 'removed-model': {
        await workerDbUpdate({ modelKeys: [] });
        break;
      }
      case 'expired-attempt': {
        await brokerDb
          .updateTable('desktop_ml_attempt')
          .set({ expiresAt: new Date(0) })
          .where('id', '=', claimed.attempt.id)
          .execute();
        break;
      }
    }
    expect(await sut.hasLiveAttempt(task.id)).toBe(false);
  } finally {
    await sut.cancel(task.id);
    await sut.discard(task.id);
  }
  async function workerDbUpdate(value: Updateable<DesktopWorkerTables['desktop_worker_session']>) {
    await brokerDb.updateTable('desktop_worker_session').set(value).where('id', '=', grant.sessionId).execute();
  }
});
it('ordinary credential rotation preserves current authenticated presence and the accepted attempt', async () => {
  const { sut, grants, request } = await setup();
  const task = await sut.create(request);
  await sut.claim(grants[0], [request.modelKey]);
  try {
    const rotated = await new DesktopWorkerRepository(db).rotate(
      grants[0],
      grants[0].credentialHash,
      Buffer.alloc(32, 76),
    );
    expect(rotated).toBeDefined();
    expect(await sut.hasLiveAttempt(task.id)).toBe(true);
  } finally {
    await sut.cancel(task.id);
    await sut.discard(task.id);
  }
});

it('never claims another account task even when its qualified model and configuration match', async () => {
  const a = await setup();
  const b = await setup();
  const key = a.request.modelKey;
  await brokerDb
    .updateTable('desktop_worker_session')
    .set({ modelKeys: [key] })
    .where('id', '=', b.grants[0].sessionId)
    .execute();
  await seedDesktopQualification(db, b.grants[0], a.request);
  const foreign = await a.sut.create({ ...a.request, ownerId: b.request.ownerId, input: Buffer.from('synthetic B') });
  const own = await a.sut.create({ ...a.request, input: Buffer.from('synthetic A') });
  try {
    const assignedA = (await a.sut.claim(a.grants[0], [key]))!;
    expect(assignedA.task.id).toBe(own.id);
    expect(await a.sut.input(a.grants[0], assignedA.attempt.id, () => Promise.resolve())).toEqual(
      Buffer.from('synthetic A'),
    );
    const assignedB = (await b.sut.claim(b.grants[0], [key]))!;
    expect(assignedB.task.id).toBe(foreign.id);
    expect(await b.sut.input(b.grants[0], assignedB.attempt.id, () => Promise.resolve())).toEqual(
      Buffer.from('synthetic B'),
    );
  } finally {
    for (const task of [own, foreign]) {
      await a.sut.cancel(task.id);
      await a.sut.discard(task.id);
    }
  }
});
it.each(['running', 'completed'] as const)(
  'fences an existing %s cross-account attempt at every data boundary',
  async (state) => {
    const a = await setup();
    const b = await setup();
    const task = await a.sut.create(a.request);
    const lease = (await a.sut.claim(a.grants[0], [a.request.modelKey]))!;
    try {
      if (state === 'completed')
        expect(await a.sut.complete(a.grants[0], lease.attempt.id, { clip: [1, 2] })).toBe(true);
      await brokerDb
        .updateTable('desktop_ml_task')
        .set({ ownerId: b.request.ownerId })
        .where('id', '=', task.id)
        .execute();
      expect(await a.sut.input(a.grants[0], lease.attempt.id, () => Promise.resolve())).toBeUndefined();
      expect(await a.sut.heartbeat(a.grants[0], lease.attempt.id)).toBe(false);
      expect(await a.sut.complete(a.grants[0], lease.attempt.id, { clip: [1, 2] })).toBe(false);
      if (state === 'running') expect(await a.sut.claim(a.grants[0], [a.request.modelKey])).toBeUndefined();
      else
        await expect(a.sut.assertAdoption(task.id, { ...task, ownerId: b.request.ownerId })).rejects.toThrow(
          'desktop_result_authority_lost',
        );
    } finally {
      await a.sut.cancel(task.id);
      await a.sut.discard(task.id);
    }
  },
);

it('revalidates disclosure authority inside the authenticated lease before returning input', async () => {
  const { sut, grants, request } = await setup();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  const authorize = vi.fn().mockRejectedValue(new Error('desktop_pool_policy_changed'));
  await expect(sut.input(grants[0], claim.attempt.id, authorize)).rejects.toThrow('desktop_pool_policy_changed');
  expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ ownerId: request.ownerId }), expect.anything());
});

it.each([
  { workload: MlWorkload.Clip, legacy: false },
  { workload: MlWorkload.Ocr, legacy: false },
  { workload: MlWorkload.Face, legacy: false },
  { workload: MlWorkload.Ocr, legacy: true },
  { workload: MlWorkload.Face, legacy: true },
])(
  'reconstructs durable $workload disclosure (legacy=$legacy) and refuses revoked source, policy, destination, config and job authority',
  async ({ workload, legacy }) => {
    const profiles = desktopProfiles;
    const profile = profiles.find(
      (p) =>
        p.workload === workload &&
        p.spec.fixtureKind === 'image' &&
        (workload === MlWorkload.Clip ||
          legacy ||
          p.modelKey === desktopImageModelKey(p.workload as 'ocr' | 'face', p.modelName)),
    )!;
    const space = desktopSpaces[0];
    for (const table of ['smart_search', 'smart_search_description', 'video_moment_frame_embedding'])
      await sql`ALTER TABLE ${sql.table(table)} ALTER COLUMN embedding TYPE vector(768)`.execute(db);
    const index = new DesktopClipIndexRepository(db);
    const priorIndex = await index.getActive();
    const binding = workload === MlWorkload.Clip ? await index.admit(space.spaceKey) : undefined;
    const { sut: broker, grants, request } = await setup(true, profile);
    const { sut: base, ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { asset } = await ctx.newAsset({ ownerId: request.ownerId });
    const metadata = new SystemMetadataRepository(db);
    const configRepo = new ConfigRepository();
    const originalConfig = await base.readConfigForUpdate({
      configRepo,
      metadataRepo: metadata,
      logger: LoggingRepository.create(),
    });
    const config = structuredClone(defaults);
    if (workload === MlWorkload.Clip) config.machineLearning.clip.modelName = profile.modelName;
    // the profile picked above is a PP-OCRv5 one, not the default text-reading model (FL-2373)
    if (workload === MlWorkload.Ocr) config.machineLearning.ocr.modelName = profile.modelName;
    config.machineLearning.urls = ['https://disclosure-fixture.invalid'];
    const writeConfig = (enabled: boolean) =>
      metadata.withConfigTransaction((metadataRepo) =>
        base.updateConfig(
          { ...config, machineLearning: { ...config.machineLearning, enabled } },
          { configRepo, metadataRepo, logger: LoggingRepository.create() },
        ),
      );
    const policies = new DesktopAssistancePolicyService(metadata);
    await policies.enable(request.ownerId);
    const savedPolicy = await policies.snapshot();
    const routes = new MlDestinationRepository(db);
    const destination = await routes.create({
      kind: MlDestinationKind.Local,
      name: 'synthetic disclosure NAS',
      url: config.machineLearning.urls[0],
      authToken: null,
      enabled: true,
      workloads: [workload],
      budgetLimitUsd: null,
      maxRuntimeMinutes: null,
      maxUploadBytes: null,
    });
    // Each case owns a fresh route, including the preceding case's pinned removal.
    await db.deleteFrom('ml_workload_route').where('workload', '=', workload).execute();
    await db.deleteFrom('ml_workload_route_origin').where('workload', '=', workload).execute();
    expect(await routes.setDefaultRoute(workload, destination.id)).toBe(true);
    const store = new SqlQueueStore(db);
    const workerId = randomUUID();
    const queue = 'disclosure-' + randomUUID();
    await store.initialize([queue], workerId);
    await store.enqueue([
      {
        queue,
        name:
          workload === MlWorkload.Clip
            ? JobName.SmartSearch
            : workload === MlWorkload.Face
              ? JobName.AssetDetectFaces
              : JobName.Ocr,
        data: { id: asset.id },
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 120_000,
      },
    ]);
    const [claim] = await store.claim(queue, workerId);
    const controller = new AbortController();
    const execution: QueueExecution = {
      claim,
      signal: controller.signal,
      progress: vi.fn(),
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: false,
    };
    const jobs = new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
    const root = await mkdtemp(join(tmpdir(), 'frameleaf-disclosure-'));
    const path = join(root, 'synthetic.png');
    let taskId: string | undefined;
    let dispatched: Promise<unknown> | undefined;
    const resumeObserver = Promise.withResolvers<void>();
    const result = broker.result.bind(broker);
    // Model a stopped dispatcher: only the restarted service observes temporary authority revocations.
    vi.spyOn(broker, 'result').mockImplementation(async (id) => {
      await resumeObserver.promise;
      return result(id);
    });
    try {
      await writeConfig(true);
      const ml = new MachineLearningRepository(LoggingRepository.create(), routes, configRepo, metadata, index);
      ml.setup(config.machineLearning);
      const service = new DesktopMlService(broker, index, policies, routes, ml);
      service.onBootstrap();
      const ready = Promise.withResolvers<Awaited<ReturnType<typeof broker.create>>>();
      const create = broker.create.bind(broker);
      vi.spyOn(broker, 'create').mockImplementation(async (input) => {
        // Persist a previous release's binding; the restarted service must use its stored identity.
        if (legacy) {
          if (input.disclosure?.version !== 2 && input.disclosure?.version !== 3)
            throw new Error('legacy_image_disclosure_expected');
          input = {
            ...input,
            modelKey: profile.modelKey,
            disclosure: { ...input.disclosure, modelKey: profile.modelKey },
          };
        }
        const row = await create(input);
        ready.resolve(row);
        return row;
      });
      await writeFile(path, request.input);
      dispatched = queueExecution.run(execution, async () => {
        await jobs.guardAssetSource(asset.id);
        const selected = await ml.selectBackgroundPool(
          {
            destinationId: destination.id,
            kind: destination.kind,
            workload,
            endpoint: { url: destination.url!, assertAuthority: () => Promise.resolve() },
            record: vi.fn(),
          },
          asset.id,
        );
        return workload === MlWorkload.Clip
          ? ml.encodeImage(selected, path, config.machineLearning.clip)
          : workload === MlWorkload.Face
            ? ml.detectFaces(selected, path, config.machineLearning.facialRecognition)
            : ml.ocr(selected, path, config.machineLearning.ocr);
      });
      // Observe rejection immediately so teardown cancellation cannot become an unhandled promise.
      void dispatched.catch(() => {});
      const task = await Promise.race([
        ready.promise,
        dispatched.then(() => {
          throw new Error('task was not dispatched');
        }),
      ]);
      taskId = task.id;
      expect(task.disclosure).not.toBeNull();
      expect(JSON.stringify(task.disclosure)).not.toContain('authToken');
      const attempt = (await new DesktopMlRepository(db).claim(grants[0], [request.modelKey]))!;
      const input = () => {
        const freshMetadata = new SystemMetadataRepository(db);
        const freshRoutes = new MlDestinationRepository(db);
        const freshIndex = new DesktopClipIndexRepository(db);
        const freshMl = new MachineLearningRepository(
          LoggingRepository.create(),
          freshRoutes,
          configRepo,
          freshMetadata,
          freshIndex,
        );
        freshMl.setup(config.machineLearning);
        return new DesktopMlService(
          new DesktopMlRepository(db),
          freshIndex,
          new DesktopAssistancePolicyService(freshMetadata),
          freshRoutes,
          freshMl,
        ).input(grants[0], attempt.attempt.id);
      };
      expect(await input()).toEqual(request.input);
      const changed = async (mutate: () => Promise<unknown>, restore: () => Promise<unknown>, error: string) => {
        await mutate();
        try {
          await expect(input()).rejects.toThrow(error);
        } finally {
          await restore();
        }
        expect(await input()).toEqual(request.input);
      };
      await changed(
        () => db.updateTable('asset').set({ originalPath: '/synthetic/replaced' }).where('id', '=', asset.id).execute(),
        () => db.updateTable('asset').set({ originalPath: asset.originalPath }).where('id', '=', asset.id).execute(),
        'Asset inputs changed',
      );
      await changed(
        () => db.updateTable('asset').set({ visibility: AssetVisibility.Hidden }).where('id', '=', asset.id).execute(),
        () => db.updateTable('asset').set({ visibility: asset.visibility }).where('id', '=', asset.id).execute(),
        'Asset inputs changed',
      );
      await changed(
        () =>
          metadata.withConfigTransaction((m) =>
            m.set(SystemMetadataKey.FrameleafDesktopAssistance, { version: 1, accounts: {} }),
          ),
        () => metadata.withConfigTransaction((m) => m.set(SystemMetadataKey.FrameleafDesktopAssistance, savedPolicy)),
        'desktop_pool_policy_changed',
      );
      await changed(
        () => routes.update(destination.id, { enabled: false }),
        () => routes.update(destination.id, { enabled: true }),
        'desktop_pool_destination_changed',
      );
      await changed(
        () => routes.update(destination.id, { authToken: 'synthetic-changed-token' }),
        () => routes.update(destination.id, { authToken: null }),
        'desktop_pool_destination_changed',
      );
      await changed(
        () => writeConfig(false),
        () => writeConfig(true),
        'desktop_pool_config_changed',
      );
      if (binding) {
        await changed(
          () =>
            db
              .updateTable('desktop_clip_index')
              .set({ revisionId: randomUUID() })
              .where('scope', '=', 'clip')
              .execute(),
          () =>
            db
              .updateTable('desktop_clip_index')
              .set({ revisionId: binding.revisionId })
              .where('scope', '=', 'clip')
              .execute(),
          'desktop_clip_index_changed',
        );
      } else {
        expect(await index.getActive()).toEqual(priorIndex);
        const settings =
          workload === MlWorkload.Face ? config.machineLearning.facialRecognition : config.machineLearning.ocr;
        const scoreKey = workload === MlWorkload.Face ? 'minScore' : 'minDetectionScore';
        const originalScore = settings[scoreKey as keyof typeof settings];
        await changed(
          () => {
            Object.assign(settings, { [scoreKey]: 0.6 });
            return writeConfig(true);
          },
          () => {
            Object.assign(settings, { [scoreKey]: originalScore });
            return writeConfig(true);
          },
          'desktop_pool_config_changed',
        );
      }
      await changed(
        () => sql`update job set token=gen_random_uuid() where id=${claim.id}::uuid`.execute(db),
        () => sql`update job set token=${claim.token}::uuid where id=${claim.id}::uuid`.execute(db),
        'desktop_pool_queue_changed',
      );
      await changed(
        () =>
          sql`update job set "leaseExpiresAt"=clock_timestamp()-interval '1 second' where id=${claim.id}::uuid`.execute(
            db,
          ),
        () =>
          sql`update job set "leaseExpiresAt"=clock_timestamp()+interval '60 seconds' where id=${claim.id}::uuid`.execute(
            db,
          ),
        'desktop_pool_queue_changed',
      );
      await changed(
        () => sql`update job set "cancelRequestedAt"=clock_timestamp() where id=${claim.id}::uuid`.execute(db),
        () => sql`update job set "cancelRequestedAt"=null where id=${claim.id}::uuid`.execute(db),
        'desktop_pool_queue_changed',
      );
      await changed(
        () => brokerDb.updateTable('desktop_ml_task').set({ disclosure: null }).where('id', '=', task.id).execute(),
        () =>
          brokerDb
            .updateTable('desktop_ml_task')
            .set({ disclosure: task.disclosure })
            .where('id', '=', task.id)
            .execute(),
        'desktop_input_authority_invalid',
      );
      // Routing no longer decides desktop work: a cleared route leaves the task to its desktop.
      await routes.clearRoute(workload);
      await expect(input()).resolves.toBeInstanceOf(Buffer);
    } finally {
      controller.abort();
      resumeObserver.resolve();
      await dispatched?.catch(() => {});
      if (taskId) {
        await broker.cancel(taskId);
        await broker.discard(taskId);
      }
      await rm(root, { recursive: true, force: true });
      await metadata.withConfigTransaction((metadataRepo) =>
        base.updateConfig(originalConfig, { configRepo, metadataRepo, logger: LoggingRepository.create() }),
      );
    }
  },
  90_000,
);

/** Fails when `work` has not finished in time: it is waiting for a lock of the transaction the test holds open. */
const withoutWaiting = async <T>(work: Promise<T>): Promise<T> => {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error('waited for a lock')), 3000);
  void work.catch(() => {});
  return Promise.race([work, timeout.promise]).finally(() => clearTimeout(timer));
};

describe('while a job is still saving a result this computer made (FL-2202)', () => {
  /** A finished task, adopted in a transaction that stays open while `during` runs. */
  const whileAdopting = async (
    during: (context: Awaited<ReturnType<typeof setup>>, commit: () => void) => Promise<void>,
  ) => {
    const context = await setup();
    const { sut, grants, request } = context;
    const task = await sut.create(request);
    const claim = (await sut.claim(grants[0], [request.modelKey]))!;
    expect(await sut.complete(grants[0], claim.attempt.id, { clip: [1, 2] })).toBe(true);
    const adopted = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const adopting = db.transaction().execute(async (tx) => {
      await sut.assertAdoption(task.id, task, tx);
      adopted.resolve();
      await commit.promise;
    });
    adopting.catch((error) => adopted.reject(error));
    try {
      await adopted.promise;
      await during(context, commit.resolve);
    } finally {
      commit.resolve();
      await adopting;
      await brokerDb.deleteFrom('desktop_ml_task').where('ownerId', '=', request.ownerId).execute();
    }
  };

  it('checks in, takes work, finishes it, refreshes its models and renews its credential', async () => {
    await whileAdopting(async ({ sut, grants: [grant], request }) => {
      const workers = new DesktopWorkerRepository(db);
      await withoutWaiting(
        (async () => {
          expect(await workers.consume(grant.sessionId, grant.credentialHash, 2)).toBeDefined();
          await sut.create(request);
          const next = (await sut.claim(grant, [request.modelKey]))!;
          expect(await sut.heartbeat(grant, next.attempt.id)).toBe(true);
          expect(await sut.complete(grant, next.attempt.id, { clip: [3, 4] })).toBe(true);
          expect(await workers.registerReadyModels(grant, [request.modelKey])).toEqual([request.modelKey]);
          expect(await workers.rotate(grant, grant.credentialHash, Buffer.alloc(32, 77))).toBeDefined();
        })(),
      );
    });
  });

  it('does not hold up a settings change', async () => {
    await whileAdopting(async () => {
      await withoutWaiting(db.transaction().execute((tx) => lockEffectiveConfig(tx, 'write')));
    });
  });

  it('does not hold up new work, even once the adopted task is past its deadline', async () => {
    await whileAdopting(async ({ second, request }) => {
      await db.transaction().execute((tx) =>
        sql`UPDATE desktop_ml_task SET "deadlineAt" = clock_timestamp() - interval '1 second'
            WHERE "ownerId" = ${request.ownerId}::uuid`.execute(tx),
      );
      // a new process sweeps expired tasks with its first one
      await withoutWaiting(second.create(request));
    });
  });

  it('is removed only after the result is saved, so a removed computer never adds one', async () => {
    await whileAdopting(async ({ grants: [grant] }, commit) => {
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: administrator } = await ctx.newUser({ isAdmin: true });
      const { session } = await ctx.newSession({ userId: administrator.id });
      let removed = false;
      const removing = new DesktopAssistancePolicyService(new SystemMetadataRepository(db))
        .removeHelper({ user: administrator, session } as never, grant.deviceId)
        .then(() => (removed = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(removed).toBe(false);
      commit();
      await removing;
    });
  });
});

it('keeps one computer within its lease limit when it asks several times at once', async () => {
  const profile = desktopProfiles.find((p) => p.workload === 'clip' && p.spec.fixtureKind === 'text')!;
  const { sut, second, grants, request } = await setup(true, profile);
  await brokerDb.deleteFrom('desktop_ml_task').execute();
  await sql`INSERT INTO job_queue (name, concurrency) VALUES ('smartSearch', 3)
    ON CONFLICT (name) DO UPDATE SET concurrency = EXCLUDED.concurrency`.execute(db);
  for (let n = 0; n < 12; n++) await sut.create(request);
  const claims = await Promise.all(
    [sut, second, sut, second, sut, second].map((broker) =>
      broker.claimMany(grants[0], [request.modelKey], { slots: 8, maxTasks: 2 }),
    ),
  );
  expect(claims.flat()).toHaveLength(3);
  await brokerDb.deleteFrom('desktop_ml_task').execute();
  await sql`DELETE FROM job_queue WHERE name = 'smartSearch'`.execute(db);
});

it('does not hold a worker row while waiting for disclosure configuration authority', async () => {
  const { sut, grants, request } = await setup();
  await sut.create(request);
  const claim = (await sut.claim(grants[0], [request.modelKey]))!;
  const entered = Promise.withResolvers<void>();
  let receiving: Promise<Buffer | undefined> | undefined;
  try {
    await db.transaction().execute(async (blocking) => {
      await lockEffectiveConfig(blocking, 'write');
      receiving = sut.input(grants[0], claim.attempt.id, async (_task, tx) => {
        entered.resolve();
        await lockEffectiveConfig(tx, 'read');
      });
      void receiving.catch(() => {});
      await entered.promise;
      await db.transaction().execute(async (observer) => {
        const { rows } =
          await sql`SELECT id FROM desktop_device WHERE id=${grants[0].deviceId}::uuid FOR UPDATE NOWAIT`.execute(
            observer,
          );
        expect(rows).toHaveLength(1);
      });
    });
    expect(await receiving).toEqual(request.input);
  } finally {
    await receiving?.catch(() => {});
  }
});

describe("a computer that works on everyone's photos (FL-1484)", () => {
  const household = async (deviceId: string, enabled: boolean) => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user: administrator } = await ctx.newUser({ isAdmin: true });
    const { session } = await ctx.newSession({ userId: administrator.id });
    await new DesktopAssistancePolicyService(new SystemMetadataRepository(db)).setHousehold(
      { user: administrator, session } as never,
      deviceId,
      enabled,
    );
  };

  it('claims, reads and keeps another account’s work only while it helps everyone', async () => {
    const own = await setup();
    const other = await setup();
    const modelKey = own.request.modelKey;
    const deviceId = own.grants[0].deviceId;
    const task = await own.sut.create({ ...other.request, modelKey });
    await fromPhoto(task.id, other.request.ownerId);
    try {
      expect(await own.sut.claim(own.grants[0], [modelKey])).toBeUndefined();
      expect(await own.sut.hasReadyWorker(other.request.ownerId, modelKey)).toBe(false);

      await household(deviceId, true);
      // the change ends the computer's sessions: a session from before it takes nothing
      expect(await own.sut.claim(own.grants[0], [modelKey])).toBeUndefined();
      const helping = await own.regrant(deviceId);
      expect(await own.sut.hasReadyWorker(other.request.ownerId, modelKey)).toBe(true);
      // readiness for a photo that must stay on the owner's computers counts only theirs
      expect(await own.sut.hasReadyWorker(other.request.ownerId, modelKey, { household: false })).toBe(false);
      const claimed = await own.sut.claim(helping, [modelKey]);
      expect(claimed?.task.id).toBe(task.id);
      expect(await own.sut.hasLiveAttempt(task.id)).toBe(true);
      expect(await own.sut.input(helping, claimed!.attempt.id, () => Promise.resolve())).toEqual(other.request.input);

      // removed, then added again: the work it held before never comes back
      await household(deviceId, false);
      expect(await own.sut.hasLiveAttempt(task.id)).toBe(false);
      expect(await own.sut.input(helping, claimed!.attempt.id, () => Promise.resolve())).toBeUndefined();
      await household(deviceId, true);
      expect(await own.sut.input(helping, claimed!.attempt.id, () => Promise.resolve())).toBeUndefined();
      expect(await own.sut.hasLiveAttempt(task.id)).toBe(false);
    } finally {
      await household(deviceId, false);
    }
  });

  it('claims, reads, and completes another account’s Locked photo while it helps everyone (FL-2433)', async () => {
    const own = await setup();
    const other = await setup();
    const modelKey = own.request.modelKey;
    const deviceId = own.grants[0].deviceId;
    const task = await own.sut.create({ ...other.request, modelKey });
    const asset = await fromPhoto(task.id, other.request.ownerId);
    await db.insertInto('asset_lock').values({ assetId: asset.id, reason: AssetLockReason.Marked }).execute();
    expect(await own.sut.isLockedAsset(asset.id)).toBe(true);
    try {
      await household(deviceId, true);
      const helping = await own.regrant(deviceId);
      const claimed = await own.sut.claim(helping, [modelKey]);
      expect(claimed?.task.id).toBe(task.id);
      expect(await own.sut.input(helping, claimed!.attempt.id, () => Promise.resolve())).toEqual(other.request.input);
      expect(await own.sut.complete(helping, claimed!.attempt.id, { vector: [1] })).toBe(true);
    } finally {
      await household(deviceId, false);
    }
  });

  it.each(['without a disclosure', 'whose disclosure names no photo'])(
    'never takes another account’s work %s, queued or already held',
    async (kind) => {
      const own = await setup();
      const other = await setup();
      const modelKey = own.request.modelKey;
      const deviceId = own.grants[0].deviceId;
      const forget = (id: string) =>
        brokerDb
          .updateTable('desktop_ml_task')
          .set({ disclosure: kind === 'without a disclosure' ? null : sql`'{"workload":"face-eye-score"}'::jsonb` })
          .where('id', '=', id)
          .execute();
      const task = await own.sut.create({ ...other.request, modelKey });
      await forget(task.id);
      try {
        await household(deviceId, true);
        const helping = await own.regrant(deviceId);
        expect(await own.sut.claim(helping, [modelKey])).toBeUndefined();
        expect(await own.sut.pendingCounts(helping, [modelKey])).toEqual({ [modelKey]: 0 });

        // a lease an earlier version of the server gave it ends here as well
        await fromPhoto(task.id, other.request.ownerId);
        const claimed = (await own.sut.claim(helping, [modelKey]))!;
        await forget(task.id);
        expect(await own.sut.input(helping, claimed.attempt.id, () => Promise.resolve())).toBeUndefined();
        expect(await own.sut.readAttemptInput(helping, claimed.attempt.id, () => Promise.resolve())).toBeUndefined();
        expect(await own.sut.claim(helping, [modelKey])).toBeUndefined();
      } finally {
        await household(deviceId, false);
      }
    },
  );

  it('never takes another account’s gallery guest selfie (FL-1058)', async () => {
    const own = await setup();
    const other = await setup();
    const modelKey = own.request.modelKey;
    const deviceId = own.grants[0].deviceId;
    const task = await own.sut.create({ ...other.request, modelKey });
    await brokerDb
      .updateTable('desktop_ml_task')
      .set({ disclosure: sql`jsonb_build_object('workload', 'guest-face')` })
      .where('id', '=', task.id)
      .execute();
    try {
      await household(deviceId, true);
      const helping = await own.regrant(deviceId);
      expect(await own.sut.claim(helping, [modelKey])).toBeUndefined();
    } finally {
      await household(deviceId, false);
    }
  });

  it('lets a revoked computer be taken off the list, and never adds one', async () => {
    const own = await setup();
    const deviceId = own.grants[0].deviceId;
    await household(deviceId, true);
    await db.updateTable('desktop_device').set({ revokedAt: new Date() }).where('id', '=', deviceId).execute();
    await expect(household(deviceId, true)).rejects.toThrow('Computer not found');
    await household(deviceId, false);
    const policy = await new SystemMetadataRepository(db).get(SystemMetadataKey.FrameleafDesktopAssistance);
    expect(policy?.household?.devices ?? []).not.toContain(deviceId);
    await expect(household(deviceId, true)).rejects.toThrow('Computer not found');
  });
});

describe('pendingCounts (FL-2189)', () => {
  const household = async (deviceId: string, enabled: boolean) => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user: administrator } = await ctx.newUser({ isAdmin: true });
    const { session } = await ctx.newSession({ userId: administrator.id });
    await new DesktopAssistancePolicyService(new SystemMetadataRepository(db)).setHousehold(
      { user: administrator, session } as never,
      deviceId,
      enabled,
    );
  };

  it('counts per ready key across equivalent keys, leaves out keys the worker is not ready for, and leases nothing', async () => {
    const clip = desktopProfiles.find((profile) => equivalentDesktopModelKeys(profile.modelKey).length > 1)!;
    const twin = equivalentDesktopModelKeys(clip.modelKey).find((key) => key !== clip.modelKey)!;
    const { sut, grants, request } = await setup(false, clip);
    await sut.create(request);
    await sut.create({ ...request, modelKey: twin });
    const notReady = `face:${'0'.repeat(64)}`;
    await sut.create({ ...request, modelKey: notReady });
    const pending = await sut.pendingCounts(grants[0], [clip.modelKey, notReady, twin]);
    expect(pending).toEqual({ [clip.modelKey]: 2 });
    // nothing was leased: both tasks are still waiting and a claim takes them
    const states = await brokerDb
      .selectFrom('desktop_ml_task')
      .select('state')
      .where('ownerId', '=', request.ownerId)
      .execute();
    expect(states.every((row) => row.state === 'pending')).toBe(true);
    expect(await sut.claim(grants[0], [clip.modelKey])).toBeDefined();
    // a task with a live lease is not waiting any more
    expect(await sut.pendingCounts(grants[1], [clip.modelKey])).toEqual({ [clip.modelKey]: 1 });
  });

  it('leaves out another account’s tasks unless the computer works on everyone’s photos', async () => {
    const own = await setup();
    const other = await setup();
    const modelKey = own.request.modelKey;
    const deviceId = own.grants[0].deviceId;
    await own.sut.create(own.request);
    const theirs = await own.sut.create({ ...other.request, modelKey });
    await fromPhoto(theirs.id, other.request.ownerId);
    expect(await own.sut.pendingCounts(own.grants[0], [modelKey])).toEqual({ [modelKey]: 1 });
    try {
      await household(deviceId, true);
      const helping = await own.regrant(deviceId);
      expect(await own.sut.pendingCounts(helping, [modelKey])).toEqual({ [modelKey]: 2 });
    } finally {
      await household(deviceId, false);
    }
  });

  it('answers nothing for a revoked worker', async () => {
    const { sut, grants, request } = await setup();
    await sut.create(request);
    await new DesktopWorkerRepository(db).revoke(grants[0]);
    expect(await sut.pendingCounts(grants[0], [request.modelKey])).toEqual({});
  });
});

it('reads holds once per readiness refresh and clears expired withdrawals in one write (FL-2189)', async () => {
  const { sut, grants, request } = await setup();
  const [one] = grants;
  expect(await sut.readyHolds(one.deviceId, [request.modelKey, 'another-model'])).toEqual({
    held: new Set(),
    expired: new Set(),
  });
  expect(await sut.withdraw(one, request.modelKey)).toBe(true);
  expect(await sut.readyHolds(one.deviceId, [request.modelKey, 'another-model'])).toEqual({
    held: new Set([request.modelKey]),
    expired: new Set(),
  });
  // an active hold is not cleared
  await sut.clearExpiredWithdrawals(one.deviceId, [request.modelKey]);
  expect(await sut.withdrawnModels(one.deviceId, [request.modelKey])).toEqual([request.modelKey]);
  await sql`UPDATE system_metadata SET value = jsonb_set(value, ${`{${one.deviceId}:${request.modelKey},heldUntil}`}::text[],
    to_jsonb(to_char(now() AT TIME ZONE 'UTC' - interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    WHERE key = ${SystemMetadataKey.FrameleafDesktopModelFailures}`.execute(db);
  expect(await sut.readyHolds(one.deviceId, [request.modelKey])).toEqual({
    held: new Set(),
    expired: new Set([request.modelKey]),
  });
  await sut.clearExpiredWithdrawals(one.deviceId, [request.modelKey, 'another-model']);
  expect(await sut.withdrawnModels(one.deviceId, [request.modelKey])).toEqual([]);
});
