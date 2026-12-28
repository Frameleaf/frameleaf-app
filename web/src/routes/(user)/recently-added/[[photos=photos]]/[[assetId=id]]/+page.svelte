<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { navigate } from '$lib/utils/navigation';
  import { AssetVisibility, TimeBucketDateType } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';
  import type { PageData as RecentPageData } from './$types';

  const { data }: { data: RecentPageData } = $props();

  let timeline = $state<TimelineManager>() as TimelineManager;
  let hideViewer = $state(false);

  const queryOptions = {
    visibility: AssetVisibility.Timeline,
    withStacked: true,
    dateType: TimeBucketDateType.Added,
  };

  function openAssetInViewer(item: { id: string }): void {
    void navigate({ targetRoute: 'current', assetId: item.id });
  }
</script>

<PageShell scrollbar={false}>
  <LibraryView
    bind:timelineManager={timeline}
    title={look.isV2 ? $t('frameleaf_look_name_recently_added') : data.meta.title}
    options={queryOptions}
    destination={{ kind: 'library' }}
    downloadFileName={brandedArchiveName($t('frameleaf_archive_name_recently_added'))}
    enableRouting
    selectAll="loaded"
    onOpen={openAssetInViewer}
  >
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
