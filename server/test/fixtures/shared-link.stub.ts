import { DateTime } from 'luxon';
import type { MapAsset } from 'src/dtos/asset-response.dto.js';
import { SharedLinkType } from 'src/enum.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { userStub } from 'test/fixtures/user.stub.js';

const NOW = new Date();
const NEXT_DAY = DateTime.now().plus({ days: 1 }).toJSDate();
const PREVIOUS_DAY = DateTime.now().minus({ days: 1 }).toJSDate();

const FIXED_LINK_KEY = Buffer.from(
  '2c2b646895f84753bff43fb696ad124f3b0faf2a0bd547406f26fa4a76b5c71990092baa536275654b2ab7a191fb21a6d6cd',
  'hex',
);

const BASE_SHARED_LINK = {
  id: '123',
  userId: authStub.admin.user.id,
  key: FIXED_LINK_KEY,
  type: SharedLinkType.Album,
  createdAt: NOW,
  expiresAt: NEXT_DAY,
  allowUpload: true,
  allowDownload: true,
  showExif: true,
  albumId: null,
  album: null,
  owner: null,
  description: null,
  password: null as string | null,
  slug: null,
  webSizeOnly: false,
  includeSubAlbums: false,
  uploadOnly: false,
  askUploaderName: false,
  uploadLimit: null,
  uploadCount: 0,
};

function createSharedLinkFixture<T extends Record<string, unknown>>(overrides: T) {
  return Object.freeze({
    ...BASE_SHARED_LINK,
    ...overrides,
  });
}

export const sharedLinkStub = {
  individual: createSharedLinkFixture({
    type: SharedLinkType.Individual,
    assets: [AssetFactory.create()],
    password: 'password',
  }),
  valid: createSharedLinkFixture({
    user: userStub.admin,
    assets: [] as MapAsset[],
  }),
  expired: createSharedLinkFixture({
    user: userStub.admin,
    expiresAt: PREVIOUS_DAY,
    assets: [] as MapAsset[],
  }),
  passwordRequired: createSharedLinkFixture({
    password: 'password',
    assets: [],
  }),
};
