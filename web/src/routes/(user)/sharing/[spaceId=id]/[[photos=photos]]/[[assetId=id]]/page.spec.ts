import {
  AlbumKind,
  getAlbumInfo,
  getAlbumTree,
  getSharedSpaceActivity,
  getSharedSpaceAlbums,
  getSharedSpaceMembers,
  getSharedSpaceNew,
  getSharedSpacePeople,
  getSharedSpacePreview,
  getSharedSpaceSync,
  type SharedSpacePreviewResponseDto,
} from '@frameleaf/sdk';
import { albumFactory } from '@test-data/factories/album-factory';
import { load } from './+page';

vi.mock('$lib/utils/auth', () => ({ authenticate: vi.fn() }));
vi.mock('$lib/utils/i18n', () => ({ getFormatter: () => Promise.resolve((key: string) => key) }));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getAlbumInfo: vi.fn(),
  getAlbumTree: vi.fn(),
  getSharedSpaceActivity: vi.fn(),
  getSharedSpaceAlbums: vi.fn(),
  getSharedSpaceMembers: vi.fn(),
  getSharedSpaceNew: vi.fn(),
  getSharedSpacePeople: vi.fn(),
  getSharedSpacePreview: vi.fn(),
  getSharedSpaceSync: vi.fn(),
}));

const preview = (accepted: boolean) =>
  ({ id: 'space', albumName: 'QA walk space', accepted }) as SharedSpacePreviewResponseDto;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSharedSpacePreview).mockResolvedValue(preview(true));
});

it('knows the collections too, so their owner can share one that is only listed (FL-2070)', async () => {
  const space = albumFactory.build({ id: 'space', kind: AlbumKind.Space });
  const collection = albumFactory.build({ id: 'collection', kind: AlbumKind.Collection });
  const inside = albumFactory.build({ id: 'inside', kind: AlbumKind.Album, parentId: 'collection' });
  vi.mocked(getAlbumInfo).mockResolvedValue(space);
  vi.mocked(getAlbumTree).mockResolvedValue({
    collections: [{ collection, albums: [inside], albumCount: 1, assetCount: 0 }],
    albums: [],
    spaces: [space],
  });
  vi.mocked(getSharedSpaceAlbums).mockResolvedValue({ albums: [] });
  vi.mocked(getSharedSpaceMembers).mockResolvedValue({ members: [] } as never);
  vi.mocked(getSharedSpacePeople).mockResolvedValue([] as never);
  vi.mocked(getSharedSpaceNew).mockResolvedValue({} as never);
  vi.mocked(getSharedSpaceActivity).mockResolvedValue({} as never);
  vi.mocked(getSharedSpaceSync).mockResolvedValue(null as never);

  const data = await load({
    params: { spaceId: 'space' },
    url: new URL('http://localhost/sharing/space'),
    depends: vi.fn(),
  } as never);

  expect(data!.albums!.map(({ id }) => id)).toEqual(expect.arrayContaining(['collection', 'inside']));
});

it('shows someone invited the invitation, and asks nothing a member would (FL-2320)', async () => {
  vi.mocked(getSharedSpacePreview).mockResolvedValue(preview(false));

  const data = await load({
    params: { spaceId: 'space' },
    url: new URL('http://localhost/sharing/space'),
    depends: vi.fn(),
  } as never);

  expect(data).toMatchObject({ invitation: { id: 'space', accepted: false } });
  // an invitee cannot read these yet: each would answer 400
  for (const read of [
    getAlbumInfo,
    getSharedSpaceMembers,
    getSharedSpaceAlbums,
    getSharedSpacePeople,
    getSharedSpaceNew,
    getSharedSpaceActivity,
    getSharedSpaceSync,
  ]) {
    expect(read).not.toHaveBeenCalled();
  }
});
