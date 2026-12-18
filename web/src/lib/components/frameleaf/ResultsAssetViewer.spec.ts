import type { AlbumTextCardResponseDto } from '@frameleaf/sdk';
import { render, waitFor } from '@testing-library/svelte';
import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { navigateToAsset } from '$lib/utils/asset-utils';
import { handleError } from '$lib/utils/handle-error';
import { navigate } from '$lib/utils/navigation';
import { deferredPromise } from '@test-data/deferred';
import { assetFactory } from '@test-data/factories/asset-factory';
import ResultsAssetViewer from './ResultsAssetViewer.svelte';

type ViewerProps = {
  onRandom: () => Promise<{ id: string } | undefined>;
  onClose?: () => void;
  onStep?: (order: 'previous' | 'next') => Promise<boolean>;
  ownPage?: unknown;
  position: { index: number; total: number } | null;
  cursor: { current: { id: string }; nextAsset?: { id: string }; previousAsset?: { id: string } };
};
const mock = vi.hoisted(() => ({
  random: undefined as (() => Promise<{ id: string } | undefined>) | undefined,
  viewer: undefined as ViewerProps | undefined,
  page: {
    route: { id: '/(user)/search/[[photos=photos]]/[[assetId=id]]' as string | null },
    params: {} as Record<string, string>,
  },
}));
vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: mock.page }));
vi.mock('$lib/components/asset-viewer/AssetViewer.svelte', () => ({
  default: (_anchor: unknown, props: ViewerProps) => {
    mock.random = props.onRandom;
    mock.viewer = props;
  },
}));
vi.mock('$lib/utils/asset-utils', async (original) => ({ ...(await original<object>()), navigateToAsset: vi.fn() }));
vi.mock('$lib/utils/navigation', async (original) => ({
  ...(await original<typeof import('$lib/utils/navigation')>()),
  navigate: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('$lib/utils/handle-error', async (original) => ({ ...(await original<object>()), handleError: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  mock.random = undefined;
  mock.viewer = undefined;
  mock.page.route.id = '/(user)/search/[[photos=photos]]/[[assetId=id]]';
  mock.page.params = {};
  authManager.reset();
});

it.each(['none', 'unmount', 'session', 'replacement'] as const)(
  'random result navigation respects %s ownership',
  async (retire) => {
    const [original, target, replacement] = assetFactory.buildList(3);
    const pending = deferredPromise<boolean>();
    vi.mocked(navigateToAsset).mockReturnValue(pending.promise);
    assetViewerManager.setAsset(original);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.75);
    try {
      const view = render(ResultsAssetViewer, { assets: [original, target] });
      await waitFor(() => expect(mock.random).toBeDefined());
      const done = mock.random!();
      switch (retire) {
        case 'unmount': {
          view.unmount();
          break;
        }
        case 'session': {
          authManager.reset();
          break;
        }
        case 'replacement': {
          assetViewerManager.setAsset(replacement);
          break;
        }
        default: {
          assetViewerManager.setAsset(target);
        }
      }
      pending.resolve(true);
      await expect(done).resolves.toEqual(retire === 'none' ? target : undefined);
    } finally {
      random.mockRestore();
    }
  },
);

it('does not report a navigation error from a retired results viewer', async () => {
  const asset = assetFactory.build();
  const pending = deferredPromise<boolean>();
  vi.mocked(navigateToAsset).mockReturnValue(pending.promise);
  assetViewerManager.setAsset(asset);
  const view = render(ResultsAssetViewer, { assets: [asset] });
  await waitFor(() => expect(mock.random).toBeDefined());
  const done = mock.random!();
  view.unmount();
  pending.reject(new Error('Offline'));
  await expect(done).resolves.toBeUndefined();
  expect(handleError).not.toHaveBeenCalled();
});

describe('text cards as pages of their own (FL-1936)', () => {
  const [first, second] = assetFactory.buildList(2);
  const photo = (asset: { id: string }) => ({ kind: 'asset' as const, id: asset.id });
  const card = (id: string) => ({
    kind: 'card' as const,
    id,
    card: {
      id,
      albumId: 'album',
      heading: `Heading ${id}`,
      body: '',
      position: 0,
      afterAssetId: null,
      createdById: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    } satisfies AlbumTextCardResponseDto,
  });
  type Pages = (ReturnType<typeof photo> | ReturnType<typeof card>)[];

  const open = async (pages: Pages, asset = first) => {
    vi.spyOn(assetCacheManager, 'getAsset').mockImplementation(({ id }) =>
      Promise.resolve([first, second].find((known) => known.id === id)!),
    );
    vi.mocked(navigateToAsset).mockResolvedValue(true);
    assetViewerManager.setAsset(asset);
    const ordered = pages.filter(({ kind }) => kind === 'asset').map(({ id }) => ({ id })) as TimelineAsset[];
    const view = render(ResultsAssetViewer, { ordered, pages });
    await waitFor(() => expect(mock.viewer).toBeDefined());
    return { view, viewer: mock.viewer! };
  };

  beforeEach(() => {
    slideshowStore.slideshowState.set(SlideshowState.None);
    slideshowStore.slideshowNavigation.set(SlideshowNavigation.DescendingOrder);
    slideshowStore.slideshowRepeat.set(false);
  });
  afterEach(() => {
    slideshowStore.slideshowState.set(SlideshowState.None);
    vi.restoreAllMocks();
  });

  it('shows the card after the photo before it, then goes on to the next photo', async () => {
    const { viewer } = await open([photo(first), card('c'), photo(second)]);
    expect(viewer.ownPage).toBeUndefined();
    expect(viewer.position).toEqual({ index: 0, total: 3 });

    await expect(viewer.onStep!('next')).resolves.toBe(true);
    expect(viewer.ownPage).toBeDefined();
    expect(viewer.position).toEqual({ index: 1, total: 3 });
    expect(navigateToAsset).not.toHaveBeenCalled();

    await expect(viewer.onStep!('next')).resolves.toBe(true);
    expect(navigateToAsset).toHaveBeenCalledExactlyOnceWith({ id: second.id });
    // the card stays up until the photo arrives, so the photo before it never flashes
    expect(viewer.ownPage).toBeDefined();
    assetViewerManager.setAsset(second);
    await waitFor(() => expect(viewer.ownPage).toBeUndefined());
    expect(viewer.position).toEqual({ index: 2, total: 3 });
  });

  it('goes back from the card to the photo it came from without leaving it', async () => {
    const { viewer } = await open([photo(first), card('c'), photo(second)]);
    await viewer.onStep!('next');
    await expect(viewer.onStep!('previous')).resolves.toBe(true);
    expect(viewer.ownPage).toBeUndefined();
    expect(navigateToAsset).not.toHaveBeenCalled();
  });

  it('comes to the card from the photo after it too, and shows two cards in a row one by one', async () => {
    const { viewer } = await open([photo(first), card('c'), card('d'), photo(second)], second);
    await expect(viewer.onStep!('previous')).resolves.toBe(true);
    expect(viewer.position).toEqual({ index: 2, total: 4 });
    await expect(viewer.onStep!('previous')).resolves.toBe(true);
    expect(viewer.position).toEqual({ index: 1, total: 4 });
    await expect(viewer.onStep!('previous')).resolves.toBe(true);
    expect(navigateToAsset).toHaveBeenCalledExactlyOnceWith({ id: first.id });
  });

  it("leaves a step from one photo to the next to the viewer's own move", async () => {
    const { viewer } = await open([photo(first), photo(second), card('c')]);
    await expect(viewer.onStep!('next')).resolves.toBe(false);
    expect(viewer.ownPage).toBeUndefined();
  });

  it('reaches a card after the last photo, and stops there', async () => {
    const { viewer } = await open([photo(first), photo(second), card('c')], second);
    // no photo follows, so the open photo stands in as the neighbour and the viewer still offers the step
    await waitFor(() => expect(viewer.cursor.nextAsset?.id).toBe(second.id));
    await expect(viewer.onStep!('next')).resolves.toBe(true);
    expect(viewer.ownPage).toBeDefined();
    expect(viewer.cursor.nextAsset).toBeUndefined();
    await expect(viewer.onStep!('next')).resolves.toBe(false);
    expect(navigateToAsset).not.toHaveBeenCalled();
  });

  it('leaves the card when the open photo changes some other way', async () => {
    const { viewer } = await open([photo(first), card('c'), photo(second)]);
    await viewer.onStep!('next');
    assetViewerManager.setAsset(second);
    await waitFor(() => expect(viewer.ownPage).toBeUndefined());
    // and it does not come back with the photo
    assetViewerManager.setAsset(first);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(viewer.ownPage).toBeUndefined();
  });

  it('shows each card for one slide of a slideshow, the card before the first photo included', async () => {
    const { viewer } = await open([card('intro'), photo(first), card('c'), photo(second)]);
    expect(viewer.ownPage).toBeUndefined();

    slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
    await waitFor(() => expect(viewer.ownPage).toBeDefined());
    expect(viewer.position).toEqual({ index: 0, total: 4 });

    // each advance of the slideshow is one step: intro card, first photo, card, second photo
    await expect(viewer.onStep!('next')).resolves.toBe(true);
    expect(viewer.ownPage).toBeUndefined();
    expect(viewer.position).toEqual({ index: 1, total: 4 });
    await expect(viewer.onStep!('next')).resolves.toBe(true);
    expect(viewer.position).toEqual({ index: 2, total: 4 });
    expect(navigateToAsset).not.toHaveBeenCalled();
    await expect(viewer.onStep!('next')).resolves.toBe(true);
    expect(navigateToAsset).toHaveBeenCalledExactlyOnceWith({ id: second.id });
  });

  it('has no card pages without the album cards (every other results page)', async () => {
    assetViewerManager.setAsset(first);
    render(ResultsAssetViewer, { assets: [first, second] });
    await waitFor(() => expect(mock.viewer).toBeDefined());
    expect(mock.viewer!.onStep).toBeUndefined();
    expect(mock.viewer!.ownPage).toBeUndefined();
    expect(mock.viewer!.position).toEqual({ index: 0, total: 2 });
  });
});

describe('closing the viewer', () => {
  it('keeps the viewer mounted during route-driven close so the return view transition can capture it', async () => {
    const asset = assetFactory.build();
    mock.page.route.id = '/(user)/albums/[albumId=id]/[[photos=photos]]/[[assetId=id]]';
    mock.page.params = { albumId: 'album-1', assetId: asset.id };
    assetViewerManager.setAsset(asset);
    render(ResultsAssetViewer, { assets: [asset] });
    await waitFor(() => expect(mock.viewer).toBeDefined());

    mock.viewer!.onClose!();
    expect(assetViewerManager.isViewing).toBe(true);
    expect(navigate).toHaveBeenCalledWith({ targetRoute: 'current', assetId: null }, { replaceState: true });
  });

  it('closes non-route viewers immediately on close', async () => {
    const asset = assetFactory.build();
    mock.page.route.id = '/(user)/sharing';
    mock.page.params = {};
    assetViewerManager.setAsset(asset);
    render(ResultsAssetViewer, { assets: [asset] });
    await waitFor(() => expect(mock.viewer).toBeDefined());

    mock.viewer!.onClose!();
    expect(assetViewerManager.isViewing).toBe(false);
  });
});
