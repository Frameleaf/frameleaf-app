import type { AuthSession, AuthUser } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';

function createAuthUser(overrides: Partial<AuthUser> & Pick<AuthUser, 'id' | 'name' | 'email' | 'isAdmin'>): AuthUser {
  return {
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
    ...overrides,
  };
}

function createAuthContext(dto: AuthDto): Readonly<AuthDto> {
  return Object.freeze<AuthDto>(dto);
}

const adminIdentity = createAuthUser({
  id: 'admin_id',
  name: 'admin',
  email: 'admin@test.com',
  isAdmin: true,
});

const standardIdentity = createAuthUser({
  id: 'user-id',
  name: 'User 1',
  email: 'immich@test.com',
  isAdmin: false,
});

export const authStub = {
  admin: createAuthContext({ user: adminIdentity }),
  user1: createAuthContext({
    user: standardIdentity,
    session: {
      id: 'token-id',
    } as AuthSession,
  }),
  adminWithElevatedPermission: createAuthContext({
    user: adminIdentity,
    session: {
      id: 'token-id-elevated',
      hasElevatedPermission: true,
    } as AuthSession,
  }),
  adminSharedLink: Object.freeze({
    user: adminIdentity,
    sharedLink: {
      id: '123',
      userId: '42',
      albumId: null,
      showExif: true,
      allowDownload: true,
      allowUpload: true,
      expiresAt: null,
      password: null,
    },
  }),
};
