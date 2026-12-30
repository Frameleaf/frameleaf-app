import {
  getMemoryExport,
  getMemoryExports,
  updateMemory,
  type MemoryExportResponseDto,
  type MemoryResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import type { SvelteURL } from 'svelte/reactivity';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterNavigate, goto } from '$app/navigation';
import { page } from '$app/state';
import { look } from '$lib/frameleaf/look.svelte';
import { memoryManager } from '$lib/managers/memory-manager.svelte';
import en from '../../../../../i18n/en.json';
import MemoryPlayerPanel from './MemoryPlayerPanel.svelte';

vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), goto: vi.fn().mockResolvedValue(undefined) }));
vi.mock('$app/state', async () => {
  const { SvelteURL } = await import('svelte/reactivity');
  return {
    page: {
      params: { id: 'memory-1' },
      url: new SvelteURL('http://localhost/memories/memory-1?assetId=asset-2'),
    },
  };
});
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { smartSearch: true } },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    authenticated: false,
    user: { id: 'me' },
    params: {},
    preferences: { memories: { enabled: true, duration: 5 }, download: { archiveSize: 4 } },
    // The viewer and its random walk act only for the session that opened them; this one never changes.
    captureSession: () => () => true,
  },
}));
vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  searchMemories: vi.fn().mockResolvedValue([]),
  memoriesStatistics: vi.fn().mockResolvedValue({ total: 0 }),
  getMemoryExports: vi.fn().mockResolvedValue([]),
  getMemoryExport: vi.fn(),
  getMlCapabilities: vi.fn().mockResolvedValue({ workloads: [], studio: { generationWorker: true } }),
  getAssetInfo: vi.fn().mockResolvedValue({
    id: 'asset-2',
    exifInfo: { city: 'Lisbon' },
    people: [
      { id: 'person-1', name: 'Ana', isHidden: false, updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'person-2', name: 'Hidden', isHidden: true, updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'person-3', name: '', isHidden: false, updatedAt: '2026-01-01T00:00:00.000Z' },
    ],
  }),
  getVideoMoments: vi.fn().mockResolvedValue({ coverTimestampMs: null, frames: [] }),
  updateMemory: vi.fn(),
  removeMemoryAssets: vi.fn(({ bulkIdsDto }: { bulkIdsDto: { ids: string[] } }) =>
    Promise.resolve(bulkIdsDto.ids.map((id) => ({ id, success: true }))),
  ),
}));

const asset = (id: string) => ({
  id,
  type: 'IMAGE',
  visibility: 'timeline',
  originalFileName: `${id}.jpg`,
  localDateTime: '2025-09-25T10:00:00.000Z',
  fileCreatedAt: '2025-09-25T10:00:00.000Z',
  isFavorite: false,
  thumbhash: null,
  ownerId: 'me',
});

const memory = () =>
  ({
    id: 'memory-1',
    type: 'on_this_day',
    data: { year: 2025 },
    title: null,
    isHidden: false,
    isSaved: false,
    memoryAt: '2025-09-25T00:00:00.000Z',
    showAt: '2026-09-25T00:00:00.000Z',
    hideAt: '2026-09-25T23:59:59.999Z',
    createdAt: '2026-09-25T00:00:00.000Z',
    updatedAt: '2026-09-25T00:00:00.000Z',
    ownerId: 'me',
    assets: [asset('asset-1'), asset('asset-2'), asset('asset-3')],
  }) as unknown as MemoryResponseDto;

describe('MemoryPlayerPanel (FL-62)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    memoryManager.memories = [memory()];
  });

  afterEach(() => {
    memoryManager.memories = [];
  });

  it('names the memory, its subtitle and count, and each progress segment (MPY-9)', () => {
    render(MemoryPlayerPanel);

    const header = screen.getByRole('banner');
    expect(within(header).getByText('One year ago')).toBeInTheDocument();
    expect(within(header).getByText(/September 25, 2025/)).toBeInTheDocument();
    expect(within(header).getByText(/3 items/)).toBeInTheDocument();
    const progress = screen.getByRole('group', { name: 'Memory progress' });
    expect(within(progress).getByRole('link', { name: 'Go to item 2 of 3' })).toHaveAttribute('aria-current', 'true');
  });

  it('never shares the Locked photos of a memory, and shares nothing when all are (FL-2513)', async () => {
    const kept = [
      { ...asset('asset-1'), visibility: 'locked' },
      { ...asset('asset-2'), hiddenByRules: true },
    ];
    memoryManager.memories = [{ ...memory(), assets: [...kept, asset('asset-3')] } as never];
    const { unmount } = render(MemoryPlayerPanel);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_memories_share }));
    expect(await screen.findByText('2 Locked items are left out.')).toBeInTheDocument();
    unmount();

    memoryManager.memories = [{ ...memory(), assets: kept } as never];
    render(MemoryPlayerPanel);
    expect(screen.queryByRole('button', { name: en.frameleaf_memories_share })).not.toBeInTheDocument();
  });

  it('stays in the memory when an item is removed, instead of leaving for Memories (FL-2453)', async () => {
    const url = page.url as SvelteURL;
    const before = url.href;
    vi.mocked(goto).mockImplementation(async (href) => {
      await Promise.resolve();
      url.href = new URL(String(href), url).href;
    });
    render(MemoryPlayerPanel);
    try {
      await fireEvent.click(screen.getByRole('button', { name: 'Remove from memory' }));

      const progress = await screen.findByRole('group', { name: 'Memory progress' });
      await waitFor(() => expect(within(progress).getAllByRole('link')).toHaveLength(2));
      expect(vi.mocked(goto).mock.calls.map(([href]) => String(href))).toEqual([
        expect.stringContaining('/memories/memory-1?assetId=asset-3'),
      ]);
      expect(memoryManager.current?.asset.id).toBe('asset-3');
    } finally {
      vi.mocked(goto).mockReset().mockResolvedValue(undefined);
      url.href = before;
    }
  });

  it('toggles the gallery with G and the soundtrack with M (MPY-5, MPY-6, MPY-7)', async () => {
    render(MemoryPlayerPanel);

    await fireEvent.keyDown(document.body, { key: 'g' });
    const gallery = screen.getByRole('region', { name: 'All items in this memory' });
    expect(within(gallery).getByRole('button', { name: 'Item 2: asset-2.jpg' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Hide all items' })).toHaveAttribute('aria-pressed', 'true');

    await fireEvent.keyDown(document.body, { key: 'm' });
    expect(screen.getByRole('button', { name: 'Mute soundtrack' })).toHaveAttribute('aria-pressed', 'true');

    await fireEvent.keyDown(document.body, { key: 'g' });
    expect(screen.queryByRole('region', { name: 'All items in this memory' })).not.toBeInTheDocument();
  });

  it('ignores a held key auto-repeating', async () => {
    render(MemoryPlayerPanel);

    await fireEvent.keyDown(document.body, { key: 'g' });
    await fireEvent.keyDown(document.body, { key: 'g', repeat: true });

    expect(screen.getByRole('region', { name: 'All items in this memory' })).toBeInTheDocument();
  });

  it('shows the named, visible people of the current item (MPY-8)', async () => {
    render(MemoryPlayerPanel);

    expect(await screen.findByLabelText('People: Ana')).toBeInTheDocument();
  });

  it('reorders items from the gallery and saves the order on the memory', async () => {
    vi.mocked(updateMemory).mockResolvedValue(memory());
    render(MemoryPlayerPanel);

    await fireEvent.click(screen.getByRole('button', { name: 'Show all items' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Reorder' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Move asset-3.jpg earlier' }));

    expect(updateMemory).toHaveBeenCalledWith({
      id: 'memory-1',
      memoryUpdateDto: { assetOrder: ['asset-1', 'asset-3', 'asset-2'] },
    });
  });

  it('selects the memory’s items in the Library grid from the gallery, with its selection bar', async () => {
    render(MemoryPlayerPanel);

    await fireEvent.click(screen.getByRole('button', { name: 'Show all items' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Select' }));

    const gallery = screen.getByRole('region', { name: 'All items in this memory' });
    expect(within(gallery).getByTestId('frameleaf-results')).toBeInTheDocument();
    expect(within(gallery).getByText('Select items below')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reorder' })).toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(within(gallery).queryByTestId('frameleaf-results')).toBeNull();
    expect(within(gallery).getByRole('button', { name: 'Item 2: asset-2.jpg' })).toBeInTheDocument();
  });

  it('opens the Make a movie sheet for the memory (FL-561)', async () => {
    render(MemoryPlayerPanel);

    await fireEvent.click(screen.getByRole('button', { name: 'Make a movie' }));

    expect(await screen.findByRole('dialog', { name: 'Make a movie' })).toBeInTheDocument();
    expect(screen.getByText(/3 items · Frameleaf picks the best moments/)).toBeInTheDocument();
    expect(goto).not.toHaveBeenCalledWith(expect.stringMatching(/^\/studio/));
  });

  it('keeps the export it found while the same memory moves on to another item', async () => {
    render(MemoryPlayerPanel);
    await vi.waitFor(() => expect(getMemoryExports).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reads = vi.mocked(getMemoryExports).mock.calls.length;

    // The next slide is another item of the same memory, so its export is unchanged.
    const url = page.url as unknown as SvelteURL;
    try {
      url.searchParams.set('assetId', 'asset-3');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(memoryManager.current?.asset.id).toBe('asset-3');

      expect(getMemoryExports).toHaveBeenCalledTimes(reads);
    } finally {
      url.searchParams.set('assetId', 'asset-2');
    }
  });

  it('stops following an export once the player is gone, even with a read on its way', async () => {
    const running = {
      id: 'export-1',
      memoryId: 'memory-1',
      format: 'archive',
      status: 'running',
      title: 'On this day',
      assetCount: 3,
      processedAssets: 1,
      isDownloadable: false,
      createdAt: '2026-09-25T00:00:00.000Z',
    } as unknown as MemoryExportResponseDto;
    vi.mocked(getMemoryExports).mockResolvedValue([running]);
    let answer: (value: MemoryExportResponseDto) => void = () => {};
    vi.mocked(getMemoryExport)
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)) as never)
      .mockResolvedValue(running);
    vi.useFakeTimers();
    try {
      const { unmount } = render(MemoryPlayerPanel);
      await vi.advanceTimersByTimeAsync(1500);
      expect(getMemoryExports).toHaveBeenCalledWith({ memoryId: 'memory-1' });
      expect(getMemoryExport).toHaveBeenCalledTimes(1);

      unmount();
      answer(running);
      await vi.advanceTimersByTimeAsync(5000);

      expect(getMemoryExport).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.mocked(getMemoryExports).mockResolvedValue([]);
    }
  });

  // FL-2319: opened from the Library's Highlights & Memories rail, Close and Esc landed on Memories.
  describe('closing', () => {
    afterEach(() => vi.mocked(afterNavigate).mockReset());

    const openedFrom = (routeId: string, href: string) => {
      vi.mocked(afterNavigate).mockImplementation((callback) =>
        callback({ from: { route: { id: routeId }, url: new URL(href) } } as Parameters<typeof callback>[0]),
      );
    };

    it('goes back to the Library it was opened from, with Close or Esc', async () => {
      openedFrom('/(user)/photos/[[assetId=id]]', 'http://localhost/photos?fl=abc#top');
      render(MemoryPlayerPanel);

      await fireEvent.click(screen.getByRole('button', { name: 'Close memory' }));
      expect(goto).toHaveBeenLastCalledWith('/photos?fl=abc#top');

      await fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(goto).toHaveBeenCalledTimes(2);
      expect(goto).toHaveBeenLastCalledWith('/photos?fl=abc#top');
    });

    it('goes to Memories when it was opened from another memory or directly', async () => {
      openedFrom('/(user)/memories/[id]/[[photos=photos]]/[[assetId=id]]', 'http://localhost/memories/memory-0');
      render(MemoryPlayerPanel);

      await fireEvent.click(screen.getByRole('button', { name: 'Close memory' }));
      expect(goto).toHaveBeenLastCalledWith('/memories');
    });
  });

  it('keeps the styles and the music behind one button in the 2.0 Everyday view (FL-2489)', async () => {
    const isV2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    const isAdvanced = vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(false);
    render(MemoryPlayerPanel);
    expect(screen.queryByRole('toolbar', { name: 'Movie style' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Play soundtrack' })).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Style and music' }));
    expect(screen.getByRole('toolbar', { name: 'Movie style' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play soundtrack' })).toBeInTheDocument();

    isV2.mockRestore();
    isAdvanced.mockRestore();
  });

  it.each([true, false])(
    'keeps five buttons in 2.0 and everything else in "…" (Advanced: %s, FL-2499)',
    async (advanced) => {
      vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
      vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(advanced);
      const remove = vi.spyOn(memoryManager, 'removeCurrentAsset').mockResolvedValue();
      render(MemoryPlayerPanel);

      const actions = document.querySelector<HTMLElement>('.fmp-actions')!;
      expect(
        within(actions)
          .getAllByRole('button')
          .map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim()),
      ).toEqual([
        en.frameleaf_memories_favorite_item,
        en.frameleaf_memories_style_music,
        en.frameleaf_memories_share,
        en.more,
        en.frameleaf_movie_edit,
      ]);

      await fireEvent.click(within(actions).getByRole('button', { name: en.more }));
      const menu = screen.getByRole('menu', { name: en.more });
      await within(menu).findByRole('menuitem', { name: /timeline/i });
      const items = within(menu).getAllByRole('menuitem');
      expect(items.map((item) => item.textContent?.trim().toLowerCase())).toEqual(
        [
          en.frameleaf_memories_open_item,
          en.view_in_timeline,
          en.frameleaf_memories_remove_item,
          en.frameleaf_memories_highlight,
          en.frameleaf_memories_export,
        ].map((name) => name.toLowerCase()),
      );
      // The item the menu was opened on stays while a choice is made.
      expect(screen.getByRole('button', { name: en.frameleaf_memories_play })).toBeInTheDocument();
      await fireEvent.click(items[2]);
      expect(remove).toHaveBeenCalledTimes(1);

      vi.restoreAllMocks();
    },
  );

  it('holds the shown item while "…" is open, and stays paused when a choice leaves the memory (FL-2499)', async () => {
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    render(MemoryPlayerPanel);
    // past the title card, playing
    await fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    const toggle = (name: string) => screen.queryByRole('button', { name });
    if (!toggle(en.frameleaf_memories_pause)) {
      await fireEvent.click(toggle(en.frameleaf_memories_play)!);
    }
    await waitFor(() => expect(toggle(en.frameleaf_memories_pause)).toBeInTheDocument());
    const openMenu = async () => {
      await fireEvent.click(screen.getByRole('button', { name: en.more }));
      await waitFor(() => expect(toggle(en.frameleaf_memories_play)).toBeInTheDocument());
    };

    await openMenu();
    vi.mocked(goto).mockClear();
    const shown = document.querySelector('.fmp-stage')?.innerHTML;
    for (const key of ['ArrowRight', 'ArrowLeft', 'd', 'a', ' ', 'g']) {
      await fireEvent.keyDown(document.body, { key });
    }
    expect(goto).not.toHaveBeenCalled();
    expect(document.querySelector('.fmp-stage')?.innerHTML).toBe(shown);
    expect(toggle(en.frameleaf_memories_play)).toBeInTheDocument();

    // closed without a choice, it plays on
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(toggle(en.frameleaf_memories_pause)).toBeInTheDocument());

    await openMenu();
    await fireEvent.click(screen.getByRole('menuitem', { name: en.frameleaf_memories_open_item }));
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(toggle(en.frameleaf_memories_play)).toBeInTheDocument();

    vi.restoreAllMocks();
  });
});
