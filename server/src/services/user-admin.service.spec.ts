import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, vi } from 'vitest';
import { SALT_ROUNDS } from 'src/constants.js';
import { UserAdminDeleteDto, mapUserAdmin } from 'src/dtos/user.dto.js';
import { AdminAuditAction, AlbumUserRole, AssetVisibility, JobName, UserMetadataKey, UserStatus } from 'src/enum.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { UserAdminService as UserAdminSvc } from 'src/services/user-admin.service.js';
import { UserMetadataItem } from 'src/types.js';
import { getPreferences, getPreferencesRevision } from 'src/utils/preferences.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import { SessionFactory } from 'test/factories/session.factory.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import * as authFixtureMod from 'test/fixtures/auth.stub.js';
import * as userFixtureMod from 'test/fixtures/user.stub.js';
import { newUuidV7 } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { AuthFactory } = authFactoryMod;
const { UserFactory } = userFactoryMod;
const { authStub } = authFixtureMod;
const { userStub } = userFixtureMod;

describe('UserAdminService', suiteBlock_1);
function suiteBlock_1() {
  let sut: UserAdminSvc, mocks: ServiceMocks;
  let service: UserAdminSvc, deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(UserAdminSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;

    const accounts = [userStub.admin, userStub.user1];
    deps.user.get.mockImplementation((targetId) => Promise.resolve(accounts.find(({ id }) => id === targetId)));
    deps.session.lockAll.mockResolvedValue();
    deps.session.invalidateAll.mockResolvedValue([]);
    deps.session.delete.mockResolvedValue();
    deps.passkey.countByUser.mockResolvedValue(0);
    deps.passkey.deleteAll.mockResolvedValue({ count: 0, sessionIds: [] });
    deps.user.getGuardianIds.mockResolvedValue([]);
    deps.user.getGuardianIdsByChild.mockResolvedValue(new Map());
    deps.user.setGuardians.mockResolvedValue({ added: [], removed: [] });
  };

  beforeEach(initHarness);
  it('admin user response includes lockedEncryption', async () => {
    mocks.lockedEncryption.get.mockResolvedValueOnce({ userId: userStub.user1.id, mode: 'pin', status: 'on' } as never);
    await expect(sut.get(authStub.admin, userStub.user1.id)).resolves.toMatchObject({ lockedEncryption: true });
    await expect(sut.get(authStub.admin, userStub.user1.id)).resolves.toMatchObject({ lockedEncryption: false });
  });

  it('admin user list says who has Locked encryption on, in one query', async () => {
    mocks.user.getList.mockResolvedValue([userStub.admin, userStub.user1]);
    mocks.lockedEncryption.getUserIds.mockResolvedValue(new Set([userStub.user1.id]));
    const users = await sut.search(authStub.admin, {});
    expect(users.map(({ id, lockedEncryption }) => ({ id, lockedEncryption }))).toEqual([
      { id: userStub.admin.id, lockedEncryption: false },
      { id: userStub.user1.id, lockedEncryption: true },
    ]);
    expect(mocks.lockedEncryption.getUserIds).toHaveBeenCalledTimes(1);
  });

  describe('account creation', suiteBlock_2);
  function suiteBlock_2() {
    it('rejects creating a user before a local administrator exists', specCase_3);
    async function specCase_3() {
      deps.user.getAdmin.mockResolvedValueOnce(undefined);
      const attempt = service.create(authStub.admin, {
        email: 'john_smith@email.com',
        name: 'John Smith',
        password: 'password',
      });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    }

    it('creates a standard user account with hashed credentials and defaults', specCase_4);
    async function specCase_4() {
      const targetUser = userStub.user1;
      deps.user.getAdmin.mockResolvedValue(userStub.admin);
      deps.user.create.mockResolvedValue(targetUser);

      const storageTag = 'user-storage-label';
      const created = await service.create(authStub.admin, {
        email: targetUser.email,
        name: targetUser.name,
        password: 'password',
        storageLabel: storageTag,
      });
      expect(created).toEqual(mapUserAdmin(targetUser));
      expect(deps.user.getAdmin).toHaveBeenCalled();
      const anyStr = expect.any(String);
      const anyVal = expect.anything();
      const expectedUser = {
        accountKind: 'standard',
        accessEndsAt: null,
        clusterGroupId: anyStr,
        email: targetUser.email,
        name: targetUser.name,
        password: anyVal,
        quotaSizeInBytes: null,
        storageLabel: storageTag,
        username: null,
      };
      expect(deps.user.create).toHaveBeenCalledWith(expectedUser);
    }

    describe('with a username and no email (FL-790)', suiteBlock_5);
    function suiteBlock_5() {
      beforeEach(() => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin);
        mocks.user.getByUsername.mockResolvedValue(void 0);
      });

      it('creates the account with no email', async () => {
        const created = { ...userStub.user1, email: '', username: 'Grandma' };
        mocks.user.create.mockResolvedValue(created);

        await expect(
          sut.create(authStub.admin, { username: 'Grandma', name: 'Grandma', password: 'password1' }),
        ).resolves.toMatchObject({ email: '', username: 'Grandma' });
        expect(mocks.user.getByEmail).not.toHaveBeenCalled();
        expect(mocks.user.getByUsername).toHaveBeenCalledWith('Grandma', { withDeleted: true });
        expect(mocks.user.create).toHaveBeenCalledWith(
          expect.objectContaining({ email: null, username: 'Grandma', password: expect.any(String) }),
        );
      });

      it('refuses a username already in use, ignoring case', async () => {
        mocks.user.getByUsername.mockResolvedValue({ ...userStub.admin, username: 'grandma' });

        await expect(
          sut.create(authStub.admin, { username: 'Grandma', name: 'Grandma', password: 'password1' }),
        ).rejects.toThrow('Username is not available');
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('needs a password of at least 8 characters', async () => {
        await expect(
          sut.create(authStub.admin, { username: 'Grandma', name: 'Grandma', password: 'short' }),
        ).rejects.toThrow('An account without email needs a password of at least 8 characters');
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('cannot send a link to choose a password', async () => {
        await expect(
          sut.create(authStub.admin, { username: 'Grandma', name: 'Grandma', password: '', passwordLink: true }),
        ).rejects.toThrow('This person has no email address');
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('refuses an account with neither email nor username', async () => {
        await expect(sut.create(authStub.admin, { name: 'Nobody', password: 'password1' })).rejects.toThrow(
          'Add an email address or a username',
        );
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('refuses a username with an @', specCase_6);
      async function specCase_6() {
        await expect(sut.create(authStub.admin, { username: 'a@b', name: 'A', password: 'password1' })).rejects.toThrow(
          'A username cannot contain @',
        );
      }
    }

    it('starts an account added without a space of its own with "Space for new people" (FL-516)', async () => {
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.create.mockResolvedValue(userStub.user1);
      mocks.systemMetadata.get.mockResolvedValue({ user: { newUserStorageQuota: 200 } });

      await sut.create(authStub.admin, { email: 'a@example.test', name: 'A', password: 'password' });
      expect(mocks.user.create).toHaveBeenLastCalledWith(expect.objectContaining({ quotaSizeInBytes: 200e9 }));

      // A space chosen for this person wins, "no limit" included.
      await sut.create(authStub.admin, {
        email: 'b@example.test',
        name: 'B',
        password: 'password',
        quotaSizeInBytes: null,
      });
      expect(mocks.user.create).toHaveBeenLastCalledWith(expect.objectContaining({ quotaSizeInBytes: null }));
    });

    describe('with a link to choose a password (FL-538)', () => {
      const mailReady = {
        notifications: { smtp: { enabled: true } },
        server: { externalDomain: 'https://photos.example.test' },
      };

      it('sets no password, emails a single-use link and sends no welcome email', async () => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin);
        mocks.user.create.mockResolvedValue(userStub.user1);
        mocks.systemMetadata.get.mockResolvedValue(mailReady);
        mocks.user.setPasswordLink.mockResolvedValue({ id: userStub.user1.id });
        mocks.crypto.randomBytes.mockReturnValue(Buffer.from('a'.repeat(32)));
        mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest'));
        mocks.email.renderEmail.mockResolvedValue({ html: '<p>link</p>', text: 'link' });

        await sut.create(authStub.admin, {
          email: userStub.user1.email,
          name: userStub.user1.name,
          password: 'ignored',
          notify: true,
          passwordLink: true,
        });

        expect(mocks.user.create).toHaveBeenCalledWith(
          expect.objectContaining({ password: '', shouldChangePassword: false }),
        );
        expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
        expect(mocks.user.setPasswordLink).toHaveBeenCalledWith(
          userStub.user1.id,
          userStub.user1.email,
          Buffer.from('digest'),
          expect.any(Date),
        );
        const token = Buffer.from('a'.repeat(32)).toString('base64url');
        expect(mocks.email.renderEmail).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              link: `https://photos.example.test/auth/choose-password#${token}`,
              isNew: true,
            }),
          }),
        );
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.SendMail,
          data: expect.objectContaining({ to: userStub.user1.email, subject: 'Choose your Frameleaf password' }),
        });
        expect(mocks.event.emit).not.toHaveBeenCalledWith('UserSignup', expect.anything());
        expect(mocks.adminAudit.create).toHaveBeenCalledWith([
          expect.objectContaining({ action: AdminAuditAction.AccountCreated }),
          expect.objectContaining({ action: AdminAuditAction.PasswordReset, detail: 'link' }),
        ]);
      });

      it('refuses before adding anyone while email is off or the server has no address', async () => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin);
        const dto = { email: 'a@example.test', name: 'A', password: '', passwordLink: true };

        await expect(sut.create(authStub.admin, dto)).rejects.toThrow('Email is not set up');

        mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: true } } });
        await expect(sut.create(authStub.admin, dto)).rejects.toThrow('needs a public address');
        expect(mocks.user.create).not.toHaveBeenCalled();
      });

      it('refuses to send a link after the destination email changes', async () => {
        mocks.systemMetadata.get.mockResolvedValue(mailReady);
        mocks.crypto.randomBytes.mockReturnValue(Buffer.alloc(32));
        mocks.user.setPasswordLink.mockResolvedValue(undefined);
        await expect(sut.sendPasswordLink(authStub.admin, userStub.user1.id)).rejects.toBeInstanceOf(ConflictException);
        expect(mocks.email.renderEmail).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(mocks.adminAudit.create).not.toHaveBeenCalled();
      });

      it('emails an existing person a new link from their page', async () => {
        mocks.user.get.mockResolvedValue(userStub.user1);
        mocks.systemMetadata.get.mockResolvedValue(mailReady);
        mocks.user.setPasswordLink.mockResolvedValue({ id: userStub.user1.id });
        mocks.crypto.randomBytes.mockReturnValue(Buffer.from('b'.repeat(32)));
        mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });

        await sut.sendPasswordLink(authStub.admin, userStub.user1.id);

        expect(mocks.email.renderEmail).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ isNew: false }) }),
        );
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.SendMail,
          data: expect.objectContaining({ subject: 'Choose a new Frameleaf password' }),
        });
      });

      it('returns a single-use setup link on a home address without email configured (FL-2382)', async () => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin);
        mocks.user.create.mockResolvedValue(userStub.user1);
        mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } });
        mocks.user.setPasswordLink.mockResolvedValue({ id: userStub.user1.id });
        mocks.crypto.randomBytes.mockReturnValue(Buffer.from('c'.repeat(32)));
        mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest-c'));

        const created = await sut.create(authStub.admin, {
          email: userStub.user1.email,
          name: userStub.user1.name,
          password: '',
          returnPasswordLink: true,
        });

        const token = Buffer.from('c'.repeat(32)).toString('base64url');
        expect(created.passwordLink).toBe(`/auth/choose-password#${token}`);
        expect(created.passwordLinkExpiresAt).toBeDefined();
        expect(mocks.user.create).toHaveBeenCalledWith(
          expect.objectContaining({ password: '', shouldChangePassword: false }),
        );
        expect(mocks.user.setPasswordLink).toHaveBeenCalledWith(
          userStub.user1.id,
          userStub.user1.email,
          Buffer.from('digest-c'),
          expect.any(Date),
        );
        expect(mocks.email.renderEmail).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(mocks.event.emit).not.toHaveBeenCalledWith('UserSignup', expect.anything());
        expect(mocks.adminAudit.create).toHaveBeenCalledWith([
          expect.objectContaining({ action: AdminAuditAction.AccountCreated }),
          expect.objectContaining({ action: AdminAuditAction.PasswordReset, detail: 'link' }),
        ]);
      });

      it('prefixes the returned setup link with the public address when one is configured (FL-2382)', async () => {
        mocks.user.getAdmin.mockResolvedValue(userStub.admin);
        mocks.user.create.mockResolvedValue(userStub.user1);
        mocks.systemMetadata.get.mockResolvedValue({
          notifications: { smtp: { enabled: false } },
          server: { externalDomain: 'https://photos.example.test/' },
        });
        mocks.user.setPasswordLink.mockResolvedValue({ id: userStub.user1.id });
        mocks.crypto.randomBytes.mockReturnValue(Buffer.from('d'.repeat(32)));
        mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest-d'));

        const created = await sut.create(authStub.admin, {
          email: userStub.user1.email,
          name: userStub.user1.name,
          password: '',
          returnPasswordLink: true,
        });

        const token = Buffer.from('d'.repeat(32)).toString('base64url');
        expect(created.passwordLink).toBe(`https://photos.example.test/auth/choose-password#${token}`);
      });

      it('creates a setup link for an existing person without email or public address (FL-2382)', async () => {
        mocks.user.get.mockResolvedValue(userStub.user1);
        mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } });
        mocks.user.setPasswordLink.mockResolvedValue({ id: userStub.user1.id });
        mocks.crypto.randomBytes.mockReturnValue(Buffer.from('e'.repeat(32)));
        mocks.crypto.hashSha256.mockReturnValue(Buffer.from('digest-e'));

        const result = await sut.createSetupLink(authStub.admin, userStub.user1.id);

        const token = Buffer.from('e'.repeat(32)).toString('base64url');
        expect(result.link).toBe(`/auth/choose-password#${token}`);
        expect(result.expiresAt).toBeDefined();
        expect(mocks.email.renderEmail).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(mocks.adminAudit.create).toHaveBeenCalledWith([
          expect.objectContaining({ action: AdminAuditAction.PasswordReset, detail: 'link' }),
        ]);
      });

      it('refuses createSetupLink when the account has no email (FL-2382)', async () => {
        mocks.user.get.mockResolvedValue({ ...userStub.user1, email: '', username: 'grandma' });
        await expect(sut.createSetupLink(authStub.admin, userStub.user1.id)).rejects.toThrow(
          'This person has no email address',
        );
        expect(mocks.user.setPasswordLink).not.toHaveBeenCalled();
      });
    });

    // FL-76: the create path accepted `pinCode` and stored it verbatim while `update`
    // hashed it, so a PIN set at creation could never verify and sat in the clear.
    it('should hash a pin code supplied at creation', async () => {
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.create.mockResolvedValue(userStub.user1);
      mocks.crypto.hashBcrypt.mockImplementation((value) => Promise.resolve(`hashed:${value as string}`));

      await sut.create(authStub.admin, {
        email: userStub.user1.email,
        name: userStub.user1.name,
        password: 'password',
        pinCode: '123456',
      });

      expect(mocks.crypto.hashBcrypt).toHaveBeenCalledWith('123456', SALT_ROUNDS);
      expect(mocks.user.create).toBeCalledWith(
        expect.objectContaining({
          password: 'hashed:password',
          pinCode: 'hashed:123456',
        }),
      );
    });

    it('should not store a pin code when none is supplied at creation', async () => {
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.create.mockResolvedValue(userStub.user1);

      await sut.create(authStub.admin, {
        email: userStub.user1.email,
        name: userStub.user1.name,
        password: 'password',
      });

      expect(mocks.user.create.mock.calls[0][0]).not.toHaveProperty('pinCode');
    });

    it('should require a password when oauth is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ oauth: { enabled: false } });

      await expect(
        sut.create(authStub.admin, {
          email: 'john_smith@email.com',
          name: 'John Smith',
          password: '',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('should create a user without a password when oauth is enabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ oauth: { enabled: true } });
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.create.mockResolvedValue(userStub.user1);

      await sut.create(authStub.admin, {
        email: userStub.user1.email,
        name: userStub.user1.name,
        password: '',
      });

      expect(mocks.user.create).toHaveBeenCalled();
      expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
    });

    it('should reject a duplicate email', async () => {
      mocks.user.getByEmail.mockResolvedValue(userStub.user1);

      await expect(
        sut.create(authStub.admin, {
          email: userStub.user1.email,
          name: userStub.user1.name,
          password: 'password',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('should reject an email held by a soft-deleted account with a 400, not a 500 (FL-76)', async () => {
      mocks.user.getByEmail.mockResolvedValue({ ...userStub.user1, deletedAt: new Date() });

      await expect(
        sut.create(authStub.admin, { email: userStub.user1.email, name: 'New', password: 'password' }),
      ).rejects.toThrow('Email is not available');

      expect(mocks.user.getByEmail).toHaveBeenCalledWith(userStub.user1.email, { withDeleted: true });
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('should reject a duplicate storage label (FL-76)', async () => {
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.getByStorageLabel.mockResolvedValue(userStub.user1);

      await expect(
        sut.create(authStub.admin, {
          email: 'new@example.com',
          name: 'New',
          password: 'password',
          storageLabel: 'label',
        }),
      ).rejects.toThrow('Storage label already in use by another account');

      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('should reject a storage label held by a soft-deleted account with a 400, not a 500 (FL-76)', async () => {
      mocks.user.getByEmail.mockResolvedValue(void 0);
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.getByStorageLabel.mockResolvedValue({ ...userStub.user1, deletedAt: new Date() });

      await expect(
        sut.create(authStub.admin, {
          email: 'new@example.com',
          name: 'New',
          password: 'password',
          storageLabel: 'label',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.user.getByStorageLabel).toHaveBeenCalledWith('label', true);
      expect(mocks.user.create).not.toHaveBeenCalled();
    });
  }
  describe('child and guest accounts (FL-814)', () => {
    const guardianA = { ...userStub.admin, id: 'guardian-a', name: 'Parent A' };
    const guardianB = { ...userStub.admin, id: 'guardian-b', name: 'Parent B', isAdmin: false };
    const child = { ...userStub.user1, id: 'child-id', name: 'Kid', accountKind: 'child' };

    beforeEach(() => {
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.getByUsername.mockResolvedValue(void 0);
      mocks.user.get.mockImplementation((id) =>
        Promise.resolve([userStub.admin, userStub.user1, guardianA, guardianB, child].find((user) => user.id === id)),
      );
      mocks.partner.get.mockResolvedValue(void 0);
      mocks.partner.create.mockResolvedValue({} as never);
      mocks.partner.remove.mockResolvedValue();
      mocks.partner.setScope.mockResolvedValue();
      mocks.partnerOrigin.countOwnerAssets.mockResolvedValue(0);
      mocks.partnerOrigin.stopBackfill.mockResolvedValue(void 0 as never);
      mocks.partnerOrigin.stopFollowing.mockResolvedValue(void 0 as never);
    });

    it('creates a child with two guardians as two partnerships, child to each guardian', async () => {
      mocks.user.create.mockResolvedValue(child);
      mocks.user.setGuardians.mockResolvedValue({ added: [guardianA.id, guardianB.id], removed: [] });
      mocks.user.getGuardianIds.mockResolvedValue([guardianA.id, guardianB.id]);

      await expect(
        sut.create(authStub.admin, {
          username: 'kid',
          name: 'Kid',
          password: 'password1',
          accountKind: 'child',
          guardianIds: [guardianA.id, guardianB.id],
        }),
      ).resolves.toMatchObject({ accountKind: 'child', guardianIds: [guardianA.id, guardianB.id] });

      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ accountKind: 'child' }));
      expect(mocks.user.setGuardians).toHaveBeenCalledWith(child.id, [guardianA.id, guardianB.id]);
      expect(mocks.partner.create).toHaveBeenCalledTimes(2);
      expect(mocks.partner.create).toHaveBeenCalledWith({ sharedById: child.id, sharedWithId: guardianA.id });
      expect(mocks.partner.create).toHaveBeenCalledWith({ sharedById: child.id, sharedWithId: guardianB.id });
      // everything in scope: no scope is set on a new partnership
      expect(mocks.partner.setScope).not.toHaveBeenCalled();
    });

    it("ends a new guardian's Locked grant before partner setup, so a failed setup leaves no grant (FL-2023)", async () => {
      const ended = vi.spyOn(LockedEncryptionService.prototype, 'onPartnershipEnded');
      mocks.user.create.mockResolvedValue(child);
      mocks.user.setGuardians.mockResolvedValue({ added: [guardianA.id], removed: [] });
      mocks.partner.create.mockRejectedValue(new Error('setup failed'));

      await expect(
        sut.create(authStub.admin, {
          username: 'kid',
          name: 'Kid',
          password: 'password1',
          accountKind: 'child',
          guardianIds: [guardianA.id],
        }),
      ).rejects.toThrow('setup failed');

      expect(ended).toHaveBeenCalledWith(child.id, guardianA.id);
      ended.mockRestore();
    });

    it('refuses a child without a guardian', async () => {
      await expect(
        sut.create(authStub.admin, { username: 'kid', name: 'Kid', password: 'password1', accountKind: 'child' }),
      ).rejects.toThrow('A child account needs at least one adult guardian');
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('refuses a child account as a guardian', async () => {
      await expect(
        sut.create(authStub.admin, {
          username: 'kid2',
          name: 'Kid 2',
          password: 'password1',
          accountKind: 'child',
          guardianIds: [child.id],
        }),
      ).rejects.toThrow('A guardian must be an adult, not a child account');
      expect(mocks.user.create).not.toHaveBeenCalled();
    });

    it('refuses a guardian who is not on this server', async () => {
      await expect(
        sut.create(authStub.admin, {
          username: 'kid',
          name: 'Kid',
          password: 'password1',
          accountKind: 'child',
          guardianIds: ['00000000-0000-4000-8000-000000000000'],
        }),
      ).rejects.toThrow('A guardian must be another person on this server');
    });

    it('refuses guardians for an account that is not a child', async () => {
      await expect(
        sut.create(authStub.admin, {
          email: 'adult@example.test',
          name: 'Adult',
          password: 'password1',
          guardianIds: [guardianA.id],
        }),
      ).rejects.toThrow('Only a child account has guardians');
    });

    it('starts a guest with uploads paused and no space, with an end date', async () => {
      const accessEndsAt = new Date('2027-02-01T00:00:00.000Z');
      mocks.user.create.mockResolvedValue({ ...userStub.user1, accountKind: 'guest', accessEndsAt });

      await sut.create(authStub.admin, {
        email: 'guest@example.test',
        name: 'Guest',
        password: 'password1',
        accountKind: 'guest',
        accessEndsAt,
      });

      expect(mocks.user.create).toHaveBeenCalledWith(
        expect.objectContaining({ accountKind: 'guest', uploadsPaused: true, quotaSizeInBytes: 0, accessEndsAt }),
      );
      expect(mocks.partner.create).not.toHaveBeenCalled();
    });

    it('keeps a space an administrator chose for a guest', async () => {
      mocks.user.create.mockResolvedValue({ ...userStub.user1, accountKind: 'guest' });
      await sut.create(authStub.admin, {
        email: 'guest@example.test',
        name: 'Guest',
        password: 'password1',
        accountKind: 'guest',
        quotaSizeInBytes: 1000,
      });
      expect(mocks.user.create).toHaveBeenCalledWith(expect.objectContaining({ quotaSizeInBytes: 1000 }));
    });

    it("ends a removed guardian's partnership and starts the new one", async () => {
      mocks.user.update.mockResolvedValue(child);
      mocks.user.setGuardians.mockResolvedValue({ added: [guardianB.id], removed: [guardianA.id] });
      mocks.partner.get.mockImplementation(({ sharedWithId }) =>
        Promise.resolve(sharedWithId === guardianA.id ? ({} as never) : undefined),
      );

      await sut.update(authStub.admin, child.id, { guardianIds: [guardianB.id] });

      // the same removal as PartnerService.remove: a legacy release behind it is revoked with the row
      expect(mocks.legacyContact.revokeReleases).toHaveBeenCalledWith(child.id, guardianA.id);
      expect(mocks.legacyContact.removePartnership).toHaveBeenCalledWith(child.id, guardianA.id);
      expect(mocks.partner.create).toHaveBeenCalledWith({ sharedById: child.id, sharedWithId: guardianB.id });
      expect(mocks.user.update).toHaveBeenCalledWith(
        child.id,
        expect.not.objectContaining({ guardianIds: expect.anything() }),
      );
    });

    it('signs a guest out at once when their end date is set in the past', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.session.invalidateAll.mockResolvedValue(['session-1']);

      await sut.update(authStub.admin, userStub.user1.id, { accessEndsAt: new Date('2020-01-01T00:00:00.000Z') });

      expect(mocks.session.invalidateAll).toHaveBeenCalledWith({ userId: userStub.user1.id });
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-1' });
    });

    it('extends access without signing anyone out or deleting anything', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);

      await sut.update(authStub.admin, userStub.user1.id, { accessEndsAt: null });

      expect(mocks.user.update).toHaveBeenCalledWith(
        userStub.user1.id,
        expect.objectContaining({ accessEndsAt: null }),
      );
      expect(mocks.session.invalidateAll).not.toHaveBeenCalled();
      expect(mocks.user.delete).not.toHaveBeenCalled();
    });
  });

  describe('account updates', suiteBlock_7);
  function suiteBlock_7() {
    describe('username and email (FL-790)', () => {
      it('refuses a username another account has', async () => {
        mocks.user.getByUsername.mockResolvedValue({ ...userStub.admin, username: 'grandma' });
        await expect(sut.update(authStub.admin, userStub.user1.id, { username: 'Grandma' })).rejects.toThrow(
          'Username is not available',
        );
        expect(mocks.user.update).not.toHaveBeenCalled();
      });

      it('removes the email of an account that has a username', async () => {
        mocks.user.getByUsername.mockResolvedValue(void 0);
        mocks.user.update.mockResolvedValue({ ...userStub.user1, email: '', username: 'grandma' });
        await expect(
          sut.update(authStub.admin, userStub.user1.id, { username: 'grandma', email: null }),
        ).resolves.toMatchObject({ email: '', username: 'grandma' });
        expect(mocks.user.update).toHaveBeenCalledWith(
          userStub.user1.id,
          expect.objectContaining({ email: null, username: 'grandma' }),
        );
      });

      it('keeps an email or a username on every account', async () => {
        await expect(sut.update(authStub.admin, userStub.user1.id, { email: null })).rejects.toThrow(
          'Add an email address or a username',
        );
        expect(mocks.user.update).not.toHaveBeenCalled();
      });

      it('lets an administrator set a new password for an account without email', async () => {
        mocks.user.get.mockResolvedValue({ ...userStub.user1, email: '', username: 'grandma' });
        mocks.user.update.mockResolvedValue({ ...userStub.user1, email: '', username: 'grandma' });
        mocks.crypto.hashBcrypt.mockResolvedValue('hashed');
        await sut.update(authStub.admin, userStub.user1.id, { password: 'new-password' });
        expect(mocks.user.update).toHaveBeenCalledWith(
          userStub.user1.id,
          expect.objectContaining({ password: 'hashed' }),
        );
      });

      it('cannot email a link to choose a password to an account without email', async () => {
        mocks.user.get.mockResolvedValue({ ...userStub.user1, email: '', username: 'grandma' });
        await expect(sut.sendPasswordLink(authStub.admin, userStub.user1.id)).rejects.toThrow(
          'This person has no email address',
        );
        expect(mocks.user.setPasswordLink).not.toHaveBeenCalled();
      });
    });

    // FL-721 (spec §10, owner): clearing or changing the PIN would leave the files unopenable
    it.each([{ pinCode: null }, { pinCode: '654321' }])(
      'admin update with %j returns 409 while encryption is on',
      async (dto) => {
        mocks.lockedEncryption.get.mockResolvedValue({ userId: userStub.user1.id, mode: 'pin', status: 'on' } as never);

        await expect(sut.update(authStub.admin, userStub.user1.id, dto)).rejects.toBeInstanceOf(ConflictException);
        expect(mocks.user.update).not.toHaveBeenCalled();
        expect(mocks.session.lockAll).not.toHaveBeenCalled();
      },
    );

    it('admin update leaves other fields editable while encryption is on', async () => {
      mocks.lockedEncryption.get.mockResolvedValue({ userId: userStub.user1.id, mode: 'pin', status: 'on' } as never);
      mocks.user.update.mockResolvedValue(userStub.user1);
      await expect(sut.update(authStub.admin, userStub.user1.id, { name: 'New name' })).resolves.toBeDefined();
    });

    // FL-34 (ported from PR131 bb70ad841f): a credential reset revokes the target's elevation everywhere
    it.each([{ pinCode: null }, { pinCode: '654321' }, { password: 'new-password' }])(
      'revokes only the target user elevation after a credential update: %j',
      async (dto) => {
        mocks.user.update.mockResolvedValue(userStub.user1);
        mocks.session.lockAll.mockResolvedValue();

        await sut.update(authStub.admin, userStub.user1.id, dto);

        expect(mocks.session.lockAll).toHaveBeenCalledWith(userStub.user1.id);
        expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_session_lock', userStub.user1.id);
      },
    );

    it("recounts the user's usage, with develop artifacts where the fork schema can be used, when the quota changes (FL-304)", async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.assetDevelop.syncUsage.mockResolvedValue(true);
      await sut.update(authStub.admin, userStub.user1.id, { quotaSizeInBytes: 1024 });
      expect(mocks.assetDevelop.syncUsage).toHaveBeenCalledWith(userStub.user1.id);
      expect(mocks.user.syncUsage).not.toHaveBeenCalled();

      mocks.assetDevelop.syncUsage.mockResolvedValue(false);
      await sut.update(authStub.admin, userStub.user1.id, { quotaSizeInBytes: 1024 });
      expect(mocks.user.syncUsage).toHaveBeenCalledExactlyOnceWith(userStub.user1.id);
    });

    it('validates email and storage label uniqueness without locking sessions on regular updates', specCase_8);
    async function specCase_8() {
      const patch = { shouldChangePassword: true, email: 'frameleaf@test.com', storageLabel: 'storage_label' };
      deps.user.getByEmail.mockResolvedValue(undefined);
      deps.user.getByStorageLabel.mockResolvedValue(undefined);
      deps.user.update.mockResolvedValue(userStub.user1);
      await service.update(authStub.user1, userStub.user1.id, patch);
      expect(deps.user.getByEmail).toHaveBeenCalledWith(patch.email, { withDeleted: true });
      expect(deps.user.getByStorageLabel).toHaveBeenCalledWith(patch.storageLabel, true);
      expect(deps.session.lockAll).not.toHaveBeenCalled();
      expect(deps.websocket.clientSend).not.toHaveBeenCalled();
    }
    it('normalizes an empty storageLabel string to null', specCase_9);
    async function specCase_9() {
      deps.user.update.mockResolvedValue(userStub.user1);
      await service.update(authStub.admin, userStub.user1.id, { storageLabel: '' });
      const expectedPatch = { storageLabel: null, updatedAt: expect.any(Date) };
      expect(deps.user.update).toHaveBeenCalledWith(userStub.user1.id, expectedPatch);
    }
    it('rejects changing an email to an address owned by another account', specCase_10);
    async function specCase_10() {
      deps.user.get.mockResolvedValue(userStub.user1);
      deps.user.getByEmail.mockResolvedValue(userStub.admin);
      const patch = { id: userStub.user1.id, email: 'updated@test.com' };
      const attempt = service.update(authStub.admin, userStub.user1.id, patch);
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.user.update).not.toHaveBeenCalled();
    }
    it('should not change an email to one a soft-deleted account holds (FL-76)', async () => {
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.user.getByEmail.mockResolvedValue({ ...userStub.admin, deletedAt: new Date() });

      await expect(sut.update(authStub.admin, userStub.user1.id, { email: userStub.admin.email })).rejects.toThrow(
        'Email is not available',
      );

      expect(mocks.user.getByEmail).toHaveBeenCalledWith(userStub.admin.email, { withDeleted: true });
      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('rejects assigning a storageLabel already claimed by another user', specCase_11);
    async function specCase_11() {
      deps.user.get.mockResolvedValue(userStub.user1);
      deps.user.getByStorageLabel.mockResolvedValue(userStub.admin);
      const attempt = service.update(authStub.admin, userStub.user1.id, {
        storageLabel: 'admin',
      });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.user.update).not.toHaveBeenCalled();
    }
    it('should not let an admin change their own admin status', async () => {
      mocks.user.get.mockResolvedValue(userStub.admin);

      await expect(sut.update(authStub.admin, userStub.admin.id, { isAdmin: false })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    // FL-76: an admin-set PIN is hashed on this path; the matching create path is covered above.
    it('should hash a pin code and lock the account sessions', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.crypto.hashBcrypt.mockImplementation((value) => Promise.resolve(`hashed:${value as string}`));

      await sut.update(authStub.admin, userStub.user1.id, { pinCode: '123456' });

      expect(mocks.crypto.hashBcrypt).toHaveBeenCalledWith('123456', SALT_ROUNDS);
      expect(mocks.user.update).toHaveBeenCalledWith(userStub.user1.id, {
        pinCode: 'hashed:123456',
        updatedAt: expect.any(Date),
      });
      expect(mocks.session.lockAll).toHaveBeenCalledWith(userStub.user1.id);
    });

    it('should clear a pin code and lock the account sessions', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);

      await sut.update(authStub.admin, userStub.user1.id, { pinCode: null });

      expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
      expect(mocks.user.update).toHaveBeenCalledWith(userStub.user1.id, {
        pinCode: null,
        updatedAt: expect.any(Date),
      });
      expect(mocks.session.lockAll).toHaveBeenCalledWith(userStub.user1.id);
    });

    it('should leave sessions alone when the update does not mention the pin code', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);

      await sut.update(authStub.admin, userStub.user1.id, { name: 'New name' });

      expect(mocks.session.lockAll).not.toHaveBeenCalled();
    });

    it('revokes all active sessions when an admin resets a user password', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed-pw');
      mocks.session.invalidateAll.mockResolvedValue(['sess-1', 'sess-2']);

      await sut.update(authStub.admin, userStub.user1.id, { password: 'new-strong-password' });

      expect(mocks.session.invalidateAll).toHaveBeenCalledWith({ userId: userStub.user1.id });
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'sess-1' });
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'sess-2' });
    });

    it('rejects updating a non-existent user', specCase_12);
    async function specCase_12() {
      deps.user.get.mockResolvedValueOnce(undefined);
      const attempt = service.update(authStub.admin, userStub.user1.id, { shouldChangePassword: true });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    }
  }
  describe('account deletion', suiteBlock_13);
  function suiteBlock_13() {
    it('throws BadRequestException when the target user does not exist', specCase_14);
    async function specCase_14() {
      deps.user.get.mockResolvedValue(undefined);
      await expect(service.delete(authStub.admin, 'not-found', {})).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.user.delete).not.toHaveBeenCalled();
    }
    it('forbids deleting an administrator account', specCase_15);
    async function specCase_15() {
      await expect(service.delete(authStub.admin, userStub.admin.id, {})).rejects.toBeInstanceOf(ForbiddenException);
    }
    it('forbids deleting the caller own account', specCase_16);
    async function specCase_16() {
      const self = UserFactory.create({ isAdmin: false });
      const caller = AuthFactory.create(self);
      deps.user.get.mockResolvedValue(self);
      await expect(service.delete(caller, self.id, {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(deps.user.delete).not.toHaveBeenCalled();
    }
    it('deletes an account that had been the master-user deduplication account (universal storage)', specCase_1);
    async function specCase_1() {
      deps.user.get.mockResolvedValue(userStub.user1);
      deps.user.update.mockResolvedValue(userStub.user1);
      deps.systemMetadata.get.mockResolvedValue({
        physicalDeduplication: { enabled: true, masterUserId: userStub.user1.id },
      });

      await expect(service.delete(authStub.admin, userStub.user1.id, { force: true })).resolves.toBeDefined();
      expect(deps.user.update).toHaveBeenCalled();
    }

    it('soft-deletes a standard user by setting status Deleted and deletedAt', specCase_17);
    async function specCase_17() {
      const targetUser = userStub.user1;
      deps.user.get.mockResolvedValue(targetUser);
      deps.user.update.mockResolvedValue(targetUser);
      const deleted = await service.delete(authStub.admin, targetUser.id, {});
      expect(deleted).toEqual(mapUserAdmin(targetUser));
      const softDeletePatch = { deletedAt: expect.any(Date), status: UserStatus.Deleted };
      expect(deps.user.update).toHaveBeenCalledWith(targetUser.id, softDeletePatch);
    }
    it.each([false, true])(
      'deletes when the typed email matches the account, ignoring case and spaces (force %s, FL-146 CC-32)',
      async (force) => {
        mocks.user.get.mockResolvedValue(userStub.user1);
        mocks.user.update.mockResolvedValue(userStub.user1);

        await expect(
          sut.delete(
            authStub.admin,
            userStub.user1.id,
            UserAdminDeleteDto.schema.parse({
              force,
              confirmEmail: `  ${userStub.user1.email.toUpperCase()}  `,
            }),
          ),
        ).resolves.toEqual(mapUserAdmin(userStub.user1));
      },
    );

    it.each([false, true])(
      'refuses and changes nothing when the typed email is another account’s (force %s, FL-146 CC-32)',
      async (force) => {
        mocks.user.get.mockResolvedValue(userStub.user1);

        await expect(
          sut.delete(authStub.admin, userStub.user1.id, { force, confirmEmail: 'someone-else@example.com' }),
        ).rejects.toThrow('The email typed does not match this account');
        expect(mocks.album.softDeleteAll).not.toHaveBeenCalled();
        expect(mocks.user.update).not.toHaveBeenCalled();
        expect(mocks.session.invalidateAll).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      },
    );

    it("should sign out the account's devices, so a restored account signs in again (FL-76)", async () => {
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.session.invalidateAll.mockResolvedValue(['account-session']);

      await sut.delete(authStub.admin, userStub.user1.id, {});

      expect(mocks.session.invalidateAll).toHaveBeenCalledWith({ userId: userStub.user1.id });
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'account-session' });
    });

    it('should leave sessions alone when the account cannot be deleted', async () => {
      await expect(sut.delete(authStub.admin, userStub.admin.id, {})).rejects.toBeInstanceOf(ForbiddenException);

      expect(mocks.session.invalidateAll).not.toHaveBeenCalled();
    });

    it('marks status Removing and queues immediate deletion when force is true', specCase_18);
    async function specCase_18() {
      const targetUser = userStub.user1;
      deps.user.get.mockResolvedValue(targetUser);
      deps.user.update.mockResolvedValue(targetUser);

      const deleted = await service.delete(authStub.admin, targetUser.id, { force: true });
      expect(deleted).toEqual(mapUserAdmin(targetUser));
      const immediatePatch = { deletedAt: expect.any(Date), status: UserStatus.Removing };
      expect(deps.user.update).toHaveBeenCalledWith(targetUser.id, immediatePatch);
      const deleteJob = { data: { id: targetUser.id, force: true }, name: JobName.UserDelete };
      expect(deps.job.queue).toHaveBeenCalledWith(deleteJob);
    }
  }

  describe('account restoration', suiteBlock_19);
  function suiteBlock_19() {
    it('throws BadRequestException when restoring an unknown user', specCase_20);
    async function specCase_20() {
      deps.user.get.mockResolvedValue(undefined);

      await expect(service.restore(authStub.admin, userStub.admin.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.user.update).not.toHaveBeenCalled();
    }

    it('restores a deleted user and announces restored shared album memberships (FL-2070)', specCase_21);
    async function specCase_21() {
      const targetUser = userStub.user1;
      deps.user.get.mockResolvedValue(targetUser);
      deps.album.restoreAll.mockResolvedValue([{ albumId: 'album', userId: 'member', role: AlbumUserRole.Viewer }]);
      deps.user.restore.mockResolvedValue(targetUser);

      const restored = await service.restore(authStub.admin, targetUser.id);
      expect(restored).toEqual(mapUserAdmin(targetUser));
      expect(deps.user.restore).toHaveBeenCalledWith(targetUser.id);
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('AlbumUserUpdateV1', 'member', {
        albumId: 'album',
        userId: 'member',
        role: AlbumUserRole.Viewer,
      });
    }
  }

  describe('updatePreferences (FL-77 admin casting permission)', () => {
    const storedPreferences = (value: Record<string, unknown>) =>
      [{ key: UserMetadataKey.Preferences, value }] as unknown as UserMetadataItem[];

    beforeEach(() => {
      mocks.user.upsertMetadata.mockResolvedValue();
    });

    it("should turn casting off for a user without overwriting the user's own choice", async () => {
      mocks.user.getMetadata.mockResolvedValue(storedPreferences({ cast: { gCastEnabled: true } }));

      await expect(
        sut.updatePreferences(authStub.admin, userStub.user1.id, { cast: { adminDisabled: true } }),
      ).resolves.toMatchObject({ cast: { gCastEnabled: false, adminDisabled: true } });
      // the third argument is the preferences-lock transaction (FL-67); the unit mock passes undefined
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        userStub.user1.id,
        { key: UserMetadataKey.Preferences, value: { cast: { gCastEnabled: true, adminDisabled: true } } },
        undefined,
      );
    });

    it("tells the account's open sessions to read their preferences again (FL-146, FL-77)", async () => {
      mocks.user.getMetadata.mockResolvedValue(storedPreferences({}));

      await sut.updatePreferences(authStub.admin, userStub.user1.id, { cast: { adminDisabled: true } });

      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_user_preferences_update', userStub.user1.id);
    });

    it('keeps a saved change when the sessions cannot be told (FL-146, FL-77)', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedPreferences({}));
      mocks.websocket.clientSend.mockImplementation(() => {
        throw new Error('socket down');
      });

      await expect(
        sut.updatePreferences(authStub.admin, userStub.user1.id, { cast: { adminDisabled: true } }),
      ).resolves.toMatchObject({ cast: { adminDisabled: true } });
      expect(mocks.user.upsertMetadata).toHaveBeenCalled();
    });

    it("should let the user's own choice apply again when casting is allowed", async () => {
      mocks.user.getMetadata.mockResolvedValue(
        storedPreferences({ cast: { gCastEnabled: true, adminDisabled: true } }),
      );

      await expect(
        sut.updatePreferences(authStub.admin, userStub.user1.id, { cast: { adminDisabled: false } }),
      ).resolves.toMatchObject({ cast: { gCastEnabled: true, adminDisabled: false } });
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        userStub.user1.id,
        { key: UserMetadataKey.Preferences, value: { cast: { gCastEnabled: true } } },
        undefined,
      );
    });

    it('should report the administrator decision from getPreferences', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedPreferences({ cast: { adminDisabled: true } }));

      await expect(sut.getPreferences(authStub.admin, userStub.user1.id)).resolves.toMatchObject({
        cast: { gCastEnabled: false, adminDisabled: true },
      });
    });
  });

  describe('updatePreferences (FL-77 account preferences editor)', () => {
    const storedPreferences = (value: Record<string, unknown>) =>
      [{ key: UserMetadataKey.Preferences, value }] as unknown as UserMetadataItem[];
    const personId = 'c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c';

    beforeEach(() => {
      mocks.user.upsertMetadata.mockResolvedValue();
    });

    it('should report a revision that a following save can send back', async () => {
      const metadata = storedPreferences({ memories: { duration: 9 } });
      mocks.user.getMetadata.mockResolvedValue(metadata);

      const loaded = await sut.getPreferences(authStub.admin, userStub.user1.id);
      expect(loaded.revision).toBe(getPreferencesRevision(getPreferences(metadata)));

      const saved = await sut.updatePreferences(authStub.admin, userStub.user1.id, {
        expectedRevision: loaded.revision,
        download: { archiveSize: 1_234_567 },
        people: { minimumFaces: 4 },
      });
      expect(saved).toMatchObject({ download: { archiveSize: 1_234_567 }, people: { minimumFaces: 4 } });
      expect(saved.revision).not.toBe(loaded.revision);
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        userStub.user1.id,
        {
          key: UserMetadataKey.Preferences,
          value: { memories: { duration: 9 }, people: { minimumFaces: 4 }, download: { archiveSize: 1_234_567 } },
        },
        undefined,
      );
      expect(mocks.database.withUserPreferencesLock).toHaveBeenCalledWith(userStub.user1.id, expect.any(Function));
    });

    it('should reject a save made against preferences that changed since they were loaded', async () => {
      const loaded = getPreferencesRevision(getPreferences([]));
      mocks.user.getMetadata.mockResolvedValue(storedPreferences({ emailNotifications: { enabled: false } }));

      await expect(
        sut.updatePreferences(authStub.admin, userStub.user1.id, {
          expectedRevision: loaded,
          emailNotifications: { enabled: true },
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it("should never show or rewrite the account's Locked choices", async () => {
      mocks.user.getMetadata.mockResolvedValue(
        storedPreferences({ privacy: { suppression: { personIds: [personId] } } }),
      );

      await expect(sut.getPreferences(authStub.admin, userStub.user1.id)).resolves.toMatchObject({
        privacy: { suppression: { personIds: [], tagIds: [], petIds: [] } },
      });

      const saved = await sut.updatePreferences(authStub.admin, userStub.user1.id, {
        privacy: { suppression: { personIds: [] } },
        ratings: { enabled: false },
      });
      expect(saved.privacy.suppression.personIds).toEqual([]);
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        userStub.user1.id,
        {
          key: UserMetadataKey.Preferences,
          value: { ratings: { enabled: false }, privacy: { suppression: { personIds: [personId] } } },
        },
        undefined,
      );
    });
  });

  describe('getStatistics', () => {
    it("should refuse another user's Locked statistics, even to an elevated administrator (FL-34)", async () => {
      const auth = authStub.adminWithElevatedPermission;

      await expect(
        sut.getStatistics(auth, userStub.user1.id, { visibility: AssetVisibility.Locked }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.asset.getStatistics).not.toHaveBeenCalled();
    });

    it('should refuse the administrator their own Locked statistics without an elevated session', async () => {
      await expect(
        sut.getStatistics(authStub.admin, authStub.admin.user.id, { visibility: AssetVisibility.Locked }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.asset.getStatistics).not.toHaveBeenCalled();
    });

    it('should count other visibilities as before', async () => {
      mocks.asset.getStatistics.mockResolvedValue({ image: 1, video: 2, audio: 0, other: 0 } as any);

      await sut.getStatistics(authStub.admin, userStub.user1.id, { visibility: AssetVisibility.Timeline });
      expect(mocks.asset.getStatistics).toHaveBeenCalledWith(userStub.user1.id, {
        visibility: AssetVisibility.Timeline,
      });
    });
  });

  describe('getSessions (FL-76)', () => {
    it("marks the administrator's own session as current on their own account", async () => {
      const auth = authStub.adminWithElevatedPermission;
      const session = SessionFactory.create({ userId: userStub.admin.id, id: auth.session!.id });
      mocks.session.getByUserId.mockResolvedValue([session]);

      const [result] = await sut.getSessions(auth, userStub.admin.id);

      expect(result.current).toBe(true);
    });

    it("never marks another account's session as current", async () => {
      const auth = authStub.adminWithElevatedPermission;
      const session = SessionFactory.create({ userId: userStub.user1.id });
      mocks.session.getByUserId.mockResolvedValue([session]);

      const [result] = await sut.getSessions(auth, userStub.user1.id);

      expect(result.current).toBe(false);
    });
  });

  describe('deleteSession (FL-76)', () => {
    it('revokes a session that belongs to the account', async () => {
      const session = SessionFactory.create({ userId: userStub.user1.id });
      mocks.session.getByUserId.mockResolvedValue([session]);

      await sut.deleteSession(authStub.admin, userStub.user1.id, session.id);

      expect(mocks.session.delete).toHaveBeenCalledWith(session.id);
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: session.id });
    });

    it('refuses a session id that belongs to a different account', async () => {
      const foreignSession = SessionFactory.create({ userId: userStub.admin.id });
      mocks.session.getByUserId.mockResolvedValue([]);

      await expect(sut.deleteSession(authStub.admin, userStub.user1.id, foreignSession.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.session.delete).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('SessionDelete', expect.anything());
    });
  });

  describe('administrator history (FL-76)', () => {
    const entry = (action: AdminAuditAction, detail: string | null = null) => ({
      userId: userStub.user1.id,
      actorId: authStub.admin.user.id,
      action,
      subject: userStub.user1.name,
      detail,
    });

    it('records who created an account', async () => {
      mocks.user.getAdmin.mockResolvedValue(userStub.admin);
      mocks.user.create.mockResolvedValue(userStub.user1);

      await sut.create(authStub.admin, { email: userStub.user1.email, name: userStub.user1.name, password: 'secret' });

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.AccountCreated)]);
    });

    it('records role, quota and storage label changes as separate entries', async () => {
      mocks.user.update.mockResolvedValue({
        ...userStub.user1,
        isAdmin: true,
        quotaSizeInBytes: 1024,
        storageLabel: 'label',
      });

      await sut.update(authStub.admin, userStub.user1.id, {
        isAdmin: true,
        quotaSizeInBytes: 1024,
        storageLabel: 'label',
      });

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        entry(AdminAuditAction.AdminGranted),
        entry(AdminAuditAction.QuotaChanged, '1024'),
        entry(AdminAuditAction.StorageLabelChanged, 'label'),
      ]);
    });

    it('records pausing and resuming new uploads (FL-538)', async () => {
      mocks.user.get.mockResolvedValue({ ...userStub.user1, uploadsPaused: false });
      mocks.user.update.mockResolvedValue({ ...userStub.user1, uploadsPaused: true });
      await sut.update(authStub.admin, userStub.user1.id, { uploadsPaused: true });
      expect(mocks.user.update).toHaveBeenCalledWith(
        userStub.user1.id,
        expect.objectContaining({ uploadsPaused: true }),
      );
      expect(mocks.adminAudit.create).toHaveBeenLastCalledWith([
        entry(AdminAuditAction.AccountUpdated, 'uploads-paused'),
      ]);

      mocks.user.get.mockResolvedValue({ ...userStub.user1, uploadsPaused: true });
      mocks.user.update.mockResolvedValue({ ...userStub.user1, uploadsPaused: false });
      await sut.update(authStub.admin, userStub.user1.id, { uploadsPaused: false });
      expect(mocks.adminAudit.create).toHaveBeenLastCalledWith([
        entry(AdminAuditAction.AccountUpdated, 'uploads-resumed'),
      ]);
    });

    it('records a password reset without the password', async () => {
      mocks.user.update.mockResolvedValue({ ...userStub.user1, shouldChangePassword: true });
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed');

      await sut.update(authStub.admin, userStub.user1.id, { password: 'new-password', shouldChangePassword: true });

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.PasswordReset, 'change-required')]);
      expect(JSON.stringify(mocks.adminAudit.create.mock.calls)).not.toContain('new-password');
      expect(JSON.stringify(mocks.adminAudit.create.mock.calls)).not.toContain('hashed');
    });

    it('records a PIN reset and a PIN set without the PIN', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed');

      await sut.update(authStub.admin, userStub.user1.id, { pinCode: null });
      await sut.update(authStub.admin, userStub.user1.id, { pinCode: '123456' });

      expect(mocks.adminAudit.create).toHaveBeenNthCalledWith(1, [entry(AdminAuditAction.PinReset)]);
      expect(mocks.adminAudit.create).toHaveBeenNthCalledWith(2, [entry(AdminAuditAction.PinSet)]);
      expect(JSON.stringify(mocks.adminAudit.create.mock.calls)).not.toContain('123456');
    });

    it('records nothing when an update changes nothing', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);

      await sut.update(authStub.admin, userStub.user1.id, { name: userStub.user1.name });

      expect(mocks.adminAudit.create).not.toHaveBeenCalled();
    });

    it('records a deletion with its recovery period', async () => {
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.user.update.mockResolvedValue(userStub.user1);

      await sut.delete(authStub.admin, userStub.user1.id, {});

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.AccountDeleted, '7')]);
    });

    it('records a permanent removal', async () => {
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.user.update.mockResolvedValue(userStub.user1);

      await sut.delete(authStub.admin, userStub.user1.id, { force: true });

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.AccountRemovalScheduled)]);
    });

    it('records a restore', async () => {
      mocks.album.restoreAll.mockResolvedValue([]);
      mocks.user.restore.mockResolvedValue(userStub.user1);

      await sut.restore(authStub.admin, userStub.user1.id);

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.AccountRestored)]);
    });

    it('records the device an administrator signed out', async () => {
      const session = SessionFactory.create({ userId: userStub.user1.id, deviceOS: 'iOS', deviceType: 'iPhone' });
      mocks.session.getByUserId.mockResolvedValue([session]);

      await sut.deleteSession(authStub.admin, userStub.user1.id, session.id);

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.SessionRevoked, 'iOS · iPhone')]);
    });

    it('records turning casting off on its own, not as a preferences change', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.user.upsertMetadata.mockResolvedValue();

      await sut.updatePreferences(authStub.admin, userStub.user1.id, { cast: { adminDisabled: true } });

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(AdminAuditAction.CastingDisabled)]);
    });

    it('records which preference sections a save changed', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.user.upsertMetadata.mockResolvedValue();

      await sut.updatePreferences(authStub.admin, userStub.user1.id, {
        download: { archiveSize: 1_234_567 },
        ratings: { enabled: false },
      });

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        entry(AdminAuditAction.PreferencesUpdated, 'download,ratings'),
      ]);
    });

    it('never fails the change when recording it fails', async () => {
      mocks.album.restoreAll.mockResolvedValue([]);
      mocks.user.restore.mockResolvedValue(userStub.user1);
      mocks.adminAudit.create.mockRejectedValue(new Error('database unavailable'));

      await expect(sut.restore(authStub.admin, userStub.user1.id)).resolves.toEqual(mapUserAdmin(userStub.user1));
    });

    describe('getHistory', () => {
      const row = (createdAt: string) => ({
        id: newUuidV7(),
        userId: userStub.user1.id,
        actorId: authStub.admin.user.id,
        actorName: userStub.admin.name,
        libraryId: null,
        action: AdminAuditAction.PinReset,
        subject: userStub.user1.name,
        detail: null,
        createdAt: new Date(createdAt),
      });

      it('returns one page, newest first, and says an older page exists', async () => {
        const rows = [
          row('2026-09-03T00:00:00.000Z'),
          row('2026-09-02T00:00:00.000Z'),
          row('2026-09-01T00:00:00.000Z'),
        ];
        mocks.adminAudit.getByUserId.mockResolvedValue(rows);
        const before = newUuidV7();

        const result = await sut.getHistory(authStub.admin, userStub.user1.id, { before, take: 2 });

        expect(mocks.adminAudit.getByUserId).toHaveBeenCalledWith(userStub.user1.id, { before, take: 3 });
        expect(result.hasMore).toBe(true);
        expect(result.events).toEqual([
          expect.objectContaining({ id: rows[0].id, createdAt: '2026-09-03T00:00:00.000Z', actorName: 'admin_name' }),
          expect.objectContaining({ id: rows[1].id, createdAt: '2026-09-02T00:00:00.000Z' }),
        ]);
      });

      it('reports the last page', async () => {
        mocks.adminAudit.getByUserId.mockResolvedValue([row('2026-09-01T00:00:00.000Z')]);

        const result = await sut.getHistory(authStub.admin, userStub.user1.id, {});

        expect(mocks.adminAudit.getByUserId).toHaveBeenCalledWith(userStub.user1.id, { before: undefined, take: 51 });
        expect(result).toMatchObject({ hasMore: false, events: [expect.objectContaining({ action: 'pin-reset' })] });
      });

      it('refuses an unknown account', async () => {
        mocks.user.get.mockResolvedValue(void 0);

        await expect(sut.getHistory(authStub.admin, 'not-found', {})).rejects.toBeInstanceOf(BadRequestException);
        expect(mocks.adminAudit.getByUserId).not.toHaveBeenCalled();
      });
    });
  });

  describe('getPinCodeState (FL-76 CC-30)', () => {
    it('says whether the account has a PIN, and nothing else', async () => {
      mocks.user.hasPinCode.mockResolvedValue(true);

      await expect(sut.getPinCodeState(authStub.admin, 'user-1')).resolves.toStrictEqual({
        pinCode: true,
        twoFactorEnabled: false,
        passkeys: 0,
      });
      expect(mocks.user.hasPinCode).toHaveBeenCalledWith('user-1');
      expect(mocks.user.getForPinCode).not.toHaveBeenCalled();
    });

    it('says so when the account has no PIN', async () => {
      mocks.user.hasPinCode.mockResolvedValue(false);

      await expect(sut.getPinCodeState(authStub.admin, 'user-1')).resolves.toStrictEqual({
        pinCode: false,
        twoFactorEnabled: false,
        passkeys: 0,
      });
    });

    it('throws for an unknown account', async () => {
      mocks.user.hasPinCode.mockResolvedValue(undefined);

      await expect(sut.getPinCodeState(authStub.admin, 'user-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('says whether two-step sign-in is on (FL-793)', async () => {
      mocks.user.hasPinCode.mockResolvedValue(false);
      mocks.user.getTwoFactor.mockResolvedValue({
        userId: 'user-1',
        secret: 'sealed',
        enabledAt: new Date(),
        pendingSecret: null,
      });

      await expect(sut.getPinCodeState(authStub.admin, 'user-1')).resolves.toMatchObject({ twoFactorEnabled: true });
    });
  });

  describe('resetTwoFactor (FL-793)', () => {
    it('turns two-step sign-in off and records it in the account history', async () => {
      const user = UserFactory.create();
      mocks.user.get.mockResolvedValue(user);
      mocks.user.deleteTwoFactor.mockResolvedValue(true);

      await sut.resetTwoFactor(authStub.admin, user.id);

      expect(mocks.user.deleteTwoFactor).toHaveBeenCalledWith(user.id);
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
        userId: user.id,
        invalidateSessions: true,
      });
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({
          userId: user.id,
          action: AdminAuditAction.AccountUpdated,
          subject: user.name,
          detail: 'two-factor-reset',
        }),
      ]);
      // FL-808: the owner's own activity log shows it, without the administrator's device
      expect(mocks.accountEvent.create).toHaveBeenCalledWith({
        userId: user.id,
        action: 'two-factor-changed',
        subject: user.name,
        detail: 'admin-reset',
        deviceType: null,
        deviceOS: null,
        via: null,
        ipPrefix: null,
      });
    });

    it('records the reset even when the sign-out then fails', async () => {
      const user = UserFactory.create();
      mocks.user.get.mockResolvedValue(user);
      mocks.user.deleteTwoFactor.mockResolvedValue(true);
      mocks.event.emit.mockRejectedValue(new Error('sign-out failed'));

      await expect(sut.resetTwoFactor(authStub.admin, user.id)).rejects.toThrow('sign-out failed');
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ userId: user.id, detail: 'two-factor-reset' }),
      ]);
    });

    it('records nothing when it was not on, but still signs out (a retry after a failed sign-out)', async () => {
      mocks.user.get.mockResolvedValue(UserFactory.create());
      mocks.user.deleteTwoFactor.mockResolvedValue(false);

      await sut.resetTwoFactor(authStub.admin, 'user-1');

      expect(mocks.adminAudit.create).not.toHaveBeenCalled();
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
        userId: 'user-1',
        invalidateSessions: true,
      });
    });
  });

  describe('resetSignIn (unified sign-in)', () => {
    it('emails a password link, removes passkeys and the authenticator, and signs the person out', async () => {
      const user = UserFactory.create();
      mocks.user.get.mockResolvedValue(user);
      mocks.systemMetadata.get.mockResolvedValue({
        notifications: { smtp: { enabled: true } },
        server: { externalDomain: 'https://photos.example.test' },
      } as never);
      mocks.user.setPasswordLink.mockResolvedValue({ id: user.id });
      mocks.crypto.randomBytes.mockReturnValue(Buffer.from('b'.repeat(32)));
      mocks.email.renderEmail.mockResolvedValue({ html: '', text: '' });
      mocks.passkey.deleteAll.mockResolvedValue({ count: 1, sessionIds: [] });
      mocks.user.deleteTwoFactor.mockResolvedValue(true);

      await sut.resetSignIn(authStub.admin, user.id);

      expect(mocks.passkey.deleteAll).toHaveBeenCalledWith(user.id);
      expect(mocks.user.deleteTwoFactor).toHaveBeenCalledWith(user.id);
      // the old password stops working: only the emailed link sets a new one
      expect(mocks.user.update).toHaveBeenCalledWith(user.id, { password: '' });
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
        userId: user.id,
        invalidateSessions: true,
      });
    });

    it('removes nothing when email is not set up, so nobody is left with no way back in', async () => {
      const user = UserFactory.create();
      mocks.user.get.mockResolvedValue(user);
      mocks.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { enabled: false } } } as never);

      await expect(sut.resetSignIn(authStub.admin, user.id)).rejects.toThrow('Email is not set up');
      expect(mocks.passkey.deleteAll).not.toHaveBeenCalled();
      expect(mocks.user.deleteTwoFactor).not.toHaveBeenCalled();
    });
  });

  describe('removePasskeys (FL-836)', () => {
    it('removes every passkey, signs out their sessions and records it in both histories', async () => {
      const user = UserFactory.create();
      mocks.user.get.mockResolvedValue(user);
      mocks.passkey.deleteAll.mockResolvedValue({ count: 2, sessionIds: ['session-1'] });

      await sut.removePasskeys(authStub.admin, user.id);

      expect(mocks.passkey.deleteAll).toHaveBeenCalledWith(user.id);
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-1' });
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({
          userId: user.id,
          action: AdminAuditAction.AccountUpdated,
          detail: 'passkeys-removed',
        }),
      ]);
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: user.id,
          action: 'passkeys-removed-by-admin',
          detail: '2',
          deviceType: null,
        }),
      );
    });

    it('records nothing when there were none', async () => {
      mocks.user.get.mockResolvedValue(UserFactory.create());
      await sut.removePasskeys(authStub.admin, 'user-1');
      expect(mocks.adminAudit.create).not.toHaveBeenCalled();
      expect(mocks.accountEvent.create).not.toHaveBeenCalled();
    });

    it('also removes them when an administrator resets the password', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.passkey.deleteAll.mockResolvedValue({ count: 1, sessionIds: [] });

      await sut.update(authStub.admin, userStub.user1.id, { password: 'new-password' });

      expect(mocks.passkey.deleteAll).toHaveBeenCalledWith(userStub.user1.id);
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'passkeys-removed-by-admin', detail: '1' }),
      );
    });

    it('keeps the old password when removing the passkeys fails, so a reset is never half done', async () => {
      mocks.user.update.mockResolvedValue(userStub.user1);
      mocks.passkey.deleteAll.mockRejectedValue(new Error('database unavailable'));

      await expect(sut.update(authStub.admin, userStub.user1.id, { password: 'new-password' })).rejects.toThrow(
        'database unavailable',
      );
      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('says how many passkeys an account has', async () => {
      mocks.user.hasPinCode.mockResolvedValue(false);
      mocks.passkey.countByUser.mockResolvedValue(3);
      await expect(sut.getPinCodeState(authStub.admin, 'user-1')).resolves.toMatchObject({ passkeys: 3 });
    });
  });
}
