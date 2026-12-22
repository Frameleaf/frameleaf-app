import { AssetTypeEnum, AssetVisibility } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { get } from 'svelte/store';
import TestWrapper from '$lib/components/TestWrapper.svelte';
import { listenToViewerKeys } from '$lib/frameleaf/viewer/viewer-input.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { renderWithTooltips } from '$tests/helpers';
import { progressBarCalls, progressBarFixture } from '@test-data/components/progress-bar-calls';
import { assetFactory } from '@test-data/factories/asset-factory';
import SlideshowBar from './SlideshowBar.svelte';

const mocks = vi.hoisted(() => ({
  acquireWakeLock: vi.fn(() => Promise.resolve()),
  releaseWakeLock: vi.fn(() => Promise.resolve()),
  cleanup: vi.fn(),
  bindMediaSession: vi.fn(),
}));

vi.mock('$lib/utils/wakelock.svelte', () => ({
  acquireWakeLock: mocks.acquireWakeLock,
  releaseWakeLock: mocks.releaseWakeLock,
}));

vi.mock('$lib/components/shared-components/progress-bar/ProgressBar.svelte', async () => {
  const { default: MockProgressBar } = await import('@test-data/components/MockProgressBar.svelte');
  return { default: MockProgressBar };
});

vi.mock('$lib/frameleaf/media-session', () => ({
  MEDIA_SESSION_ARTIST: 'Frameleaf',
  bindMediaSession: mocks.bindMediaSession,
}));

type Binding = {
  locked?: boolean;
  title: string;
  artist: string;
  controls: { play?: () => void; pause?: () => void; previous?: () => void; next?: () => void };
};
const lastBinding = () => mocks.bindMediaSession.mock.calls.at(-1)?.[0] as Binding | undefined;

describe('SlideshowBar (FL-36)', () => {
  // FL-2262: the viewer frame listens for the key table; these tests render the part alone.
  let stopKeys: () => void;
  beforeEach(() => {
    stopKeys = listenToViewerKeys(document);
  });
  afterEach(() => stopKeys());

  beforeEach(() => {
    progressBarFixture.reset = undefined;
    slideshowStore.slideshowNavigation.set(SlideshowNavigation.DescendingOrder);
    authManager.reset();
    mocks.bindMediaSession.mockImplementation(() => mocks.cleanup);
    slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
  });

  afterEach(() => {
    vi.clearAllMocks();
    void slideshowStore.closeSettings({ restoreFocus: false });
    slideshowStore.slideshowState.set(SlideshowState.None);
    document.body.style.cursor = '';
  });

  const renderBar = (props: Partial<Parameters<typeof renderWithTooltips>[1]> = {}) => {
    const asset = assetFactory.build({ type: AssetTypeEnum.Image, originalFileName: 'IMG_0001.jpg' });
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    const result = renderWithTooltips(SlideshowBar, {
      assetType: AssetTypeEnum.Image,
      asset,
      title: 'Lisbon',
      onNext,
      onPrevious,
      ...props,
    });
    return { ...result, asset, onNext, onPrevious };
  };

  /** The More menu's Slideshow settings entry, which opens the settings through the shared store. */
  const menuEntry = () => {
    const cog = document.createElement('button');
    cog.setAttribute('aria-label', 'More menu entry');
    document.body.append(cog);
    return cog;
  };
  const openSettingsFromMenu = () => {
    const cog = menuEntry();
    cog.focus();
    slideshowStore.toggleSettings(cog);
    flushSync();
    return cog;
  };

  it.each([SlideshowNavigation.DescendingOrder, SlideshowNavigation.AscendingOrder])(
    'advances the current slide in %s order after its progress reset',
    async (direction) => {
      slideshowStore.slideshowNavigation.set(direction);
      const { onNext, onPrevious } = renderBar();
      await tick();
      await progressBarFixture.done?.();
      expect(direction === SlideshowNavigation.AscendingOrder ? onPrevious : onNext).toHaveBeenCalledOnce();
      expect(direction === SlideshowNavigation.AscendingOrder ? onNext : onPrevious).not.toHaveBeenCalled();
    },
  );

  it.each(['close', 'pause', 'settings', 'session', 'pause then resume'] as const)(
    'does not advance after %s while resetting progress',
    async (change) => {
      let finish!: () => void;
      progressBarFixture.reset = () => new Promise<void>((resolve) => (finish = resolve));
      const { onNext, onPrevious, unmount } = renderBar();
      await tick();
      const done = progressBarFixture.done?.();
      expect(finish).toBeDefined();
      switch (change) {
        case 'close': {
          unmount();

          break;
        }
        case 'session': {
          authManager.reset();

          break;
        }
        case 'settings': {
          openSettingsFromMenu();

          break;
        }
        default: {
          slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
          await tick();
          if (change === 'pause then resume') {
            slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
          }
        }
      }
      await tick();
      finish();
      await done;
      expect(onNext).not.toHaveBeenCalled();
      expect(onPrevious).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('retires a pending reset when the slide changes (return: %s)', async (returnToOriginal) => {
    let finish!: () => void;
    progressBarFixture.reset = () => new Promise<void>((resolve) => (finish = resolve));
    const asset = assetFactory.build({ type: AssetTypeEnum.Image });
    const props = { assetType: AssetTypeEnum.Image, asset, onNext: vi.fn(), onPrevious: vi.fn() };
    const result = render(TestWrapper, { component: SlideshowBar, componentProps: props });
    await tick();
    const done = progressBarFixture.done?.();
    expect(finish).toBeDefined();
    await result.rerender({ component: SlideshowBar, componentProps: { ...props, asset: assetFactory.build() } });
    if (returnToOriginal) {
      await result.rerender({ component: SlideshowBar, componentProps: props });
    }
    finish();
    await done;
    expect(props.onNext).not.toHaveBeenCalled();
    expect(props.onPrevious).not.toHaveBeenCalled();
  });

  it('keeps the screen awake while playing and lets go when paused', async () => {
    renderBar();
    await waitFor(() => expect(mocks.acquireWakeLock).toHaveBeenCalledWith('slideshow'));

    slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
    await waitFor(() => expect(mocks.releaseWakeLock).toHaveBeenCalledWith('slideshow'));
  });

  it('keeps the screen awake while the settings are open, even when paused', async () => {
    slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
    renderBar();
    await waitFor(() => expect(mocks.releaseWakeLock).toHaveBeenCalled());
    mocks.acquireWakeLock.mockClear();

    openSettingsFromMenu();
    await waitFor(() => expect(mocks.acquireWakeLock).toHaveBeenCalledWith('slideshow'));
  });

  it('releases the wake lock when the slideshow closes', async () => {
    const { unmount } = renderBar();
    unmount();
    expect(mocks.releaseWakeLock).toHaveBeenCalledWith('slideshow');
  });

  it('publishes the item to Media Session and drives the slideshow from the media keys', async () => {
    const { asset, onNext, onPrevious } = renderBar();
    await waitFor(() => expect(mocks.bindMediaSession).toHaveBeenCalled());

    const binding = lastBinding()!;
    expect(binding).toMatchObject({ locked: false, title: asset.originalFileName, artist: 'Lisbon' });
    binding.controls.pause?.();
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PauseSlideshow);
    lastBinding()!.controls.play?.();
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
    lastBinding()!.controls.next?.();
    lastBinding()!.controls.previous?.();
    expect(onNext).toHaveBeenCalledOnce();
    expect(onPrevious).toHaveBeenCalledOnce();
  });

  it('marks a Locked item so nothing about it is published', async () => {
    const locked = assetFactory.build({ type: AssetTypeEnum.Image, visibility: AssetVisibility.Locked });
    renderBar({ asset: locked });
    await waitFor(() => expect(mocks.bindMediaSession).toHaveBeenCalled());
    expect(lastBinding()?.locked).toBe(true);
  });

  it('clears the Media Session when the slideshow closes', async () => {
    const { unmount } = renderBar();
    await waitFor(() => expect(mocks.bindMediaSession).toHaveBeenCalled());
    unmount();
    expect(mocks.cleanup).toHaveBeenCalled();
  });

  it('opens the settings without pausing and returns focus to the More menu entry on Escape', async () => {
    renderBar();
    const button = openSettingsFromMenu();
    button.blur();

    expect(get(slideshowStore.settingsOpen)).toBe(true);
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);

    await fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(get(slideshowStore.settingsOpen)).toBe(false));
    await waitFor(() => expect(button).toHaveFocus());
    // Escape closed the panel, not the slideshow
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
  });

  it('closes the settings when the slideshow ends', async () => {
    const { unmount } = renderBar();
    openSettingsFromMenu();
    unmount();
    expect(get(slideshowStore.settingsOpen)).toBe(false);
  });

  // VIEWER-P1: the viewer keeps its header and arrows, so no floating capsule is drawn.
  // Viewer rewrite (prototype .mv-slideshow-bar): Pause, Settings and End under the top bar, with the progress line.
  it('draws Pause, Settings and End, and the progress line', async () => {
    renderBar();
    const bar = screen.getByRole('toolbar', { name: 'slideshow' });
    expect(bar).toHaveAttribute('data-viewer-chrome');
    expect(screen.getByTestId('slideshow-progress')).toBeInTheDocument();

    await fireEvent.click(screen.getByLabelText('frameleaf_viewer_pause_slideshow'));
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PauseSlideshow);
    await fireEvent.click(screen.getByLabelText('frameleaf_viewer_play_slideshow'));
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);

    await fireEvent.click(screen.getByLabelText('frameleaf_viewer_slideshow_settings'));
    expect(get(slideshowStore.settingsOpen)).toBe(true);
    expect(screen.getByLabelText('frameleaf_viewer_slideshow_settings')).toHaveAttribute('aria-expanded', 'true');
    void slideshowStore.closeSettings({ restoreFocus: false });

    await fireEvent.click(screen.getByLabelText('frameleaf_viewer_end_slideshow'));
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.StopSlideshow);
  });

  it('hides the bar with the other controls', () => {
    renderBar({ chromeHidden: true });
    expect(screen.getByTestId('slideshow-bar')).toHaveClass('chrome-hidden');
    expect(screen.getByTestId('slideshow-bar')).toHaveAttribute('inert');
  });

  it('moves with the arrow keys', async () => {
    const { onNext, onPrevious } = renderBar();
    await fireEvent.keyDown(document, { key: 'ArrowRight' });
    await fireEvent.keyDown(document, { key: 'ArrowLeft' });
    expect(onNext).toHaveBeenCalledOnce();
    expect(onPrevious).toHaveBeenCalledOnce();
  });

  it('leaves Space to a focused button, and plays and pauses with it otherwise', async () => {
    renderBar();
    const end = screen.getByLabelText('frameleaf_viewer_end_slideshow');
    end.focus();
    await fireEvent.keyDown(end, { key: ' ' });
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);

    end.blur();
    await fireEvent.keyDown(document.body, { key: ' ' });
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PauseSlideshow);

    // A focused button outside the bar (the viewer opens with focus on Close) still plays and pauses.
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    await fireEvent.keyDown(outside, { key: ' ' });
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
    outside.remove();

    // Focused controls inside Information, Sharing or a menu keep Space for themselves.
    slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
    for (const [attr, value] of [
      ['id', 'detail-panel'],
      ['id', 'sharing-panel'],
      ['role', 'menu'],
    ] as const) {
      const panel = document.createElement('div');
      panel.setAttribute(attr, value);
      const btn = document.createElement('button');
      panel.append(btn);
      document.body.append(panel);
      btn.focus();
      await fireEvent.keyDown(btn, { key: ' ' });
      expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PauseSlideshow);
      panel.remove();
    }
  });

  it('plays and pauses with S, and follows play and pause set from the top bar', async () => {
    renderBar();
    await fireEvent.keyDown(document, { key: 's' });
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PauseSlideshow);
    await fireEvent.keyDown(document, { key: 's' });
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);

    progressBarCalls.length = 0;
    slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
    await waitFor(() => expect(progressBarCalls).toEqual(['pause']));
  });

  // MediaViewer.jsx:733-747: Escape closes the settings first; after that it is the header's Close viewer.
  it('closes the settings on Escape and leaves the next Escape to the viewer', async () => {
    renderBar();
    openSettingsFromMenu();
    expect(get(slideshowStore.settingsOpen)).toBe(true);

    await fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(get(slideshowStore.settingsOpen)).toBe(false));

    await fireEvent.keyDown(document, { key: 'Escape' });
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
  });

  it('does not end the slideshow when full screen is left', async () => {
    renderBar();
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);
  });

  // MediaViewer.jsx:422-460: the open settings hold the advance without changing play or pause.
  it('holds the progress while the settings are open and resumes on close', async () => {
    renderBar();
    await tick();
    progressBarCalls.length = 0;

    openSettingsFromMenu();
    await waitFor(() => expect(progressBarCalls).toEqual(['pause']));
    expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);

    await slideshowStore.closeSettings();
    await waitFor(() => expect(progressBarCalls).toEqual(['pause', 'play']));
  });

  it('stays paused after the settings close when it was paused', async () => {
    slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
    renderBar();
    progressBarCalls.length = 0;
    openSettingsFromMenu();
    await slideshowStore.closeSettings();
    await Promise.resolve();
    expect(progressBarCalls).not.toContain('play');
  });

  // VIEWER-P1: the chrome stays up (MediaViewer.jsx has no idle hide); a tap toggles it.
  describe('chrome', () => {
    let canvas: HTMLElement;
    beforeEach(() => {
      if (!('PointerEvent' in globalThis)) {
        // jsdom has no PointerEvent; a MouseEvent carries the coordinates a tap needs
        vi.stubGlobal(
          'PointerEvent',
          class extends MouseEvent {
            pointerType: string;
            constructor(type: string, init: PointerEventInit = {}) {
              super(type, init);
              this.pointerType = init.pointerType ?? '';
            }
          },
        );
      }
      vi.useFakeTimers();
      canvas = document.createElement('div');
      canvas.dataset.viewerContent = '';
      document.body.append(canvas);
    });
    afterEach(() => {
      canvas.remove();
      vi.useRealTimers();
    });

    // The progress line follows the shared chrome state: under the header, or at the top when hidden.
    const progress = () => screen.getByTestId('slideshow-progress');
    const tapCanvas = async () => {
      await fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 });
      await fireEvent.pointerUp(canvas, { clientX: 11, clientY: 10 });
    };

    it('never hides the chrome by itself', async () => {
      renderBar();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(progress()).not.toHaveClass('chrome-hidden');
      expect(document.body.style.cursor).toBe('');
    });

    // MediaViewer.jsx:559-583: a tap on the photo toggles the chrome.
    it('toggles the chrome with a tap on the photo', async () => {
      renderBar();

      await tapCanvas();
      expect(progress()).toHaveClass('chrome-hidden');
      await tapCanvas();
      expect(progress()).not.toHaveClass('chrome-hidden');

      // a drag is not a tap
      await fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 });
      await fireEvent.pointerUp(canvas, { clientX: 60, clientY: 10 });
      expect(progress()).not.toHaveClass('chrome-hidden');
    });

    it('reveals hidden chrome with a swipe down', async () => {
      renderBar();
      await tapCanvas();
      expect(progress()).toHaveClass('chrome-hidden');

      await fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
      await fireEvent.pointerUp(canvas, { clientX: 105, clientY: 220 });
      expect(progress()).not.toHaveClass('chrome-hidden');
    });

    it('brings the chrome back when the settings open', async () => {
      renderBar();
      await tapCanvas();
      expect(progress()).toHaveClass('chrome-hidden');
      openSettingsFromMenu();
      await vi.advanceTimersByTimeAsync(0);
      expect(progress()).not.toHaveClass('chrome-hidden');
    });

    it('does not toggle viewer chrome when clicking video player controls or the video surface', async () => {
      renderBar();
      const surface = document.createElement('div');
      surface.dataset.videoSurface = '';
      const video = document.createElement('video');
      surface.append(video);
      const controlBar = document.createElement('div');
      controlBar.dataset.videoControls = '';
      const playButton = document.createElement('button');
      controlBar.append(playButton);
      canvas.append(surface, controlBar);

      await fireEvent.pointerDown(playButton, { clientX: 10, clientY: 10 });
      await fireEvent.pointerUp(playButton, { clientX: 10, clientY: 10 });
      expect(progress()).not.toHaveClass('chrome-hidden');

      await fireEvent.pointerDown(controlBar, { clientX: 10, clientY: 10 });
      await fireEvent.pointerUp(controlBar, { clientX: 10, clientY: 10 });
      expect(progress()).not.toHaveClass('chrome-hidden');

      await fireEvent.pointerDown(video, { clientX: 10, clientY: 10 });
      await fireEvent.pointerUp(video, { clientX: 10, clientY: 10 });
      expect(progress()).not.toHaveClass('chrome-hidden');

      surface.remove();
      controlBar.remove();
    });
  });
});
