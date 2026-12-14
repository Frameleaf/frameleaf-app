import { Kysely, sql } from 'kysely';
import { JobName } from 'src/enum.js';
import { AccountEventRepository } from 'src/repositories/account-event.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LegacyClaimOutcome, LegacyContactRepository } from 'src/repositories/legacy-contact.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { LegacyContactService } from 'src/services/legacy-contact.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-833: the legacy contact tables and the daily release against a real database. */

let defaultDatabase: Kysely<DB>;
const DAY = 24 * 60 * 60 * 1000;

const setup = (db?: Kysely<DB>) => {
  const database = db || defaultDatabase;
  const { ctx, sut } = newMediumService(LegacyContactService, {
    database,
    real: [AssetRepository, PartnerRepository, PartnerOriginRepository, UserRepository],
    mock: [
      AccountEventRepository,
      EventRepository,
      JobRepository,
      LoggingRepository,
      NotificationRepository,
      WebsocketRepository,
    ],
  });
  const legacy = new LegacyContactRepository(database);
  Object.assign(sut, { legacyContactRepository: legacy });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  ctx.getMock(AccountEventRepository).create.mockResolvedValue(void 0 as never);
  ctx
    .getMock(NotificationRepository)
    .create.mockImplementation((value) =>
      Promise.resolve({ id: factory.uuid(), createdAt: new Date(), readAt: null, ...value } as never),
    );
  return { ctx, sut, legacy };
};

/** An owner with an accepted contact, and that contact's claim on the library, which the owner was warned of. */
const withClaim = async (
  { ctx, legacy }: ReturnType<typeof setup>,
  releaseAt: Date,
  warned = true,
): Promise<{ ownerId: string; contactId: string; claimId: string }> => {
  const { user: owner } = await ctx.newUser();
  const { user: contact } = await ctx.newUser();
  await legacy.setContact(owner.id, contact.id, 7);
  await legacy.accept(owner.id, contact.id);
  const claim = await legacy.createClaim({ ownerId: owner.id, contactId: contact.id, releaseAt });
  if (warned) {
    await legacy.markNotified(claim!.id, new Date(), { app: true, round: true });
  }
  return { ownerId: owner.id, contactId: contact.id, claimId: claim!.id };
};

/** How many sessions are waiting on this owner's advisory lock while another session holds it. */
const blockedOnAdvisoryLock = async (database: Kysely<DB>, ownerId: string) => {
  const key = `legacy_contact:${ownerId.toLowerCase()}`;
  const { rows } = await sql<{ count: number }>`
    SELECT count(*)::int AS count FROM pg_locks
    WHERE locktype = 'advisory'
      AND NOT granted
      AND objsubid = 1
      AND classid = ((hashtext(${key})::bigint >> 32) & 4294967295)::oid
      AND objid = (hashtext(${key})::bigint & 4294967295)::oid
      AND cardinality(pg_blocking_pids(pid)) > 0`.execute(database);
  return rows[0].count;
};

/**
 * Waits until the first transaction signals it holds the lock. A failure before then (the transaction or the
 * lock statement rejecting) surfaces here, and so does `first` finishing without ever signalling.
 */
const untilLocked = async (lockTaken: Promise<void>, first: Promise<unknown>) => {
  const signalled = await Promise.race([lockTaken.then(() => true), first.then(() => false)]);
  if (!signalled) {
    throw new Error('the first transaction finished without taking the owner lock');
  }
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(LegacyContactService.name, () => {
  describe('handleLegacyClaimRelease', () => {
    it('after the wait with no refusal, starts a partnership owner to contact and marks the claim released', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));

      await sut.handleLegacyClaimRelease();

      const ids = { sharedById: ownerId, sharedWithId: contactId };
      await expect(ctx.get(PartnerRepository).get(ids)).resolves.toBeDefined();
      await expect(ctx.get(PartnerRepository).getScope(ids)).resolves.toBeUndefined();
      await expect(ctx.get(PartnerOriginRepository).getBackfill(ownerId, contactId)).resolves.toMatchObject({
        state: 'pending',
      });
      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({ name: JobName.PartnerBackfill, data: ids });
      const claim = await legacy.getClaim(claimId);
      expect(claim).toMatchObject({ outcome: LegacyClaimOutcome.Released });
      expect(claim!.decidedAt).not.toBeNull();
      expect(claim!.partnerStartedAt).not.toBeNull();
    });

    it('is idempotent: running again starts nothing new', async () => {
      const services = setup();
      const { ctx, sut } = services;
      const { ownerId, contactId } = await withClaim(services, new Date(Date.now() - DAY));

      await sut.handleLegacyClaimRelease();
      const queue = ctx.getMock(JobRepository).queue;
      const backfills = () =>
        queue.mock.calls.filter(
          ([job]) =>
            job.name === JobName.PartnerBackfill && (job.data as { sharedById: string }).sharedById === ownerId,
        ).length;
      expect(backfills()).toBe(1);

      await sut.handleLegacyClaimRelease();

      expect(backfills()).toBe(1);
      const partners = await ctx.database
        .selectFrom('partner')
        .selectAll()
        .where('sharedById', '=', ownerId)
        .where('sharedWithId', '=', contactId)
        .execute();
      expect(partners).toHaveLength(1);
    });

    it('finishes a release whose partnership was never recorded', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      // a run stopped between marking the claim and starting the partnership
      await legacy.markReleased(claimId);

      await sut.handleLegacyClaimRelease();

      await expect(
        ctx.get(PartnerRepository).get({ sharedById: ownerId, sharedWithId: contactId }),
      ).resolves.toBeDefined();
      expect((await legacy.getClaim(claimId))!.partnerStartedAt).not.toBeNull();
    });

    it('widens an existing scoped partnership to everything', async () => {
      const services = setup();
      const { ctx, sut } = services;
      const { ownerId, contactId } = await withClaim(services, new Date(Date.now() - DAY));
      const ids = { sharedById: ownerId, sharedWithId: contactId };
      await ctx.newPartner(ids);
      await ctx
        .get(PartnerRepository)
        .setScope(ids, { sinceDate: '2020-01-01', albumIds: [], personIds: [], folders: [] });

      await sut.handleLegacyClaimRelease();

      await expect(ctx.get(PartnerRepository).getScope(ids)).resolves.toBeUndefined();
    });

    it('does not release a refused claim, or one still within its wait', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const refused = await withClaim(services, new Date(Date.now() - DAY));
      await legacy.refuse(refused.claimId, refused.ownerId);
      const waiting = await withClaim(services, new Date(Date.now() + 3 * DAY));

      await sut.handleLegacyClaimRelease();

      for (const { ownerId, contactId } of [refused, waiting]) {
        await expect(
          ctx.get(PartnerRepository).get({ sharedById: ownerId, sharedWithId: contactId }),
        ).resolves.toBeUndefined();
      }
      await expect(legacy.getClaim(refused.claimId)).resolves.toMatchObject({ outcome: LegacyClaimOutcome.Refused });
      await expect(legacy.getClaim(waiting.claimId)).resolves.toMatchObject({ outcome: LegacyClaimOutcome.Waiting });
    });

    it('never releases a claim its owner was not warned of: the late warning starts the wait again (FL-1995)', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY), false);
      // the email fails the first night; the next night email is off, so the warning has fully arrived
      const email = vi.spyOn(sut, 'getConfig').mockRejectedValue(new Error('configuration unavailable'));
      const before = Date.now();

      await sut.handleLegacyClaimRelease();

      const failed = (await legacy.getClaim(claimId))!;
      expect(failed).toMatchObject({
        outcome: LegacyClaimOutcome.Waiting,
        appNotifiedAt: expect.any(Date),
        notifiedAt: null,
      });
      expect(new Date(failed.releaseAt).getTime()).toBeGreaterThanOrEqual(before + 7 * DAY);

      email.mockResolvedValue({ notifications: { smtp: { enabled: false } } } as never);
      await sut.handleLegacyClaimRelease();

      const warned = (await legacy.getClaim(claimId))!;
      expect(warned).toMatchObject({ outcome: LegacyClaimOutcome.Waiting, notifiedAt: expect.any(Date) });
      expect(new Date(warned.releaseAt).getTime()).toBeGreaterThanOrEqual(new Date(failed.releaseAt).getTime());
      await expect(
        ctx.get(PartnerRepository).get({ sharedById: ownerId, sharedWithId: contactId }),
      ).resolves.toBeUndefined();
    });

    it('a refusal after release changes nothing', async () => {
      const services = setup();
      const { sut, legacy } = services;
      const { ownerId, claimId } = await withClaim(services, new Date(Date.now() - DAY));

      await sut.handleLegacyClaimRelease();

      await expect(legacy.refuse(claimId, ownerId)).resolves.toBeUndefined();
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({ outcome: LegacyClaimOutcome.Released });
    });
  });

  describe('claims', () => {
    it('keeps one waiting claim per owner', async () => {
      const services = setup();
      const { legacy } = services;
      const { ownerId, contactId } = await withClaim(services, new Date(Date.now() + DAY));

      await expect(legacy.createClaim({ ownerId, contactId, releaseAt: new Date() })).resolves.toBeUndefined();
    });

    it('changing the contact cancels a waiting claim, and the new contact must accept', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, claimId } = await withClaim(services, new Date(Date.now() + DAY));
      const { user: other } = await ctx.newUser();
      const auth = factory.auth({ user: { id: ownerId }, session: { hasElevatedPermission: true } });

      const result = await sut.set(auth, { contactId: other.id, waitDays: 30 });

      expect(result).toMatchObject({ contact: { id: other.id }, waitDays: 30, acceptedAt: null, claim: null });
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({ outcome: LegacyClaimOutcome.Cancelled });
    });

    it('removing the contact cancels a waiting claim', async () => {
      const services = setup();
      const { sut, legacy } = services;
      const { ownerId, claimId } = await withClaim(services, new Date(Date.now() + DAY));
      const auth = factory.auth({ user: { id: ownerId }, session: { hasElevatedPermission: true } });

      await sut.remove(auth);

      await expect(legacy.getContact(ownerId)).resolves.toBeUndefined();
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({ outcome: LegacyClaimOutcome.Cancelled });
    });
  });

  describe('the sealed Locked key wrap (wrap at naming)', () => {
    const wrap = Buffer.from('sealed');

    it('is stored only for the accepted contact, and handed over only once their claim is released', async () => {
      const services = setup();
      const { ctx, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const { user: stranger } = await ctx.newUser();

      await legacy.setLockedKeyWrap(ownerId, stranger.id, wrap, 'owner-key');
      expect((await legacy.getContact(ownerId))!.lockedKeyWrap).toBeNull();
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
      expect((await legacy.getContact(ownerId))!.lockedKeyWrap).toEqual(wrap);

      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([]);
      // the release takes the wrap onto the claim; it is handed over only while the partnership exists
      await legacy.markReleased(claimId);
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        lockedKeyWrap: wrap,
        lockedKeyWrapOwnerKey: 'owner-key',
      });
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([]);
      await expect(legacy.getReleasedWrap(ownerId, contactId)).resolves.toBeUndefined();
      await ctx.newPartner({ sharedById: ownerId, sharedWithId: contactId });
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([ownerId]);
      await expect(legacy.getReleasedWrap(ownerId, contactId)).resolves.toEqual({
        lockedKeyWrap: wrap,
        ownerKey: 'owner-key',
      });
    });

    it('a released claim keeps its wrap when the contact is replaced or removed; revoking it deletes it for good', async () => {
      const services = setup();
      const { ctx, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const { user: other } = await ctx.newUser();
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
      await legacy.markReleased(claimId);
      await ctx.newPartner({ sharedById: ownerId, sharedWithId: contactId });

      await legacy.setContact(ownerId, other.id, 7);
      await legacy.removeContact(ownerId);
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([ownerId]);
      // a later owner unlock can still wrap for the released contact (a new key pair, say)
      await expect(legacy.getReleasedClaims(ownerId)).resolves.toMatchObject([{ contactId }]);
      await legacy.setLockedKeyWrap(ownerId, contactId, Buffer.from('again'), 'owner-key-2');
      await expect(legacy.getReleasedWrap(ownerId, contactId)).resolves.toEqual({
        lockedKeyWrap: Buffer.from('again'),
        ownerKey: 'owner-key-2',
      });

      await legacy.revokeReleases(ownerId, contactId);
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        lockedKeyWrap: null,
        revokedAt: expect.any(Date),
      });
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([]);
      await expect(legacy.getReleasedWrap(ownerId, contactId)).resolves.toBeUndefined();
      // the partnership still exists here, yet a revoked claim takes no new wrap and is no wrap target
      await expect(legacy.getReleasedClaims(ownerId)).resolves.toEqual([]);
      await legacy.setLockedKeyWrap(ownerId, contactId, Buffer.from('revived'), 'owner-key-3');
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({ lockedKeyWrap: null });
    });

    it('removing the partnership revokes the release: an interrupted release never recreates it, and an ordinary partner added later revives nothing', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const ids = { sharedById: ownerId, sharedWithId: contactId };
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
      // a run stopped after creating the partnership, before recording it
      await legacy.markReleased(claimId);
      await ctx.newPartner(ids);

      // the owner removes the partnership, as PartnerService.remove does: revoke under the lock, then the row
      await legacy.withOwnerLock(ownerId, (locked) => locked.revokeReleases(ownerId, contactId));
      await ctx.get(PartnerRepository).remove(ids);
      await expect(legacy.getDueReleases(new Date())).resolves.not.toContainEqual(
        expect.objectContaining({ id: claimId }),
      );

      await sut.handleLegacyClaimRelease();
      await expect(ctx.get(PartnerRepository).get(ids)).resolves.toBeUndefined();
      expect((await legacy.getClaim(claimId))!.partnerStartedAt).toBeNull();

      // a later ordinary partnership: still no handover target, nothing to open
      await ctx.newPartner(ids);
      await expect(legacy.getReleasedClaims(ownerId)).resolves.toEqual([]);
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([]);
    });

    it('a release that fails after creating its partnership stays released, so removing the partnership revokes it for good', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const ids = { sharedById: ownerId, sharedWithId: contactId };
      // the backfill fails after the partnership was created
      const startBackfill = vi
        .spyOn(ctx.get(PartnerOriginRepository), 'startBackfill')
        .mockRejectedValueOnce(new Error('backfill failed'));

      await sut.handleLegacyClaimRelease();
      expect(startBackfill).toHaveBeenCalled();
      await expect(ctx.get(PartnerRepository).get(ids)).resolves.toBeDefined();
      // the release was committed before the partnership started, so it is there to revoke
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        outcome: LegacyClaimOutcome.Released,
        partnerStartedAt: null,
      });

      await legacy.withOwnerLock(ownerId, (locked) => locked.revokeReleases(ownerId, contactId));
      await ctx.get(PartnerRepository).remove(ids);
      await sut.handleLegacyClaimRelease();

      await expect(ctx.get(PartnerRepository).get(ids)).resolves.toBeUndefined();
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        revokedAt: expect.any(Date),
        partnerStartedAt: null,
      });
    });

    it('dropping the designation mid-release revokes it: the retry creates no partnership', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const auth = factory.auth({ user: { id: ownerId }, session: { hasElevatedPermission: true } });
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
      // a run stopped after committing the release, before its partnership was recorded
      await legacy.markReleased(claimId);

      await sut.remove(auth);
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        revokedAt: expect.any(Date),
        lockedKeyWrap: null,
        lockedKeyWrapOwnerKey: null,
      });

      await sut.handleLegacyClaimRelease();
      await expect(
        ctx.get(PartnerRepository).get({ sharedById: ownerId, sharedWithId: contactId }),
      ).resolves.toBeUndefined();
      expect((await legacy.getClaim(claimId))!.partnerStartedAt).toBeNull();
    });

    it('dropping the designation after a completed release leaves the partnership and its handover', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const auth = factory.auth({ user: { id: ownerId }, session: { hasElevatedPermission: true } });
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
      await sut.handleLegacyClaimRelease();
      expect((await legacy.getClaim(claimId))!.partnerStartedAt).not.toBeNull();

      await sut.remove(auth);

      await expect(
        ctx.get(PartnerRepository).get({ sharedById: ownerId, sharedWithId: contactId }),
      ).resolves.toBeDefined();
      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({ revokedAt: null, lockedKeyWrap: wrap });
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([ownerId]);
    });

    it('an owner unlock during a release waits for it, so the wrap reaches the claim', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      // pause the release after it reconciled the claim's wrap, before its transaction commits
      let paused!: () => void;
      const reached = new Promise<void>((resolve) => (paused = resolve));
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      const reconcile = LegacyContactRepository.prototype.reconcileClaimWrap;
      const spy = vi.spyOn(LegacyContactRepository.prototype, 'reconcileClaimWrap').mockImplementation(async function (
        this: LegacyContactRepository,
        id: string,
      ) {
        await reconcile.call(this, id);
        paused();
        await gate;
      });

      const releasing = sut.handleLegacyClaimRelease();
      let wrapping: Promise<void> | undefined;
      try {
        // a release that ends (or fails) before the pause point fails the test here, and cleanup still runs
        const first = await Promise.race([
          reached.then(() => 'paused' as const),
          releasing.catch(() => {}).then(() => 'finished' as const),
        ]);
        expect(first, 'the release finished before reconciling the wrap').toBe('paused');
        // the owner unlocks now: the wrap write waits on the owner lock instead of missing the claim
        wrapping = legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
        await vi.waitFor(async () => expect(await blockedOnAdvisoryLock(ctx.database, ownerId)).toBeGreaterThan(0));
      } finally {
        spy.mockRestore();
        resume();
        await Promise.allSettled([releasing, wrapping]);
      }

      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        outcome: LegacyClaimOutcome.Released,
        lockedKeyWrap: wrap,
        lockedKeyWrapOwnerKey: 'owner-key',
        partnerStartedAt: expect.any(Date),
      });
    });

    it('a wrap made between the release and its partnership reaches the claim before the release is recorded', async () => {
      const services = setup();
      const { sut, legacy } = services;
      const { ownerId, contactId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      // released with no wrap yet; the owner's unlock then wraps before the partnership exists
      await legacy.markReleased(claimId);
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');
      expect((await legacy.getClaim(claimId))!.lockedKeyWrap).toBeNull();

      await sut.handleLegacyClaimRelease();

      await expect(legacy.getClaim(claimId)).resolves.toMatchObject({
        lockedKeyWrap: wrap,
        lockedKeyWrapOwnerKey: 'owner-key',
        partnerStartedAt: expect.any(Date),
      });
      await expect(legacy.getReleasedWrapOwners(contactId)).resolves.toEqual([ownerId]);
    });

    it('a claim is not released once its contact is no longer the accepted one', async () => {
      const services = setup();
      const { ctx, legacy } = services;
      const { ownerId, claimId } = await withClaim(services, new Date(Date.now() - DAY));
      const { user: other } = await ctx.newUser();
      // as if the contact changed without the claim being cancelled (the owner lock prevents this in the service)
      await legacy.setContact(ownerId, other.id, 7);

      await expect(legacy.markReleased(claimId)).resolves.toBeUndefined();
    });

    it('claims and contact changes for one owner take turns under the owner lock', async () => {
      const services = setup();
      const { legacy } = services;
      const { ownerId } = await withClaim(services, new Date(Date.now() + DAY));
      const order: string[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));

      const first = legacy.withOwnerLock(ownerId, async () => {
        locked();
        order.push('first');
        await held;
        order.push('first done');
      });
      let second: Promise<void> | undefined;
      try {
        // the second starts only once the first holds the lock, and must be seen waiting on it
        await untilLocked(lockTaken, first);
        second = legacy.withOwnerLock(ownerId, () => {
          order.push('second');
          return Promise.resolve();
        });
        await vi.waitFor(async () =>
          expect(await blockedOnAdvisoryLock(services.ctx.database, ownerId)).toBeGreaterThan(0),
        );
        expect(order).toEqual(['first']);
      } finally {
        release();
        await Promise.allSettled([first, second]);
      }
      await Promise.all([first, second]);

      expect(order).toEqual(['first', 'first done', 'second']);
    });

    it('locks an owner who has no contact yet: a second set() waits for the first', async () => {
      const services = setup();
      const { ctx, sut, legacy } = services;
      const { user: owner } = await ctx.newUser();
      const { user: contact } = await ctx.newUser();
      const auth = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));

      // a first transaction takes the owner's lock and holds it, before any legacy_contact row exists
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const first = legacy.withOwnerLock(owner.id, async () => {
        locked();
        await held;
      });
      let second: Promise<unknown> | undefined;
      let secondDone = false;
      try {
        await untilLocked(lockTaken, first);
        await expect(legacy.getContact(owner.id)).resolves.toBeUndefined();

        second = sut.set(auth, { contactId: contact.id, waitDays: 30 }).then((result) => {
          secondDone = true;
          return result;
        });
        // the second set() is blocked on the owner's advisory lock (it would insert at once without the lock)
        await vi.waitFor(async () => expect(await blockedOnAdvisoryLock(ctx.database, owner.id)).toBeGreaterThan(0));
        expect(secondDone).toBe(false);
        await expect(legacy.getContact(owner.id)).resolves.toBeUndefined();
      } finally {
        // a failed check never leaves either transaction open, whether or not the second one started
        release();
        await Promise.allSettled([first, second]);
      }
      await expect(second).resolves.toMatchObject({ contact: { id: contact.id }, waitDays: 30 });
      await expect(legacy.getContact(owner.id)).resolves.toMatchObject({ waitDays: 30 });
    });

    it('is kept when only the wait changes, deleted when the owner names someone else or removes the contact', async () => {
      const services = setup();
      const { ctx, legacy } = services;
      const { ownerId, contactId } = await withClaim(services, new Date(Date.now() + DAY));
      const { user: other } = await ctx.newUser();
      await legacy.setLockedKeyWrap(ownerId, contactId, wrap, 'owner-key');

      await legacy.setContact(ownerId, contactId, 30);
      await expect(legacy.getContact(ownerId)).resolves.toMatchObject({
        lockedKeyWrap: wrap,
        lockedKeyWrapOwnerKey: 'owner-key',
      });

      await legacy.setContact(ownerId, other.id, 30);
      await expect(legacy.getContact(ownerId)).resolves.toMatchObject({
        contactId: other.id,
        lockedKeyWrap: null,
        lockedKeyWrapOwnerKey: null,
      });

      await legacy.accept(ownerId, other.id);
      await legacy.setLockedKeyWrap(ownerId, other.id, wrap, 'owner-key');
      // the wrap lives on the contact row, which removing deletes
      await expect(legacy.removeContact(ownerId)).resolves.toMatchObject({ lockedKeyWrap: wrap });
      await expect(legacy.getContact(ownerId)).resolves.toBeUndefined();
    });
  });
});
