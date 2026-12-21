import { viewerSession } from '$lib/frameleaf/viewer/viewer-session.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';

describe('viewerSession', () => {
  afterEach(() => {
    viewerSession.reset();
    viewerSession.fullscreenElement = null;
    slideshowStore.slideshowState.set(SlideshowState.None);
    assetViewerManager.closeEditor();
    assetViewerManager.closeFaceEditMode();
  });

  it('names how the viewer fills the screen', () => {
    expect(viewerSession.fullscreen).toBe('off');
    viewerSession.pageFullscreen = true;
    expect(viewerSession.fullscreen).toBe('controls-hidden');
    viewerSession.fullscreenElement = document.body;
    expect(viewerSession.fullscreen).toBe('real');
    expect(viewerSession.isFullscreen).toBe(true);
  });

  it('reads the mode from the editor, the face tagger and the slideshow', () => {
    expect(viewerSession.mode).toBe('view');
    slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
    expect(viewerSession.mode).toBe('slideshow');
    assetViewerManager.openFaceEditMode();
    expect(viewerSession.mode).toBe('faces');
    assetViewerManager.openEditor();
    expect(viewerSession.mode).toBe('edit');
  });

  it('reset shows the controls and leaves the in-page full screen', () => {
    viewerSession.chromeHidden = true;
    viewerSession.pageFullscreen = true;
    viewerSession.reset();
    expect(viewerSession.chromeHidden).toBe(false);
    expect(viewerSession.pageFullscreen).toBe(false);
  });
});
