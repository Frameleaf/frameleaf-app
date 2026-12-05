<script lang="ts">
  import LibraryEmptyState from '$lib/components/frameleaf/LibraryEmptyState.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import SharedFavorites from '$lib/components/frameleaf/SharedFavorites.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { navigate } from '$lib/utils/navigation';
  import { getSharedFavorites, type SharedFavoritesResponseDto } from '@frameleaf/sdk';
  import { mdiHeartOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  /**
   * Favorites (FL-33 cleanup): the Frameleaf library bound to the favourites scope.
   *
   * The legacy timeline and its select bar are gone. The Frameleaf selection bar carries the whole
   * bulk set, so the actions this page used to list one by one — unfavorite, share link, select
   * all, add to album, download, change date, description and location, archive, lock,
   * tag, move to the Locked folder and delete — are the same actions the bar offers everywhere.
   *
   * An empty Favorites says how items get here, so "nothing yet" is not mistaken for "nothing
   * matches" (the prototype's `.tl-empty` had one sentence for every view).
   *
   * FL-786: the timeline holds the person's own favourites ("Yours"). Their hearts on items someone
   * else owns in a shared space or album follow below it, grouped by where they are ("Shared with
   * you"), and only they see those hearts.
   */
  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  let timelineManager = $state<TimelineManager>() as TimelineManager;
  let viewerInvisible = $state(false);
  let shared = $state<SharedFavoritesResponseDto>();
  let sharedFailed = $state(false);
  let attempt = $state(0);
  // undefined while the hearts on shared items load; 0 when there are none or they did not load (the section says so)
  const sharedTotal = $derived(sharedFailed ? 0 : shared?.total);
  const options = { isFavorite: true, withStacked: true, withSharedFavorites: false };
  const mine = $derived(timelineManager?.isInitialized ? timelineManager.assetCount : undefined);

  $effect(() => {
    void attempt;
    let active = true;
    sharedFailed = false;
    shared = undefined;
    void (async () => {
      try {
        const answer = await getSharedFavorites();
        if (active) {
          shared = answer;
        }
      } catch {
        if (active) {
          sharedFailed = true;
        }
      }
    })();
    return () => {
      active = false;
    };
  });
</script>

<UserPageLayout scrollbar={false}>
  <LibraryView
    bind:timelineManager
    title={data.meta.title}
    {options}
    destination={{ kind: 'favorites' }}
    downloadFileName={brandedArchiveName($t('frameleaf_archive_name_favorites'))}
    enableRouting
    selectAll="loaded"
    onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
  >
    {#snippet subheader()}
      {#if mine !== undefined && sharedTotal !== undefined && mine + sharedTotal > 0}
        <p class="fl-favorites-counts" data-testid="favorites-counts">
          {$t('frameleaf_favorites_counts', {
            values: { mine: formatCount(mine, $locale), shared: formatCount(sharedTotal, $locale) },
          })}
        </p>
      {/if}
    {/snippet}

    {#snippet empty()}
      <!-- With hearts on shared items below, an empty "Yours" needs no empty page of its own. While they load, wait. -->
      {#if sharedTotal === 0}
        <LibraryEmptyState
          icon={mdiHeartOutline}
          title={$t('frameleaf_favorites_empty_title')}
          message={$t('frameleaf_favorites_empty_with_shared')}
        />
      {/if}
    {/snippet}

    {#snippet footer()}
      <div class="fl-favorites-shared">
        <SharedFavorites {shared} failed={sharedFailed} onRetry={() => attempt++} />
      </div>
    {/snippet}

    {#snippet viewer()}
      <Portal target="body">
        {#if assetViewerManager.isViewing}
          <TimelineAssetViewer bind:invisible={viewerInvisible} {timelineManager} withStacked />
        {/if}
      </Portal>
    {/snippet}
  </LibraryView>
</UserPageLayout>

<style>
  .fl-favorites-counts {
    margin: 0;
    color: var(--fl-muted);
    font: var(--fl-type-callout);
  }
  .fl-favorites-shared {
    padding-inline: var(--fl-library-gutter-start, 0) var(--fl-library-gutter-end, 0);
  }
</style>
