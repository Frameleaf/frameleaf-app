import { faker } from '@faker-js/faker';
import { UserAvatarColor, UserStatus, type UserAdminResponseDto, type UserLicense } from '@frameleaf/sdk';
import { Sync } from 'factory.ts';

const recentIsoTimestamp = () => faker.date.recent().toISOString();

const buildUserAdminDefaults = (): Sync.Builder<UserAdminResponseDto> => ({
  id: faker.string.uuid(),
  clusterGroupId: faker.string.uuid(),
  email: faker.internet.email(),
  name: faker.person.fullName(),
  avatarColor: UserAvatarColor.Primary,
  profileImagePath: '',
  isAdmin: true,
  status: UserStatus.Active,
  oauthId: '',
  storageLabel: null,
  quotaUsageInBytes: 0,
  quotaSizeInBytes: 1000,
  uploadsPaused: false,
  lockedEncryption: false,
  shouldChangePassword: false,
  deletedAt: null,
  createdAt: recentIsoTimestamp(),
  updatedAt: recentIsoTimestamp(),
  profileChangedAt: recentIsoTimestamp(),
  license: {
    kind: 'individual' as UserLicense['kind'],
    keyHint: 'KEY1',
    activatedAt: new Date().toISOString(),
  },
});

export const userAdminFactory = Sync.makeFactory<UserAdminResponseDto>(buildUserAdminDefaults);
