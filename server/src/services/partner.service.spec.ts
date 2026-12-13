import { BadRequestException } from '@nestjs/common';
import { PushEventType } from 'src/enum.js';
import { PartnerBackfillState } from 'src/repositories/partner-origin.repository.js';
import { PartnerDirection } from 'src/repositories/partner.repository.js';
import { PartnerService } from 'src/services/partner.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { PartnerFactory } from 'test/factories/partner.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { getForPartner } from 'test/mappers.js';
import { ServiceMocks, expectNoSecretsInAccountEvents, newTestService } from 'test/utils.js';

describe(PartnerService.name, () => {
  let sut: PartnerService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PartnerService));
    mocks.partnerOrigin.getBackfill.mockResolvedValue(undefined);
    mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: null });
    mocks.asset.getStatistics.mockResolvedValue({ IMAGE: 0, VIDEO: 0, AUDIO: 0, OTHER: 0 } as never);
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('search', () => {
    it('shows the copy progress of the libraries shared each way (FL-326)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const auth = AuthFactory.create({ id: user1.id });
      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser2)]);
      mocks.partnerOrigin.getBackfill.mockResolvedValue({
        sharedById: user1.id,
        sharedWithId: user2.id,
        state: PartnerBackfillState.Running,
        cursor: null,
        total: 3200,
        done: 1240,
      });

      const [partner] = await sut.search(auth, { direction: PartnerDirection.SharedBy });

      expect(mocks.partnerOrigin.getBackfill).toHaveBeenCalledWith(user1.id, user2.id);
      expect(partner).toMatchObject({ id: user2.id, backfill: { state: 'running', total: 3200, done: 1240 } });
    });

    it('reports no progress for a partnership that was never copied', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser1 = PartnerFactory.from().sharedBy(user2).sharedWith(user1).build();
      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser1)]);

      const [partner] = await sut.search(AuthFactory.create({ id: user1.id }), {
        direction: PartnerDirection.SharedWith,
      });

      expect(mocks.partnerOrigin.getBackfill).toHaveBeenCalledWith(user2.id, user1.id);
      expect(partner.backfill).toBeNull();
    });

    it("should return a list of partners with whom I've shared my library", async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const sharedWithUser1 = PartnerFactory.from().sharedBy(user2).sharedWith(user1).build();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser1), getForPartner(sharedWithUser2)]);

      await expect(sut.search(auth, { direction: PartnerDirection.SharedBy })).resolves.toBeDefined();
      expect(mocks.partner.getAll).toHaveBeenCalledWith(user1.id);
    });

    it('should return a list of partners who have shared their libraries with me', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const sharedWithUser1 = PartnerFactory.from().sharedBy(user2).sharedWith(user1).build();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser1), getForPartner(sharedWithUser2)]);
      await expect(sut.search(auth, { direction: PartnerDirection.SharedWith })).resolves.toBeDefined();
      expect(mocks.partner.getAll).toHaveBeenCalledWith(user1.id);
    });

    it('tells the receiving partner how many copies they hold, in one count (FL-784)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser1 = PartnerFactory.from().sharedBy(user2).sharedWith(user1).build();
      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser1)]);
      mocks.partnerOrigin.countReceivedCopies.mockResolvedValue(new Map([[user2.id, 3461]]));

      const [partner] = await sut.search(AuthFactory.create({ id: user1.id }), {
        direction: PartnerDirection.SharedWith,
        withReceivedCount: true,
      });

      expect(mocks.partnerOrigin.countReceivedCopies).toHaveBeenCalledExactlyOnceWith(user1.id, [user2.id]);
      expect(partner.receivedCount).toBe(3461);
    });

    it('does not count copies unless asked: most screens only list partners (FL-784)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser1 = PartnerFactory.from().sharedBy(user2).sharedWith(user1).build();
      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser1)]);

      const [partner] = await sut.search(AuthFactory.create({ id: user1.id }), {
        direction: PartnerDirection.SharedWith,
      });

      expect(mocks.partnerOrigin.countReceivedCopies).not.toHaveBeenCalled();
      expect(partner).not.toHaveProperty('receivedCount');
    });

    it('says nothing about copies to the partner who shares (FL-784)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.getAll.mockResolvedValue([getForPartner(sharedWithUser2)]);

      const [partner] = await sut.search(AuthFactory.create({ id: user1.id }), {
        direction: PartnerDirection.SharedBy,
        withReceivedCount: true,
      });

      expect(mocks.partnerOrigin.countReceivedCopies).not.toHaveBeenCalled();
      expect(partner).not.toHaveProperty('receivedCount');
    });
  });

  describe('scope counts (FL-784)', () => {
    it('estimates how many items a scope sends and how many of them are Locked, from one count', async () => {
      const auth = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      mocks.partner.countInScope.mockResolvedValue({ count: 3180, locked: 9 });

      await expect(sut.estimateScope(auth, { mode: 'everything' })).resolves.toEqual({ count: 3180, lockedCount: 9 });
      expect(mocks.partner.countInScope).toHaveBeenCalledExactlyOnceWith(auth.user.id, null);
    });

    it('keeps the Locked count from a session that has not entered the PIN', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const auth = AuthFactory.create({ id: user1.id });
      mocks.partner.get.mockResolvedValue(getForPartner(sharedWithUser2));
      mocks.partner.getScope.mockResolvedValue(void 0);
      mocks.partner.countInScope.mockResolvedValue({ count: 3180, locked: 9 });

      await expect(sut.estimateScope(auth, { mode: 'everything' })).resolves.toEqual({ count: 3180 });
      await expect(sut.getScope(auth, user2.id)).resolves.not.toHaveProperty('lockedCount');
      // an API key has no session at all
      await expect(sut.estimateScope({ ...auth, session: undefined }, { mode: 'everything' })).resolves.toEqual({
        count: 3180,
      });
    });

    it('reports the Locked count with the saved scope', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(getForPartner(sharedWithUser2));
      mocks.partner.getScope.mockResolvedValue(void 0);
      mocks.partner.countInScope.mockResolvedValue({ count: 12, locked: 2 });
      const unlocked = AuthFactory.from({ id: user1.id }).session({ hasElevatedPermission: true }).build();

      await expect(sut.getScope(unlocked, user2.id)).resolves.toEqual({
        mode: 'everything',
        sinceDate: null,
        albums: [],
        people: [],
        folders: [],
        count: 12,
        lockedCount: 2,
      });
      expect(mocks.partner.countInScope).toHaveBeenCalledTimes(1);
    });
  });

  describe('changing a scope (FL-784)', () => {
    it.each(['pin', 'locked'] as const)(
      'is refused from a session without the PIN when the account has %s content',
      async (kind) => {
        const user1 = UserFactory.create();
        const user2 = UserFactory.create();
        const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
        mocks.partner.get.mockResolvedValue(getForPartner(sharedWithUser2));
        if (kind === 'pin') {
          mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed', password: null });
        } else {
          mocks.asset.getStatistics.mockResolvedValue({ IMAGE: 1 } as never);
        }

        await expect(
          sut.updateScope(AuthFactory.create({ id: user1.id }), user2.id, { mode: 'everything' }),
        ).rejects.toThrow('Unlock your session');
        expect(mocks.partner.setScope).not.toHaveBeenCalled();
        expect(mocks.partnerOrigin.startBackfill).not.toHaveBeenCalled();
      },
    );

    it('is saved from a session unlocked with the PIN', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const sharedWithUser2 = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const auth = AuthFactory.from({ id: user1.id }).session({ hasElevatedPermission: true }).build();
      mocks.partner.get.mockResolvedValue(getForPartner(sharedWithUser2));
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed', password: null });
      mocks.partner.getScope.mockResolvedValue(void 0);
      mocks.partner.countInScope.mockResolvedValue({ count: 5, locked: 1 });

      await expect(sut.updateScope(auth, user2.id, { mode: 'everything' })).resolves.toMatchObject({
        mode: 'everything',
        count: 5,
        lockedCount: 1,
      });
      expect(mocks.partner.setScope).toHaveBeenCalledWith({ sharedById: user1.id, sharedWithId: user2.id }, null);
    });
  });

  describe('a partnership that starts with a scope (FL-784)', () => {
    const SINCE = { mode: 'chosen', sinceDate: '2020-01-01' } as const;

    it('saves the partner and the scope in one step', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(user2);
      mocks.partner.getScopeLabels.mockResolvedValue({ albums: [], people: [] });
      mocks.partner.createWithScope.mockResolvedValue(getForPartner(partner));

      await expect(
        sut.create(AuthFactory.create({ id: user1.id }), { sharedWithId: user2.id, scope: SINCE }),
      ).resolves.toMatchObject({ scope: { mode: 'chosen', sinceDate: '2020-01-01' } });

      expect(mocks.partner.createWithScope).toHaveBeenCalledExactlyOnceWith(
        { sharedById: user1.id, sharedWithId: user2.id },
        { sinceDate: '2020-01-01', albumIds: [], personIds: [], folders: [] },
      );
      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(mocks.partner.setScope).not.toHaveBeenCalled();
    });

    it('shares nothing when the scope cannot be saved', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(user2);
      mocks.partner.getScopeLabels.mockResolvedValue({ albums: [], people: [] });
      mocks.partner.createWithScope.mockRejectedValue(new Error('scope not saved'));

      await expect(
        sut.create(AuthFactory.create({ id: user1.id }), { sharedWithId: user2.id, scope: SINCE }),
      ).rejects.toThrow('scope not saved');

      // no Everything partnership is left behind, and no copy starts
      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.startBackfill).not.toHaveBeenCalled();
      expect(mocks.accountEvent.create).not.toHaveBeenCalled();
    });
  });

  it.each(['pin', 'locked'] as const)(
    'requires elevation before partner backfill when the account has %s content',
    async (kind) => {
      if (kind === 'pin') mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed', password: null });
      else mocks.asset.getStatistics.mockResolvedValue({ IMAGE: 1 } as never);
      await expect(sut.create(AuthFactory.create(), { sharedWithId: UserFactory.create().id })).rejects.toThrow(
        'Unlock your session',
      );
      expect(mocks.partner.create).not.toHaveBeenCalled();
    },
  );

  describe('create', () => {
    it('refuses to share a library with its own owner', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create({ id: user.id });

      await expect(sut.create(auth, { sharedWithId: user.id })).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('refuses its own owner when the ID is written in upper case', async () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create({ id: user.id });

      await expect(sut.create(auth, { sharedWithId: user.id.toUpperCase() })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.partner.create).not.toHaveBeenCalled();
    });

    it('should create a new partner', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(user2);
      mocks.partner.create.mockResolvedValue(getForPartner(partner));

      await expect(sut.create(auth, { sharedWithId: user2.id })).resolves.toBeDefined();

      expect(mocks.partner.create).toHaveBeenCalledWith({
        sharedById: partner.sharedById,
        sharedWithId: partner.sharedWithId,
      });
      // FL-808: the partner's name only
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: user1.id, action: 'partner-added', subject: user2.name }),
      );
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, [user2.email]);
    });

    it('tells the partner by push that they gained access (FL-228)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(user2);
      mocks.partner.create.mockResolvedValue(getForPartner(partner));

      const auth = AuthFactory.create({ id: user1.id });
      await sut.create(auth, { sharedWithId: user2.id });

      expect(mocks.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.AccessChanged,
          userIds: [user2.id],
          data: { partnerId: user1.id, change: 'partner-added' },
          systemTemplate: { version: 1, key: 'partner-added', args: { senderName: auth.user.name } },
        }),
      );
    });

    it('should throw an error when the partner already exists', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.partner.get.mockResolvedValue(getForPartner(partner));

      await expect(sut.create(auth, { sharedWithId: user2.id })).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.partner.create).not.toHaveBeenCalled();
    });

    it('should throw an error when sharedWithId does not resolve to an existing (non-deleted) user', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(void 0);

      await expect(sut.create(auth, { sharedWithId: user2.id })).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.partner.create).not.toHaveBeenCalled();
    });
  });

  describe('Locked encryption (FL-721 Task 8)', () => {
    const hooks = () =>
      (sut as unknown as { lockedEncryption: Record<'onPartnershipStarted' | 'onPartnershipEnded', unknown> })
        .lockedEncryption as unknown as {
        onPartnershipStarted: (ownerId: string, partnerId: string) => Promise<void>;
        onPartnershipEnded: (ownerId: string, partnerId: string) => Promise<void>;
      };

    it("starting a partnership queues the re-wrap of the owner's encrypted Locked items", async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(user2);
      mocks.partner.create.mockResolvedValue(getForPartner(partner));
      const started = vi.spyOn(hooks(), 'onPartnershipStarted').mockResolvedValue();

      await sut.create(AuthFactory.create({ id: user1.id }), { sharedWithId: user2.id });

      expect(started).toHaveBeenCalledWith(user1.id, user2.id);
    });

    it("ending a partnership removes the partner's entries and grants", async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(getForPartner(partner));
      const ended = vi.spyOn(hooks(), 'onPartnershipEnded').mockResolvedValue();

      await sut.remove(AuthFactory.create({ id: user1.id }), user2.id);

      // after the row is gone, so the re-wrap no longer counts the partner as a recipient
      expect(mocks.legacyContact.removePartnership.mock.invocationCallOrder[0]).toBeLessThan(
        ended.mock.invocationCallOrder[0],
      );
      expect(ended).toHaveBeenCalledWith(user1.id, user2.id);
    });
  });

  describe('child accounts (FL-814)', () => {
    it('refuses to share a child library with someone who is not a guardian', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const other = UserFactory.create();
      mocks.user.isGuardian.mockResolvedValue(false);

      await expect(
        sut.create(AuthFactory.create({ id: child.id, accountKind: 'child' }), { sharedWithId: other.id }),
      ).rejects.toThrow('Child accounts can share their library only with their guardians.');
      expect(mocks.user.isGuardian).toHaveBeenCalledWith(other.id, child.id);
      expect(mocks.partner.create).not.toHaveBeenCalled();
    });

    it('lets a child share with a guardian', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const guardian = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(child).sharedWith(guardian).build();
      mocks.user.isGuardian.mockResolvedValue(true);
      mocks.partner.get.mockResolvedValue(void 0);
      mocks.user.get.mockResolvedValue(guardian);
      mocks.partner.create.mockResolvedValue(getForPartner(partner));

      await expect(
        sut.create(AuthFactory.create({ id: child.id, accountKind: 'child' }), { sharedWithId: guardian.id }),
      ).resolves.toBeDefined();
      expect(mocks.partner.create).toHaveBeenCalledWith({ sharedById: child.id, sharedWithId: guardian.id });
    });

    it('does not let a child stop sharing with a guardian', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const guardian = UserFactory.create();
      mocks.partner.get.mockResolvedValue(
        getForPartner(PartnerFactory.from().sharedBy(child).sharedWith(guardian).build()),
      );
      mocks.user.isGuardian.mockResolvedValue(true);

      await expect(sut.remove(AuthFactory.create({ id: child.id, accountKind: 'child' }), guardian.id)).rejects.toThrow(
        'Sharing with a guardian stays on for a child account.',
      );
      expect(mocks.partner.remove).not.toHaveBeenCalled();
    });

    it('does not let a child narrow what a guardian receives', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const guardian = UserFactory.create();
      mocks.partner.get.mockResolvedValue(
        getForPartner(PartnerFactory.from().sharedBy(child).sharedWith(guardian).build()),
      );
      mocks.user.isGuardian.mockResolvedValue(true);

      await expect(
        sut.updateScope(AuthFactory.create({ id: child.id, accountKind: 'child' }), guardian.id, {
          albumIds: [],
          peopleIds: [],
          tagIds: [],
        } as never),
      ).rejects.toThrow('Sharing with a guardian stays on for a child account.');
      expect(mocks.partner.setScope).not.toHaveBeenCalled();
    });

    it('leaves an adult free to stop sharing', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      mocks.partner.get.mockResolvedValue(
        getForPartner(PartnerFactory.from().sharedBy(user1).sharedWith(user2).build()),
      );

      await sut.remove(AuthFactory.create({ id: user1.id }), user2.id);
      expect(mocks.user.isGuardian).not.toHaveBeenCalled();
      expect(mocks.legacyContact.removePartnership).toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('should remove a partner', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.partner.get.mockResolvedValue(getForPartner(partner));

      await sut.remove(auth, user2.id);

      expect(mocks.legacyContact.removePartnership).toHaveBeenCalledWith(user1.id, user2.id);
      // FL-833: a legacy release behind this partnership is revoked with the row, under the owner lock
      expect(mocks.legacyContact.withOwnerLock).toHaveBeenCalledWith(user1.id, expect.any(Function));
      expect(mocks.legacyContact.revokeReleases).toHaveBeenCalledWith(user1.id, user2.id);
      expect(mocks.legacyContact.revokeReleases.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.legacyContact.removePartnership.mock.invocationCallOrder[0],
      );
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: user1.id, action: 'partner-removed', subject: user2.name }),
      );
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, [user2.email]);
    });

    it('tells both people at once so open pages drop what they loaded (FL-54)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(getForPartner(partner));

      await sut.remove(AuthFactory.create({ id: user1.id }), user2.id);

      const payload = { sharedById: user1.id, sharedWithId: user2.id };
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('PartnerRevokeV1', user2.id, payload);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('PartnerRevokeV1', user1.id, payload);
    });

    it('tells the former partner by push that their access ended (FL-228)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user1).sharedWith(user2).build();
      mocks.partner.get.mockResolvedValue(getForPartner(partner));

      const auth = AuthFactory.create({ id: user1.id });
      await sut.remove(auth, user2.id);

      expect(mocks.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.AccessChanged,
          userIds: [user2.id],
          data: { partnerId: user1.id, change: 'partner-removed' },
          systemTemplate: { version: 1, key: 'partner-removed', args: { senderName: auth.user.name } },
        }),
      );
    });

    it('should throw an error when the partner does not exist', async () => {
      const user2 = UserFactory.create();
      const auth = AuthFactory.create();

      mocks.partner.get.mockResolvedValue(void 0);

      await expect(sut.remove(auth, user2.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.partner.remove).not.toHaveBeenCalled();
      expect(mocks.websocket.clientSend).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should require access', async () => {
      const user2 = UserFactory.create();
      const auth = AuthFactory.create();

      await expect(sut.update(auth, user2.id, {})).rejects.toBeInstanceOf(BadRequestException);
    });

    it('answers the partner without changing anything: a partnership has no settings left (FL-326)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const partner = PartnerFactory.from().sharedBy(user2).sharedWith(user1).build();
      const auth = AuthFactory.create({ id: user1.id });

      mocks.access.partner.checkUpdateAccess.mockResolvedValue(new Set([user2.id]));
      mocks.partner.get.mockResolvedValue(getForPartner(partner));

      const response = await sut.update(auth, user2.id, {});
      expect(response).toEqual(expect.objectContaining({ id: user2.id }));
      expect(response).not.toHaveProperty('inTimeline');
      expect(response).not.toHaveProperty('shareLocation');
    });
  });
});
