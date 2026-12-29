import {
  addAssetsToAlbum,
  createAlbum,
  searchAssets,
  searchMemories,
  updateMemory,
  updateMyPreferences,
  type MemoryResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { memoryManager } from '$lib/managers/memory-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../i18n/en.json';
import MemoriesPanel from './MemoriesPanel.svelte';

vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: { prints: true } } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  searchMemories: vi.fn().mockResolvedValue([]),
  searchAssetStatistics: vi.fn().mockResolvedValue({ total: 1 }),
  updateMyPreferences: vi.fn(),
  memoriesStatistics: vi.fn().mockResolvedValue({ total: 0 }),
  getMemoryShowLess: vi.fn().mockResolvedValue([]),
  updateMemory: vi.fn(),
  searchAssets: vi.fn(),
  createAlbum: vi.fn(),
  addAssetsToAlbum: vi.fn(),
}));

const memory = (id: string, assets: unknown[]) =>
  ({
    id,
    type: 'on_this_day',
    data: { year: 2020 },
    memoryAt: '2026-09-24T00:00:00.000Z',
    createdAt: '2026-09-24T00:00:00.000Z',
    updatedAt: '2026-09-24T00:00:00.000Z',
    isSaved: false,
    ownerId: 'me',
    assets,
  }) as unknown as MemoryResponseDto;

describe('MemoriesPanel', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  afterEach(() => {
    authManager.reset();
    memoryManager.memories = [];
    memoryManager.hidden = [];
    memoryManager.preparing = false;
    vi.useRealTimers();
  });

  describe("Mother's Day and Father's Day (FL-880)", () => {
    const recap = (occasion?: { kind: string; personId: string }) =>
      ({
        ...memory('memory-occasion', [{ id: 'asset-1', visibility: 'timeline' }]),
        type: 'person_recap',
        data: {
          kind: 'person_recap',
          year: 2026,
          subject: 'person',
          subjectId: 'mum',
          name: 'Margaret',
          assetCount: 3,
        },
        memoryAt: '2026-05-10T00:00:00.000Z',
        // cast: the SDK gains `occasion` when it is regenerated
        ...(occasion && { occasion }),
      }) as unknown as MemoryResponseDto;

    const onTheDay = () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 4, 10, 12));
    };

    it('labels the card with the day, the person and who they are, under Today', () => {
      onTheDay();
      memoryManager.memories = [recap({ kind: 'mothers_day', personId: 'mum' })];

      render(MemoriesPanel);

      const today = screen.getByRole('region', { name: 'Today' });
      expect(within(today).getByText("Mother's Day")).toBeInTheDocument();
      expect(within(today).getByText('Margaret through the years')).toBeInTheDocument();
      expect(within(today).getByText("For Mother's Day · your mother")).toBeInTheDocument();
    });

    it("says your father on Father's Day and your child on a parent's own day", () => {
      onTheDay();
      memoryManager.memories = [
        { ...recap({ kind: 'fathers_day', personId: 'dad' }), id: 'father' },
        { ...recap({ kind: 'mothers_day_child', personId: 'sam' }), id: 'child' },
      ];

      render(MemoriesPanel);

      expect(screen.getByText("For Father's Day · your father")).toBeInTheDocument();
      expect(screen.getByText("For Mother's Day · your child")).toBeInTheDocument();
    });

    it('shows an ordinary recap without an occasion, or with one it does not know', () => {
      onTheDay();
      memoryManager.memories = [
        { ...recap(), id: 'plain' },
        { ...recap({ kind: 'a_later_occasion', personId: 'mum' }), id: 'unknown' },
      ];

      render(MemoriesPanel);

      expect(screen.getAllByText('2026 with Margaret')).toHaveLength(2);
      expect(screen.queryByText('Margaret through the years')).toBeNull();
    });
  });

  describe('memories from shared spaces (FL-829)', () => {
    const today = () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 8, 24, 12));
    };
    const fromSpace = (name: string) =>
      ({
        ...memory('memory-space', [{ id: 'asset-1', visibility: 'timeline' }]),
        showAt: '2026-09-24T00:00:00.000Z',
        hideAt: '2026-09-24T23:59:59.999Z',
        sourceSpace: { id: 'space-1', name },
      }) as MemoryResponseDto;

    it('labels a memory from a shared space with the space, in place of its kind', () => {
      today();
      memoryManager.memories = [fromSpace('Family Space')];

      render(MemoriesPanel);

      expect(screen.getByText('In Family Space')).toBeInTheDocument();
    });

    it("labels the owner's own memories with their kind only", () => {
      today();
      memoryManager.memories = [
        {
          ...memory('memory-own', [{ id: 'asset-1', visibility: 'timeline' }]),
          showAt: '2026-09-24T00:00:00.000Z',
        } as MemoryResponseDto,
      ];

      render(MemoriesPanel);

      expect(screen.queryByText(/^In /)).toBeNull();
    });

    it('says in Memory settings where memories from shared spaces are turned on or off', async () => {
      render(MemoriesPanel);

      await fireEvent.click(screen.getByRole('button', { name: 'Memory settings' }));

      expect(
        screen.getByText('Memories from shared spaces are turned on or off in each space’s settings.'),
      ).toBeInTheDocument();
    });
  });

  // FL-83: an emptied memory is deleted when its Undo closes, but one the server still returns (a
  // reload inside the window) must not break the index.
  it('renders the index without throwing when a memory has no items', () => {
    memoryManager.memories = [memory('memory-empty', [])];

    expect(() => render(MemoriesPanel)).not.toThrow();
  });

  // FL-62: the card's overline and its hover preview come from the shared Memories engine.
  it('labels a card by kind and gives its cover the engine preview motion', () => {
    memoryManager.memories = [
      memory('memory-1', [
        { id: 'asset-1', type: 'IMAGE', visibility: 'timeline', localDateTime: '2020-09-24T10:00:00.000Z' },
      ]),
    ];

    const { container } = render(MemoriesPanel);

    expect(screen.getByText('Memory')).toBeInTheDocument();
    const cover = container.querySelector(':scope .fm-card-main img');
    expect(cover?.getAttribute('style')).toContain('--kb-from');
    expect(cover?.getAttribute('style')).toContain('--kb-duration: 9s');
  });

  it('never uses a Locked item as the cover', () => {
    memoryManager.memories = [
      memory('memory-2', [
        { id: 'locked-1', type: 'IMAGE', visibility: 'locked', localDateTime: '2020-09-24T10:00:00.000Z' },
        { id: 'asset-2', type: 'IMAGE', visibility: 'timeline', localDateTime: '2020-09-24T10:00:00.000Z' },
      ]),
    ];

    const { container } = render(MemoriesPanel);

    const cover = container.querySelector(':scope .fm-card-main img');
    expect(cover?.getAttribute('src')).toContain('asset-2');
    expect(container.getHTML()).not.toContain('locked-1/thumbnail');
  });

  const asset = (id: string) => ({
    id,
    type: 'IMAGE',
    visibility: 'timeline',
    localDateTime: '2020-09-24T10:00:00.000Z',
  });
  // an "on this day" memory shown for one calendar day (the server's window, UTC here)
  const onDay = (id: string, day: string, year: number, places?: string[]) =>
    ({
      ...memory(id, [asset(`${id}-asset`)]),
      data: { year, places },
      showAt: `${day}T00:00:00.000Z`,
      hideAt: `${day}T23:59:59.999Z`,
    }) as unknown as MemoryResponseDto;

  // FL-62 (MI-2..MI-7): the template's sections, badges and quiet card, from the viewer's local date.
  it('shows Today, Upcoming and Earlier with the template badges', () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 25, 12), toFake: ['Date'] });
    memoryManager.memories = [
      onDay('today', '2026-09-25', 2025, ['Jasper', 'Banff']),
      onDay('soon', '2026-09-28', 2024),
      onDay('yesterday', '2026-09-24', 2023),
    ];

    render(MemoriesPanel);

    const today = screen.getByRole('region', { name: 'Today' });
    // FL-1394 (B8): the title says how long ago and where; the line under it is the day and the places
    expect(within(today).getByText('One year ago in Jasper')).toBeInTheDocument();
    expect(within(today).getByText('September 25, 2025 · Jasper and 1 more')).toBeInTheDocument();
    const upcoming = screen.getByRole('region', { name: 'Upcoming' });
    expect(within(upcoming).getByText('2 years ago')).toBeInTheDocument();
    expect(within(upcoming).getByText('September 28, 2024')).toBeInTheDocument();
    expect(within(upcoming).getByText('Next 14 days')).toBeInTheDocument();
    expect(within(upcoming).getByText('In 3 days')).toBeInTheDocument();
    const earlier = screen.getByRole('region', { name: 'Earlier' });
    expect(within(earlier).getByText('Yesterday')).toBeInTheDocument();
    expect(screen.getByText('September 25, 2026 · days worth revisiting from your library')).toBeInTheDocument();
  });

  // FL-1394 (B8): an empty day is one quiet line, with no photo borrowed from another day.
  it('says nothing is for today in one line, with the next memory by its title and no photo', () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 25, 12), toFake: ['Date'] });
    memoryManager.memories = [onDay('soon', '2026-09-26', 2024, ['Jasper']), onDay('later', '2026-09-30', 2025)];

    render(MemoriesPanel);

    const today = screen.getByRole('region', { name: 'Today' });
    expect(within(today).getByText('Nothing from this day yet')).toBeInTheDocument();
    expect(within(today).getByText('Your next memory arrives tomorrow: 2 years ago in Jasper.')).toBeInTheDocument();
    expect(within(today).queryByRole('img')).not.toBeInTheDocument();
    expect(today.querySelector('img')).toBeNull();
  });

  it('counts the days to the next memory, and says when memories appear if none is coming', async () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 25, 12), toFake: ['Date'] });
    memoryManager.memories = [onDay('later', '2026-09-30', 2025)];

    const { unmount } = render(MemoriesPanel);
    expect(screen.getByText('Your next memory arrives in 5 days: One year ago.')).toBeInTheDocument();
    unmount();

    memoryManager.memories = [];
    render(MemoriesPanel);
    expect(screen.getByText('Nothing from this day yet')).toBeInTheDocument();
    expect(screen.getByText('Memories appear here on the anniversary of your photos and videos.')).toBeInTheDocument();
  });

  // FL-1412 (M13): a quiet day with nothing else to show is the one empty-page pattern, once.
  it('shows a quiet day with no memories at all as one empty state, with no empty sections under it', () => {
    render(MemoriesPanel);

    const empty = screen.getByTestId('frameleaf-empty-state');
    expect(within(empty).getByRole('heading', { name: 'Nothing from this day yet' })).toBeInTheDocument();
    expect(empty).toHaveTextContent('Memories appear here on the anniversary of your photos and videos.');
    expect(empty.querySelector('button, a')).toBeNull();
    expect(screen.getAllByTestId('frameleaf-empty-state')).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Today' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Earlier' })).not.toBeInTheDocument();
    expect(screen.queryByText('No memories yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing earlier')).not.toBeInTheDocument();
  });

  it('never puts a second empty message under the quiet Today line', () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 25, 12), toFake: ['Date'] });
    memoryManager.memories = [onDay('later', '2026-09-30', 2025)];

    render(MemoriesPanel);

    expect(screen.getByText('Nothing from this day yet')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Earlier' })).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing earlier')).not.toBeInTheDocument();
  });

  // FL-1408 (M8): the day after a first import the page has one message, and no "No memories yet" under it.
  it('says the memories are being prepared, and nothing else, before the first overnight run', () => {
    memoryManager.preparing = true;

    render(MemoriesPanel);

    // FL-1412 (M13): the same words, in the one empty-page pattern.
    const empty = screen.getByTestId('frameleaf-empty-state');
    expect(within(empty).getByRole('heading', { name: 'Your memories are being prepared' })).toBeInTheDocument();
    expect(empty).toHaveTextContent(
      'Frameleaf looks back through new photos overnight. They will be here by tomorrow morning.',
    );
    expect(empty.querySelector('button, a')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Today' })).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing from this day yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Earlier' })).not.toBeInTheDocument();
    expect(screen.queryByText('No memories yet')).not.toBeInTheDocument();
  });

  // FL-1408 (M8): years with a photo or two each arrive as one memory, named for its years.
  it('shows small years gathered into one "On this day" card that names them', () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 25, 12), toFake: ['Date'] });
    const taken = (id: string, year: number) => ({ ...asset(id), localDateTime: `${year}-09-25T10:00:00.000Z` });
    memoryManager.memories = [
      { ...onDay('own', '2026-09-25', 2024), assets: [1, 2, 3].map((n) => taken(`own-${n}`, 2024)) },
      { ...onDay('gathered', '2026-09-25', 2025), assets: [taken('a', 2025), taken('b', 2023), taken('c', 2019)] },
    ] as MemoryResponseDto[];

    render(MemoriesPanel);

    const cards = [...screen.getByRole('region', { name: 'Today' }).querySelectorAll('.fm-card')];
    expect(cards).toHaveLength(2);
    // the gathered card leads the day; the year with three photos keeps its own
    expect(within(cards[0] as HTMLElement).getByText('On this day')).toBeInTheDocument();
    expect(within(cards[0] as HTMLElement).getByText('In 2025, 2023, and 2019')).toBeInTheDocument();
    expect(within(cards[0] as HTMLElement).getByText('3 items')).toBeInTheDocument();
    expect(within(cards[1] as HTMLElement).getByText('2 years ago')).toBeInTheDocument();
  });

  // MI-1: Hide memory replaces deletion, and Restore brings it back from Hidden memories.
  it('hides a memory into Hidden memories and restores it', async () => {
    const target = onDay('old', '2026-08-01', 2020);
    memoryManager.memories = [target];
    vi.mocked(updateMemory).mockResolvedValueOnce({ ...target, isHidden: true });
    vi.mocked(updateMemory).mockResolvedValueOnce({ ...target, isHidden: false });

    render(MemoriesPanel);

    await fireEvent.click(screen.getByRole('button', { name: /More actions for 6 years ago/ }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Hide memory' }));
    await vi.waitFor(() => expect(memoryManager.hidden).toHaveLength(1));
    expect(updateMemory).toHaveBeenCalledWith({ id: 'old', memoryUpdateDto: { isHidden: true } });
    expect(memoryManager.memories).toHaveLength(0);

    await fireEvent.click(await screen.findByRole('button', { name: /Show 1/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await vi.waitFor(() => expect(memoryManager.memories).toHaveLength(1));
    expect(updateMemory).toHaveBeenLastCalledWith({ id: 'old', memoryUpdateDto: { isHidden: false } });
    expect(memoryManager.hidden).toHaveLength(0);
  });

  // FL-1068 (approved mock FL-857): a photo book from a memory, from its card's menu.
  it('starts a photo book from a memory', async () => {
    memoryManager.memories = [onDay('old', '2026-08-01', 2020)];

    render(MemoriesPanel);

    await fireEvent.click(screen.getByRole('button', { name: /More actions for 6 years ago/ }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Make a book' }));
    expect(goto).toHaveBeenCalledWith('/prints?view=book&source=memory%3Aold');
  });

  // FL-356: a visit to a landmark wears the landmark's badge and can be kept as an album.
  it('saves a landmark visit as an album of everything taken there', async () => {
    const landmark = { id: 'Q181185', name: 'Disneyland Park', kind: 'theme_park' };
    const data = { kind: 'event_story', year: 2026, startDate: '2026-08-01', endDate: '2026-08-01', dayCount: 1 };
    const visit = { ...onDay('visit', '2026-08-01', 2026), type: 'event_story', data: { ...data, landmark } };
    memoryManager.memories = [visit as never, onDay('old', '2026-08-02', 2020)];
    vi.mocked(searchAssets).mockResolvedValue({ assets: { items: [{ id: 'a' }], total: 1 } } as never);
    vi.mocked(createAlbum).mockResolvedValue({ id: 'album' } as never);
    vi.mocked(addAssetsToAlbum).mockResolvedValue([]);

    const { container } = render(MemoriesPanel);

    expect(container.querySelectorAll('.lm-badge-kind')).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: /More actions for 6 years ago/ }));
    expect(screen.queryByRole('menuitem', { name: 'Save as album' })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /More actions for A day at Disneyland Park/ }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Save as album' }));

    expect(await screen.findByText('Saved to Albums')).toBeInTheDocument();
    expect(createAlbum).toHaveBeenCalledWith({ createAlbumDto: { albumName: 'A day at Disneyland Park' } });
    // everything taken at the landmark that day, and the memory's own item taken beside it
    expect(addAssetsToAlbum).toHaveBeenCalledWith({ id: 'album', bulkIdsDto: { ids: ['a', 'visit-asset'] } });
  });

  it('loads hidden memories from the server', () => {
    render(MemoriesPanel);
    expect(searchMemories).toHaveBeenCalledWith(expect.objectContaining({ isHidden: true }));
  });

  it('opens Memory settings with the template labels', async () => {
    render(MemoriesPanel);

    await fireEvent.click(screen.getByRole('button', { name: 'Memory settings' }));

    const settings = screen.getByRole('dialog', { name: 'Memory settings' });
    expect(within(settings).getByRole('switch', { name: /Show upcoming/ })).toBeInTheDocument();
    expect(within(settings).getByText('Preview memories for the next two weeks')).toBeInTheDocument();
    expect(within(settings).getByText('Show memories you have marked with a heart')).toBeInTheDocument();
  });

  it('uses role="group" with aria-pressed for filter pills and hides Made for you when autoMovies is false', () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 25, 12), toFake: ['Date'] });
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(
      preferencesFactory.build({
        memories: { enabled: true, autoMovies: false } as never,
      }),
    );
    const rich = {
      ...onDay('today-rich', '2026-09-25', 2025, ['Kyoto', 'Tokyo']),
      assets: ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => asset(id)),
    } as unknown as MemoryResponseDto;
    memoryManager.memories = [rich];

    const { container } = render(MemoriesPanel);

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    const filterGroup = screen.getByRole('group', { name: 'Filter memories' });
    expect(within(filterGroup).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(filterGroup).queryByRole('button', { name: 'Made for you' })).not.toBeInTheDocument();
    expect(container.querySelector('.fm-movie-chip')).toBeNull();
  });

  it('saves Made for you movies from Memory settings', async () => {
    const chosen = (autoMovies: boolean) =>
      preferencesFactory.build({ memories: { enabled: true, autoMovies } as never });
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(chosen(true));
    vi.mocked(updateMyPreferences).mockResolvedValue(chosen(false));
    render(MemoriesPanel);

    await fireEvent.click(screen.getByRole('button', { name: 'Memory settings' }));
    const movies = screen.getByRole('switch', { name: new RegExp(en.frameleaf_memories_auto_movies) });
    expect(movies).toBeChecked();
    await fireEvent.click(movies);

    expect(updateMyPreferences).toHaveBeenCalledWith({ userPreferencesUpdateDto: { memories: { autoMovies: false } } });
    await waitFor(() => expect(movies).not.toBeChecked());
  });

  it('handles applyPreferences rejections cleanly in Memory settings without unhandled rejection', async () => {
    const spy = vi.spyOn(memoryManager, 'applyPreferences').mockRejectedValueOnce(new Error('network down'));
    render(MemoriesPanel);

    await fireEvent.click(screen.getByRole('button', { name: 'Memory settings' }));
    await fireEvent.click(screen.getByRole('switch', { name: /Show upcoming/ }));

    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  });
});
