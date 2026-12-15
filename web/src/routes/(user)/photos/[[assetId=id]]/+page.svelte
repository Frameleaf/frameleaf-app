<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import AutoStackQuestion from '$lib/components/frameleaf/AutoStackQuestion.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import LibraryNextSteps from '$lib/components/frameleaf/LibraryNextSteps.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import PartnerLockedNotice from '$lib/components/frameleaf/PartnerLockedNotice.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { addToAlbumTarget } from '$lib/frameleaf/add-to-album-target.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { formatMapArea, parseMapArea } from '$lib/frameleaf/map-settings';
  import { libraryView } from '$lib/frameleaf/library-view.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { Route } from '$lib/route';
  import { navigate } from '$lib/utils/navigation';
  import { AssetVisibility } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * The library page (FL-33): Timeline, Browse and Work over one live library session.
   *
   * The selection bar and its bulk actions are FL-32's Frameleaf bar, which `LibraryView` mounts
   * and binds to the same session, so this page no longer carries an action list of its own. The
   * viewer is still the production one and opens through the existing asset route.
   *
   * The prototype's library has no memory strip above the photos (FL-33, T-15): Memories is its own
   * destination, so the upstream `ImageCarousel` is gone, and an empty library shows the Frameleaf
   * empty state `LibraryView` draws rather than the legacy "click to upload" card.
   */
  let timelineManager = $state<TimelineManager>() as TimelineManager;
  let viewerInvisible = $state(false);
  /**
   * The Map screen's "Search this area" lands here (prototype `MapView` onQuery → Library titled
   * "Map area"): the library narrowed to the area's bounds through the timeline's own `bbox`.
   * The session's server-side "select everything matching" knows nothing of the area, so the bar
   * offers the loaded selection instead while it applies. The View menu's "Also show" and "Stacks"
   * (FL-1398) are applied to these options by `LibraryView`.
   */
  const area = $derived(parseMapArea(page.url.searchParams.get('area')));

  /**
   * Before FL-1398 "Partner photos" was kept on this device. Someone who had hidden them keeps them
   * hidden: the choice moves to the account once, and the device's copy goes.
   */
  onMount(() => {
    const key = 'timeline-show-partner-photos';
    try {
      if (localStorage.getItem(key) === 'false') {
        libraryView.set({ partnerPhotos: false });
      }
      localStorage.removeItem(key);
    } catch {
      // No storage (private mode): nothing was kept there either.
    }
  });
  onDestroy(() => addToAlbumTarget.clear());

  const options = $derived({
    visibility: AssetVisibility.Timeline,
    withStacked: true,
    ...(area && { bbox: formatMapArea(area) }),
  });
</script>

<UserPageLayout scrollbar={false}>
  <LibraryView
    bind:timelineManager
    {options}
    title={area ? undefined : $t('library')}
    destination={{ kind: 'library' }}
    downloadFileName={brandedArchiveName($t('frameleaf_archive_name_photos'))}
    bulkContext={{ addTo: addToAlbumTarget.current }}
    selectAll={area ? 'loaded' : 'matching'}
    enableRouting
    onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
  >
    <!-- FL-2121: photos are being picked for this album, from its own "Add photos". -->
    {#if addToAlbumTarget.current}
      <div class="adding" role="status">
        <span>{$t('frameleaf_bulk_album_adding_to', { values: { names: addToAlbumTarget.current.name } })}</span>
        <button type="button" class="fl-control" onclick={() => addToAlbumTarget.clear()}>{$t('done')}</button>
      </div>
    {/if}
    <!-- FL-326: Locked items from a partner stay hidden without a PIN; offer one, once. -->
    <PartnerLockedNotice />
    <!-- Once, after first-run setup: where Library Care, Cloud backup and Activity are. -->
    {#if !area}
      <LibraryNextSteps />
      <!-- FL-953: once, for an account from before automatic stacking -->
      <AutoStackQuestion />
    {/if}
    {#if area}
      <div class="flex items-center gap-2 px-2 pt-4 text-(--fl-text)">
        <h1 class="text-xl font-semibold">{$t('frameleaf_map_area')}</h1>
        <IconButton label={$t('frameleaf_map_area_clear')} onclick={() => void goto(Route.photos())}>
          <Icon icon={mdiClose} size="18" />
        </IconButton>
      </div>
    {/if}

    {#snippet viewer()}
      <Portal target="body">
        {#if assetViewerManager.isViewing}
          <TimelineAssetViewer
            bind:invisible={viewerInvisible}
            {timelineManager}
            removeAction={AssetAction.ARCHIVE}
            withStacked
          />
        {/if}
      </Portal>
    {/snippet}
  </LibraryView>
</UserPageLayout>

<style>
  .adding {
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
  .adding span {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .adding button {
    flex: none;
    padding: 0 var(--fl-space-3);
    font-weight: 600;
  }
</style>
