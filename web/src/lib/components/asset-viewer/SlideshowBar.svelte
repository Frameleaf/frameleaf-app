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
  import { isGestureExempt, isVideoSurface } from '$lib/frameleaf/viewer-gesture';
  import { isControlTarget, isDialogOpen, isTypingTarget } from '$lib/frameleaf/viewer-keys';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { placeNames } from '$lib/utils/place-names';
  import { fromISODateTimeUTC } from '$lib/utils/timeline-util';
  import { acquireWakeLock, releaseWakeLock } from '$lib/utils/wakelock.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiCogOutline, mdiPause, mdiPlay, mdiStop } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    /** Shared viewer chrome visibility state (header, slideshow bar and side arrows). */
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
  /** The viewer ends the run (and leaves its full screen) when the store says Stop. */
  const endSlideshow = () => {
    $slideshowState = SlideshowState.StopSlideshow;
  };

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

    if (
      activePointerIds.size === 1 &&
      target?.closest?.(CONTENT_SELECTOR) &&
      !isInsideChrome(target) &&
      !isGestureExempt(target) &&
      !isVideoSurface(target)
    ) {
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

  let barElement = $state<HTMLElement>();

  const isExemptSpaceTarget = (target: EventTarget | null) => {
    if (isTypingTarget(target) || isDialogOpen()) {
      return true;
    }
    if (!isControlTarget(target) || !(target instanceof Element)) {
      return false;
    }
    return (
      Boolean(barElement?.contains(target)) ||
      target.closest('#detail-panel, #sharing-panel, [role="menu"], [role="dialog"]') !== null
    );
  };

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
      // Space on controls inside this bar, side panels or menus presses them. Elsewhere it plays and
      // pauses, even on a focused top-bar button: the viewer opens with focus on Close.
      list.push({
        shortcut: { key: ' ' },
        preventDefault: false,
        onShortcut: (event: KeyboardEvent) => {
          if (isExemptSpaceTarget(event.target)) {
            return;
          }
          event.preventDefault();
          togglePlayPause();
        },
      });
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

<!--
  Viewer rewrite (design section 1, prototype `.mv-slideshow-bar`): while a slideshow runs, a small bar
  under the top bar holds Pause, Settings and End. It hides with the rest of the controls.
-->
<div
  class="fl-slideshow-bar"
  class:chrome-hidden={chromeHidden}
  role="toolbar"
  aria-label={$t('slideshow')}
  data-theme="dark"
  data-viewer-chrome
  data-testid="slideshow-bar"
  inert={chromeHidden}
  bind:this={barElement}
>
  <button
    type="button"
    aria-label={isPlaying ? $t('frameleaf_viewer_pause_slideshow') : $t('frameleaf_viewer_play_slideshow')}
    title={isPlaying ? $t('frameleaf_viewer_pause_slideshow_title') : $t('frameleaf_viewer_play_slideshow_title')}
    onclick={togglePlayPause}
  >
    <Icon icon={isPlaying ? mdiPause : mdiPlay} size="21" aria-hidden />
  </button>
  <button
    type="button"
    aria-label={$t('frameleaf_viewer_slideshow_settings')}
    title={$t('frameleaf_viewer_slideshow_settings')}
    aria-expanded={$settingsOpen}
    data-slideshow-settings
    onclick={(event) => slideshowStore.toggleSettings(event.currentTarget)}
  >
    <Icon icon={mdiCogOutline} size="21" aria-hidden />
  </button>
  <button
    type="button"
    aria-label={$t('frameleaf_viewer_end_slideshow')}
    title={$t('frameleaf_viewer_end_slideshow')}
    onclick={endSlideshow}
  >
    <Icon icon={mdiStop} size="21" aria-hidden />
  </button>
</div>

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
  .fl-slideshow-bar {
    position: fixed;
    top: calc(64px + env(safe-area-inset-top, 0px) + var(--fl-space-3));
    left: 50%;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: calc(var(--fl-space-1) / 2);
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-viewer-panel) 72%, transparent);
    backdrop-filter: var(--fl-material-blur);
    color: var(--fl-viewer-text);
    translate: -50% 0;
    transition:
      opacity var(--fl-motion-slow) var(--fl-ease),
      translate var(--fl-duration-dock) var(--fl-spring);
  }

  .fl-slideshow-bar.chrome-hidden {
    opacity: 0;
    pointer-events: none;
    translate: -50% -12px;
  }

  .fl-slideshow-bar button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 38px;
    height: 38px;
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: inherit;
    cursor: pointer;
  }

  .fl-slideshow-bar button:hover,
  .fl-slideshow-bar button[aria-expanded='true'] {
    background: color-mix(in srgb, var(--fl-viewer-text) 12%, transparent);
  }

  .fl-slideshow-bar button:focus-visible {
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: var(--fl-focus-offset);
  }

  @media (pointer: coarse) {
    .fl-slideshow-bar button {
      width: var(--fl-control-height);
      height: var(--fl-control-height);
    }
  }

  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-slideshow-bar {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
    }
  }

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

    .fl-slideshow-bar,
    .fl-slideshow-bar.chrome-hidden {
      translate: -50% 0;
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }
  }
</style>
