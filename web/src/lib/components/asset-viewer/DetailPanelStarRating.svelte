<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  /**
   * Information panel inline star rating editor (FL-36, FL-83, audit V-20).
   * Shown for owned, non-trashed items when ratings are enabled in user preferences.
   */
  import ViewerInlineEditError from '$lib/components/frameleaf/ViewerInlineEditError.svelte';
  import StarRating, { type Rating } from '$lib/elements/StarRating.svelte';
  import { classifyInlineEditError, inlineEditRecovery, type InlineEditFailure } from '$lib/frameleaf/inline-edit';
  import { getExifRating } from '$lib/frameleaf/rating';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handlePromiseError } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { getAssetInfo, updateAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { Text } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';

  type DetailPanelStarRatingProps = {
    asset: AssetResponseDto;
    isOwner: boolean;
    onAssetRefresh?: (asset: AssetResponseDto) => void;
  };

  const { asset, isOwner, onAssetRefresh }: DetailPanelStarRatingProps = $props();

  const currentRating = $derived(getExifRating(asset.exifInfo) as Rating);
  const canRender = $derived(
    isOwner &&
      !asset.isTrashed &&
      !authManager.isSharedLink &&
      authManager.authenticated &&
      authManager.preferences.ratings.enabled,
  );

  let editError = $state<InlineEditFailure | null>(null);
  let saving = $state(false);
  let retryValue = $state<Rating | null>(null);

  let mounted = true;
  let viewEpoch = 0;
  let trackedAssetId: string | undefined;

  $effect(() => () => {
    mounted = false;
  });

  $effect.pre(() => {
    const currentId = asset.id;
    if (currentId === trackedAssetId) {
      return;
    }
    trackedAssetId = currentId;
    viewEpoch += 1;
    editError = null;
    retryValue = null;
    saving = false;
  });

  function guardActiveView() {
    const epoch = viewEpoch;
    const targetId = asset.id;
    const isSameSession = authManager.captureSession();
    return () => mounted && epoch === viewEpoch && asset.id === targetId && isSameSession();
  }

  async function saveRating(nextRating: Rating) {
    const isStillCurrent = guardActiveView();
    saving = true;
    retryValue = nextRating;

    try {
      await updateAsset({ id: asset.id, updateAssetDto: { rating: nextRating } });
      if (!isStillCurrent()) {
        return;
      }
      editError = null;
      retryValue = null;
      onAssetRefresh?.({
        ...asset,
        exifInfo: { ...asset.exifInfo, rating: nextRating, isRejected: nextRating === -1 },
      });
    } catch (error) {
      if (!isStillCurrent()) {
        return;
      }
      editError = classifyInlineEditError(error);
      handleError(error, $t('errors.cant_apply_changes'));
    } finally {
      if (isStillCurrent()) {
        saving = false;
      }
    }
  }

  async function reloadAsset() {
    const isStillCurrent = guardActiveView();
    try {
      const refreshed = await getAssetInfo({ id: asset.id });
      if (!isStillCurrent()) {
        return;
      }
      editError = null;
      retryValue = null;
      onAssetRefresh?.(refreshed);
    } catch (error) {
      if (isStillCurrent()) {
        handleError(error, $t('frameleaf_info_error_reload_failed'));
      }
    }
  }

  const recoveryAction = $derived(editError ? inlineEditRecovery(editError) : null);
  const retryHandler = $derived.by(() => {
    const pendingRating = retryValue;
    if (recoveryAction !== 'retry' || pendingRating === null) {
      return undefined;
    }
    return () => handlePromiseError(saveRating(pendingRating));
  });
</script>

{#if canRender}
  <section data-testid="frameleaf-info-rating">
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading">{$t('frameleaf_info_rating')}</h3>
    </div>

    <div class={['flex items-center gap-2', look.isAdvanced && 'flex-wrap']}>
      {#if currentRating === -1}
        <Text color="muted">{$t('frameleaf_library_rating_rejected')}</Text>
      {/if}
      {#key asset.id}
        <StarRating rating={currentRating} onRating={(value) => handlePromiseError(saveRating(value))} />
      {/key}
      <button
        type="button"
        class="fl-stars-clear"
        disabled={!currentRating || saving}
        onclick={() => handlePromiseError(saveRating(null))}
      >
        {$t('clear')}
      </button>
      {#if look.isAdvanced}
        <button
          type="button"
          class="fl-stars-clear"
          aria-pressed={currentRating === -1}
          disabled={saving}
          onclick={() => handlePromiseError(saveRating(currentRating === -1 ? null : -1))}
        >
          {$t('frameleaf_photography_reject')}
        </button>
      {/if}
    </div>

    {#if editError}
      <ViewerInlineEditError
        failure={editError}
        busy={saving}
        onRetry={retryHandler}
        onReload={recoveryAction === 'reload' ? () => handlePromiseError(reloadAsset()) : undefined}
      />
    {/if}
  </section>
{/if}

<style>
  [data-testid='frameleaf-info-rating'] :global([data-testid='star-container']) {
    gap: var(--fl-space-half);
  }

  [data-testid='frameleaf-info-rating'] :global([data-testid='star']) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: var(--fl-radius-control);
    color: var(--fl-viewer-muted);
    transition:
      transform var(--fl-motion-fast) var(--fl-ease),
      color var(--fl-motion-fast) var(--fl-ease);
  }

  [data-testid='frameleaf-info-rating'] :global([data-testid='star'].filled) {
    color: var(--fl-warning);
  }

  [data-testid='frameleaf-info-rating'] :global([data-testid='star']:hover) {
    transform: scale(1.12);
  }

  @media (pointer: coarse) {
    [data-testid='frameleaf-info-rating'] :global([data-testid='star']) {
      width: 40px;
      height: 40px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    [data-testid='frameleaf-info-rating'] :global([data-testid='star']:hover) {
      transform: none;
    }
  }

  .fl-stars-clear {
    margin-inline-start: var(--fl-space-2);
    min-height: 30px;
    padding: 0 var(--fl-space-3);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: var(--fl-viewer-muted);
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }

  .fl-stars-clear:hover:not(:disabled) {
    color: var(--fl-viewer-text);
    background: color-mix(in srgb, var(--fl-viewer-text) 6%, transparent);
  }

  .fl-stars-clear:disabled {
    cursor: default;
    opacity: 0.5;
  }
</style>
