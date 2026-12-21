<script lang="ts">
  /**
   * Information panel capture date and timezone row (FL-36, FL-783, FL-936, FL-2055).
   * Editing opens `ViewerDateDialog` (V-23) and reloads the asset on save (LIB-02).
   * Retry reopens the date dialog; stale-asset errors offer a reload instead.
   */
  import ViewerDateDialog from '$lib/components/frameleaf/ViewerDateDialog.svelte';
  import ViewerInlineEditError from '$lib/components/frameleaf/ViewerInlineEditError.svelte';
  import { dateAccuracyOf, formatApproximateDate } from '$lib/frameleaf/approximate-date';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { classifyInlineEditError, inlineEditRecovery, type InlineEditFailure } from '$lib/frameleaf/inline-edit';
  import { canEditAssetDetails } from '$lib/frameleaf/space-details.svelte';
  import { captureDateTime } from '$lib/frameleaf/viewer-headline';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { handlePromiseError } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { getAssetInfo, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon, modalManager } from '@frameleaf/ui';
  import { mdiCalendar, mdiPencil } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type DetailPanelDateProps = {
    asset: AssetResponseDto;
    onAssetRefresh?: (asset: AssetResponseDto) => void;
  };

  const { asset, onAssetRefresh }: DetailPanelDateProps = $props();

  const capturedTimeZone = $derived(asset.exifInfo?.timeZone ?? undefined);
  const capturedDateTime = $derived(captureDateTime(asset));
  // FL-794: editable by the owner or an authorized shared-space collaborator.
  const canEdit = $derived(canEditAssetDetails(asset));

  const accuracy = $derived(dateAccuracyOf(asset.dateAccuracy));
  const approximateHeading = $derived(
    formatApproximateDate(asset.localDateTime, accuracy, $locale, {
      heading: true,
      $t,
      detail: asset.dateDetail,
    }),
  );

  const primaryDateText = $derived.by(() => {
    if (approximateHeading) {
      return approximateHeading;
    }
    if (!capturedDateTime) {
      return undefined;
    }
    return formatLuxon(
      capturedDateTime,
      { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' },
      $locale,
    );
  });

  const secondaryTimeText = $derived.by(() => {
    if (approximateHeading) {
      if (accuracy === 'decade') {
        return $t('frameleaf_date_decade_only');
      }
      if (asset.dateDetail === 'about') {
        return $t('frameleaf_date_field_sure_about');
      }
      if (asset.dateDetail === 'month') {
        return $t('frameleaf_date_field_sure_month');
      }
      return $t('frameleaf_date_year_only');
    }

    const parts: string[] = [];
    if (capturedDateTime) {
      parts.push(formatLuxon(capturedDateTime, { hour: 'numeric', minute: '2-digit' }, $locale));
    }
    if (capturedTimeZone) {
      parts.push(capturedTimeZone.replaceAll('_', ' '));
    }
    return parts.join(' · ');
  });

  let editError = $state<InlineEditFailure | null>(null);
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
  });

  function guardActiveView() {
    const epoch = viewEpoch;
    const isSameSession = authManager.captureSession();
    return () => mounted && epoch === viewEpoch && isSameSession();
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

  async function openDateEditor() {
    if (!canEdit) {
      return;
    }

    const isStillCurrent = guardActiveView();
    const saved = await modalManager.show(ViewerDateDialog, {
      asset,
      initialDate: capturedDateTime ?? undefined,
      initialTimeZone: capturedTimeZone,
      onError: (error: unknown) => {
        if (isStillCurrent()) {
          editError = classifyInlineEditError(error);
        }
      },
    });

    if (saved && isStillCurrent()) {
      editError = null;
      await reloadAsset();
    }
  }

  const recoveryAction = $derived(editError ? inlineEditRecovery(editError) : null);
</script>

{#if capturedDateTime}
  <button
    type="button"
    class="flex w-full place-items-start justify-between gap-4 py-4 text-start"
    class:hover:text-primary={canEdit}
    title={canEdit ? $t('edit_date') : ''}
    data-testid="detail-panel-edit-date-button"
    onclick={openDateEditor}
  >
    <div class="flex gap-4">
      <Icon icon={mdiCalendar} size="24" />
      <div>
        <p data-testid="detail-panel-date">{primaryDateText}</p>
        <p class="text-sm text-gray-500 dark:text-gray-400" data-testid="detail-panel-time">{secondaryTimeText}</p>
        {#if asset.exifInfo?.dateEstimated}
          <p class="text-sm text-gray-500 dark:text-gray-400">{$t('frameleaf_info_date_estimated')}</p>
        {/if}
      </div>
    </div>

    {#if canEdit}
      <div class="p-1">
        <Icon icon={mdiPencil} size="20" />
      </div>
    {/if}
  </button>
{:else if canEdit}
  <button
    type="button"
    class="flex w-full place-items-start justify-between gap-4 py-4 text-start"
    title={$t('edit_date')}
    data-testid="detail-panel-edit-date-button"
    onclick={openDateEditor}
  >
    <div class="flex gap-4">
      <Icon icon={mdiCalendar} size="24" />
      <p>{$t('frameleaf_info_add_capture_time')}</p>
    </div>
    <div class="p-1">
      <Icon icon={mdiPencil} size="20" />
    </div>
  </button>
{/if}

{#if editError}
  <ViewerInlineEditError
    failure={editError}
    onRetry={recoveryAction === 'retry' ? () => handlePromiseError(openDateEditor()) : undefined}
    onReload={recoveryAction === 'reload' ? () => handlePromiseError(reloadAsset()) : undefined}
  />
{/if}
