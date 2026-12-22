import {
  AssetEditAction,
  AssetMediaSize,
  AssetTypeEnum,
  AssetVisibility,
  VideoUnderstandingState,
} from '@frameleaf/sdk';
import '@testing-library/jest-dom';
import { fireEvent, render, waitFor, within } from '@testing-library/svelte';
import Hls from 'hls.js';
import type { Component, ComponentProps } from 'svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { getResizeObserverMock } from '$lib/__mocks__/resize-observer.mock';
import TestWrapper from '$lib/components/TestWrapper.svelte';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import { clearMediaSession } from '$lib/frameleaf/media-session';
import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
import { videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
import { isGestureExempt } from '$lib/frameleaf/viewer-gesture';
import { listenToViewerKeys } from '$lib/frameleaf/viewer/viewer-input.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { mediaCapabilitiesManager } from '$lib/managers/media-capabilities-manager.svelte';
import { videoQuality } from '$lib/stores/preferences.store';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { getAssetHlsUrl, getAssetMediaUrl, getAssetPlaybackUrl, setSharedLink } from '$lib/utils';
import { renderWithTooltips } from '$tests/helpers';
import { assetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { sharedLinkFactory } from '@test-data/factories/shared-link-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import VideoNativeViewer from './VideoNativeViewer.svelte';

type ViewerProps = ComponentProps<typeof VideoNativeViewer>;

// TestWrapper's generic needs an index-signature props type, which the viewer's Props interface lacks.
const ViewerWrapper = TestWrapper as Component<{ component: typeof VideoNativeViewer; componentProps: ViewerProps }>;
const renderViewer = (props: ViewerProps) =>
  render(ViewerWrapper, { component: VideoNativeViewer, componentProps: props });

const hlsMocks = vi.hoisted(() => ({
  instances: [] as Array<{
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    stopLoad: ReturnType<typeof vi.fn>;
    startLoad: ReturnType<typeof vi.fn>;
    removeLevel: ReturnType<typeof vi.fn>;
    levels: Array<{ url: string[]; width?: number; height?: number }>;
    startLevel?: number;
  }>,
}));

vi.mock('hls-video-element', () => {
  class MockHlsVideo extends HTMLElement {
    api: (typeof hlsMocks.instances)[number] | undefined;
    videoRenditions = {
      selectedIndex: -1,
      getRenditionById: (id: string) => this.api?.levels[Number(id)] ?? null,
    };
    pause = vi.fn();
    currentTime = 0;
    get src() {
      return this.getAttribute('src') ?? '';
    }
    set src(value: string) {
      this.setAttribute('src', value);
      this.load();
    }
    load() {
      if (!this.src) {
        this.api = undefined;
        return;
      }
      this.api = {
        on: vi.fn(),
        off: vi.fn(),
        stopLoad: vi.fn(),
        startLoad: vi.fn(),
        removeLevel: vi.fn(),
        levels: [{ url: ['/video/stream/11111111-1111-1111-1111-111111111111/720p.m3u8'] }],
      };
      hlsMocks.instances.push(this.api);
    }
  }
  if (!customElements.get('hls-video')) {
    customElements.define('hls-video', MockHlsVideo);
  }
  return { default: MockHlsVideo };
});

vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: {
    init: vi.fn(),
    loadFeatureFlags: vi.fn(),
    value: { realtimeTranscoding: false, videoUnderstanding: true },
  } as never,
}));

describe('VideoNativeViewer component', () => {
  // FL-2262: the viewer frame listens for the key table; these tests render the part alone.
  let stopKeys: () => void;
  beforeEach(() => {
    stopKeys = listenToViewerKeys(document);
  });
  afterEach(() => stopKeys());

  beforeAll(() => {
    vi.stubGlobal('ResizeObserver', getResizeObserverMock());
    vi.spyOn(Element.prototype, 'animate').mockReturnValue({ cancel: () => {} } as Animation);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });

  // What Frameleaf read in the video (FL-1051) is asked for only where a test wants it.
  let loadUnderstanding: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    loadUnderstanding = vi.spyOn(videoUnderstanding, 'load').mockResolvedValue();
  });

  afterEach(() => {
    assetViewerManager.closeEditor();
    authManager.reset();
    vi.clearAllMocks();
    featureFlagsManager.value.realtimeTranscoding = false;
    featureFlagsManager.value.videoUnderstanding = true;
    hlsMocks.instances.length = 0;
    videoQuality.set('auto');
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('shows the editor control for editable owned videos and opens the editor drawer', async () => {
    const ownerId = 'owner-id';
    const asset = assetFactory.build({
      ownerId,
      type: AssetTypeEnum.Video,
      originalPath: '/upload/video.mp4',
      originalFileName: 'video.mp4',
      width: 1920,
      height: 1080,
      duration: 10_000,
    });

    authManager.setUser(userAdminFactory.build({ id: ownerId }));
    authManager.setPreferences(preferencesFactory.build());

    const { findByLabelText } = renderWithTooltips(VideoNativeViewer, {
      asset,
      assetId: asset.id,
      loopVideo: false,
      cacheKey: null,
      playOriginalVideo: false,
      extendedControls: true,
    });

    const editButton = await findByLabelText('editor_video_edit');
    await fireEvent.click(editButton);

    expect(assetViewerManager.isShowEditor).toBe(true);
  });
  const videoProps = () => {
    const asset = assetFactory.build({ ownerId: 'owner-id', type: AssetTypeEnum.Video, duration: 10_000 });
    authManager.setUser(userAdminFactory.build({ id: asset.ownerId }));
    authManager.setPreferences(preferencesFactory.build());
    return {
      asset,
      assetId: asset.id,
      loopVideo: false,
      cacheKey: null,
      playOriginalVideo: false,
      extendedControls: true,
    };
  };

  it('uses the settings source choice even when realtime transcoding is enabled', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    const props = videoProps();
    // The source choice is the player's settings menu, Original / Optimised (it was the viewer footer's).
    const rendered: { viewer?: ReturnType<typeof renderViewer> } = {};
    const choose = (original: boolean) =>
      void rendered.viewer?.rerender({
        componentProps: { ...props, onPlayOriginalVideo: choose, playOriginalVideo: original },
      });
    const viewer = renderViewer({ ...props, onPlayOriginalVideo: choose });
    rendered.viewer = viewer;
    await waitFor(() =>
      expect(viewer.container.querySelector('hls-video')).toHaveAttribute('src', getAssetHlsUrl(props.asset.id)),
    );
    const api = hlsMocks.instances[0];
    await fireEvent.click(viewer.getByRole('button', { name: 'frameleaf_video_playback_settings' }));
    await fireEvent.click(viewer.getByRole('button', { name: 'frameleaf_viewer_source_original' }));
    await waitFor(() =>
      expect(viewer.container.querySelector('video')).toHaveAttribute(
        'src',
        getAssetMediaUrl({ id: props.asset.id, size: AssetMediaSize.Original, cacheKey: null }),
      ),
    );
    expect(viewer.container.querySelector('hls-video')).not.toBeInTheDocument();
    expect(viewer.queryByRole('group', { name: 'media_chrome.quality' })).not.toBeInTheDocument();
    expect(api.stopLoad).toHaveBeenCalled();
    expect(api.off).toHaveBeenCalledTimes(3);
  });

  it('shows an accessible failure and retries the same original without falling back to HLS', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    const props = { ...videoProps(), playOriginalVideo: true };
    const viewer = renderViewer(props);
    const video = viewer.container.querySelector('video')!;
    const src = video.getAttribute('src');
    await fireEvent.error(video);
    expect(viewer.getByRole('alert')).toHaveTextContent('errors.failed_to_load_asset');
    expect(viewer.queryByRole('status', { name: 'loading' })).not.toBeInTheDocument();
    const beforeRetry = vi.mocked(HTMLMediaElement.prototype.load).mock.calls.length;
    await fireEvent.click(viewer.getByRole('button', { name: 'retry' }));
    expect(viewer.queryByRole('alert')).not.toBeInTheDocument();
    expect(viewer.getByRole('status', { name: 'loading' })).toBeInTheDocument();
    expect(video).toHaveAttribute('src', src);
    expect(viewer.container.querySelector('hls-video')).not.toBeInTheDocument();
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(beforeRetry + 1);
    await fireEvent.canPlay(video);
    expect(viewer.queryByRole('alert')).not.toBeInTheDocument();
  });

  // FL-35: an unsupported codec is reported as such, never as a missing file or a generic failure.
  const failWith = async (video: HTMLVideoElement, code: number) => {
    Object.defineProperty(video, 'error', { configurable: true, value: { code } });
    await fireEvent.error(video);
  };

  it('says the browser cannot play the original format and offers the encoded rendition', async () => {
    const onPlayEncoded = vi.fn();
    const props = { ...videoProps(), playOriginalVideo: true, onPlayEncoded };
    const viewer = renderViewer(props);
    const video = viewer.container.querySelector('video')!;
    vi.spyOn(video, 'canPlayType').mockReturnValue('');
    await failWith(video, 4);
    expect(viewer.getByRole('alert')).toHaveTextContent('frameleaf_viewer_video_format_unsupported');
    expect(viewer.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();
    await fireEvent.click(viewer.getByRole('button', { name: 'frameleaf_viewer_play_encoded' }));
    expect(onPlayEncoded).toHaveBeenCalledOnce();
  });

  it('does not blame the format when the browser might play the original type', async () => {
    const props = { ...videoProps(), playOriginalVideo: true, onPlayEncoded: vi.fn() };
    const viewer = renderViewer(props);
    const video = viewer.container.querySelector('video')!;
    vi.spyOn(video, 'canPlayType').mockReturnValue('maybe');
    await failWith(video, 4);
    expect(viewer.getByRole('alert')).toHaveTextContent('errors.failed_to_load_asset');
    expect(viewer.getByRole('button', { name: 'retry' })).toBeInTheDocument();
  });

  it("does not judge a Live Photo clip by its still's file type", async () => {
    const props = { ...videoProps(), assetId: 'live-clip-id', playOriginalVideo: true, onPlayEncoded: vi.fn() };
    const viewer = renderViewer(props);
    const video = viewer.container.querySelector('video')!;
    vi.spyOn(video, 'canPlayType').mockReturnValue('');
    await failWith(video, 4);
    expect(viewer.getByRole('alert')).toHaveTextContent('errors.failed_to_load_asset');
  });

  it('reports an encoded rendition the browser cannot decode, and keeps Retry', async () => {
    const props = { ...videoProps(), onPlayEncoded: vi.fn() };
    const viewer = renderViewer(props);
    const video = viewer.container.querySelector('video')!;
    await failWith(video, 3);
    expect(viewer.getByRole('alert')).toHaveTextContent('frameleaf_viewer_video_decode_failed');
    expect(viewer.getByRole('button', { name: 'retry' })).toBeInTheDocument();
    expect(viewer.queryByRole('button', { name: 'frameleaf_viewer_play_encoded' })).not.toBeInTheDocument();
  });

  // FL-2218: iPadOS keeps the arrow keys of a focused playing video for itself (it skips through the
  // video), so the viewer could not move to the next item once a video had played.
  it('does not take keyboard focus when it starts playing', async () => {
    const viewer = renderViewer(videoProps());
    const video = viewer.container.querySelector('video')!;
    video.tabIndex = -1; // so a focus() call would land
    await fireEvent.playing(video);
    expect(video).not.toHaveFocus();
  });

  it('keeps the encoded playback URL when realtime transcoding is disabled', () => {
    const props = videoProps();
    const viewer = renderViewer(props);
    expect(viewer.container.querySelector('video')).toHaveAttribute(
      'src',
      getAssetPlaybackUrl({ id: props.asset.id, cacheKey: null }),
    );
  });

  describe('chapters (FL-1051)', () => {
    const chapter = (id: string, startMs: number, endMs: number, title: string) => ({
      id,
      startMs,
      endMs,
      title,
      generatedTitle: title,
      caption: null,
      renamed: false,
    });

    it('steps between chapters with the buttons and Shift + arrows', async () => {
      loadUnderstanding.mockRestore();
      const { createObjectURL, revokeObjectURL } = URL;
      URL.createObjectURL = vi.fn(() => 'blob:chapters');
      URL.revokeObjectURL = vi.fn();
      const props = videoProps();
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
        Promise.resolve(
          String(input).includes('/video-understanding')
            ? Response.json({
                state: VideoUnderstandingState.Ready,
                enabled: true,
                progress: 1,
                durationMs: 300_000,
                readUpToMs: null,
                people: [],
                chapters: [
                  chapter('c1', 0, 100_000, 'Arriving'),
                  chapter('c2', 100_000, 200_000, 'Lunch'),
                  chapter('c3', 200_000, 300_000, 'Swimming'),
                ],
              })
            : new Response(),
        ),
      );
      try {
        const viewer = renderViewer({ ...props, playOriginalVideo: true });
        const [next] = await viewer.findAllByRole('button', { name: 'frameleaf_video_next_chapter' });
        const video = viewer.container.querySelector('video')!;
        await fireEvent.click(next);
        expect(video.currentTime).toBe(100);
        await fireEvent.keyDown(document.body, { key: 'ArrowRight', shiftKey: true });
        expect(video.currentTime).toBe(200);
        expect(viewer.getAllByRole('button', { name: 'frameleaf_video_next_chapter' })[0]).toBeDisabled();
        await fireEvent.keyDown(document.body, { key: 'ArrowLeft', shiftKey: true });
        expect(video.currentTime).toBe(100);
        // the seek bar's preview names the chapter under the pointer
        Object.defineProperty(video, 'duration', { configurable: true, value: 300 });
        await fireEvent.durationChange(video);
        const seek = viewer.getByRole('slider', { name: 'frameleaf_video_seek' });
        await fireEvent.focus(seek);
        await fireEvent.keyDown(seek, { key: 'End' });
        expect(viewer.getByTestId('video-seek-preview')).toHaveTextContent('Swimming');
      } finally {
        fetchMock.mockRestore();
        URL.createObjectURL = createObjectURL;
        URL.revokeObjectURL = revokeObjectURL;
      }
    });

    describe('in an edited video (FL-2192)', () => {
      const trimmed = [
        { action: AssetEditAction.Trim, parameters: { startMs: 60_000, endMs: 260_000 } },
        { action: AssetEditAction.Speed, parameters: { rate: 2 } },
      ];
      const { createObjectURL, revokeObjectURL } = URL;
      let fetchMock: ReturnType<typeof vi.spyOn>;
      const asked = (path: string) =>
        (fetchMock.mock.calls as unknown[][]).filter(([input]) => String(input).includes(path));
      const open = async (props: Partial<ViewerProps>, edits: unknown[] | null, duration: number, isEdited = true) => {
        loadUnderstanding.mockRestore();
        URL.createObjectURL = vi.fn(() => 'blob:chapters');
        URL.revokeObjectURL = vi.fn();
        fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
          if (String(input).includes('/video-understanding')) {
            return Promise.resolve(
              Response.json({
                state: VideoUnderstandingState.Ready,
                enabled: true,
                progress: 1,
                durationMs: 300_000,
                readUpToMs: null,
                people: [],
                chapters: [
                  chapter('c1', 0, 100_000, 'Arriving'),
                  chapter('c2', 100_000, 200_000, 'Lunch'),
                  chapter('c3', 200_000, 300_000, 'Swimming'),
                ],
              }),
            );
          }
          return Promise.resolve(
            String(input).includes('/edit-versions')
              ? edits
                ? Response.json([
                    { id: 'next', isCurrent: false, isRequested: true, edits: [] },
                    { id: 'playing', isCurrent: true, isRequested: false, edits },
                  ])
                : new Response('{}', { status: 403 })
              : String(input).endsWith('/edits')
                ? Response.json({ edits: [], originalVideo: { durationMs: 300_000 } })
                : new Response(),
          );
        });
        const base = videoProps();
        const viewer = renderViewer({ ...base, ...props, asset: { ...base.asset, isEdited } });
        const video = viewer.container.querySelector('video')!;
        Object.defineProperty(video, 'duration', { configurable: true, value: duration });
        await fireEvent.loadedMetadata(video);
        return { viewer, video, id: base.assetId };
      };
      const nextButtons = { name: 'frameleaf_video_next_chapter' };

      afterEach(() => {
        fetchMock.mockRestore();
        videoSeek.pending = null;
        URL.createObjectURL = createObjectURL;
        URL.revokeObjectURL = revokeObjectURL;
      });

      it('puts chapters and moments where the trimmed, faster file plays them', async () => {
        const { viewer, video, id } = await open({}, trimmed, 100);
        const [next] = await viewer.findAllByRole('button', nextButtons);
        await fireEvent.click(next);
        expect(video.currentTime).toBe(20);
        expect(videoUnderstanding.entry(id)?.data?.chapters.map(({ startMs, endMs }) => [startMs, endMs])).toEqual([
          [0, 20_000],
          [20_000, 70_000],
          [70_000, 100_000],
        ]);
        videoSeek.request(id, 160_000);
        await waitFor(() => expect(video.currentTime).toBe(50));
        viewer.unmount();
        expect(videoUnderstanding.entry(id)?.data?.chapters[1].startMs).toBe(100_000);
      });

      it.each<[string, unknown[] | null, number]>([
        ['its edits cannot be read', null, 100],
        ['the file does not have the length its edits give', trimmed, 180],
        ['the file is as long as the original it plays faster', [trimmed[1]], 300],
      ])('shows no chapters when %s', async (_name, edits, duration) => {
        const { viewer, id } = await open({}, edits, duration);
        await waitFor(() => expect(asked('/edit-versions')).toHaveLength(1));
        await waitFor(() => expect(asked('/video-understanding')).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(viewer.queryByRole('button', nextButtons)).toBeNull();
        expect(videoUnderstanding.entry(id)?.data).toBeUndefined();

        // a moment then plays in the original, where its time is right
        videoSeek.request(id, 160_000);
        await waitFor(() => expect(videoSeek.pending).toEqual({ assetId: id, seconds: 160, original: true }));
        expect(viewer.container.querySelector('video')!.currentTime).toBe(0);
      });

      it('follows a speed without a trim to the end of the original', async () => {
        const { viewer, video } = await open({}, [trimmed[1]], 150);
        const [next] = await viewer.findAllByRole('button', nextButtons);
        await fireEvent.click(next);
        expect(video.currentTime).toBe(50);
      });

      it.each([
        ['the original of an edited video', { playOriginalVideo: true }, true],
        ['a video that is not edited', {}, false],
      ])('keeps the times for %s, without asking for edits', async (_name, props, isEdited) => {
        const { viewer, video } = await open(props, trimmed, 300, isEdited);
        const [next] = await viewer.findAllByRole('button', nextButtons);
        await fireEvent.click(next);
        expect(video.currentTime).toBe(100);
        expect(asked('/edit-versions')).toHaveLength(0);
      });
    });

    it.each([true, false])('asks what was read in the video only while reading videos is on (%s)', async (on) => {
      featureFlagsManager.value.videoUnderstanding = on;
      renderViewer({ ...videoProps(), playOriginalVideo: true });
      await tick();
      expect(loadUnderstanding).toHaveBeenCalledTimes(on ? 1 : 0);
    });
  });

  describe('the library session playhead (FL-31)', () => {
    const loaded = (video: HTMLVideoElement, { duration = 120, currentTime = 0, ended = false } = {}) => {
      Object.defineProperties(video, {
        duration: { configurable: true, value: duration },
        readyState: { configurable: true, value: 1 },
        ended: { configurable: true, value: ended },
      });
      video.currentTime = currentTime;
    };

    afterEach(() => {
      librarySession.close();
      videoSeek.pending = null;
    });

    it('holds a spoken timestamp until original-source metadata replaces a trimmed preview', async () => {
      const props = videoProps();
      const viewer = renderViewer(props);
      let video = viewer.container.querySelector('video')!;
      loaded(video, { duration: 10 });
      await fireEvent.loadedMetadata(video);
      videoSeek.request(props.assetId, 65_000, true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(videoSeek.pending?.seconds).toBe(65);
      await viewer.rerender({ componentProps: { ...props, playOriginalVideo: true } });
      video = viewer.container.querySelector('video')!;
      expect(video).toHaveAttribute(
        'src',
        getAssetMediaUrl({ id: props.assetId, size: AssetMediaSize.Original, cacheKey: null }),
      );
      expect(videoSeek.pending?.seconds).toBe(65);
      loaded(video, { duration: 120 });
      await fireEvent.loadedMetadata(video);
      await waitFor(() => expect(video.currentTime).toBe(65));
      expect(videoSeek.pending).toBeNull();
    });

    it('resumes the session’s open video where it was left', async () => {
      const props = videoProps();
      librarySession.open(props.assetId, 42);
      const viewer = renderViewer(props);
      const video = viewer.container.querySelector('video')!;
      loaded(video);
      await fireEvent.loadedMetadata(video);
      await waitFor(() => expect(video.currentTime).toBe(42));
    });

    it('lets a chosen moment win, and starts any other video at the beginning', async () => {
      const props = videoProps();
      librarySession.open(props.assetId, 42);
      videoSeek.request(props.assetId, 5000);
      const viewer = renderViewer(props);
      const video = viewer.container.querySelector('video')!;
      loaded(video);
      await fireEvent.loadedMetadata(video);
      await waitFor(() => expect(video.currentTime).toBe(5));

      librarySession.open('another-asset', 30);
      const other = renderViewer(videoProps());
      const otherVideo = other.container.querySelector('video')!;
      loaded(otherVideo);
      await fireEvent.loadedMetadata(otherVideo);
      expect(otherVideo.currentTime).toBe(0);
    });

    it('records where the open video stopped when the viewer closes, and forgets a finished one', async () => {
      const props = videoProps();
      librarySession.open(props.assetId);
      const viewer = renderViewer(props);
      const video = viewer.container.querySelector('video')!;
      loaded(video, { currentTime: 17 });
      viewer.unmount();
      expect(librarySession.playbackPosition).toBe(17);

      const again = renderViewer(props);
      loaded(again.container.querySelector('video')!, { currentTime: 120, ended: true });
      again.unmount();
      expect(librarySession.playbackPosition).toBe(0);
    });

    it('does not overwrite the playhead from a video that never loaded', () => {
      const props = videoProps();
      librarySession.open(props.assetId, 42);
      const viewer = renderViewer(props);
      viewer.unmount();
      expect(librarySession.playbackPosition).toBe(42);
    });
  });

  it('retires the session and ignores a late capability result after switching sources', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    let finishCapabilities!: (value: Set<number>) => void;
    vi.spyOn(mediaCapabilitiesManager, 'efficientLevels').mockReturnValue(
      new Promise((resolve) => {
        finishCapabilities = resolve;
      }),
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    const props = videoProps();
    const viewer = renderViewer(props);
    await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
    const api = hlsMocks.instances[0];
    const manifestHandler = api.on.mock.calls.find(([event]) => event === Hls.Events.MANIFEST_PARSED)![1];
    const pending = manifestHandler();
    await viewer.rerender({ componentProps: { ...props, playOriginalVideo: true } });
    finishCapabilities(new Set([0]));
    await pending;
    expect(api.startLoad).not.toHaveBeenCalled();
    expect(api.off).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/video/stream/11111111-1111-1111-1111-111111111111'),
      { method: 'DELETE' },
    );
    fetchMock.mockRestore();
    vi.mocked(mediaCapabilitiesManager.efficientLevels).mockRestore();
  });
  it.each(['before manifest', 'after manifest'] as const)(
    'releases HLS with its original shared-link credentials when they change %s',
    async (change) => {
      featureFlagsManager.value.realtimeTranscoding = true;
      const params = vi
        .spyOn(authManager, 'params', 'get')
        .mockReturnValue({ key: 'original-key', slug: 'original-slug' });
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
      const capabilities = vi.spyOn(mediaCapabilitiesManager, 'efficientLevels').mockResolvedValue(new Set([0]));
      const viewer = renderViewer(videoProps());
      try {
        await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
        const api = hlsMocks.instances[0];
        const manifestHandler = api.on.mock.calls.find(([event]) => event === Hls.Events.MANIFEST_PARSED)![1];
        if (change === 'before manifest') {
          params.mockReturnValue({ key: 'replacement-key', slug: 'replacement-slug' });
        }
        await manifestHandler();
        params.mockReturnValue({ key: 'replacement-key', slug: 'replacement-slug' });
        dispatchEvent(new Event('pagehide'));
        expect(fetchMock).toHaveBeenCalledOnce();
        const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://test');
        expect(url.searchParams.get('key')).toBe('original-key');
        expect(url.searchParams.get('slug')).toBe('original-slug');
        expect(fetchMock.mock.calls[0][1]).toEqual({ method: 'DELETE' });
      } finally {
        viewer.unmount();
        params.mockRestore();
        fetchMock.mockRestore();
        capabilities.mockRestore();
      }
    },
  );

  it('does not log shared-link credentials when HLS cleanup fails', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    const params = vi.spyOn(authManager, 'params', 'get').mockReturnValue({ key: 'private-key', slug: 'private-slug' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capabilities = vi.spyOn(mediaCapabilitiesManager, 'efficientLevels').mockResolvedValue(new Set([0]));
    const props = videoProps();
    const viewer = renderViewer(props);
    try {
      await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
      const api = hlsMocks.instances[0];
      await api.on.mock.calls.find(([event]) => event === Hls.Events.MANIFEST_PARSED)![1]();
      dispatchEvent(new Event('pagehide'));
      await waitFor(() =>
        expect(warning).toHaveBeenCalledWith('Failed to release HLS session', {
          assetId: props.assetId,
          id: '11111111-1111-1111-1111-111111111111',
        }),
      );
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      viewer.unmount();
      params.mockRestore();
      fetchMock.mockRestore();
      warning.mockRestore();
      capabilities.mockRestore();
    }
  });

  it('ignores a pending play completion after the same video element changes assets', async () => {
    let finishPlay!: () => void;
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishPlay = resolve;
        }),
    );
    const onVideoStarted = vi.fn();
    const props = { ...videoProps(), onVideoStarted };
    const viewer = renderViewer(props);
    const video = viewer.container.querySelector('video')!;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    await fireEvent.canPlay(video);
    expect(play).toHaveBeenCalledOnce();
    await viewer.rerender({ componentProps: { ...props, assetId: 'next-asset' } });
    finishPlay();
    await Promise.resolve();
    expect(onVideoStarted).not.toHaveBeenCalled();
    expect(viewer.getByRole('status', { name: 'loading' })).toBeInTheDocument();
    play.mockRestore();
  });

  describe('encrypted Locked videos (FL-721)', () => {
    it('plays a partner’s encrypted Locked video directly instead of over HLS', () => {
      featureFlagsManager.value.realtimeTranscoding = true;
      const props = videoProps();
      props.asset = {
        ...props.asset,
        visibility: AssetVisibility.Locked,
        lockedEncryption: { openable: true, ownerName: 'Taylor' },
      };
      const viewer = renderViewer(props);
      expect(viewer.container.querySelector('hls-video')).not.toBeInTheDocument();
      expect(viewer.container.querySelector('video')).toHaveAttribute(
        'src',
        getAssetPlaybackUrl({ id: props.asset.id, cacheKey: null }),
      );
    });

    it('falls back to direct play when the server refuses HLS with a 400, without an error', async () => {
      featureFlagsManager.value.realtimeTranscoding = true;
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      const props = videoProps();
      props.asset = { ...props.asset, visibility: AssetVisibility.Locked };
      const viewer = renderViewer(props);
      await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
      const errorHandler = hlsMocks.instances[0].on.mock.calls.find(([event]) => event === Hls.Events.ERROR)![1];
      errorHandler(Hls.Events.ERROR, {
        fatal: true,
        details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
        response: { code: 400 },
      });
      await waitFor(() =>
        expect(viewer.container.querySelector('video')).toHaveAttribute(
          'src',
          getAssetPlaybackUrl({ id: props.asset.id, cacheKey: null }),
        ),
      );
      expect(viewer.container.querySelector('hls-video')).not.toBeInTheDocument();
      expect(viewer.queryByRole('alert')).not.toBeInTheDocument();
      errorLog.mockRestore();
    });
  });

  it('keeps HLS after a non-fatal 400 on the manifest (FL-721)', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const props = videoProps();
    const viewer = renderViewer(props);
    await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
    const errorHandler = hlsMocks.instances[0].on.mock.calls.find(([event]) => event === Hls.Events.ERROR)![1];
    errorHandler(Hls.Events.ERROR, {
      fatal: false,
      details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
      response: { code: 400 },
    });
    expect(viewer.container.querySelector('hls-video')).toHaveAttribute('src', getAssetHlsUrl(props.assetId));
    errorLog.mockRestore();
  });

  it('reports fatal HLS failure and retries HLS without selecting original playback', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const props = videoProps();
    const viewer = renderViewer(props);
    await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
    const api = hlsMocks.instances[0];
    const errorHandler = api.on.mock.calls.find(([event]) => event === Hls.Events.ERROR)![1];
    errorHandler(Hls.Events.ERROR, { fatal: true, details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR });
    expect(await viewer.findByRole('alert')).toBeInTheDocument();
    expect(viewer.queryByRole('status', { name: 'loading' })).not.toBeInTheDocument();
    await fireEvent.click(viewer.getByRole('button', { name: 'retry' }));
    expect(viewer.container.querySelector('hls-video')).toHaveAttribute('src', getAssetHlsUrl(props.assetId));
    expect(viewer.container.querySelector('video')).not.toBeInTheDocument();
    expect(hlsMocks.instances).toHaveLength(2);
    expect(api.off).toHaveBeenCalledTimes(3);
    expect(viewer.getByRole('status', { name: 'loading' })).toBeInTheDocument();
    errorLog.mockRestore();
  });

  it('stays on auto when the saved quality is corrupt', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    videoQuality.set('garbage' as unknown as number);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    vi.spyOn(mediaCapabilitiesManager, 'efficientLevels').mockResolvedValue(new Set([0, 1]));
    const viewer = renderViewer(videoProps());
    await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
    const api = hlsMocks.instances[0];
    const url = '/video/stream/11111111-1111-1111-1111-111111111111/0/playlist.m3u8';
    api.levels = [
      { url: [url], width: 854, height: 480 },
      { url: [url], width: 1280, height: 720 },
    ];
    const manifestHandler = api.on.mock.calls.find(([event]) => event === Hls.Events.MANIFEST_PARSED)![1];
    await manifestHandler();

    const element = viewer.container.querySelector('hls-video') as unknown as {
      videoRenditions: { selectedIndex: number };
    };
    expect(element.videoRenditions.selectedIndex).toBe(-1);
    expect(api.startLevel).toBeUndefined();
    viewer.unmount();
    fetchMock.mockRestore();
  });

  it('starts on the saved quality and saves the one picked from the quality menu', async () => {
    featureFlagsManager.value.realtimeTranscoding = true;
    videoQuality.set(720);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    vi.spyOn(mediaCapabilitiesManager, 'efficientLevels').mockResolvedValue(new Set([0, 1, 2]));
    const viewer = renderViewer(videoProps());
    await waitFor(() => expect(hlsMocks.instances[0]?.on).toHaveBeenCalled());
    const api = hlsMocks.instances[0];
    const url = '/video/stream/11111111-1111-1111-1111-111111111111/0/playlist.m3u8';
    // Portrait levels: the short side is the width.
    api.levels = [
      { url: [url], width: 480, height: 854 },
      { url: [url], width: 720, height: 1280 },
      { url: [url], width: 1080, height: 1920 },
    ];
    const manifestHandler = api.on.mock.calls.find(([event]) => event === Hls.Events.MANIFEST_PARSED)![1];
    await manifestHandler();

    const element = viewer.container.querySelector('hls-video') as unknown as {
      videoRenditions: { selectedIndex: number };
    };
    expect(element.videoRenditions.selectedIndex).toBe(1);
    expect(api.startLevel).toBe(1);
    expect(api.startLoad).toHaveBeenCalled();

    await fireEvent.click(viewer.getByRole('button', { name: 'frameleaf_video_playback_settings' }));
    const qualityMenu = viewer.getByRole('group', { name: 'media_chrome.quality' });
    expect(within(qualityMenu).getByRole('button', { name: '720p' })).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(within(qualityMenu).getByRole('button', { name: '1080p' }));
    expect(get(videoQuality)).toBe(1080);
    expect(element.videoRenditions.selectedIndex).toBe(2);
    await fireEvent.click(within(qualityMenu).getByRole('button', { name: 'media_chrome.auto' }));
    expect(get(videoQuality)).toBe('auto');
    expect(element.videoRenditions.selectedIndex).toBe(-1);
    viewer.unmount();
    fetchMock.mockRestore();
    vi.mocked(mediaCapabilitiesManager.efficientLevels).mockRestore();
  });

  // FL-36: media keys and the lock screen control the open video, never for a Locked one.
  describe('Media Session', () => {
    const handlers = new Map<string, (() => void) | null>();
    const session = {
      metadata: null as unknown,
      playbackState: 'none',
      setActionHandler: vi.fn((action: string, handler: (() => void) | null) => handlers.set(action, handler)),
    };

    beforeEach(() => {
      handlers.clear();
      Object.defineProperty(navigator, 'mediaSession', { value: session, configurable: true });
      vi.stubGlobal(
        'MediaMetadata',
        class {
          constructor(public init: MediaMetadataInit) {}
        },
      );
    });

    afterEach(() => {
      clearMediaSession();
      Reflect.deleteProperty(navigator, 'mediaSession');
      vi.stubGlobal('MediaMetadata', undefined);
      slideshowStore.slideshowState.set(SlideshowState.None);
    });

    it('publishes the open video and clears it on close', async () => {
      const props = videoProps();
      const viewer = renderViewer(props);

      await waitFor(() =>
        expect((session.metadata as { init?: MediaMetadataInit } | null)?.init?.title).toBe(
          props.asset.originalFileName,
        ),
      );
      expect(handlers.get('nexttrack')).toBeTypeOf('function');

      viewer.unmount();
      expect(session.metadata).toBeNull();
    });

    it('never publishes a Locked video', async () => {
      const props = videoProps();
      props.asset = { ...props.asset, visibility: AssetVisibility.Locked };
      renderViewer(props);

      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      expect(session.metadata).toBeNull();
      expect([...handlers.values()].filter(Boolean)).toHaveLength(0);
    });

    it('pauses and resumes the video with the slideshow', async () => {
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
      const pause = vi.mocked(HTMLMediaElement.prototype.pause);
      slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
      renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      pause.mockClear();

      slideshowStore.slideshowState.set(SlideshowState.PauseSlideshow);
      await waitFor(() => expect(pause).toHaveBeenCalled());
      slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
      await waitFor(() => expect(play).toHaveBeenCalled());
      play.mockRestore();
    });

    // MediaViewer.jsx:422-460: the open settings hold the video without pausing the slideshow.
    it('holds the video while the slideshow settings are open', async () => {
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
      const pause = vi.mocked(HTMLMediaElement.prototype.pause);
      slideshowStore.slideshowState.set(SlideshowState.PlaySlideshow);
      renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      pause.mockClear();

      slideshowStore.openSettings();
      await waitFor(() => expect(pause).toHaveBeenCalled());
      expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow);

      await slideshowStore.closeSettings({ restoreFocus: false });
      await waitFor(() => expect(play).toHaveBeenCalled());
      play.mockRestore();
    });
  });

  // FL-801: zoom and pan inside a video, with the playback controls staying in place.
  describe('video zoom', () => {
    const zoomProps = () => ({ ...videoProps(), zoomable: true });
    const frame = () => document.querySelector('[data-video-surface]') as HTMLElement;

    afterEach(() => assetViewerManager.resetZoomState());

    it('scales only the video when zoomed in, and returns it to fit', async () => {
      const props = zoomProps();
      renderViewer(props);
      await waitFor(() => expect(viewerVideo()).toBeTruthy());

      assetViewerManager.zoom = 2;
      await waitFor(() => expect(viewerVideo()!.style.transform).toBe('translate(0px, 0px) scale(2)'));
      expect(frame()).toHaveAttribute('data-zoomed');
      expect(document.querySelector('[data-video-controls]')!.getAttribute('style') ?? '').not.toContain('transform');
      expect(document.querySelector('[role="slider"]')!.getAttribute('style') ?? '').not.toContain('transform');

      assetViewerManager.zoom = 1;
      await waitFor(() => expect(viewerVideo()!.style.transform).toBe(''));
      expect(frame()).not.toHaveAttribute('data-zoomed');
    });

    it('zooms with the wheel over the picture but not over the controls', async () => {
      renderViewer(zoomProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());

      await fireEvent.wheel(document.querySelector('[data-video-controls]')!, { deltaY: -100 });
      expect(assetViewerManager.zoom).toBe(1);

      await fireEvent.wheel(frame(), { deltaY: -100 });
      expect(assetViewerManager.zoom).toBeCloseTo(1.05);
      expect(viewerVideo()!.style.transform).toContain('scale(1.05');
    });

    it('steps the zoom with the + and - keys', async () => {
      renderViewer(zoomProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      const animatedZoom = vi.spyOn(assetViewerManager, 'animatedZoom');

      await fireEvent.keyDown(document.body, { key: '+' });
      expect(animatedZoom).toHaveBeenLastCalledWith(1.25);
      await fireEvent.keyDown(document.body, { key: 'z' });
      expect(animatedZoom).toHaveBeenLastCalledWith(2);
      animatedZoom.mockRestore();
    });

    it('opens the next video at fit', async () => {
      const props = zoomProps();
      const viewer = renderViewer(props);
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      assetViewerManager.zoom = 3;
      await waitFor(() => expect(viewerVideo()!.style.transform).toContain('scale(3)'));

      const next = assetFactory.build({ ownerId: props.asset.ownerId, type: AssetTypeEnum.Video, duration: 5000 });
      await viewer.rerender({ componentProps: { ...props, asset: next, assetId: next.id } });
      await waitFor(() => expect(assetViewerManager.zoom).toBe(1));
      expect(viewerVideo()!.style.transform).toBe('');
    });

    it('returns to fit when zoom ends while zoomed, as when casting starts', async () => {
      const props = zoomProps();
      const viewer = renderViewer(props);
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      assetViewerManager.zoom = 3;
      const reset = vi.spyOn(assetViewerManager, 'resetZoomState');

      await viewer.rerender({ componentProps: { ...props, zoomable: false } });
      await waitFor(() => expect(reset).toHaveBeenCalled());
      expect(assetViewerManager.zoom).toBe(1);
      reset.mockRestore();
    });

    it('leaves the picture alone when the video cannot zoom', async () => {
      renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());

      await fireEvent.wheel(frame(), { deltaY: -100 });
      expect(assetViewerManager.zoom).toBe(1);
      expect(viewerVideo()!.style.transform).toBe('');
    });
  });

  // Viewer rewrite slice 5: the Frameleaf controls that replaced media-chrome (design sections 4 and 5).
  describe('Frameleaf controls', () => {
    const settingsButton = () =>
      document.querySelector<HTMLElement>('[aria-label="frameleaf_video_playback_settings"]')!;
    const withLength = async (seconds: number, at = 0) => {
      const video = viewerVideo()!;
      Object.defineProperty(video, 'duration', { configurable: true, value: seconds });
      video.currentTime = at;
      await fireEvent.durationChange(video);
      return video;
    };
    /** The viewer frame the player sits in, as AssetViewer draws it. */
    const inViewerFrame = (container: HTMLElement) => {
      const frame = document.createElement('section');
      frame.id = 'frameleaf-asset-viewer';
      frame.tabIndex = -1;
      document.body.append(frame);
      frame.append(container);
      return frame;
    };

    afterEach(() => {
      document.querySelector('#frameleaf-asset-viewer')?.remove();
      setSharedLink(undefined);
    });

    // FL-2243: the floating reactions pill sat over media-chrome's Play, so a click on Play added a heart.
    it('keeps Play clickable, in a marked layer above what floats on the viewer bottom', async () => {
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
      const viewer = renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      const button = viewer.getByRole('button', { name: 'play' });
      const controls = button.closest<HTMLElement>('[data-video-controls]')!;
      expect(controls).toBeTruthy();
      // the viewer measures this layer to lift its floats clear of it, and its own gestures leave it alone
      expect(isGestureExempt(button)).toBe(true);
      // the layer is drawn after the picture and the viewer's floats (z-index 11, above their 10); the
      // e2e spec video-keys checks in a real browser that Play is the top element where it is drawn
      const layer = controls.parentElement!;
      expect(layer).toHaveClass('fl-video-controls-layer');
      expect(layer.previousElementSibling).toHaveAttribute('data-video-surface');
      await fireEvent.pointerDown(button);
      await fireEvent.click(button);
      expect(play).toHaveBeenCalledTimes(1);
      play.mockRestore();
    });

    it('chooses a speed from the settings menu', async () => {
      const viewer = renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      await fireEvent.click(settingsButton());
      expect(settingsButton()).toHaveAttribute('aria-expanded', 'true');
      const speed = viewer.getByRole('group', { name: 'frameleaf_video_speed' });
      expect(
        within(speed)
          .getAllByRole('button')
          .map((button) => button.textContent?.trim()),
      ).toEqual(['0.5×', '1×', '1.5×', '2×']);
      expect(within(speed).getByRole('button', { name: '1×' })).toHaveAttribute('aria-pressed', 'true');
      await fireEvent.click(within(speed).getByRole('button', { name: '2×' }));
      await fireEvent(viewerVideo()!, new Event('ratechange'));
      expect(viewerVideo()!.playbackRate).toBe(2);
      expect(within(speed).getByRole('button', { name: '2×' })).toHaveAttribute('aria-pressed', 'true');
      expect(within(speed).getByRole('button', { name: '1×' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('switches between the original and the optimised version from the settings menu', async () => {
      const onPlayOriginalVideo = vi.fn();
      const props = { ...videoProps(), onPlayOriginalVideo };
      const viewer = renderViewer({ ...props, asset: { ...props.asset, playbackCopy: true } });
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      await fireEvent.click(settingsButton());
      const source = viewer.getByRole('group', { name: 'frameleaf_viewer_video_source' });
      const optimised = within(source).getByRole('button', { name: 'frameleaf_viewer_source_optimized' });
      expect(optimised).toHaveAttribute('aria-pressed', 'true');
      expect(optimised).toHaveTextContent('frameleaf_viewer_source_optimized_short');
      await fireEvent.click(within(source).getByRole('button', { name: 'frameleaf_viewer_source_original' }));
      expect(onPlayOriginalVideo).toHaveBeenCalledWith(true);
    });

    it('selects the original when the video has no playback copy (FL-630)', async () => {
      const props = { ...videoProps(), onPlayOriginalVideo: vi.fn() };
      const viewer = renderViewer({ ...props, asset: { ...props.asset, playbackCopy: false } });
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      await fireEvent.click(settingsButton());
      const source = viewer.getByRole('group', { name: 'frameleaf_viewer_video_source' });
      expect(within(source).getByRole('button', { name: 'frameleaf_viewer_source_original' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      const optimised = within(source).getByRole('button', { name: 'frameleaf_viewer_source_optimized' });
      expect(optimised).toBeDisabled();
      expect(optimised).toHaveAttribute('title', 'frameleaf_viewer_optimized_none');
    });

    it('offers no source choice in a restricted shared-link preview', async () => {
      setSharedLink(sharedLinkFactory.build({ userId: 'owner-id', allowDownload: false, showMetadata: true }));
      const viewer = renderViewer({ ...videoProps(), onPlayOriginalVideo: vi.fn() });
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      await fireEvent.click(settingsButton());
      expect(viewer.getByRole('group', { name: 'frameleaf_video_playback_settings' })).toBeInTheDocument();
      expect(viewer.queryByRole('group', { name: 'frameleaf_viewer_video_source' })).not.toBeInTheDocument();
    });

    it('hands focus back to the viewer frame after a pointer press on a control, not after a key', async () => {
      const viewer = renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      const frame = inViewerFrame(viewer.container);
      const mute = viewer.getByRole('button', { name: 'media_chrome.mute' });

      await fireEvent.pointerDown(mute);
      mute.focus(); // the browser focuses a pressed button
      await fireEvent.click(mute, { detail: 1 });
      expect(frame).toHaveFocus();
      expect(viewerVideo()!.muted).toBe(true);
      await fireEvent(viewerVideo()!, new Event('volumechange'));

      const unmute = viewer.getByRole('button', { name: 'media_chrome.unmute' });
      unmute.focus();
      await fireEvent.keyDown(unmute, { key: 'Enter' });
      await fireEvent.click(unmute);
      expect(unmute).toHaveFocus();
    });

    it('lets the seek bar take arrow keys only when the keyboard focused it', async () => {
      const viewer = renderViewer({ ...videoProps(), playOriginalVideo: true });
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      const frame = inViewerFrame(viewer.container);
      const video = await withLength(100, 30);
      const seek = viewer.getByRole('slider', { name: 'frameleaf_video_seek' });
      const viewerArrows = vi.fn();
      document.addEventListener('keydown', viewerArrows);
      try {
        // keyboard: the slider steps and the viewer never sees the key
        seek.focus();
        await fireEvent.keyDown(seek, { key: 'ArrowRight' });
        expect(video.currentTime).toBe(35);
        expect(viewerArrows).not.toHaveBeenCalled();
        expect(seek).toHaveAttribute('aria-valuenow', '35');

        // pointer: the press ends with focus on the frame, so the next arrow moves between items
        seek.blur();
        await fireEvent.pointerDown(seek, { pointerId: 3, button: 0 });
        seek.focus();
        await fireEvent.keyDown(seek, { key: 'ArrowRight' });
        expect(video.currentTime).toBe(35);
        await fireEvent.pointerUp(seek, { pointerId: 3 });
        expect(frame).toHaveFocus();
        await fireEvent.keyDown(frame, { key: 'ArrowRight' });
        expect(viewerArrows).toHaveBeenCalledTimes(2);
      } finally {
        document.removeEventListener('keydown', viewerArrows);
      }
    });

    it('closes the settings menu on Escape before the viewer sees the key', async () => {
      const viewer = renderViewer(videoProps());
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      // the viewer closes on Escape from the page body (its Close action's shortcut)
      const closeViewer = vi.fn();
      document.body.addEventListener('keydown', closeViewer);
      try {
        await fireEvent.click(settingsButton());
        expect(viewer.getByRole('group', { name: 'frameleaf_video_playback_settings' })).toBeInTheDocument();
        await fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(viewer.queryByRole('group', { name: 'frameleaf_video_playback_settings' })).not.toBeInTheDocument();
        expect(settingsButton()).toHaveAttribute('aria-expanded', 'false');
        expect(closeViewer).not.toHaveBeenCalled();

        await fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(closeViewer).toHaveBeenCalledTimes(1);
      } finally {
        document.body.removeEventListener('keydown', closeViewer);
      }
    });

    describe('taps on the picture', () => {
      const tap = async (target: HTMLElement, clientX: number, pointerType = 'touch') => {
        await fireEvent.pointerDown(target, { pointerId: 1, pointerType, clientX, clientY: 100, button: 0 });
        await fireEvent.pointerUp(target, { pointerId: 1, pointerType, clientX, clientY: 100, button: 0 });
      };
      const setup = async () => {
        const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
        const pause = vi.mocked(HTMLMediaElement.prototype.pause);
        renderViewer(videoProps());
        await waitFor(() => expect(viewerVideo()).toBeTruthy());
        const video = await withLength(100, 30);
        const surface = document.querySelector<HTMLElement>('[data-video-surface]')!;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 200 }) as DOMRect;
        pause.mockClear();
        return { play, pause, video };
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 350));

      it('plays or pauses on a tap', async () => {
        const { play, video } = await setup();
        await tap(video, 150);
        await settle();
        expect(play).toHaveBeenCalledTimes(1);
        expect(video.currentTime).toBe(30);
        play.mockRestore();
      });

      it('skips 10 seconds on a double tap on the left or right third, without pausing', async () => {
        const { play, pause, video } = await setup();
        await tap(video, 280);
        await tap(video, 280);
        expect(video.currentTime).toBe(40);
        await settle();
        // taps that keep coming on one side keep skipping
        await tap(video, 20);
        await tap(video, 20);
        await tap(video, 20);
        expect(video.currentTime).toBe(20);
        await settle();
        expect(play).not.toHaveBeenCalled();
        expect(pause).not.toHaveBeenCalled();
        play.mockRestore();
      });

      it('skips on a double click and leaves the play state as it was', async () => {
        const { play, pause, video } = await setup();
        await tap(video, 20, 'mouse');
        expect(play).toHaveBeenCalledTimes(1);
        await tap(video, 20, 'mouse');
        expect(video.currentTime).toBe(20);
        // the first click played (in a real browser it would now be playing); the second put it back
        expect(play.mock.calls.length + pause.mock.calls.length).toBe(2);
        play.mockRestore();
      });

      it('ignores a press that moved: that is a swipe for the viewer', async () => {
        const { play, video } = await setup();
        await fireEvent.pointerDown(video, { pointerId: 1, pointerType: 'touch', clientX: 150, clientY: 100 });
        await fireEvent.pointerUp(video, { pointerId: 1, pointerType: 'touch', clientX: 60, clientY: 100 });
        await settle();
        expect(play).not.toHaveBeenCalled();
        play.mockRestore();
      });
    });

    // FL-2218 and design section 6: with no page full screen the button opens the system's player.
    it('names the system player where the page cannot go full screen, and gives a Locked video none', async () => {
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
      const onToggleFullscreen = vi.fn();
      const props = { ...videoProps(), onToggleFullscreen };
      const viewer = renderViewer(props);
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      await fireEvent.click(viewer.getByRole('button', { name: 'frameleaf_video_fullscreen_system' }));
      expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
      viewer.unmount();

      const locked = renderViewer({ ...props, asset: { ...props.asset, visibility: AssetVisibility.Locked } });
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      expect(locked.queryByRole('button', { name: 'frameleaf_video_fullscreen_system' })).not.toBeInTheDocument();
      expect(locked.queryByRole('button', { name: 'frameleaf_viewer_enter_fullscreen' })).not.toBeInTheDocument();
      Reflect.deleteProperty(document, 'fullscreenEnabled');
    });
  });

  describe('keyboard shortcut target guards', () => {
    it('does not hijack Space on focused buttons, checkboxes, switches, or sliders', async () => {
      const asset = assetFactory.build({
        type: AssetTypeEnum.Video,
        originalPath: '/upload/video.mp4',
        originalFileName: 'video.mp4',
        duration: 10_000,
      });
      renderViewer({
        asset,
        assetId: asset.id,
        loopVideo: false,
        cacheKey: null,
        playOriginalVideo: false,
        extendedControls: true,
      });
      await waitFor(() => expect(viewerVideo()).toBeTruthy());
      const video = viewerVideo()!;
      const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);
      const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});
      Object.defineProperty(video, 'paused', { value: true, configurable: true });

      const targets = [
        '<button type="button">Action</button>',
        '<input type="checkbox" />',
        '<div role="switch" tabindex="0"></div>',
        '<div role="slider" tabindex="0"></div>',
      ];
      for (const html of targets) {
        const host = document.createElement('div');
        host.innerHTML = html;
        const el = host.firstElementChild as HTMLElement;
        document.body.append(host);
        el.focus();
        const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        el.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        expect(playSpy).not.toHaveBeenCalled();
        expect(pauseSpy).not.toHaveBeenCalled();
        host.remove();
      }

      // Pressing Space on the document body still toggles playback.
      const bodyEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      document.body.dispatchEvent(bodyEvent);
      expect(bodyEvent.defaultPrevented).toBe(true);
      expect(playSpy).toHaveBeenCalledOnce();
    });
  });
});

const viewerVideo = () => document.querySelector('video');
