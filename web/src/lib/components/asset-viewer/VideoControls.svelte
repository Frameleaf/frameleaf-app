<script lang="ts" module>
  export interface VideoSourceChoice {
    /** The original file is playing. */
    original: boolean;
    /** A playback copy exists (or real-time playback makes one), so Optimised can be chosen. */
    canOptimise: boolean;
    onchange: (original: boolean) => void;
  }

  export interface VideoQualityChoice {
    /** The renditions the stream offers, by index; `-1` is Auto. */
    levels: { index: number; label: string }[];
    selected: number;
    onselect: (index: number) => void;
  }

  export interface VideoFullscreenControl {
    label: string;
    active: boolean;
    ontoggle: () => void;
  }

  export interface VideoPreview {
    frame?: PreviewFrame;
    chapter?: string;
  }
</script>

<script lang="ts">
  /**
   * The Frameleaf video controls (viewer rewrite slice 5, design section 5), as the approved mock
   * draws them (frameleaf-prototype `VideoControls.jsx` with `extended`, `video-controls.css`,
   * `viewer-v3.css`): a seek bar with preview thumbnails, then Play, the time, mute and volume, the
   * playback settings (speed, quality, source, captions) and full screen.
   *
   * Every control is a plain button except the one slider component. A pointer or touch press on any
   * of them hands focus back to the viewer frame (design section 4), and Escape closes the settings
   * before the viewer sees it.
   */
  import VideoSlider from '$lib/components/asset-viewer/VideoSlider.svelte';
  import { formatClock, returnFocusToViewer, VIDEO_SPEEDS, type PreviewFrame } from '$lib/frameleaf/video-controls';
  import { lang } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCogOutline,
    mdiFullscreen,
    mdiFullscreenExit,
    mdiPause,
    mdiPlay,
    mdiVolumeHigh,
    mdiVolumeLow,
    mdiVolumeMedium,
    mdiVolumeOff,
  } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    video: HTMLVideoElement;
    /** The length to show until the video reports its own (from the item, in seconds). */
    fallbackDuration?: number;
    /** A realtime stream seeks when the drag ends; a file played directly seeks as it is dragged. */
    streamed?: boolean;
    /** The viewer's player: settings, source and full screen. A Live Photo's clip has none. */
    extended?: boolean;
    previewAt?: (seconds: number) => VideoPreview;
    onscrubapproach?: () => void;
    source?: VideoSourceChoice | null;
    quality?: VideoQualityChoice | null;
    fullscreen?: VideoFullscreenControl | null;
    /** Room under the seek bar for the chosen person's line. */
    seekRaised?: boolean;
    menuOpen?: boolean;
    strip?: Snippet;
    seekMarks?: Snippet;
    belowSeek?: Snippet;
    afterPlay?: Snippet;
    afterTime?: Snippet;
    beforeMute?: Snippet;
    beforeSettings?: Snippet;
  }

  let {
    video,
    fallbackDuration = 0,
    streamed = false,
    extended = false,
    previewAt,
    onscrubapproach,
    source = null,
    quality = null,
    fullscreen = null,
    seekRaised = false,
    menuOpen = $bindable(false),
    strip,
    seekMarks,
    belowSeek,
    afterPlay,
    afterTime,
    beforeMute,
    beforeSettings,
  }: Props = $props();

  let time = $state(0);
  let duration = $state(0);
  let paused = $state(true);
  let muted = $state(false);
  let volume = $state(1);
  let rate = $state(1);
  let captions = $state<TextTrack[]>([]);
  let captionsShown = $state<TextTrack | null>(null);
  let drag = $state<number | null>(null);
  let hover = $state<number | null>(null);
  let sources = $state(0);

  $effect(() => {
    const element = video;
    const sync = () => {
      time = element.currentTime || 0;
      duration = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : 0;
      paused = element.paused;
      muted = element.muted;
      volume = element.volume;
      rate = element.playbackRate;
    };
    const events = [
      'timeupdate',
      'durationchange',
      'loadedmetadata',
      'play',
      'pause',
      'playing',
      'volumechange',
      'ratechange',
      'seeking',
      'seeked',
      'emptied',
    ];
    for (const name of events) {
      element.addEventListener(name, sync);
    }
    // A new source (the next video in a slideshow) drops an arrow-key seek still waiting on the bar.
    const newSource = () => {
      sources += 1;
      drag = null; // the last video's scrub position is not this one's
    };
    element.addEventListener('emptied', newSource);
    sync();
    return () => {
      for (const name of events) {
        element.removeEventListener(name, sync);
      }
      element.removeEventListener('emptied', newSource);
    };
  });

  // Captions only when the video carries caption or subtitle tracks; library videos come without.
  $effect(() => {
    const tracks = video.textTracks as TextTrackList | undefined;
    // some media elements (and test doubles) have no live track list
    if (!tracks?.addEventListener) {
      return;
    }
    const sync = () => {
      // a local list: reading `captions` back here would make the effect depend on what it writes
      const found = Array.from({ length: tracks.length ?? 0 }, (_, index) => tracks[index]).filter(
        (track) => track?.kind === 'captions' || track?.kind === 'subtitles',
      );
      captions = found;
      captionsShown = found.find(({ mode }) => mode === 'showing') ?? null;
    };
    tracks.addEventListener('addtrack', sync);
    tracks.addEventListener('removetrack', sync);
    tracks.addEventListener('change', sync);
    sync();
    return () => {
      tracks.removeEventListener('addtrack', sync);
      tracks.removeEventListener('removetrack', sync);
      tracks.removeEventListener('change', sync);
    };
  });

  const length = $derived(duration || fallbackDuration);
  const shown = $derived(drag ?? time);
  const previewTime = $derived(drag ?? hover);
  const preview = $derived(previewTime === null || length <= 0 ? null : (previewAt?.(previewTime) ?? {}));
  const previewHalf = $derived(preview?.frame ? preview.frame.width / 2 : 32);

  const play = () => {
    if (video.paused) {
      void video.play()?.catch(() => {});
    } else {
      video.pause();
    }
  };

  const seek = (seconds: number) => {
    if (Number.isFinite(seconds)) {
      video.currentTime = seconds;
      time = seconds;
    }
  };

  const scrub = (seconds: number) => {
    drag = seconds;
    if (!streamed) {
      seek(seconds);
    }
  };

  const release = (seconds: number) => {
    seek(seconds);
    drag = null;
  };

  const toggleMute = () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) {
      video.volume = 1;
    }
  };

  const setVolume = (level: number) => {
    video.volume = level;
    video.muted = level === 0;
  };

  const volumeIcon = $derived(
    muted || volume === 0
      ? mdiVolumeOff
      : volume < 0.34
        ? mdiVolumeLow
        : volume < 0.67
          ? mdiVolumeMedium
          : mdiVolumeHigh,
  );

  const showCaptions = (track: TextTrack | null) => {
    for (const candidate of captions) {
      candidate.mode = candidate === track ? 'showing' : 'disabled';
    }
    captionsShown = track;
  };

  const speedLabel = (value: number) => `${value.toLocaleString($lang)}×`;

  /* Focus after a press (design section 4): a pointer or touch press on a control hands focus to the
     viewer frame, so the next arrow key moves between items; the keyboard keeps its place. */
  let root = $state<HTMLElement>();
  let pressedByPointer = false;
  const afterClick = () => {
    if (!pressedByPointer || !root) {
      return;
    }
    const active = document.activeElement;
    // a control that moved focus somewhere of its own (a person's card) keeps it there
    if (!active || active === document.body || root.contains(active)) {
      returnFocusToViewer(root);
    }
  };

  let settingsWrap = $state<HTMLElement>();
  let settingsButton = $state<HTMLButtonElement>();
  const menuId = `fl-video-settings-${Math.random().toString(36).slice(2, 9)}`;

  // Escape closes the settings first, wherever focus is, before the viewer sees it (FL-2218 found
  // WebKit closing the viewer instead); a press outside them closes them too.
  $effect(() => {
    if (!menuOpen) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const hadFocus = !!settingsWrap?.contains(document.activeElement);
      menuOpen = false;
      if (hadFocus) {
        settingsButton?.focus();
      }
    };
    const onPress = (event: PointerEvent) => {
      if (!settingsWrap?.contains(event.target as Node)) {
        menuOpen = false;
      }
    };
    addEventListener('keydown', onKey, { capture: true });
    addEventListener('pointerdown', onPress, { capture: true });
    return () => {
      removeEventListener('keydown', onKey, { capture: true });
      removeEventListener('pointerdown', onPress, { capture: true });
    };
  });
</script>

<!-- Force LTR on the player controls so scrub direction stays consistent in RTL locales. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  bind:this={root}
  class="fl-video-controls"
  dir="ltr"
  data-video-controls
  onpointerdowncapture={() => (pressedByPointer = true)}
  onkeydowncapture={() => (pressedByPointer = false)}
  onclick={afterClick}
>
  {#if strip}
    <div class="strip">{@render strip()}</div>
  {/if}

  <div class="seek" class:raised={seekRaised}>
    {#if preview}
      <div
        class="preview"
        class:time-only={!preview.frame}
        style:left="clamp({previewHalf}px, {((previewTime ?? 0) / length) * 100}%, calc(100% - {previewHalf}px))"
        aria-hidden="true"
        data-testid="video-seek-preview"
      >
        {#if preview.chapter}
          <strong class="chapter">{preview.chapter}</strong>
        {/if}
        {#if preview.frame}
          <div
            class="thumb"
            style:width="{preview.frame.width}px"
            style:height="{preview.frame.height}px"
            style:background-image="url(&quot;{preview.frame.url}&quot;)"
            style:background-position="-{preview.frame.x}px -{preview.frame.y}px"
          ></div>
        {/if}
        <span>{formatClock(previewTime ?? 0)}</span>
      </div>
    {/if}
    <VideoSlider
      value={shown}
      max={length}
      label={$t('frameleaf_video_seek')}
      valuetext={$t('media_chrome.time_value_of_total_time', {
        values: { currentTime: formatClock(shown), totalTime: formatClock(length) },
      })}
      step={5}
      pageStep={30}
      oninput={scrub}
      oncommit={release}
      resetKey={sources}
      onhover={(value) => (hover = value)}
      onapproach={onscrubapproach}
    >
      {@render seekMarks?.()}
    </VideoSlider>
  </div>

  {#if belowSeek}
    <div class="below">{@render belowSeek()}</div>
  {/if}

  <div class="row">
    <button type="button" class="control" aria-label={paused ? $t('play') : $t('pause')} onclick={play}>
      <Icon icon={paused ? mdiPlay : mdiPause} size="22" aria-hidden />
    </button>
    {@render afterPlay?.()}
    <span class="time">{formatClock(shown)} / {formatClock(length)}</span>
    {@render afterTime?.()}
    <span class="grow"></span>
    {@render beforeMute?.()}
    <div class="volume">
      <div class="volume-range">
        <VideoSlider
          variant="volume"
          value={muted ? 0 : volume}
          max={1}
          label={$t('media_chrome.volume')}
          valuetext="{Math.round((muted ? 0 : volume) * 100)}%"
          step={0.05}
          pageStep={0.25}
          oninput={setVolume}
        />
      </div>
      <button
        type="button"
        class="control"
        aria-label={muted ? $t('media_chrome.unmute') : $t('media_chrome.mute')}
        onclick={toggleMute}
      >
        <Icon icon={volumeIcon} size="20" aria-hidden />
      </button>
    </div>
    {@render beforeSettings?.()}
    {#if extended}
      <span class="settings-wrap" bind:this={settingsWrap}>
        <button
          bind:this={settingsButton}
          type="button"
          class="control"
          aria-label={$t('frameleaf_video_playback_settings')}
          title={$t('frameleaf_video_playback_settings')}
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          onclick={() => (menuOpen = !menuOpen)}
        >
          <Icon icon={mdiCogOutline} size="20" aria-hidden />
        </button>
        {#if menuOpen}
          <div id={menuId} class="settings" role="group" aria-label={$t('frameleaf_video_playback_settings')}>
            <span class="heading" id="{menuId}-speed">{$t('frameleaf_video_speed')}</span>
            <div class="choice" role="group" aria-labelledby="{menuId}-speed">
              {#each VIDEO_SPEEDS as value (value)}
                <button type="button" aria-pressed={rate === value} onclick={() => (video.playbackRate = value)}>
                  {speedLabel(value)}
                </button>
              {/each}
            </div>
            {#if quality && quality.levels.length > 1}
              <span class="heading" id="{menuId}-quality">{$t('media_chrome.quality')}</span>
              <div class="choice wrap" role="group" aria-labelledby="{menuId}-quality">
                <button type="button" aria-pressed={quality.selected < 0} onclick={() => quality.onselect(-1)}>
                  {$t('media_chrome.auto')}
                </button>
                {#each quality.levels as level (level.index)}
                  <button
                    type="button"
                    aria-pressed={quality.selected === level.index}
                    onclick={() => quality.onselect(level.index)}
                  >
                    {level.label}
                  </button>
                {/each}
              </div>
            {/if}
            {#if source}
              <span class="heading" id="{menuId}-source">{$t('frameleaf_viewer_video_source')}</span>
              <div class="choice" role="group" aria-labelledby="{menuId}-source">
                <!-- Short words on the buttons, as the footer had them; the names keep the full meaning. -->
                <button
                  type="button"
                  aria-label={$t('frameleaf_viewer_source_original')}
                  title={$t('frameleaf_viewer_source_original')}
                  aria-pressed={source.original || !source.canOptimise}
                  onclick={() => source.onchange(true)}
                >
                  {$t('frameleaf_viewer_source_original_short')}
                </button>
                <button
                  type="button"
                  aria-label={$t('frameleaf_viewer_source_optimized')}
                  title={source.canOptimise
                    ? $t('frameleaf_viewer_optimized_title')
                    : $t('frameleaf_viewer_optimized_none')}
                  aria-pressed={!source.original && source.canOptimise}
                  disabled={!source.canOptimise}
                  onclick={() => source.onchange(false)}
                >
                  {$t('frameleaf_viewer_source_optimized_short')}
                </button>
              </div>
            {/if}
            {#if captions.length > 0}
              <span class="heading" id="{menuId}-captions">{$t('media_chrome.captions')}</span>
              <div class="choice wrap" role="group" aria-labelledby="{menuId}-captions">
                <button type="button" aria-pressed={captionsShown === null} onclick={() => showCaptions(null)}>
                  {$t('media_chrome.captions_off')}
                </button>
                {#each captions as track, index (index)}
                  <button type="button" aria-pressed={captionsShown === track} onclick={() => showCaptions(track)}>
                    {track.label || track.language || index + 1}
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      </span>
      {#if fullscreen}
        <button
          type="button"
          class="control"
          aria-label={fullscreen.label}
          title={fullscreen.label}
          onclick={fullscreen.ontoggle}
        >
          <Icon icon={fullscreen.active ? mdiFullscreenExit : mdiFullscreen} size="20" aria-hidden />
        </button>
      {/if}
    {/if}
  </div>
</div>

<style>
  /* Mock `video-controls.css` `.vc-bar`: the bottom gradient under the seek bar and the button row. */
  .fl-video-controls {
    position: relative;
    padding: var(--fl-space-12) var(--fl-space-6) var(--fl-space-2);
    background: linear-gradient(to bottom, transparent, rgb(0 0 0 / 72%));
    color: var(--fl-viewer-text);
    /* the gradient is not a control: a press on it reaches the picture behind */
    pointer-events: none;
  }

  .strip,
  .seek,
  .below,
  .row {
    pointer-events: auto;
  }

  .seek {
    position: relative;
  }

  .seek.raised {
    margin-bottom: var(--fl-space-2);
  }

  .preview {
    position: absolute;
    bottom: 28px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    transform: translateX(-50%);
    pointer-events: none;
  }

  .thumb {
    border: 1px solid rgb(255 255 255 / 50%);
    border-radius: var(--fl-radius-card);
    background-color: var(--fl-viewer-raised);
    background-repeat: no-repeat;
    box-shadow: 0 8px 24px rgb(0 0 0 / 45%);
  }

  .preview span,
  .chapter {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-sm);
    background: rgb(0 0 0 / 65%);
    font-size: var(--fl-font-size);
    font-variant-numeric: var(--fl-numeric);
  }

  .chapter {
    max-width: 240px;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-1);
  }

  .grow {
    flex: 1;
  }

  .time {
    font-size: var(--fl-font-size);
    font-variant-numeric: var(--fl-numeric);
    opacity: 0.9;
    white-space: nowrap;
  }

  .control {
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

  .control:hover {
    background: rgb(255 255 255 / 15%);
  }

  .control:focus-visible {
    outline: 2px solid var(--fl-viewer-text);
    outline-offset: var(--fl-space-half);
  }

  .volume {
    display: flex;
    align-items: center;
  }

  /* The volume opens beside the mute button while the pointer is there or the keyboard is in it. */
  .volume-range {
    width: 0;
    overflow: hidden;
    transition: width var(--fl-motion-slow) var(--fl-ease);
  }

  .volume:hover .volume-range,
  .volume:focus-within .volume-range {
    width: 84px;
  }

  .settings-wrap {
    position: relative;
  }

  /* Mock `viewer-v3.css` `.vc-settings`. */
  .settings {
    position: absolute;
    right: 0;
    bottom: calc(100% + 8px);
    z-index: 1;
    display: grid;
    gap: var(--fl-space-2);
    min-width: 200px;
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-material-edge);
    border-radius: 14px;
    background: var(--fl-material);
    backdrop-filter: var(--fl-material-blur);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
  }

  .heading {
    color: var(--fl-viewer-muted);
  }

  .choice {
    display: flex;
    gap: var(--fl-space-1);
  }

  .choice.wrap {
    flex-wrap: wrap;
  }

  .choice button {
    flex: 1;
    min-height: 30px;
    padding-inline: var(--fl-space-2);
    border: 0;
    border-radius: 8px;
    background: rgb(255 255 255 / 10%);
    color: inherit;
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
  }

  .choice button:hover:not(:disabled) {
    background: rgb(255 255 255 / 18%);
  }

  .choice button[aria-pressed='true'] {
    background: var(--fl-accent);
    color: var(--fl-accent-text);
  }

  .choice button:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .choice button:focus-visible {
    outline: 2px solid var(--fl-viewer-text);
    outline-offset: var(--fl-space-half);
  }

  @media (max-width: 700px) {
    .fl-video-controls {
      padding-inline: var(--fl-space-3);
    }

    .row {
      gap: var(--fl-space-1);
    }
  }

  @media (pointer: coarse) {
    .control {
      width: var(--fl-control-height);
      height: var(--fl-control-height);
    }

    /* a touch screen sets the volume with the device's own buttons */
    .volume-range {
      display: none;
    }
  }
</style>
