<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import LibraryEmptyState from '$lib/components/frameleaf/LibraryEmptyState.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import SharedFavorites from '$lib/components/frameleaf/SharedFavorites.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { navigate } from '$lib/utils/navigation';
  import { getSharedFavorites, type SharedFavoritesResponseDto } from '@frameleaf/sdk';
  import { mdiHeartOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { PageData as FavoritesPageData } from './$types';

  const { data }: { data: FavoritesPageData } = $props();

  let timeline = $state<TimelineManager>() as TimelineManager;
  let hideViewer = $state(false);
  let sharedResult = $state<SharedFavoritesResponseDto | undefined>(undefined);
  let sharedLoadError = $state(false);
  let reloadCounter = $state(0);

  const queryOptions = { isFavorite: true, withStacked: true, withSharedFavorites: false };
  const sharedCount = $derived(sharedResult?.total);
  const personalCount = $derived(timeline?.isInitialized ? timeline.assetCount : undefined);
  const showSplitSummary = $derived(
    personalCount !== undefined && sharedCount !== undefined && personalCount + sharedCount > 0,
  );

  $effect(() => {
    void reloadCounter;
    let mounted = true;
    sharedLoadError = false;
    sharedResult = undefined;

    void (async () => {
      try {
        const response = await getSharedFavorites();
        if (mounted) {
          sharedResult = response;
        }
      } catch {
        if (mounted) {
          sharedLoadError = true;
        }
      }
    })();

    return () => {
      mounted = false;
    };
  });

  function openAssetInViewer(item: { id: string }): void {
    void navigate({ targetRoute: 'current', assetId: item.id });
  }

  function retrySharedFavorites(): void {
    reloadCounter += 1;
  }
</script>

<PageShell scrollbar={false}>
  <LibraryView
    bind:timelineManager={timeline}
    title={data.meta.title}
    options={queryOptions}
    destination={{ kind: 'favorites' }}
    downloadFileName={brandedArchiveName($t('frameleaf_archive_name_favorites'))}
    enableRouting
    selectAll="loaded"
    onOpen={openAssetInViewer}
  >
    {#snippet subheader()}
      {#if personalCount !== undefined && personalCount > 0}
        <h2 class="favorites-yours" data-testid="favorites-yours">
          <span>{$t('frameleaf_favorites_yours')}</span>
          <span class="favorites-yours-count">{formatCount(personalCount, $locale)}</span>
        </h2>
      {/if}
      {#if !look.isV2 && showSplitSummary && personalCount !== undefined && sharedCount !== undefined}
        <p class="favorites-summary" data-testid="favorites-counts">
          {$t('frameleaf_favorites_counts', {
            values: {
              mine: formatCount(personalCount, $locale),
              shared: formatCount(sharedCount, $locale),
            },
          })}
        </p>
      {/if}
    {/snippet}

    {#snippet empty()}
      {#if sharedCount === 0}
        <LibraryEmptyState
          icon={mdiHeartOutline}
          title={$t('frameleaf_favorites_empty_title')}
          message={$t('frameleaf_favorites_empty_with_shared')}
        />
      {/if}
    {/snippet}

    {#snippet footer()}
      <div class="favorites-shared-band">
        <SharedFavorites shared={sharedResult} failed={sharedLoadError} onRetry={retrySharedFavorites} />
      </div>
    {/snippet}

    {#snippet viewer()}
      <Portal target="body">
        {#if assetViewerManager.isViewing}
          <TimelineAssetViewer bind:invisible={hideViewer} timelineManager={timeline} withStacked />
        {/if}
      </Portal>
    {/snippet}
  </LibraryView>
</PageShell>

<style>
  .favorites-yours {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }

  .favorites-yours-count {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  .favorites-summary {
    margin: 0;
    color: var(--fl-muted);
    font: var(--fl-type-callout);
  }

  .favorites-shared-band {
    padding-inline: var(--fl-library-gutter-start, 0) var(--fl-library-gutter-end, 0);
  }
</style>
