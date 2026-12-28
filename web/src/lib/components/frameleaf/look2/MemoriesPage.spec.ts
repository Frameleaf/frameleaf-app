import { getMemoryShowLess, searchMemories, updateMemory, type MemoryResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import MemoriesPage from '$lib/components/frameleaf/look2/MemoriesPage.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { localToday } from '$lib/frameleaf/memory-stories';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { memoryManager } from '$lib/managers/memory-manager.svelte';

vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: { prints: true } } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  searchMemories: vi.fn().mockResolvedValue([]),
  memoriesStatistics: vi.fn().mockResolvedValue({ total: 0 }),
  getMemoryShowLess: vi.fn().mockResolvedValue([]),
  updateMemory: vi.fn(),
}));

const memory = (id: string, change: object = {}) =>
  ({
    id,
    type: 'on_this_day',
    data: { year: 2020 },
    memoryAt: `${localToday()}T00:00:00.000Z`,
    showAt: `${localToday()}T00:00:00.000Z`,
    hideAt: `${localToday()}T23:59:59.999Z`,
    createdAt: '2026-09-24T00:00:00.000Z',
    updatedAt: '2026-09-24T00:00:00.000Z',
    isSaved: false,
    isHidden: false,
    ownerId: 'me',
    title: id,
    studioMovieReady: false,
    assets: [{ id: `${id}-1`, visibility: 'timeline' }],
    ...change,
  }) as unknown as MemoryResponseDto;
const trip = (id: string, year: number, change: object = {}) =>
  memory(id, {
    type: 'event_story',
    showAt: null,
    hideAt: null,
    memoryAt: `${year}-07-01T00:00:00.000Z`,
    data: {
      kind: 'event_story',
      startDate: `${year}-07-01`,
      endDate: `${year}-07-03`,
      dayCount: 3,
      assetCount: 9,
      year,
      title: id,
    },
    ...change,
  });

beforeEach(() => {
  addMessages('dev', en);
  localStorage.clear();
  vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
  vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(false);
  vi.mocked(searchMemories).mockResolvedValue([]);
  vi.mocked(getMemoryShowLess).mockResolvedValue([]);
});
afterEach(() => {
  authManager.reset();
  memoryManager.memories = [];
  memoryManager.hidden = [];
  memoryManager.preparing = false;
  vi.restoreAllMocks();
});

const cards = () => screen.getAllByRole('article').map((card) => card.dataset.memory);

describe('Memories in Frameleaf 2.0 (FL-2489)', () => {
  it('opens on the memory of the day, and lists it once', () => {
    memoryManager.memories = [memory('Lake Day'), memory('Snow'), trip('Banff', 2024), trip('Lima', 2023)];
    render(MemoriesPage);
    expect(screen.getByRole('heading', { level: 1, name: 'Lake Day' })).toBeInTheDocument();
    expect(cards()).toEqual(['Snow', 'Banff', 'Lima']);
    expect(within(screen.getByRole('region', { name: 'Also Today' })).getByText('Snow')).toBeInTheDocument();
  });

  it('changes the cover when today’s memory arrives late, the list is read anew or a new day starts', async () => {
    const lead = (name: string) => screen.findByRole('heading', { level: 1, name });
    const best = trip('Banff', 2024, { importanceScore: 90 });
    const favorite = trip('Lima', 2023, { importanceScore: 10 });
    memoryManager.memories = [favorite];
    render(MemoriesPage);
    await lead('Lima');
    // Only Favorites turned off: the list is emptied, then read
    memoryManager.memories = [];
    await tick();
    memoryManager.memories = [favorite, best];
    await lead('Banff');
    memoryManager.memories = [favorite, best, memory('Lake Day')];
    await lead('Lake Day');
  });

  it('starts a new day with its own best memory', async () => {
    vi.useFakeTimers({ now: new Date(2026, 8, 24, 23, 59, 30) });
    try {
      const lima = trip('Lima', 2023, { importanceScore: 10 });
      memoryManager.memories = [lima];
      render(MemoriesPage);
      memoryManager.memories = [lima, trip('Banff', 2024, { importanceScore: 90 })];
      await tick();
      expect(screen.getByRole('heading', { level: 1, name: 'Lima' })).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(screen.getByRole('heading', { level: 1, name: 'Banff' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps every choice of the classic menu', async () => {
    memoryManager.memories = [memory('Lake Day'), trip('Banff', 2024)];
    render(MemoriesPage);
    await fireEvent.contextMenu(screen.getByRole('article'), { clientX: 10, clientY: 10 });
    const names = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());
    expect(names).toEqual(['Play', 'Make a Movie', 'Make a Book', 'Favorite', 'Show Fewer Trips', 'Hide Memory']);
  });

  it('filters by kind and by year, and goes back to every year', async () => {
    memoryManager.memories = [memory('Lake Day'), trip('Banff', 2024), trip('Lima', 2023)];
    render(MemoriesPage);
    await fireEvent.click(screen.getByRole('button', { name: 'Trips' }));
    expect(cards()).toEqual(['Banff', 'Lima']);
    await fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await fireEvent.click(screen.getByRole('button', { name: '2023, 1 memory' }));
    expect(cards()).toEqual(['Lima']);
    await fireEvent.click(screen.getByRole('button', { name: 'Show every year' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Lake Day' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    expect(screen.getByText(en.frameleaf_memories_favorites_help)).toBeInTheDocument();
  });

  it('shows the hidden memories and gives them back', async () => {
    memoryManager.memories = [memory('Lake Day')];
    memoryManager.hidden = [memory('Rainy', { isHidden: true })];
    vi.mocked(searchMemories).mockImplementation(({ isHidden }) =>
      Promise.resolve(isHidden ? [memory('Rainy', { isHidden: true })] : [memory('Lake Day')]),
    );
    render(MemoriesPage);
    await fireEvent.click(screen.getByRole('button', { name: 'More' }));
    await fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Hidden Memories (1)' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Hidden Memories' })).toBeInTheDocument();
    vi.mocked(updateMemory).mockResolvedValue(memory('Rainy'));
    await fireEvent.click(screen.getByRole('button', { name: /^Rainy/ }));
    await waitFor(() => expect(updateMemory).toHaveBeenCalledWith(expect.objectContaining({ id: 'Rainy' })));
  });

  it('says so when the memories are being prepared, are not there, or could not be read', () => {
    memoryManager.preparing = true;
    const { unmount } = render(MemoriesPage);
    expect(screen.getByText(en.frameleaf_memories_preparing_title)).toBeInTheDocument();
    unmount();
    memoryManager.preparing = false;
    const empty = render(MemoriesPage);
    expect(screen.getByText(en.frameleaf_memories_nothing_today)).toBeInTheDocument();
    empty.unmount();
    render(MemoriesPage, { loadFailed: true });
    expect(screen.getByText(en.frameleaf_memories_failed_title)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_memories_nothing_today)).not.toBeInTheDocument();
  });

  it('lists every memory in Advanced, to sort', async () => {
    vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(true);
    memoryManager.memories = [
      memory('Lake Day'),
      trip('Banff', 2024, { importanceScore: 40 }),
      trip('Lima', 2023, { importanceScore: 80, isSaved: true }),
    ];
    render(MemoriesPage);
    const earlier = () =>
      within(screen.getByRole('region', { name: 'Earlier' }))
        .getAllByRole('rowheader')
        .map((cell) => cell.querySelector('strong')?.textContent);
    expect(earlier()).toEqual(['Lima', 'Banff']);
    await fireEvent.click(screen.getAllByRole('button', { name: 'Date' })[0]);
    expect(earlier()).toEqual(['Banff', 'Lima']);
    expect(screen.getByRole('button', { name: 'Favorite: Lima' })).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(cards()).toHaveLength(3);
  });
});
