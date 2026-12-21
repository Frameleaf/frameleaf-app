import { faker } from '@faker-js/faker';
import { SharedLinkType, type SharedLinkResponseDto } from '@frameleaf/sdk';
import { Sync } from 'factory.ts';

const buildSharedLinkDefaults = (): Sync.Builder<SharedLinkResponseDto> => ({
  id: faker.string.uuid(),
  userId: faker.string.uuid(),
  type: faker.helpers.enumValue(SharedLinkType),
  key: faker.word.sample(),
  description: faker.word.sample(),
  password: faker.word.sample(),
  createdAt: faker.date.past().toISOString(),
  expiresAt: faker.date.past().toISOString(),
  // Server-reported count and cover IDs default empty; specs populate both when exercising link covers.
  assets: [],
  assetCount: 0,
  coverAssetIds: [],
  allowUpload: faker.datatype.boolean(),
  allowDownload: faker.datatype.boolean(),
  showMetadata: faker.datatype.boolean(),
  slug: null,
  url: null,
  directUrl: null,
});

export const sharedLinkFactory = Sync.makeFactory<SharedLinkResponseDto>(buildSharedLinkDefaults);
