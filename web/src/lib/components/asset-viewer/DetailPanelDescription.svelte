<script lang="ts">
  /**
   * Information panel inline description editor with AI/manual provenance badge (FL-36).
   * Commits on blur or Enter, reverts on Escape, and surfaces inline retry/reload recovery on errors.
   */
  import { shortcuts, type ShortcutOptions } from '$lib/actions/shortcut';
  import ViewerInlineEditError from '$lib/components/frameleaf/ViewerInlineEditError.svelte';
  import type { DescriptionReview } from '$lib/frameleaf/info-panel';
  import { classifyInlineEditError, inlineEditRecovery, type InlineEditFailure } from '$lib/frameleaf/inline-edit';
  import { isSavingThroughSpace, saveThroughSpace, spaceDetails } from '$lib/frameleaf/space-details.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handlePromiseError } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { getAssetInfo, updateAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon, Textarea, toastManager } from '@frameleaf/ui';
  import { mdiPencilOutline, mdiShimmer } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import { fromAction } from 'svelte/attachments';

  type DetailPanelDescriptionProps = {
    asset: AssetResponseDto;
    isOwner: boolean;
    /** Provenance metadata reported by the enrichment card. */
    review?: DescriptionReview | null;
    onAssetRefresh?: (asset: AssetResponseDto) => void;
    /** FL-707 item 13: AI evidence controls rendered below the description editor. */
    evidence?: Snippet;
    /** A control at the end of the heading row (2.0: write the description again). */
    headingAction?: Snippet;
  };

  const {
    asset,
    isOwner,
    review = null,
    onAssetRefresh,
    evidence,
    headingAction,
  }: DetailPanelDescriptionProps = $props();

  const fieldId = $props.id();

  const provenanceSource = $derived(review?.source ?? 'none');
  const confidencePercent = $derived(review?.confidencePercent ?? null);
  const aiModelSummary = $derived.by(() => {
    const segments: string[] = [];
    if (review?.modelName) {
      segments.push(review.modelName);
    }
    if (confidencePercent !== null) {
      segments.push($t('frameleaf_info_confidence', { values: { percent: confidencePercent } }));
    }
    return segments.join(' · ');
  });
  const aiTooltip = $derived(
    aiModelSummary ? `${$t('frameleaf_info_written_by_ai')} · ${aiModelSummary}` : $t('frameleaf_info_written_by_ai'),
  );

  // Writable derived resets automatically whenever asset or its stored description updates.
  let draftText = $derived(asset.exifInfo?.description ?? '');
  let editError = $state<InlineEditFailure | null>(null);
  let saving = $state(false);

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
    saving = false;
  });

  function guardActiveView() {
    const epoch = viewEpoch;
    const isSameSession = authManager.captureSession();
    return () => mounted && epoch === viewEpoch && isSameSession();
  }

  async function commitDescription(nextText: string) {
    const isStillCurrent = guardActiveView();
    saving = true;

    try {
      const savedViaSpace = await saveThroughSpace(asset, { description: nextText }, (reverted) => {
        if (isStillCurrent()) {
          draftText = reverted.exifInfo?.description ?? '';
          onAssetRefresh?.(reverted);
        }
      });
      if (!savedViaSpace) {
        await updateAsset({ id: asset.id, updateAssetDto: { description: nextText } });
      }
      if (!isStillCurrent()) {
        return;
      }
      editError = null;
      if (!savedViaSpace) {
        toastManager.primary($t('asset_description_updated'));
      }
      onAssetRefresh?.(savedViaSpace ?? { ...asset, exifInfo: { ...asset.exifInfo, description: nextText } });
    } catch (error) {
      if (!isStillCurrent()) {
        return;
      }
      editError = classifyInlineEditError(error);
      handleError(error, $t('cannot_update_the_description'));
    } finally {
      if (isStillCurrent()) {
        saving = false;
      }
    }
  }

  async function handleBlur() {
    const stored = asset.exifInfo?.description ?? '';
    if (draftText === stored) {
      return;
    }
    await commitDescription(draftText);
  }

  async function reloadAsset() {
    const isStillCurrent = guardActiveView();
    try {
      const refreshed = await getAssetInfo({ id: asset.id });
      if (!isStillCurrent()) {
        return;
      }
      editError = null;
      onAssetRefresh?.(refreshed);
    } catch (error) {
      if (isStillCurrent()) {
        handleError(error, $t('frameleaf_info_error_reload_failed'));
      }
    }
  }

  const recoveryAction = $derived(editError ? inlineEditRecovery(editError) : null);

  const editorShortcuts = (): ShortcutOptions<HTMLElement | Window>[] => [
    { shortcut: { key: 'Enter', ctrl: true }, onShortcut: (event) => event.currentTarget.blur() },
    { shortcut: { key: 'Enter' }, onShortcut: (event) => event.currentTarget.blur() },
    {
      shortcut: { key: 'Escape' },
      onShortcut: (event) => {
        draftText = asset.exifInfo?.description ?? '';
        event.currentTarget.blur();
      },
    },
  ];
</script>

{#if isOwner}
  <section data-testid="frameleaf-info-description">
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading"><label for={fieldId}>{$t('frameleaf_info_description')}</label></h3>
      {#if provenanceSource === 'generated'}
        <span class="fl-provenance fl-provenance-ai" title={aiTooltip} data-testid="frameleaf-description-provenance">
          <Icon icon={mdiShimmer} size="12" aria-hidden />
          {$t('frameleaf_info_description_ai')}
          {#if aiModelSummary}<span class="sr-only">· {aiModelSummary}</span>{/if}
        </span>
      {:else if provenanceSource === 'manual'}
        <span
          class="fl-provenance"
          title={$t('frameleaf_info_written_by_you')}
          data-testid="frameleaf-description-provenance"
        >
          <Icon icon={mdiPencilOutline} size="11" aria-hidden />
          {$t('frameleaf_info_description_yours')}
        </span>
      {/if}
      {@render headingAction?.()}
    </div>

    <Textarea
      id={fieldId}
      bind:value={draftText}
      class="max-h-40 resize-none border-b border-gray-500 bg-transparent ps-0 ring-0 outline-none focus:border-b-2 focus:border-primary focus:ring-0 dark:bg-transparent"
      rows={1}
      grow
      shape="rectangle"
      placeholder={$t('add_a_description')}
      data-testid="autogrow-textarea"
      onfocusout={handleBlur}
      {@attach fromAction(shortcuts, editorShortcuts)}
    />

    {#if isSavingThroughSpace(asset)}
      <p class="fl-space-hint">
        {$t('frameleaf_spaces_save_for_everyone_hint', { values: { space: spaceDetails.spaceName } })}
      </p>
    {/if}

    {#if editError}
      <ViewerInlineEditError
        failure={editError}
        busy={saving}
        onRetry={recoveryAction === 'retry' ? () => handlePromiseError(commitDescription(draftText)) : undefined}
        onReload={recoveryAction === 'reload' ? () => handlePromiseError(reloadAsset()) : undefined}
      />
    {/if}

    {@render evidence?.()}
  </section>
{:else}
  <section>
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading">{$t('frameleaf_info_description')}</h3>
    </div>
    <p class="w-full text-base wrap-break-word whitespace-pre-line text-black dark:text-white">
      {draftText || $t('frameleaf_viewer_no_description')}
    </p>
  </section>
{/if}

<style>
  .fl-provenance {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: 1px var(--fl-space-2); /* fl-tokens-allow: hairline under the 2px step */
    border: 1px solid color-mix(in srgb, var(--fl-viewer-text) 14%, transparent);
    border-radius: 999px;
    font-size: 11px;
    font-weight: 550;
    line-height: 16px;
  }

  .fl-provenance-ai {
    border-color: transparent;
    background: var(--fl-ai);
    color: var(--fl-ai-text);
    font-weight: 600;
  }
  .fl-space-hint {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    line-height: 1.45;
  }
</style>
