<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiEyeOffOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { ClassValue } from 'svelte/elements';
  import BrokenAsset from '$lib/components/assets/BrokenAsset.svelte';
  import Image from '$lib/components/Image.svelte';
  import { isPendingPlaceholder } from '$lib/utils/pending-placeholder';

  type ImageThumbnailProps = {
    url: string;
    altText: string | undefined;
    title?: string | null;
    heightStyle?: string | undefined;
    widthStyle: string;
    curve?: boolean;
    shadow?: boolean;
    circle?: boolean;
    hidden?: boolean;
    border?: boolean;
    highlighted?: boolean;
    hiddenIconClass?: string;
    class?: ClassValue;
    brokenAssetClass?: ClassValue;
    /** Custom label shown inside the broken-tile fallback when provided. */
    brokenLabel?: string;
    /** Shows a calm shimmer placeholder and retries periodically while the thumbnail is being generated. */
    pending?: boolean;
    preload?: boolean;
    onComplete?: ((errored: boolean) => void) | undefined;
  };

  const PENDING_RETRY_INTERVAL_MS = 30_000;
  const BACKOFF_INITIAL_MS = 1000;
  const BACKOFF_CAP_MS = 30_000;
  const MAX_PLACEHOLDER_PROBES = 35;

  let {
    url,
    altText,
    title = null,
    heightStyle = undefined,
    widthStyle,
    curve = false,
    shadow = false,
    circle = false,
    hidden = false,
    border = false,
    highlighted = false,
    hiddenIconClass = 'text-white',
    onComplete = undefined,
    class: extraClass = '',
    brokenAssetClass = '',
    brokenLabel = undefined,
    pending = false,
    preload = true,
  }: ImageThumbnailProps = $props();

  let loadState = $state<'loading' | 'loaded' | 'error'>('loading');
  let retryAttempt = $state(0);
  let awaitingPreview = $state(false);
  let probeCount = $state(0);

  $effect(() => {
    void url;
    loadState = 'loading';
    retryAttempt = 0;
    awaitingPreview = false;
    probeCount = 0;
  });

  const appendRetryQuery = (baseUrl: string, count: number) =>
    count > 0 ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}retry=${count}` : baseUrl;

  const requestUrl = $derived(appendRetryQuery(url, retryAttempt));

  // Poll off-screen with exponential backoff while the server responds with a lazy-generation placeholder.
  $effect(() => {
    if (!awaitingPreview || probeCount >= MAX_PLACEHOLDER_PROBES) {
      return;
    }

    const controller = new AbortController();
    let probeImage: HTMLImageElement | undefined;
    const delayMs = Math.min(BACKOFF_INITIAL_MS * 2 ** probeCount, BACKOFF_CAP_MS);

    const timerId = setTimeout(() => {
      const nextRetry = retryAttempt + 1;
      const probe = new globalThis.Image();
      probeImage = probe;

      probe.addEventListener(
        'load',
        () => {
          retryAttempt = nextRetry;
          if (isPendingPlaceholder(probe)) {
            probeCount += 1;
          } else {
            awaitingPreview = false;
            loadState = 'loading';
          }
        },
        { signal: controller.signal },
      );

      probe.addEventListener(
        'error',
        () => {
          retryAttempt = nextRetry;
          awaitingPreview = false;
          loadState = 'loading';
        },
        { signal: controller.signal },
      );

      probe.src = appendRetryQuery(url, nextRetry);
    }, delayMs);

    return () => {
      clearTimeout(timerId);
      controller.abort();
      probeImage?.removeAttribute('src');
    };
  });

  $effect(() => {
    if (loadState !== 'error' || !pending) {
      return;
    }

    const timerId = setTimeout(() => {
      retryAttempt += 1;
      loadState = 'loading';
    }, PENDING_RETRY_INTERVAL_MS);

    return () => clearTimeout(timerId);
  });

  const handleLoadSuccess = () => {
    loadState = 'loaded';
    onComplete?.(false);
  };

  const handleLoadFailure = () => {
    loadState = 'error';
    onComplete?.(true);
  };

  const frameClasses = $derived([
    curve && 'rounded-xl',
    circle && 'rounded-full',
    shadow && 'shadow-lg',
    (circle || !heightStyle) && 'aspect-square',
    border && 'border-3 border-primary/80 hover:border-primary',
    'transition-shadow duration-150',
    highlighted && 'ring-4 ring-primary',
    hidden && 'grayscale-50 opacity-50',
  ]);

  const inlineDimensions = $derived(`width: ${widthStyle}; height: ${heightStyle ?? ''};`);
</script>

{#if loadState === 'error' && pending}
  <span
    data-thumbnail-pending
    class={['fl-thumb-pending', frameClasses, extraClass, brokenAssetClass]}
    style:display="block"
    style:width={widthStyle}
    style:height={heightStyle}
    role="img"
    aria-label={$t('frameleaf_thumbnail_pending')}
  ></span>
{:else if loadState === 'error'}
  <BrokenAsset class={[frameClasses, brokenAssetClass]} width={widthStyle} height={heightStyle} label={brokenLabel} />
{:else if awaitingPreview}
  <span
    data-thumbnail-waiting
    class={['fl-thumb-waiting', frameClasses, extraClass]}
    style:display="block"
    style:width={widthStyle}
    style:height={heightStyle}
    role="img"
    aria-label={$t('frameleaf_thumbnail_pending')}
  ></span>
{:else}
  <Image
    src={requestUrl}
    onLoad={handleLoadSuccess}
    onError={handleLoadFailure}
    onPending={() => (awaitingPreview = true)}
    class={[
      'object-cover',
      pending && loadState === 'loading' ? 'fl-thumb-pending' : 'bg-gray-300 dark:bg-gray-700',
      frameClasses,
      extraClass,
    ]}
    style={inlineDimensions}
    alt={loadState === 'loaded' ? altText : ''}
    draggable={false}
    title={title ?? undefined}
    loading={preload ? 'eager' : 'lazy'}
  />
{/if}

{#if hidden}
  <div class="absolute inset-s-1/2 top-1/2 translate-[-50%] transform">
    <Icon title={title ?? undefined} icon={mdiEyeOffOutline} size="2em" class={hiddenIconClass} />
  </div>
{/if}

<style>
  :global(.fl-thumb-pending) {
    background: linear-gradient(
        100deg,
        transparent 30%,
        color-mix(in srgb, var(--fl-text, rgb(127 127 127)) 5%, transparent) 50%,
        transparent 70%
      )
      0 0 / 220% 100% var(--fl-panel, rgb(127 127 127 / 0.12));
    animation: fl-thumb-pending 1.8s linear infinite;
  }

  @keyframes -global-fl-thumb-pending {
    to {
      background-position: -220% 0;
    }
  }

  :global(.fl-thumb-waiting) {
    background: var(--fl-panel, rgb(127 127 127 / 0.12));
    border: 1px solid var(--fl-border, rgb(127 127 127 / 0.3));
  }

  @media (prefers-reduced-motion: reduce) {
    :global(.fl-thumb-pending) {
      animation: none;
    }
  }
</style>
