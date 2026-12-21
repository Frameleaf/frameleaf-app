<script lang="ts">
  /**
   * FL-1936: a text card as a page of its own in the viewer, between the photos it sits between (prototype
   * `notes/album-actions`, "text-cards-viewer", `TextCardViewer`). The viewer draws it over the open photo
   * (`AssetViewer` `ownPage`), so a slideshow shows it for one slide and the arrows step through it like a photo.
   *
   * A card is not a photo: nothing that acts on a photo is offered here, and while the page is up the keys
   * that would act on the photo underneath (favourite, delete, information …) go nowhere. ← → browse and Esc
   * closes, as on a photo; a slideshow keeps Space and S.
   */
  import { isDialogOpen, isTypingTarget } from '$lib/frameleaf/viewer-keys';
  import type { ViewerPosition } from '$lib/frameleaf/viewer-position';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiChevronLeft, mdiChevronRight, mdiPencilOutline } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    card: { id: string; heading: string; body: string };
    /** Where the card sits among the album's photos and cards ("10 of 20"). */
    position?: ViewerPosition | null;
    hasPrevious?: boolean;
    hasNext?: boolean;
    /** A slideshow is running: it keeps its own keys (Space, S). */
    slideshow?: boolean;
    onStep: (order: 'previous' | 'next') => void;
    onClose: () => void;
    /** Owners and editors only: open the card's editor. Nobody else is given this. */
    onEdit?: () => void;
  }

  let {
    card,
    position = null,
    hasPrevious = true,
    hasNext = true,
    slideshow = false,
    onStep,
    onClose,
    onEdit,
  }: Props = $props();

  const uid = $props.id();
  const titleId = `${uid}-title`;
  const headingId = `${uid}-heading`;

  // The page takes focus when it arrives, so a screen reader reads the card and Tab starts from it.
  let article = $state<HTMLElement>();
  $effect(() => {
    void card.id;
    void tick().then(() => article?.focus({ preventScroll: true }));
  });
  // When the card goes, focus stays in the viewer rather than falling to the page body.
  $effect(() => () => {
    const viewer = article?.closest<HTMLElement>('#frameleaf-asset-viewer');
    if (
      viewer &&
      (!document.activeElement || document.activeElement === document.body || article?.contains(document.activeElement))
    ) {
      queueMicrotask(() => {
        if (document.activeElement === document.body || !document.activeElement) {
          viewer.focus({ preventScroll: true });
        }
      });
    }
  });

  const PASSED = new Set(['ArrowLeft', 'ArrowRight', 'Escape', 'Tab']);
  /** The viewer's photo shortcuts never reach the photo under a card; browsing and closing do. */
  const guardKeys = (event: KeyboardEvent) => {
    // FL-1936: shortcuts with Cmd, Ctrl or Alt stop here too (copy and the command palette would act on the
    // photo under the card); the browser's own handling of the key is left alone.
    if (PASSED.has(event.key)) {
      return;
    }
    if (slideshow && [' ', 's', 'S'].includes(event.key)) {
      return;
    }
    if (isTypingTarget(event.target) || isDialogOpen()) {
      return;
    }
    event.stopPropagation();
  };

  // A sideways swipe browses, as it does on a photo.
  let swipe: { id: number; x: number; y: number } | undefined;
  const SWIPE_PX = 60;
  const onPointerUp = (event: PointerEvent) => {
    const start = swipe;
    swipe = undefined;
    if (start?.id !== event.pointerId || event.pointerType === 'mouse') {
      return;
    }
    const dx = event.clientX - start.x;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(event.clientY - start.y)) {
      return;
    }
    const forward = dx < 0 === (getComputedStyle(event.currentTarget as Element).direction !== 'rtl');
    onStep(forward ? 'next' : 'previous');
  };
</script>

<svelte:window onkeydowncapture={guardKeys} />

<div class="fl-card-page" data-testid="text-card-page">
  <header class="fl-card-page-header" data-viewer-chrome="header">
    <button
      type="button"
      class="fl-card-page-tool"
      aria-label={$t('frameleaf_viewer_close_label')}
      title={$t('frameleaf_viewer_close')}
      onclick={onClose}
    >
      <Icon icon={mdiArrowLeft} size="21" aria-hidden />
    </button>
    <div class="fl-card-page-title">
      <strong id={titleId}>{$t('frameleaf_album_text_card_body')}</strong>
      {#if position}
        <small aria-live="polite" data-testid="text-card-page-position">
          {$t('frameleaf_viewer_position', { values: { index: position.index + 1, total: position.total } })}
        </small>
      {/if}
    </div>
    {#if onEdit}
      <button
        type="button"
        class="fl-card-page-tool"
        aria-label={$t('frameleaf_album_text_card_edit')}
        title={$t('edit')}
        onclick={onEdit}
      >
        <Icon icon={mdiPencilOutline} size="21" aria-hidden />
      </button>
    {/if}
  </header>

  <!-- The pointer handlers only add a swipe; the arrows and the keys do the same for everyone else. -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fl-card-page-canvas"
    onpointerdown={(event) => (swipe = { id: event.pointerId, x: event.clientX, y: event.clientY })}
    onpointerup={onPointerUp}
    onpointercancel={() => (swipe = undefined)}
  >
    <!-- Plain text, never markup: Svelte escapes it, and new lines are kept by the style. -->
    <article bind:this={article} tabindex="-1" aria-labelledby={card.heading ? headingId : titleId}>
      {#if card.heading}<h2 id={headingId}>{card.heading}</h2>{/if}
      {#if card.body}<p>{card.body}</p>{/if}
    </article>
    {#if hasPrevious}
      <button
        type="button"
        class="fl-card-page-tool fl-card-page-side is-previous"
        aria-label={$t('frameleaf_memories_previous_item')}
        title={$t('frameleaf_memories_previous_item')}
        data-viewer-chrome
        onclick={() => onStep('previous')}
      >
        <Icon icon={mdiChevronLeft} size="21" aria-hidden />
      </button>
    {/if}
    {#if hasNext}
      <button
        type="button"
        class="fl-card-page-tool fl-card-page-side is-next"
        aria-label={$t('frameleaf_memories_next_item')}
        title={$t('frameleaf_memories_next_item')}
        data-viewer-chrome
        onclick={() => onStep('next')}
      >
        <Icon icon={mdiChevronRight} size="21" aria-hidden />
      </button>
    {/if}
  </div>

  <footer class="fl-card-page-footer" data-viewer-chrome="footer">
    <span>{$t('frameleaf_album_text_card_page_hint')}</span>
    <span class="fl-card-page-keys">{$t('frameleaf_album_text_card_page_keys')}</span>
  </footer>
</div>

<style>
  .fl-card-page {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    width: 100%;
    height: 100%;
    background: var(--fl-viewer-canvas);
    color: var(--fl-viewer-text);
  }

  /* The photo pages' header (AssetViewerNavBar `.fl-viewer-header`): 64px, Close first, then the title. */
  .fl-card-page-header {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 64px;
    padding: max(var(--fl-space-2), env(safe-area-inset-top)) max(var(--fl-space-4), env(safe-area-inset-right))
      var(--fl-space-2) max(var(--fl-space-3), env(safe-area-inset-left));
    border-bottom: 1px solid var(--fl-viewer-border);
    background: color-mix(in srgb, var(--fl-viewer-panel) 60%, transparent);
  }

  .fl-card-page-title {
    display: flex;
    flex: 1;
    align-items: baseline;
    gap: var(--fl-space-2);
    min-width: 0;
  }

  .fl-card-page-title strong {
    font-size: var(--fl-font-size);
    font-weight: 600;
  }

  .fl-card-page-title small {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }

  .fl-card-page-tool {
    display: inline-grid;
    flex-shrink: 0;
    place-items: center;
    width: var(--fl-control-target);
    height: var(--fl-control-target);
    border-radius: var(--fl-radius-control);
    color: var(--fl-viewer-text);
    cursor: pointer;
  }

  .fl-card-page-tool:hover {
    background: var(--fl-viewer-raised);
  }

  .fl-card-page-tool:focus-visible,
  .fl-card-page-canvas article:focus-visible {
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: var(--fl-focus-offset);
  }

  .fl-card-page-canvas {
    position: relative;
    display: grid;
    place-items: center;
    padding: var(--fl-space-12) calc(var(--fl-space-16) + var(--fl-space-8));
    overflow: auto;
    touch-action: pan-y;
  }

  .fl-card-page-canvas article {
    max-width: 720px;
    border-radius: var(--fl-radius-card);
    text-align: center;
  }

  .fl-card-page-canvas h2 {
    margin: 0;
    font-size: clamp(28px, 4vw, 44px);
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
    overflow-wrap: anywhere;
    text-wrap: balance;
  }

  .fl-card-page-canvas p {
    margin: var(--fl-space-5) 0 0;
    font-size: var(--fl-font-title);
    line-height: 1.6;
    opacity: 0.8;
    overflow-wrap: anywhere;
    white-space: pre-line;
  }

  .fl-card-page-canvas article > :first-child {
    margin-top: 0;
  }

  /* The side arrows always show on a card page: there is no photo for them to stay out of the way of. */
  .fl-card-page-side {
    position: absolute;
    top: 50%;
    border: 1px solid var(--fl-viewer-border);
    background: var(--fl-viewer-panel);
    translate: 0 -50%;
  }

  .fl-card-page-side.is-previous {
    inset-inline-start: var(--fl-space-4);
  }

  .fl-card-page-side.is-next {
    inset-inline-end: var(--fl-space-4);
  }

  /* The chevrons point the way the page reads. */
  :global([dir='rtl']) .fl-card-page-side :global(svg) {
    transform: scaleX(-1);
  }

  .fl-card-page-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    min-height: 60px;
    padding: var(--fl-space-3) max(var(--fl-space-6), env(safe-area-inset-right))
      max(var(--fl-space-3), env(safe-area-inset-bottom)) max(var(--fl-space-6), env(safe-area-inset-left));
    border-top: 1px solid var(--fl-viewer-border);
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
  }

  .fl-card-page-keys {
    white-space: nowrap;
  }

  /* A tap during a slideshow tucks the viewer's controls away (AssetViewer `.chrome-hidden`); the page's go with them. */
  .fl-card-page [data-viewer-chrome] {
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  :global(.chrome-hidden) .fl-card-page [data-viewer-chrome] {
    opacity: 0;
    pointer-events: none;
  }

  @media (max-width: 700px) {
    .fl-card-page-canvas {
      padding: var(--fl-space-8) var(--fl-space-16);
    }

    .fl-card-page-canvas p {
      font-size: var(--fl-font-headline);
    }

    /* No keyboard on a phone: the hint about the keys leaves. */
    .fl-card-page-keys {
      display: none;
    }
  }
</style>
