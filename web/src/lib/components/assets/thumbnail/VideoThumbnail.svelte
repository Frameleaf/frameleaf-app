<script lang="ts">
  import { Icon, LoadingSpinner } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiPauseCircleOutline, mdiPlayCircleOutline } from '@mdi/js';
  import { Duration } from 'luxon';
  import type { ClassValue } from 'svelte/elements';
  import { cleanClass } from '$lib';

  type VideoThumbnailProps = {
    url: string;
    durationInSeconds?: number;
    enablePlayback?: boolean;
    playbackOnIconHover?: boolean;
    showTime?: boolean;
    curve?: boolean;
    playIcon?: string;
    pauseIcon?: string;
    class?: ClassValue;
  };

  let {
    url,
    durationInSeconds = 0,
    enablePlayback = $bindable(false),
    playbackOnIconHover = false,
    showTime = true,
    curve = false,
    playIcon = mdiPlayCircleOutline,
    pauseIcon = mdiPauseCircleOutline,
    class: extraClass,
  }: VideoThumbnailProps = $props();

  let remainingSec = $state(durationInSeconds);
  let buffering = $state(true);
  let failed = $state(false);
  let videoEl = $state<HTMLVideoElement>();

  $effect(() => {
    if (!enablePlayback) {
      remainingSec = durationInSeconds;
      return;
    }
    const element = videoEl;
    if (!element) {
      return;
    }
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  });

  const formattedRemaining = $derived.by(() => {
    const duration = Duration.fromObject({ seconds: remainingSec });
    if (remainingSec < 60) {
      return duration.toFormat('m:ss');
    }
    if (remainingSec < 3600) {
      return duration.toFormat('mm:ss');
    }
    return duration.toFormat('h:mm:ss');
  });

  const handleVideoPlay = () => {
    buffering = false;
    failed = false;
  };

  const handleVideoError = () => {
    if (!videoEl?.src) {
      return;
    }
    failed = true;
    buffering = false;
  };

  const handleTimeUpdate = (event: Event & { currentTarget: HTMLVideoElement }) => {
    const left = event.currentTarget.duration - event.currentTarget.currentTime;
    remainingSec = Math.min(Math.ceil(Number.isNaN(left) ? Infinity : left), durationInSeconds);
  };

  const handleIconEnter = () => {
    if (playbackOnIconHover) {
      enablePlayback = true;
    }
  };

  const handleIconLeave = () => {
    if (playbackOnIconHover) {
      enablePlayback = false;
    }
  };
</script>

{#if enablePlayback}
  <video
    bind:this={videoEl}
    class={cleanClass('size-full object-cover', extraClass)}
    class:rounded-xl={curve}
    muted
    autoplay
    loop
    src={url}
    onplay={handleVideoPlay}
    onerror={handleVideoError}
    ontimeupdate={handleTimeUpdate}
  ></video>
{/if}

<div
  class="@container absolute inset-x-0 top-0 flex place-items-center justify-end gap-1 text-xs font-medium text-white text-shadow-[1px_1px_6px_rgb(0_0_0)]"
>
  {#if showTime && durationInSeconds > 0}
    <span class="hidden pt-2 tabular-nums @min-[100px]:inline">
      {formattedRemaining}
    </span>
  {/if}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <span
    class="pe-2 pt-2 drop-shadow-[1px_1px_6px_rgb(0_0_0)] @max-[99px]:scale-75 @max-[99px]:pe-1 @max-[99px]:pt-1"
    onmouseenter={handleIconEnter}
    onmouseleave={handleIconLeave}
  >
    {#if enablePlayback}
      {#if buffering}
        <LoadingSpinner size="large" />
      {:else if failed}
        <Icon icon={mdiAlertCircleOutline} size="24" class="text-red-600" />
      {:else}
        <Icon icon={pauseIcon} size="24" />
      {/if}
    {:else}
      <Icon icon={playIcon} size="24" />
    {/if}
  </span>
</div>
