<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import '$lib/frameleaf/tokens.css';
  import { WILDLIFE_PAGE_SIZE, wildlifeGroupLabel } from '$lib/frameleaf/wildlife';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { AssetVisibility, getAssetsInfo, getWildlifeAssets, type AssetResponseDto } from '@frameleaf/sdk';
  import { mdiBird, mdiRefresh } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  /**
   * Wildlife results (FL-1002): every photo with one wildlife name (Elk), or with any name in one group
   * (Birds), opened from the Info panel's Wildlife row or a chip in Explore and Pets. The server pages
   * the list of photos; each page is read in full here and shown in the same results grid, selection
   * bar and viewer as Documents and search.
   */
  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  let assets: AssetResponseDto[] = $state([]);
  let total = $state(0);
  let nextPage = $state<number | null>(null);
  let isLoading = $state(true);
  let loadFailed = $state(false);

  const timelineAssets = $derived(assets.map((asset) => toTimelineAsset(asset)));
  /** The 2.0 Everyday page leads with a photo of its own, never a Locked one. */
  const everyday = $derived(!!look.shell && !look.isAdvanced);
  const cover = $derived(assets.find((asset) => asset.visibility !== AssetVisibility.Locked && !asset.isTrashed)?.id);
  const title = $derived(
    data.name ?? (data.group ? wildlifeGroupLabel(data.group, (key) => $t(key)) : $t('wildlife_chips_title')),
  );
  /** A name or group is chosen; without one the page is all wildlife (FL-2129). */
  const chosen = $derived(!!(data.name || data.group));
  const backRoute = $derived(Route.wildlife({ name: data.name, group: data.group }));

  /** Reads one page of photos in one request; a photo that can't be read is left out. */
  const readAssets = async (ids: string[]) =>
    ids.length === 0 ? [] : (await getAssetsInfo({ assetInfoBatchDto: { ids } })).assets;

  // A late answer for a name the page has already left is dropped.
  let generation = 0;
  const load = async (reset: boolean) => {
    if (!reset && (nextPage === null || isLoading)) {
      return;
    }
    const current = ++generation;
    const page = reset ? 1 : (nextPage ?? 1);
    isLoading = true;
    try {
      const response = await getWildlifeAssets({
        name: data.name,
        group: data.group,
        page,
        size: WILDLIFE_PAGE_SIZE,
      });
      const read = await readAssets(response.assetIds);
      if (current !== generation) {
        return;
      }
      const known = new Set(reset ? [] : assets.map((asset) => asset.id));
      assets = [...(reset ? [] : assets), ...read.filter((asset) => !known.has(asset.id))];
      total = response.total;
      nextPage = response.nextPage ?? null;
      loadFailed = false;
    } catch (error) {
      if (current !== generation) {
        return;
      }
      if (reset) {
        assets = [];
        total = 0;
        nextPage = null;
      }
      loadFailed = true;
      handleError(error, $t('wildlife_results_error'), { notify: !reset });
    } finally {
      if (current === generation) {
        isLoading = false;
      }
    }
  };

  const restart = () => {
    librarySession.clearSelection();
    assets = [];
    total = 0;
    nextPage = null;
    return load(true);
  };

  const onRemoved = (assetIds: string[]) => {
    const removed = new Set(assetIds);
    const before = assets.length;
    assets = assets.filter((asset) => !removed.has(asset.id));
    total = Math.max(0, total - (before - assets.length));
  };

  const updateAsset = (updated: AssetResponseDto) => {
    const index = assets.findIndex((asset) => asset.id === updated.id);
    if (index !== -1) {
      assets[index] = updated;
    }
  };

  // Another name opened from this page (the Info panel's link) starts the list over.
  let shownFor = untrack(() => `${data.name ?? ''}|${data.group ?? ''}`);
  $effect(() => {
    const key = `${data.name ?? ''}|${data.group ?? ''}`;
    untrack(() => {
      if (key !== shownFor) {
        shownFor = key;
        void restart();
      }
    });
  });

  onMount(() => {
    librarySession.clearSelection();
    void load(true);
  });
</script>

{#snippet hint()}<p class="wild-hint">{$t('wildlife_results_note')}</p>{/snippet}
{#snippet plain()}
  <header class="wild-head">
    {#if chosen}<p class="wild-eyebrow">{$t('wildlife_chips_title')}</p>{/if}
    <h1>{title}</h1>
  </header>
  {@render hint()}
{/snippet}

<UserPageLayout scrollbar={false}>
  <section class="frameleaf wildlife fl2-list-page">
    {#if everyday}
      {#await import('$lib/components/frameleaf/look2/PageCover.svelte')}
        {@render plain()}
      {:then { default: PageCover }}
        <PageCover assetId={cover} {title} over={chosen ? $t('wildlife_chips_title') : undefined}>
          {@render hint()}
        </PageCover>
      {:catch}
        {@render plain()}
      {/await}
    {:else}
      {@render plain()}
    {/if}
    <div class="wild-toolbar">
      <p class="wild-count" aria-live="polite">
        {#if !(isLoading && assets.length === 0)}
          {$t('wildlife_photo_count', { values: { count: total } })}
        {/if}
      </p>
    </div>

    <div class="wild-grid">
      <ResultsView
        assets={timelineAssets}
        knownTotal={total}
        downloadFileName={brandedArchiveName(title)}
        onEndReached={() => void load(false)}
        {onRemoved}
        onSelectAll={() => librarySession.selectAll(assets.map((asset) => asset.id))}
        onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
      >
        {#snippet empty()}
          {#if !isLoading}
            <div class="wild-empty">
              {#if loadFailed}
                <EmptyState
                  icon={mdiBird}
                  message={$t('wildlife_results_error')}
                  secondaryAction={{
                    label: $t('wildlife_results_retry'),
                    icon: mdiRefresh,
                    onClick: () => void restart(),
                  }}
                />
              {:else}
                <EmptyState
                  icon={mdiBird}
                  message={chosen ? $t('wildlife_results_empty') : $t('wildlife_results_empty_all')}
                />
              {/if}
            </div>
          {/if}
        {/snippet}
      </ResultsView>
    </div>

    {#if isLoading && assets.length === 0}
      <div class="wild-loading">
        <GridSkeleton tiles={12} minTile="10rem" />
      </div>
    {/if}
  </section>
</UserPageLayout>

<ResultsAssetViewer {assets} emptyRoute={backRoute} onAssetChange={updateAsset} onRemove={(id) => onRemoved([id])} />

<style>
  /* The Documents page's frame: the Library's header, a line saying where the list comes from, the band. */
  .wildlife {
    --wild-bleed: calc(-1 * (var(--fl-page-inline) + var(--fl-space-2)));
    display: flex;
    flex-direction: column;
    padding: 0 var(--fl-page-inline) var(--fl-space-12);
    color: var(--fl-text);
  }
  .wild-head {
    position: relative;
    padding: calc(var(--fl-page-top) - var(--fl-space-2)) 0 var(--fl-space-4);
  }
  .wild-head::after {
    content: '';
    position: absolute;
    bottom: 0;
    inset-inline: var(--wild-bleed);
    border-bottom: 1px solid var(--fl-border);
  }
  .wild-eyebrow {
    margin: 0 0 var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  h1 {
    margin: 0;
    font-size: var(--fl-font-display);
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  .wild-hint {
    margin: 0;
    padding-block: var(--fl-space-4);
    color: var(--fl-muted);
    font-size: 13px;
  }
  .wild-toolbar {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    min-height: var(--fl-control-height);
    padding-block: var(--fl-space-3);
  }
  .wild-toolbar::before {
    content: '';
    position: absolute;
    inset-block: 0;
    inset-inline: var(--wild-bleed);
    z-index: -1;
    border-bottom: 1px solid var(--fl-material-edge);
    background: var(--fl-material);
    -webkit-backdrop-filter: var(--fl-material-blur);
    backdrop-filter: var(--fl-material-blur);
  }
  .wild-count {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .wild-grid {
    padding-top: var(--fl-space-4);
  }
  .wild-empty {
    display: grid;
    min-height: calc(66vh - 11rem);
    place-content: center;
  }
  .wild-loading {
    padding: var(--fl-space-4) 0;
  }
  @media (max-width: 767px) {
    .wildlife {
      padding-bottom: var(--fl-space-8);
    }
    h1 {
      font-size: var(--fl-font-title);
    }
  }
</style>
