<script lang="ts" module>
  // Browsers coalesce duplicate image URL fetches across mounted <img> elements.
  // Track active mount counts so an in-flight request is only cancelled once the last consumer detaches.
  const activeUrlCounts = new Map<string, number>();
  const scheduledCancels = new Set<string>();
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { HTMLImgAttributes } from 'svelte/elements';
  import { isFirefox } from '$lib/utils/asset-utils';
  import { isPendingPlaceholder } from '$lib/utils/pending-placeholder';
  import { cancelImageUrl } from '$lib/utils/sw-messaging';

  type ImageProps = Omit<HTMLImgAttributes, 'onload' | 'onerror'> & {
    src: string | undefined;
    onStart?: () => void;
    onLoad?: () => void;
    onError?: (error: Error) => void;
    /** FL-980: invoked when the server returns a pending placeholder instead of a ready image. */
    onPending?: () => void;
    ref?: HTMLImageElement;
  };

  let { src, onStart, onLoad, onError, onPending, ref = $bindable(), ...imgAttrs }: ImageProps = $props();

  let activeSrc = $state<string | undefined>();
  let isReady = $state(false);
  let isUnmounted = false;

  $effect(() => {
    const nextUrl = src;
    activeSrc = nextUrl;
    isReady = false;

    if (nextUrl === undefined) {
      return;
    }

    untrack(() => {
      onStart?.();
    });

    if (isUnmounted) {
      return;
    }

    activeUrlCounts.set(nextUrl, (activeUrlCounts.get(nextUrl) ?? 0) + 1);

    return () => {
      const nextCount = (activeUrlCounts.get(nextUrl) ?? 1) - 1;
      if (nextCount > 0) {
        activeUrlCounts.set(nextUrl, nextCount);
        return;
      }

      activeUrlCounts.delete(nextUrl);
      if (scheduledCancels.has(nextUrl)) {
        return;
      }

      scheduledCancels.add(nextUrl);
      // Defer cancellation by one macrotask so a replacement element mounting in the same update retains the request.
      setTimeout(() => {
        scheduledCancels.delete(nextUrl);
        if (!activeUrlCounts.has(nextUrl)) {
          cancelImageUrl(nextUrl);
        }
      }, 0);
    };
  });

  onDestroy(() => {
    isUnmounted = true;
  });

  const isCurrentElement = (target: HTMLImageElement, expectedSrc: string | undefined) =>
    !isUnmounted && Boolean(expectedSrc) && target === ref && target.getAttribute('src') === expectedSrc;

  const finalizeImageLoad = (target: HTMLImageElement) => {
    if (src !== activeSrc || !isCurrentElement(target, activeSrc)) {
      return;
    }

    if (isPendingPlaceholder(target)) {
      if (onPending) {
        onPending();
      } else {
        onError?.(new Error(`Image is still being made: ${src}`));
      }
      return;
    }

    isReady = true;
    onLoad?.();
  };

  const onImgLoad = (event: Event) => {
    const target = event.currentTarget as HTMLImageElement;
    if (!isCurrentElement(target, src)) {
      return;
    }

    if (isFirefox) {
      const done = () => finalizeImageLoad(target);
      void target.decode().then(done).catch(done);
      return;
    }

    finalizeImageLoad(target);
  };

  const onImgError = (event: Event) => {
    const target = event.currentTarget as HTMLImageElement;
    if (!isCurrentElement(target, src)) {
      return;
    }

    onError?.(new Error(`Failed to load image: ${src}`));
  };
</script>

{#if activeSrc}
  {#key activeSrc}
    <img
      bind:this={ref}
      src={activeSrc}
      {...imgAttrs}
      style:visibility={isFirefox && !isReady ? 'hidden' : undefined}
      onload={onImgLoad}
      onerror={onImgError}
    />
  {/key}
{/if}
