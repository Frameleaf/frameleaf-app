import { type Kysely } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DB } from 'src/schema/index.js';
import { MlDestinationKind, MlProcessingSource, MlWorkload } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DesktopDeviceRepository } from 'src/repositories/desktop-device.repository.js';
import { DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { MlDestinationService } from 'src/services/ml-destination.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { desktopFaceProfile } from 'src/utils/desktop-face.js';
import { defaults } from 'src/config.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-2538: where work runs, changed in one save. */
const faceKey = desktopFaceProfile(defaults.machineLearning.facialRecognition).modelKey;
const { Face, Clip, Ocr, Enrichment, StudioRender } = MlWorkload;
const { Local, Desktops, Cloud } = MlProcessingSource;
let db: Kysely<DB>;
let routes: MlDestinationRepository;
let policies: DesktopAssistancePolicyService;
let sut: MlDestinationService;
let auth: AuthDto;
let server: string;
let nas: string;

beforeEach(async () => {
  clearConfigCache();
  db = await getKyselyDB();
  const medium = newMediumService(MlDestinationService, {
    database: db,
    real: [ConfigRepository, CryptoRepository, DatabaseRepository, MlDestinationRepository, SystemMetadataRepository],
    mock: [EventRepository, LoggingRepository],
  });
  sut = medium.sut;
  medium.ctx.getMock(EventRepository).emit.mockResolvedValue();
  routes = new MlDestinationRepository(db);
  policies = new DesktopAssistancePolicyService(new SystemMetadataRepository(db));
  const { user } = await medium.ctx.newUser({ isAdmin: true });
  const { session } = await medium.ctx.newSession({ userId: user.id });
  auth = { user, session } as unknown as AuthDto;
  await policies.enable(user.id);
  const destination = async (kind: MlDestinationKind, name: string, workloads: MlWorkload[]) =>
    (
      await routes.create({
        kind,
        name,
        url: `http://${randomUUID()}.lan:3003`,
        authToken: null,
        enabled: true,
        workloads,
        budgetLimitUsd: null,
        maxRuntimeMinutes: null,
        maxUploadBytes: null,
      })
    ).id;
  server = await destination(MlDestinationKind.Local, 'This server', [Face, Clip, Ocr, Enrichment]);
  nas = await destination(MlDestinationKind.Lan, 'NAS', [Face, Clip]);
  for (const workload of [Face, Clip, Ocr, Enrichment]) await routes.setDefaultRoute(workload, server);
});
afterEach(() => db.destroy());

const desktop = async (name: string, { household = true, online = true } = {}) => {
  const device = (await new DesktopDeviceRepository(db).enroll({
    userId: auth.user.id,
    installationId: randomUUID(),
    publicKey: createHash('sha256').update(name).digest('base64'),
    name,
    platform: 'windows',
    architecture: 'x86_64',
    mode: 'client-worker',
    state: 'preparing',
  }))!;
  if (household) await policies.setHousehold(auth, device.id, true);
  const { authorizationEpoch } = await db
    .selectFrom('desktop_device')
    .select('authorizationEpoch')
    .where('id', '=', device.id)
    .executeTakeFirstOrThrow();
  if (online) {
    const tokenHash = createHash('sha256').update(randomUUID()).digest();
    const session = await new DesktopWorkerRepository(db).issue({
      deviceId: device.id,
      authorizationEpoch,
      photoSessionId: auth.session!.id,
      tokenHash,
      modelKeys: [faceKey],
    });
    await new DesktopWorkerRepository(db).consume(session!.id, tokenHash, 1);
  }
  return device.id;
};
const plan = async (workload: MlWorkload) =>
  (await routes.resolveRoute(workload)).map(({ destinationId, desktopPool, available }) => [
    destinationId,
    desktopPool,
    available,
  ]);
const everything = async () => ({
  order: await routes.getProcessingOrder(),
  routes: await routes.getRouteStates(),
  desktops: await routes.getDesktopChoices(),
});

it('moves work to each place, and sending back the answer undoes it', async () => {
  const pc = await desktop('Studio PC');
  const start = await plan(Face);
  for (const [placement, expected] of [
    [{ sources: [Desktops], desktopId: pc }, [[server, true, true]]],
    [
      { sources: [Desktops], destinationId: nas },
      [
        [nas, false, true],
        [nas, true, true],
      ],
    ],
    [
      { sources: [Desktops] },
      [
        [nas, false, true],
        [server, true, true],
      ],
    ],
    [{ sources: [Local], destinationId: server }, [[server, false, true]]],
    [{ sources: [] }, []],
    [{ sources: null }, start],
  ] as const) {
    const before = await plan(Face);
    const move = { workload: Face, ...placement, sources: placement.sources && [...placement.sources] };
    const { previous } = await sut.setPlacements(auth, { placements: [move] });
    expect(await plan(Face)).toEqual(expected);
    const undone = await sut.setPlacements(auth, { placements: previous });
    expect(undone.previous).toEqual([move]);
    expect(await plan(Face)).toEqual(before);
    await sut.setPlacements(auth, { placements: [move] });
  }
});

it('saves several moves together, or none of them', async () => {
  const pc = await desktop('Studio PC');
  const before = await everything();
  const good = { workload: Face, sources: [Desktops], desktopId: pc };
  // text is not something that computer is allowed to read
  await expect(
    sut.setPlacements(auth, { placements: [good, { workload: Ocr, sources: [Desktops], destinationId: nas }] }),
  ).rejects.toThrow('not allowed');
  await expect(
    sut.setPlacements(auth, { placements: [good, { workload: StudioRender, sources: [Desktops], desktopId: pc }] }),
  ).rejects.toThrow("can't take");
  await expect(
    sut.setPlacements(auth, { placements: [good, { workload: Clip, sources: [Desktops], desktopId: randomUUID() }] }),
  ).rejects.toThrow('not found');
  await expect(
    sut.setPlacements(auth, { placements: [good, { workload: Clip, sources: [Local], cloud: 'cloud' }] }),
  ).rejects.toThrow('no Frameleaf Cloud choice');
  expect(await everything()).toEqual(before);
});

it('changes where the work may use Frameleaf Cloud in the same save', async () => {
  const move = { workload: Enrichment, sources: [Local], cloud: 'both' as const };
  const { previous } = await sut.setPlacements(auth, { placements: [move] });
  expect(previous).toEqual([{ workload: Enrichment, sources: null, cloud: 'local' }]);
  const routing = async () => (await sut.getConfig({ withCache: false })).frameleafCloud.cloudMl.routing.descriptions;
  expect(await routing()).toBe('both');

  // a refusal undoes the setting too
  await expect(
    sut.setPlacements(auth, {
      placements: [
        { workload: Enrichment, sources: [Cloud], cloud: 'cloud' },
        { workload: Ocr, sources: [Desktops], destinationId: nas },
      ],
    }),
  ).rejects.toThrow('not allowed');
  expect(await routing()).toBe('both');
  await sut.setPlacements(auth, { placements: previous });
  expect(await routing()).toBe('local');
});

it("refuses a computer that only works on its owner's photos, and says so", async () => {
  const own = await desktop('Laptop', { household: false });
  const error = await sut
    .setPlacements(auth, { placements: [{ workload: Face, sources: [Desktops], desktopId: own }] })
    .catch((error_) => error_);
  expect(error.getResponse()).toMatchObject({ code: 'own-photos-only' });
  expect(await routes.getDesktopChoices()).toEqual({});
});

it('waits for a chosen computer that is asleep while another one is awake', async () => {
  await desktop('Awake');
  const asleep = await desktop('Asleep', { online: false });
  await sut.setPlacements(auth, { placements: [{ workload: Face, sources: [Desktops], desktopId: asleep }] });
  expect(await plan(Face)).toEqual([[server, true, false]]);
});

it('brings work back when its computer is removed or stops working on everyone’s photos', async () => {
  for (const leave of [
    (id: string) => policies.removeHelper(auth, id),
    (id: string) => policies.setHousehold(auth, id, false),
  ]) {
    const pc = await desktop('Studio PC');
    await sut.setPlacements(auth, { placements: [{ workload: Face, sources: [Desktops], desktopId: pc }] });
    await leave(pc);
    expect(await plan(Face)).toEqual([[server, false, true]]);
    const { desktops } = await sut.getProcessingOrder();
    expect(desktops).toEqual([
      { workload: Face, desktopId: null, returned: { name: 'Studio PC', to: 'server', at: expect.any(String) } },
    ]);
  }

  // nothing left that can do it: off, not sent somewhere nobody chose
  const pc = await desktop('Gaming PC');
  await sut.setPlacements(auth, { placements: [{ workload: Face, sources: [Desktops], desktopId: pc }] });
  await routes.update(server, { workloads: [Clip] });
  await policies.removeHelper(auth, pc);
  expect(await plan(Face)).toEqual([]);
  expect((await routes.getDesktopChoices())[Face]?.returned?.to).toBe('off');
});

it('lets the older page take work off a chosen computer', async () => {
  const pc = await desktop('Studio PC');
  await sut.setPlacements(auth, { placements: [{ workload: Face, sources: [Desktops], desktopId: pc }] });
  await sut.setWorkloadProcessingOrder(Face, { sources: [Desktops] });
  expect(await routes.getDesktopChoices()).toEqual({});
  await sut.setPlacements(auth, { placements: [{ workload: Face, sources: [Desktops], desktopId: pc }] });
  await sut.setRoute(Face, { destinationId: nas });
  expect(await routes.getDesktopChoices()).toEqual({});
});
