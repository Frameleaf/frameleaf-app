import { faker } from '@faker-js/faker';
import { AlbumKind, AlbumUserRole, AssetOrder, type AlbumRailItemDto, type AlbumResponseDto } from '@frameleaf/sdk';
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

/** The same albums as `GET /albums/rail` sends them to `userId`. */
export const railOf = (albums: AlbumResponseDto[], userId: string): { albums: AlbumRailItemDto[] } => ({
  albums: albums.map((album) => ({
    id: album.id,
    albumName: album.albumName,
    parentId: album.parentId,
    kind: album.kind,
    icon: album.icon,
    color: album.color ?? null,
    sortOrder: album.sortOrder,
    role: album.albumUsers.find(({ user }) => user.id === userId)?.role ?? AlbumUserRole.Viewer,
    shared: album.shared,
    isLocked: album.isLocked ?? false,
    isSmart: album.isSmart ?? false,
    smartRuleId: album.smartRuleId ?? null,
    assetCount: album.assetCount,
    bookmarkCount: album.bookmarkCount ?? 0,
    updatedAt: album.updatedAt,
    startDate: album.startDate,
    endDate: album.endDate,
  })),
});
