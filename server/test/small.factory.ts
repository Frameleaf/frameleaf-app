import { v4 as uuidV4, v7 as uuidV7 } from 'uuid';
import { expect } from 'vitest';
import { AuthApiKey, AuthSharedLink, AuthUser, Library, UserAdmin } from 'src/database.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { QueueStatisticsDto } from 'src/dtos/queue.dto.js';
import { LibraryThumbnailMode, Permission, UserStatus } from 'src/enum.js';

type AuthUserSeed = Omit<
  Partial<UserAdmin>,
  | 'createdAt'
  | 'updatedAt'
  | 'deletedAt'
  | 'fileCreatedAt'
  | 'fileModifiedAt'
  | 'localDateTime'
  | 'profileChangedAt'
  | 'accessEndsAt'
>;

type AuthSessionSeed = {
  id?: string;
  hasElevatedPermission?: boolean;
  oauthBearerToken?: string | null;
};

type AuthFactoryInput = {
  apiKey?: Partial<AuthApiKey>;
  session?: AuthSessionSeed;
  sharedLink?: Partial<AuthSharedLink>;
  user?: AuthUserSeed;
};

type AssetOcrSeed = {
  id?: string;
  updateId?: string;
  assetId?: string;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  x3?: number;
  y3?: number;
  x4?: number;
  y4?: number;
  boxScore?: number;
  textScore?: number;
  text?: string;
  isVisible?: boolean;
  updatedAt?: Date;
};

type ValidationErrorEntry = {
  path: ReadonlyArray<string | number>;
  message: string;
};

export const newUuid = () => uuidV4();
export const newUuidV7 = () => uuidV7();
export const newUuids = () => Array.from({ length: 100 }, () => newUuid());
export const newDate = () => new Date();
export const newSha1 = () => Buffer.from('this is a fake hash');

export const newEmbedding = (dimensions = 512) => {
  const vector = Array.from({ length: dimensions }, () => Math.random());
  return `[${vector.join(',')}]`;
};

const buildUserAdmin = (overrides: Partial<UserAdmin> = {}) => {
  const now = newDate();
  return {
    id: overrides.id ?? newUuid(),
    name: overrides.name ?? 'Test User',
    email: overrides.email ?? 'test@example.com',
    profileImagePath: overrides.profileImagePath ?? '',
    profileChangedAt: overrides.profileChangedAt ?? now,
    storageLabel: overrides.storageLabel ?? null,
    shouldChangePassword: overrides.shouldChangePassword ?? false,
    isAdmin: overrides.isAdmin ?? false,
    avatarColor: overrides.avatarColor ?? null,
    createdAt: overrides.createdAt ?? newDate(),
    updatedAt: overrides.updatedAt ?? newDate(),
    deletedAt: overrides.deletedAt ?? null,
    oauthId: overrides.oauthId ?? null,
    quotaSizeInBytes: overrides.quotaSizeInBytes ?? null,
    quotaUsageInBytes: overrides.quotaUsageInBytes ?? 0,
    status: overrides.status ?? UserStatus.Active,
    metadata: overrides.metadata ?? [],
    username: overrides.username ?? null,
    accountKind: overrides.accountKind ?? 'standard',
    accessEndsAt: overrides.accessEndsAt ?? null,
  };
};

const buildAuthUser = (overrides: Partial<AuthUser> = {}) => ({
  id: overrides.id ?? newUuid(),
  isAdmin: overrides.isAdmin ?? false,
  name: overrides.name ?? 'Test User',
  email: overrides.email ?? 'test@example.com',
  quotaUsageInBytes: overrides.quotaUsageInBytes ?? 0,
  quotaSizeInBytes: overrides.quotaSizeInBytes ?? null,
});

const buildAuthApiKey = (overrides: Partial<AuthApiKey> = {}) => ({
  id: newUuid(),
  permissions: [Permission.All],
  ...overrides,
});

const buildAuthSharedLink = (overrides: Partial<AuthSharedLink> = {}) => {
  const base = {
    id: overrides.id ?? newUuid(),
    albumId: overrides.albumId ?? null,
    expiresAt: overrides.expiresAt ?? null,
    userId: overrides.userId ?? newUuid(),
    showExif: overrides.showExif ?? true,
    allowUpload: overrides.allowUpload ?? false,
    allowDownload: overrides.allowDownload ?? true,
    password: overrides.password ?? null,
  };

  // Preserve upload-only option keys only when explicitly provided, matching auth query hydration.
  return {
    ...base,
    ...(overrides.uploadOnly !== undefined ? { uploadOnly: overrides.uploadOnly } : {}),
    ...(overrides.askUploaderName !== undefined ? { askUploaderName: overrides.askUploaderName } : {}),
    ...(overrides.uploadLimit !== undefined ? { uploadLimit: overrides.uploadLimit } : {}),
  };
};

const buildAuth = ({ apiKey, session, sharedLink, user }: AuthFactoryInput = {}): AuthDto => {
  const resolvedUser = buildAuthUser(buildUserAdmin(user));
  const dto: AuthDto = { user: resolvedUser };

  if (apiKey) {
    dto.apiKey = buildAuthApiKey(apiKey);
  }

  if (session) {
    dto.session = {
      id: session.id ?? newUuid(),
      hasElevatedPermission: session.hasElevatedPermission ?? false,
    };
  }

  if (sharedLink) {
    dto.sharedLink = buildAuthSharedLink({ ...sharedLink, userId: resolvedUser.id });
  }

  return dto;
};

const buildQueueStatistics = (overrides?: Partial<QueueStatisticsDto>) => ({
  active: 0,
  completed: 0,
  failed: 0,
  delayed: 0,
  waiting: 0,
  paused: 0,
  ...overrides,
});

const buildLibrary = (overrides: Partial<Library> = {}) => ({
  id: newUuid(),
  createdAt: newDate(),
  updatedAt: newDate(),
  updateId: newUuidV7(),
  deletedAt: null,
  refreshedAt: null,
  name: 'Library',
  readOnly: false,
  folderAlbums: false,
  folderAlbumOptions: null,
  folderAlbumDisplay: null,
  thumbnailMode: LibraryThumbnailMode.Ahead,
  evictUnusedPreviews: false,
  assets: [],
  ownerId: newUuid(),
  importPaths: [],
  exclusionPatterns: [],
  ...overrides,
});

const buildVersionHistory = () => ({
  id: newUuid(),
  createdAt: newDate(),
  version: '1.123.45',
});

const buildAssetOcr = (overrides: AssetOcrSeed = {}) => ({
  id: newUuid(),
  updateId: newUuidV7(),
  updatedAt: newDate(),
  assetId: newUuid(),
  x1: 0.1,
  y1: 0.2,
  x2: 0.3,
  y2: 0.2,
  x3: 0.3,
  y3: 0.4,
  x4: 0.1,
  y4: 0.4,
  boxScore: 0.95,
  textScore: 0.92,
  text: 'Sample Text',
  isVisible: true,
  ...overrides,
});

const buildResponseMatchers = {
  badRequest: (message: any = null) => ({
    message: message ?? expect.anything(),
  }),
  validationError: (errors?: ReadonlyArray<ValidationErrorEntry>) => ({
    message: 'Validation failed',
    errors: errors ? expect.arrayContaining(errors.map((entry) => expect.objectContaining(entry))) : expect.any(Array),
    displayError: {
      version: 1,
      code: 'request_validation_failed',
      args: {},
      fallback: {
        locale: 'en',
        message: 'This request could not be accepted.',
      },
    },
  }),
};

export const factory = {
  assetOcr: buildAssetOcr,
  auth: buildAuth,
  library: buildLibrary,
  queueStatistics: buildQueueStatistics,
  versionHistory: buildVersionHistory,
  uuid: newUuid,
  buffer: () => Buffer.from('this is a fake buffer'),
  date: newDate,
  responses: buildResponseMatchers,
};
