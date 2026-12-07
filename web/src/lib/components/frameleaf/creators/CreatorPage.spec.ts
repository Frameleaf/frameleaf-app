import { MediaCreatorItemSort, MediaItemKind, MediaSection, type MediaCreatorItemsDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
import CreatorPage from './CreatorPage.svelte';
import { creatorFixture, itemFixture } from './creators.fixture';

const page = (change: Partial<MediaCreatorItemsDto> = {}): MediaCreatorItemsDto => ({
  items: [itemFixture()],
  page: 1,
  hasNextPage: false,
  ...change,
});
const props = (change: Record<string, unknown> = {}) => ({
  creator: creatorFixture(),
  section: null,
  list: null,
  kind: 'all' as const,
  unwatched: false,
  settings: false,
  onView: vi.fn(),
  onOpenItem: vi.fn(),
  ...change,
});
const lastQuery = () => sdkMock.getMediaCreatorItems.mock.calls.at(-1)?.[0];

beforeEach(() => {
  addMessages('dev', en);
  creatorsStore.reset();
  sdkMock.getMediaCreatorItems.mockResolvedValue(page());
  sdkMock.markMediaCreatorSeen.mockResolvedValue(creatorFixture());
});

describe('CreatorPage', () => {
  it('opens on the platform’s first section and records the visit', async () => {
    render(CreatorPage, props({ section: 'videos' }));
    await screen.findByRole('button', { name: 'Raising the frame' });
    expect(lastQuery()).toEqual({
      id: 'creator-1',
      section: MediaSection.Video,
      kind: undefined,
      unwatched: undefined,
      q: undefined,
      sort: MediaCreatorItemSort.Newest,
      page: 1,
    });
    expect(sdkMock.markMediaCreatorSeen).toHaveBeenCalledWith({ id: 'creator-1' });
    expect(screen.getByRole('navigation', { name: 'Mara Ellis sections' })).toHaveTextContent(
      'HomeVideosShortsLivePlaylists',
    );
  });

  it('asks the Library for the section, kind and "Not watched yet" in the address', async () => {
    const { rerender } = render(CreatorPage, props({ section: 'shorts', kind: 'video', unwatched: true }));
    await waitFor(() =>
      // FL-1966: a tab that holds only videos has no kind chips, so the kind in the address is not asked for
      expect(lastQuery()).toMatchObject({ section: MediaSection.Short, kind: undefined, unwatched: true }),
    );
    expect(screen.queryByRole('button', { name: 'Pictures' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Not watched yet' })).toHaveAttribute('aria-pressed', 'true');

    // An account's Videos is a cut of its posts.
    await rerender(props({ creator: creatorFixture({ provider: 'twitter' }), section: 'videos', kind: 'image' }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ section: MediaSection.Post, kind: MediaItemKind.Video }));
  });

  it('hands a chosen tab or filter to the address, and sorts, searches and pages itself', async () => {
    sdkMock.getMediaCreatorItems.mockResolvedValue(page({ hasNextPage: true }));
    const onView = vi.fn();
    render(CreatorPage, props({ onView, section: 'videos' }));
    await screen.findByRole('button', { name: 'Raising the frame' });

    await fireEvent.click(screen.getByRole('button', { name: 'Shorts' }));
    expect(onView).toHaveBeenCalledWith({ section: 'shorts', list: null });
    await fireEvent.click(screen.getByRole('button', { name: 'Not watched yet' }));
    expect(onView).toHaveBeenCalledWith({ unwatched: true });

    await fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), {
      target: { value: MediaCreatorItemSort.Longest },
    });
    await waitFor(() => expect(lastQuery()).toMatchObject({ sort: MediaCreatorItemSort.Longest, page: 1 }));

    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search Mara Ellis' }), {
      target: { value: ' larch ' },
    });
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: 'larch', page: 1 }));

    sdkMock.getMediaCreatorItems.mockResolvedValue(page({ items: [itemFixture({ assetId: 'asset-2' })], page: 2 }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: 'larch', page: 2 }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Raising the frame' })).toHaveLength(2));
  });

  it('opens a channel on Home: what to carry on with, then the newest of each kind (FL-1966)', async () => {
    sdkMock.getMediaCreatorItems.mockResolvedValue(
      page({
        items: [
          itemFixture({ position: 300 }),
          itemFixture({ assetId: 'short-1', title: 'Peg trick', section: MediaSection.Short }),
          // FL-1980: one video saved from two playlists is on both cards
          itemFixture({
            assetId: 'listed-1',
            title: 'Sills',
            playlistId: 'PL1',
            playlistTitle: 'Barn build',
            lists: [
              { id: 'PL1', title: 'Barn build', index: 2, count: 5 },
              { id: 'PL2', title: 'Sill joints', index: 1, count: 3 },
            ],
          }),
        ],
        hasNextPage: true,
      }),
    );
    const onView = vi.fn();
    render(CreatorPage, props({ onView }));
    expect(await screen.findByRole('region', { name: 'Carry on watching' })).toHaveTextContent('Raising the frame');
    expect(lastQuery()).toEqual({ id: 'creator-1', sort: MediaCreatorItemSort.Newest, page: 1 });
    expect(screen.getByRole('region', { name: 'Shorts' })).toHaveTextContent('Peg trick');
    // Home has no filters and no paging of its own; "See all" opens the full tab
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    await fireEvent.click(screen.getAllByRole('button', { name: 'See all' })[0]);
    expect(onView).toHaveBeenCalledWith({ section: 'videos' });
    await fireEvent.click(screen.getByRole('button', { name: /Barn build/ }));
    expect(onView).toHaveBeenCalledWith({ section: 'playlists', list: 'PL1' });
    await fireEvent.click(screen.getByRole('button', { name: /Sill joints/ }));
    expect(onView).toHaveBeenCalledWith({ section: 'playlists', list: 'PL2' });
  });

  it('opens a playlist as a numbered list in its own order, and carries on where it was left (FL-1966)', async () => {
    const listed = { playlistId: 'PL1', playlistTitle: 'Barn build', playlistCount: 5 };
    const second = itemFixture({ ...listed, assetId: 'asset-2', title: 'Sills', playlistIndex: 2 });
    sdkMock.getMediaCreatorItems.mockResolvedValue(
      page({ items: [itemFixture({ ...listed, playlistIndex: 1, watched: true }), second] }),
    );
    const onView = vi.fn();
    const onOpenItem = vi.fn();
    render(CreatorPage, props({ section: 'playlists', list: 'PL1', unwatched: true, onView, onOpenItem }));
    expect(await screen.findByRole('heading', { name: 'Barn build' })).toBeInTheDocument();
    expect(lastQuery()).toEqual({ id: 'creator-1', list: 'PL1', page: 1 });
    expect(
      screen.getByText('2 of 5 videos saved so far · 1 watched · kept in the playlist’s order'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sills/ })).toHaveTextContent('Up next');
    expect(screen.queryByRole('toolbar')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Carry on at video 2' }));
    expect(onOpenItem).toHaveBeenCalledWith(second, true);
    await fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Path' })).getByRole('button', { name: 'Playlists' }),
    );
    expect(onView).toHaveBeenCalledWith({ list: null });
  });

  it('reads the whole list before saying where it carries on (FL-1966)', async () => {
    const listed = { playlistId: 'PL1', playlistTitle: 'Barn build', watched: true };
    sdkMock.getMediaCreatorItems
      .mockResolvedValueOnce(page({ items: [itemFixture(listed)], hasNextPage: true }))
      .mockResolvedValueOnce(
        page({ items: [itemFixture({ ...listed, assetId: 'asset-2', watched: false })], page: 2 }),
      );
    render(CreatorPage, props({ section: 'playlists', list: 'PL1' }));
    expect(await screen.findByRole('button', { name: 'Carry on at video 2' })).toBeInTheDocument();
    expect(lastQuery()).toEqual({ id: 'creator-1', list: 'PL1', page: 2 });
  });

  it('leads an X timeline with the pinned post and keeps a thread together (FL-1966)', async () => {
    const post = (postId: string, change: object) =>
      itemFixture({ assetId: postId, postId, section: MediaSection.Post, kind: MediaItemKind.Image, ...change });
    sdkMock.getMediaCreatorItems.mockResolvedValue(
      page({
        items: [
          post('9', { pinned: true, description: 'Open day in May' }),
          post('3', { threadId: '2', description: 'Then the braces', publishedAt: '2026-03-02T00:00:00.000Z' }),
          post('2', { threadId: '2', description: 'First the posts', publishedAt: '2026-03-01T00:00:00.000Z' }),
        ],
      }),
    );
    render(CreatorPage, props({ creator: creatorFixture({ provider: 'twitter' }) }));
    expect(await screen.findByText('Pinned by Mara Ellis')).toBeInTheDocument();
    const thread = screen.getByRole('list', { name: 'Thread, 2 posts' });
    expect(thread).toHaveTextContent('2 of 2');
    expect(thread).toHaveTextContent('Then the braces');
    expect(thread).not.toHaveTextContent('First the posts');
    // a timeline holds pictures and videos, so both kind chips show
    expect(screen.getByRole('button', { name: 'Pictures' })).toBeInTheDocument();
  });

  it('offers nothing about watching on a pin board (FL-1966)', async () => {
    render(
      CreatorPage,
      props({ creator: creatorFixture({ provider: 'pinterest' }), section: 'pins', unwatched: true }),
    );
    await waitFor(() => expect(lastQuery()).toMatchObject({ section: MediaSection.Pin, unwatched: undefined }));
    expect(screen.queryByRole('button', { name: 'Not watched yet' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pictures' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Longest first' })).toBeNull();
  });

  it('shows what a site wrote as text, never as markup', async () => {
    const text = '<img src="x" onerror="window.evil()">Quarter-sawn larch';
    sdkMock.getMediaCreatorItems.mockResolvedValue(
      page({
        items: [
          itemFixture({
            kind: MediaItemKind.Image,
            section: MediaSection.Post,
            title: '',
            description: text,
            tags: ['<b>larch</b>'],
            duration: null,
          }),
        ],
      }),
    );
    const creator = creatorFixture({ provider: 'twitter', name: '<i>North</i> Timber', about: '<script>x</script>' });
    const { container } = render(CreatorPage, props({ creator }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByText('#<b>larch</b>')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('<i>North</i> Timber');
    expect(
      container.querySelector(
        ':scope [onerror], :scope script, :scope .cr-post-text img, :scope h1 i, :scope .cr-tags b',
      ),
    ).toBeNull();
  });
});
