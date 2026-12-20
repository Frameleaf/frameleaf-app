import { Kysely } from 'kysely';
import { JobName } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerDirection, PartnerRepository } from 'src/repositories/partner.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { PartnerService } from 'src/services/partner.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory, newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createPartnerHarness = (db: Kysely<DB> = sharedDb) => {
  const harness = newMediumService(PartnerService, {
    database: db,
    // Locked-media and PIN checks consult live tables to enforce unlocked sessions on share
    real: [AccessRepository, AssetRepository, PartnerOriginRepository, PartnerRepository, UserRepository],
    // Partner lifecycle emits websocket/event updates (FL-54, FL-228) and queues backfill jobs (FL-326)
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });
  harness.ctx.getMock(EventRepository).emit.mockResolvedValue();
  harness.ctx.getMock(JobRepository).queue.mockResolvedValue();
  return harness;
};

const createTwoUsers = async (ctx: ReturnType<typeof createPartnerHarness>['ctx']) => {
  const { user: owner } = await ctx.newUser();
  const { user: recipient } = await ctx.newUser();
  return { owner, recipient };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(PartnerService.name, () => {
  describe('create', () => {
    it('establishes a partnership with another user', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);

      await expect(sut.create(factory.auth({ user: owner }), { sharedWithId: recipient.id })).resolves.toEqual(
        expect.objectContaining({ id: recipient.id }),
      );
    });

    it('queues initial library backfill without legacy share toggles (FL-326)', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);

      const created = await sut.create(factory.auth({ user: owner }), { sharedWithId: recipient.id });

      expect(created).not.toHaveProperty('shareLocation');
      expect(created).not.toHaveProperty('inTimeline');
      await expect(ctx.get(PartnerOriginRepository).getBackfill(owner.id, recipient.id)).resolves.toMatchObject({
        state: 'pending',
      });
      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.PartnerBackfill,
        data: { sharedById: owner.id, sharedWithId: recipient.id },
      });
    });

    it('rejects creating a duplicate partnership', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: recipient.id });

      await expect(sut.create(factory.auth({ user: owner }), { sharedWithId: recipient.id })).rejects.toThrow(
        'Partner already exists',
      );
    });

    it('rejects sharing with a non-existent user id', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { user: owner } = await ctx.newUser();

      await expect(sut.create(factory.auth({ user: owner }), { sharedWithId: newUuid() })).rejects.toThrow(
        'Invalid user',
      );
    });
  });

  describe('search', () => {
    it('lists outgoing partners for SharedBy direction', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: recipient.id });

      await expect(
        sut.search(factory.auth({ user: owner }), { direction: PartnerDirection.SharedBy }),
      ).resolves.toEqual([expect.objectContaining({ id: recipient.id })]);
    });

    it('lists incoming partners for SharedWith direction', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);
      await ctx.newPartner({ sharedById: recipient.id, sharedWithId: owner.id });

      await expect(
        sut.search(factory.auth({ user: owner }), { direction: PartnerDirection.SharedWith }),
      ).resolves.toEqual([expect.objectContaining({ id: recipient.id })]);
    });
  });

  describe('update', () => {
    it('updates settings on an incoming partner relationship', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);
      await ctx.newPartner({ sharedById: recipient.id, sharedWithId: owner.id });

      await expect(sut.update(factory.auth({ user: owner }), recipient.id, {})).resolves.toEqual(
        expect.objectContaining({ id: recipient.id }),
      );
    });

    it('denies updating a partner who shares only with a third user', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);
      const { user: bystander } = await ctx.newUser();
      await ctx.newPartner({ sharedById: recipient.id, sharedWithId: bystander.id });

      await expect(sut.update(factory.auth({ user: owner }), recipient.id, {})).rejects.toThrow(
        'Not found or no partner.update access',
      );
    });
  });

  describe('remove', () => {
    it('deletes an active partnership and removes it from search results', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { owner, recipient } = await createTwoUsers(ctx);
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: recipient.id });

      const auth = factory.auth({ user: owner });
      await expect(sut.remove(auth, recipient.id)).resolves.toBeUndefined();
      await expect(sut.search(auth, { direction: PartnerDirection.SharedBy })).resolves.toEqual([]);
    });

    it('throws when attempting to remove a non-existent partnership', async () => {
      const { sut, ctx } = createPartnerHarness();
      const { user: owner } = await ctx.newUser();

      await expect(sut.remove(factory.auth({ user: owner }), newUuid())).rejects.toThrow('Partner not found');
    });
  });
});
