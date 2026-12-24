<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import AutoStackQuestion from '$lib/components/frameleaf/AutoStackQuestion.svelte';
  import HolidayMessage from '$lib/components/frameleaf/HolidayMessage.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import LibraryNextSteps from '$lib/components/frameleaf/LibraryNextSteps.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import PartnerLockedNotice from '$lib/components/frameleaf/PartnerLockedNotice.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { addToAlbumTarget } from '$lib/frameleaf/add-to-album-target.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { libraryView } from '$lib/frameleaf/library-view.svelte';
  import { formatMapArea, parseMapArea } from '$lib/frameleaf/map-settings';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { Route } from '$lib/route';
  import { navigate } from '$lib/utils/navigation';
  import { AssetVisibility } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let timeline = $state<TimelineManager>() as TimelineManager;
  let hideViewer = $state(false);

  const boundedArea = $derived(parseMapArea(page.url.searchParams.get('area')));

  const queryOptions = $derived({
    visibility: AssetVisibility.Timeline,
    withStacked: true,
    ...(boundedArea && { bbox: formatMapArea(boundedArea) }),
  });

  onMount(() => {
    const storageKey = 'timeline-show-partner-photos';
    try {
      if (localStorage.getItem(storageKey) === 'false') {
        libraryView.set({ partnerPhotos: false });
      }
      localStorage.removeItem(storageKey);
    } catch {
      // Storage may be blocked in restricted browser contexts.
    }
  });

  onDestroy(() => {
    addToAlbumTarget.clear();
  });

  function openAssetInViewer(item: { id: string }): void {
    void navigate({ targetRoute: 'current', assetId: item.id });
  }

  function clearAreaFilter(): void {
    void goto(Route.photos());
  }
</script>

<PageShell scrollbar={false}>
  <LibraryView
    bind:timelineManager={timeline}
    options={queryOptions}
    title={boundedArea ? undefined : $t('library')}
    destination={{ kind: 'library' }}
    downloadFileName={brandedArchiveName($t('frameleaf_archive_name_photos'))}
    bulkContext={{ addTo: addToAlbumTarget.current }}
    selectAll={boundedArea ? 'loaded' : 'matching'}
    enableRouting
    onOpen={openAssetInViewer}
  >
    {#if addToAlbumTarget.current}
      <div class="album-pick-banner" role="status">
        <span>{$t('frameleaf_bulk_album_adding_to', { values: { names: addToAlbumTarget.current.name } })}</span>
        <button type="button" class="fl-control" onclick={() => addToAlbumTarget.clear()}>{$t('done')}</button>
      </div>
    {/if}

    <PartnerLockedNotice />

    {#if boundedArea}
      <div class="flex items-center gap-2 px-2 pt-4 text-(--fl-text)">
        <h1 class="text-xl font-semibold">{$t('frameleaf_map_area')}</h1>
        <IconButton label={$t('frameleaf_map_area_clear')} onclick={clearAreaFilter}>
          <Icon icon={mdiClose} size="18" />
        </IconButton>
      </div>
    {:else}
      {#if !addToAlbumTarget.current && !assetViewerManager.isViewing}
        <HolidayMessage />
      {/if}
      <LibraryNextSteps />
      <AutoStackQuestion />
    {/if}

    {#snippet viewer()}
      <Portal target="body">
        {#if assetViewerManager.isViewing}
          <TimelineAssetViewer
            bind:invisible={hideViewer}
            timelineManager={timeline}
            removeAction={AssetAction.ARCHIVE}
            withStacked
          />
        {/if}
      </Portal>
    {/snippet}
  </LibraryView>
</PageShell>

<style>
  .album-pick-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin: var(--fl-space-2);
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-text);
    font-size: 0.875rem;
  }

  .album-pick-banner span {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .album-pick-banner button {
    flex: none;
    padding: 0 var(--fl-space-3);
    font-weight: 600;
  }
</style>
