import { AssetTypeEnum, AssetVisibility, MemoryType } from '@frameleaf/sdk';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LibraryHighlightsRail from '$lib/components/frameleaf/LibraryHighlightsRail.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import type { LoadedMemory } from '$lib/managers/memory-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const slim = (id: string) => ({
  id,
  type: AssetTypeEnum.Image,
  thumbhash: null,
  fileCreatedAt: '2025-10-12T10:00:00.000Z',
  localDateTime: '2025-10-12T10:00:00.000Z',
  width: 4000,
  height: 3000,
  visibility: AssetVisibility.Timeline,
});

const tripMemory = {
  id: 'mem-trip',
  createdAt: '2025-10-15T00:00:00.000Z',
  updatedAt: '2025-10-15T00:00:00.000Z',
  memoryAt: '2025-10-12T00:00:00.000Z',
  ownerId: 'owner-1',
  type: MemoryType.EventStory,
  data: {
    kind: 'event_story',
    year: 2025,
    startDate: '2025-10-10',
    endDate: '2025-10-15',
    dayCount: 6,
    assetCount: 42,
    title: 'Autumn in Kyoto',
    places: ['Kyoto', 'Tokyo'],
  },
  isSaved: true,
  isHidden: false,
  title: null,
  assets: [],
  slimAssets: [slim('a1'), slim('a2'), slim('a3'), slim('a4'), slim('a5')],
} as unknown as LoadedMemory;

describe('LibraryHighlightsRail', () => {
  beforeEach(() => {
    authManager.reset();
    localStorage.clear();
  });

  it('renders nothing when there are no memories with visible covers', () => {
    const { container } = render(LibraryHighlightsRail, { memories: [] });
    expect(container.querySelector('[data-testid="library-highlights-rail"]')).toBeNull();
  });

  it('renders expanded by default with lead triptych and remembers collapse toggle', async () => {
    const onMakeMovie = vi.fn();
    render(LibraryHighlightsRail, { memories: [tripMemory], onMakeMovie });

    expect(screen.getByTestId('library-highlights-rail')).toBeInTheDocument();
    expect(screen.getByText('Autumn in Kyoto')).toBeInTheDocument();

    const studioBtn = screen.getByRole('button', { name: 'frameleaf_library_highlights_make_movie_for' });
    await fireEvent.click(studioBtn);
    expect(onMakeMovie).toHaveBeenCalledWith(tripMemory, 'Autumn in Kyoto', 'postcard');

    const collapseBtn = screen.getByRole('button', { name: 'frameleaf_library_highlights_collapse' });
    await fireEvent.click(collapseBtn);
    expect(localStorage.getItem('frameleaf:library-highlights-collapsed')).toBe('true');
    expect(screen.queryByText('Autumn in Kyoto')).not.toBeInTheDocument();

    const expandBtn = screen.getByRole('button', { name: /frameleaf_library_highlights_title/ });
    await fireEvent.click(expandBtn);
    expect(localStorage.getItem('frameleaf:library-highlights-collapsed')).toBe('false');
    expect(screen.getByText('Autumn in Kyoto')).toBeInTheDocument();
  });

  it('hides Made-for-you badges and Make Movie button when memories.autoMovies is false', () => {
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(
      preferencesFactory.build({
        memories: { enabled: true, autoMovies: false } as never,
      }),
    );

    const { container } = render(LibraryHighlightsRail, { memories: [tripMemory], onMakeMovie: vi.fn() });

    expect(screen.getByTestId('library-highlights-rail')).toBeInTheDocument();
    expect(container.querySelector('.fl-hl-badge')).toBeNull();
    expect(screen.queryByRole('button', { name: 'frameleaf_library_highlights_make_movie_for' })).toBeNull();
  });

  it('degrades gracefully when localStorage throws on read and write', async () => {
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });

    try {
      render(LibraryHighlightsRail, { memories: [tripMemory] });
      expect(screen.getByText('Autumn in Kyoto')).toBeInTheDocument();

      await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_library_highlights_collapse' }));
      expect(screen.queryByText('Autumn in Kyoto')).not.toBeInTheDocument();
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });
});
