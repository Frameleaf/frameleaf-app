import type { UserAdmin } from 'src/database.js';
import { UserStatus } from 'src/enum.js';
import { authStub } from 'test/fixtures/auth.stub.js';

function createUserAdminFixture(overrides: Partial<UserAdmin>): UserAdmin {
  return {
    status: UserStatus.Active,
    importClaimPending: false,
    username: null,
    accountKind: 'standard',
    accessEndsAt: null,
    clusterGroupId: 'cluster-group-id',
    profileChangedAt: new Date('2021-01-01'),
    storageLabel: null,
    oauthId: null,
    shouldChangePassword: false,
    avatarColor: null,
    profileImagePath: '',
    createdAt: new Date('2021-01-01'),
    updatedAt: new Date('2021-01-01'),
    deletedAt: null,
    metadata: [],
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
    ...overrides,
  } as UserAdmin;
}

export const userStub = {
  admin: createUserAdminFixture({
    ...authStub.admin.user,
    id: 'admin_id',
    name: 'admin_name',
    storageLabel: 'admin',
  }),
  user1: createUserAdminFixture({
    ...authStub.user1.user,
    name: 'immich_name',
  }),
};
