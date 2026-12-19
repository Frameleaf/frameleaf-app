import { Kysely, sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AssetLockReason,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  RenderWorkerAuditEvent,
  RenderWorkerRefusalReason,
} from 'src/enum.js';
import { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { DB } from 'src/schema/index.js';
import {
  BUNDLED_RENDER_WORKER_APPROVAL,
  pairedDesktopDeviceOf,
  pairedDesktopRenderWorkerApproval,
  renderDestinationsOf,
} from 'src/utils/bundled-render-worker.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';
import { seedCanonicalAsset, seedCanonicalUser } from 'test/fixtures/canonical-database.js';
import { getKyselyDB } from 'test/utils.js';

// FL-2197: a paired desktop's render worker shares the server's export queue, through the real SQL fences.
let db: Kysely<DB>;
let sut: RenderWorkerRepository;

beforeAll(async () => {
  db = await getKyselyDB();
  sut = new RenderWorkerRepository(db);
});
afterAll(async () => {
  await db?.destroy();
});

const pairedDevice = async () => {
  const owner = await seedCanonicalUser(db, {});
  return db
    .insertInto('desktop_device')
    .values({
      userId: owner.id,
      installationId: randomUUID(),
      publicKey: randomBytes(32).toString('base64'),
      name: 'Office PC',
      platform: 'windows',
      architecture: 'x86_64',
      mode: 'client-worker',
      state: 'preparing',
    })
    .returningAll()
    .executeTakeFirstOrThrow();
};

const createWorker = async (
  destination: MediaOperationDestination,
  gpuWorkingBudgetApproval: Parameters<RenderWorkerRepository['createWorker']>[0]['gpuWorkingBudgetApproval'],
) => {
  const secret = randomBytes(32);
  const worker = await sut.createWorker({
    name: `worker ${randomUUID()}`,
    destination,
    kinds: [MediaOperationKind.StudioExport],
    enrolmentSecret: secret,
    engineDigest: STUDIO_ENGINE_REVISION,
    maxConcurrentOperations: 1,
    maxWallClockMs: null,
    maxOutputBytes: null,
    gpuMemoryBytes: null,
    createdBy: null,
    gpuWorkingBudgetApproval,
  });
  return { worker, secret };
};

const admission = ({ worker, secret }: Awaited<ReturnType<typeof createWorker>>, engineDigest?: string) => ({
  report: {
    workerId: worker.id,
    engineDigest: engineDigest ?? STUDIO_ENGINE_REVISION,
    conformanceReportedAt: new Date(Date.now() - 1000).toISOString(),
    softwareRenderer: false,
    gpuMemoryBytes: String(4 * 1024 ** 3),
    codecs: ['webcodecs-avc', 'webcodecs-aac'],
    formats: ['mp4'],
  },
  enrolmentSecret: secret,
  token: randomBytes(32),
  ttlMs: 60 * 60 * 1000,
});

const admitted = async (enrolled: Awaited<ReturnType<typeof createWorker>>) => {
  const input = admission(enrolled);
  const result = await sut.admitSession(input);
  if (!result.admitted) throw new Error(`Expected admission, got ${result.reason}`);
  return { worker: enrolled.worker, session: result.session, token: input.token };
};

const desktop = async () => {
  const device = await pairedDevice();
  const enrolled = await createWorker(MediaOperationDestination.Lan, pairedDesktopRenderWorkerApproval(device.id));
  return { device, enrolled, ...(await admitted(enrolled)) };
};
const bundled = async () =>
  admitted(await createWorker(MediaOperationDestination.Local, BUNDLED_RENDER_WORKER_APPROVAL));

const queueExport = async (destination: MediaOperationDestination, ownerId?: string) =>
  db
    .insertInto('media_operation')
    .values({
      ownerId: ownerId ?? (await seedCanonicalUser(db, {})).id,
      kind: MediaOperationKind.StudioExport,
      destination,
      label: 'shared queue',
      snapshot: { engineDigest: STUDIO_ENGINE_REVISION },
      settings: { format: 'mp4-h264', resolution: '720p', color: 'preserve', quality: 'high', audio: 'preserve' },
      maxAttempts: 3,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

const claim = (
  { worker, session, token }: Awaited<ReturnType<typeof bundled>>,
  operation: Awaited<ReturnType<typeof queueExport>>,
) =>
  sut.claimQueued({
    id: operation.id,
    workerId: worker.id,
    sessionId: session.id,
    sessionTokenHash: token,
    leaseMs: 10_000,
    expected: operation,
    destinationHealth: {
      destination: worker.destination,
      state: 'available',
      reason: null,
      checkedAt: new Date(Date.now() - 1000),
    },
    defaultInstanceLimits: { maxConcurrentOperations: 2, maxWallClockMs: null, maxOutputBytes: null },
  });

it('admits a paired desktop without any approval, and says so in the audit trail', async () => {
  const { worker, token } = await desktop();
  await expect(sut.getSessionByToken(token)).resolves.toMatchObject({ worker: { id: worker.id } });
  const audit = await db
    .selectFrom('render_worker_audit')
    .select('detail')
    .where('workerId', '=', worker.id)
    .where('event', '=', RenderWorkerAuditEvent.Admitted)
    .executeTakeFirstOrThrow();
  expect(audit.detail).toMatchObject({ desktop: true });
  expect(audit.detail).not.toHaveProperty('bundled');
});

it('refuses a desktop that runs another Studio engine', async () => {
  const device = await pairedDevice();
  const enrolled = await createWorker(MediaOperationDestination.Lan, pairedDesktopRenderWorkerApproval(device.id));
  await expect(sut.admitSession(admission(enrolled, 'b'.repeat(40)))).resolves.toEqual({
    admitted: false,
    reason: RenderWorkerRefusalReason.EngineDigestMismatch,
  });
});

it.each([MediaOperationDestination.Local, MediaOperationDestination.Lan])(
  'lets the desktop and the bundled worker claim a %s export, and only one of them gets it',
  async (destination) => {
    const operation = await queueExport(destination);
    const contenders = [await desktop(), await bundled()];
    const results = await Promise.all(contenders.map((contender) => claim(contender, operation)));
    const won = results.filter((result) => !!result && 'operation' in result);
    expect(won).toHaveLength(1);
    await expect(
      db.selectFrom('media_operation').select(['status', 'attempt']).where('id', '=', operation.id).executeTakeFirst(),
    ).resolves.toEqual({ status: MediaOperationStatus.Preparing, attempt: 1 });
  },
);

it('runs one export on the desktop and another on the bundled worker at the same time', async () => {
  const first = await queueExport(MediaOperationDestination.Local);
  const second = await queueExport(MediaOperationDestination.Local, first.ownerId);
  await expect(claim(await desktop(), first)).resolves.toMatchObject({ operation: { id: first.id } });
  await expect(claim(await bundled(), second)).resolves.toMatchObject({ operation: { id: second.id } });
});

it('never offers a desktop work that was sent to Frameleaf Cloud', async () => {
  const { worker, ...rest } = await desktop();
  const cloud = await queueExport(MediaOperationDestination.FrameleafCloud);
  const local = await queueExport(MediaOperationDestination.Local);
  const offered = await sut.peekQueued({
    destinations: renderDestinationsOf(worker),
    kinds: [MediaOperationKind.StudioExport],
    excludeIds: [],
    take: 1000,
  });
  expect(offered.map(({ id }) => id)).toContain(local.id);
  expect(offered.map(({ id }) => id)).not.toContain(cloud.id);
  await expect(claim({ worker, ...rest }, cloud)).resolves.toEqual({
    refused: RenderWorkerRefusalReason.DestinationMismatch,
  });
});

it("keeps another account's Locked sources from a desktop, but not its owner's own or the bundled worker", async () => {
  const owners = await desktop();
  const others = await desktop();
  const { worker: server } = await bundled();
  const ownerId = owners.device.userId;
  const asset = await seedCanonicalAsset(db, { ownerId });
  const open = await seedCanonicalAsset(db, { ownerId });
  const locked = await queueExport(MediaOperationDestination.Local, ownerId);
  const next = await queueExport(MediaOperationDestination.Local, ownerId);
  await db
    .updateTable('media_operation')
    .set({
      snapshot: sql<Record<string, unknown>>`snapshot || ${JSON.stringify({
        sourceEpochs: [open, asset].map(({ id }) => ({ assetId: id, ownerId, epoch: '0' })),
      })}::text::jsonb`,
    })
    .where('id', '=', locked.id)
    .execute();
  const offered = async (worker: typeof server) => {
    const rows = await sut.peekQueued({
      destinations: renderDestinationsOf(worker),
      kinds: [MediaOperationKind.StudioExport],
      excludeIds: [],
      take: 1000,
      desktopDeviceId: pairedDesktopDeviceOf(worker),
    });
    return rows.map(({ id }) => id).filter((id) => id === locked.id || id === next.id);
  };
  const isLockedFrom = (worker: typeof server) => sut.isLockedFromWorker(worker, ownerId, [open.id, asset.id]);

  await expect(offered(others.worker)).resolves.toEqual([locked.id, next.id]);
  await expect(isLockedFrom(others.worker)).resolves.toBe(false);

  await db.insertInto('asset_lock').values({ assetId: asset.id, reason: AssetLockReason.Marked }).execute();

  await expect(offered(others.worker)).resolves.toEqual([next.id]);
  await expect(isLockedFrom(others.worker)).resolves.toBe(true);
  await expect(sut.isLockedFromWorker(others.worker, ownerId, [open.id])).resolves.toBe(false);
  for (const worker of [owners.worker, server]) {
    await expect(offered(worker)).resolves.toEqual([locked.id, next.id]);
    await expect(isLockedFrom(worker)).resolves.toBe(false);
  }
});

it.each([
  { name: 'unpaired', change: { state: 'revoked' as const, revokedAt: new Date() } },
  { name: 'signed out', change: { state: 'paused' as const } },
])('stops a desktop at once when it is $name', async ({ change }) => {
  const entry = await desktop();
  const operation = await queueExport(MediaOperationDestination.Local);
  await db.updateTable('desktop_device').set(change).where('id', '=', entry.device.id).execute();

  await expect(sut.getSessionByToken(entry.token)).resolves.toBeUndefined();
  expect((await sut.listLiveSessions()).map(({ worker }) => worker.id)).not.toContain(entry.worker.id);
  await expect(claim(entry, operation)).resolves.toEqual({ refused: RenderWorkerRefusalReason.InvalidCredential });
  await expect(sut.admitSession(admission(entry.enrolled))).resolves.toEqual({
    admitted: false,
    reason: RenderWorkerRefusalReason.InvalidCredential,
  });
});
