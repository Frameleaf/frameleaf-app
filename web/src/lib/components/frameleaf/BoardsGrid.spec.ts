import { LibraryAssetItemKind, type LibraryItemDto } from '@frameleaf/sdk';
import { fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import BoardsGrid from '$lib/components/frameleaf/BoardsGrid.svelte';
import type { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
import { timelineAssetFactory } from '@test-data/factories/asset-factory';

const session = { selection: [], select: vi.fn(), setScrollAnchor: vi.fn() } as unknown as LibrarySessionStore;

describe('BoardsGrid', () => {
  it('shows a document preview when available and a file icon otherwise', async () => {
    const assets = [
      timelineAssetFactory.build({
        originalFileName: 'report.docx',
        isImage: false,
        isVideo: false,
        thumbhash: 'hash',
      }),
      timelineAssetFactory.build({ originalFileName: 'drawing.dwg', isImage: false, isVideo: false, thumbhash: null }),
    ];
    const items = assets.map(
      (asset) => ({ kind: LibraryAssetItemKind.Asset, asset: { id: asset.id } }) as unknown as LibraryItemDto,
    );
    const { container } = render(BoardsGrid, {
      items,
      assets,
      session,
      layout: 'grid',
      tileSize: 180,
      showNames: false,
      onOpen: vi.fn(),
    });
    const preview = container.querySelector(':scope .bg-open img');
    expect(preview).toBeTruthy();
    expect(container.querySelectorAll('.bg-link-blank')).toHaveLength(1);
    expect(container.textContent).toContain('drawing.dwg');
    await fireEvent.error(preview!);
    expect(container.querySelectorAll('.bg-link-blank')).toHaveLength(2);
  });

  it('shows the quiet placeholder for an item whose thumbnail does not load, and its name still (FL-1358)', async () => {
    const [missing, fine] = [
      timelineAssetFactory.build({ originalFileName: 'logo.eps' }),
      timelineAssetFactory.build({ originalFileName: 'photo.jpg' }),
    ];
    const items = [missing, fine].map(
      (asset) => ({ kind: LibraryAssetItemKind.Asset, asset: { id: asset.id } }) as unknown as LibraryItemDto,
    );
    const onOpen = vi.fn();
    const { container } = render(BoardsGrid, {
      items,
      assets: [missing, fine],
      session,
      layout: 'grid',
      tileSize: 180,
      showNames: true,
      onOpen,
    });
    const pictures = container.querySelectorAll<HTMLImageElement>(':scope .bg-open img');
    expect(pictures).toHaveLength(2);
    expect(container.querySelector('[data-broken-asset]')).toBeNull();

    await fireEvent.error(pictures[0]);

    expect(container.querySelectorAll(':scope .bg-open img')).toHaveLength(1);
    expect(container.querySelectorAll('[data-broken-asset]')).toHaveLength(1);
    expect(container.textContent).toContain('logo.eps');
    // in the grid layout the tile's square comes from the stylesheet, so no shape is set inline
    expect(container.querySelector<HTMLElement>(':scope .bg-missing')?.style.aspectRatio).toBe('');

    // opening the item tries its thumbnail again
    await fireEvent.click(container.querySelector(':scope .bg-open')!);
    expect(onOpen).toHaveBeenCalledWith(missing.id);
    expect(container.querySelectorAll(':scope .bg-open img')).toHaveLength(2);
    expect(container.querySelector('[data-broken-asset]')).toBeNull();
  });

  it('asks for another page when the end is still in view after a page lands', async () => {
    const callbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const [first, second] = timelineAssetFactory.buildList(2);
    const toItem = (asset: typeof first) =>
      ({ kind: LibraryAssetItemKind.Asset, asset: { id: asset.id } }) as unknown as LibraryItemDto;
    const onEndReached = vi.fn();
    const props = { session, layout: 'grid', tileSize: 180, showNames: false, onOpen: vi.fn(), onEndReached } as const;
    const { rerender } = render(BoardsGrid, { ...props, items: [toItem(first)], assets: [first] });
    await tick();
    expect(callbacks).toHaveLength(1);

    await rerender({ ...props, items: [toItem(first), toItem(second)], assets: [first, second] });
    await tick();

    expect(callbacks).toHaveLength(2);
    callbacks[1]([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    expect(onEndReached).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('virtualizes large tile lists in grid layout and mounts all tiles in board layout', async () => {
    const computed = getComputedStyle;
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = computed(element, pseudo);
      if (element instanceof HTMLElement && element.classList.contains('bg-grid')) {
        const grid: Record<string, string> = { gridTemplateColumns: '200px 200px 200px 200px', rowGap: '12px' };
        return new Proxy(style, { get: (target, key: string) => grid[key] ?? Reflect.get(target, key) });
      }
      return style;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains('bg-tile') ? 200 : 0;
      return { top: -scrollY, left: 0, right: 0, bottom: 0, x: 0, y: 0, width: 200, height } as DOMRect;
    });
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(636);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(836);

    try {
      const assets = timelineAssetFactory.buildList(200);
      const items = assets.map(
        (asset) => ({ kind: LibraryAssetItemKind.Asset, asset: { id: asset.id } }) as unknown as LibraryItemDto,
      );
      const { container, rerender } = render(BoardsGrid, {
        items,
        assets,
        session,
        layout: 'grid',
        tileSize: 180,
        showNames: false,
        onOpen: vi.fn(),
      });

      // 636px / 212px pitch = 3 visible rows + 3 overscan below = 6 rows * 4 cols = 24 mounted tiles.
      await vi.waitFor(() => expect(container.querySelectorAll('.bg-tile')).toHaveLength(24));
      const grid = container.querySelector<HTMLElement>('.bg-grid')!;
      expect(grid.style.minHeight).toBe(`${50 * 212 - 12}px`);

      // Switching to board (multi-column masonry) disables row windowing.
      await rerender({
        items,
        assets,
        session,
        layout: 'board',
        tileSize: 180,
        showNames: false,
        onOpen: vi.fn(),
      });
      await tick();
      expect(container.querySelectorAll('.bg-tile')).toHaveLength(200);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
