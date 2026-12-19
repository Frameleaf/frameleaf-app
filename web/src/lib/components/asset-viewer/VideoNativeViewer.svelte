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
  import { page } from '$app/state';
  import VideoRemoteViewer from '$lib/components/asset-viewer/VideoRemoteViewer.svelte';
  import VideoChapterLabel from '$lib/components/frameleaf/video-understanding/VideoChapterLabel.svelte';
  import VideoChapterSkip from '$lib/components/frameleaf/video-understanding/VideoChapterSkip.svelte';
  import VideoPeopleRow from '$lib/components/frameleaf/video-understanding/VideoPeopleRow.svelte';
  import VideoSeekMarks from '$lib/components/frameleaf/video-understanding/VideoSeekMarks.svelte';
  import {
    chapterAt,
    chaptersToVtt,
    isRead,
    nextChapterStart,
    personKey,
    pollEvery,
    previousChapterStart,
    shownState,
    videoUnderstanding,
  } from '$lib/frameleaf/video-understanding.svelte';
  import { VIEWER_MOMENT_PARAMS } from '$lib/utils/navigation';
  import VideoSpokenOverlay from '$lib/components/frameleaf/VideoSpokenOverlay.svelte';
  import { assetViewerFadeDuration } from '$lib/constants';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { bindMediaSession, MEDIA_SESSION_ARTIST } from '$lib/frameleaf/media-session';
  import {
    fromKeyframe,
    mayStartAtKeyframe,
    partsForDuration,
    playedMs,
    playedParts,
    type PlayedPart,
  } from '$lib/frameleaf/video-played-time';
  import { describeVideoFailure, type VideoFailure } from '$lib/frameleaf/video-failure';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import { VIDEO_MAX_ZOOM, VIDEO_POINT_ZOOM, videoZoomAction } from '$lib/frameleaf/video-zoom';
  import '$lib/frameleaf/tokens.css';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { castManager } from '$lib/managers/cast-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { mediaCapabilitiesManager } from '$lib/managers/media-capabilities-manager.svelte';
  import { getAssetActions } from '$lib/services/asset.service';
  import { autoPlayVideo, lang, loopVideo as loopVideoPreference, videoQuality } from '$lib/stores/preferences.store';
  import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import {
    getAssetHlsSessionUrl,
    getAssetHlsUrl,
    getAssetMediaUrl,
    getAssetFilmstripSpriteUrl,
    getAssetPlaybackUrl,
    isEnabled,
  } from '$lib/utils';
  import { filmstripToVtt, PLAYER_FILMSTRIP } from '$lib/utils/scrub-previews';
  import {
    AssetMediaSize,
    AssetVisibility,
    getAssetEditKeyframes,
    getAssetEdits,
    getAssetFilmstrip,
    getVideoEditVersions,
    MediaKind,
    VideoUnderstandingState,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, LoadingSpinner, shortcuts } from '@frameleaf/ui';
  import {
    mdiCheck,
    mdiChevronLeft,
    mdiChevronRight,
    mdiFullscreen,
    mdiFullscreenExit,
    mdiPause,
    mdiPlay,
    mdiTune,
    mdiVolumeHigh,
    mdiVolumeLow,
    mdiVolumeMedium,
    mdiVolumeMute,
  } from '@mdi/js';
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
  import 'media-chrome/media-control-bar';
  import 'media-chrome/media-controller';
  import 'media-chrome/media-fullscreen-button';
  import 'media-chrome/media-mute-button';
  import 'media-chrome/media-play-button';
  import 'media-chrome/media-playback-rate-button';
  import 'media-chrome/media-time-display';
  import 'media-chrome/media-volume-range';
  import 'media-chrome/menu/media-playback-rate-menu';
  import 'media-chrome/menu/media-rendition-menu';
  import 'media-chrome/menu/media-settings-menu';
  import 'media-chrome/menu/media-settings-menu-button';
  import 'media-chrome/menu/media-settings-menu-item';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { useSwipe, type SwipeCustomEvent } from 'svelte-gestures';
  import { t } from 'svelte-i18n';
  import { motionFade } from '$lib/frameleaf/motion';
  import { hasMediaKind, slowMotionRateAt } from '$lib/frameleaf/media-kinds';
  import './frameleaf-time-range';

  interface Props {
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
    /** Switches an original that cannot play to the encoded rendition (FL-35). */
    onPlayEncoded?: () => void;
    /** FL-801: the picture zooms and pans (the open video in the viewer, not a 360 video or a cast). */
    zoomable?: boolean;
  }

  let {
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
  }: Props = $props();

  let videoPlayer: HTMLVideoElement | undefined = $state();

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
  let isLoading = $state(true);
  let hasLoadedMetadata = $state(false);
  let metadataSource = $state('');
  let playbackFailed = $state(false);
  let playbackFailure = $state<VideoFailure>('load');
  let retryCount = $state(0);
  let playbackController: AbortController | undefined;
  // FL-721: an encrypted Locked video is never transcoded on the fly (HLS writes segments to disk);
  // a partner's copy says so on the asset, and the owner's own is learnt from the server's refusal.
  const directPlayOnly = $derived(
    hlsRefused.has(assetId) ||
      (assetId === asset.id && asset.visibility === AssetVisibility.Locked && !!asset.lockedEncryption),
  );
  const useHls = $derived(featureFlagsManager.value.realtimeTranscoding && !playOriginalVideo && !directPlayOnly);
  let assetFileUrl = $derived.by(() => {
    if (useHls) {
      return getAssetHlsUrl(assetId);
    }

    if (playOriginalVideo) {
      return getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Original, cacheKey });
    }

    return getAssetPlaybackUrl({ id: assetId, cacheKey });
  });
  // FL-650: preview thumbnails on the seek bar, from the video's filmstrip (made ahead of time by the
  // server), read on the first pointer or focus on the seek bar. Without one it is a plain seek bar.
  // Keyed by the cache key too: an edit or re-encode changes the filmstrip version the sprite URL names.
  const scrubKey = $derived(`${assetId}:${cacheKey ?? ''}`);
  let scrubPreviews = $state<{ key: string; url: string }>();
  let scrubRequestedFor: string | undefined;
  let destroyed = false;
  const scrubTrackUrl = $derived(scrubPreviews?.key === scrubKey ? scrubPreviews.url : undefined);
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
      // the track is a blob URL, so the sprite URL in its cues must be absolute
      const sprite = new URL(
        getAssetFilmstripSpriteUrl(id, { ...PLAYER_FILMSTRIP, version: filmstrip.version }),
        location.href,
      ).href;
      const url = URL.createObjectURL(new Blob([filmstripToVtt(filmstrip, sprite)], { type: 'text/vtt' }));
      scrubPreviews = { key, url };
    } catch {
      // no previews this time (the filmstrip is still being made, or the network failed): try again next time
      if (scrubRequestedFor === key) {
        scrubRequestedFor = undefined;
      }
    }
  };
  $effect(() => {
    const url = scrubPreviews?.url;
    return () => {
      if (url) {
        URL.revokeObjectURL(url);
      }
    };
  });
  // media-chrome gives the seek bar its slider semantics; this only listens for someone reaching it
  const onScrubApproach = (range: HTMLElement) => {
    const approach = () => void loadScrubPreviews();
    range.addEventListener('pointerenter', approach);
    range.addEventListener('focusin', approach);
    return {
      destroy() {
        range.removeEventListener('pointerenter', approach);
        range.removeEventListener('focusin', approach);
      },
    };
  };
  // a metadata track added after the video loaded starts disabled; hidden loads its cues
  const showTrack = (track: HTMLTrackElement) => {
    track.track.mode = 'hidden';
  };
  const aspectRatio = $derived(asset.width && asset.height ? `${asset.width} / ${asset.height}` : undefined);
  let showVideo = $state(false);
  let hasFocused = $state(false);
  const Actions = $derived(getAssetActions($t, asset));
  const canEditVideo = $derived(isEnabled(Actions.Edit));
  const editVideoLabel = $derived($t('editor_video_edit'));
  let activeSession: { assetId: string; id: string; url: string } | undefined;
  let rebuildCount = 0;

  const MAX_REBUILDS = 1;
  const SESSION_ID_REGEX = /\/video\/stream\/([0-9a-f-]{36})\//;

  // hls.js can abandon fetching an in-flight fragment if it thinks it'll take too long, in which case
  // it emergency switches to a different variant. This extends the delay even further due to
  // cold starting another transcode, so let the fragment finish and have steady ABR decide the next level.
  //
  // It can also emergency switch between fragments: while a switch's first segment is still loading,
  // it can run out of buffer and drop to a lower level for just one segment before continuing at the switched quality.
  // This can cause multiple redundant transcoding restarts when it occurs.
  // Hold the committed level until its first fragment lands, then resume normal ABR.
  class NoAbandonAbrController extends AbrController {
    private switchTarget = -1;

    protected override onFragLoading(_event: Events.FRAG_LOADING, data: FragLoadingData) {
      if (data.frag.sn === 'initSegment') {
        this.switchTarget = data.frag.level;
      }
    }

    protected override onFragLoaded(event: Events.FRAG_LOADED, data: FragLoadedData) {
      if (data.frag.sn !== 'initSegment') {
        this.switchTarget = -1;
      }
      super.onFragLoaded(event, data);
    }

    override get nextAutoLevel(): number {
      const level = super.nextAutoLevel;
      const target = this.hls.levels[this.switchTarget];
      // Hold the committed level, but only while hls.js still considers it healthy.
      if (target && level < this.switchTarget && target.loadError === 0 && target.fragmentError === 0) {
        return this.switchTarget;
      }
      return level;
    }

    override set nextAutoLevel(level: number) {
      super.nextAutoLevel = level;
    }
  }

  const hlsConfig: Partial<HlsConfig> = {
    abrController: NoAbandonAbrController,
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
      const authenticatedUrl = new URL(url, location.origin);
      for (const [key, value] of Object.entries(authManager.params)) {
        if (value) {
          authenticatedUrl.searchParams.set(key, value as string);
        }
      }
      xhr.open('GET', authenticatedUrl.href);
    },
  };

  // hls-video-element exposes media-tracks' rendition list, but its types don't declare it.
  type RenditionList = {
    selectedIndex: number;
    getRenditionById(id: string): { width: number; height: number } | null;
  };
  const getRenditions = (el: HlsVideoElement) => (el as unknown as { videoRenditions: RenditionList }).videoRenditions;

  const shortSide = (level: { width: number; height: number }) => Math.min(level.width, level.height);

  // The highest level at or under the pinned short side, else the lowest; undefined when on auto.
  const pickPinnedLevel = (levels: { width: number; height: number }[], quality: 'auto' | number) => {
    // A corrupt stored value would otherwise pin everything to the lowest level.
    if (typeof quality !== 'number' || !Number.isFinite(quality) || quality <= 0 || levels.length === 0) {
      return;
    }
    const index = levels.findLastIndex((level) => shortSide(level) <= quality);
    return Math.max(index, 0);
  };

  // Remember only the viewer's own pick from the quality menu, not hls-video-element's
  // error downgrades, which also move the selected rendition. The menu sends "auto" for Auto.
  const onRenditionRequest = (event: Event) => {
    const rendition = isHlsElement(videoPlayer)
      ? getRenditions(videoPlayer).getRenditionById((event as CustomEvent<string>).detail)
      : null;
    videoQuality.set(rendition ? shortSide(rendition) : 'auto');
  };

  const releaseSession = () => {
    const session = activeSession;
    if (!session) {
      return;
    }
    activeSession = undefined;
    void fetch(session.url, { method: 'DELETE' }).catch(() =>
      console.warn('Failed to release HLS session', { assetId: session.assetId, id: session.id }),
    );
  };

  const isHlsElement = (el: HTMLVideoElement | undefined): el is HlsVideoElement => {
    return el?.tagName === 'HLS-VIDEO';
  };

  const wireHlsListeners = (el: HlsVideoElement, assetId: string, signal: AbortSignal, resumeTime?: number) => {
    const api = el.api;
    if (!api || signal.aborted) {
      return;
    }

    // This is a hack to make the rendition menu use `api.currentLevel` instead of `api.nextLevel`.
    // `api.nextLevel` makes the player request the next segment followed by the current segment.
    // That backward request causes the server to restart transcoding for no reason.
    Object.defineProperty(api, 'nextLevel', {
      configurable: true,
      get: () => api.currentLevel,
      set: (level: number) => {
        api.currentLevel = level;
      },
    });

    const sessionParams = { ...authManager.params };
    let disposed = false;
    const onManifestParsed = async () => {
      if (disposed) {
        return;
      }
      // Defer hls.js's first fragment load until we filter out suboptimal variants
      api.stopLoad();
      const id = api.levels[0]?.url[0]?.match(SESSION_ID_REGEX)?.[1];
      if (id) {
        activeSession = { assetId, id, url: getAssetHlsSessionUrl(assetId, id, sessionParams) };
      }

      const keep = await mediaCapabilitiesManager.efficientLevels(api.levels);
      if (disposed) {
        return;
      }
      for (let i = api.levels.length - 1; i >= 0; i--) {
        if (!keep.has(i)) {
          api.removeLevel(i);
        }
      }

      const pinned = pickPinnedLevel(api.levels, $videoQuality);
      if (pinned !== undefined) {
        // Selecting the rendition keeps the quality menu in sync; its change event pins hls.js to
        // the level. Let that event land while loading is still stopped so nothing gets flushed.
        getRenditions(el).selectedIndex = pinned;
        await Promise.resolve();
        if (disposed) {
          return;
        }
        api.startLevel = pinned;
      }

      api.startLoad(resumeTime);
    };

    const onFragmentLoaded = () => (rebuildCount = 0);
    const onError = (_: Events.ERROR, data: ErrorData) => {
      if (disposed) {
        return;
      }
      // FL-721: the server plays this video only as a file (an encrypted Locked video); switch to it.
      // ponytail: any fatal 400 on the manifest falls back to direct play, not only an encrypted video,
      // and `hlsRefused` keeps it for the whole session (even if encryption is turned off later). That is
      // deliberate: direct play always works, and asking HLS again per open would 400 every time.
      if (data.fatal && data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR && data.response?.code === 400) {
        dispose();
        hlsRefused.add(assetId);
        return;
      }
      // 404 on a fragment can mean the server-side session has expired. Refetch
      // master for a new session, but give up if it still 404s.
      if (
        !data.fatal ||
        data.details !== Hls.ErrorDetails.FRAG_LOAD_ERROR ||
        data.response?.code !== 404 ||
        rebuildCount++ >= MAX_REBUILDS
      ) {
        console.error('HLS error', JSON.stringify(data));
        if (data.fatal) {
          handlePlaybackError();
        }
        return;
      }
      console.warn('Error loading segment, starting new session');
      dispose();
      releaseSession();
      resumeTime = el.currentTime;
      el.load();
      // wireHlsListeners must run after el.api is repopulated.
      queueMicrotask(() => wireHlsListeners(el, assetId, signal, resumeTime));
    };
    const dispose = () => {
      disposed = true;
      // off only compares callback identity; it never invokes the async listener.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      api.off(Hls.Events.MANIFEST_PARSED, onManifestParsed);
      api.off(Hls.Events.FRAG_LOADED, onFragmentLoaded);
      api.off(Hls.Events.ERROR, onError);
      api.stopLoad();
      signal.removeEventListener('abort', dispose);
    };
    signal.addEventListener('abort', dispose, { once: true });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    api.on(Hls.Events.MANIFEST_PARSED, onManifestParsed);
    api.on(Hls.Events.FRAG_LOADED, onFragmentLoaded);
    api.on(Hls.Events.ERROR, onError);
  };

  onMount(() => {
    showVideo = true;
  });

  // FL-31: the library session's open video resumes where it was left, in any layout and after a
  // reload (prototype `MediaViewer` `initialTime`). It runs before the moment request below, so a
  // moment chosen in the moments panel or in moment search still wins.
  $effect(() => {
    if (!hasLoadedMetadata || !videoPlayer) {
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
    playsEditedFile && editedLayouts?.key === editedKey && hasLoadedMetadata && videoPlayer
      ? partsForDuration(editedLayouts.layouts, videoPlayer.duration * 1000)
      : undefined,
  );
  $effect.pre(() => (playsEditedFile ? videoUnderstanding.playEdited(assetId, editedParts ?? null) : undefined));

  // FL-59: a moment chosen in the moments panel or in moment search starts the video there.
  $effect(() => {
    if (
      !hasLoadedMetadata ||
      !videoPlayer ||
      videoSeek.pending?.assetId !== assetId ||
      (playsEditedFile && editedParts === undefined) ||
      (videoSeek.pending.original && (!playOriginalVideo || metadataSource !== assetFileUrl))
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
    // Retry reloads the selected source without changing its mode or URL.
    void retryCount;
    const el = videoPlayer;
    const url = assetFileUrl;
    const id = assetId;
    const controller = new AbortController();
    playbackController = controller;
    hasLoadedMetadata = false;
    playbackFailed = false;
    isLoading = true;
    if (el && url) {
      hasFocused = false;
      rebuildCount = 0;
      if (isHlsElement(el)) {
        el.config = hlsConfig;
        if (el.getAttribute('src') === url) {
          el.load();
        } else {
          el.src = url;
        }
        queueMicrotask(() => wireHlsListeners(el, id, controller.signal));
      } else {
        el.load();
      }
    }
    return () => {
      controller.abort();
      // FL-31: leave the playhead with the library session. A video that never loaded says nothing,
      // and one that finished starts again from the beginning next time.
      if (el && el.readyState >= 1 /* HAVE_METADATA */) {
        librarySession.recordPlayhead(id, el.ended ? 0 : el.currentTime);
      }
      el?.pause();
      if (isHlsElement(el)) {
        el.src = '';
      }
      releaseSession();
    };
  });

  const handlePlaybackError = (event?: Event) => {
    if (event && event.currentTarget !== videoPlayer) {
      return;
    }
    // The original's type is only known for the asset's own file, not a Live Photo's clip.
    const player = event?.currentTarget as HTMLVideoElement | undefined;
    const originalType = playOriginalVideo && assetId === asset.id ? asset.originalMimeType : undefined;
    playbackFailure = describeVideoFailure(
      player?.error,
      originalType && player ? player.canPlayType(originalType) : 'maybe',
    );
    playbackFailed = true;
    isLoading = false;
    videoPlayer?.pause();
    skipStalledSlide();
    if (isHlsElement(videoPlayer)) {
      videoPlayer.api?.stopLoad();
    }
  };

  const onPagehide = (event: PageTransitionEvent) => {
    if (!event.persisted) {
      releaseSession();
    }
  };

  $effect(() => {
    window.addEventListener('pagehide', onPagehide);
    return () => window.removeEventListener('pagehide', onPagehide);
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

  onDestroy(() => {
    destroyed = true;
    clearTimeout(skipTimer);
    if (videoPlayer) {
      videoPlayer.src = '';
    }
  });

  /*
   * FL-1833: a video slide moves the slideshow on only when it ends. While a slideshow plays, the
   * video is started here whatever the autoplay preference; when the browser refuses even a muted
   * start (an iPad in Low Power Mode) or the video fails, the slideshow skips it after a short pause
   * instead of waiting for an end that never comes.
   */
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
      // an ended video has already moved the slideshow on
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

  const handleCanPlay = async (video: HTMLVideoElement) => {
    if (playbackFailed || video !== videoPlayer) {
      return;
    }
    const signal = playbackController?.signal;
    try {
      if (!video.paused || slideshowPlaying()) {
        await video.play();
        if (!signal?.aborted && video === videoPlayer && !playbackFailed) {
          clearTimeout(skipTimer);
          onVideoStarted();
        }
      }
    } catch (error) {
      if (!signal?.aborted && error instanceof DOMException && error.name === 'NotAllowedError') {
        await tryForceMutedPlay(video);
        return;
      }

      // auto-play failed
    } finally {
      if (!signal?.aborted && video === videoPlayer) {
        isLoading = false;
      }
    }
  };

  const tryForceMutedPlay = async (video: HTMLVideoElement) => {
    if (video.muted) {
      skipStalledSlide();
      return;
    }

    try {
      video.muted = true;
      await handleCanPlay(video);
    } catch {
      // muted auto-play failed
    }
  };

  // FL-801: every video opens at fit, and a zoomed picture is left at fit when the viewer moves on.
  let zoomedAssetId: string | undefined;
  $effect.pre(() => {
    const id = assetId;
    if (id !== zoomedAssetId) {
      zoomedAssetId = id;
      untrack(() => zoomable && assetViewerManager.resetZoomState());
    }
  });
  onDestroy(() => {
    if (zoomable) {
      assetViewerManager.resetZoomState();
    }
  });
  const canZoom = $derived(zoomable && !castManager.isCasting);
  // Casting (or anything else that ends zoom) takes the local player away before its frame can return to
  // fit, so the shared zoom is reset here: a zoom left above 1 would block swipes and drag-to-close.
  let couldZoom = false;
  $effect(() => {
    const now = canZoom;
    if (couldZoom && !now) {
      untrack(() => assetViewerManager.resetZoomState());
    }
    couldZoom = now;
  });
  // The keyboard steps of the photo viewer (PhotoViewer.svelte); 0 returns to fit (RatingAction).
  const zoomBy = (factor: number) =>
    assetViewerManager.animatedZoom(Math.min(VIDEO_MAX_ZOOM, Math.max(1, assetViewerManager.zoom * factor)));
  const toggleZoom = () => assetViewerManager.animatedZoom(assetViewerManager.zoom > 1 ? 1 : VIDEO_POINT_ZOOM);

  const onSwipe = (event: SwipeCustomEvent) => {
    // A drag on a zoomed picture moves it, never to the next item.
    if (assetViewerManager.zoom > 1) {
      return;
    }
    if (event.detail.direction === 'left') {
      onNextAsset();
    } else if (event.detail.direction === 'right') {
      onPreviousAsset();
    }
  };

  const openVideoEditor = () => {
    videoPlayer?.pause();
    Actions.Edit.onAction(Actions.Edit);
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
    const player = videoPlayer;
    if (!player || !readsVideo) {
      return;
    }
    const follow = () => {
      timeMs = player.currentTime * 1000;
      videoUnderstanding.timeMs = timeMs;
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
    videoPlayer.currentTime = Number.isFinite(videoPlayer.duration) ? Math.min(seconds, videoPlayer.duration) : seconds;
    timeMs = ms;
    videoUnderstanding.timeMs = ms;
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
  // The chapter titles as a chapters track: media-chrome shows the title over the seek-bar thumbnail.
  const chaptersTrackUrl = $derived(
    chapters.length > 0 ? URL.createObjectURL(new Blob([chaptersToVtt(chapters)], { type: 'text/vtt' })) : undefined,
  );
  $effect(() => {
    const url = chaptersTrackUrl;
    return () => {
      if (url) {
        URL.revokeObjectURL(url);
      }
    };
  });
  const stepChapter = (direction: 'previous' | 'next') => {
    const target = direction === 'next' ? nextChapterStart(chapters, timeMs) : previousChapterStart(chapters, timeMs);
    if (target !== null) {
      seekTo(target);
    }
  };
  const openChapters = () => assetViewerManager.focusDetailField('chapters');

  // The time is only refreshed on HLS fragment decode by default,
  // so manually emit events on seek to update it immediately.
  const onSeeking = (event: Event) => event.currentTarget?.dispatchEvent(new Event('timeupdate'));
</script>

<svelte:body
  use:shortcuts={[
    {
      shortcut: { key: ' ' },
      // FL-1833: in a slideshow Space plays and pauses the slideshow (the held effect above pauses and
      // resumes the video with it); pausing only the video left the slideshow waiting for an end
      // that never came, with the footer still showing Pause.
      onShortcut: () => {
        if ($slideshowState !== SlideshowState.None) {
          $slideshowState =
            $slideshowState === SlideshowState.PlaySlideshow
              ? SlideshowState.PauseSlideshow
              : SlideshowState.PlaySlideshow;
          return;
        }
        return videoPlayer?.paused ? videoPlayer?.play() : videoPlayer?.pause();
      },
    },
    // FL-1051: with chapters, Shift + ← and Shift + → move between them (owner decision 9).
    {
      shortcut: { shift: true, key: 'ArrowLeft' },
      onShortcut: () => {
        if (chapters.length > 0) {
          return stepChapter('previous');
        }
        return videoPlayer ? (videoPlayer.currentTime = Math.max(videoPlayer.currentTime - 0.4, 0)) : undefined;
      },
    },
    {
      shortcut: { shift: true, key: 'ArrowRight' },
      onShortcut: () => {
        if (chapters.length > 0) {
          return stepChapter('next');
        }
        return videoPlayer
          ? (videoPlayer.currentTime = Math.min(videoPlayer.currentTime + 0.4, videoPlayer.duration))
          : undefined;
      },
    },
    ...(canZoom
      ? [
          { shortcut: { key: 'z' }, onShortcut: toggleZoom, preventDefault: true },
          { shortcut: { key: '=' }, onShortcut: () => zoomBy(1.25), preventDefault: true },
          { shortcut: { key: '+' }, onShortcut: () => zoomBy(1.25), preventDefault: true },
          { shortcut: { key: '+', shift: true }, onShortcut: () => zoomBy(1.25), preventDefault: true },
          { shortcut: { key: '-' }, onShortcut: () => zoomBy(1 / 1.25), preventDefault: true },
        ]
      : []),
  ]}
/>

{#if showVideo}
  <div
    transition:motionFade={{ duration: assetViewerFadeDuration }}
    class="flex h-full place-content-center place-items-center select-none"
  >
    {#if castManager.isCasting}
      <div class="h-full place-content-center place-items-center">
        <VideoRemoteViewer
          poster={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Preview, cacheKey })}
          {onVideoStarted}
          {onVideoEnded}
          {assetFileUrl}
        />
      </div>
    {:else}
      <!-- dir=ltr based on https://github.com/videojs/video.js/issues/949 -->
      <media-controller
        dir="ltr"
        lang={$lang}
        nohotkeys
        class="dark h-full max-w-full"
        style:aspect-ratio={aspectRatio}
        defaultduration={asset.duration! / 1000}
        onmediarenditionrequest={onRenditionRequest}
        use:videoZoomAction={{ target: videoPlayer, enabled: canZoom }}
      >
        {#if useHls}
          <hls-video
            bind:this={videoPlayer}
            slot="media"
            loop={$loopVideoPreference && loopVideo}
            autoplay={$autoPlayVideo}
            disablePictureInPicture
            playsinline
            {...useSwipe(onSwipe)}
            class="h-full object-contain"
            oncanplay={(e: Event) => handleCanPlay(e.currentTarget as HTMLVideoElement)}
            onerror={handlePlaybackError}
            onloadedmetadata={() => {
              metadataSource = assetFileUrl;
              hasLoadedMetadata = true;
            }}
            onended={onVideoEnded}
            onseeking={onSeeking}
            onplaying={(e: Event) => {
              if (hasFocused) {
                return;
              }

              (e.currentTarget as HTMLElement).focus();
              hasFocused = true;
            }}
            onclose={onClose}
            poster={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey })}
          >
            {#if scrubTrackUrl}
              <track kind="metadata" label="thumbnails" default src={scrubTrackUrl} use:showTrack />
            {/if}
            {#if chaptersTrackUrl}
              <track kind="chapters" default src={chaptersTrackUrl} use:showTrack />
            {/if}
          </hls-video>
        {:else}
          <video
            bind:this={videoPlayer}
            slot="media"
            src={assetFileUrl}
            loop={$loopVideoPreference && loopVideo}
            autoplay={$autoPlayVideo}
            disablePictureInPicture
            playsinline
            {...useSwipe(onSwipe)}
            class="h-full object-contain"
            oncanplay={(e) => handleCanPlay(e.currentTarget)}
            onerror={handlePlaybackError}
            onloadedmetadata={() => {
              metadataSource = assetFileUrl;
              hasLoadedMetadata = true;
            }}
            onended={onVideoEnded}
            onseeking={onSeeking}
            onplaying={(e) => {
              if (hasFocused) {
                return;
              }

              e.currentTarget.focus();
              hasFocused = true;
            }}
            onclose={onClose}
            poster={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey })}
          >
            {#if scrubTrackUrl}
              <track kind="metadata" label="thumbnails" default src={scrubTrackUrl} use:showTrack />
            {/if}
            {#if chaptersTrackUrl}
              <track kind="chapters" default src={chaptersTrackUrl} use:showTrack />
            {/if}
          </video>
        {/if}

        {#if extendedControls}
          <media-settings-menu hidden anchor="auto" class="min-w-3xs rounded-xl border border-light-300 shadow-sm">
            <Icon slot="checked-indicator" icon={mdiCheck} class="m-2" />
            <media-settings-menu-item class="mx-1 rounded-lg p-1 ps-2">
              {$t('media_chrome.playback_rate')}
              <Icon slot="suffix" icon={mdiChevronRight} class="m-2" />
              <media-playback-rate-menu slot="submenu" hidden rates="0.5 1 1.5 2">
                <Icon slot="back-icon" icon={mdiChevronLeft} class="m-2" />
                <span slot="title">{$t('media_chrome.playback_rate')}</span>
              </media-playback-rate-menu>
            </media-settings-menu-item>
            {#if useHls}
              <media-settings-menu-item class="mx-1 rounded-lg p-1 ps-2">
                {$t('video_quality')}
                <Icon slot="suffix" icon={mdiChevronRight} class="m-2" />
                <media-rendition-menu slot="submenu" hidden>
                  <Icon slot="back-icon" icon={mdiChevronLeft} class="m-2" />
                  <span slot="title">{$t('video_quality')}</span>
                </media-rendition-menu>
              </media-settings-menu-item>
            {/if}
          </media-settings-menu>
        {/if}

        <div class="flex min-h-32 w-full flex-col justify-end bg-linear-to-b to-black/80 px-4 pt-6">
          <VideoSpokenOverlay
            slot="strip"
            assetId={asset.id}
            currentTime={videoPlayer?.currentTime ?? 0}
            onSeek={(seconds) => {
              if (videoPlayer) {
                videoPlayer.currentTime = seconds;
              }
            }}
          />
          <!-- Prototype `VideoControls`: the thin scrubber above the Play and time row.
               FL-650: a file played directly scrubs as you drag; a realtime stream seeks on release -->
          <div class="seek" class:has-person={!!chosenPerson}>
            <frameleaf-time-range
              live={!useHls || undefined}
              use:onScrubApproach
              class="h-6 w-full rounded-lg px-2 outline-none"
            >
              {#if chapters.length > 0}
                <!-- FL-1051: the chapter's title above the thumbnail, the time under it -->
                <media-preview-chapter-display slot="preview"></media-preview-chapter-display>
                <media-preview-thumbnail slot="preview"></media-preview-thumbnail>
                <media-preview-time-display slot="preview"></media-preview-time-display>
              {/if}
            </frameleaf-time-range>
            {#if understood && understoodRead}
              <VideoSeekMarks
                durationMs={understood.durationMs || (asset.duration ?? 0)}
                {chapters}
                readUpToMs={stillReading ? (understood.readUpToMs ?? 0) : null}
                chosen={chosenPerson}
              />
            {/if}
          </div>
          {#if chapters.length > 0}
            <!-- Phones: one more row, previous chapter, the chapter's name, next chapter. -->
            <div class="chapter-row">
              <VideoChapterSkip direction="previous" {chapters} {timeMs} onseek={seekTo} />
              <VideoChapterLabel chapter={playingChapter} onopen={openChapters} />
              <VideoChapterSkip direction="next" {chapters} {timeMs} onseek={seekTo} />
            </div>
            <span class="sr-only" aria-live="polite">
              {playingChapter ? $t('frameleaf_video_chapter_now', { values: { title: playingChapter.title } }) : ''}
            </span>
          {/if}
          <media-control-bar part="bottom" class="mb-2 flex h-10 w-full items-center gap-2">
            <media-play-button class="shrink-0 rounded-full p-2 outline-none">
              <Icon slot="play" icon={mdiPlay} />
              <Icon slot="pause" icon={mdiPause} />
            </media-play-button>
            {#if chapters.length > 0}
              <span class="chapter-inline">
                <VideoChapterSkip direction="previous" {chapters} {timeMs} onseek={seekTo} />
                <VideoChapterSkip direction="next" {chapters} {timeMs} onseek={seekTo} />
              </span>
            {/if}
            <media-time-display showduration class="rounded-lg p-2 outline-none"></media-time-display>
            {#if chapters.length > 0}
              <span class="chapter-inline">
                <VideoChapterLabel chapter={playingChapter} onopen={openChapters} />
              </span>
            {/if}

            <span class="grow"></span>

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

            <div
              class="volume-wrapper shrink-0 rounded-full bg-light-100/0 transition-colors duration-400 hover:bg-light-100"
            >
              <media-volume-range class="h-full bg-none outline-none"></media-volume-range>
              <media-mute-button class="bg-none p-2 outline-none">
                <Icon slot="off" icon={mdiVolumeMute} />
                <Icon slot="low" icon={mdiVolumeLow} />
                <Icon slot="medium" icon={mdiVolumeMedium} />
                <Icon slot="high" icon={mdiVolumeHigh} />
              </media-mute-button>
            </div>

            {#if extendedControls}
              {#if canEditVideo}
                <button
                  type="button"
                  class="video-editor-button shrink-0 rounded-full p-2 outline-none"
                  aria-label={editVideoLabel}
                  title={editVideoLabel}
                  onclick={openVideoEditor}
                >
                  <Icon icon={mdiTune} />
                </button>
              {/if}
              <media-fullscreen-button class="shrink-0 rounded-full p-2 outline-none">
                <Icon slot="enter" icon={mdiFullscreen} />
                <Icon slot="exit" icon={mdiFullscreenExit} />
              </media-fullscreen-button>
              <media-settings-menu-button class="shrink-0 rounded-full p-2 outline-none"></media-settings-menu-button>
            {/if}
          </media-control-bar>
        </div>
      </media-controller>

      {#if playbackFailed}
        <div class="frameleaf playback-error" data-theme="dark" role="alert">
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
            <button type="button" class="playback-retry" onclick={() => retryCount++}>
              {$t('retry')}
            </button>
          {/if}
        </div>
      {:else if isLoading}
        <div role="status" aria-label={$t('loading')} class="absolute flex place-content-center place-items-center">
          <LoadingSpinner />
        </div>
      {/if}
    {/if}
  </div>
{/if}

<style>
  /* MediaViewer.jsx / media-viewer.css: the prototype's viewer message bar. */
  .playback-error {
    position: absolute;
    bottom: 70px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 7;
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

  media-controller {
    --media-control-background: none;
    --media-control-hover-background: var(--immich-ui-light-100);
    --media-focus-box-shadow: 0 0 0 2px var(--immich-ui-dark);
    --media-font-family: var(--font-sans);
    --media-font-size: var(--text-base);
    --media-font-weight: var(--font-weight-medium);
    --media-menu-border-radius: var(--radius-xl);
    --media-menu-gap: var(--spacing);
    --media-menu-item-hover-background: var(--immich-ui-light-200);
    --media-menu-item-icon-height: 1em;
    --media-menu-item-indicator-height: 1em;
    --media-primary-color: var(--immich-ui-dark);
    --media-time-range-buffered-color: var(--immich-ui-dark-400);
    --media-time-range-hover-bottom: 0;
    --media-time-range-hover-height: 100%;
    --media-range-thumb-box-shadow: none;
    --media-range-thumb-opacity: 0;
    --media-range-thumb-transition: opacity 0.15s ease;
    --media-range-track-border-radius: 2px;
    --media-range-track-height: 3.5px;
    --media-range-padding: 0;
    --media-settings-menu-background: var(--immich-ui-light-100);
    --media-text-content-height: var(--text-base--line-height);
    --media-tooltip-arrow-display: none;
    --media-tooltip-border-radius: var(--radius-lg);
    --media-tooltip-background-color: var(--immich-ui-light-200);
    --media-tooltip-distance: 8px;
    --media-tooltip-padding: calc(var(--spacing) * 2) calc(var(--spacing) * 3.5);
    /* FL-650: seek-bar preview, as in the approved prototype (VideoControls.jsx) */
    --media-preview-thumbnail-border: 1px solid rgb(255 255 255 / 0.5);
    --media-preview-thumbnail-border-radius: 8px;
    --media-preview-thumbnail-box-shadow: 0 8px 24px rgb(0 0 0 / 0.45);
    --media-preview-time-background: rgb(0 0 0 / 0.65);
    --media-preview-time-border-radius: 6px;
    --media-preview-time-padding: 2px 8px;
    --media-preview-time-margin: 8px 0 0;
  }

  media-time-display {
    font-variant-numeric: var(--fl-numeric);
  }

  /* FL-1051: the seek bar carries the chapter ticks and the chosen person's line under it. */
  .seek {
    position: relative;
    width: 100%;
  }
  .seek.has-person {
    margin-bottom: var(--fl-space-2);
  }
  media-preview-chapter-display {
    --media-preview-chapter-background: rgb(0 0 0 / 0.65);
    --media-preview-chapter-border-radius: 6px;
    --media-preview-chapter-padding: 2px 8px;
    --media-preview-chapter-margin: 0 0 6px;
    max-width: 240px;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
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

  /* Touch: the playback buttons and the scrubber are 44px targets (apple-style.css control height). */
  @media (pointer: coarse) {
    media-control-bar {
      height: var(--fl-control-height);
    }

    media-play-button,
    media-mute-button,
    media-fullscreen-button,
    media-settings-menu-button,
    .video-editor-button {
      min-width: var(--fl-control-height);
      min-height: var(--fl-control-height);
    }

    frameleaf-time-range {
      height: var(--fl-control-height);
    }
  }

  frameleaf-time-range,
  media-volume-range {
    --media-control-hover-background: none;
  }

  frameleaf-time-range:hover,
  media-volume-range:hover {
    --media-range-thumb-opacity: 1;
  }

  *::part(tooltip) {
    --media-font-size: var(--text-xs);
    --media-text-content-height: var(--text-xs--line-height);
    color: white;
  }

  *[mediavolumeunavailable] {
    --media-volume-range-display: none;
  }

  .volume-wrapper {
    --media-control-hover-background: none;
  }

  .video-editor-button {
    color: var(--media-primary-color);
    background: none;
  }

  .video-editor-button:hover,
  .video-editor-button:focus-visible {
    background: var(--media-control-hover-background);
  }

  .video-editor-button:focus-visible {
    box-shadow: var(--media-focus-box-shadow);
  }

  media-volume-range:has(+ media-mute-button) {
    padding: 0;
    margin: 0;
    width: 0;
    overflow: hidden;
    transition: width 0.4s ease-out;
  }

  /* Expand volume control in all relevant states */
  .volume-wrapper:hover > media-volume-range,
  media-volume-range:has(+ media-mute-button:hover),
  media-volume-range:has(+ media-mute-button:focus),
  media-volume-range:has(+ media-mute-button:focus-within),
  media-volume-range:hover,
  media-volume-range:focus,
  media-volume-range:focus-within {
    padding: 0 calc(var(--spacing) * 2);
    margin-inline-start: calc(var(--spacing) * 2);
    width: 70px;
  }
</style>
