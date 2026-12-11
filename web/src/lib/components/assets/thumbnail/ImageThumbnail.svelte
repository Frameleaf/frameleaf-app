<script lang="ts">
  import BrokenAsset from '$lib/components/assets/BrokenAsset.svelte';
  import Image from '$lib/components/Image.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiEyeOffOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { ClassValue } from 'svelte/elements';

  interface Props {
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
    /** What the tile says when the picture can't be shown; "Error loading image" unless given. */
    brokenLabel?: string;
    /**
     * FL-1409: the photo is still waiting for its thumbnail. Until it loads the tile is a calm, slowly moving
     * placeholder, never the broken-image tile, and it asks for the picture again by itself.
     */
    pending?: boolean;
    preload?: boolean;
    onComplete?: ((errored: boolean) => void) | undefined;
  }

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
    class: imageClass = '',
    brokenAssetClass = '',
    brokenLabel = undefined,
    pending = false,
    preload = true,
  }: Props = $props();

  /** A photo that is getting ready is asked for again this often. */
  const PENDING_RETRY_MS = 30_000;
  /**
   * FL-980: a library that makes previews when first viewed answers with a 1×1 placeholder while it makes one.
   * The tile is a plain square meanwhile and asks again after 1, 2, 4, 8, 16 and then every 30 seconds, eight
   * times at most; scrolling back to it starts again.
   */
  const WAIT_FIRST_MS = 1000;
  const WAIT_MAX_MS = 30_000;
  const WAIT_TRIES = 8;

  let phase = $state<'loading' | 'loaded' | 'error'>('loading');
  let attempt = $state(0);
  let waiting = $state(false);
  let waits = $state(0);
  let image = $state<HTMLImageElement>();
  $effect(() => {
    void url;
    phase = 'loading';
    attempt = 0;
    waiting = false;
    waits = 0;
  });
  // Its thumbnail may be ready by now: a new address, so the browser asks the server again.
  const withRetry = (base: string, retry: number) =>
    retry > 0 ? `${base}${base.includes('?') ? '&' : '?'}retry=${retry}` : base;
  const source = $derived(withRetry(url, attempt));

  /** The server's stand-in while it makes a first-view thumbnail: one pixel. A real thumbnail never is. */
  const isPlaceholder = (element: HTMLImageElement | undefined) =>
    element?.naturalWidth === 1 && element.naturalHeight === 1;

  // FL-980: behind the plain square, ask again off screen; the tile shows the picture once a real one comes back.
  $effect(() => {
    if (!waiting || waits >= WAIT_TRIES) {
      return;
    }
    const stop = new AbortController();
    let probe: HTMLImageElement | undefined;
    const timer = setTimeout(
      () => {
        const next = attempt + 1;
        // The browser's image, not this file's Image component.
        const asked = new globalThis.Image();
        probe = asked;
        asked.addEventListener(
          'load',
          () => {
            attempt = next;
            if (isPlaceholder(asked)) {
              waits += 1;
            } else {
              waiting = false;
              phase = 'loading';
            }
          },
          { signal: stop.signal },
        );
        // Not a picture any more: the tile asks once more itself and shows what that gives.
        asked.addEventListener(
          'error',
          () => {
            attempt = next;
            waiting = false;
            phase = 'loading';
          },
          { signal: stop.signal },
        );
        asked.src = withRetry(url, next);
      },
      Math.min(WAIT_FIRST_MS * 2 ** waits, WAIT_MAX_MS),
    );
    return () => {
      // Gone from the screen, or answered: nothing more from this one.
      clearTimeout(timer);
      stop.abort();
      probe?.removeAttribute('src');
    };
  });
  $effect(() => {
    if (phase !== 'error' || !pending) {
      return;
    }
    const timer = setTimeout(() => {
      attempt += 1;
      phase = 'loading';
    }, PENDING_RETRY_MS);
    return () => clearTimeout(timer);
  });

  const setLoaded = () => {
    if (isPlaceholder(image)) {
      waiting = true;
      return;
    }
    phase = 'loaded';
    onComplete?.(false);
  };

  const setErrored = () => {
    phase = 'error';
    onComplete?.(true);
  };

  let sharedClasses = $derived([
    curve && 'rounded-xl',
    circle && 'rounded-full',
    shadow && 'shadow-lg',
    (circle || !heightStyle) && 'aspect-square',
    border && 'border-3 border-immich-dark-primary/80 hover:border-immich-primary',
    'transition-shadow duration-150',
    highlighted && 'ring-4 ring-immich-primary dark:ring-immich-dark-primary',
    hidden && 'grayscale-50 opacity-50',
  ]);

  let style = $derived(`width: ${widthStyle}; height: ${heightStyle ?? ''};`);
</script>

{#if phase === 'error' && pending}
  <span
    data-thumbnail-pending
    class={['fl-thumb-pending', sharedClasses, imageClass, brokenAssetClass]}
    style:display="block"
    style:width={widthStyle}
    style:height={heightStyle}
    role="img"
    aria-label={$t('frameleaf_thumbnail_pending')}
  ></span>
{:else if phase === 'error'}
  <BrokenAsset class={[sharedClasses, brokenAssetClass]} width={widthStyle} height={heightStyle} label={brokenLabel} />
{:else if waiting}
  <span
    data-thumbnail-waiting
    class={['fl-thumb-waiting', sharedClasses, imageClass]}
    style:display="block"
    style:width={widthStyle}
    style:height={heightStyle}
    role="img"
    aria-label={$t('frameleaf_thumbnail_pending')}
  ></span>
{:else}
  <Image
    bind:ref={image}
    src={source}
    onLoad={setLoaded}
    onError={setErrored}
    class={[
      'object-cover',
      pending && phase === 'loading' ? 'fl-thumb-pending' : 'bg-gray-300 dark:bg-gray-700',
      sharedClasses,
      imageClass,
    ]}
    {style}
    alt={phase === 'loaded' ? altText : ''}
    draggable={false}
    title={title ?? undefined}
    loading={preload ? 'eager' : 'lazy'}
  />
{/if}

{#if hidden}
  <div class="absolute inset-s-1/2 top-1/2 translate-[-50%] transform">
    <!-- TODO fix `title` type -->
    <Icon title={title ?? undefined} icon={mdiEyeOffOutline} size="2em" class={hiddenIconClass} />
  </div>
{/if}

<style>
  /*
   * FL-1409 (prototype messy-1110.css `.at-pending`): a photo that is getting ready. The tile's own fill with a
   * slow band of light across it; still under reduced motion. Global: the loading <img> is Image.svelte's element.
   */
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
  /* FL-980 (prototype library.css `.lib-lazy-wait`): waiting for a first-view preview, a plain square. */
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
