import { keyId as toKeyId } from '@frameleaf/locked-crypto';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthSession } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AccountEventAction, JobName, JobStatus, NotificationType, PushEventType } from 'src/enum.js';
import {
  LegacyClaim,
  LegacyClaimOutcome,
  LegacyContactRepository,
  LegacyContactWithNames,
} from 'src/repositories/legacy-contact.repository.js';
import { LEGACY_CLAIM_REMINDER_DAYS, LegacyContactService } from 'src/services/legacy-contact.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { AutoMocked, ServiceMocks, automock, newTestService } from 'test/utils.js';

const OWNER = '7a1b0c2d-0000-4000-8000-000000000001';
const CONTACT = '7a1b0c2d-0000-4000-8000-000000000002';
const OTHER = '7a1b0c2d-0000-4000-8000-000000000003';
const ADMIN = '7a1b0c2d-0000-4000-8000-000000000004';
const CLAIM = '7a1b0c2d-0000-4000-8000-0000000000c1';
const DAY = 24 * 60 * 60 * 1000;

const authFor = (id: string, name: string, isAdmin = false, elevated = true): AuthDto => ({
  user: { id, name, email: `${name.toLowerCase()}@example.com`, isAdmin, quotaSizeInBytes: null, quotaUsageInBytes: 0 },
  session: { id: `session-${id}`, hasElevatedPermission: elevated } as AuthSession,
});
const owner = authFor(OWNER, 'Olivia');
const contactAuth = authFor(CONTACT, 'Cara');
const otherAuth = authFor(OTHER, 'Oscar');
const adminAuth = authFor(ADMIN, 'Admin', true);

const contactRow = (overrides: Partial<LegacyContactWithNames> = {}): LegacyContactWithNames => ({
  ownerId: OWNER,
  contactId: CONTACT,
  waitDays: 14,
  invitedAt: new Date('2026-12-01T00:00:00Z') as never,
  acceptedAt: new Date('2026-12-02T00:00:00Z') as never,
  ownerName: 'Olivia',
  contactName: 'Cara',
  lockedKeyWrap: null,
  lockedKeyWrapOwnerKey: null,
  ...overrides,
});

const claimRow = (overrides: Partial<LegacyClaim> = {}): LegacyClaim => ({
  id: CLAIM,
  ownerId: OWNER,
  contactId: CONTACT,
  requestedAt: new Date('2026-12-03T00:00:00Z') as never,
  releaseAt: new Date('2026-12-17T00:00:00Z') as never,
  outcome: LegacyClaimOutcome.Waiting,
  notifiedAt: new Date('2026-12-03T00:00:00Z') as never,
  appNotifiedAt: null,
  emailNotifiedAt: null,
  decidedAt: null,
  partnerStartedAt: null,
  lockedKeyWrap: null,
  lockedKeyWrapOwnerKey: null,
  revokedAt: null,
  ...overrides,
});

describe(LegacyContactService.name, () => {
  let sut: LegacyContactService;
  let mocks: ServiceMocks;
  let legacy: AutoMocked<LegacyContactRepository>;
  let lockedEncryption: LockedEncryptionService;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(LegacyContactService));
    legacy = automock(LegacyContactRepository, { args: [{} as never] });
    Object.assign(sut, { legacyContactRepository: legacy });
    lockedEncryption = (sut as unknown as { lockedEncryption: LockedEncryptionService }).lockedEncryption;
    vi.spyOn(lockedEncryption, 'onPartnershipStarted').mockResolvedValue();
    vi.spyOn(lockedEncryption, 'wrapForLegacyContact').mockResolvedValue();
    vi.spyOn(lockedEncryption, 'onLegacyClaimReleased').mockResolvedValue();

    // the owner's lock runs its work on the same (mocked) repository
    legacy.withOwnerLock.mockImplementation((_ownerId, work) => work(legacy as unknown as LegacyContactRepository));
    legacy.getContact.mockResolvedValue(undefined);
    legacy.getNamingMe.mockResolvedValue([]);
    legacy.getLatestClaim.mockResolvedValue(undefined);
    legacy.cancelWaitingClaims.mockResolvedValue([]);
    legacy.setContact.mockResolvedValue(contactRow());
    legacy.removeContact.mockResolvedValue(contactRow());
    legacy.accept.mockResolvedValue(contactRow());
    legacy.markNotified.mockResolvedValue();
    legacy.markPartnerStarted.mockResolvedValue(true);
    legacy.reconcileClaimWrap.mockResolvedValue();
    legacy.revokeUnfinishedReleases.mockResolvedValue([]);
    // the release re-reads its claim under the owner lock, by then released
    legacy.getClaim.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));
    legacy.getDueReleases.mockResolvedValue([]);
    legacy.getDueReminders.mockResolvedValue([]);

    mocks.user.get.mockImplementation((id: string) =>
      Promise.resolve({ id, name: id === CONTACT ? 'Cara' : 'Olivia', email: `${id}@example.com` } as never),
    );
    mocks.user.getForPinCode.mockResolvedValue({ pinCode: null, password: '' });
    mocks.asset.getStatistics.mockResolvedValue({ IMAGE: 0, VIDEO: 0, AUDIO: 0, OTHER: 0 } as never);
    mocks.notification.create.mockImplementation((value) =>
      Promise.resolve({ id: 'notification', createdAt: new Date(), readAt: null, ...value } as never),
    );
    mocks.event.emit.mockResolvedValue();
    mocks.job.queue.mockResolvedValue();
    mocks.partner.get.mockResolvedValue(void 0);
    mocks.partner.create.mockResolvedValue({} as never);
    mocks.partner.setScope.mockResolvedValue();
    mocks.partnerOrigin.countOwnerAssets.mockResolvedValue(3);
    mocks.partnerOrigin.startBackfill.mockResolvedValue();
    mocks.accountEvent.create.mockResolvedValue(void 0 as never);
    mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } });
  });

  const notifiedUsers = () => mocks.notification.create.mock.calls.map(([value]) => value.userId);
  const mailedTo = () =>
    mocks.job.queue.mock.calls
      .map(([job]) => job)
      .filter((job) => job.name === JobName.SendMail)
      .map((job) => (job.data as { to: string }).to);

  describe('set', () => {
    it('names a contact, who is invited and must accept', async () => {
      legacy.getContact.mockResolvedValueOnce(undefined).mockResolvedValue(contactRow({ acceptedAt: null }));

      const result = await sut.set(owner, { contactId: CONTACT, waitDays: 14 });

      expect(legacy.setContact).toHaveBeenCalledWith(OWNER, CONTACT, 14);
      expect(result).toMatchObject({ contact: { id: CONTACT, name: 'Cara' }, waitDays: 14, acceptedAt: null });
      expect(result.contact).not.toHaveProperty('email');
      expect(notifiedUsers()).toEqual([CONTACT]);
    });

    it('refuses naming yourself', async () => {
      await expect(sut.set(owner, { contactId: OWNER, waitDays: 7 })).rejects.toBeInstanceOf(BadRequestException);
      expect(legacy.setContact).not.toHaveBeenCalled();
    });

    it('refuses an unknown account', async () => {
      mocks.user.get.mockResolvedValue(void 0);
      await expect(sut.set(owner, { contactId: OTHER, waitDays: 7 })).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each(['child', 'guest'])('refuses a %s account as the contact (FL-851)', async (accountKind) => {
      mocks.user.get.mockResolvedValue({ id: CONTACT, name: 'Cara', accountKind } as never);
      await expect(sut.set(owner, { contactId: CONTACT, waitDays: 7 })).rejects.toBeInstanceOf(BadRequestException);
      expect(legacy.setContact).not.toHaveBeenCalled();
    });

    it('needs an unlocked session when the library has a PIN, as adding a partner does', async () => {
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'hash', password: '' });
      const locked = authFor(OWNER, 'Olivia', false, false);

      await expect(sut.set(locked, { contactId: CONTACT, waitDays: 7 })).rejects.toBeInstanceOf(ForbiddenException);
      expect(legacy.setContact).not.toHaveBeenCalled();
    });

    it('changing the contact cancels a waiting claim and tells its contact', async () => {
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.cancelWaitingClaims.mockResolvedValue([claimRow({ outcome: LegacyClaimOutcome.Cancelled })]);

      await sut.set(owner, { contactId: OTHER, waitDays: 14 });

      expect(legacy.cancelWaitingClaims).toHaveBeenCalledWith(OWNER);
      expect(legacy.setContact).toHaveBeenCalledWith(OWNER, OTHER, 14);
      expect(notifiedUsers()).toEqual([CONTACT, OTHER]);
    });

    it('changing only the wait also cancels a waiting claim, and keeps the contact', async () => {
      legacy.getContact.mockResolvedValue(contactRow({ waitDays: 14 }));

      await sut.set(owner, { contactId: CONTACT, waitDays: 30 });

      expect(legacy.cancelWaitingClaims).toHaveBeenCalledWith(OWNER);
      expect(legacy.setContact).toHaveBeenCalledWith(OWNER, CONTACT, 30);
      expect(notifiedUsers()).toEqual([]);
    });

    it('saving the same contact and wait changes nothing', async () => {
      legacy.getContact.mockResolvedValue(contactRow());

      await sut.set(owner, { contactId: CONTACT, waitDays: 14 });

      expect(legacy.cancelWaitingClaims).not.toHaveBeenCalled();
      expect(legacy.setContact).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('removing the contact cancels a waiting claim', async () => {
      legacy.cancelWaitingClaims.mockResolvedValue([claimRow({ outcome: LegacyClaimOutcome.Cancelled })]);

      await sut.remove(owner);

      expect(legacy.cancelWaitingClaims).toHaveBeenCalledWith(OWNER);
      expect(legacy.removeContact).toHaveBeenCalledWith(OWNER);
      expect(notifiedUsers()).toEqual([CONTACT]);
    });

    it('tells the contact they were removed when no request was waiting (FL-851)', async () => {
      await sut.remove(owner);

      expect(notifiedUsers()).toEqual([CONTACT]);
      expect(mocks.notification.create.mock.calls[0][0].title).toContain('removed you as their legacy contact');
    });

    it('dropping the designation mid-release revokes it under the owner lock: the retry starts no partnership', async () => {
      // a release stopped before its partnership was recorded
      const claim = claimRow({ outcome: LegacyClaimOutcome.Released });
      legacy.getDueReleases.mockResolvedValue([claim]);
      legacy.getClaim.mockImplementation(() => Promise.resolve({ ...claim }));
      legacy.revokeUnfinishedReleases.mockImplementation(() => {
        claim.revokedAt = new Date() as never;
        return Promise.resolve([CONTACT]);
      });
      const revoked = vi.spyOn(lockedEncryption, 'onLegacyReleasesRevoked');

      await sut.remove(owner);
      expect(legacy.withOwnerLock).toHaveBeenCalledWith(OWNER, expect.any(Function));
      expect(legacy.revokeUnfinishedReleases).toHaveBeenCalledWith(OWNER);
      expect(revoked).toHaveBeenCalledWith(OWNER, [CONTACT]);

      await sut.handleLegacyClaimRelease();
      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(mocks.partner.setScope).not.toHaveBeenCalled();
      expect(legacy.markPartnerStarted).not.toHaveBeenCalled();
    });

    it('dropping the designation after a completed handover leaves it: no partner removed, no grant ended', async () => {
      // the repository revokes only releases with no recorded partnership, so a completed one returns nothing
      const revoked = vi.spyOn(lockedEncryption, 'onLegacyReleasesRevoked');

      await sut.remove(owner);

      expect(revoked).toHaveBeenCalledWith(OWNER, []);
      expect(mocks.partner.remove).not.toHaveBeenCalled();
    });

    it('naming someone else revokes the previous contact’s unfinished releases, never the new one’s', async () => {
      legacy.getContact.mockResolvedValue(contactRow());

      await sut.set(owner, { contactId: OTHER, waitDays: 14 });

      expect(legacy.revokeUnfinishedReleases).toHaveBeenCalledWith(OWNER, OTHER);
    });

    it('says so when there is no contact', async () => {
      legacy.removeContact.mockResolvedValue(undefined);
      await expect(sut.remove(owner)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('accept', () => {
    it('the named contact accepts, and the owner is told', async () => {
      legacy.getContact.mockResolvedValue(contactRow({ acceptedAt: null }));
      legacy.getNamingMe.mockResolvedValue([contactRow()]);

      const result = await sut.accept(contactAuth, OWNER);

      expect(legacy.accept).toHaveBeenCalledWith(OWNER, CONTACT);
      expect(result).toMatchObject({ owner: { id: OWNER, name: 'Olivia' } });
      expect(notifiedUsers()).toEqual([OWNER]);
      // wrap at naming: the owner's Locked key is sealed for the contact if it is open now
      expect(lockedEncryption.wrapForLegacyContact).toHaveBeenCalledWith(OWNER);
    });

    it('tells the owner only when this request accepted: not after a replacement, nor on a retry', async () => {
      legacy.getContact.mockResolvedValue(contactRow({ acceptedAt: null }));
      legacy.getNamingMe.mockResolvedValue([contactRow()]);
      // the owner named someone else meanwhile (or it was already accepted): the conditional update finds no row
      legacy.accept.mockResolvedValue(undefined);

      await sut.accept(contactAuth, OWNER).catch(() => {});

      expect(legacy.accept).toHaveBeenCalledWith(OWNER, CONTACT);
      expect(notifiedUsers()).toEqual([]);
    });

    it('notices carry no link to a page that does not exist yet (FL-851)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      legacy.getContact.mockResolvedValue(contactRow({ acceptedAt: null }));
      legacy.getNamingMe.mockResolvedValue([contactRow()]);

      await sut.accept(contactAuth, OWNER);

      const [{ data }] = mocks.notification.create.mock.calls[0];
      expect(JSON.parse(data as string)).not.toHaveProperty('link');
    });

    it('someone the owner did not name cannot accept', async () => {
      legacy.getContact.mockResolvedValue(contactRow({ acceptedAt: null }));
      await expect(sut.accept(otherAuth, OWNER)).rejects.toBeInstanceOf(ForbiddenException);
      expect(legacy.accept).not.toHaveBeenCalled();
    });
  });

  describe('claim', () => {
    it('a contact must accept before a claim is possible', async () => {
      legacy.getContact.mockResolvedValue(contactRow({ acceptedAt: null }));

      await expect(sut.claim(contactAuth, OWNER)).rejects.toBeInstanceOf(BadRequestException);
      expect(legacy.createClaim).not.toHaveBeenCalled();
    });

    it('starts the wait and tells the owner by email and in the app, and the administrators', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      legacy.getContact.mockResolvedValue(contactRow({ waitDays: 7 }));
      legacy.createClaim.mockImplementation((values) => Promise.resolve(claimRow({ releaseAt: values.releaseAt })));
      const before = Date.now();

      const result = await sut.claim(contactAuth, OWNER);

      const { releaseAt } = legacy.createClaim.mock.calls[0][0];
      expect(releaseAt.getTime() - before).toBeGreaterThanOrEqual(7 * DAY - 1000);
      expect(releaseAt.getTime() - before).toBeLessThanOrEqual(7 * DAY + 1000);
      expect(result.outcome).toBe('waiting');
      expect(notifiedUsers()).toEqual([OWNER]);
      expect(mailedTo()).toEqual([`${OWNER}@example.com`]);
      expect(legacy.markNotified).toHaveBeenCalledWith(CLAIM, expect.any(Date), {
        app: true,
        email: true,
        round: true,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ type: NotificationType.SystemMessage, title: 'Legacy contact asked for access' }),
      );
    });

    it('reads the wait under the owner’s lock, so a wait changed meanwhile applies', async () => {
      // the owner changes the wait from 7 to 30 days just before the lock is granted
      legacy.getContact.mockResolvedValue(contactRow({ waitDays: 7 }));
      legacy.withOwnerLock.mockImplementation((_ownerId, work) => {
        legacy.getContact.mockResolvedValue(contactRow({ waitDays: 30 }));
        return work(legacy as unknown as LegacyContactRepository);
      });
      legacy.createClaim.mockImplementation((values) => Promise.resolve(claimRow({ releaseAt: values.releaseAt })));
      const before = Date.now();

      await sut.claim(contactAuth, OWNER);

      expect(legacy.withOwnerLock).toHaveBeenCalledWith(OWNER, expect.any(Function));
      const { releaseAt } = legacy.createClaim.mock.calls[0][0];
      expect(releaseAt.getTime() - before).toBeGreaterThanOrEqual(30 * DAY - 1000);
    });

    it('asking again while a claim waits returns the same claim', async () => {
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.getLatestClaim.mockResolvedValue(claimRow());

      await expect(sut.claim(contactAuth, OWNER)).resolves.toMatchObject({ id: CLAIM, outcome: 'waiting' });
      expect(legacy.createClaim).not.toHaveBeenCalled();
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });

    it('a contact who already has access cannot claim again', async () => {
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.getLatestClaim.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));

      await expect(sut.claim(contactAuth, OWNER)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('a revoked release does not block a new claim: a fresh waiting claim starts with the current wait', async () => {
      legacy.getContact.mockResolvedValue(contactRow({ waitDays: 21 }));
      const revoked = claimRow({ outcome: LegacyClaimOutcome.Released, revokedAt: new Date() as never });
      legacy.getLatestClaim.mockResolvedValue(revoked);
      legacy.createClaim.mockImplementation((values) =>
        Promise.resolve(claimRow({ id: 'new', releaseAt: values.releaseAt })),
      );
      const before = Date.now();

      await expect(sut.claim(contactAuth, OWNER)).resolves.toMatchObject({ id: 'new' });

      const { releaseAt } = legacy.createClaim.mock.calls[0][0];
      expect(releaseAt.getTime() - before).toBeGreaterThanOrEqual(21 * DAY);
      expect(releaseAt.getTime() - before).toBeLessThan(21 * DAY + 60_000);
      // the old release is left as it is: still released, still revoked
      expect(legacy.markReleased).not.toHaveBeenCalled();
      expect(revoked.revokedAt).not.toBeNull();
    });

    it('an administrator who is not the contact cannot claim (or release) an owner', async () => {
      legacy.getContact.mockResolvedValue(contactRow());

      await expect(sut.claim(adminAuth, OWNER)).rejects.toBeInstanceOf(ForbiddenException);
      expect(legacy.createClaim).not.toHaveBeenCalled();
      expect(mocks.partner.create).not.toHaveBeenCalled();
    });

    it('a refused claim can be followed by a new one', async () => {
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.getLatestClaim.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Refused }));
      legacy.createClaim.mockResolvedValue(claimRow({ id: 'new' }));

      await expect(sut.claim(contactAuth, OWNER)).resolves.toMatchObject({ id: 'new' });
    });
  });

  describe('withdraw (FL-851)', () => {
    it('the contact takes back a waiting request, and the owner is told', async () => {
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.cancelWaitingClaims.mockResolvedValue([claimRow({ outcome: LegacyClaimOutcome.Cancelled })]);

      await sut.withdraw(contactAuth, OWNER);

      expect(legacy.cancelWaitingClaims).toHaveBeenCalledWith(OWNER);
      expect(legacy.removeContact).not.toHaveBeenCalled();
      expect(notifiedUsers()).toEqual([OWNER]);
      expect(mocks.notification.create.mock.calls[0][0].title).toBe('Cara withdrew their request');
    });

    it('says so when nothing is waiting', async () => {
      legacy.getContact.mockResolvedValue(contactRow());

      await expect(sut.withdraw(contactAuth, OWNER)).rejects.toBeInstanceOf(BadRequestException);
      expect(notifiedUsers()).toEqual([]);
    });

    it('someone the owner did not name cannot withdraw the contact’s request', async () => {
      legacy.getContact.mockResolvedValue(contactRow());

      await expect(sut.withdraw(otherAuth, OWNER)).rejects.toBeInstanceOf(ForbiddenException);
      expect(legacy.cancelWaitingClaims).not.toHaveBeenCalled();
    });
  });

  describe('decline (FL-851)', () => {
    it('the contact declines or steps down: the designation and a waiting request go, and the owner is told', async () => {
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.revokeUnfinishedReleases.mockResolvedValue([CONTACT]);
      const revoked = vi.spyOn(lockedEncryption, 'onLegacyReleasesRevoked').mockResolvedValue();

      await sut.decline(contactAuth, OWNER);

      expect(legacy.cancelWaitingClaims).toHaveBeenCalledWith(OWNER);
      expect(legacy.revokeUnfinishedReleases).toHaveBeenCalledWith(OWNER);
      expect(legacy.removeContact).toHaveBeenCalledWith(OWNER);
      expect(revoked).toHaveBeenCalledWith(OWNER, [CONTACT]);
      expect(notifiedUsers()).toEqual([OWNER]);
      expect(mocks.notification.create.mock.calls[0][0].title).toBe('Cara is no longer your legacy contact');
    });

    it('someone the owner did not name cannot remove the owner’s contact', async () => {
      legacy.getContact.mockResolvedValue(contactRow());

      await expect(sut.decline(otherAuth, OWNER)).rejects.toBeInstanceOf(ForbiddenException);
      expect(legacy.removeContact).not.toHaveBeenCalled();
      expect(notifiedUsers()).toEqual([]);
    });
  });

  describe('refuse', () => {
    it('refusal within the wait stops release and tells the contact', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      legacy.getClaim.mockResolvedValue(claimRow());
      legacy.refuse.mockResolvedValue(
        claimRow({ outcome: LegacyClaimOutcome.Refused, decidedAt: new Date() as never }),
      );

      const result = await sut.refuse(owner, CLAIM);

      expect(legacy.refuse).toHaveBeenCalledWith(CLAIM, OWNER);
      // under the owner lock a reminder takes too
      expect(legacy.withOwnerLock).toHaveBeenCalledWith(OWNER, expect.any(Function));
      expect(result.outcome).toBe('refused');
      expect(notifiedUsers()).toEqual([CONTACT]);
      expect(mailedTo()).toEqual([`${CONTACT}@example.com`]);
    });

    it('tells the contact in their own language, in the app and by email', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      mocks.user.get.mockImplementation((id: string) =>
        Promise.resolve({
          id,
          name: 'Cara',
          email: `${id}@example.com`,
          metadata: [{ key: 'preferences', value: { notifications: { locale: 'fr' } } }],
        } as never),
      );
      legacy.getClaim.mockResolvedValue(claimRow());
      legacy.refuse.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Refused }));

      await sut.refuse(owner, CLAIM);

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Votre demande a été refusée',
          description: 'Olivia a refusé votre demande d’accès à sa bibliothèque.',
        }),
      );
      const mail = mocks.job.queue.mock.calls.map(([job]) => job).find((job) => job.name === JobName.SendMail);
      expect(mail?.data).toMatchObject({ subject: 'Votre demande a été refusée' });
      expect((mail?.data as { text: string }).text).toContain('Olivia a refusé votre demande');
    });

    it('writes the release date out in the owner’s language', async () => {
      mocks.user.get.mockImplementation((id: string) =>
        Promise.resolve({
          id,
          name: 'Olivia',
          email: `${id}@example.com`,
          metadata: [{ key: 'preferences', value: { notifications: { locale: 'de' } } }],
        } as never),
      );
      legacy.getContact.mockResolvedValue(contactRow({ waitDays: 7 }));
      legacy.createClaim.mockResolvedValue(claimRow({ releaseAt: new Date('2026-12-17T00:00:00Z') as never }));

      await sut.claim(contactAuth, OWNER);

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Cara fragt Zugriff auf deine Bibliothek an',
          description: expect.stringContaining('am 17. Dezember 2026 mit dieser Person geteilt'),
        }),
      );
    });

    it('only the owner can refuse', async () => {
      legacy.getClaim.mockResolvedValue(claimRow());

      await expect(sut.refuse(contactAuth, CLAIM)).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.refuse(adminAuth, CLAIM)).rejects.toBeInstanceOf(NotFoundException);
      expect(legacy.refuse).not.toHaveBeenCalled();
    });

    it('a claim already released cannot be refused', async () => {
      legacy.getClaim.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));
      legacy.refuse.mockResolvedValue(undefined);

      await expect(sut.refuse(owner, CLAIM)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('getForMe', () => {
    it('lists who named me by name, with my newest claim', async () => {
      legacy.getNamingMe.mockResolvedValue([contactRow()]);
      legacy.getLatestClaim.mockResolvedValue(claimRow());

      const [row] = await sut.getForMe(contactAuth);

      expect(row).toMatchObject({ owner: { id: OWNER, name: 'Olivia' }, waitDays: 14, claim: { id: CLAIM } });
      expect(row.owner).not.toHaveProperty('email');
    });
  });

  describe('lockedReady', () => {
    it('with Locked encryption on, is false until a wrap for both current key pairs exists', async () => {
      vi.spyOn(lockedEncryption, 'isOn').mockResolvedValue(true);
      const ownerFile = { userId: OWNER, publicKey: Buffer.alloc(32, 1).toString('base64') };
      let contactKey = Buffer.alloc(32, 2);
      vi.spyOn(
        lockedEncryption as unknown as { readKeyFile: (id: string) => Promise<unknown> },
        'readKeyFile',
      ).mockImplementation((id: string) =>
        Promise.resolve(id === OWNER ? ownerFile : { userId: CONTACT, publicKey: contactKey.toString('base64') }),
      );
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.getNamingMe.mockResolvedValue([contactRow()]);

      await expect(sut.get(owner)).resolves.toMatchObject({ lockedReady: false });
      await expect(sut.getForMe(contactAuth)).resolves.toMatchObject([{ lockedReady: false }]);

      const wrap = Buffer.concat([toKeyId(contactKey), Buffer.alloc(72)]);
      legacy.getContact.mockResolvedValue(
        contactRow({ lockedKeyWrap: wrap, lockedKeyWrapOwnerKey: ownerFile.publicKey }),
      );
      await expect(sut.get(owner)).resolves.toMatchObject({ lockedReady: true });

      // the contact set up a new PIN (a new key pair): the wrap targets the old key, so not ready
      contactKey = Buffer.alloc(32, 3);
      await expect(sut.get(owner)).resolves.toMatchObject({ lockedReady: false });
      // the owner's key pair changed: not ready either
      contactKey = Buffer.alloc(32, 2);
      legacy.getContact.mockResolvedValue(contactRow({ lockedKeyWrap: wrap, lockedKeyWrapOwnerKey: 'old' }));
      await expect(sut.get(owner)).resolves.toMatchObject({ lockedReady: false });
    });

    it('with encryption off, is true once the contact accepts; never before', async () => {
      vi.spyOn(lockedEncryption, 'isOn').mockResolvedValue(false);
      legacy.getContact.mockResolvedValue(contactRow({ acceptedAt: null }));
      await expect(sut.get(owner)).resolves.toMatchObject({ lockedReady: false });

      legacy.getContact.mockResolvedValue(contactRow());
      await expect(sut.get(owner)).resolves.toMatchObject({ lockedReady: true });
      legacy.getContact.mockResolvedValue(undefined);
      await expect(sut.get(owner)).resolves.toMatchObject({ contact: null, lockedReady: false });
    });
  });

  describe('onLegacyClaimReleased (FL-1994)', () => {
    const notice = { claimId: CLAIM, ownerId: OWNER, contactId: CONTACT };

    it('opens the Locked handover for a recorded release', async () => {
      legacy.getClaim.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));

      await sut.onLegacyClaimReleased(notice);

      expect(legacy.getClaim).toHaveBeenCalledWith(CLAIM);
      expect(lockedEncryption.onLegacyClaimReleased).toHaveBeenCalledWith(CONTACT);
    });

    it.each([
      ['a claim that is gone', undefined],
      ['a claim still waiting', claimRow()],
      ['a refused claim', claimRow({ outcome: LegacyClaimOutcome.Refused })],
      ['a revoked release', claimRow({ outcome: LegacyClaimOutcome.Released, revokedAt: new Date() as never })],
      ['a release to someone else', claimRow({ outcome: LegacyClaimOutcome.Released, contactId: OTHER })],
      ['a release of someone else', claimRow({ outcome: LegacyClaimOutcome.Released, ownerId: OTHER })],
    ])('opens nothing for %s', async (_, claim) => {
      legacy.getClaim.mockResolvedValue(claim);

      await sut.onLegacyClaimReleased(notice);

      expect(lockedEncryption.onLegacyClaimReleased).not.toHaveBeenCalled();
    });
  });

  describe('handleLegacyClaimRelease', () => {
    it('a release the owner revoked before it was recorded is neither recorded nor announced', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow()]);
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.markReleased.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));
      // the owner removed the partnership after it started: the conditional completion finds no active release
      legacy.markPartnerStarted.mockResolvedValue(false);

      await sut.handleLegacyClaimRelease();

      expect(legacy.markPartnerStarted).toHaveBeenCalledWith(CLAIM);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('PushNotify', expect.anything());
      expect(notifiedUsers()).toEqual([]);
      expect(mocks.accountEvent.create).not.toHaveBeenCalled();
    });

    it('after the wait with no refusal starts a partnership with everything, Locked included', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow({ releaseAt: new Date(Date.now() - DAY) as never })]);
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.markReleased.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));

      await expect(sut.handleLegacyClaimRelease()).resolves.toBe(JobStatus.Success);

      const ids = { sharedById: OWNER, sharedWithId: CONTACT };
      expect(legacy.markReleased).toHaveBeenCalledWith(CLAIM);
      expect(mocks.partner.create).toHaveBeenCalledWith(ids);
      expect(mocks.partner.setScope).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.startBackfill).toHaveBeenCalledWith(OWNER, CONTACT, 3);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PartnerBackfill, data: ids });
      expect(lockedEncryption.onPartnershipStarted).toHaveBeenCalledWith(OWNER, CONTACT);
      expect(lockedEncryption.onLegacyClaimReleased).toHaveBeenCalledWith(CONTACT);
      expect(legacy.markPartnerStarted).toHaveBeenCalledWith(CLAIM);
      // FL-1994: the API process is told, with identifiers only, to open the handover itself
      expect(mocks.websocket.serverSend).toHaveBeenCalledWith('LegacyClaimReleased', {
        claimId: CLAIM,
        ownerId: OWNER,
        contactId: CONTACT,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({ type: PushEventType.AccessChanged, userIds: [CONTACT] }),
      );
      expect(notifiedUsers()).toEqual([CONTACT]);
    });

    it('widens an existing partnership to everything instead of adding another', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow()]);
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.markReleased.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));
      mocks.partner.get.mockResolvedValue({} as never);

      await sut.handleLegacyClaimRelease();

      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(mocks.partner.setScope).toHaveBeenCalledWith({ sharedById: OWNER, sharedWithId: CONTACT }, null);
    });

    it('a claim refused meanwhile is not released', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow()]);
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.markReleased.mockResolvedValue(undefined);

      await sut.handleLegacyClaimRelease();

      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(lockedEncryption.onPartnershipStarted).not.toHaveBeenCalled();
    });

    it('a claim whose contact is no longer the current one is not released', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow()]);
      legacy.getContact.mockResolvedValue(contactRow({ contactId: OTHER }));

      await sut.handleLegacyClaimRelease();

      expect(legacy.markReleased).not.toHaveBeenCalled();
      expect(mocks.partner.create).not.toHaveBeenCalled();
    });

    it('is idempotent: a released claim with its partnership recorded is not picked up, one without is finished', async () => {
      const released = claimRow({ outcome: LegacyClaimOutcome.Released });
      legacy.getDueReleases.mockResolvedValue([released]);
      legacy.getClaim.mockResolvedValue(released);
      mocks.partner.get.mockResolvedValue({} as never);

      await sut.handleLegacyClaimRelease();

      expect(legacy.markReleased).not.toHaveBeenCalled();
      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(legacy.markPartnerStarted).toHaveBeenCalledWith(CLAIM);
    });

    it('never resumes an interrupted release the owner revoked by removing its partnership', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow({ outcome: LegacyClaimOutcome.Released })]);
      // re-read under the owner lock: the removal revoked it after the job read the list
      legacy.getClaim.mockResolvedValue(
        claimRow({ outcome: LegacyClaimOutcome.Released, revokedAt: new Date() as never }),
      );

      await sut.handleLegacyClaimRelease();

      expect(legacy.withOwnerLock).toHaveBeenCalledWith(OWNER, expect.any(Function));
      expect(mocks.partner.create).not.toHaveBeenCalled();
      expect(mocks.partner.setScope).not.toHaveBeenCalled();
      expect(lockedEncryption.onPartnershipStarted).not.toHaveBeenCalled();
      expect(legacy.markPartnerStarted).not.toHaveBeenCalled();
    });

    it('a wrap made before the partnership existed reaches the claim before the release is recorded', async () => {
      legacy.getDueReleases.mockResolvedValue([claimRow()]);
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.markReleased.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));

      await sut.handleLegacyClaimRelease();

      expect(mocks.partner.create).toHaveBeenCalled();
      expect(legacy.reconcileClaimWrap).toHaveBeenCalledWith(CLAIM);
      const reconciled = legacy.reconcileClaimWrap.mock.invocationCallOrder[0];
      expect(reconciled).toBeGreaterThan(mocks.partner.create.mock.invocationCallOrder[0]);
      expect(reconciled).toBeLessThan(legacy.markPartnerStarted.mock.invocationCallOrder[0]);
    });

    it("an interrupted release finished after the contact changed names the claim's own contact in the activity", async () => {
      const released = claimRow({ outcome: LegacyClaimOutcome.Released });
      legacy.getDueReleases.mockResolvedValue([released]);
      legacy.getClaim.mockResolvedValue(released);
      legacy.getContact.mockResolvedValue(contactRow({ contactId: OTHER, contactName: 'Someone else' }));

      await sut.handleLegacyClaimRelease();

      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: OWNER, action: AccountEventAction.PartnerAdded, subject: 'Cara' }),
      );
    });

    it('reminds the owner of a waiting claim every 3 days, by email and in the app', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      const waiting = claimRow({ releaseAt: new Date(Date.now() + 5 * DAY) as never });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow());
      const before = Date.now();

      await sut.handleLegacyClaimRelease();

      const [cutoff] = legacy.getDueReminders.mock.calls[0];
      expect(before - cutoff.getTime()).toBeGreaterThan((LEGACY_CLAIM_REMINDER_DAYS - 1) * DAY);
      expect(before - cutoff.getTime()).toBeLessThanOrEqual(LEGACY_CLAIM_REMINDER_DAYS * DAY);
      expect(notifiedUsers()).toEqual([OWNER]);
      expect(mailedTo()).toEqual([`${OWNER}@example.com`]);
      expect(legacy.markNotified).toHaveBeenCalledWith(CLAIM, expect.any(Date), {
        app: true,
        email: true,
        round: true,
      });
      expect(legacy.withOwnerLock).toHaveBeenCalledWith(OWNER, expect.any(Function));
    });

    it('sends no reminder for a claim refused after the list was read', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      legacy.getDueReminders.mockResolvedValue([claimRow({ releaseAt: new Date(Date.now() + 5 * DAY) as never })]);
      // re-read under the owner lock: refused meanwhile
      legacy.getClaim.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Refused }));
      legacy.getContact.mockResolvedValue(contactRow());

      await sut.handleLegacyClaimRelease();

      expect(notifiedUsers()).toEqual([]);
      expect(mailedTo()).toEqual([]);
      expect(legacy.markNotified).not.toHaveBeenCalled();
    });

    it('a reminder that reached the owner by no channel stays due', async () => {
      const waiting = claimRow({ releaseAt: new Date(Date.now() + 5 * DAY) as never });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow());
      // the in-app notice fails and email is off
      mocks.notification.create.mockRejectedValue(new Error('database unavailable'));

      await sut.handleLegacyClaimRelease();

      expect(legacy.markNotified).not.toHaveBeenCalled();
    });

    it('retries only the in-app notice when it failed and the email went (FL-1995)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      const waiting = claimRow({ releaseAt: new Date(Date.now() + 5 * DAY) as never });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow());
      mocks.notification.create.mockRejectedValueOnce(new Error('database unavailable'));

      await sut.handleLegacyClaimRelease();

      // the email is recorded, the round stays open: the claim is due again tomorrow
      expect(mailedTo()).toEqual([`${OWNER}@example.com`]);
      expect(legacy.markNotified).toHaveBeenCalledWith(CLAIM, expect.any(Date), {
        app: false,
        email: true,
        round: false,
      });

      // next night: only the in-app notice is sent, and the round ends
      const [, emailedAt] = legacy.markNotified.mock.calls[0];
      const retry = claimRow({ ...waiting, emailNotifiedAt: emailedAt as never });
      legacy.getDueReminders.mockResolvedValue([retry]);
      legacy.getClaim.mockResolvedValue(retry);
      legacy.markNotified.mockClear();
      mocks.job.queue.mockClear();
      mocks.notification.create.mockClear();

      await sut.handleLegacyClaimRelease();

      expect(notifiedUsers()).toEqual([OWNER]);
      expect(mailedTo()).toEqual([]);
      expect(legacy.markNotified).toHaveBeenCalledWith(CLAIM, expect.any(Date), {
        app: true,
        email: false,
        round: true,
      });
    });

    it('retries only the email when it failed and the in-app notice arrived (FL-1995)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      const waiting = claimRow({
        releaseAt: new Date(Date.now() + 5 * DAY) as never,
        notifiedAt: new Date(Date.now() - 4 * DAY) as never,
        appNotifiedAt: new Date(Date.now() - DAY) as never,
      });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow());

      await sut.handleLegacyClaimRelease();

      expect(notifiedUsers()).toEqual([]);
      expect(mailedTo()).toEqual([`${OWNER}@example.com`]);
      expect(legacy.markNotified).toHaveBeenCalledWith(CLAIM, expect.any(Date), {
        app: false,
        email: true,
        round: true,
      });
    });

    it('goes on reminding in the app every 3 days while the email keeps failing (FL-1995)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
      const waiting = claimRow({
        releaseAt: new Date(Date.now() + 5 * DAY) as never,
        notifiedAt: new Date(Date.now() - 6 * DAY) as never,
        appNotifiedAt: new Date(Date.now() - LEGACY_CLAIM_REMINDER_DAYS * DAY) as never,
      });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow());
      mocks.job.queue.mockRejectedValue(new Error('queue unavailable'));

      await sut.handleLegacyClaimRelease();

      expect(notifiedUsers()).toEqual([OWNER]);
      expect(legacy.markNotified).toHaveBeenCalledWith(CLAIM, expect.any(Date), {
        app: true,
        email: false,
        round: false,
      });
    });

    it.each([
      { name: 'the retry arrives', fails: false },
      { name: 'the retry fails again', fails: true },
    ])('starts the wait again while the first warning has not arrived: $name (FL-1995)', async ({ fails }) => {
      // asked for 9 days ago with a 7-day wait, and the owner was never told: long past the first release date
      const waiting = claimRow({ releaseAt: new Date(Date.now() - 2 * DAY) as never, notifiedAt: null });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow({ waitDays: 7 }));
      if (fails) {
        mocks.notification.create.mockRejectedValue(new Error('database unavailable'));
      }
      const before = Date.now();

      await sut.handleLegacyClaimRelease();

      expect(notifiedUsers()).toEqual([OWNER]);
      expect(legacy.markNotified).toHaveBeenCalledTimes(1);
      const [, , done] = legacy.markNotified.mock.calls[0];
      expect(done).toMatchObject({ app: !fails, round: !fails });
      expect(done.releaseAt!.getTime()).toBeGreaterThanOrEqual(before + 7 * DAY);
      expect(done.releaseAt!.getTime()).toBeLessThan(before + 7 * DAY + 60_000);
    });

    it('a failed later reminder does not move the release date (FL-1995)', async () => {
      const waiting = claimRow({ releaseAt: new Date(Date.now() + 5 * DAY) as never });
      legacy.getDueReminders.mockResolvedValue([waiting]);
      legacy.getClaim.mockResolvedValue(waiting);
      legacy.getContact.mockResolvedValue(contactRow());
      mocks.notification.create.mockRejectedValue(new Error('database unavailable'));

      await sut.handleLegacyClaimRelease();

      expect(legacy.markNotified).not.toHaveBeenCalled();
    });

    it('owner sign-in during the wait does not refuse: only an explicit refusal stops release', async () => {
      // the release reads only the claim and contact; nothing about the owner's sessions or sign-ins
      legacy.getDueReleases.mockResolvedValue([claimRow()]);
      legacy.getContact.mockResolvedValue(contactRow());
      legacy.markReleased.mockResolvedValue(claimRow({ outcome: LegacyClaimOutcome.Released }));

      await sut.handleLegacyClaimRelease();

      expect(mocks.session.getByUserId).not.toHaveBeenCalled();
      expect(mocks.partner.create).toHaveBeenCalled();
    });
  });
});
