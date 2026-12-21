<script lang="ts">
  import { useViewerKeys } from '$lib/frameleaf/viewer/viewer-input.svelte';
  import { AssetMediaSize, AssetTypeEnum, AssetVisibility, type AssetResponseDto } from '@frameleaf/sdk';
  import { DateTime } from 'luxon';
  import type { ShortcutOptions } from '$lib/actions/shortcut';
  import ProgressBar from '$lib/components/shared-components/progress-bar/ProgressBar.svelte';
  import { ProgressBarStatus } from '$lib/constants';
  import { formatApproximateDate } from '$lib/frameleaf/approximate-date';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { bindMediaSession, MEDIA_SESSION_ARTIST } from '$lib/frameleaf/media-session';
  import { isForwardKey } from '$lib/frameleaf/reading-direction';
  import { isDialogOpen, isTypingTarget } from '$lib/frameleaf/viewer-keys';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { placeNames } from '$lib/utils/place-names';
  import { fromISODateTimeUTC } from '$lib/utils/timeline-util';
  import { acquireWakeLock, releaseWakeLock } from '$lib/utils/wakelock.svelte';

  interface Props {
    /** Shared viewer chrome visibility state (header, footer, and side arrows). */
    chromeHidden?: boolean;
    assetType: AssetTypeEnum;
    /** Active asset for OS media controls and lock screen metadata. */
    asset?: AssetResponseDto;
    /** Collection title shown as Media Session artist when available. */
    title?: string;
    onNext?: () => void;
    onPrevious?: () => void;
  }

  const CHROME_SELECTOR = '[data-viewer-chrome]';
  const CONTENT_SELECTOR = '[data-viewer-content]';
  const TAP_MAX_DURATION_MS = 280;
  const SWIPE_REVEAL_THRESHOLD_PX = 50;

  let {
    chromeHidden = $bindable(false),
    assetType,
    asset,
    title,
    onNext = () => {},
    onPrevious = () => {},
  }: Props = $props();

  const {
    restartProgress,
    stopProgress,
    slideshowDelay,
    showProgressBar,
    slideshowNavigation,
    slideshowState,
    settingsOpen,
    closeSettings,
  } = slideshowStore;

  let progressBarRef = $state<ReturnType<typeof ProgressBar>>();
  let barStatus = $state<ProgressBarStatus>();

  const isVideoSlide = $derived(assetType === AssetTypeEnum.Video);
  const isPlaying = $derived($slideshowState === SlideshowState.PlaySlideshow);
  // Open settings hold progression without mutating the play/pause state.
  const canAdvance = $derived(isPlaying && !$settingsOpen);

  let mounted = true;
  let slideToken: object | undefined;

  $effect.pre(() => {
    slideToken = {
      assetId: asset?.id,
      assetType,
      state: $slideshowState,
      settingsOpen: $settingsOpen,
    };
  });

  $effect(() => {
    const unsubRestart = restartProgress.subscribe((shouldRestart) => {
      if (shouldRestart) {
        progressBarRef?.restart();
      }
    });
    const unsubStop = stopProgress.subscribe((shouldStop) => {
      if (shouldStop) {
        progressBarRef?.restart();
      }
    });
    return () => {
      unsubRestart();
      unsubStop();
    };
  });

  $effect(() => () => {
    mounted = false;
    void closeSettings({ restoreFocus: false });
    releaseWakeLock('slideshow').catch(() => {});
  });

  const handleProgressComplete = async () => {
    if (!mounted || !canAdvance) {
      return;
    }

    const token = slideToken;
    const bar = progressBarRef;
    const isSameSession = authManager.captureSession();

    await bar?.resetProgress();

    if (!mounted || !isSameSession() || token !== slideToken || bar !== progressBarRef || !canAdvance) {
      return;
    }

    if ($slideshowNavigation === SlideshowNavigation.AscendingOrder) {
      onPrevious();
    } else {
      onNext();
    }
  };

  const setPlaying = () => {
    $slideshowState = SlideshowState.PlaySlideshow;
  };
  const setPaused = () => {
    $slideshowState = SlideshowState.PauseSlideshow;
  };
  const togglePlayPause = () => (isPlaying ? setPaused() : setPlaying());

  $effect(() => {
    const bar = progressBarRef;
    if (!bar) {
      return;
    }
    if (canAdvance && barStatus === ProgressBarStatus.Paused) {
      void bar.play();
    } else if (!canAdvance && barStatus !== ProgressBarStatus.Paused) {
      void bar.pause();
    }
  });

  // Tap on photo toggles chrome; downward swipe reveals it.
  // Touch pointers allow 10px drift and handle iPadOS pointercancel when no movement occurred (FL-1832).
  const isInsideChrome = (target: EventTarget | null) =>
    target instanceof Element && target.closest(CHROME_SELECTOR) !== null;
  const tapTolerance = (event: PointerEvent) => (event.pointerType === 'mouse' ? 6 : 10);

  let activeTap:
    { id: number; x: number; y: number; timestamp: number; wasHidden: boolean; maxTravel: number } | undefined;
  const activePointerIds = new Set<number>();

  const handlePointerDown = (event: PointerEvent) => {
    const target = event.target as Element | null;
    if (event.isPrimary) {
      activePointerIds.clear();
    }
    activePointerIds.add(event.pointerId);

    if (activePointerIds.size === 1 && target?.closest?.(CONTENT_SELECTOR) && !isInsideChrome(target)) {
      activeTap = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        timestamp: event.timeStamp,
        wasHidden: chromeHidden,
        maxTravel: 0,
      };
    } else {
      activeTap = undefined;
    }
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (activeTap?.id === event.pointerId) {
      activeTap.maxTravel = Math.max(
        activeTap.maxTravel,
        Math.hypot(event.clientX - activeTap.x, event.clientY - activeTap.y),
      );
    }
  };

  const handlePointerUp = (event: PointerEvent) => {
    activePointerIds.delete(event.pointerId);
    const tap = activeTap;
    if (tap?.id !== event.pointerId) {
      return;
    }
    activeTap = undefined;

    const dx = event.clientX - tap.x;
    const dy = event.clientY - tap.y;
    if (dy > SWIPE_REVEAL_THRESHOLD_PX && Math.abs(dx) < dy) {
      chromeHidden = false;
      return;
    }

    const travel = Math.max(tap.maxTravel, Math.hypot(dx, dy));
    if (travel < tapTolerance(event) && event.timeStamp - tap.timestamp < TAP_MAX_DURATION_MS) {
      chromeHidden = !tap.wasHidden;
    }
  };

  const handlePointerCancel = (event: PointerEvent) => {
    activePointerIds.delete(event.pointerId);
    const tap = activeTap;
    if (tap?.id !== event.pointerId) {
      return;
    }
    activeTap = undefined;

    if (
      event.pointerType !== 'mouse' &&
      tap.maxTravel < tapTolerance(event) &&
      event.timeStamp - tap.timestamp < TAP_MAX_DURATION_MS
    ) {
      chromeHidden = !tap.wasHidden;
    }
  };

  $effect(() => {
    if ($settingsOpen) {
      chromeHidden = false;
    }
  });

  $effect(() => {
    if (isPlaying || $settingsOpen) {
      void acquireWakeLock('slideshow');
    } else {
      releaseWakeLock('slideshow').catch(() => {});
    }
  });

  $effect(() => {
    if (!asset) {
      return;
    }

    const utcDate = fromISODateTimeUTC(asset.localDateTime);
    const formattedDate =
      formatApproximateDate(asset.localDateTime, asset.dateAccuracy, $locale, { heading: true }) ??
      (utcDate.isValid ? formatLuxon(utcDate, DateTime.DATE_MED, $locale) : '');
    const subtitle = [formattedDate, placeNames(asset.exifInfo).city].filter(Boolean).join(' · ');

    return bindMediaSession({
      locked: asset.visibility === AssetVisibility.Locked,
      title: asset.originalFileName,
      artist: title || MEDIA_SESSION_ARTIST,
      album: subtitle,
      artwork: getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey: asset.thumbhash }),
      playing: isVideoSlide ? undefined : isPlaying,
      controls: { play: setPlaying, pause: setPaused, previous: onPrevious, next: onNext },
    });
  });

  const targetConsumesArrows = (target: EventTarget | null) =>
    isTypingTarget(target) ||
    (target instanceof Element && target.closest('media-time-range, media-volume-range') !== null) ||
    isDialogOpen();

  const createArrowBinding = (key: 'ArrowLeft' | 'ArrowRight'): ShortcutOptions => ({
    shortcut: { key },
    preventDefault: false,
    onShortcut: (event) => {
      if (targetConsumesArrows(event.target)) {
        return;
      }
      event.preventDefault();
      if (isForwardKey(key)) {
        onNext();
      } else {
        onPrevious();
      }
    },
  });

  const keyboardShortcuts = $derived.by((): ShortcutOptions[] => {
    if ($settingsOpen) {
      return [{ shortcut: { key: 'Escape' }, onShortcut: () => void closeSettings() }];
    }

    const list: ShortcutOptions[] = [
      createArrowBinding('ArrowLeft'),
      createArrowBinding('ArrowRight'),
      { shortcut: { key: 's' }, onShortcut: togglePlayPause, preventDefault: true },
    ];

    if (!isVideoSlide) {
      list.push({ shortcut: { key: ' ' }, onShortcut: togglePlayPause, preventDefault: true });
    }

    return list;
  });
  useViewerKeys('slideshow', () => keyboardShortcuts);
</script>

<svelte:document
  onpointerdown={handlePointerDown}
  onpointermove={handlePointerMove}
  onpointerup={handlePointerUp}
  onpointercancel={handlePointerCancel}
/>

{#if !isVideoSlide}
  <div
    class="frameleaf slideshow-progress"
    data-theme="dark"
    data-testid="slideshow-progress"
    class:hidden={!$showProgressBar}
    class:chrome-hidden={chromeHidden}
    aria-hidden="true"
  >
    <ProgressBar
      autoplay={isPlaying}
      hidden={!$showProgressBar}
      duration={$slideshowDelay}
      bind:this={progressBarRef}
      bind:status={barStatus}
      onDone={handleProgressComplete}
    />
  </div>
{/if}

<style>
  /* Thin accent progress rail tucked beneath the 64px viewer header. */
  .slideshow-progress {
    position: fixed;
    top: calc(max(8px, env(safe-area-inset-top)) + 56px);
    left: 0;
    right: 0;
    z-index: 3;
    height: 3px;
    background: var(--fl-viewer-border);
    pointer-events: none;
    transition: top var(--fl-motion) var(--fl-ease);
  }

  .slideshow-progress.chrome-hidden {
    top: 0;
  }

  .slideshow-progress :global(span) {
    top: 0;
    background: var(--fl-accent);
  }

  @media (prefers-reduced-motion: reduce) {
    .slideshow-progress {
      transition: none;
    }
  }
</style>
