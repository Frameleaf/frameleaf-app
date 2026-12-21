<script lang="ts">
  import LibraryEmptyState from '$lib/components/frameleaf/LibraryEmptyState.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { brandedArchiveName } from '$lib/frameleaf/archive-name';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { navigate } from '$lib/utils/navigation';
  import { AssetVisibility } from '@frameleaf/sdk';
  import { mdiArchiveArrowDownOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { PageData as ArchivePageData } from './$types';

  const { data }: { data: ArchivePageData } = $props();

  let timeline = $state<TimelineManager>() as TimelineManager;
  let hideViewer = $state(false);

  const queryOptions = { visibility: AssetVisibility.Archive };

  function openAssetInViewer(item: { id: string }): void {
    void navigate({ targetRoute: 'current', assetId: item.id });
  }
</script>

<PageShell scrollbar={false}>
  <LibraryView
    bind:timelineManager={timeline}
    title={data.meta.title}
    options={queryOptions}
    destination={{ kind: 'archive' }}
    downloadFileName={brandedArchiveName($t('frameleaf_archive_name_archive'))}
    enableRouting
    selectAll="loaded"
    onOpen={openAssetInViewer}
  >
    {#snippet empty()}
      <LibraryEmptyState
        icon={mdiArchiveArrowDownOutline}
        title={$t('frameleaf_archive_empty_title')}
        message={$t('frameleaf_archive_empty')}
      />
    {/snippet}

    {#snippet viewer()}
      <Portal target="body">
        {#if assetViewerManager.isViewing}
          <TimelineAssetViewer
            bind:invisible={hideViewer}
            timelineManager={timeline}
            removeAction={AssetAction.UNARCHIVE}
          />
        {/if}
      </Portal>
    {/snippet}
  </LibraryView>
</PageShell>
