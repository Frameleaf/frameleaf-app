<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { goto, invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import ActionButton from '$lib/components/frameleaf/Button.svelte';
  import LibraryEmptyState from '$lib/components/frameleaf/LibraryEmptyState.svelte';
  import LibraryLockedGate from '$lib/components/frameleaf/LibraryLockedGate.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import LockedReasonFilter from '$lib/components/frameleaf/LockedReasonFilter.svelte';
  import LockedKeyCheck from '$lib/components/frameleaf/settings/security/locked-encryption/LockedKeyCheck.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import {
    lockedFilterLabelKey,
    lockedTimelineOptions,
    parseLockedFilter,
    type LockedFilter,
  } from '$lib/frameleaf/locked-view';
  import { requestSessionLock } from '$lib/frameleaf/session-lock';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { Route } from '$lib/route';
  import { navigate } from '$lib/utils/navigation';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight, mdiEyeOffOutline, mdiLockOutline, mdiShieldLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { PageData as LockedPageData } from './$types';

  const { data }: { data: LockedPageData } = $props();

  let timeline = $state<TimelineManager>() as TimelineManager;
  let hideViewer = $state(false);
  let optimisticReason = $state<LockedFilter | undefined>(undefined);

  const activeReason = $derived(optimisticReason ?? parseLockedFilter(page.url.searchParams.get('reason')));
  const queryOptions = $derived(lockedTimelineOptions(activeReason));
  const showReasonChips = $derived(activeReason !== 'all' || (timeline?.assetCount ?? 0) > 0);

  async function selectReasonFilter(nextReason: LockedFilter): Promise<void> {
    optimisticReason = nextReason;
    try {
      const targetHref = Route.locked(nextReason === 'all' ? undefined : { reason: nextReason });
      await goto(targetHref, { reset: false, replace: true });
    } finally {
      optimisticReason = undefined;
    }
  }

  function handleSessionLocked() {
    return invalidate('locked:access');
  }

  function openAssetInViewer(item: { id: string }): void {
    void navigate({ targetRoute: 'current', assetId: item.id });
  }
</script>

<OnEvents onSessionLocked={handleSessionLocked} />

<PageShell scrollbar={false}>
  {#if data.unlocked}
    <LockedKeyCheck />
    <LibraryView
      bind:timelineManager={timeline}
      options={queryOptions}
      narrowed={activeReason !== 'all'}
      title={data.meta.title}
      destination={{ kind: 'library' }}
      bulkContext={{ locked: true }}
      downloadFileName={brandedArchiveName($t('frameleaf_archive_name_locked'))}
      enableRouting
      selectAll="loaded"
      onOpen={openAssetInViewer}
    >
      {#snippet subheader()}
        <div class="locked-subheader">
          <a class="suppressed-banner" href={Route.suppressed()}>
            <Icon icon={mdiEyeOffOutline} size="20" aria-hidden />
            <span>
              <strong>{$headingName($t('frameleaf_suppressed_gate_title'))}</strong>
              <small>{$t('frameleaf_locked_hidden_rules_body')}</small>
            </span>
            <Icon icon={mdiChevronRight} size="18" aria-hidden />
          </a>

          {#if showReasonChips}
            <LockedReasonFilter value={activeReason} onChange={(nextReason) => void selectReasonFilter(nextReason)} />
          {/if}
        </div>
      {/snippet}

      {#snippet toolbar()}
        <ActionButton onclick={() => void requestSessionLock()}>
          <Icon icon={mdiLockOutline} size="16" aria-hidden />
          {$t('lock')}
        </ActionButton>
      {/snippet}

      {#snippet empty()}
        {#if activeReason === 'all'}
          <LibraryEmptyState
            icon={mdiShieldLockOutline}
            title={$t('frameleaf_locked_empty_title')}
            message={$t('frameleaf_locked_empty')}
          />
        {:else}
          <LibraryEmptyState
            icon={mdiShieldLockOutline}
            title={$t('frameleaf_locked_empty_filter_title', {
              values: { filter: $t(lockedFilterLabelKey(activeReason)) },
            })}
            message={$t('frameleaf_locked_empty_filter')}
            action={{
              label: $t('frameleaf_lock_filter_all'),
              onClick: () => void selectReasonFilter('all'),
            }}
          />
        {/if}
      {/snippet}

      {#snippet viewer()}
        <Portal target="body">
          {#if assetViewerManager.isViewing}
            <TimelineAssetViewer
              bind:invisible={hideViewer}
              timelineManager={timeline}
              removeAction={AssetAction.SET_VISIBILITY_TIMELINE}
            />
          {/if}
        </Portal>
      {/snippet}
    </LibraryView>
  {:else}
    <LibraryLockedGate
      title={data.meta.title}
      heading={$t('frameleaf_locked_gate_title')}
      message={$t('frameleaf_locked_gate_body')}
      actionLabel={$t('frameleaf_locked_gate_unlock')}
    />
  {/if}
</PageShell>

<style>
  .locked-subheader {
    display: grid;
    gap: var(--fl-space-4);
    padding-bottom: var(--fl-space-3);
  }

  .suppressed-banner {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 44px;
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    color: var(--fl-muted);
    text-decoration: none;
  }

  .suppressed-banner:hover {
    background: var(--fl-raised);
  }

  .suppressed-banner:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }

  .suppressed-banner span {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }

  .suppressed-banner strong {
    color: var(--fl-text);
    font-weight: 600;
  }

  .suppressed-banner small {
    font-size: var(--fl-font-small);
  }
</style>
