import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { DesktopDeviceCreate } from 'src/repositories/desktop-device.repository.js';
import { DesktopDeviceRepository } from 'src/repositories/desktop-device.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});
const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const row: DesktopDeviceCreate = {
    userId: user.id,
    installationId: randomUUID(),
    publicKey: Buffer.alloc(32, 7).toString('base64'),
    name: 'Fixture desktop',
    platform: 'linux',
    architecture: 'x86_64',
    mode: 'client-worker',
    state: 'preparing',
  };
  const signIn = async (userId = user.id, parentId?: string) =>
    (await ctx.newSession({ userId, ...(parentId && { parentId }) })).session.id!;
  return { sut: new DesktopDeviceRepository(db), row, other, signIn, session: await signIn() };
};

it('concurrent retry after a lost response creates one durable identity', async () => {
  const { sut, row, session } = await setup();
  const [first, retry] = await Promise.all([sut.enroll(row, session), sut.enroll(row, session)]);
  expect(first!.id).toEqual(retry!.id);
  expect(await sut.list(row.userId)).toHaveLength(1);
});
it('refuses a changed public key without changing existing identity', async () => {
  const { sut, row, session } = await setup();
  const first = await sut.enroll(row, session);
  expect(await sut.enroll({ ...row, publicKey: Buffer.alloc(32, 8).toString('base64') }, session)).toBeUndefined();
  expect((await sut.list(row.userId))[0]).toEqual(first);
});
it('sign-out advances authority epoch and the same identity resumes on a fresh sign-in', async () => {
  const { sut, row, session } = await setup();
  const first = (await sut.enroll(row, session))!;
  expect(await sut.endSession(row.userId, first.id)).toBe(true);
  const paused = (await sut.list(row.userId))[0];
  expect(paused.state).toBe('paused');
  expect(paused.authorizationEpoch).toBe(first.authorizationEpoch + 1);
  expect(await sut.enroll(row, session)).toMatchObject({
    id: first.id,
    state: 'preparing',
    authorizationEpoch: paused.authorizationEpoch,
  });
});
it('a removed computer stays removed for every session from before its removal', async () => {
  const { sut, row, other, session, signIn } = await setup();
  const first = (await sut.enroll(row, session))!;
  expect(await sut.revoke(row.userId, first.id)).toBe(true);
  // Desktop enrolls again on its own with the session it kept; a session made from that one is no new sign-in either
  expect(await sut.enroll(row, session)).toBeUndefined();
  expect(await sut.enroll(row, await signIn(row.userId, session))).toBeUndefined();
  expect(await sut.enroll(row, await signIn(other.id))).toBeUndefined();
  expect(await sut.enroll(row, randomUUID())).toBeUndefined();
  expect(await sut.endSession(row.userId, first.id)).toBe(false);
  expect((await sut.list(row.userId))[0]).toMatchObject({
    state: 'revoked',
    authorizationEpoch: first.authorizationEpoch + 1,
  });
});
it('a removed computer is linked again by a new sign-in with the same key, under a new authorization', async () => {
  const { sut, row, session, signIn } = await setup();
  const first = (await sut.enroll(row, session))!;
  await sut.revoke(row.userId, first.id);
  const fresh = await signIn();
  expect(await sut.enroll({ ...row, publicKey: Buffer.alloc(32, 8).toString('base64') }, fresh)).toBeUndefined();
  const relinked = (await sut.enroll(row, fresh))!;
  expect(relinked).toMatchObject({ id: first.id, state: 'preparing', revokedAt: null });
  expect(relinked.authorizationEpoch).toBe(first.authorizationEpoch + 2);
  // its next check-in changes nothing more
  expect((await sut.enroll(row, fresh))!.authorizationEpoch).toBe(relinked.authorizationEpoch);
});
it('other accounts cannot list, pause or revoke an enrolled device', async () => {
  const { sut, row, other, session } = await setup();
  const first = (await sut.enroll(row, session))!;
  expect(await sut.list(other.id)).toEqual([]);
  expect(await sut.endSession(other.id, first.id)).toBe(false);
  expect(await sut.revoke(other.id, first.id)).toBe(false);
  expect((await sut.list(row.userId))[0]).toEqual(first);
});
