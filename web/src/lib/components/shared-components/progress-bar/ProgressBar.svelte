<script lang="ts">
  import { ProgressBarStatus } from '$lib/constants';
  import { handlePromiseError } from '$lib/utils';
  import { untrack } from 'svelte';
  import { Tween } from 'svelte/motion';

  interface Props {
    /** Starts advancing immediately upon mount when true. */
    autoplay?: boolean;
    /** Bindable playback state of the progress indicator. */
    status?: ProgressBarStatus;
    hidden?: boolean;
    /** Total playback duration in seconds. */
    duration?: number;
    onDone: () => void;
    onPlaying?: () => void;
    onPaused?: () => void;
  }

  let {
    autoplay = false,
    status = $bindable(),
    hidden = false,
    duration = 5,
    onDone,
    onPlaying = () => {},
    onPaused = () => {},
  }: Props = $props();

  let activeDurationSec = untrack(() => duration);
  let disposed = false;

  const progress = new Tween(0, {
    duration: (from, to) => activeDurationSec * 1000 * (to - from),
  });

  const widthPercent = $derived(`${progress.current * 100}%`);

  export const play = async () => {
    if (disposed) {
      return;
    }
    status = ProgressBarStatus.Playing;
    onPlaying();
    if (!disposed && status === ProgressBarStatus.Playing) {
      await progress.set(1);
    }
  };

  export const pause = async () => {
    if (disposed) {
      return;
    }
    status = ProgressBarStatus.Paused;
    onPaused();
    if (!disposed && status === ProgressBarStatus.Paused) {
      await progress.set(progress.current, { duration: 0 });
    }
  };

  export const resetProgress = async () => {
    if (!disposed) {
      await progress.set(0, { duration: 0 });
    }
  };

  export const restart = async () => {
    await resetProgress();
    if (!disposed && status !== ProgressBarStatus.Paused) {
      await play();
    }
  };

  $effect(() => {
    const incomingDuration = duration;
    untrack(() => {
      if (incomingDuration === activeDurationSec) {
        return;
      }
      activeDurationSec = incomingDuration;
      void progress.set(0, { duration: 0 });
      if (status === ProgressBarStatus.Playing) {
        handlePromiseError(play());
      }
    });
  });

  $effect(() => {
    if (progress.current === 1) {
      untrack(() => onDone());
    }
  });

  $effect(() => {
    untrack(() => {
      if (autoplay) {
        handlePromiseError(play());
      } else {
        status = ProgressBarStatus.Paused;
      }
    });

    return () => {
      disposed = true;
      void progress.set(0, { duration: 0 });
    };
  });
</script>

{#if !hidden}
  <span class="absolute inset-s-0 h-[3px] bg-primary shadow-2xl" style:width={widthPercent}></span>
{/if}
