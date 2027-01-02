import { type Kysely } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { SystemMetadataKey } from 'src/enum.js';
import { DesktopDeviceRepository } from 'src/repositories/desktop-device.repository.js';
import { DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { DesktopDeviceService } from 'src/services/desktop-device.service.js';
import { mediumFactory, newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
let metadata: SystemMetadataRepository;
let service: DesktopAssistancePolicyService;
beforeEach(async () => {
  db = await getKyselyDB();
  metadata = new SystemMetadataRepository(db);
  service = new DesktopAssistancePolicyService(metadata);
});
afterEach(async () => db.destroy());
it('serializes concurrent account choices without losing either account or changing a revision', async () => {
  const a = randomUUID();
  const b = randomUUID();
  const choices = await Promise.all(Array.from({ length: 8 }, (_, i) => service.enable(i % 2 ? a : b)));
  expect(new Set(choices.filter((_, i) => i % 2).map((choice) => choice.revisionId)).size).toBe(1);
  const restarted = new DesktopAssistancePolicyService(new SystemMetadataRepository(db));
  expect(await restarted.read(a)).toEqual(choices[1]);
  expect(await restarted.read(b)).toEqual(choices[0]);
  expect(Object.keys((await metadata.get(SystemMetadataKey.FrameleafDesktopAssistance))!.accounts)).toHaveLength(2);
});
it('preserves the chosen pool after the last helper pauses or is revoked', async () => {
  const user = await mediumFactory.userWithClusterGroup(db);
  await new UserRepository(db).create(user);
  const devices = new DesktopDeviceRepository(db);
  const device = await devices.enroll({
    userId: user.id,
    installationId: randomUUID(),
    publicKey: Buffer.alloc(32).toString('base64'),
    name: 'synthetic helper',
    platform: 'macos',
    architecture: 'arm64',
    mode: 'client-worker',
    state: 'preparing',
  });
  const choice = await service.enable(user.id);
  expect(await devices.endSession(user.id, device!.id)).toBe(true);
  expect(await service.read(user.id)).toEqual(choice);
  expect(await devices.revoke(user.id, device!.id)).toBe(true);
  expect(await service.read(user.id)).toEqual(choice);
});
it('refuses corrupt policy in the database and never overwrites it during enrollment retry', async () => {
  const corrupted = { version: 99, accounts: {} };
  await db
    .insertInto('system_metadata')
    .values({ key: SystemMetadataKey.FrameleafDesktopAssistance, value: corrupted as never })
    .execute();
  await expect(service.enable(randomUUID())).rejects.toThrow('desktop_pool_policy_invalid');
  expect(await metadata.get(SystemMetadataKey.FrameleafDesktopAssistance)).toEqual(corrupted);
});

it('lets the owner link a computer an administrator removed, without what it had before', async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user: administrator } = await ctx.newUser({ isAdmin: true });
  const { session: adminSession } = await ctx.newSession({ userId: administrator.id });
  const auth = { user: administrator, session: adminSession } as never;
  const { user: member } = await ctx.newUser();
  await service.enable(member.id);
  const devices = new DesktopDeviceRepository(db);
  const workers = new DesktopWorkerRepository(db);
  const computer = {
    userId: member.id,
    installationId: randomUUID(),
    publicKey: Buffer.alloc(32).toString('base64'),
    name: 'synthetic helper',
    platform: 'macos' as const,
    architecture: 'arm64' as const,
    mode: 'client-worker' as const,
  };
  const signIn = async () => (await ctx.newSession({ userId: member.id })).session.id!;
  const work = (authorizationEpoch: number, photoSessionId: string) =>
    workers.issue({
      deviceId: first.id,
      authorizationEpoch,
      photoSessionId,
      tokenHash: createHash('sha256').update(randomUUID()).digest(),
      modelKeys: [randomUUID()],
    });
  const before = await signIn();
  const first = (await devices.enroll({ ...computer, state: 'preparing' }, before))!;
  const old = (await work(first.authorizationEpoch, before))!;
  expect(await workers.session(old.id, old.tokenHash)).toBeDefined();
  const helper = async () => (await new MlDestinationRepository(db).getDesktopHelpers())[0];
  expect(await helper()).toMatchObject({ signingIn: false });
  await service.setHousehold(auth, first.id, true);
  // FL-2543: that signed it out, which is not the same as being away
  expect(await helper()).toMatchObject({ ready: false, signingIn: true });

  await service.removeHelper(auth, first.id);
  expect(await devices.enroll({ ...computer, state: 'preparing' }, before)).toBeUndefined();
  const after = await signIn();
  const again = (await devices.enroll({ ...computer, state: 'preparing' }, after))!;
  expect(again.id).toBe(first.id);
  // nothing from before the removal works, and helping everyone is the administrator's to give again
  expect(await workers.session(old.id, old.tokenHash)).toBeUndefined();
  expect(await work(first.authorizationEpoch, after)).toBeUndefined();
  expect((await service.snapshot()).household?.devices ?? []).not.toContain(first.id);
  expect(await work(again.authorizationEpoch, after)).toBeDefined();
});

it('takes a household computer its own account removed out of every list, so signing in again gives it nothing back (FL-2214)', async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user: administrator } = await ctx.newUser({ isAdmin: true });
  const { session: adminSession } = await ctx.newSession({ userId: administrator.id });
  const admin = { user: administrator, session: adminSession } as never;
  const { user: member } = await ctx.newUser();
  await service.enable(member.id);
  const devices = new DesktopDeviceRepository(db);
  const computer = {
    userId: member.id,
    installationId: randomUUID(),
    publicKey: Buffer.alloc(32).toString('base64'),
    name: 'synthetic helper',
    platform: 'macos' as const,
    architecture: 'arm64' as const,
    mode: 'client-worker' as const,
    state: 'preparing' as const,
  };
  const { session: before } = await ctx.newSession({ userId: member.id });
  const first = (await devices.enroll(computer, before.id))!;
  await service.setHousehold(admin, first.id, true);
  await service.setTranscode(admin, first.id, { enabled: true, everyone: true });
  expect(await service.snapshot()).toMatchObject({
    household: { devices: [first.id], transcodeDevices: [first.id] },
    transcodeEnabledDevices: [first.id],
  });
  const householdRevision = (await service.snapshot()).household!.revisionId;

  // the member removes their own computer, with no administrator involved
  const own = new DesktopDeviceService(devices, metadata, service);
  await own.revoke({ user: member, session: before } as never, first.id);
  // another account cannot remove it
  const { user: stranger } = await ctx.newUser();
  const { session: strangerSession } = await ctx.newSession({ userId: stranger.id });
  await expect(own.revoke({ user: stranger, session: strangerSession } as never, first.id)).rejects.toThrow(
    'Desktop device not found',
  );

  const { session: after } = await ctx.newSession({ userId: member.id });
  const again = (await devices.enroll(computer, after.id))!;
  expect(again).toMatchObject({ id: first.id, revokedAt: null });
  const policy = await service.snapshot();
  expect(policy.household?.devices ?? []).not.toContain(first.id);
  expect(policy.household?.transcodeDevices ?? []).not.toContain(first.id);
  expect(policy.transcodeEnabledDevices ?? []).not.toContain(first.id);
  // work handed out under the old household list is no longer current
  expect(policy.household?.revisionId).not.toBe(householdRevision);
});
