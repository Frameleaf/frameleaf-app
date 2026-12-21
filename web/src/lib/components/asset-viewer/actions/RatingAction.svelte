<script lang="ts">
  /**
   * Viewer rating tool and keyboard shortcuts (audit V-3, FL-707 item 14).
   * Keys 1-5 assign a star rating; 0 resets zoom when zoomed in or clears the rating at fit.
   * When rendered with `keysOnly`, only keyboard shortcuts are active and no toolbar button appears.
   */
  import { shortcuts, type ShortcutOptions } from '$lib/actions/shortcut';
  import { AssetAction } from '$lib/constants';
  import { getExifRating } from '$lib/frameleaf/rating';
  import { readingKey } from '$lib/frameleaf/reading-direction';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { updateAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon, IconButton } from '@frameleaf/ui';
  import { mdiStar, mdiStarOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { OnAction } from './action';

  type RatingActionProps = {
    asset: AssetResponseDto;
    onAction: OnAction;
    /** FL-707 item 14: bind only 0-5 shortcuts without rendering a top-bar star button. */
    keysOnly?: boolean;
  };

  let { asset, onAction, keysOnly = false }: RatingActionProps = $props();

  const STAR_VALUES = [1, 2, 3, 4, 5] as const;

  let isMounted = true;
  $effect(() => () => {
    isMounted = false;
  });

  let isPopoverOpen = $state(false);
  let containerEl: HTMLDivElement | undefined = $state();
  let popoverEl: HTMLDivElement | undefined = $state();

  /** Fixed viewport placement so a horizontally scrollable toolbar never clips the popover. */
  let popoverCoords = $state<{ top?: number; bottom?: number; right: number }>({ right: 0 });

  const ratingsEnabled = $derived(authManager.authenticated && authManager.preferences.ratings.enabled);

  const activeRating = $derived.by(() => {
    const numeric = Number(getExifRating(asset.exifInfo) ?? 0);
    return Number.isSafeInteger(numeric) && numeric >= -1 && numeric <= 5 ? numeric : 0;
  });

  const formattedRating = $derived.by(() => {
    if (activeRating === -1) {
      return $t('frameleaf_library_rating_rejected');
    }
    if (activeRating === 0) {
      return $t('frameleaf_viewer_not_rated');
    }
    return $t('frameleaf_viewer_stars', { values: { count: activeRating } });
  });

  const triggerLabel = $derived($t('frameleaf_viewer_rating_label', { values: { rating: formattedRating } }));

  const ratingShortcuts = $derived<ShortcutOptions[]>(
    ratingsEnabled
      ? [
          {
            shortcut: { key: '0' },
            onShortcut: () => {
              if (assetViewerManager.zoom > 1) {
                assetViewerManager.animatedZoom(1);
              } else {
                void applyRating(null);
              }
            },
          },
          ...STAR_VALUES.map((stars) => ({
            shortcut: { key: String(stars) },
            onShortcut: () => void applyRating(stars),
          })),
        ]
      : [],
  );

  function queryTriggerButton() {
    return containerEl?.querySelector<HTMLButtonElement>('button[aria-haspopup]');
  }

  function updatePopoverPosition() {
    const trigger = queryTriggerButton();
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - rect.right);
    popoverCoords =
      rect.top > window.innerHeight / 2
        ? { bottom: window.innerHeight - rect.top + 6, right }
        : { top: rect.bottom + 6, right };
  }

  function dismissPopover(restoreFocus: boolean) {
    isPopoverOpen = false;
    if (restoreFocus) {
      queryTriggerButton()?.focus();
    }
  }

  function togglePopover() {
    if (!isPopoverOpen) {
      updatePopoverPosition();
    }
    isPopoverOpen = !isPopoverOpen;
  }

  async function applyRating(nextRating: number | null) {
    const targetId = asset.id;
    const isSameSession = authManager.captureSession();
    const isStillActive = () => isMounted && asset.id === targetId && isSameSession();

    try {
      await updateAsset({ id: targetId, updateAssetDto: { rating: nextRating } });
      if (!isStillActive()) {
        return;
      }

      const updatedAsset: AssetResponseDto = {
        ...asset,
        exifInfo: {
          ...asset.exifInfo,
          rating: nextRating,
          isRejected: nextRating === -1,
        },
      };
      asset = updatedAsset;

      onAction({
        type: AssetAction.RATING,
        asset: toTimelineAsset(updatedAsset),
        rating: nextRating,
      });
    } catch (error) {
      if (isStillActive()) {
        handleError(error, $t('errors.unable_to_set_rating'));
      }
    }
  }

  function selectStar(star: number) {
    dismissPopover(true);
    void applyRating(star === activeRating ? null : star);
  }

  $effect(() => {
    if (isPopoverOpen) {
      popoverEl?.querySelector<HTMLButtonElement>('button[aria-pressed="true"], button')?.focus();
    }
  });

  function handlePopoverKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismissPopover(true);
      return;
    }

    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const controls = [...(popoverEl?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    if (controls.length === 0) {
      return;
    }
    const currentIndex = controls.indexOf(document.activeElement as HTMLButtonElement);
    const delta = readingKey(event.key) === 'ArrowRight' ? 1 : -1;
    controls[(currentIndex + delta + controls.length) % controls.length]?.focus();
  }

  function handleOutsidePointerDown(event: PointerEvent) {
    if (isPopoverOpen && containerEl && !containerEl.contains(event.target as Node)) {
      isPopoverOpen = false;
    }
  }
</script>

<svelte:window onresize={() => isPopoverOpen && updatePopoverPosition()} />

<svelte:document onpointerdown={handleOutsidePointerDown} use:shortcuts={ratingShortcuts} />

{#if ratingsEnabled && !keysOnly}
  <div class="fl-rating-wrap" bind:this={containerEl}>
    <IconButton
      color="secondary"
      shape="round"
      variant="ghost"
      icon={activeRating > 0 ? mdiStar : mdiStarOutline}
      aria-label={triggerLabel}
      title={triggerLabel}
      aria-haspopup="true"
      aria-expanded={isPopoverOpen}
      class={isPopoverOpen || activeRating > 0 ? 'fl-rating-active' : undefined}
      onclick={togglePopover}
      data-testid="viewer-rating-button"
    />
    {#if isPopoverOpen}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="fl-rating-popover fl-continuous-corners"
        role="group"
        aria-label={$t('frameleaf_viewer_rate_item')}
        bind:this={popoverEl}
        style:top={popoverCoords.top === undefined ? undefined : `${popoverCoords.top}px`}
        style:bottom={popoverCoords.bottom === undefined ? undefined : `${popoverCoords.bottom}px`}
        style:right="{popoverCoords.right}px"
        onkeydown={handlePopoverKeydown}
      >
        <div class="fl-stars" role="group" aria-label={$t('frameleaf_info_rating')}>
          {#each STAR_VALUES as star (star)}
            <button
              type="button"
              class:filled={star <= activeRating}
              aria-label={$t('frameleaf_viewer_rate_stars', { values: { count: star } })}
              aria-pressed={star === activeRating}
              onclick={() => selectStar(star)}
            >
              <Icon icon={star <= activeRating ? mdiStar : mdiStarOutline} size="22" aria-hidden />
            </button>
          {/each}
          <button
            type="button"
            class="fl-stars-clear"
            disabled={!activeRating}
            onclick={() => selectStar(activeRating)}
          >
            {$t('clear')}
          </button>
        </div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .fl-rating-wrap {
    position: relative;
  }

  .fl-rating-wrap :global(.fl-rating-active) {
    background: color-mix(in srgb, var(--fl-viewer-text) 7%, transparent);
  }

  .fl-rating-popover {
    position: fixed;
    z-index: 6;
    padding: var(--fl-space-3);
    background: var(--fl-viewer-raised);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
    animation: fl-rating-pop var(--fl-motion, 220ms) var(--fl-ease, ease);
  }

  @keyframes fl-rating-pop {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  .fl-stars {
    display: flex;
    align-items: center;
    gap: var(--fl-space-half);
  }

  .fl-stars button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: var(--fl-viewer-muted);
    cursor: pointer;
    transition: transform var(--fl-motion-fast, 150ms) var(--fl-ease, ease);
  }

  .fl-stars button.filled {
    color: var(--fl-warning);
  }

  .fl-stars button:hover:not(:disabled) {
    transform: scale(1.12);
    color: var(--fl-warning);
  }

  .fl-stars .fl-stars-clear {
    width: auto;
    margin-inline-start: var(--fl-space-2);
    padding: 0 var(--fl-space-3);
    font: inherit;
    font-size: var(--fl-font-small);
    color: var(--fl-viewer-muted);
  }

  .fl-stars .fl-stars-clear:hover:not(:disabled) {
    transform: none;
    color: var(--fl-viewer-text);
    background: color-mix(in srgb, var(--fl-viewer-text) 6%, transparent);
  }

  .fl-stars .fl-stars-clear:disabled {
    cursor: default;
    opacity: 0.5;
  }

  @media (prefers-reduced-motion: reduce) {
    .fl-rating-popover {
      animation-name: fl-rating-fade;
    }

    .fl-stars button:hover:not(:disabled) {
      transform: none;
    }

    @keyframes fl-rating-fade {
      from {
        opacity: 0;
      }
    }
  }
</style>
