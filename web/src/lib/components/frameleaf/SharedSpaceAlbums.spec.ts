import {
  getAlbumInfo,
  getAlbumRail,
  getSharedSpaceAlbums,
  linkSharedSpaceAlbum,
  unlinkSharedSpaceAlbum,
  AlbumKind,
  AlbumUserRole,
  type AlbumRailResponseDto,
  type SharedSpaceAlbumResponseDto,
  type UserResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { albumFactory, railOf } from '@test-data/factories/album-factory';
import en from '../../../../../i18n/en.json';
import SharedSpaceAlbums from './SharedSpaceAlbums.svelte';
import SpaceAlbumsDialog from './SpaceAlbumsDialog.svelte';

vi.mock('$lib/utils');
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getAlbumInfo: vi.fn(),
  getAlbumRail: vi.fn(),
  getSharedSpaceAlbums: vi.fn(),
  linkSharedSpaceAlbum: vi.fn(),
  unlinkSharedSpaceAlbum: vi.fn(),
}));

let signedInId = 'ada';
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    get user() {
      return { id: signedInId, name: 'Signed in', email: 'signed-in@example.com', isAdmin: false };
    },
    params: {},
    captureSession: () => () => true,
  },
}));

const user = (id: string, name: string): UserResponseDto =>
  ({
    id,
    name,
    email: `${id}@example.com`,
    profileImagePath: '',
    avatarColor: 'primary',
  }) as unknown as UserResponseDto;

const ada = user('ada', 'Ada');
const bo = user('bo', 'Bo');
const cy = user('cy', 'Cy');

const space = albumFactory.build({
  id: 'space-1',
  albumName: 'Family Space',
  kind: AlbumKind.Space,
  albumUsers: [
    { user: ada, role: AlbumUserRole.Owner },
    { user: bo, role: AlbumUserRole.Editor },
    { user: cy, role: AlbumUserRole.Viewer },
  ],
});

const linked = (overrides: Partial<SharedSpaceAlbumResponseDto>): SharedSpaceAlbumResponseDto => ({
  id: 'album-linked',
  albumName: 'Summer',
  icon: null,
  assetCount: 4,
  thumbnailAssetId: null,
  linkedAt: '2026-09-20T00:00:00.000Z',
  linkedBy: bo,
  canUnlink: false,
  includeSubAlbums: false,
  ...overrides,
});

const mine = [{ user: ada, role: AlbumUserRole.Owner }];
const trip = albumFactory.build({
  id: 'trip',
  albumName: 'Trip',
  kind: AlbumKind.Album,
  isLocked: false,
  parentId: null,
  albumUsers: mine,
});
const library = [
  trip,
  albumFactory.build({ ...trip, id: 'day', albumName: 'Day one', parentId: 'trip' }),
  albumFactory.build({ ...trip, id: 'years', albumName: 'Years', kind: AlbumKind.Collection }),
  albumFactory.build({ ...trip, id: 'secret', albumName: 'Secret', isLocked: true }),
  albumFactory.build({
    ...trip,
    id: 'bos',
    albumName: 'From Bo',
    albumUsers: [{ user: bo, role: AlbumUserRole.Owner }],
  }),
  space,
];

beforeEach(() => {
  vi.clearAllMocks();
  signedInId = 'ada';
  addMessages('dev', en);
  railSession.reset();
  vi.mocked(getAlbumRail).mockResolvedValue(railOf(library, 'ada'));
  vi.mocked(getAlbumInfo).mockImplementation(({ id }) => Promise.resolve({ ...space, id }));
  vi.mocked(getSharedSpaceAlbums).mockResolvedValue({ albums: [] });
});

describe('SharedSpaceAlbums', () => {
  it('opens an album that is shared with the space, and not a link from before that shares nothing', () => {
    render(SharedSpaceAlbums, {
      space,
      albums: [linked({}), linked({ id: 'old', albumName: 'Old', includeSubAlbums: null })],
      onChanged: vi.fn(),
    });

    expect(screen.getByRole('link', { name: /Summer/ })).toHaveAttribute('href', '/albums/album-linked');
    expect(screen.queryByRole('link', { name: /Old/ })).toBeNull();
    expect(screen.getByText(en.frameleaf_spaces_album_not_shared)).toBeInTheDocument();
  });

  it('offers sharing to the album’s owner, not to whoever first listed it', async () => {
    const old = { includeSubAlbums: null, canUnlink: true };
    render(SharedSpaceAlbums, {
      space,
      albums: [
        linked({ ...old, id: 'trip', albumName: 'Trip', linkedBy: bo }),
        linked({ ...old, id: 'bos', albumName: 'From Bo', linkedBy: ada }),
      ],
      library,
      onChanged: vi.fn(),
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Actions for Trip' }));
    expect(screen.getByRole('menuitem', { name: en.frameleaf_spaces_album_share_now })).toBeInTheDocument();
    await fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await fireEvent.click(screen.getByRole('button', { name: 'Actions for From Bo' }));
    expect(await screen.findByRole('menuitem', { name: en.frameleaf_spaces_album_remove })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: en.frameleaf_spaces_album_share_now })).toBeNull();
  });

  it('gives a viewer nothing to add or change', () => {
    signedInId = 'cy';
    render(SharedSpaceAlbums, { space, albums: [linked({})], onChanged: vi.fn() });

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('includes sub-albums or takes the album out, for the person who added it', async () => {
    const onChanged = vi.fn();
    render(SharedSpaceAlbums, {
      space,
      albums: [linked({ id: 'trip', albumName: 'Trip', linkedBy: ada, canUnlink: true })],
      library,
      onChanged,
    });

    await fireEvent.click(screen.getByRole('button', { name: 'Actions for Trip' }));
    await fireEvent.click(screen.getByRole('menuitemcheckbox', { name: en.frameleaf_album_share_include_sub_albums }));
    await waitFor(() =>
      expect(linkSharedSpaceAlbum).toHaveBeenCalledWith({
        id: 'space-1',
        albumId: 'trip',
        sharedSpaceAlbumLinkDto: { includeSubAlbums: true },
      }),
    );

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await fireEvent.click(screen.getByRole('button', { name: 'Actions for Trip' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: en.frameleaf_spaces_album_remove }));
    await waitFor(() => expect(unlinkSharedSpaceAlbum).toHaveBeenCalledWith({ id: 'space-1', albumId: 'trip' }));
  });
});

describe('SpaceAlbumsDialog', () => {
  it('offers only your own albums, never a Locked one, and adds several at once', async () => {
    const onChanged = vi.fn();
    render(SpaceAlbumsDialog, { space, open: true, onChanged });

    await fireEvent.click(await screen.findByRole('checkbox', { name: /^Trip/ }));
    expect(screen.queryByRole('checkbox', { name: /Secret/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /From Bo/ })).toBeNull();
    await fireEvent.click(screen.getByRole('checkbox', { name: /Include sub-albums/ }));
    // A collection holds no photos of its own, so it brings its albums whatever the switch says.
    await fireEvent.click(screen.getByRole('checkbox', { name: /Years/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Add 2 albums' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(vi.mocked(linkSharedSpaceAlbum).mock.calls.map(([call]) => call)).toEqual([
      { id: 'space-1', albumId: 'trip', sharedSpaceAlbumLinkDto: { includeSubAlbums: false } },
      { id: 'space-1', albumId: 'years', sharedSpaceAlbumLinkDto: { includeSubAlbums: true } },
    ]);
  });

  it('shows what is already in the space, and lets an old link be added again', async () => {
    vi.mocked(getSharedSpaceAlbums).mockResolvedValue({
      albums: [linked({ id: 'trip' }), linked({ id: 'day', includeSubAlbums: null })],
    });
    render(SpaceAlbumsDialog, { space, open: true, onChanged: vi.fn() });

    expect(await screen.findByRole('checkbox', { name: /Trip.*Already in this space/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /Day one/ })).toBeEnabled();
  });

  describe('an album already in two spaces, with its sub-albums in one of them', () => {
    const second = albumFactory.build({ ...space, id: 'space-2', albumName: 'Club' });
    const inBoth = () => {
      vi.mocked(getAlbumRail).mockResolvedValue(railOf([...library, second], 'ada'));
      vi.mocked(getSharedSpaceAlbums).mockImplementation(({ id }) =>
        Promise.resolve({ albums: [linked({ id: 'trip', includeSubAlbums: id === 'space-1' })] }),
      );
      render(SpaceAlbumsDialog, { album: trip, open: true, onChanged: vi.fn() });
    };

    it('changes neither when saved as it is', async () => {
      inBoth();
      const inside = await screen.findByRole<HTMLInputElement>('checkbox', { name: /Include sub-albums/ });
      expect(inside.indeterminate).toBe(true);
      await fireEvent.click(screen.getByRole('button', { name: en.save }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(linkSharedSpaceAlbum).not.toHaveBeenCalled();
      expect(unlinkSharedSpaceAlbum).not.toHaveBeenCalled();
    });

    it('includes them in both once asked', async () => {
      inBoth();
      await fireEvent.click(await screen.findByRole('checkbox', { name: /Include sub-albums/ }));
      await fireEvent.click(screen.getByRole('button', { name: en.save }));

      await waitFor(() =>
        expect(vi.mocked(linkSharedSpaceAlbum).mock.calls).toEqual([
          [{ id: 'space-2', albumId: 'trip', sharedSpaceAlbumLinkDto: { includeSubAlbums: true } }],
        ]),
      );
    });
  });

  it('keeps sub-albums included for an album that has none just now', async () => {
    vi.mocked(getAlbumRail).mockResolvedValue(railOf([trip, space], 'ada'));
    vi.mocked(getSharedSpaceAlbums).mockResolvedValue({ albums: [linked({ id: 'trip', includeSubAlbums: true })] });
    render(SpaceAlbumsDialog, { album: trip, open: true, onChanged: vi.fn() });

    expect(await screen.findByRole('checkbox', { name: /Include sub-albums/ })).toBeChecked();
    await fireEvent.click(screen.getByRole('button', { name: en.save }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(linkSharedSpaceAlbum).not.toHaveBeenCalled();
  });

  it('ignores an answer from before it was closed and opened again', async () => {
    const answers: ((value: AlbumRailResponseDto) => void)[] = [];
    vi.mocked(getAlbumRail).mockImplementation(() => new Promise((resolve) => void answers.push(resolve)));
    vi.mocked(getSharedSpaceAlbums).mockResolvedValue({ albums: [linked({ id: 'trip', includeSubAlbums: true })] });
    const props = { album: trip, onChanged: vi.fn() };
    const { rerender } = render(SpaceAlbumsDialog, { ...props, open: true });
    await rerender({ ...props, open: false });
    await rerender({ ...props, open: true });

    answers[1](railOf(library, 'ada'));
    const box = await screen.findByRole('checkbox', { name: /Family Space/ });
    await fireEvent.click(box);
    answers[0](railOf(library, 'ada'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(box).not.toBeChecked();
  });

  it('takes an album out of a space from the album', async () => {
    vi.mocked(getSharedSpaceAlbums).mockResolvedValue({ albums: [linked({ id: 'trip', includeSubAlbums: true })] });
    render(SpaceAlbumsDialog, { album: trip, open: true, onChanged: vi.fn() });

    const box = await screen.findByRole('checkbox', { name: /Family Space.*3 people/ });
    expect(box).toBeChecked();
    await fireEvent.click(box);
    await fireEvent.click(screen.getByRole('button', { name: en.save }));

    await waitFor(() => expect(unlinkSharedSpaceAlbum).toHaveBeenCalledWith({ id: 'space-1', albumId: 'trip' }));
    expect(linkSharedSpaceAlbum).not.toHaveBeenCalled();
  });
});
