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

/** The side panel that is open beside the picture, a card on desktop and iPad, a sheet on a phone. */
export type ViewerPanel = 'info' | 'sharing' | null;

/**
 * What the full-screen control does and says (design section 6): `enter` and `exit` are real full
 * screen (or, for a video where the page cannot go full screen, the system's own player); `hide` and
 * `show` name the viewer's stand-in, which only hides the bars.
 */
export type FullscreenControl = 'enter' | 'exit' | 'hide' | 'show';

export const fullscreenControl = ({
  canFullscreen,
  systemPlayer,
  fullscreen,
}: {
  /** The page can go full screen in this browser, and has not been refused this session. */
  canFullscreen: boolean;
  /** The open item is a video that may be handed to the system's player (never a Locked one). */
  systemPlayer: boolean;
  fullscreen: ViewerFullscreen;
}): FullscreenControl => {
  if (fullscreen === 'real') {
    return 'exit';
  }
  if (fullscreen === 'controls-hidden') {
    return 'show';
  }
  if (canFullscreen || systemPlayer) {
    return fullscreen === 'off' ? 'enter' : 'exit';
  }
  return fullscreen === 'off' ? 'hide' : 'show';
};

/**
 * FL-2259: the viewer's screen state in one place, so the frame, the input layer and the parts read
 * the same values. The open item, its neighbours and zoom stay in `assetViewerManager`; which panel is
 * open is read from there too (Sharing uses its activity-panel flag), so older callers that close the
 * activity panel close Sharing.
 */
class ViewerSession {
  /** The top bar, edge arrows and strips are hidden (a tap on the picture, or the in-page full screen). */
  chromeHidden = $state(false);
  /** The browser's full-screen element while the page is full screen. */
  fullscreenElement = $state<Element | null>(null);
  /** The viewer's own full screen: the controls hidden, no browser full screen. */
  pageFullscreen = $state(false);
  /**
   * The browser listed full screen but refused it: for the rest of this session the control is named
   * for what it does instead, Hide controls (design section 6).
   */
  fullscreenRefused = $state(false);
  /**
   * The Sharing panel opened by itself, for a reaction or comment not seen yet. Moving on to an item with
   * nothing new closes it again; one the person opened stays (owner, 2026-12-20).
   */
  sharingOpenedByItself = $state(false);
  /**
   * When the open Sharing panel was opened, the latest activity already seen there: anything by others
   * after it is marked new. `null` when nothing there had been seen; `undefined` when nothing is marked.
   */
  sharingSeenBefore = $state<string | null | undefined>(undefined);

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
    return !this.fullscreenRefused && fullscreenSupported();
  }

  /** Which side panel is open; Information and Sharing never show together. */
  get panel(): ViewerPanel {
    if (assetViewerManager.isShowDetailPanel) {
      return 'info';
    }
    return assetViewerManager.isShowActivityPanel ? 'sharing' : null;
  }

  /** Opens the Sharing panel, closing Information; `byItself` when no one asked for it. */
  openSharing(byItself = false): void {
    assetViewerManager.closeDetailPanel();
    assetViewerManager.isShowActivityPanel = true;
    this.sharingOpenedByItself = byItself;
  }

  closeSharing(): void {
    assetViewerManager.closeActivityPanel();
    this.sharingOpenedByItself = false;
    this.sharingSeenBefore = undefined;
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
    this.fullscreenRefused = false;
    this.sharingOpenedByItself = false;
    this.sharingSeenBefore = undefined;
  }
}

export const viewerSession = new ViewerSession();
