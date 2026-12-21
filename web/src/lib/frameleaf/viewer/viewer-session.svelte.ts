import { fromStore } from 'svelte/store';
import { fullscreenSupported } from '$lib/frameleaf/fullscreen';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';

/** What the viewer is doing; the key table and the layout read it (viewer rewrite, FL-2217). */
export type ViewerMode = 'view' | 'slideshow' | 'edit' | 'faces';

/**
 * How the viewer fills the screen: `real` is the browser's full screen, `controls-hidden` is the
 * viewer's own stand-in where the page cannot go full screen (Firefox and Chrome on iPhone and iPad).
 */
export type ViewerFullscreen = 'real' | 'controls-hidden' | 'off';

/**
 * FL-2259: the viewer's screen state in one place, so the frame, the input layer and the parts read
 * the same values. The open item, its neighbours, zoom and the panels stay in `assetViewerManager`.
 */
class ViewerSession {
  /** The top bar, edge arrows and strips are hidden (a tap on the picture, or the in-page full screen). */
  chromeHidden = $state(false);
  /** The browser's full-screen element while the page is full screen. */
  fullscreenElement = $state<Element | null>(null);
  /** The viewer's own full screen: the controls hidden, no browser full screen. */
  pageFullscreen = $state(false);

  readonly #slideshow = fromStore(slideshowStore.slideshowState);

  get fullscreen(): ViewerFullscreen {
    if (this.fullscreenElement) {
      return 'real';
    }
    return this.pageFullscreen ? 'controls-hidden' : 'off';
  }

  get isFullscreen(): boolean {
    return this.fullscreen !== 'off';
  }

  /** Whether this browser can put the page in full screen at all; read when the control is drawn. */
  get canFullscreen(): boolean {
    return fullscreenSupported();
  }

  get mode(): ViewerMode {
    if (assetViewerManager.isShowEditor) {
      return 'edit';
    }
    if (assetViewerManager.isFaceEditMode) {
      return 'faces';
    }
    return this.#slideshow.current === SlideshowState.None ? 'view' : 'slideshow';
  }

  /** Back to the opening state, for the next time the viewer opens. */
  reset(): void {
    this.chromeHidden = false;
    this.pageFullscreen = false;
  }
}

export const viewerSession = new ViewerSession();
