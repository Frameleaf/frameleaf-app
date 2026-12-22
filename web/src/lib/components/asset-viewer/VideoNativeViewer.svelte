<script lang="ts" module>
  import { placeNames } from '$lib/utils/place-names';
  import { SvelteSet } from 'svelte/reactivity';

  /**
   * FL-721 (spec §8.1): videos the server refused to stream over HLS (400 on the manifest, as it
   * answers for an encrypted Locked video). They play the video file directly from then on.
   */
  const hlsRefused = new SvelteSet<string>();
</script>

<script lang="ts">
  import { useViewerKeys } from '$lib/frameleaf/viewer/viewer-input.svelte';
  import {
    AssetMediaSize,
    AssetVisibility,
    getAssetEditKeyframes,
    getAssetEdits,
    getAssetFilmstrip,
    getVideoEditVersions,
    MediaKind,
    VideoUnderstandingState,
    type AssetFilmstripResponseDto,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, LoadingSpinner } from '@frameleaf/ui';
  import { mdiFastForward10, mdiRewind10, mdiTune } from '@mdi/js';
  import 'hls-video-element';
  import type HlsVideoElement from 'hls-video-element';
  import Hls, {
    AbrController,
    Events,
    type ErrorData,
    type FragLoadedData,
    type FragLoadingData,
    type HlsConfig,
  } from 'hls.js';
  import { onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { page } from '$app/state';
  import VideoControls, {
    type VideoFullscreenControl,
    type VideoQualityChoice,
    type VideoSourceChoice,
  } from '$lib/components/asset-viewer/VideoControls.svelte';
  import VideoRemoteViewer from '$lib/components/asset-viewer/VideoRemoteViewer.svelte';
  import VideoChapterLabel from '$lib/components/frameleaf/video-understanding/VideoChapterLabel.svelte';
  import VideoChapterSkip from '$lib/components/frameleaf/video-understanding/VideoChapterSkip.svelte';
  import VideoPeopleRow from '$lib/components/frameleaf/video-understanding/VideoPeopleRow.svelte';
  import VideoSeekMarks from '$lib/components/frameleaf/video-understanding/VideoSeekMarks.svelte';
  import VideoSpokenOverlay from '$lib/components/frameleaf/VideoSpokenOverlay.svelte';
  import { assetViewerFadeDuration } from '$lib/constants';
  import { enterSystemVideoFullscreen, requestFullscreen } from '$lib/frameleaf/fullscreen';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { hasMediaKind, slowMotionRateAt } from '$lib/frameleaf/media-kinds';
  import { bindMediaSession, MEDIA_SESSION_ARTIST } from '$lib/frameleaf/media-session';
  import { motionFade } from '$lib/frameleaf/motion';
  import { sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { filmstripFrameAt, tapZone, VideoTaps, type PreviewFrame, type TapZone } from '$lib/frameleaf/video-controls';
  import { isControlTarget, isDialogOpen, isTypingTarget } from '$lib/frameleaf/viewer-keys';
  import '$lib/frameleaf/tokens.css';
  import { describeVideoFailure, type VideoFailure } from '$lib/frameleaf/video-failure';
  import {
    fromKeyframe,
    mayStartAtKeyframe,
    partsForDuration,
    playedMs,
    playedParts,
    type PlayedPart,
  } from '$lib/frameleaf/video-played-time';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import {
    chapterAt,
    isRead,
    nextChapterStart,
    personKey,
    pollEvery,
    previousChapterStart,
    shownState,
    videoUnderstanding,
  } from '$lib/frameleaf/video-understanding.svelte';
  import { VIDEO_MAX_ZOOM, VIDEO_POINT_ZOOM, videoZoomAction } from '$lib/frameleaf/video-zoom';
  import { viewerSession } from '$lib/frameleaf/viewer/viewer-session.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { castManager } from '$lib/managers/cast-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { mediaCapabilitiesManager } from '$lib/managers/media-capabilities-manager.svelte';
  import { getAssetActions } from '$lib/services/asset.service';
  import { autoPlayVideo, loopVideo as loopVideoPreference, videoQuality } from '$lib/stores/preferences.store';
  import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import {
    getAssetFilmstripSpriteUrl,
    getAssetHlsSessionUrl,
    getAssetHlsUrl,
    getAssetMediaUrl,
    getAssetPlaybackUrl,
    getSharedLink,
    isEnabled,
  } from '$lib/utils';
  import { VIEWER_MOMENT_PARAMS } from '$lib/utils/navigation';
  import { PLAYER_FILMSTRIP } from '$lib/utils/scrub-previews';

  interface VideoViewerProps {
    asset: AssetResponseDto;
    assetId: string;
    loopVideo: boolean;
    cacheKey: string | null;
    playOriginalVideo: boolean;
    extendedControls?: boolean;
    onPreviousAsset?: () => void;
    onNextAsset?: () => void;
    onVideoEnded?: () => void;
    onVideoStarted?: () => void;
    onClose?: () => void;
    /** Switches an unplayable original back to the encoded rendition. */
    onPlayEncoded?: () => void;
    /** Enables pinch/wheel zoom & pan on flat videos. */
    zoomable?: boolean;
    /** The viewer's full screen; the player's own button asks for it (design section 6). */
    onToggleFullscreen?: () => void;
    /** The settings menu's Original / Optimised choice (it moved there from the viewer footer). */
    onPlayOriginalVideo?: (original: boolean) => void;
  }

  const {
    asset,
    assetId,
    loopVideo,
    cacheKey,
    playOriginalVideo,
    extendedControls = false,
    onPreviousAsset = () => {},
    onNextAsset = () => {},
    onVideoEnded = () => {},
    onVideoStarted = () => {},
    onClose = () => {},
    onPlayEncoded,
    zoomable = false,
    onToggleFullscreen,
    onPlayOriginalVideo,
  }: VideoViewerProps = $props();

  let videoPlayer = $state<HTMLVideoElement>();

  /**
   * FL-1284: a slow-motion clip plays as the camera app plays it, at real speed for the opening and
   * closing moments and slowed in between. Choosing a speed in the player hands control back to the
   * viewer for the rest of the clip.
   */
  const slowMotionFps = $derived(
    assetId === asset.id && hasMediaKind(asset, MediaKind.SlowMotion) ? (asset.exifInfo?.fps ?? null) : null,
  );
  $effect(() => {
    const player = videoPlayer;
    const fps = slowMotionFps;
    if (!player || !fps) {
      return;
    }
    let applied = player.playbackRate;
    let viewerChose = false;
    const follow = () => {
      if (viewerChose) {
        return;
      }
      const rate = slowMotionRateAt(player.currentTime, player.duration, fps);
      if (rate !== player.playbackRate) {
        applied = rate;
        player.playbackRate = rate;
      }
    };
    const onRateChange = () => {
      if (player.playbackRate !== applied) {
        viewerChose = true;
      }
    };
    player.addEventListener('timeupdate', follow);
    player.addEventListener('seeked', follow);
    player.addEventListener('ratechange', onRateChange);
    follow();
    return () => {
      player.removeEventListener('timeupdate', follow);
      player.removeEventListener('seeked', follow);
      player.removeEventListener('ratechange', onRateChange);
      if (!viewerChose) {
        player.playbackRate = 1;
      }
    };
  });
  let loadingMedia = $state(true);
  let metadataReady = $state(false);
  let metadataSource = $state('');
  let playbackFailed = $state(false);
  let playbackFailure = $state<VideoFailure>('load');
  let retryAttempt = $state(0);
  let playbackController: AbortController | undefined;

  // Encrypted Locked videos cannot stream via on-the-fly HLS; play the file directly.
  const directPlayOnly = $derived(
    hlsRefused.has(assetId) ||
      (assetId === asset.id && asset.visibility === AssetVisibility.Locked && Boolean(asset.lockedEncryption)),
  );
  const useHls = $derived(featureFlagsManager.value.realtimeTranscoding && !playOriginalVideo && !directPlayOnly);
  const resolvedMediaUrl = $derived.by(() => {
    if (useHls) {
      return getAssetHlsUrl(assetId);
    }
    if (playOriginalVideo) {
      return getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Original, cacheKey });
    }
    return getAssetPlaybackUrl({ id: assetId, cacheKey });
  });
  const posterImageUrl = $derived(getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey }));
  const shouldLoopMedia = $derived($loopVideoPreference && loopVideo);
  // FL-650: preview thumbnails on the seek bar, from the video's filmstrip (made ahead of time by the
  // server), read on the first pointer or focus on the seek bar. Without one it is a plain seek bar.
  // Keyed by the cache key too: an edit or re-encode changes the filmstrip version the sprite URL names.
  const scrubKey = $derived(`${assetId}:${cacheKey ?? ''}`);
  let scrubPreviews = $state.raw<{ key: string; filmstrip: AssetFilmstripResponseDto; sprite: string }>();
  let scrubRequestedFor: string | undefined;
  let destroyed = false;
  const scrubFilmstrip = $derived(scrubPreviews?.key === scrubKey ? scrubPreviews : undefined);
  const loadScrubPreviews = async () => {
    const key = scrubKey;
    const id = assetId;
    if (scrubRequestedFor === key) {
      return;
    }
    scrubRequestedFor = key;
    try {
      const filmstrip = await getAssetFilmstrip({ id, ...PLAYER_FILMSTRIP, ...authManager.params });
      if (destroyed || key !== scrubKey) {
        return; // the viewer moved on while the filmstrip was being read
      }
      const sprite = getAssetFilmstripSpriteUrl(id, { ...PLAYER_FILMSTRIP, version: filmstrip.version });
      scrubPreviews = { key, filmstrip, sprite };
      // fetch the sprite now, so the first preview is not an empty frame
      new Image().src = sprite;
    } catch {
      // no previews this time (the filmstrip is still being made, or the network failed): try again next time
      if (scrubRequestedFor === key) {
        scrubRequestedFor = undefined;
      }
    }
  };
  const frameAspectRatio = $derived(asset.width && asset.height ? `${asset.width} / ${asset.height}` : undefined);
  let playerMounted = $state(false);
  const assetActions = $derived(getAssetActions($t, asset));
  const canEditVideo = $derived(isEnabled(assetActions.Edit));
  const editVideoLabel = $derived($t('editor_video_edit'));

  interface ActiveHlsSession {
    assetId: string;
    id: string;
    url: string;
  }

  let currentHlsSession: ActiveHlsSession | undefined;
  let sessionRebuildCount = 0;

  const MAX_SESSION_REBUILDS = 1;
  const HLS_SESSION_PATTERN = /\/video\/stream\/([0-9a-f-]{36})\//;

  /**
   * Prevents mid-flight fragment aborts and one-segment emergency downgrades while a new quality
   * level's first media fragment is still cold-starting on the transcoder.
   */
  class StickySwitchAbrController extends AbrController {
    private pendingLevel = -1;

    protected override onFragLoading(_event: Events.FRAG_LOADING, data: FragLoadingData) {
      if (data.frag.sn === 'initSegment') {
        this.pendingLevel = data.frag.level;
      }
    }

    protected override onFragLoaded(event: Events.FRAG_LOADED, data: FragLoadedData) {
      if (data.frag.sn !== 'initSegment') {
        this.pendingLevel = -1;
      }
      super.onFragLoaded(event, data);
    }

    override get nextAutoLevel(): number {
      const candidate = super.nextAutoLevel;
      const committed = this.hls.levels[this.pendingLevel];
      if (committed && candidate < this.pendingLevel && committed.loadError === 0 && committed.fragmentError === 0) {
        return this.pendingLevel;
      }
      return candidate;
    }

    override set nextAutoLevel(level: number) {
      super.nextAutoLevel = level;
    }
  }

  const hlsPlayerConfig: Partial<HlsConfig> = {
    abrController: StickySwitchAbrController,
    highBufferWatchdogPeriod: 10,
    detectStallWithCurrentTimeMs: 10_000,
    maxBufferHole: 0.5,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 30_000,
        maxLoadTimeMs: 60_000,
        timeoutRetry: { maxNumRetry: 5, retryDelayMs: 100, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
      },
    },
    useMediaCapabilities: false,
    xhrSetup: (xhr: XMLHttpRequest, url: string) => {
      const signed = new URL(url, location.origin);
      for (const [param, value] of Object.entries(authManager.params)) {
        if (value) {
          signed.searchParams.set(param, value);
        }
      }
      xhr.open('GET', signed.href);
    },
  };

  interface VideoRenditionList {
    selectedIndex: number;
    getRenditionById(id: string): { width: number; height: number } | null;
  }

  const readRenditions = (element: HlsVideoElement) =>
    (element as unknown as { videoRenditions: VideoRenditionList }).videoRenditions;

  const shortDimension = (dims: { width: number; height: number }) => Math.min(dims.width, dims.height);

  const selectPinnedLevel = (levels: { width: number; height: number }[], preferred: 'auto' | number) => {
    if (typeof preferred !== 'number' || !Number.isFinite(preferred) || preferred <= 0 || levels.length === 0) {
      return undefined;
    }
    return Math.max(
      levels.findLastIndex((lvl) => shortDimension(lvl) <= preferred),
      0,
    );
  };

  /** The stream's renditions for the settings menu's Quality, once the ones this device plays are known. */
  let qualityLevels = $state.raw<{ index: number; label: string; short: number }[]>([]);
  let selectedQuality = $state(-1);

  const selectQuality = (index: number) => {
    if (!isHlsElement(videoPlayer)) {
      return;
    }
    // hls-video-element moves the stream to the picked rendition (`nextLevel`, routed to `currentLevel`)
    readRenditions(videoPlayer).selectedIndex = index;
    selectedQuality = index;
    const picked = qualityLevels.find((level) => level.index === index);
    videoQuality.set(picked ? picked.short : 'auto');
  };

  const cleanupHlsSession = () => {
    const session = currentHlsSession;
    if (!session) {
      return;
    }
    currentHlsSession = undefined;
    void fetch(session.url, { method: 'DELETE' }).catch(() =>
      console.warn('Failed to release HLS session', { assetId: session.assetId, id: session.id }),
    );
  };

  const isHlsElement = (element: HTMLVideoElement | undefined): element is HlsVideoElement =>
    element?.tagName === 'HLS-VIDEO';

  const attachHlsSession = (
    element: HlsVideoElement,
    targetAssetId: string,
    signal: AbortSignal,
    resumeAt?: number,
  ) => {
    const hls = element.api;
    if (!hls || signal.aborted) {
      return;
    }

    // Route rendition menu picks through currentLevel so switching avoids backwards transcode restarts.
    Object.defineProperty(hls, 'nextLevel', {
      configurable: true,
      get: () => hls.currentLevel,
      set: (level: number) => {
        hls.currentLevel = level;
      },
    });

    const authParams = { ...authManager.params };
    let detached = false;

    const handleManifestParsed = async () => {
      if (detached) {
        return;
      }
      hls.stopLoad();
      const sessionId = hls.levels[0]?.url[0]?.match(HLS_SESSION_PATTERN)?.[1];
      if (sessionId) {
        currentHlsSession = {
          assetId: targetAssetId,
          id: sessionId,
          url: getAssetHlsSessionUrl(targetAssetId, sessionId, authParams),
        };
      }

      const supported = await mediaCapabilitiesManager.efficientLevels(hls.levels);
      if (detached) {
        return;
      }
      for (let idx = hls.levels.length - 1; idx >= 0; idx--) {
        if (!supported.has(idx)) {
          hls.removeLevel(idx);
        }
      }

      const pinnedIdx = selectPinnedLevel(hls.levels, $videoQuality);
      qualityLevels = hls.levels.map((level, index) => {
        const short = shortDimension(level);
        return { index, short, label: `${short}p` };
      });
      selectedQuality = pinnedIdx ?? -1;
      if (pinnedIdx !== undefined) {
        readRenditions(element).selectedIndex = pinnedIdx;
        await Promise.resolve();
        if (detached) {
          return;
        }
        hls.startLevel = pinnedIdx;
      }

      hls.startLoad(resumeAt);
    };

    const handleFragmentLoaded = () => {
      sessionRebuildCount = 0;
    };

    const handleHlsError = (_event: Events.ERROR, data: ErrorData) => {
      if (detached) {
        return;
      }

      // Fatal 400 on manifest indicates server-refused HLS (e.g. encrypted Locked video); fall back directly.
      if (data.fatal && data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR && data.response?.code === 400) {
        detach();
        hlsRefused.add(targetAssetId);
        return;
      }

      // Expired server transcoding session yields fatal fragment 404; rebuild once from current playhead.
      const recoverableSessionExpiry =
        data.fatal &&
        data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR &&
        data.response?.code === 404 &&
        sessionRebuildCount++ < MAX_SESSION_REBUILDS;

      if (!recoverableSessionExpiry) {
        console.error('HLS error', JSON.stringify(data));
        if (data.fatal) {
          handlePlaybackError();
        }
        return;
      }

      console.warn('Error loading segment, starting new session');
      detach();
      cleanupHlsSession();
      const resumePosition = element.currentTime;
      element.load();
      queueMicrotask(() => attachHlsSession(element, targetAssetId, signal, resumePosition));
    };

    const detach = () => {
      detached = true;
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      hls.off(Hls.Events.MANIFEST_PARSED, handleManifestParsed);
      hls.off(Hls.Events.FRAG_LOADED, handleFragmentLoaded);
      hls.off(Hls.Events.ERROR, handleHlsError);
      hls.stopLoad();
      signal.removeEventListener('abort', detach);
    };

    signal.addEventListener('abort', detach, { once: true });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    hls.on(Hls.Events.MANIFEST_PARSED, handleManifestParsed);
    hls.on(Hls.Events.FRAG_LOADED, handleFragmentLoaded);
    hls.on(Hls.Events.ERROR, handleHlsError);
  };

  onMount(() => {
    playerMounted = true;
  });

  // FL-31: the library session's open video resumes where it was left, in any layout and after a
  // reload (prototype `MediaViewer` `initialTime`). It runs before the moment request below, so a
  // moment chosen in the moments panel or in moment search still wins.
  $effect(() => {
    if (!metadataReady || !videoPlayer) {
      return;
    }
    const player = videoPlayer;
    const id = assetId;
    untrack(() => {
      if (videoSeek.pending?.assetId === id) {
        return;
      }
      const seconds = librarySession.playheadFor(id, player.duration);
      if (seconds) {
        player.currentTime = seconds;
      }
    });
  });

  // FL-2192: chapters, people and moments are timed on the original, so an edited file needs the trim and speeds it
  // was made with. Live streaming (HLS) plays the original.
  const playsEditedFile = $derived(
    extendedControls &&
      assetId === asset.id &&
      asset.isEdited &&
      !playOriginalVideo &&
      !useHls &&
      authManager.authenticated &&
      !authManager.isSharedLink,
  );
  const editedKey = $derived(`${assetId}:${cacheKey ?? ''}`);
  /** How the edited file may be laid out; none when its edits could not be read. */
  let editedLayouts = $state.raw<{ key: string; layouts: PlayedPart[][] }>();
  $effect(() => {
    if (!playsEditedFile) {
      return;
    }
    const id = assetId;
    const key = editedKey;
    let stale = false;
    const read = async () => {
      const current = (await getVideoEditVersions({ id })).find(({ isCurrent }) => isCurrent);
      if (!current) {
        return [];
      }
      let parts = playedParts(current.edits);
      if (parts.at(-1)?.endMs === Infinity) {
        const { originalVideo } = await getAssetEdits({ id });
        parts = playedParts(current.edits, originalVideo?.durationMs);
      }
      return mayStartAtKeyframe(current.edits)
        ? [parts, fromKeyframe(parts, (await getAssetEditKeyframes({ id })).keyframesMs)]
        : [parts];
    };
    void read()
      .catch(() => [])
      .then((layouts) => {
        if (!stale) {
          editedLayouts = { key, layouts };
        }
      });
    return () => {
      stale = true;
    };
  });
  /** The parts of the original the edited file plays; null when they cannot be told, undefined until known. */
  const editedParts = $derived(
    playsEditedFile && editedLayouts?.key === editedKey && metadataReady && videoPlayer
      ? partsForDuration(editedLayouts.layouts, videoPlayer.duration * 1000)
      : undefined,
  );
  $effect.pre(() => (playsEditedFile ? videoUnderstanding.playEdited(assetId, editedParts ?? null) : undefined));

  // FL-59: a moment chosen in the moments panel or in moment search starts the video there.
  $effect(() => {
    if (
      !metadataReady ||
      !videoPlayer ||
      videoSeek.pending?.assetId !== assetId ||
      (playsEditedFile && editedParts === undefined) ||
      (videoSeek.pending.original && (!playOriginalVideo || metadataSource !== resolvedMediaUrl))
    ) {
      return;
    }
    const taken = videoSeek.take(assetId);
    if (taken !== null && editedParts === null) {
      // where the edited file plays it cannot be told, so the original plays it
      videoSeek.request(assetId, taken * 1000, true);
      return;
    }
    if (taken !== null) {
      const seconds = editedParts ? playedMs(editedParts, taken * 1000) / 1000 : taken;
      videoPlayer.currentTime = Number.isFinite(videoPlayer.duration)
        ? Math.min(seconds, videoPlayer.duration)
        : seconds;
    }
  });

  $effect(() => {
    void retryAttempt;
    const player = videoPlayer;
    const mediaUrl = resolvedMediaUrl;
    const currentId = assetId;
    const controller = new AbortController();

    playbackController = controller;
    qualityLevels = [];
    selectedQuality = -1;
    metadataReady = false;
    playbackFailed = false;
    loadingMedia = true;

    if (player && mediaUrl) {
      sessionRebuildCount = 0;

      if (isHlsElement(player)) {
        player.config = hlsPlayerConfig;
        if (player.getAttribute('src') === mediaUrl) {
          player.load();
        } else {
          player.src = mediaUrl;
        }
        queueMicrotask(() => attachHlsSession(player, currentId, controller.signal));
      } else {
        player.load();
      }
    }

    return () => {
      controller.abort();
      if (player && player.readyState >= 1) {
        librarySession.recordPlayhead(currentId, player.ended ? 0 : player.currentTime);
      }
      player?.pause();
      if (isHlsElement(player)) {
        player.src = '';
      }
      cleanupHlsSession();
    };
  });

  const handlePlaybackError = (event?: Event) => {
    if (event && event.currentTarget !== videoPlayer) {
      return;
    }
    const player = event?.currentTarget as HTMLVideoElement | undefined;
    const originalMime = playOriginalVideo && assetId === asset.id ? asset.originalMimeType : undefined;
    playbackFailure = describeVideoFailure(
      player?.error,
      originalMime && player ? player.canPlayType(originalMime) : 'maybe',
    );
    playbackFailed = true;
    loadingMedia = false;
    videoPlayer?.pause();
    skipStalledSlide();
    if (isHlsElement(videoPlayer)) {
      videoPlayer.api?.stopLoad();
    }
  };

  $effect(() => {
    const handlePageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) {
        cleanupHlsSession();
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  });

  // FL-36 (MediaViewer.jsx:886-923): media keys and the lock screen control the open video. A
  // running slideshow owns the session itself (SlideshowBar), so this steps aside then.
  const { slideshowState } = slideshowStore;
  $effect(() => {
    const player = videoPlayer;
    if (!player || !extendedControls || $slideshowState !== SlideshowState.None) {
      return;
    }
    return bindMediaSession({
      // a Locked video never reaches the lock screen or the OS media controls
      locked: asset.visibility === AssetVisibility.Locked,
      title: asset.originalFileName,
      artist: MEDIA_SESSION_ARTIST,
      album: placeNames(asset.exifInfo).city ?? undefined,
      artwork: getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey }),
      controls: {
        play: () => void player.play().catch(() => {}),
        pause: () => player.pause(),
        previous: onPreviousAsset,
        next: onNextAsset,
      },
    });
  });

  // FL-36 (MediaViewer.jsx:422-460, 898-903): pausing or resuming a slideshow (its button, Space
  // or the media keys) pauses or resumes the video on screen, and so does opening and closing the
  // slideshow settings, which hold the slideshow without pausing it.
  const { settingsOpen: slideshowSettingsOpen } = slideshowStore;
  const slideshowHeld = (state: SlideshowState, settingsOpen: boolean) =>
    state === SlideshowState.PauseSlideshow || (state === SlideshowState.PlaySlideshow && settingsOpen);
  let previousHeld = untrack(() => slideshowHeld($slideshowState, $slideshowSettingsOpen));
  $effect(() => {
    const held = slideshowHeld($slideshowState, $slideshowSettingsOpen);
    const resumable = $slideshowState === SlideshowState.PlaySlideshow;
    const player = videoPlayer;
    untrack(() => {
      const wasHeld = previousHeld;
      previousHeld = held;
      if (!player || held === wasHeld) {
        return;
      }
      if (held) {
        player.pause();
      } else if (resumable) {
        // a resume the browser refuses would leave the slideshow waiting on this video for good
        player.play().catch(() => skipStalledSlide());
      }
    });
  });

  $effect(() => () => {
    destroyed = true;
    clearTimeout(skipTimer);
    if (videoPlayer) {
      videoPlayer.src = '';
    }
    if (zoomable) {
      assetViewerManager.resetZoomState();
    }
  });

  const slideshowPlaying = () => $slideshowState === SlideshowState.PlaySlideshow && !$slideshowSettingsOpen;
  const SKIP_STALLED_SLIDE_MS = 3000;
  let skipTimer: ReturnType<typeof setTimeout> | undefined;
  const skipStalledSlide = () => {
    if (!slideshowPlaying()) {
      return;
    }
    clearTimeout(skipTimer);
    const stalledId = assetId;
    skipTimer = setTimeout(() => {
      if (
        !destroyed &&
        assetId === stalledId &&
        slideshowPlaying() &&
        !videoPlayer?.ended &&
        (playbackFailed || videoPlayer?.paused)
      ) {
        onVideoEnded();
      }
    }, SKIP_STALLED_SLIDE_MS);
  };

  const fallbackToMutedAutoplay = async (media: HTMLVideoElement) => {
    if (media.muted) {
      skipStalledSlide();
      return;
    }
    try {
      media.muted = true;
      await handleMediaCanPlay(media);
    } catch {
      // Muted autoplay also rejected by browser policy.
    }
  };

  const handleMediaCanPlay = async (media: HTMLVideoElement) => {
    if (playbackFailed || media !== videoPlayer) {
      return;
    }
    const signal = playbackController?.signal;
    try {
      if (!media.paused || slideshowPlaying()) {
        await media.play();
        if (!signal?.aborted && media === videoPlayer && !playbackFailed) {
          clearTimeout(skipTimer);
          onVideoStarted();
        }
      }
    } catch (error) {
      if (!signal?.aborted && error instanceof DOMException && error.name === 'NotAllowedError') {
        await fallbackToMutedAutoplay(media);
        return;
      }
    } finally {
      if (!signal?.aborted && media === videoPlayer) {
        loadingMedia = false;
      }
    }
  };

  // FL-801: every video opens at fit, and a zoomed picture returns to fit when navigating away.
  let zoomedAssetId: string | undefined;
  $effect.pre(() => {
    const id = assetId;
    if (id !== zoomedAssetId) {
      zoomedAssetId = id;
      untrack(() => zoomable && assetViewerManager.resetZoomState());
    }
  });
  const canZoom = $derived(zoomable && !castManager.isCasting);
  let couldZoom = false;
  $effect(() => {
    const now = canZoom;
    if (couldZoom && !now) {
      untrack(() => assetViewerManager.resetZoomState());
    }
    couldZoom = now;
  });
  const zoomBy = (factor: number) =>
    assetViewerManager.animatedZoom(Math.min(VIDEO_MAX_ZOOM, Math.max(1, assetViewerManager.zoom * factor)));
  const toggleZoom = () => assetViewerManager.animatedZoom(assetViewerManager.zoom > 1 ? 1 : VIDEO_POINT_ZOOM);

  const openVideoEditor = () => {
    videoPlayer?.pause();
    assetActions.Edit.onAction(assetActions.Edit);
  };

  $effect(() => {
    if (assetViewerManager.isFaceEditMode) {
      videoPlayer?.pause();
    }
  });

  /*
   * FL-1051 / FL-1054 (prototype `VideoControls.jsx` hooks): chapters on the seek bar, previous and
   * next chapter, the playing chapter's name, and the people in the video. Only the open video in
   * the viewer; a video with no chapters keeps the bar exactly as it was.
   */
  const readsVideo = $derived(
    featureFlagsManager.value.videoUnderstanding &&
      extendedControls &&
      assetId === asset.id &&
      authManager.authenticated &&
      !authManager.isSharedLink,
  );
  $effect(() => {
    if (readsVideo) {
      void videoUnderstanding.load(assetId);
    }
  });
  const understood = $derived(readsVideo ? videoUnderstanding.entry(assetId)?.data : undefined);
  const understoodRead = $derived(!!understood && isRead(understood));
  const chapters = $derived(understood && understoodRead ? understood.chapters : []);
  const videoPeople = $derived(understood && understoodRead ? understood.people : []);
  const stillReading = $derived(!!understood && shownState(understood) === VideoUnderstandingState.Reading);
  const chosenPerson = $derived(
    videoPeople.find((person) => personKey(person) === videoUnderstanding.chosenIn(assetId)) ?? null,
  );
  let timeMs = $state(0);
  const playingChapter = $derived(chapterAt(chapters, timeMs));
  $effect(() => {
    void assetId;
    const player = videoPlayer;
    if (!player) {
      timeMs = 0;
      return;
    }
    const follow = () => {
      const nextMs = Number.isFinite(player.currentTime) ? player.currentTime * 1000 : 0;
      timeMs = nextMs;
      if (readsVideo) {
        videoUnderstanding.timeMs = nextMs;
      }
    };
    player.addEventListener('timeupdate', follow);
    player.addEventListener('seeked', follow);
    follow();
    return () => {
      player.removeEventListener('timeupdate', follow);
      player.removeEventListener('seeked', follow);
    };
  });
  const seekTo = (ms: number) => {
    if (!videoPlayer) {
      return;
    }
    const seconds = ms / 1000;
    const clampedSeconds = Number.isFinite(videoPlayer.duration) ? Math.min(seconds, videoPlayer.duration) : seconds;
    videoPlayer.currentTime = clampedSeconds;
    timeMs = clampedSeconds * 1000;
    if (readsVideo) {
      videoUnderstanding.timeMs = timeMs;
    }
  };
  $effect(() => (readsVideo ? videoUnderstanding.bindPlayer(assetId, seekTo) : undefined));
  // While the video waits to be read or is being read, what is found keeps arriving.
  const pollMs = $derived(understood ? pollEvery(understood) : null);
  $effect(() => {
    if (!readsVideo || !pollMs) {
      return;
    }
    const id = assetId;
    const timer = setInterval(() => void videoUnderstanding.load(id, true), pollMs);
    return () => clearInterval(timer);
  });
  // Opened from a result: the address carries the time and the chosen person (`?t=100&person=<id>`).
  let momentReadFor: string | undefined;
  $effect(() => {
    if (!extendedControls || assetId !== asset.id || momentReadFor === assetId) {
      return;
    }
    const id = assetId;
    momentReadFor = id;
    untrack(() => {
      const params = page.url.searchParams;
      const seconds = Number(params.get(VIEWER_MOMENT_PARAMS.time) ?? NaN);
      if (Number.isFinite(seconds) && seconds >= 0 && videoSeek.pending?.assetId !== id) {
        videoSeek.request(id, seconds * 1000);
      }
      const person = params.get(VIEWER_MOMENT_PARAMS.person);
      if (person) {
        videoUnderstanding.choose(id, person);
      }
    });
  });
  /** The seek bar's preview at a time: the filmstrip's frame there and the chapter it is in. */
  const previewAt = (seconds: number): { frame?: PreviewFrame; chapter?: string } => ({
    frame: scrubFilmstrip ? filmstripFrameAt(scrubFilmstrip.filmstrip, scrubFilmstrip.sprite, seconds) : undefined,
    chapter: chapters.length > 0 ? chapterAt(chapters, seconds * 1000)?.title : undefined,
  });
  const stepChapter = (direction: 'previous' | 'next') => {
    const target = direction === 'next' ? nextChapterStart(chapters, timeMs) : previousChapterStart(chapters, timeMs);
    if (target !== null) {
      seekTo(target);
    }
  };
  const openChapters = () => assetViewerManager.focusDetailField('chapters');

  // Emit immediate timeupdate during HLS scrubbing so the playhead display tracks the drag.
  const syncTimeOnSeek = (event: Event) => {
    event.currentTarget?.dispatchEvent(new Event('timeupdate'));
  };

  const handleLoadedMetadata = () => {
    metadataSource = resolvedMediaUrl;
    metadataReady = true;
  };

  const handleSpaceShortcut = (event: KeyboardEvent) => {
    if (isControlTarget(event.target) || isDialogOpen()) {
      return;
    }
    event.preventDefault();
    if ($slideshowState !== SlideshowState.None) {
      $slideshowState =
        $slideshowState === SlideshowState.PlaySlideshow ? SlideshowState.PauseSlideshow : SlideshowState.PlaySlideshow;
      return;
    }
    return videoPlayer?.paused ? videoPlayer.play() : videoPlayer?.pause();
  };

  const stepOrNudgeBackward = (event: KeyboardEvent) => {
    if (isTypingTarget(event.target) || isDialogOpen()) {
      return;
    }
    event.preventDefault();
    if (chapters.length > 0) {
      return stepChapter('previous');
    }
    if (videoPlayer) {
      videoPlayer.currentTime = Math.max(videoPlayer.currentTime - 0.4, 0);
    }
  };

  const stepOrNudgeForward = (event: KeyboardEvent) => {
    if (isTypingTarget(event.target) || isDialogOpen()) {
      return;
    }
    event.preventDefault();
    if (chapters.length > 0) {
      return stepChapter('next');
    }
    if (videoPlayer) {
      videoPlayer.currentTime = Math.min(videoPlayer.currentTime + 0.4, videoPlayer.duration);
    }
  };

  /*
   * The player's own picture (design section 4): a tap plays or pauses, and a double tap on the left
   * or right third skips 10 seconds. The viewer leaves a tap on the video to the player
   * (`isVideoSurface`); a swipe or a drag down from the picture stays the viewer's.
   */
  let frameElement = $state<HTMLElement>();
  let skipFlash = $state<{ zone: TapZone; key: number }>();
  let skipFlashTimer: ReturnType<typeof setTimeout> | undefined;
  const togglePlayback = () => {
    if (!videoPlayer) {
      return;
    }
    if (videoPlayer.paused) {
      void videoPlayer.play()?.catch(() => {});
    } else {
      videoPlayer.pause();
    }
  };
  const skipBy = (seconds: number) => {
    if (!videoPlayer) {
      return;
    }
    const end = Number.isFinite(videoPlayer.duration) ? videoPlayer.duration : Infinity;
    videoPlayer.currentTime = Math.min(Math.max(videoPlayer.currentTime + seconds, 0), end);
    clearTimeout(skipFlashTimer);
    skipFlash = { zone: seconds < 0 ? 'back' : 'forward', key: (skipFlash?.key ?? 0) + 1 };
    skipFlashTimer = setTimeout(() => (skipFlash = undefined), 650);
  };
  const taps = new VideoTaps({ toggle: togglePlayback, skip: skipBy });
  $effect(() => () => {
    taps.destroy();
    clearTimeout(skipFlashTimer);
  });
  $effect(() => {
    void resolvedMediaUrl;
    untrack(() => {
      taps.destroy();
      clearTimeout(skipFlashTimer);
      skipFlash = undefined;
    });
  });
  const isPicture = (event: Event) => event.target === frameElement || event.target === videoPlayer;
  const pressOf = (event: PointerEvent) => ({
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    clientX: event.clientX,
    clientY: event.clientY,
    timeStamp: event.timeStamp,
  });
  const onPicturePointerDown = (event: PointerEvent) => {
    if (event.button > 0 || !isPicture(event)) {
      return;
    }
    taps.down(pressOf(event));
  };
  const onPicturePointerUp = (event: PointerEvent) => {
    if (!frameElement) {
      return;
    }
    taps.up(pressOf(event), {
      zone: tapZone(event.clientX, frameElement.getBoundingClientRect()),
      canSkip: assetViewerManager.zoom <= 1,
      middleDouble: canZoom,
    });
  };

  /* The settings menu (mock `VideoControls.jsx` `extended`): speed, the stream's quality, and the
     Original / Optimised source that the viewer footer used to carry. */
  let settingsOpen = $state(false);
  /** The error notice sits above the controls, never over Play. */
  let controlsHeight = $state(0);
  const sharedLink = getSharedLink();
  // FL-630: without a playback copy the server plays the original, unless real-time playback makes one
  const hasPlaybackCopy = $derived(asset.playbackCopy !== false || featureFlagsManager.value.realtimeTranscoding);
  const sourceChoice = $derived<VideoSourceChoice | null>(
    extendedControls && onPlayOriginalVideo && (!sharedLink || sendCopyPermitted(sharedLink))
      ? { original: playOriginalVideo, canOptimise: hasPlaybackCopy, onchange: onPlayOriginalVideo }
      : null,
  );
  const qualityChoice = $derived<VideoQualityChoice | null>(
    useHls && qualityLevels.length > 1
      ? { levels: qualityLevels, selected: selectedQuality, onselect: selectQuality }
      : null,
  );

  /*
   * Full screen (design section 6): the viewer's own, so the Frameleaf controls stay. Where the page
   * cannot go full screen the button hands the video to the system's player (FL-2218), which a
   * Locked video must never reach, so a Locked video has no button there.
   */
  let playerElement = $state<HTMLElement>();
  const toggleOwnFullscreen = () => {
    if (!playerElement) {
      return;
    }
    if (!viewerSession.canFullscreen) {
      enterSystemVideoFullscreen(playerElement);
      return;
    }
    requestFullscreen(playerElement).catch((error: unknown) => console.warn('The browser refused full screen', error));
  };
  const fullscreenControl = $derived.by<VideoFullscreenControl | null>(() => {
    if (!extendedControls) {
      return null;
    }
    const pageCan = viewerSession.canFullscreen;
    const active = viewerSession.isFullscreen;
    if (!pageCan && !active && asset.visibility === AssetVisibility.Locked) {
      return null;
    }
    const label = active
      ? $t('frameleaf_viewer_exit_fullscreen')
      : pageCan
        ? $t('frameleaf_viewer_enter_fullscreen')
        : $t('frameleaf_video_fullscreen_system');
    return { label, active, ontoggle: onToggleFullscreen ?? toggleOwnFullscreen };
  });

  const videoShortcuts = $derived([
    { shortcut: { key: ' ' }, onShortcut: handleSpaceShortcut, preventDefault: false },
    { shortcut: { shift: true, key: 'ArrowLeft' }, onShortcut: stepOrNudgeBackward, preventDefault: false },
    { shortcut: { shift: true, key: 'ArrowRight' }, onShortcut: stepOrNudgeForward, preventDefault: false },
    ...(canZoom
      ? [
          { shortcut: { key: 'z' }, onShortcut: toggleZoom, preventDefault: true },
          { shortcut: { key: '=' }, onShortcut: () => zoomBy(1.25), preventDefault: true },
          { shortcut: { key: '+' }, onShortcut: () => zoomBy(1.25), preventDefault: true },
          { shortcut: { key: '+', shift: true }, onShortcut: () => zoomBy(1.25), preventDefault: true },
          { shortcut: { key: '-' }, onShortcut: () => zoomBy(1 / 1.25), preventDefault: true },
        ]
      : []),
  ]);
  useViewerKeys('video', () => videoShortcuts);
</script>

{#if playerMounted}
  <div
    bind:this={playerElement}
    transition:motionFade={{ duration: assetViewerFadeDuration }}
    class="fl-video-player relative flex size-full place-content-center place-items-center select-none"
  >
    {#if castManager.isCasting}
      <div class="h-full place-content-center place-items-center">
        <VideoRemoteViewer
          poster={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Preview, cacheKey })}
          assetFileUrl={resolvedMediaUrl}
          {onVideoStarted}
          {onVideoEnded}
        />
      </div>
    {:else}
      <!-- The video's own box: zoom moves the picture inside it, and a tap on it plays or pauses. -->
      <div
        bind:this={frameElement}
        class="fl-video-frame relative h-full max-w-full overflow-hidden"
        class:w-full={!frameAspectRatio}
        style:aspect-ratio={frameAspectRatio}
        data-video-surface
        role="presentation"
        onpointerdown={onPicturePointerDown}
        onpointerup={onPicturePointerUp}
        onpointercancel={() => taps.cancel()}
        use:videoZoomAction={{ target: videoPlayer, enabled: canZoom, sideSkips: true }}
      >
        {#if useHls}
          <hls-video
            bind:this={videoPlayer}
            loop={shouldLoopMedia}
            autoplay={$autoPlayVideo}
            disablePictureInPicture
            playsinline
            class="block size-full object-contain"
            poster={posterImageUrl}
            oncanplay={(event: Event) => handleMediaCanPlay(event.currentTarget as HTMLVideoElement)}
            onerror={handlePlaybackError}
            onloadedmetadata={handleLoadedMetadata}
            onended={onVideoEnded}
            onseeking={syncTimeOnSeek}
            onclose={onClose}
          ></hls-video>
        {:else}
          <!-- Library videos come without caption files; the player shows any it is given. -->
          <!-- svelte-ignore a11y_media_has_caption -->
          <video
            bind:this={videoPlayer}
            src={resolvedMediaUrl}
            loop={shouldLoopMedia}
            autoplay={$autoPlayVideo}
            disablePictureInPicture
            playsinline
            class="block size-full object-contain"
            poster={posterImageUrl}
            oncanplay={(event) => handleMediaCanPlay(event.currentTarget)}
            onerror={handlePlaybackError}
            onloadedmetadata={handleLoadedMetadata}
            onended={onVideoEnded}
            onseeking={syncTimeOnSeek}
            onclose={onClose}
          ></video>
        {/if}
        {#if skipFlash}
          {#key skipFlash.key}
            <div class="skip-flash {skipFlash.zone}" aria-hidden="true">
              <Icon icon={skipFlash.zone === 'back' ? mdiRewind10 : mdiFastForward10} size="36" aria-hidden />
            </div>
          {/key}
        {/if}
      </div>

      {#if videoPlayer}
        <div class="fl-video-controls-layer" bind:clientHeight={controlsHeight}>
          <VideoControls
            video={videoPlayer}
            fallbackDuration={(asset.duration ?? 0) / 1000}
            streamed={useHls}
            extended={extendedControls}
            {previewAt}
            onscrubapproach={() => void loadScrubPreviews()}
            source={sourceChoice}
            quality={qualityChoice}
            fullscreen={fullscreenControl}
            seekRaised={Boolean(chosenPerson)}
            bind:menuOpen={settingsOpen}
          >
            {#snippet strip()}
              <VideoSpokenOverlay
                slot="strip"
                assetId={asset.id}
                currentTime={timeMs / 1000}
                onSeek={(seconds) => {
                  seekTo(seconds * 1000);
                }}
              />
            {/snippet}
            {#snippet seekMarks()}
              {#if understood && understoodRead}
                <VideoSeekMarks
                  durationMs={understood.durationMs || (asset.duration ?? 0)}
                  {chapters}
                  readUpToMs={stillReading ? (understood.readUpToMs ?? 0) : null}
                  chosen={chosenPerson}
                />
              {/if}
            {/snippet}
            {#snippet belowSeek()}
              {#if chapters.length > 0}
                <div class="chapter-row">
                  <VideoChapterSkip direction="previous" {chapters} {timeMs} onseek={seekTo} />
                  <VideoChapterLabel chapter={playingChapter} onopen={openChapters} />
                  <VideoChapterSkip direction="next" {chapters} {timeMs} onseek={seekTo} />
                </div>
                <span class="sr-only" aria-live="polite">
                  {playingChapter ? $t('frameleaf_video_chapter_now', { values: { title: playingChapter.title } }) : ''}
                </span>
              {/if}
            {/snippet}
            {#snippet afterPlay()}
              {#if chapters.length > 0}
                <span class="chapter-inline">
                  <VideoChapterSkip direction="previous" {chapters} {timeMs} onseek={seekTo} />
                  <VideoChapterSkip direction="next" {chapters} {timeMs} onseek={seekTo} />
                </span>
              {/if}
            {/snippet}
            {#snippet afterTime()}
              {#if chapters.length > 0}
                <span class="chapter-inline">
                  <VideoChapterLabel chapter={playingChapter} onopen={openChapters} />
                </span>
              {/if}
            {/snippet}
            {#snippet beforeMute()}
              {#if videoPeople.length > 0}
                <VideoPeopleRow
                  {assetId}
                  people={videoPeople}
                  {timeMs}
                  canEdit={authManager.authenticated && asset.ownerId === authManager.user.id}
                  onseek={seekTo}
                />
              {/if}
              <VideoSpokenOverlay
                slot="toggle"
                assetId={asset.id}
                onSeek={(seconds) => {
                  if (videoPlayer) {
                    videoPlayer.currentTime = seconds;
                  }
                }}
              />
            {/snippet}
            {#snippet beforeSettings()}
              {#if extendedControls && canEditVideo}
                <button
                  type="button"
                  class="video-editor-button"
                  aria-label={editVideoLabel}
                  title={editVideoLabel}
                  onclick={openVideoEditor}
                >
                  <Icon icon={mdiTune} size="20" aria-hidden />
                </button>
              {/if}
            {/snippet}
          </VideoControls>
        </div>
      {/if}

      {#if playbackFailed}
        <div
          class="frameleaf playback-error"
          data-theme="dark"
          role="alert"
          style:bottom={controlsHeight > 0 ? `${controlsHeight + 8}px` : undefined}
        >
          {#if playbackFailure === 'format'}
            <span>{$t('frameleaf_viewer_video_format_unsupported')}</span>
          {:else if playbackFailure === 'decode'}
            <span>{$t('frameleaf_viewer_video_decode_failed')}</span>
          {:else}
            <span>{$t('errors.failed_to_load_asset')}</span>
          {/if}
          {#if playOriginalVideo && onPlayEncoded && playbackFailure !== 'load'}
            <button type="button" class="playback-retry" onclick={onPlayEncoded}>
              {$t('frameleaf_viewer_play_encoded')}
            </button>
          {:else}
            <button type="button" class="playback-retry" onclick={() => retryAttempt++}>
              {$t('retry')}
            </button>
          {/if}
        </div>
      {:else if loadingMedia}
        <div role="status" aria-label={$t('loading')} class="absolute flex place-content-center place-items-center">
          <LoadingSpinner />
        </div>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .playback-error {
    position: absolute;
    bottom: 70px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 12;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    max-width: min(650px, calc(100% - 36px));
    padding: var(--fl-space-2) var(--fl-space-2) var(--fl-space-2) var(--fl-space-4);
    background: color-mix(in srgb, var(--fl-warning) 18%, var(--fl-viewer-panel));
    color: var(--fl-viewer-text);
    border: 1px solid color-mix(in srgb, var(--fl-warning) 45%, transparent);
    border-radius: var(--fl-radius-card);
    font-size: var(--fl-font-small);
    box-shadow: var(--fl-shadow-2);
  }

  .playback-retry {
    flex-shrink: 0;
    min-width: 38px;
    height: 38px;
    padding: var(--fl-space-2);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-viewer-text);
    cursor: pointer;
    font: inherit;
  }

  .playback-retry:hover {
    background: color-mix(in srgb, var(--fl-viewer-text) 7%, transparent);
  }

  .playback-retry:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: var(--fl-focus-offset);
  }

  /* The controls run along the player's bottom edge, over the picture (mock `.vc-bar`). They sit above
     anything else drawn at the viewer's bottom corner (FL-2243: the reactions pill once covered Play). */
  .fl-video-controls-layer {
    position: absolute;
    inset: auto 0 0;
    z-index: 11;
    pointer-events: none;
  }

  .fl-video-frame {
    touch-action: manipulation;
  }

  /* A double tap's skip, on the side it skips toward. */
  .skip-flash {
    position: absolute;
    top: 50%;
    display: grid;
    place-items: center;
    width: 72px;
    height: 72px;
    margin-top: -36px; /* fl-tokens-allow: half the circle, to centre it */
    border-radius: 50%;
    background: rgb(0 0 0 / 45%);
    color: var(--fl-viewer-text);
    pointer-events: none;
    animation: skip-flash 650ms var(--fl-ease) forwards;
  }

  .skip-flash.back {
    left: 12%;
  }

  .skip-flash.forward {
    right: 12%;
  }

  @keyframes skip-flash {
    0% {
      opacity: 0;
      transform: scale(0.85);
    }
    20% {
      opacity: 1;
      transform: scale(1);
    }
    100% {
      opacity: 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .skip-flash {
      animation: none;
    }
  }

  .chapter-inline {
    display: contents;
  }

  .chapter-row {
    display: none;
  }

  @media (max-width: 700px) {
    .chapter-inline {
      display: none;
    }

    .chapter-row {
      display: flex;
      align-items: center;
      gap: var(--fl-space-2);
      width: 100%;
      margin-top: var(--fl-space-2);
    }
  }

  .video-editor-button {
    display: grid;
    flex: none;
    place-items: center;
    width: 36px;
    height: 36px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }

  .video-editor-button:hover {
    background: rgb(255 255 255 / 15%);
  }

  .video-editor-button:focus-visible {
    outline: 2px solid var(--fl-viewer-text);
    outline-offset: var(--fl-space-half);
  }

  @media (pointer: coarse) {
    .video-editor-button {
      width: var(--fl-control-height);
      height: var(--fl-control-height);
    }
  }
</style>
