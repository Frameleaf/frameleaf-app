import { faker } from '@faker-js/faker';
import { AlbumKind, AssetOrder, type AlbumResponseDto } from '@frameleaf/sdk';
import { Sync } from 'factory.ts';

const pastIsoTimestamp = () => faker.date.past().toISOString();

const buildAlbumDefaults = (): Sync.Builder<AlbumResponseDto> => ({
  id: faker.string.uuid(),
  kind: AlbumKind.Album,
  albumName: faker.commerce.product(),
  description: '',
  order: AssetOrder.Desc,
  albumThumbnailAssetId: null,
  assetCount: Sync.each((sequence) => sequence % 5),
  albumUsers: [],
  shared: false,
  hasSharedLink: false,
  isActivityEnabled: true,
  parentId: null,
  icon: null,
  color: null,
  sortOrder: null,
  createdAt: pastIsoTimestamp(),
  updatedAt: pastIsoTimestamp(),
});

export const albumFactory = Sync.makeFactory<AlbumResponseDto>(buildAlbumDefaults);
