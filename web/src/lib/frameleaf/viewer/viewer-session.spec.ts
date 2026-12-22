import { fullscreenControl, viewerSession } from '$lib/frameleaf/viewer/viewer-session.svelte';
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

  it('keeps Information and Sharing apart, and remembers who opened Sharing', () => {
    assetViewerManager.toggleDetailPanel();
    expect(viewerSession.panel).toBe('info');
    viewerSession.openSharing(true);
    expect(viewerSession.panel).toBe('sharing');
    expect(assetViewerManager.isShowDetailPanel).toBe(false);
    expect(viewerSession.sharingOpenedByItself).toBe(true);
    viewerSession.sharingSeenBefore = '2026-12-01T00:00:00.000Z';
    assetViewerManager.toggleDetailPanel();
    expect(viewerSession.panel).toBe('info');
    viewerSession.closeSharing();
    expect(viewerSession.sharingOpenedByItself).toBe(false);
    expect(viewerSession.sharingSeenBefore).toBeUndefined();
    assetViewerManager.closeDetailPanel();
    expect(viewerSession.panel).toBeNull();
  });
});

describe('fullscreenControl', () => {
  const kind = (overrides: Partial<Parameters<typeof fullscreenControl>[0]>) =>
    fullscreenControl({ canFullscreen: true, systemPlayer: false, fullscreen: 'off', ...overrides });

  it('enters and exits real full screen where the browser has it', () => {
    expect(kind({})).toBe('enter');
    expect(kind({ fullscreen: 'real' })).toBe('exit');
  });

  it('names Hide and Show controls where the page cannot go full screen', () => {
    expect(kind({ canFullscreen: false })).toBe('hide');
    expect(kind({ canFullscreen: false, fullscreen: 'controls-hidden' })).toBe('show');
    // A real full screen (the webkit API, say) is always left by Exit.
    expect(kind({ canFullscreen: false, fullscreen: 'real' })).toBe('exit');
  });

  it('keeps Full screen for a video, which goes to the system player', () => {
    expect(kind({ canFullscreen: false, systemPlayer: true })).toBe('enter');
    // When the system player was refused and only the controls were hidden, the button shows them again.
    expect(kind({ canFullscreen: false, systemPlayer: true, fullscreen: 'controls-hidden' })).toBe('show');
  });
});
