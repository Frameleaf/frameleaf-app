import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type { UserAdmin } from 'src/database.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { UserVisibility } from 'src/dtos/config.dto.js';
import {
  AssetVisibility,
  CacheControl,
  CalendarHeatmapType,
  JobName,
  JobStatus,
  Permission,
  ServerRole,
  SystemMetadataKey,
  UserMetadataKey,
  UserStatus,
} from 'src/enum.js';
import { UserService as UserSvc, describePreferenceChanges } from 'src/services/user.service.js';
import { UserMetadataItem } from 'src/types.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { turnOnBoardsInPhotos } from 'src/utils/library-scope.js';
import { changedOwnSince, noteOwnChange } from 'src/utils/own-changes.js';
import { getPreferences, getPreferencesRevision } from 'src/utils/preferences.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import * as authFixtureMod from 'test/fixtures/auth.stub.js';
import * as configStubMod from 'test/fixtures/system-config.stub.js';
import * as userFixtureMod from 'test/fixtures/user.stub.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

vi.mock('src/utils/library-scope.js', async (original) => ({
  ...(await original<object>()),
  turnOnBoardsInPhotos: vi.fn(),
}));

const { AuthFactory } = authFactoryMod;
const { UserFactory } = userFactoryMod;
const { authStub } = authFixtureMod;
const { systemConfigStub } = configStubMod;
const { userStub } = userFixtureMod;

const makeDeletedAt = (daysBack: number) => new Date(Date.now() - daysBack * 86_400_000);

describe('UserService', suiteBlock_1);
function suiteBlock_1() {
  let sut: UserSvc, mocks: ServiceMocks;
  let service: UserSvc, deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(UserSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    const knownUsers = [userStub.admin, userStub.user1];
    deps.user.get.mockImplementation((targetId) => Promise.resolve(knownUsers.find(({ id }) => id === targetId)));
  };

  beforeEach(initHarness);
  describe('getUnseenCount (FL-1748)', () => {
    const filter = {
      userId: authStub.admin.user.id,
      includeNsfw: false,
      tagIds: ['tag-1'],
      personIds: [],
      petIds: [],
      scope: 'owned' as const,
    };

    it('applies the Locked rules to an unlocked session too', async () => {
      mocks.albumUser.getUnseenCount.mockResolvedValue(4);
      const auth = {
        ...authStub.admin,
        suppressedContent: filter,
        hiddenContent: undefined,
        session: { id: 'session-1', hasElevatedPermission: true },
      };

      await expect(sut.getUnseenCount(auth)).resolves.toEqual({ count: 4 });

      expect(mocks.albumUser.getUnseenCount).toHaveBeenCalledWith(authStub.admin.user.id, {
        hiddenContent: { ...filter, includeNsfw: true },
        othersRulesViewerId: authStub.admin.user.id,
      });
    });

    it('still excludes sensitive media for an account with no rules', async () => {
      mocks.albumUser.getUnseenCount.mockResolvedValue(0);

      await expect(sut.getUnseenCount(authStub.admin)).resolves.toEqual({ count: 0 });

      expect(mocks.albumUser.getUnseenCount).toHaveBeenCalledWith(authStub.admin.user.id, {
        hiddenContent: expect.objectContaining({ userId: authStub.admin.user.id, includeNsfw: true, tagIds: [] }),
        othersRulesViewerId: authStub.admin.user.id,
      });
    });
  });

  describe('countLockedRules (FL-541)', () => {
    const draft = { tagIds: [], personIds: ['00000000-0000-4000-8000-000000000001'], petIds: [] };

    it('needs an unlocked session, as editing the rules does', async () => {
      await expect(sut.countLockedRules(authStub.admin, draft)).rejects.toThrow(ForbiddenException);
      expect(mocks.asset.countLockedRuleMatches).not.toHaveBeenCalled();
    });

    it('counts your own photos and videos the draft matches, and nothing for an empty draft', async () => {
      mocks.asset.countLockedRuleMatches.mockResolvedValue({ photos: 12, videos: 3 });
      await expect(sut.countLockedRules(authStub.adminWithElevatedPermission, draft)).resolves.toEqual({
        photos: 12,
        videos: 3,
      });
      expect(mocks.asset.countLockedRuleMatches).toHaveBeenCalledWith({ userId: authStub.admin.user.id, ...draft });

      mocks.asset.countLockedRuleMatches.mockClear();
      await expect(
        sut.countLockedRules(authStub.adminWithElevatedPermission, { tagIds: [], personIds: [], petIds: [] }),
      ).resolves.toEqual({ photos: 0, videos: 0 });
      expect(mocks.asset.countLockedRuleMatches).not.toHaveBeenCalled();
    });
  });

  describe('what I deleted is not uploaded again (FL-813)', () => {
    const since = '2026-11-01T10:00:00.000Z';
    const checksum = Buffer.alloc(32, 7);
    const deletedAt = new Date('2026-11-02T08:00:00.000Z');
    const turnOn = () =>
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { backup: { skipDeleted: { enabled: true, since } } } },
      ] as UserMetadataItem[]);

    it('lists nothing and allows nothing while it is off', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      await expect(sut.getUploadSkips(authStub.admin, { limit: 50, offset: 0 })).resolves.toEqual({
        enabled: false,
        items: [],
        total: 0,
      });
      await expect(sut.allowUploadSkips(authStub.admin, { checksums: [checksum.toString('hex')] })).resolves.toEqual({
        allowed: 0,
      });
      expect(mocks.asset.getUploadSkipList).not.toHaveBeenCalled();
      expect(mocks.asset.allowUploadSkips).not.toHaveBeenCalled();
    });

    it('lists my deletions since it was turned on, without the Locked ones until the session is unlocked', async () => {
      turnOn();
      mocks.asset.getUploadSkipList.mockResolvedValue({
        items: [{ checksum, deletedAt, wasLocked: false, originalFileName: null, assetId: null }],
        total: 1,
      });

      await expect(sut.getUploadSkips(authStub.admin, { limit: 20, offset: 40 })).resolves.toEqual({
        enabled: true,
        items: [{ checksum: checksum.toString('hex'), deletedAt: deletedAt.toISOString(), wasLocked: false }],
        total: 1,
      });
      expect(mocks.asset.getUploadSkipList).toHaveBeenLastCalledWith(authStub.admin.user.id, new Date(since), {
        limit: 20,
        offset: 40,
        includeLocked: false,
      });

      await sut.getUploadSkips(authStub.adminWithElevatedPermission, { limit: 20, offset: 0 });
      expect(mocks.asset.getUploadSkipList).toHaveBeenLastCalledWith(authStub.admin.user.id, new Date(since), {
        limit: 20,
        offset: 0,
        includeLocked: true,
      });
    });

    it('gives each row its file name when it was kept, and the id of one still in the Trash', async () => {
      turnOn();
      const trashedId = newUuid();
      mocks.asset.getUploadSkipList.mockResolvedValue({
        items: [
          { checksum, deletedAt, wasLocked: false, originalFileName: 'IMG_4120.HEIC', assetId: trashedId },
          { checksum, deletedAt, wasLocked: false, originalFileName: 'IMG_4094.HEIC', assetId: null },
          { checksum, deletedAt, wasLocked: false, originalFileName: null, assetId: null },
        ],
        total: 3,
      });

      const { items } = await sut.getUploadSkips(authStub.admin, { limit: 50, offset: 0 });
      expect(items.map(({ originalFileName, assetId }) => ({ originalFileName, assetId }))).toEqual([
        { originalFileName: 'IMG_4120.HEIC', assetId: trashedId },
        { originalFileName: 'IMG_4094.HEIC', assetId: undefined },
        { originalFileName: undefined, assetId: undefined },
      ]);
      // an old row has neither field at all
      expect(Object.keys(items[2])).toEqual(['checksum', 'deletedAt', 'wasLocked']);
    });

    it('lists the Trash only when asked, without what this session hides, and then no name of a deletion', async () => {
      turnOn();
      const trashedId = newUuid();
      mocks.asset.getUploadSkipList.mockResolvedValue({
        items: [
          { checksum, deletedAt, wasLocked: false, originalFileName: 'IMG_4120.HEIC', assetId: trashedId },
          { checksum, deletedAt, wasLocked: false, originalFileName: 'IMG_4094.HEIC', assetId: null },
        ],
        total: 2,
      });
      const hiddenContent = { ...emptyHiddenContentFilter(authStub.admin.user.id), tagIds: [newUuid()] };

      const { items } = await sut.getUploadSkips(
        { ...authStub.admin, hiddenContent },
        { limit: 50, offset: 0, includeTrashed: true },
      );
      expect(mocks.asset.getUploadSkipList).toHaveBeenLastCalledWith(authStub.admin.user.id, new Date(since), {
        limit: 50,
        offset: 0,
        includeLocked: false,
        trashed: { hiddenContent },
      });
      expect(items.map(({ originalFileName }) => originalFileName)).toEqual(['IMG_4120.HEIC', undefined]);
    });

    it('allows again only what this session can see on my own list', async () => {
      turnOn();
      mocks.asset.allowUploadSkips.mockResolvedValue(1);

      await expect(
        sut.allowUploadSkips(authStub.admin, { checksums: [checksum.toString('hex').toUpperCase()] }),
      ).resolves.toEqual({ allowed: 1 });
      expect(mocks.asset.allowUploadSkips).toHaveBeenLastCalledWith(
        authStub.admin.user.id,
        [checksum],
        new Date(since),
        { includeLocked: false },
      );

      await sut.allowUploadSkips(authStub.adminWithElevatedPermission, { checksums: [checksum.toString('hex')] });
      expect(mocks.asset.allowUploadSkips).toHaveBeenLastCalledWith(
        authStub.admin.user.id,
        [checksum],
        new Date(since),
        { includeLocked: true },
      );
    });
  });

  describe('updateMe', () => {
    it.each([false, true])('rejects a conflicting email before writing, deleted=%s', async (deleted) => {
      const existing = UserFactory.create({ email: 'used@example.com', deletedAt: deleted ? new Date() : null });
      mocks.user.getByEmail.mockImplementation((_email, options) =>
        Promise.resolve(!existing.deletedAt || options?.withDeleted ? existing : undefined),
      );
      mocks.user.update.mockRejectedValue(new Error('unique email constraint'));
      await expect(sut.updateMe(authStub.user1, { email: existing.email })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('refuses a new password without the current one unless a change was required (FL-1767)', async () => {
      mocks.user.get.mockResolvedValue({ ...userStub.user1, shouldChangePassword: false });
      await expect(sut.updateMe(authStub.user1, { password: 'new-password' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    describe('while a password change is due (FL-2100)', () => {
      const due = {
        ...authStub.user1,
        user: { ...authStub.user1.user, shouldChangePassword: true },
        session: { ...authStub.user1.session!, signIn: { source: 'local', methods: ['pwd'] } },
      } as AuthDto;

      it.each([{ name: 'New name' }, { email: 'new@example.com' }, { password: 'new-password', name: 'New name' }])(
        'refuses a profile change: %j',
        async (dto) => {
          await expect(sut.updateMe(due, dto)).rejects.toBeInstanceOf(ForbiddenException);
          expect(mocks.user.update).not.toHaveBeenCalled();
        },
      );

      it('still sets the password', async () => {
        mocks.user.get.mockResolvedValue({ ...userStub.user1, shouldChangePassword: true });
        mocks.crypto.hashBcrypt.mockResolvedValue('hashed');
        mocks.user.update.mockResolvedValue(userStub.user1);
        await expect(sut.updateMe(due, { password: 'new-password' })).resolves.toBeDefined();
      });

      it('reports the account as just read, not as it was when the request was authenticated', async () => {
        mocks.user.get.mockResolvedValue({ ...userStub.user1, shouldChangePassword: false });
        await expect(sut.getMe(due)).resolves.not.toHaveProperty('passwordChangeRequired');
        mocks.user.get.mockResolvedValue({ ...userStub.user1, shouldChangePassword: true });
        await expect(sut.getMe(due)).resolves.toMatchObject({ passwordChangeRequired: true });
      });
    });

    it('sets the password a required change asks for (FL-1767)', async () => {
      mocks.user.get.mockResolvedValue({ ...userStub.user1, shouldChangePassword: true });
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed');
      mocks.user.update.mockResolvedValue(userStub.user1);
      await sut.updateMe(authStub.user1, { password: 'new-password' });
      expect(mocks.user.update).toHaveBeenCalledWith(
        authStub.user1.user.id,
        expect.objectContaining({ password: 'hashed', shouldChangePassword: false }),
      );
    });

    it('allows retaining the signed-in account email', async () => {
      mocks.user.getByEmail.mockResolvedValue(userStub.user1);
      mocks.user.update.mockResolvedValue(userStub.user1);
      await expect(sut.updateMe(authStub.user1, { email: userStub.user1.email })).resolves.toMatchObject({
        id: userStub.user1.id,
        email: userStub.user1.email,
      });
    });
  });

  describe('user search visibility', suiteBlock_2);
  function suiteBlock_2() {
    it('returns full active user list with emails to an administrator', specCase_3);
    async function specCase_3() {
      const admin = UserFactory.create({ isAdmin: true });
      const caller = AuthFactory.create(admin);
      deps.user.getList.mockResolvedValue([admin]);

      const found = await service.search(caller);
      expect(found).toEqual([expect.objectContaining({ id: admin.id, email: admin.email })]);
      expect(deps.user.getList).toHaveBeenCalledWith({ withDeleted: false });
    }

    it('returns all names with redacted peer emails to a non-admin when publicUsers is on (FL-1871)', specCase_4);
    async function specCase_4() {
      const self = UserFactory.create();
      const peer = UserFactory.create();
      deps.user.getList.mockResolvedValue([self, peer]);
      deps.systemMetadata.get.mockResolvedValue({ server: { publicUsers: true } });

      const found = await service.search(AuthFactory.create(self));
      expect(found).toEqual([
        expect.objectContaining({ id: self.id, email: self.email }),
        expect.objectContaining({ id: peer.id, name: peer.name, email: '' }),
      ]);
      expect(deps.user.getList).toHaveBeenCalledWith({ withDeleted: false });
    }
    it('lists everyone when the administrator chose everyone (FL-865)', async () => {
      const user = UserFactory.create();
      const other = UserFactory.create();
      mocks.user.getList.mockResolvedValue([user, other]);
      mocks.systemMetadata.get.mockResolvedValue({ server: { userVisibility: UserVisibility.Everyone } });

      await expect(sut.search(AuthFactory.create(user))).resolves.toHaveLength(2);

      expect(mocks.user.getVisibleUsers).not.toHaveBeenCalled();
    });

    it('lists only the people a member already shares with on a new server (FL-865)', async () => {
      const user = UserFactory.create();
      const partner = UserFactory.create();
      mocks.user.getVisibleUsers.mockResolvedValue([partner, user]);

      await expect(sut.search(AuthFactory.create(user))).resolves.toEqual([
        expect.objectContaining({ id: partner.id, name: partner.name, email: '' }),
        expect.objectContaining({ id: user.id, email: user.email }),
      ]);

      expect(mocks.user.getVisibleUsers).toHaveBeenCalledWith(user.id);
      expect(mocks.user.getList).not.toHaveBeenCalled();
    });

    it('keeps a stored share-list choice over the older publicUsers switch (FL-865)', async () => {
      const user = UserFactory.create();
      mocks.user.getVisibleUsers.mockResolvedValue([user]);
      mocks.systemMetadata.get.mockResolvedValue({
        server: { publicUsers: false, userVisibility: UserVisibility.SharedWith },
      });

      await sut.search(AuthFactory.create(user));

      expect(mocks.user.getVisibleUsers).toHaveBeenCalledWith(user.id);
    });

    it('lists everyone for an administrator whatever the share-list choice (FL-865)', async () => {
      mocks.user.getList.mockResolvedValue([userStub.admin, userStub.user1]);
      mocks.systemMetadata.get.mockResolvedValue({ server: { userVisibility: UserVisibility.Nobody } });

      await expect(sut.search(authStub.admin)).resolves.toEqual([
        expect.objectContaining({ id: userStub.admin.id, email: userStub.admin.email }),
        expect.objectContaining({ id: userStub.user1.id, email: userStub.user1.email }),
      ]);

      expect(mocks.user.getVisibleUsers).not.toHaveBeenCalled();
    });

    it('finds one account by its full email address and returns that address (FL-1871)', async () => {
      const user = UserFactory.create();
      const other = UserFactory.create();
      const auth = AuthFactory.create(user);

      mocks.user.getByEmail.mockResolvedValue(other);

      await expect(sut.search(auth, { email: other.email })).resolves.toEqual([
        expect.objectContaining({ id: other.id, email: other.email }),
      ]);

      expect(mocks.user.getByEmail).toHaveBeenCalledWith(other.email);
      expect(mocks.user.getList).not.toHaveBeenCalled();
      expect(mocks.user.getVisibleUsers).not.toHaveBeenCalled();
    });

    it('finds someone new by exact address even when nobody is listed (FL-865)', async () => {
      mocks.user.getByEmail.mockResolvedValue(userStub.admin);
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.publicUsersDisabled);

      await expect(sut.search(authStub.user1, { email: userStub.admin.email })).resolves.toEqual([
        expect.objectContaining({ id: userStub.admin.id, email: userStub.admin.email }),
      ]);
    });

    it('finds nobody for an address with no account (FL-865)', async () => {
      mocks.user.getByEmail.mockResolvedValue(void 0);

      await expect(sut.search(authStub.user1, { email: 'nobody@example.test' })).resolves.toEqual([]);
    });

    it('returns only the signed-in user when publicUsers is disabled', specCase_5);
    async function specCase_5() {
      deps.user.get.mockResolvedValue(userStub.user1);
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.publicUsersDisabled);
      const found = await service.search(authStub.user1);
      const expectedSelf = [expect.objectContaining({ id: authStub.user1.user.id, email: authStub.user1.user.email })];
      expect(found).toEqual(expectedSelf);
      expect(deps.user.getList).not.toHaveBeenCalled();
      expect(deps.user.getVisibleUsers).not.toHaveBeenCalled();
    }
  }
  describe('single user lookup', suiteBlock_6);
  function suiteBlock_6() {
    it('fetches an active user by identifier', specCase_7);
    async function specCase_7() {
      deps.user.get.mockResolvedValue(userStub.admin);
      await service.get(authStub.admin, authStub.admin.user.id);
      expect(deps.user.get).toHaveBeenCalledWith(authStub.admin.user.id, { withDeleted: false });
    }
    it('throws BadRequestException when no active user matches the id', specCase_8);
    async function specCase_8() {
      deps.user.get.mockResolvedValue(undefined);
      await expect(service.get(authStub.admin, authStub.admin.user.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.user.get).toHaveBeenCalledWith(authStub.admin.user.id, { withDeleted: false });
    }

    it("keeps another person's email from a non-admin, even while users are public (FL-1743, FL-1871)", async () => {
      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: true, userVisibility: 'everyone' } });
      mocks.user.get.mockResolvedValue(userStub.admin);

      await expect(sut.get(authStub.user1, userStub.admin.id)).resolves.toMatchObject({
        id: userStub.admin.id,
        email: '',
      });
    });

    it('enforces userVisibility nobody and shared-with on GET /users/:id', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: false, userVisibility: 'nobody' } });
      await expect(sut.get(authStub.user1, userStub.admin.id)).rejects.toThrow('User not found');

      mocks.systemMetadata.get.mockResolvedValue({ server: { publicUsers: false, userVisibility: 'sharedWith' } });
      mocks.user.getVisibleUsers.mockResolvedValue([userStub.user1]);
      await expect(sut.get(authStub.user1, userStub.admin.id)).rejects.toThrow('User not found');

      mocks.user.getVisibleUsers.mockResolvedValue([userStub.user1, userStub.admin]);
      await expect(sut.get(authStub.user1, userStub.admin.id)).resolves.toMatchObject({
        id: userStub.admin.id,
        email: '',
      });
    });
  }
  describe('child and guest accounts (FL-814)', () => {
    const child = { ...userStub.user1, id: 'child-id', name: 'Kid', accountKind: 'child' };

    it("shows a child who their guardians are on 'me'", async () => {
      mocks.user.get.mockResolvedValue(child);
      mocks.user.getGuardianIds.mockResolvedValue(['guardian-a']);

      await expect(
        sut.getMe({ ...authStub.user1, user: { ...authStub.user1.user, id: child.id } }),
      ).resolves.toMatchObject({
        accountKind: 'child',
        guardianIds: ['guardian-a'],
      });
    });

    it("lets a guardian set their child's password and signs the child out", async () => {
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(true);
      mocks.crypto.hashBcrypt.mockResolvedValue('hashed');
      mocks.user.update.mockResolvedValue(child);

      await sut.setChildPassword(authStub.admin, child.id, { password: 'new-password' });

      expect(mocks.user.isGuardian).toHaveBeenCalledWith(authStub.admin.user.id, child.id);
      expect(mocks.user.update).toHaveBeenCalledWith(child.id, expect.objectContaining({ password: 'hashed' }));
      expect(mocks.event.emit).toHaveBeenCalledWith('AuthChangePassword', {
        userId: child.id,
        invalidateSessions: true,
      });
    });

    it("refuses anyone else setting a child's password", async () => {
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(false);

      await expect(sut.setChildPassword(authStub.user1, child.id, { password: 'new-password' })).rejects.toThrow(
        "Only a child account's guardian can set its password",
      );
      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it('refuses to set the password of an account that is not a child', async () => {
      mocks.user.isGuardian.mockResolvedValue(true);
      await expect(
        sut.setChildPassword(authStub.admin, userStub.user1.id, { password: 'new-password' }),
      ).rejects.toThrow("Only a child account's guardian can set its password");
      expect(mocks.user.update).not.toHaveBeenCalled();
    });

    it("lists the signed-in guardian's own children with username", async () => {
      mocks.user.getChildrenOfGuardian.mockResolvedValue([
        {
          id: child.id,
          name: child.name,
          email: '',
          username: 'sam',
          avatarColor: child.avatarColor,
          profileImagePath: child.profileImagePath,
          profileChangedAt: child.profileChangedAt,
        },
      ]);

      await expect(sut.getMyChildren(authStub.user1)).resolves.toEqual([
        expect.objectContaining({
          id: child.id,
          name: child.name,
          email: '',
          username: 'sam',
        }),
      ]);
      expect(mocks.user.getChildrenOfGuardian).toHaveBeenCalledWith(authStub.user1.user.id);
    });

    it('returns an empty list when the signed-in user is not a guardian', async () => {
      const otherMember = { ...authStub.user1, user: { ...authStub.user1.user, id: 'other-member-id' } };
      mocks.user.getChildrenOfGuardian.mockResolvedValue([]);

      await expect(sut.getMyChildren(otherMember)).resolves.toEqual([]);
      expect(mocks.user.getChildrenOfGuardian).toHaveBeenCalledWith(otherMember.user.id);
    });

    it("lets a non-admin guardian view their child's preferences without locked rules", async () => {
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(true);
      mocks.user.getMetadata.mockResolvedValue([
        {
          key: UserMetadataKey.Preferences,
          value: {
            memories: { enabled: false },
            privacy: { suppression: { tagIds: ['secret-tag'], personIds: [], petIds: [] } },
            savedSearches: [{ id: 's1', name: 'Private', query: { query: 'secret' } }],
          },
        },
      ] as never);

      const prefs = await sut.getChildPreferences(authStub.user1, child.id);

      expect(mocks.user.isGuardian).toHaveBeenCalledWith(authStub.user1.user.id, child.id);
      expect(prefs.memories.enabled).toBe(false);
      expect(prefs.privacy.suppression.tagIds).toEqual([]);
      expect(prefs.savedSearches).toEqual([]);
      expect(prefs.lockedRulesRevealed).toBe(false);
    });

    it("refuses another household member viewing a child's preferences", async () => {
      const otherMember = { ...authStub.user1, user: { ...authStub.user1.user, id: 'other-member-id' } };
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(false);

      await expect(sut.getChildPreferences(otherMember, child.id)).rejects.toThrow(
        "Only a child account's guardian can view its settings",
      );
      expect(mocks.user.getMetadata).not.toHaveBeenCalled();
    });

    it("refuses an administrator who is not the child's guardian from using the guardian preferences route", async () => {
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(false);

      await expect(sut.getChildPreferences(authStub.admin, child.id)).rejects.toThrow(
        "Only a child account's guardian can view its settings",
      );
      expect(mocks.user.getMetadata).not.toHaveBeenCalled();
    });

    it('refuses viewing child preferences for a non-child account or missing user', async () => {
      const otherMember = { ...authStub.user1, user: { ...authStub.user1.user, id: 'other-member-id' } };
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.user.isGuardian.mockResolvedValue(true);

      await expect(sut.getChildPreferences(otherMember, userStub.user1.id)).rejects.toThrow(
        "Only a child account's guardian can view its settings",
      );

      mocks.user.get.mockResolvedValue(undefined);
      await expect(sut.getChildPreferences(otherMember, 'missing-id')).rejects.toThrow(
        "Only a child account's guardian can view its settings",
      );
    });

    it("lets a non-admin guardian update their child's preferences and notifies open sessions", async () => {
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(true);
      mocks.user.getMetadata.mockResolvedValue([]);

      const updated = await sut.updateChildPreferences(authStub.user1, child.id, {
        memories: { enabled: false },
        cast: { adminDisabled: true },
        privacy: { suppression: { tagIds: ['should-be-stripped'] } },
      } as never);

      expect(mocks.database.withUserPreferencesLock).toHaveBeenCalledWith(child.id, expect.any(Function));
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        child.id,
        expect.objectContaining({ key: UserMetadataKey.Preferences }),
        undefined,
      );
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_user_preferences_update', child.id);
      expect(updated.memories.enabled).toBe(false);
      expect(updated.cast.adminDisabled).toBe(true);
      expect(updated.privacy.suppression.tagIds).toEqual([]);
    });

    it("refuses another household member or non-guardian admin updating a child's preferences", async () => {
      const otherMember = { ...authStub.user1, user: { ...authStub.user1.user, id: 'other-member-id' } };
      mocks.user.get.mockResolvedValue(child);
      mocks.user.isGuardian.mockResolvedValue(false);

      await expect(sut.updateChildPreferences(otherMember, child.id, { memories: { enabled: false } })).rejects.toThrow(
        "Only a child account's guardian can change its settings",
      );

      await expect(
        sut.updateChildPreferences(authStub.admin, child.id, { memories: { enabled: false } }),
      ).rejects.toThrow("Only a child account's guardian can change its settings");

      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('refuses updating child preferences for a non-child account', async () => {
      const otherMember = { ...authStub.user1, user: { ...authStub.user1.user, id: 'other-member-id' } };
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.user.isGuardian.mockResolvedValue(true);

      await expect(
        sut.updateChildPreferences(otherMember, userStub.user1.id, { memories: { enabled: false } }),
      ).rejects.toThrow("Only a child account's guardian can change its settings");
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('signs out every account whose access ended, deleting nothing', async () => {
      mocks.user.getAccessEnded.mockResolvedValue([{ id: 'guest-1', name: 'Guest' }]);
      mocks.session.invalidateAll.mockResolvedValue(['session-1', 'session-2']);

      await expect(sut.handleUserAccessEnd()).resolves.toBe(JobStatus.Success);

      expect(mocks.user.getAccessEnded).toHaveBeenCalledWith(expect.any(Date));
      expect(mocks.session.invalidateAll).toHaveBeenCalledWith({ userId: 'guest-1' });
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-2' });
      expect(mocks.user.delete).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('current user profile', suiteBlock_9);
  function suiteBlock_9() {
    it('returns the authenticated user id and email', specCase_10);
    async function specCase_10() {
      const current = authStub.admin.user;
      await expect(sut.getMe(authStub.admin)).resolves.toMatchObject({ id: current.id, email: current.email });
    }

    describe('role on this server (FL-235)', () => {
      const linkTo = (accountId: string | undefined) => {
        const baseEnv = mocks.config.getEnv();
        mocks.config.getEnv.mockReturnValue({
          ...baseEnv,
          frameleafCloud: { ...baseEnv.frameleafCloud, url: 'https://cloud.example.test' },
        } as never);
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            (key === SystemMetadataKey.FrameleafCloudLink
              ? { status: 'linked', cloudUrl: 'https://cloud.example.test', instanceId: 'instance-1', accountId }
              : null) as never,
          ),
        );
      };

      it.each([
        // the administrator whose Frameleaf account owns the server's cloud link
        [authStub.admin, 'owner-account', 'owner', 'owner-account', ServerRole.Owner],
        // a stale owner access after an ownership transfer is not the owner any more
        [authStub.admin, 'previous-owner', 'owner', 'owner-account', ServerRole.Admin],
        // without the link's account, the access recorded at sign-in decides
        [authStub.admin, 'owner-account', 'owner', undefined, ServerRole.Owner],
        [authStub.admin, undefined, undefined, 'owner-account', ServerRole.Admin],
        [authStub.user1, undefined, undefined, 'owner-account', ServerRole.User],
        // the cloud owner is never more than their role here says
        [authStub.user1, 'owner-account', 'owner', 'owner-account', ServerRole.User],
        // owner decision (2026-10-01): an invited viewer or editor has their own account and library
        [authStub.user1, 'invited', 'viewer', 'owner-account', ServerRole.User],
        [authStub.user1, 'invited', 'editor', 'owner-account', ServerRole.User],
      ] as const)(
        'reports %#: link %s with access %s, cloud owner %s, as %s',
        async (auth, sub, access, owner, role) => {
          linkTo(owner);
          mocks.frameleafAccount.getLinkByUser.mockResolvedValue(
            (sub ? { userId: auth.user.id, sub, access } : undefined) as never,
          );

          await expect(sut.getMe(auth)).resolves.toMatchObject({ id: auth.user.id, serverRole: role, canUpload: true });
          expect(mocks.frameleafAccount.getLinkByUser).toHaveBeenCalledWith(auth.user.id);
        },
      );

      it('hides backup from an API key that may not upload', async () => {
        const auth = AuthFactory.from(authStub.user1.user)
          .apiKey({ permissions: [Permission.AssetRead] })
          .build();
        mocks.user.get.mockResolvedValue(userStub.user1 as never);

        await expect(sut.getMe(auth)).resolves.toMatchObject({ serverRole: ServerRole.User, canUpload: false });
      });
    });
  }
  describe('getCalendarHeatmap', () => {
    it('should leave Locked media out of an ordinary session', async () => {
      const auth = AuthFactory.create();
      mocks.asset.getCalendarHeatmap.mockResolvedValue([]);

      await sut.getCalendarHeatmap(auth, { type: CalendarHeatmapType.Upload });

      expect(mocks.asset.getCalendarHeatmap).toHaveBeenCalledWith(
        auth.user.id,
        expect.not.objectContaining({ lockedOwnerId: expect.anything() }),
      );
    });

    it("should count the caller's own Locked media only in an elevated session", async () => {
      const auth = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      mocks.asset.getCalendarHeatmap.mockResolvedValue([]);

      await sut.getCalendarHeatmap(auth, { type: CalendarHeatmapType.Upload });

      expect(mocks.asset.getCalendarHeatmap).toHaveBeenCalledWith(
        auth.user.id,
        expect.objectContaining({ lockedOwnerId: auth.user.id }),
      );
    });
  });

  describe('profile image creation', suiteBlock_11);
  function suiteBlock_11() {
    const upload = { path: '/profile/path' } as Express.Multer.File;
    it('rejects and deletes the uploaded temp file when the user is missing', specCase_12);
    async function specCase_12() {
      mocks.user.get.mockResolvedValue(undefined);
      mocks.user.update.mockResolvedValue({ ...userStub.admin, profileImagePath: upload.path });
      await expect(sut.createProfileImage(authStub.admin, upload)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [upload.path] } }]]);
    }
    it('deletes both uploaded and generated files if persisting the new profile path fails', specCase_13);
    async function specCase_13() {
      const account = UserFactory.create({ profileImagePath: '/path/to/profile.jpg' });
      deps.user.get.mockResolvedValue(account);
      deps.user.update.mockRejectedValue(new InternalServerErrorException('mocked error'));
      await expect(service.createProfileImage(authStub.admin, upload)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      const { profileImagePath: generatedPath } = deps.user.update.mock.calls[0][1];
      expect(generatedPath).toEqual(expect.any(String));
      const cleanupCall = [{ name: JobName.FileDelete, data: { files: [upload.path, generatedPath] } }];
      expect(deps.job.queue.mock.calls).toEqual([cleanupCall]);
    }
    it('throws BadRequestException and cleans up the upload when thumbnailing fails', specCase_14);
    async function specCase_14() {
      const account = UserFactory.create({ profileImagePath: '/path/to/profile.jpg' });
      deps.user.get.mockResolvedValue(account);
      deps.media.generateThumbnail.mockRejectedValue(new Error('not an image'));
      await expect(service.createProfileImage(authStub.admin, upload)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.user.update).not.toHaveBeenCalled();
      expect(deps.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [upload.path] } }]]);
    }
    it('queues deletion of the raw upload and the replaced profile picture', specCase_15);
    async function specCase_15() {
      const account = UserFactory.create({ profileImagePath: '/path/to/profile.jpg' });
      deps.user.get.mockResolvedValue(account);
      deps.user.update.mockResolvedValue({ ...userStub.admin, profileImagePath: upload.path });
      await service.createProfileImage(authStub.admin, upload);
      const expectedQueueCalls = [
        [{ name: JobName.FileDelete, data: { files: [upload.path, account.profileImagePath] } }],
      ];
      expect(deps.job.queue.mock.calls).toEqual(expectedQueueCalls);
    }
    it('queues deletion of only the raw upload when replacing an unset profile picture', specCase_16);
    async function specCase_16() {
      deps.user.get.mockResolvedValue(userStub.admin);
      deps.user.update.mockResolvedValue({ ...userStub.admin, profileImagePath: upload.path });
      await service.createProfileImage(authStub.admin, upload);
      expect(deps.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [upload.path] } }]]);
      expect(deps.job.queueAll).not.toHaveBeenCalled();
    }

    it('records nothing as the source of an uploaded picture', async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      mocks.user.get.mockResolvedValue(userStub.admin);
      mocks.user.update.mockResolvedValue({ ...userStub.admin, profileImagePath: file.path });

      await sut.createProfileImage(authStub.admin, file);

      expect(mocks.user.update).toHaveBeenCalledWith(
        authStub.admin.user.id,
        expect.objectContaining({ profileImageAssetId: null }),
      );
    });

    it('records the photo a picture was copied from (FL-53)', async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      const asset = AssetFactory.create({ ownerId: authStub.admin.user.id });
      mocks.user.get.mockResolvedValue(userStub.admin);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(asset as never);
      mocks.user.update.mockResolvedValue({ ...userStub.admin, profileImagePath: file.path });

      await sut.createProfileImage(authStub.admin, file, { assetId: asset.id });

      expect(mocks.user.update).toHaveBeenCalledWith(
        authStub.admin.user.id,
        expect.objectContaining({ profileImageAssetId: asset.id }),
      );
    });

    it('refuses a Locked photo as the source and removes the upload (FL-53)', async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      const asset = AssetFactory.create({ ownerId: authStub.admin.user.id, visibility: AssetVisibility.Locked });
      mocks.user.get.mockResolvedValue(userStub.admin);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(asset as never);

      await expect(sut.createProfileImage(authStub.admin, file, { assetId: asset.id })).rejects.toThrow(
        'A Locked photo cannot be a profile picture',
      );

      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [file.path] } }]]);
    });

    it('refuses a source photo the caller may not read and removes the upload (FL-53)', async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      const asset = AssetFactory.create();
      mocks.user.get.mockResolvedValue(userStub.admin);

      await expect(sut.createProfileImage(authStub.admin, file, { assetId: asset.id })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [file.path] } }]]);
    });

    it("refuses another account's photo as the source and removes the upload", async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      const asset = AssetFactory.create({ ownerId: 'partner-id' });
      mocks.user.get.mockResolvedValue(userStub.admin);
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue(asset as never);

      await expect(sut.createProfileImage(authStub.admin, file, { assetId: asset.id })).rejects.toThrow(
        'Only your own photo can be a profile picture',
      );

      expect(mocks.user.update).not.toHaveBeenCalled();
      expect(mocks.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [file.path] } }]]);
    });

    it('keeps the recorded source when re-cropping the current picture', async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      mocks.user.get.mockResolvedValue(userStub.admin);
      mocks.user.update.mockResolvedValue({ ...userStub.admin, profileImagePath: file.path });

      await sut.createProfileImage(authStub.admin, file, { keepSource: 'true' });

      expect(mocks.user.update).toHaveBeenCalledWith(
        authStub.admin.user.id,
        expect.not.objectContaining({ profileImageAssetId: expect.anything() }),
      );
      expect(mocks.user.update.mock.calls[0][1]).not.toHaveProperty('profileImageAssetId');
    });

    it('refuses a source that is not an id and removes the upload (FL-53)', async () => {
      const file = { path: '/profile/path' } as Express.Multer.File;
      mocks.user.get.mockResolvedValue(userStub.admin);

      await expect(sut.createProfileImage(authStub.admin, file, { assetId: 'not-an-id' })).rejects.toThrow(
        'Invalid profile picture source',
      );

      expect(mocks.access.asset.checkOwnerAccess).not.toHaveBeenCalled();
      expect(mocks.job.queue.mock.calls).toEqual([[{ name: JobName.FileDelete, data: { files: [file.path] } }]]);
    });
  }
  describe('profile image deletion and download', suiteBlock_17);
  function suiteBlock_17() {
    it('throws BadRequestException when deleting a missing profile image', specCase_18);
    async function specCase_18() {
      deps.user.get.mockResolvedValue(userStub.admin);
      await expect(service.deleteProfileImage(authStub.admin)).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
    }
    it('clears profile image fields and queues FileDelete when present', specCase_19);
    async function specCase_19() {
      const account = UserFactory.create({ profileImagePath: '/path/to/profile.jpg' });
      deps.user.get.mockResolvedValue(account);
      await service.deleteProfileImage(authStub.admin);
      expect(deps.job.queue.mock.calls).toEqual([
        [{ name: JobName.FileDelete, data: { files: [account.profileImagePath] } }],
      ]);
      expect(deps.user.update).toHaveBeenCalledWith(
        authStub.admin.user.id,
        expect.objectContaining({ profileImagePath: '', profileImageAssetId: null }),
      );
    }
    it('throws NotFoundException when fetching a profile image for a missing user', specCase_20);
    async function specCase_20() {
      deps.user.get.mockResolvedValue(undefined);
      await expect(service.getProfileImage(userStub.admin.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.user.get).toHaveBeenCalledWith(userStub.admin.id, {});
    }
    it('throws NotFoundException when the user has no profile picture configured', specCase_21);
    async function specCase_21() {
      deps.user.get.mockResolvedValue(userStub.admin);
      await expect(service.getProfileImage(userStub.admin.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.user.get).toHaveBeenCalledWith(userStub.admin.id, {});
    }

    it.each([
      { path: '/path/to/profile.jpg', contentType: 'image/jpeg' },
      { path: '/path/to/profile.webp', contentType: 'image/webp' },
    ])('serves $path with matching contentType $contentType', async ({ path, contentType }) => {
      const account = UserFactory.create({ profileImagePath: path });
      deps.user.get.mockResolvedValue(account);

      const response = await service.getProfileImage(account.id);
      expect(response).toEqual(new FileDownloadResponse({ path, contentType, cacheControl: CacheControl.None }));
      expect(deps.user.get).toHaveBeenCalledWith(account.id, {});
    });

    it('refuses serving a profile picture sourced from a Locked photo (FL-53)', specCase_22);
    async function specCase_22() {
      const account = UserFactory.create({ profileImagePath: '/path/to/profile.jpg' });
      deps.user.get.mockResolvedValue(account);
      deps.user.hasLockedProfileImageSource.mockResolvedValue(true);
      await expect(service.getProfileImage(account.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.user.hasLockedProfileImageSource).toHaveBeenCalledWith(account.id);
    }
  }
  describe('scheduled user deletion sweep', suiteBlock_23);
  function suiteBlock_23() {
    it('queues an empty list when no soft-deleted users have passed the retention delay', specCase_24);
    async function specCase_24() {
      deps.user.getDeletedAfter.mockResolvedValue([]);
      await service.handleUserDeleteCheck();
      expect(deps.user.getDeletedAfter).toHaveBeenCalled();
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).toHaveBeenCalledWith([]);
    }
    it('queues UserDelete jobs for accounts past the deletion delay', specCase_25);
    async function specCase_25() {
      const dueAccount = UserFactory.create();
      deps.user.getDeletedAfter.mockResolvedValue([{ id: dueAccount.id }]);
      await service.handleUserDeleteCheck();
      expect(deps.user.getDeletedAfter).toHaveBeenCalled();
      expect(deps.job.queueAll).toHaveBeenCalledWith([{ name: JobName.UserDelete, data: { id: dueAccount.id } }]);
    }

    it('sweeps fork rows of removed accounts, and warns while the fork schema is not writable (FL-71)', async () => {
      mocks.user.getDeletedAfter.mockResolvedValue([]);
      mocks.user.sweepRemovedAccountForkRows.mockResolvedValue({
        preferenceHistory: 2,
        recipientGroups: 1,
        memoryShowLess: 3,
        memoryCurations: 4,
        peopleAndPets: 3,
        workspaceLayouts: 1,
        utilityActivity: 5,
      });

      await sut.handleUserDeleteCheck();
      expect(mocks.user.sweepRemovedAccountForkRows).toHaveBeenCalled();
      expect(mocks.logger.warn).not.toHaveBeenCalled();
      expect(mocks.logger.log).toHaveBeenCalledWith(
        expect.stringContaining('3 memory show-less rules, 4 memory curations'),
      );
      expect(mocks.logger.log).toHaveBeenCalledWith(expect.stringContaining('5 utility activity entries'));

      mocks.user.sweepRemovedAccountForkRows.mockResolvedValue(undefined);
      await sut.handleUserDeleteCheck();
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('not swept'));
    });
  }
  describe('permanent user deletion handler', suiteBlock_26);
  function suiteBlock_26() {
    beforeEach(() => {
      mocks.albumUser.forgetRecipient.mockResolvedValue();
      mocks.user.deletePreferenceHistory.mockResolvedValue(true);
    });

    it('skips accounts still within the deletion grace window', specCase_27);
    async function specCase_27() {
      const recentAccount = { id: 'user-1', deletedAt: makeDeletedAt(5) } as UserAdmin;
      deps.user.get.mockResolvedValue(recentAccount);
      await expect(service.handleUserDelete({ id: recentAccount.id })).resolves.toBe(JobStatus.Skipped);
      expect(deps.storage.unlinkDir).not.toHaveBeenCalled();
      expect(deps.user.delete).not.toHaveBeenCalled();
    }
    it('defers account deletion before files or assets when import cleanup still owns paths', async () => {
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(10) } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);
      mocks.user.hasPendingImportCleanup.mockResolvedValue(true);
      await expect(sut.handleUserDelete({ id: user.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.asset.deleteAll).not.toHaveBeenCalled();
      expect(mocks.storage.unlinkDir).not.toHaveBeenCalled();
      expect(mocks.user.delete).not.toHaveBeenCalled();
    });

    it('removes account rows before safely sweeping per-user media and profile folders', specCase_28);
    async function specCase_28() {
      const expiredAccount = { id: 'deleted-user', deletedAt: makeDeletedAt(10) } as UserAdmin;
      mocks.user.get.mockResolvedValue(expiredAccount);
      await sut.handleUserDelete({ id: expiredAccount.id });
      for (const tree of ['library', 'upload', 'thumbs', 'encoded-video', 'exports']) {
        const expectedSegment = `/data/${tree}/deleted-user`;
        expect(mocks.storage.walkFiles).toHaveBeenCalledWith(expect.stringContaining(expectedSegment));
        expect(mocks.storage.removeEmptyDirs).toHaveBeenCalledWith(expect.stringContaining(expectedSegment), true);
        expect(mocks.storage.unlinkDir).not.toHaveBeenCalledWith(
          expect.stringContaining(expectedSegment),
          expect.anything(),
        );
      }
      expect(mocks.storage.unlinkDir).toHaveBeenCalledWith(expect.stringContaining('/data/profile/deleted-user'), {
        force: true,
        recursive: true,
      });
      expect(mocks.album.deleteAll).toHaveBeenCalledWith(expiredAccount.id);
      expect(mocks.albumUser.forgetRecipient).toHaveBeenCalledWith(expiredAccount.id);
      expect(mocks.user.deletePreferenceHistory).toHaveBeenCalledWith(expiredAccount.id);
      expect(mocks.asset.deleteAll).toHaveBeenCalledWith(expiredAccount.id, expect.any(Function));
      expect(mocks.user.delete).toHaveBeenCalledWith(expiredAccount, true);
      expect(mocks.asset.deleteAll.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.user.delete.mock.invocationCallOrder[0]!,
      );
    }
    it('queues the iPhone companions it read before the assets went (FL-1036)', async () => {
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(10) } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);
      mocks.asset.getCompanionFilesByOwner.mockResolvedValue([
        {
          assetId: 'asset-1',
          kind: 'ios-adjustment',
          path: '/data/upload/.resumable/u/companion-ios-adjustment.aae',
          checksum: Buffer.from('aa', 'hex'),
          size: 10,
          assetFileName: 'IMG_1.HEIC',
        },
        {
          assetId: 'asset-1',
          kind: 'ios-unadjusted',
          path: '/data/upload/.resumable/u/companion-ios-unadjusted.heic',
          checksum: Buffer.from('bb', 'hex'),
          size: 2048,
          assetFileName: 'IMG_1.HEIC',
        },
      ]);

      await sut.handleUserDelete({ id: user.id });

      expect(mocks.asset.getCompanionFilesByOwner.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.asset.deleteAll.mock.invocationCallOrder[0]!,
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.FileDelete, data: { files: ['/data/upload/.resumable/u/companion-ios-adjustment.aae'] } },
        {
          name: JobName.FileDelete,
          data: {
            files: ['/data/upload/.resumable/u/companion-ios-unadjusted.heic'],
            original: {
              path: '/data/upload/.resumable/u/companion-ios-unadjusted.heic',
              checksum: 'bb',
              sizeInBytes: 2048,
              ownerId: user.id,
              assetId: 'asset-1',
              originalFileName: 'IMG_1_original.heic',
            },
          },
        },
      ]);
    });

    it('should sweep its folders only once the account rows are gone', async () => {
      // A published Studio export or a media operation attempt names the account's files until the
      // account row cascades; sweeping before that kept them on disk for good.
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(10) } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);
      mocks.storage.walkFiles.mockImplementation((folder: string) =>
        (async function* () {
          yield* await Promise.resolve(folder.includes('/upload/') ? [`${folder}/01/a1/studio-video.mp4`] : []);
        })(),
      );
      mocks.physicalFile.deleteUnreferencedPath.mockResolvedValue({ deleted: true, references: 0 });

      await sut.handleUserDelete({ id: user.id });

      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        expect.stringContaining('/upload/deleted-user/01/a1/studio-video.mp4'),
        expect.any(Function),
        expect.anything(),
      );
      const deleted = mocks.user.delete.mock.invocationCallOrder[0]!;
      for (const order of [
        ...mocks.storage.walkFiles.mock.invocationCallOrder,
        ...mocks.physicalFile.deleteUnreferencedPath.mock.invocationCallOrder,
        ...mocks.storage.removeEmptyDirs.mock.invocationCallOrder,
      ]) {
        expect(order).toBeGreaterThan(deleted);
      }
    });

    it('walks the storageLabel library directory when one is configured on the user', specCase_29);
    async function specCase_29() {
      const labeledAccount = { id: 'deleted-user', deletedAt: makeDeletedAt(10), storageLabel: 'admin' } as UserAdmin;
      mocks.user.get.mockResolvedValue(labeledAccount);
      await sut.handleUserDelete({ id: labeledAccount.id });
      expect(mocks.storage.walkFiles).toHaveBeenCalledWith(expect.stringContaining('data/library/admin'));
    }
    it('keeps files another account still references and deletes the rest (FL-44)', async () => {
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(10) } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);
      const shared = '/data/library/deleted-user/2024/shared.jpg';
      const own = '/data/library/deleted-user/2024/own.jpg';
      mocks.storage.walkFiles.mockImplementation((folder: string) =>
        (async function* () {
          yield* await Promise.resolve(folder.endsWith('/library/deleted-user') ? [shared, own] : []);
        })(),
      );
      mocks.physicalFile.deleteUnreferencedPath.mockImplementation(async (path, unlink) => {
        if (path === shared) {
          return { deleted: false, references: 1 };
        }
        await unlink();
        return { deleted: true, references: 0 };
      });

      await sut.handleUserDelete({ id: user.id });

      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        shared,
        expect.any(Function),
        expect.anything(),
      );
      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        own,
        expect.any(Function),
        expect.anything(),
      );
      expect(mocks.storage.unlink).toHaveBeenCalledWith(own);
      expect(mocks.storage.unlink).not.toHaveBeenCalledWith(shared);
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Kept 1 file(s)'));
      expect(mocks.user.delete).toHaveBeenCalledWith(user, true);
    });

    it("sends the account's originals to the file trash, never unlinking them (universal storage)", async () => {
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(10) } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);
      const own = '/data/library/deleted-user/2024/own.jpg';
      const thumbnail = '/data/thumbs/deleted-user/ow/n_/own_thumbnail.webp';
      const checksum = Buffer.from('b'.repeat(64), 'hex');
      mocks.asset.deleteAll.mockResolvedValue([
        {
          id: 'asset-id',
          originalPath: own,
          originalFileName: 'own.jpg',
          checksum,
          sizeInBytes: 42,
          reservationTemporaryPath: null,
          libraryId: null,
          isOffline: false,
        },
      ]);
      mocks.storage.walkFiles.mockImplementation((folder: string) =>
        (async function* () {
          yield* await Promise.resolve(
            folder.endsWith('/library/deleted-user')
              ? [own]
              : folder.endsWith('/thumbs/deleted-user')
                ? [thumbnail]
                : [],
          );
        })(),
      );
      mocks.physicalFile.deleteUnreferencedPath.mockResolvedValue({ deleted: true, references: 0 });

      await sut.handleUserDelete({ id: user.id });

      const original = {
        checksum,
        sizeInBytes: 42,
        ownerId: user.id,
        assetId: 'asset-id',
        originalFileName: 'own.jpg',
      };
      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(own, expect.any(Function), {
        trash: { move: expect.any(Function), original },
      });
      expect(mocks.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(thumbnail, expect.any(Function), {
        trash: { move: expect.any(Function) },
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.FileDelete,
          data: {
            files: [own],
            original: { ...original, path: own, checksum: checksum.toString('hex') },
          },
        },
      ]);
    });

    it('removes an account an administrator removed now (force) at once (FL-71)', async () => {
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(0), status: UserStatus.Removing } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);

      await sut.handleUserDelete({ id: user.id, force: true });

      expect(mocks.user.delete).toHaveBeenCalledWith(user, true);
    });

    it('keeps an account restored since a forced removal was queued, when that job is retried (FL-71)', async () => {
      const user = { id: 'deleted-user', deletedAt: null, status: UserStatus.Active } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);

      await sut.handleUserDelete({ id: user.id, force: true });

      expect(mocks.asset.deleteAll).not.toHaveBeenCalled();
      expect(mocks.storage.unlinkDir).not.toHaveBeenCalled();
      expect(mocks.user.delete).not.toHaveBeenCalled();
    });

    it('leaves an account deleted again without "remove now" to the delete delay, when a forced removal is retried (FL-71)', async () => {
      const user = { id: 'deleted-user', deletedAt: makeDeletedAt(0), status: UserStatus.Deleted } as UserAdmin;
      mocks.user.get.mockResolvedValue(user);

      await sut.handleUserDelete({ id: user.id, force: true });

      expect(mocks.asset.deleteAll).not.toHaveBeenCalled();
      expect(mocks.user.delete).not.toHaveBeenCalled();
    });
  }
  describe('updateMyPreferences (FL-77 admin casting permission)', () => {
    const castTurnedOff = [
      { key: UserMetadataKey.Preferences, value: { cast: { gCastEnabled: true, adminDisabled: true } } },
    ] as unknown as UserMetadataItem[];

    beforeEach(() => {
      mocks.user.upsertMetadata.mockResolvedValue();
      mocks.session.requestSyncResetForUser.mockResolvedValue();
    });

    it('should refuse to turn casting on while an administrator has turned it off', async () => {
      mocks.user.getMetadata.mockResolvedValue(castTurnedOff);

      await expect(sut.updateMyPreferences(authStub.user1, { cast: { gCastEnabled: true } })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should report casting off and keep the stored choice when other preferences are saved', async () => {
      mocks.user.getMetadata.mockResolvedValue(castTurnedOff);

      await expect(
        sut.updateMyPreferences(authStub.user1, { cast: { gCastEnabled: false }, ratings: { enabled: false } }),
      ).resolves.toMatchObject({ cast: { gCastEnabled: false, adminDisabled: true }, ratings: { enabled: false } });
      // the third argument is the preferences-lock transaction (FL-67); the unit mock passes undefined
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        authStub.user1.user.id,
        {
          key: UserMetadataKey.Preferences,
          value: expect.objectContaining({ cast: { gCastEnabled: true, adminDisabled: true } }),
        },
        undefined,
      );
    });

    it('should never let a user set the administrator flag', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);

      await expect(
        sut.updateMyPreferences(authStub.user1, { cast: { gCastEnabled: true, adminDisabled: true } }),
      ).resolves.toMatchObject({ cast: { gCastEnabled: true, adminDisabled: false } });
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        authStub.user1.user.id,
        { key: UserMetadataKey.Preferences, value: { cast: { gCastEnabled: true } } },
        undefined,
      );
    });

    it('counts turning on Boards in Photos as a change to the library, but no other preference (FL-2529)', async () => {
      const userId = authStub.user1.user.id;
      const takenAt = Date.now();
      noteOwnChange(userId, 0);
      mocks.user.getMetadata.mockResolvedValue([]);

      await sut.updateMyPreferences(authStub.user1, { ratings: { enabled: false } });
      expect(changedOwnSince([userId], takenAt)).toBe(false);

      await sut.updateMyPreferences(authStub.user1, { boards: { showInPhotos: true } });
      expect(turnOnBoardsInPhotos).toHaveBeenCalledOnce();
      expect(changedOwnSince([userId], takenAt)).toBe(true);
    });

    it('should report casting off from getMyPreferences while an administrator has turned it off', async () => {
      mocks.user.getMetadata.mockResolvedValue(castTurnedOff);

      await expect(sut.getMyPreferences(authStub.user1)).resolves.toMatchObject({
        cast: { gCastEnabled: false, adminDisabled: true },
      });
    });

    it('should reject a save made against preferences an administrator changed since they were loaded', async () => {
      const loaded = getPreferencesRevision(getPreferences([]));
      mocks.user.getMetadata.mockResolvedValue(castTurnedOff);

      await expect(
        sut.updateMyPreferences(authStub.user1, { expectedRevision: loaded, ratings: { enabled: false } }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should apply a save made against the current revision without storing the revision', async () => {
      mocks.user.getMetadata.mockResolvedValue(castTurnedOff);
      const { revision } = await sut.getMyPreferences(authStub.user1);

      await expect(
        sut.updateMyPreferences(authStub.user1, { expectedRevision: revision, ratings: { enabled: false } }),
      ).resolves.toMatchObject({ ratings: { enabled: false } });
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        authStub.user1.user.id,
        {
          key: UserMetadataKey.Preferences,
          value: { ratings: { enabled: false }, cast: { gCastEnabled: true, adminDisabled: true } },
        },
        undefined,
      );
    });
  });

  describe('Locked rules (FL-67)', () => {
    const personId = 'c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c';
    const tagId = '0b8f7e6d-5c4b-4a39-8281-7f6e5d4c3b2a';
    const storedRules = [
      {
        key: UserMetadataKey.Preferences,
        value: { privacy: { suppression: { personIds: [personId], tagIds: [tagId], scope: 'visible' } } },
      },
    ] as unknown as UserMetadataItem[];
    const unlocked = AuthFactory.from().session({ hasElevatedPermission: true }).build();

    beforeEach(() => {
      mocks.user.upsertMetadata.mockResolvedValue();
      mocks.session.requestSyncResetForUser.mockResolvedValue();
    });

    it('should refuse to change Locked rules from a session that is not unlocked', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedRules);

      await expect(
        sut.updateMyPreferences(authStub.user1, { privacy: { suppression: { personIds: [] } } }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.database.withUserPreferencesLock).not.toHaveBeenCalled();
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should refuse a scope change from a session that is not unlocked', async () => {
      await expect(
        sut.updateMyPreferences(authStub.user1, { privacy: { suppression: { scope: 'owned' } } }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('should still save other preferences from a session that is not unlocked', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedRules);

      await expect(
        sut.updateMyPreferences(authStub.user1, { ratings: { enabled: false }, privacy: { suppression: {} } }),
      ).resolves.toMatchObject({ ratings: { enabled: false } });
      expect(mocks.user.upsertMetadata).toHaveBeenCalledWith(
        authStub.user1.user.id,
        {
          key: UserMetadataKey.Preferences,
          value: expect.objectContaining({
            privacy: { suppression: { personIds: [personId], tagIds: [tagId], scope: 'visible' } },
          }),
        },
        undefined,
      );
    });

    it('should change Locked rules from an unlocked session inside the preferences lock', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedRules);

      await expect(
        sut.updateMyPreferences(unlocked, { privacy: { suppression: { personIds: [], tagIds: [tagId] } } }),
      ).resolves.toMatchObject({ privacy: { suppression: { personIds: [], tagIds: [tagId], scope: 'visible' } } });
      expect(mocks.database.withUserPreferencesLock).toHaveBeenCalledWith(unlocked.user.id, expect.any(Function));
      expect(mocks.user.getMetadata).toHaveBeenCalledWith(unlocked.user.id, undefined);
    });

    it('should refuse an unlocked save made against rules that changed in another tab', async () => {
      const loaded = getPreferencesRevision(getPreferences([]));
      mocks.user.getMetadata.mockResolvedValue(storedRules);

      await expect(
        sut.updateMyPreferences(unlocked, {
          expectedRevision: loaded,
          privacy: { suppression: { personIds: [personId] } },
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.user.upsertMetadata).not.toHaveBeenCalled();
    });

    it('should keep Locked people and tags out of reads from a session that is not unlocked', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedRules);

      const locked = await sut.getMyPreferences(authStub.user1);
      const revealed = await sut.getMyPreferences(unlocked);

      expect(locked.privacy.suppression).toEqual({ tagIds: [], personIds: [], petIds: [], scope: 'visible' });
      expect(revealed.privacy.suppression).toMatchObject({ tagIds: [tagId], personIds: [personId] });
      // the revision covers the stored rules either way, so a stale save is still detected
      expect(locked.revision).toBe(revealed.revision);
      // FL-67: the response says whether the rules were revealed, so a client never edits blanked ones
      expect(locked.lockedRulesRevealed).toBe(false);
      expect(revealed.lockedRulesRevealed).toBe(true);
    });

    it('should keep Locked people and tags out of the response to a save from a session that is not unlocked', async () => {
      mocks.user.getMetadata.mockResolvedValue(storedRules);

      const response = await sut.updateMyPreferences(authStub.user1, { ratings: { enabled: false } });

      expect(response.privacy.suppression.personIds).toEqual([]);
      expect(response.privacy.suppression.tagIds).toEqual([]);
    });
  });

  describe('usage synchronization job', suiteBlock_30);
  function suiteBlock_30() {
    it('invokes repository syncUsage when develop usage sync does not claim it', specCase_31);
    async function specCase_31() {
      await service.handleUserSyncUsage();
      expect(deps.user.syncUsage).toHaveBeenCalledTimes(1);
    }

    it('recounts with develop artifacts where the fork schema can be used, and the photos alone elsewhere (FL-304)', async () => {
      mocks.assetDevelop.syncUsage.mockResolvedValue(true);
      await sut.handleUserSyncUsage();
      expect(mocks.assetDevelop.syncUsage).toHaveBeenCalledWith(undefined);
      expect(mocks.user.syncUsage).not.toHaveBeenCalled();

      mocks.assetDevelop.syncUsage.mockResolvedValue(false);
      await sut.handleUserSyncUsage();
      expect(mocks.user.syncUsage).toHaveBeenCalledExactlyOnceWith(undefined);
    });
  }

  describe('preference history (FL-71 CC-10)', () => {
    beforeEach(() => {
      mocks.user.upsertMetadata.mockResolvedValue();
      mocks.session.requestSyncResetForUser.mockResolvedValue();
    });

    it('records what a save changed with the device that saved it', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.session.getByUserId.mockResolvedValue([
        { id: authStub.user1.session!.id, deviceOS: 'macOS', deviceType: 'Web' },
      ] as never);

      await sut.updateMyPreferences(authStub.user1, { memories: { enabled: false } });

      expect(mocks.user.addPreferenceHistory).toHaveBeenCalledWith({
        userId: authStub.user1.user.id,
        deviceLabel: 'macOS · Web',
        changes: [{ path: 'memories.enabled', before: 'true', after: 'false' }],
        omittedChanges: 0,
      });
    });

    it('records nothing when nothing changed', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);

      await sut.updateMyPreferences(authStub.user1, {});

      expect(mocks.user.addPreferenceHistory).not.toHaveBeenCalled();
    });

    it('never records the values of Locked-content rules, only that they changed', () => {
      const before = getPreferences([]);
      const after = {
        ...before,
        privacy: {
          ...before.privacy,
          suppression: { ...before.privacy.suppression, personIds: ['secret-person'] },
        },
      };

      const changes = describePreferenceChanges(before, after);

      expect(changes).toEqual([{ path: 'privacy.suppression', before: null, after: null, protected: true }]);
      expect(JSON.stringify(changes)).not.toContain('secret-person');
    });

    it('keeps the save when the history cannot be written', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.user.addPreferenceHistory.mockRejectedValue(new Error('down'));

      await expect(sut.updateMyPreferences(authStub.user1, { ratings: { enabled: false } })).resolves.toMatchObject({
        ratings: { enabled: false },
      });
    });

    it("serves only the signed-in account's own history", async () => {
      mocks.user.getPreferenceHistory.mockResolvedValue([
        {
          id: 'entry-1',
          createdAt: new Date('2026-09-24T10:00:00.000Z'),
          deviceLabel: null,
          changes: [{ path: 'ratings.enabled', before: 'false', after: 'true' }],
          omittedChanges: 0,
        },
      ]);

      await expect(sut.getMyPreferenceHistory(authStub.user1)).resolves.toEqual({
        entries: [
          {
            id: 'entry-1',
            createdAt: '2026-09-24T10:00:00.000Z',
            deviceLabel: null,
            changes: [{ path: 'ratings.enabled', before: 'false', after: 'true' }],
            omittedChanges: 0,
          },
        ],
      });
      expect(mocks.user.getPreferenceHistory).toHaveBeenCalledWith(authStub.user1.user.id);
    });
  });

  describe('sync reset on preference changes (FL-218)', () => {
    const personId = 'c5f9f5a1-3b8d-4f6e-9a2b-0d1e2f3a4b5c';
    const otherPersonId = '9d2c1b0a-8f7e-4d6c-9b5a-4e3d2c1b0a9f';
    const storedRules = [
      {
        key: UserMetadataKey.Preferences,
        value: { privacy: { suppression: { personIds: [personId, otherPersonId], scope: 'owned' } } },
      },
    ] as unknown as UserMetadataItem[];
    const unlocked = AuthFactory.from().session({ hasElevatedPermission: true }).build();

    beforeEach(() => {
      mocks.user.upsertMetadata.mockResolvedValue();
      mocks.session.requestSyncResetForUser.mockResolvedValue();
      mocks.user.getMetadata.mockResolvedValue(storedRules);
    });

    it('does not reset sync for a display preference such as Memories', async () => {
      await sut.updateMyPreferences(authStub.user1, { memories: { enabled: false } });

      expect(mocks.user.upsertMetadata).toHaveBeenCalled();
      expect(mocks.session.requestSyncResetForUser).not.toHaveBeenCalled();
    });

    it('does not reset sync when an unlocked session saves the same Locked rules in another order', async () => {
      await sut.updateMyPreferences(unlocked, {
        privacy: { suppression: { personIds: [otherPersonId, personId], scope: 'owned' } },
      });

      expect(mocks.session.requestSyncResetForUser).not.toHaveBeenCalled();
    });

    it('resets sync for every session when the Locked people change', async () => {
      await sut.updateMyPreferences(unlocked, { privacy: { suppression: { personIds: [personId] } } });

      expect(mocks.session.requestSyncResetForUser).toHaveBeenCalledWith(unlocked.user.id);
    });

    it('resets sync for every session when the Locked scope changes', async () => {
      await sut.updateMyPreferences(unlocked, { privacy: { suppression: { scope: 'visible' } } });

      expect(mocks.session.requestSyncResetForUser).toHaveBeenCalledWith(unlocked.user.id);
    });
  });

  describe('skipped fork writes are logged (FL-71)', () => {
    it('warns when the preference history is not recorded because the fork schema is not writable', async () => {
      mocks.user.upsertMetadata.mockResolvedValue();
      mocks.session.requestSyncResetForUser.mockResolvedValue();
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.session.getByUserId.mockResolvedValue([]);
      mocks.user.addPreferenceHistory.mockResolvedValue(false);

      await sut.updateMyPreferences(authStub.user1, { ratings: { enabled: false } });

      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Preference history not recorded'));
    });
  });
}
