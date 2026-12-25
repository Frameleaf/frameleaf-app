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

it('opens without reading the album directory, which the page takes from the sidebar', async () => {
  const space = albumFactory.build({ id: 'space', kind: AlbumKind.Space });
  vi.mocked(getAlbumInfo).mockResolvedValue(space);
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

  expect(data).toMatchObject({ space: { id: 'space' }, linkedAlbums: [] });
  expect(getAlbumTree).not.toHaveBeenCalled();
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
