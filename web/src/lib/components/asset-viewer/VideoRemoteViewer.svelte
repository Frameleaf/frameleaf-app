<script lang="ts">
  import { Icon, IconButton, LoadingSpinner } from '@frameleaf/ui';
  import { mdiCastConnected, mdiPause, mdiPlay } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { castManager, CastState } from '$lib/managers/cast-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';

  interface Props {
    poster: string;
    assetFileUrl: string;
    onVideoStarted: () => void;
    onVideoEnded: () => void;
  }

  const { poster, assetFileUrl, onVideoStarted, onVideoEnded }: Props = $props();

  let mounted = true;
  let requestSequence = 0;
  let lastCastState: CastState | null = null;

  $effect(() => () => {
    mounted = false;
  });

  const isPlaying = $derived(castManager.castState === CastState.PLAYING);
  const isBuffering = $derived(castManager.castState === CastState.BUFFERING);

  const loadOnReceiver = async (mediaUrl: string, forceReload = false) => {
    if (!mediaUrl || !castManager.isCasting) {
      return;
    }

    const ticket = ++requestSequence;
    const isSameSession = authManager.captureSession();
    const stillOwned = () =>
      mounted && ticket === requestSequence && mediaUrl === assetFileUrl && castManager.isCasting && isSameSession();

    const absoluteHref = new URL(mediaUrl, location.href).href;

    try {
      await castManager.loadMedia(absoluteHref, forceReload);
      if (stillOwned()) {
        onVideoStarted();
      }
    } catch (error) {
      if (stillOwned()) {
        handleError(error, $t('frameleaf_cast_failed'));
      }
    }
  };

  $effect(() => {
    if (assetFileUrl) {
      void loadOnReceiver(assetFileUrl);
    }
  });

  $effect(() => {
    const nextState = castManager.castState;
    const endedNaturally =
      nextState === CastState.IDLE &&
      lastCastState !== null &&
      lastCastState !== CastState.IDLE &&
      lastCastState !== CastState.PAUSED;

    lastCastState = nextState;

    if (endedNaturally) {
      onVideoEnded();
    }
  });

  const togglePlayback = async () => {
    const current = castManager.castState;
    if (current === CastState.PLAYING) {
      castManager.pause();
    } else if (current === CastState.IDLE) {
      await loadOnReceiver(assetFileUrl, true);
    } else {
      castManager.play();
    }
  };

  const handleTimelineSeek = (event: Event) => {
    const target = event.currentTarget as HTMLInputElement;
    castManager.seekTo(Number(target.value));
  };
</script>

<span class="flex items-center space-x-2 text-2xl font-bold text-gray-200">
  <Icon icon={mdiCastConnected} class="text-primary" size="36" />
  <span>{$t('connected_to')} {castManager.receiverName}</span>
</span>

<img src={poster} alt="" class="m-4 rounded-xl" />

<div class="flex place-content-center place-items-center">
  {#if isBuffering}
    <div class="p-3">
      <LoadingSpinner />
    </div>
  {:else}
    <IconButton
      color="primary"
      shape="round"
      variant="ghost"
      icon={isPlaying ? mdiPause : mdiPlay}
      aria-label={$t(isPlaying ? 'pause' : 'play')}
      onclick={() => void togglePlayback()}
    />
  {/if}

  <input
    type="range"
    min="0"
    max={castManager.duration}
    value={castManager.currentTime ?? 0}
    onchange={handleTimelineSeek}
    class="h-4 w-full bg-primary"
  />
</div>
