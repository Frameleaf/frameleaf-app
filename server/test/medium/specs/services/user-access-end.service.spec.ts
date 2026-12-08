import { Kysely } from 'kysely';
import { JobStatus } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { UserService } from 'src/services/user.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * FL-814: a guest's access ends on a date. The nightly job signs them out everywhere and deletes nothing; an
 * administrator extends it by moving the date. Also the guardian rows a child account keeps.
 */
let defaultDatabase: Kysely<DB>;

const setup = () => {
  const service = newMediumService(UserService, {
    database: defaultDatabase,
    real: [ConfigRepository, CryptoRepository, SystemMetadataRepository, UserRepository, SessionRepository],
    mock: [LoggingRepository, JobRepository, EventRepository, WebsocketRepository],
  });
  service.ctx.getMock(EventRepository).emit.mockResolvedValue();
  return service;
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const past = () => new Date(Date.now() - 60_000);
const future = () => new Date(Date.now() + 24 * 60 * 60 * 1000);

describe('end of access (FL-814)', () => {
  it('signs out a guest whose access ended and keeps their account and library', async () => {
    const { sut, ctx } = setup();
    const userRepository = ctx.get(UserRepository);
    const sessionRepository = ctx.get(SessionRepository);
    const { user: guest } = await ctx.newUser({ accountKind: 'guest', accessEndsAt: past() });
    const { user: other } = await ctx.newUser({ accountKind: 'guest', accessEndsAt: future() });
    const { session: guestSession } = await ctx.newSession({ userId: guest.id });
    const { session: otherSession } = await ctx.newSession({ userId: other.id });
    const { asset } = await ctx.newAsset({ ownerId: guest.id });

    await expect(sut.handleUserAccessEnd()).resolves.toBe(JobStatus.Success);

    await expect(sessionRepository.get(guestSession.id)).resolves.toBeUndefined();
    await expect(sessionRepository.get(otherSession.id)).resolves.toBeDefined();
    await expect(userRepository.get(guest.id, {})).resolves.toMatchObject({ id: guest.id, deletedAt: null });
    const kept = await defaultDatabase.selectFrom('asset').select('id').where('id', '=', asset.id).executeTakeFirst();
    expect(kept).toEqual({ id: asset.id });
  });

  it('refuses a session token of an account whose access ended, and accepts it again once extended', async () => {
    const { ctx } = setup();
    const userRepository = ctx.get(UserRepository);
    const sessionRepository = ctx.get(SessionRepository);
    const { user } = await ctx.newUser({ accountKind: 'guest', accessEndsAt: future() });
    const { session } = await ctx.newSession({ userId: user.id });

    await expect(sessionRepository.getByToken(session.token)).resolves.toMatchObject({
      user: { id: user.id },
    });

    await userRepository.update(user.id, { accessEndsAt: past() });
    await expect(sessionRepository.getByToken(session.token)).resolves.toMatchObject({ user: null });

    await userRepository.update(user.id, { accessEndsAt: null });
    await expect(sessionRepository.getByToken(session.token)).resolves.toMatchObject({
      user: { id: user.id },
    });
  });

  it('lists only accounts whose end date passed and that are not removed', async () => {
    const { ctx } = setup();
    const userRepository = ctx.get(UserRepository);
    const { user: ended } = await ctx.newUser({ accessEndsAt: past() });
    const { user: removed } = await ctx.newUser({ accessEndsAt: past(), deletedAt: new Date() });
    const { user: later } = await ctx.newUser({ accessEndsAt: future() });

    const ids = (await userRepository.getAccessEnded(new Date())).map(({ id }) => id);
    expect(ids).toContain(ended.id);
    expect(ids).not.toContain(removed.id);
    expect(ids).not.toContain(later.id);
  });
});

describe('guardians (FL-814)', () => {
  it("keeps a child's guardians and reports who was added and removed", async () => {
    const { ctx } = setup();
    const userRepository = ctx.get(UserRepository);
    const { user: child } = await ctx.newUser({ accountKind: 'child' });
    const { user: first } = await ctx.newUser();
    const { user: second } = await ctx.newUser();

    await expect(userRepository.setGuardians(child.id, [first.id, second.id, first.id])).resolves.toEqual({
      added: [first.id, second.id],
      removed: [],
    });
    await expect(userRepository.isGuardian(first.id, child.id)).resolves.toBe(true);
    await expect(userRepository.isGuardian(child.id, first.id)).resolves.toBe(false);
    expect(new Set(await userRepository.getGuardianIds(child.id))).toEqual(new Set([first.id, second.id]));

    await expect(userRepository.setGuardians(child.id, [second.id])).resolves.toEqual({
      added: [],
      removed: [first.id],
    });
    const byChild = await userRepository.getGuardianIdsByChild([child.id, first.id]);
    expect(byChild.get(child.id)).toEqual([second.id]);
    expect(byChild.has(first.id)).toBe(false);
  });

  it('refuses an account kind it does not know', async () => {
    const { ctx } = setup();
    await expect(ctx.newUser({ accountKind: 'pet' })).rejects.toThrow(/user_accountKind_check/);
  });
});
