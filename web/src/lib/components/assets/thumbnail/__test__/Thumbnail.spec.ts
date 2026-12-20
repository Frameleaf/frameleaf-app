import * as testingLibrary from '@testing-library/svelte';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getIntersectionObserverMock as createIntersectionObserverStub } from '$lib/__mocks__/intersection-observer.mock';
import ThumbnailTile from '$lib/components/assets/thumbnail/Thumbnail.svelte';
import { thumbnailFailures as thumbnailFailureState } from '$lib/frameleaf/thumbnail-state.svelte';
import { authManager as sessionAuthManager } from '$lib/managers/auth-manager.svelte';
import { getTabbable as collectTabbableElements } from '$lib/utils/focus-util';
import { timelineAssetFactory as buildTimelineAsset } from '@test-data/factories/asset-factory';

const { fireEvent, render } = testingLibrary;
const Thumbnail = ThumbnailTile;
const getIntersectionObserverMock = createIntersectionObserverStub;
const thumbnailFailures = thumbnailFailureState;
const authManager = sessionAuthManager;
const timelineAssetFactory = buildTimelineAsset;

function buildNavigationStub() {
  return { currentUrlReplaceAssetId: vi.fn(), isSharedLinkRoute: vi.fn(() => false) };
}

const navigationStub = vi.hoisted(buildNavigationStub);

vi.mock('$lib/utils/navigation', () => navigationStub);

function buildMediaQueryList(query: string) {
  return {
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };
}

function installMatchMediaStub() {
  vi.stubGlobal('matchMedia', vi.fn(buildMediaQueryList));
}

vi.hoisted(installMatchMediaStub);

function buildStillImageAsset() {
  return timelineAssetFactory.build({ isImage: true, isVideo: false });
}

function verifySingleTabStop() {
  const { baseElement } = render(Thumbnail, { asset: buildStillImageAsset(), selected: true });
  const focusRoot = baseElement.querySelector('[data-thumbnail-focus-container]');
  expect(focusRoot).not.toBeNull();
  expect(focusRoot?.getAttribute('tabindex')).toBe('0');
  expect(collectTabbableElements(focusRoot!)).toHaveLength(0);
}

function verifyThumbhashPlaceholder() {
  const view = render(Thumbnail, { asset: buildStillImageAsset(), selected: true });
  expect(view.getByTestId('thumbhash')).toBeTruthy();
}

function focusAndPlaceholderSuite() {
  it('exposes the focus container as the sole tab stop without inner tabbable children', verifySingleTabStop);

  it('renders the thumbhash placeholder while the image is loading', verifyThumbhashPlaceholder);
}

function verifyPendingHoldCanceled(reason: 'unmount' | 'pointercancel') {
  vi.useFakeTimers();
  const onSelect = vi.fn();
  const asset = timelineAssetFactory.build({ isImage: true, isVideo: false });
  const sut = render(Thumbnail, { asset, onSelect });
  const container = sut.baseElement.querySelector('[data-thumbnail-focus-container]')!;
  container.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  try {
    if (reason === 'unmount') {
      sut.unmount();
    } else {
      container.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
    }
    vi.advanceTimersByTime(350);
    expect(onSelect).not.toHaveBeenCalled();
  } finally {
    if (reason !== 'unmount') {
      sut.unmount();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

function pendingHoldSuite() {
  it.each(['unmount', 'pointercancel'] as const)('cancels a pending hold on %s', verifyPendingHoldCanceled);
}

function thumbnailSuite() {
  beforeAll(() => vi.stubGlobal('IntersectionObserver', createIntersectionObserverStub()));

  describe('focus contract and thumbhash placeholder', focusAndPlaceholderSuite);

  describe('pending hold cancellation', pendingHoldSuite);

  // FL-1457: the viewer's filmstrip and stack strip draw this thumbnail; a photo still waiting for its thumbnail gets
  // the Library's calm placeholder there too, and one that can't be made keeps the broken tile with its words.
  function missingThumbnailSuite() {
    function stubMissingThumbnailDeps() {
      vi.spyOn(authManager, 'authenticated', 'get').mockReturnValue(true);
      vi.spyOn(authManager, 'user', 'get').mockReturnValue({ id: 'owner-1', isAdmin: false } as never);
      vi.spyOn(thumbnailFailures, 'check').mockImplementation(() => {});
    }

    function clearMissingThumbnailDeps() {
      vi.restoreAllMocks();
      thumbnailFailures.ids.clear();
    }

    beforeAll(() => vi.stubGlobal('IntersectionObserver', getIntersectionObserverMock()));

    beforeEach(stubMissingThumbnailDeps);

    afterEach(clearMissingThumbnailDeps);

    const waiting = () =>
      timelineAssetFactory.build({ isImage: true, isVideo: false, thumbhash: null, ownerId: 'owner-1' });

    async function verifyCalmPlaceholderForWaitingPhoto() {
      const { container } = render(Thumbnail, { asset: waiting() });
      await fireEvent.error(container.querySelector('img')!);
      expect(container.querySelector('[data-thumbnail-pending]')).not.toBeNull();
      expect(container.querySelector('[data-broken-asset]')).toBeNull();
      expect(thumbnailFailures.check).toHaveBeenCalled();
    }

    async function verifyBrokenTileForFailedPhoto() {
      const asset = waiting();
      thumbnailFailures.ids.add(asset.id);
      const { container } = render(Thumbnail, { asset });
      await fireEvent.error(container.querySelector('img')!);
      expect(container.querySelector('[data-thumbnail-pending]')).toBeNull();
      expect(container.querySelector('[data-broken-asset]')).toHaveAccessibleName('frameleaf_thumbnail_cant_show');
    }

    it(
      'shows the calm placeholder, not the broken tile, and asks which photos failed',
      verifyCalmPlaceholderForWaitingPhoto,
    );

    it('keeps the broken tile with its words for a photo whose thumbnail failed', verifyBrokenTileForFailedPhoto);
  }

  describe('Thumbnail for a photo with no thumbnail yet (FL-1457)', missingThumbnailSuite);
}

describe('Thumbnail', thumbnailSuite);
