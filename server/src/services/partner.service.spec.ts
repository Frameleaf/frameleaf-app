import * as nestCommon from '@nestjs/common';
import { JobName, PushEventType } from 'src/enum.js';
import { CopyCleanupState, PartnerBackfillState } from 'src/repositories/partner-origin.repository.js';
import * as partnerRepoMod from 'src/repositories/partner.repository.js';
import { PartnerService } from 'src/services/partner.service.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as partnerFactoryMod from 'test/factories/partner.factory.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import * as mappersMod from 'test/mappers.js';
import { ServiceMocks, expectNoSecretsInAccountEvents, newTestService } from 'test/utils.js';

const { BadRequestException, ForbiddenException } = nestCommon;
const { PartnerDirection } = partnerRepoMod;
const { AuthFactory } = authFactoryMod;
const { PartnerFactory } = partnerFactoryMod;
const { UserFactory } = userFactoryMod;
const { getForPartner } = mappersMod;

const buildUserPair = () => {
  const owner = UserFactory.create();
  const peer = UserFactory.create();
  const outbound = PartnerFactory.from().sharedBy(owner).sharedWith(peer).build();
  const inbound = PartnerFactory.from().sharedBy(peer).sharedWith(owner).build();
  return { owner, peer, outbound, inbound };
};

describe('PartnerService', suiteBlock_1);
function suiteBlock_1() {
  let service: PartnerService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(PartnerService);
    service = harness.sut;
    deps = harness.mocks;
    deps.partnerOrigin.getBackfill.mockResolvedValue(undefined);
    deps.user.getForPinCode.mockResolvedValue({ pinCode: null, password: null });
    deps.asset.getStatistics.mockResolvedValue({ IMAGE: 0, VIDEO: 0, AUDIO: 0, OTHER: 0 } as never);
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }

  describe('listing partners', suiteBlock_3);
  function suiteBlock_3() {
    it('attaches backfill copy progress for shared libraries (FL-326)', async () => {
      const { owner, peer, outbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.getAll.mockResolvedValue([getForPartner(outbound)]);
      deps.partnerOrigin.getBackfill.mockResolvedValue({
        sharedById: owner.id,
        sharedWithId: peer.id,
        state: PartnerBackfillState.Running,
        cursor: null,
        total: 3200,
        done: 1240,
        version: 'v1',
      });

      const [entry] = await service.search(caller, { direction: PartnerDirection.SharedBy });

      expect(deps.partnerOrigin.getBackfill).toHaveBeenCalledWith(owner.id, peer.id);
      expect(entry).toMatchObject({ id: peer.id, backfill: { state: 'running', total: 3200, done: 1240 } });
    });

    it('counts what a finished partnership copied as the partner counts it, Locked items included (FL-2317)', async () => {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.getAll.mockResolvedValue([getForPartner(outbound)]);
      // The first copy walked 80 items; one more was shared and Locked since.
      deps.partnerOrigin.getBackfill.mockResolvedValue({
        sharedById: owner.id,
        sharedWithId: peer.id,
        state: PartnerBackfillState.Done,
        cursor: null,
        total: 80,
        done: 80,
        version: 'v1',
      });
      deps.partnerOrigin.countSharedItems.mockResolvedValue(81);

      const [entry] = await service.search(AuthFactory.create({ id: owner.id }), {
        direction: PartnerDirection.SharedBy,
      });

      expect(deps.partnerOrigin.countSharedItems).toHaveBeenCalledExactlyOnceWith(owner.id, peer.id);
      expect(entry.backfill).toEqual({ state: 'done', total: 81, done: 81 });
    });

    it('returns null backfill when no copy has been started', specCase_4);
    async function specCase_4() {
      const { owner, peer, inbound } = buildUserPair();
      deps.partner.getAll.mockResolvedValue([getForPartner(inbound)]);

      const [entry] = await service.search(AuthFactory.create({ id: owner.id }), {
        direction: PartnerDirection.SharedWith,
      });

      expect(deps.partnerOrigin.getBackfill).toHaveBeenCalledWith(peer.id, owner.id);
      expect(entry.backfill).toBeNull();
    }
    it.each([
      { label: 'partners shared by the caller', direction: PartnerDirection.SharedBy },
      { label: 'partners sharing with the caller', direction: PartnerDirection.SharedWith },
    ])('lists $label', async ({ direction }) => {
      const { owner, outbound, inbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.getAll.mockResolvedValue([getForPartner(inbound), getForPartner(outbound)]);
      await expect(service.search(caller, { direction })).resolves.toBeDefined();
      expect(deps.partner.getAll).toHaveBeenCalledWith(owner.id);
    });
    it('includes received copy count when requested for SharedWith (FL-784)', specCase_1);
    async function specCase_1() {
      const { owner, peer, inbound } = buildUserPair();
      deps.partner.getAll.mockResolvedValue([getForPartner(inbound)]);
      deps.partnerOrigin.countReceivedCopies.mockResolvedValue(new Map([[peer.id, 3461]]));
      const [entry] = await service.search(AuthFactory.create({ id: owner.id }), {
        direction: PartnerDirection.SharedWith,
        withReceivedCount: true,
      });

      expect(deps.partnerOrigin.countReceivedCopies).toHaveBeenCalledExactlyOnceWith(owner.id, [peer.id]);
      expect(entry.receivedCount).toBe(3461);
    }

    it('omits received copy counts unless withReceivedCount is enabled (FL-784)', async () => {
      const { owner, inbound } = buildUserPair();
      deps.partner.getAll.mockResolvedValue([getForPartner(inbound)]);

      const [entry] = await service.search(AuthFactory.create({ id: owner.id }), {
        direction: PartnerDirection.SharedWith,
      });

      expect(deps.partnerOrigin.countReceivedCopies).not.toHaveBeenCalled();
      expect(entry).not.toHaveProperty('receivedCount');
    });

    it('never counts received copies for outbound SharedBy listings (FL-784)', async () => {
      const { owner, outbound } = buildUserPair();
      deps.partner.getAll.mockResolvedValue([getForPartner(outbound)]);

      const [entry] = await service.search(AuthFactory.create({ id: owner.id }), {
        direction: PartnerDirection.SharedBy,
        withReceivedCount: true,
      });

      expect(deps.partnerOrigin.countReceivedCopies).not.toHaveBeenCalled();
      expect(entry).not.toHaveProperty('receivedCount');
    });

    it('shows visible scope labels while omitting hidden/deleted entries and raw server folder paths on SharedWith search', async () => {
      const { owner, inbound } = buildUserPair();
      deps.partner.getAll.mockResolvedValue([getForPartner(inbound)]);
      deps.partner.getScope.mockResolvedValue({
        sinceDate: '2025-01-01',
        albumIds: ['album-shared', 'album-deleted'],
        personIds: ['person-visible', 'person-hidden'],
        folders: ['/mnt/private/secret'],
      });
      deps.partner.getScopeLabels.mockResolvedValue({
        albums: [{ id: 'album-shared', name: 'Summer' }],
        people: [{ id: 'person-visible', name: 'Alex' }],
      });

      const [entry] = await service.search(AuthFactory.create({ id: owner.id }), {
        direction: PartnerDirection.SharedWith,
      });

      expect(entry.scope).toEqual({
        mode: 'chosen',
        sinceDate: '2025-01-01',
        albums: [{ id: 'album-shared', name: 'Summer' }],
        people: [{ id: 'person-visible', name: 'Alex' }],
        folders: [],
      });
    });
  }

  describe('scope estimation and retrieval (FL-784)', () => {
    it('returns both total and locked counts for an elevated session', async () => {
      const elevated = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      deps.partner.countInScope.mockResolvedValue({ count: 3180, locked: 9 });

      await expect(service.estimateScope(elevated, { mode: 'everything' })).resolves.toEqual({
        count: 3180,
        lockedCount: 9,
      });
      expect(deps.partner.countInScope).toHaveBeenCalledExactlyOnceWith(elevated.user.id, null);
    });

    it('withholds lockedCount for non-elevated sessions and API keys', async () => {
      const { owner, peer, outbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      deps.partner.getScope.mockResolvedValue(undefined);
      deps.partner.countInScope.mockResolvedValue({ count: 3180, locked: 9 });

      await expect(service.estimateScope(caller, { mode: 'everything' })).resolves.toEqual({ count: 3180 });
      await expect(service.getScope(caller, peer.id)).resolves.not.toHaveProperty('lockedCount');
      await expect(service.estimateScope({ ...caller, session: undefined }, { mode: 'everything' })).resolves.toEqual({
        count: 3180,
      });
    });

    it('includes lockedCount on getScope for an unlocked session', async () => {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      deps.partner.getScope.mockResolvedValue(undefined);
      deps.partner.countInScope.mockResolvedValue({ count: 12, locked: 2 });
      const unlocked = AuthFactory.from({ id: owner.id }).session({ hasElevatedPermission: true }).build();

      await expect(service.getScope(unlocked, peer.id)).resolves.toEqual({
        mode: 'everything',
        sinceDate: null,
        albums: [],
        people: [],
        folders: [],
        count: 12,
        lockedCount: 2,
      });
      expect(deps.partner.countInScope).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateScope elevation checks (FL-784)', () => {
    it.each(['pin', 'locked'] as const)(
      'rejects scope edits without PIN unlock when the account has %s content',
      async (protectionKind) => {
        const { owner, peer, outbound } = buildUserPair();
        deps.partner.get.mockResolvedValue(getForPartner(outbound));
        if (protectionKind === 'pin') {
          deps.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed', password: null });
        } else {
          deps.asset.getStatistics.mockResolvedValue({ IMAGE: 1 } as never);
        }

        await expect(
          service.updateScope(AuthFactory.create({ id: owner.id }), peer.id, { mode: 'everything' }),
        ).rejects.toThrow('Unlock your session');
        expect(deps.partner.setScope).not.toHaveBeenCalled();
        expect(deps.partnerOrigin.startBackfill).not.toHaveBeenCalled();
      },
    );

    it('persists scope updates from an elevated session', async () => {
      const { owner, peer, outbound } = buildUserPair();
      const elevated = AuthFactory.from({ id: owner.id }).session({ hasElevatedPermission: true }).build();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      deps.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed', password: null });
      deps.partner.getScope.mockResolvedValue(undefined);
      deps.partner.countInScope.mockResolvedValue({ count: 5, locked: 1 });

      await expect(service.updateScope(elevated, peer.id, { mode: 'everything' })).resolves.toMatchObject({
        mode: 'everything',
        count: 5,
        lockedCount: 1,
      });
      expect(deps.partner.setScope).toHaveBeenCalledWith({ sharedById: owner.id, sharedWithId: peer.id }, null);
    });
  });

  describe('creating a scoped partnership (FL-784)', suiteBlock_5);
  function suiteBlock_5() {
    const chosenScope = { mode: 'chosen', sinceDate: '2020-01-01' } as const;

    it('atomically creates the partnership and its scope', async () => {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(peer);
      deps.partner.getScopeLabels.mockResolvedValue({ albums: [], people: [] });
      deps.partner.createWithScope.mockResolvedValue(getForPartner(outbound));

      await expect(
        service.create(AuthFactory.create({ id: owner.id }), { sharedWithId: peer.id, scope: chosenScope }),
      ).resolves.toMatchObject({ scope: { mode: 'chosen', sinceDate: '2020-01-01' } });

      expect(deps.partner.createWithScope).toHaveBeenCalledExactlyOnceWith(
        { sharedById: owner.id, sharedWithId: peer.id },
        { sinceDate: '2020-01-01', albumIds: [], personIds: [], folders: [] },
      );
      expect(deps.partner.create).not.toHaveBeenCalled();
      expect(deps.partner.setScope).not.toHaveBeenCalled();
    });

    it('leaves no partnership or backfill when saving the scope fails', async () => {
      const { owner, peer } = buildUserPair();
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(peer);
      deps.partner.getScopeLabels.mockResolvedValue({ albums: [], people: [] });
      deps.partner.createWithScope.mockRejectedValue(new Error('scope not saved'));

      await expect(
        service.create(AuthFactory.create({ id: owner.id }), { sharedWithId: peer.id, scope: chosenScope }),
      ).rejects.toThrow('scope not saved');

      expect(deps.partner.create).not.toHaveBeenCalled();
      expect(deps.partnerOrigin.startBackfill).not.toHaveBeenCalled();
      expect(deps.accountEvent.create).not.toHaveBeenCalled();
    });
  }
  describe('creating partnerships', suiteBlock_6);
  function suiteBlock_6() {
    it.each(['pin', 'locked'] as const)(
      'requires elevated session before creating a partnership when account has %s content',
      async (protectionKind) => {
        if (protectionKind === 'pin') {
          deps.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed', password: null });
        } else {
          deps.asset.getStatistics.mockResolvedValue({ IMAGE: 1 } as never);
        }
        await expect(service.create(AuthFactory.create(), { sharedWithId: UserFactory.create().id })).rejects.toThrow(
          'Unlock your session',
        );
        expect(deps.partner.create).not.toHaveBeenCalled();
      },
    );

    it('rejects sharing with the caller own user id', async () => {
      const self = UserFactory.create();
      const caller = AuthFactory.create({ id: self.id });

      await expect(service.create(caller, { sharedWithId: self.id })).rejects.toBeInstanceOf(BadRequestException);

      expect(deps.partner.create).not.toHaveBeenCalled();
      expect(deps.job.queue).not.toHaveBeenCalled();
    });

    it('rejects sharing with the caller own user id regardless of letter case', async () => {
      const self = UserFactory.create();
      const caller = AuthFactory.create({ id: self.id });

      await expect(service.create(caller, { sharedWithId: self.id.toUpperCase() })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(deps.partner.create).not.toHaveBeenCalled();
    });

    it('creates a partnership and records an activity entry containing only the partner name', specCase_7);
    async function specCase_7() {
      const { owner, peer, outbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(peer);
      deps.partner.create.mockResolvedValue(getForPartner(outbound));
      await expect(service.create(caller, { sharedWithId: peer.id })).resolves.toBeDefined();
      const expectedLink = { sharedById: outbound.sharedById, sharedWithId: outbound.sharedWithId };
      expect(deps.partner.create).toHaveBeenCalledWith(expectedLink);
      expect(deps.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: owner.id, action: 'partner-added', subject: peer.name }),
      );
      expectNoSecretsInAccountEvents(deps.accountEvent.create, [peer.email]);
    }
    it('emits an AccessChanged push notification to the newly added partner (FL-228)', async () => {
      const { owner, peer, outbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(peer);
      deps.partner.create.mockResolvedValue(getForPartner(outbound));

      await service.create(caller, { sharedWithId: peer.id });

      expect(deps.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.AccessChanged,
          userIds: [peer.id],
          data: { partnerId: owner.id, change: 'partner-added' },
          systemTemplate: { version: 1, key: 'partner-added', args: { senderName: caller.user.name } },
        }),
      );
    });

    it('rejects creating a duplicate partnership', specCase_8);
    async function specCase_8() {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      await expect(
        service.create(AuthFactory.create({ id: owner.id }), { sharedWithId: peer.id }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.partner.create).not.toHaveBeenCalled();
    }
    it('rejects when sharedWithId does not match an active user', specCase_9);
    async function specCase_9() {
      const { owner, peer } = buildUserPair();
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(undefined);
      await expect(
        service.create(AuthFactory.create({ id: owner.id }), { sharedWithId: peer.id }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.partner.create).not.toHaveBeenCalled();
    }
  }

  describe('Locked encryption lifecycle hooks (FL-721)', () => {
    const getEncryptionHooks = () =>
      (service as unknown as { lockedEncryption: Record<'onPartnershipStarted' | 'onPartnershipEnded', unknown> })
        .lockedEncryption as unknown as {
        onPartnershipStarted: (ownerId: string, partnerId: string) => Promise<void>;
        onPartnershipEnded: (ownerId: string, partnerId: string) => Promise<void>;
      };

    it('invokes onPartnershipStarted when a partnership begins', async () => {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(peer);
      deps.partner.create.mockResolvedValue(getForPartner(outbound));
      const startedSpy = vi.spyOn(getEncryptionHooks(), 'onPartnershipStarted').mockResolvedValue();

      await service.create(AuthFactory.create({ id: owner.id }), { sharedWithId: peer.id });

      expect(startedSpy).toHaveBeenCalledWith(owner.id, peer.id);
    });

    it('invokes onPartnershipEnded after removing the partnership row', async () => {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      const endedSpy = vi.spyOn(getEncryptionHooks(), 'onPartnershipEnded').mockResolvedValue();

      await service.remove(AuthFactory.create({ id: owner.id }), peer.id);

      expect(deps.legacyContact.removePartnership.mock.invocationCallOrder[0]).toBeLessThan(
        endedSpy.mock.invocationCallOrder[0],
      );
      expect(endedSpy).toHaveBeenCalledWith(owner.id, peer.id);
    });
  });

  describe('child account guardrails (FL-814)', () => {
    it('forbids a child account from sharing with a non-guardian', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const stranger = UserFactory.create();
      deps.user.isGuardian.mockResolvedValue(false);

      await expect(
        service.create(AuthFactory.create({ id: child.id, accountKind: 'child' }), { sharedWithId: stranger.id }),
      ).rejects.toThrow('Child accounts can share their library only with their guardians.');

      expect(deps.user.isGuardian).toHaveBeenCalledWith(stranger.id, child.id);
      expect(deps.partner.create).not.toHaveBeenCalled();
    });

    it('permits a child account to share with a guardian', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const guardian = UserFactory.create();
      const relation = PartnerFactory.from().sharedBy(child).sharedWith(guardian).build();
      deps.user.isGuardian.mockResolvedValue(true);
      deps.partner.get.mockResolvedValue(undefined);
      deps.user.get.mockResolvedValue(guardian);
      deps.partner.create.mockResolvedValue(getForPartner(relation));

      await expect(
        service.create(AuthFactory.create({ id: child.id, accountKind: 'child' }), { sharedWithId: guardian.id }),
      ).resolves.toBeDefined();
      expect(deps.partner.create).toHaveBeenCalledWith({ sharedById: child.id, sharedWithId: guardian.id });
    });

    it('prevents a child account from removing a guardian partnership', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const guardian = UserFactory.create();
      deps.partner.get.mockResolvedValue(
        getForPartner(PartnerFactory.from().sharedBy(child).sharedWith(guardian).build()),
      );
      deps.user.isGuardian.mockResolvedValue(true);

      await expect(
        service.remove(AuthFactory.create({ id: child.id, accountKind: 'child' }), guardian.id),
      ).rejects.toThrow('Sharing with a guardian stays on for a child account.');
      expect(deps.partner.remove).not.toHaveBeenCalled();
    });

    it('prevents a child account from restricting a guardian scope', async () => {
      const child = UserFactory.create({ accountKind: 'child' });
      const guardian = UserFactory.create();
      deps.partner.get.mockResolvedValue(
        getForPartner(PartnerFactory.from().sharedBy(child).sharedWith(guardian).build()),
      );
      deps.user.isGuardian.mockResolvedValue(true);

      await expect(
        service.updateScope(AuthFactory.create({ id: child.id, accountKind: 'child' }), guardian.id, {
          albumIds: [],
          peopleIds: [],
          tagIds: [],
        } as never),
      ).rejects.toThrow('Sharing with a guardian stays on for a child account.');
      expect(deps.partner.setScope).not.toHaveBeenCalled();
    });

    it('allows adult accounts to remove partnerships without guardian checks', async () => {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));

      await service.remove(AuthFactory.create({ id: owner.id }), peer.id);

      expect(deps.user.isGuardian).not.toHaveBeenCalled();
      expect(deps.legacyContact.removePartnership).toHaveBeenCalled();
    });
  });

  describe('removing partnerships', suiteBlock_10);
  function suiteBlock_10() {
    it('revokes legacy releases under owner lock, removes partnership, and logs activity', specCase_11);
    async function specCase_11() {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      await service.remove(AuthFactory.create({ id: owner.id }), peer.id);
      expect(deps.legacyContact.removePartnership).toHaveBeenCalledWith(owner.id, peer.id);
      expect(deps.legacyContact.withOwnerLock).toHaveBeenCalledWith(owner.id, expect.any(Function));
      expect(deps.legacyContact.revokeReleases).toHaveBeenCalledWith(owner.id, peer.id);
      expect(deps.legacyContact.revokeReleases.mock.invocationCallOrder[0]).toBeLessThan(
        deps.legacyContact.removePartnership.mock.invocationCallOrder[0],
      );
      expect(deps.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: owner.id, action: 'partner-removed', subject: peer.name }),
      );
      expectNoSecretsInAccountEvents(deps.accountEvent.create, [peer.email]);
    }
    it('notifies both accounts over websocket with PartnerRevokeV1 (FL-54)', specCase_3);
    async function specCase_3() {
      const { owner, peer, outbound } = buildUserPair();
      deps.partner.get.mockResolvedValue(getForPartner(outbound));
      await service.remove(AuthFactory.create({ id: owner.id }), peer.id);

      const revokePayload = { sharedById: owner.id, sharedWithId: peer.id };
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('PartnerRevokeV1', peer.id, revokePayload);
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('PartnerRevokeV1', owner.id, revokePayload);
    }

    it('emits an AccessChanged push notification when revoking a partner (FL-228)', async () => {
      const { owner, peer, outbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.get.mockResolvedValue(getForPartner(outbound));

      await service.remove(caller, peer.id);

      expect(deps.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.AccessChanged,
          userIds: [peer.id],
          data: { partnerId: owner.id, change: 'partner-removed' },
          systemTemplate: { version: 1, key: 'partner-removed', args: { senderName: caller.user.name } },
        }),
      );
    });

    it('rejects removal when the partnership does not exist', specCase_12);
    async function specCase_12() {
      const peer = UserFactory.create();
      deps.partner.get.mockResolvedValue(undefined);
      await expect(service.remove(AuthFactory.create(), peer.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.partner.remove).not.toHaveBeenCalled();
      expect(deps.websocket.clientSend).not.toHaveBeenCalled();
    }
  }
  describe('updating partner settings', suiteBlock_13);
  function suiteBlock_13() {
    it('rejects updates when access check denies permission', specCase_14);
    async function specCase_14() {
      const peer = UserFactory.create();
      await expect(service.update(AuthFactory.create(), peer.id, {})).rejects.toBeInstanceOf(BadRequestException);
    }
    it('returns the partner response without deprecated timeline or location flags (FL-326)', specCase_15);
    async function specCase_15() {
      const { owner, peer, inbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.access.partner.checkUpdateAccess.mockResolvedValue(new Set([peer.id]));
      deps.partner.get.mockResolvedValue(getForPartner(inbound));
      const result = await service.update(caller, peer.id, {});

      expect(result).toEqual(expect.objectContaining({ id: peer.id }));
      expect(result).not.toHaveProperty('inTimeline');
      expect(result).not.toHaveProperty('shareLocation');
    }
  }

  describe('recipient-side disconnect and copy removal', () => {
    it('stops receiving from a partner, revokes locked encryption, and notifies both sides', async () => {
      const { owner, peer, inbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.get.mockResolvedValue(getForPartner(inbound));

      await service.stopReceiving(caller, peer.id);

      expect(deps.legacyContact.removePartnership).toHaveBeenCalledWith(peer.id, owner.id);
      expect(deps.legacyContact.withOwnerLock).toHaveBeenCalledWith(peer.id, expect.any(Function));
      expect(deps.legacyContact.revokeReleases).toHaveBeenCalledWith(peer.id, owner.id);
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('PartnerRevokeV1', peer.id, {
        sharedById: peer.id,
        sharedWithId: owner.id,
      });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('PartnerRevokeV1', owner.id, {
        sharedById: peer.id,
        sharedWithId: owner.id,
      });
      expect(deps.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.AccessChanged,
          userIds: [peer.id],
          data: { partnerId: owner.id, change: 'partner-removed' },
        }),
      );
    });

    it('rejects stopReceiving when no incoming partnership exists', async () => {
      const peer = UserFactory.create();
      deps.partner.get.mockResolvedValue(undefined);

      await expect(service.stopReceiving(AuthFactory.create(), peer.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.legacyContact.removePartnership).not.toHaveBeenCalled();
    });

    it('lists former partners whose copies still live in the caller library', async () => {
      const { owner, peer } = buildUserPair();
      deps.partnerOrigin.listFormerPartnersWithCopies.mockResolvedValue([
        {
          partnerSharedById: peer.id,
          name: peer.name,
          email: peer.email,
          assetCount: 12,
          albumCount: 2,
          lockedCount: 0,
          editedCount: 1,
          cleanup: null,
        },
      ]);

      const result = await service.getFormerPartnersWithCopies(AuthFactory.create({ id: owner.id }));

      expect(result).toEqual([
        {
          partnerId: peer.id,
          name: peer.name,
          email: peer.email,
          assetCount: 12,
          albumCount: 2,
          lockedCount: 0,
          editedCount: 1,
          cleanup: null,
        },
      ]);
    });

    it('requires PIN elevation when removing partner copies that include Locked items', async () => {
      const { owner, peer } = buildUserPair();
      deps.partnerOrigin.getPartnerCopySummary.mockResolvedValue({
        assetCount: 5,
        albumCount: 1,
        lockedCount: 2,
        editedCount: 0,
        cleanup: null,
      });
      deps.user.getForPinCode.mockResolvedValue({ pinCode: 'hashed-pin', password: null });

      await expect(
        service.removeCopies(
          { ...AuthFactory.create({ id: owner.id }), session: { id: 'session-1', hasElevatedPermission: false } },
          peer.id,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(deps.job.queue).not.toHaveBeenCalled();
    });

    it('stops active incoming partnership and queues PartnerRemoveCopies cleanup', async () => {
      const { owner, peer, inbound } = buildUserPair();
      const caller = AuthFactory.create({ id: owner.id });
      deps.partner.get.mockResolvedValue(getForPartner(inbound));
      deps.partnerOrigin.getPartnerCopySummary
        .mockResolvedValueOnce({ assetCount: 10, albumCount: 2, lockedCount: 0, editedCount: 1, cleanup: null })
        .mockResolvedValueOnce({
          assetCount: 10,
          albumCount: 2,
          lockedCount: 0,
          editedCount: 1,
          cleanup: {
            ownerId: owner.id,
            targetId: peer.id,
            state: CopyCleanupState.Pending,
            cursor: null,
            total: 10,
            done: 0,
          },
        });
      deps.partnerOrigin.getPartnerCopyCleanup.mockResolvedValue(undefined);
      deps.partnerOrigin.countPartnerCopyAssetsTotal.mockResolvedValue(10);

      const summary = await service.removeCopies(caller, peer.id);

      expect(deps.legacyContact.removePartnership).toHaveBeenCalledWith(peer.id, owner.id);
      expect(deps.partnerOrigin.startPartnerCopyCleanup).toHaveBeenCalledWith(owner.id, peer.id, 10);
      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.PartnerRemoveCopies,
        data: { ownerId: owner.id, partnerSharedById: peer.id },
      });
      expect(summary.cleanup).toEqual({ state: CopyCleanupState.Pending, total: 10, done: 0 });
    });

    it('re-queues an existing in-progress cleanup without resetting progress', async () => {
      const { owner, peer } = buildUserPair();
      deps.partner.get.mockResolvedValue(undefined);
      deps.partnerOrigin.getPartnerCopySummary.mockResolvedValue({
        assetCount: 5,
        albumCount: 1,
        lockedCount: 0,
        editedCount: 0,
        cleanup: {
          ownerId: owner.id,
          targetId: peer.id,
          state: CopyCleanupState.Running,
          cursor: 'c1',
          total: 10,
          done: 5,
        },
      });
      deps.partnerOrigin.getPartnerCopyCleanup.mockResolvedValue({
        ownerId: owner.id,
        targetId: peer.id,
        state: CopyCleanupState.Running,
        cursor: 'c1',
        total: 10,
        done: 5,
      });

      await service.removeCopies(AuthFactory.create({ id: owner.id }), peer.id);

      expect(deps.partnerOrigin.startPartnerCopyCleanup).not.toHaveBeenCalled();
      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.PartnerRemoveCopies,
        data: { ownerId: owner.id, partnerSharedById: peer.id },
      });
    });
  });
}
