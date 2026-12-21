const EPOCH_FIXTURE_DATE = '2021-01-01';

const makeFixtureAccount = (email: string, name: string, password: string) => ({
  email,
  name,
  password,
});

export const uuidDto = {
  notFound: '00000000-0000-4000-a000-000000000000',
  dummy: '00000000-0000-4000-a000-000000000001',
};

const defaultAdminCredentials = {
  email: 'admin@example.com',
  password: 'password',
};

export const loginDto = {
  admin: defaultAdminCredentials,
};

export const signupDto = {
  admin: {
    ...defaultAdminCredentials,
    name: 'Immich Admin',
  },
};

const primaryUser = makeFixtureAccount('user1@example.com', 'User 1', 'password1');

export const createUserDto = {
  create(key: string) {
    return makeFixtureAccount(`${key}@example.com`, `Generated User ${key}`, `password-${key}`);
  },
  user1: primaryUser,
  user2: makeFixtureAccount('user2@example.com', 'User 2', 'password12'),
  user3: makeFixtureAccount('user3@example.com', 'User 3', 'password123'),
  user4: makeFixtureAccount('user4@example.com', 'User 4', 'password123'),
  userQuota: {
    ...makeFixtureAccount('user-quota@example.com', 'User Quota', 'password-quota'),
    quotaSizeInBytes: 512,
  },
};

export const userDto = {
  user1: {
    ...primaryUser,
    assets: [],
    createdAt: new Date(EPOCH_FIXTURE_DATE),
    deletedAt: null,
    oauthId: '',
    profileImagePath: '',
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
    shouldChangePassword: false,
    storageLabel: null,
    tags: [],
    updatedAt: new Date(EPOCH_FIXTURE_DATE),
  },
};
