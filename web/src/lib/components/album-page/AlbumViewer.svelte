<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import {
    AlbumKind,
    AssetMediaSize,
    getMySharedLink,
    type AlbumResponseDto,
    type SharedLinkResponseDto,
    type SharedLinkSubAlbumResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiChevronRight, mdiFolderOutline, mdiImageMultipleOutline } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';
  import { shortcut } from '$lib/actions/shortcut';
  import type AlbumCustomOrderView from '$lib/components/frameleaf/AlbumCustomOrderView.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import PublicViewerShell from '$lib/components/frameleaf/PublicViewerShell.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { addToLibraryWithFeedback, linkSource } from '$lib/frameleaf/add-to-library';
  import { namedArchiveName } from '$lib/frameleaf/archive-name';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { sendCopiesWithFeedback } from '$lib/frameleaf/send-copy';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { handleDownloadAlbum } from '$lib/services/album.service';
  import { getDropUploadContext } from '$lib/stores/drag-and-drop-files.store';
  import { getAssetMediaUrl, handlePromiseError, setSharedLink } from '$lib/utils';
  import { downloadArchive, ignoreCancelledDownload, navigateToAsset } from '$lib/utils/asset-utils';
  import { fileUploadHandler, openFileUploadDialog } from '$lib/utils/file-uploader';

  /**
   * Public album share view (FL-56): renders the linked album and any exposed sub-albums inside
   * the public viewer shell, supporting selection, downloads, and root-album uploads.
   */
  type AlbumViewerProps = {
    sharedLink: SharedLinkResponseDto;
  };

  let { sharedLink }: AlbumViewerProps = $props();

  const rootAlbum = $derived(sharedLink.album as AlbumResponseDto);
  const subAlbums = $derived<SharedLinkSubAlbumResponseDto[]>(sharedLink.subAlbums ?? []);
  const subAlbumIndex = $derived(new Map(subAlbums.map((entry) => [entry.id, entry])));

  /** Active sub-album id is stored in `?album=` so navigation history and shared URLs stay consistent. */
  const requestedSubAlbumId = $derived(page.url.searchParams.get('album'));
  const activeSubAlbum = $derived(requestedSubAlbumId ? subAlbumIndex.get(requestedSubAlbumId) : undefined);

  const currentAlbum = $derived<AlbumResponseDto>(
    activeSubAlbum
      ? {
          ...rootAlbum,
          id: activeSubAlbum.id,
          parentId: activeSubAlbum.parentId,
          albumName: activeSubAlbum.albumName,
          description: activeSubAlbum.description ?? '',
          kind: activeSubAlbum.kind,
          albumThumbnailAssetId: activeSubAlbum.albumThumbnailAssetId,
          assetCount: activeSubAlbum.assetCount,
          order: activeSubAlbum.order,
          isCustomOrder: activeSubAlbum.isCustomOrder,
        }
      : rootAlbum,
  );

  /** Uploads target the root shared album only, so nested sub-albums hide upload controls. */
  const canUpload = $derived(sharedLink.allowUpload && !activeSubAlbum);
  const childSubAlbums = $derived(subAlbums.filter((entry) => entry.parentId === currentAlbum.id));

  const breadcrumbs = $derived.by(() => {
    if (!activeSubAlbum) {
      return [] as Array<{ id: string | null; name: string }>;
    }
    const chain: Array<{ id: string | null; name: string }> = [];
    const visited = new Set<string>();
    let node: SharedLinkSubAlbumResponseDto | undefined = activeSubAlbum;
    while (node && !visited.has(node.id)) {
      visited.add(node.id);
      chain.push({ id: node.id, name: node.albumName });
      node = node.parentId ? subAlbumIndex.get(node.parentId) : undefined;
    }
    chain.push({ id: null, name: rootAlbum.albumName });
    return chain.reverse();
  });

  const timelineOptions = $derived({ albumId: currentAlbum.id, order: currentAlbum.order });
  const isCustomOrder = $derived(Boolean(currentAlbum.isCustomOrder) && childSubAlbums.length === 0);
  const bulkContext = $derived({ sharedLinkId: sharedLink.id, readOnly: true });
  const downloadFileName = $derived(namedArchiveName(currentAlbum.albumName, $t('frameleaf_archive_name_album')));

  let timelineManager = $state<TimelineManager>() as TimelineManager;
  let customView = $state<AlbumCustomOrderView>();
  let viewerHidden = $state(false);
  let selectMode = $state(false);

  const selectedCount = $derived(librarySession.selection.length);
  const selecting = $derived(selectMode || selectedCount > 0);

  let mounted = true;
  let viewGeneration = 0;
  let trackedLinkId: string | undefined;
  let trackedAlbumId: string | undefined;

  $effect.pre(() => {
    if (sharedLink.id === trackedLinkId && rootAlbum.id === trackedAlbumId) {
      return;
    }
    trackedLinkId = sharedLink.id;
    trackedAlbumId = rootAlbum.id;
    viewGeneration += 1;
    selectMode = false;
  });

  const captureOwnershipGuard = () => {
    const ownerGen = viewGeneration;
    const authParams = { ...authManager.params };
    const sessionStillActive = authManager.captureSession();
    return () =>
      mounted &&
      ownerGen === viewGeneration &&
      sessionStillActive() &&
      authParams.key === authManager.params.key &&
      authParams.slug === authManager.params.slug;
  };

  const navigateSubAlbum = (subAlbumId: string | null) => {
    const nextUrl = new URL(page.url.href);
    if (subAlbumId && subAlbumId !== rootAlbum.id) {
      nextUrl.searchParams.set('album', subAlbumId);
    } else {
      nextUrl.searchParams.delete('album');
    }
    selectMode = false;
    librarySession.clearSelection();
    handlePromiseError(goto(nextUrl));
  };

  const announceUploads = async (uploadPromise: Promise<Array<string | undefined>>) => {
    const requestParams = { ...authManager.params };
    const isStillCurrent = captureOwnershipGuard();
    try {
      const uploadedIds = await uploadPromise;
      if (!isStillCurrent()) {
        return;
      }
      const addedCount = uploadedIds.filter(Boolean).length;
      if (addedCount === 0) {
        return;
      }
      toastManager.success($t('frameleaf_public_added', { values: { count: addedCount } }));
      const refreshedLink = await getMySharedLink(requestParams);
      if (!isStillCurrent()) {
        return;
      }
      setSharedLink(refreshedLink);
      sharedLink = refreshedLink;
      await Promise.all([timelineManager?.refresh(), customView?.reload()]);
    } catch (error) {
      if (isStillCurrent()) {
        throw error;
      }
    }
  };

  const unsubscribeDropUploads = getDropUploadContext()?.register((files) => {
    if (canUpload) {
      handlePromiseError(announceUploads(fileUploadHandler({ files, albumId: rootAlbum.id })));
    }
  });

  const unsubscribeUploadRetries = eventManager.on({
    UploadRetry: (upload) => handlePromiseError(announceUploads(upload)),
  });

  onDestroy(() => {
    mounted = false;
    unsubscribeUploadRetries();
    unsubscribeDropUploads?.();
  });

  const updateSelectionMode = (active: boolean) => {
    selectMode = active;
    librarySession.clearSelection();
  };

  const exitSelectionOnEscape = () => {
    if (!assetViewerManager.isViewing && selecting) {
      updateSelectionMode(false);
    }
  };

  const selectAllItems = async () => {
    if (isCustomOrder) {
      librarySession.selectAll(customView?.assetIds() ?? []);
      return;
    }
    const activeTimeline = timelineManager;
    if (!activeTimeline) {
      return;
    }
    const viewValid = captureOwnershipGuard();
    const isStillOwner = () => activeTimeline === timelineManager && viewValid();

    try {
      const monthBuckets = activeTimeline.months;
      const collectedIds: string[] = [];
      for (const bucket of monthBuckets) {
        if (!isStillOwner()) {
          return;
        }
        if (!bucket.isLoaded) {
          await activeTimeline.loadTimelineMonth(bucket.yearMonth);
        }
        if (!isStillOwner() || activeTimeline.months !== monthBuckets || !bucket.isLoaded) {
          return;
        }
        for (const item of bucket.assetsIterator()) {
          collectedIds.push(item.id);
        }
      }
      if (!isStillOwner()) {
        return;
      }
      librarySession.selectAll(collectedIds);
    } catch (error) {
      if (isStillOwner()) {
        throw error;
      }
    }
  };

  const downloadSelection = () =>
    handlePromiseError(
      downloadArchive(downloadFileName, { assetIds: [...librarySession.selection] }).catch(ignoreCancelledDownload),
    );
</script>

<svelte:document
  use:shortcut={{
    shortcut: { key: 'Escape' },
    onShortcut: exitSelectionOnEscape,
  }}
/>

{#snippet headerContent()}
  {#if breadcrumbs.length > 0}
    <nav class="pv-breadcrumbs" aria-label={$t('frameleaf_album_breadcrumbs')}>
      {#each breadcrumbs as crumb, index (crumb.id ?? 'root')}
        {#if index > 0}
          <Icon icon={mdiChevronRight} size="16" aria-hidden={true} />
        {/if}
        {#if index === breadcrumbs.length - 1}
          <span class="pv-crumb-current" aria-current="page">{crumb.name}</span>
        {:else}
          <button type="button" class="pv-crumb" onclick={() => navigateSubAlbum(crumb.id)}>{crumb.name}</button>
        {/if}
      {/each}
    </nav>
  {/if}

  {#if sharedLink.description && !activeSubAlbum && sharedLink.description !== currentAlbum.description}
    <p class="pv-album-description">{sharedLink.description}</p>
  {/if}

  {#if currentAlbum.description}
    <p class="pv-album-description">{currentAlbum.description}</p>
  {/if}

  {#if childSubAlbums.length > 0}
    <section class="pv-subalbums" aria-label={$t('frameleaf_sharing.sub_albums')}>
      <div class="pv-subalbum-grid">
        {#each childSubAlbums as subAlbum (subAlbum.id)}
          <button type="button" class="pv-subalbum-card" onclick={() => navigateSubAlbum(subAlbum.id)}>
            <span class="pv-subalbum-thumb" aria-hidden="true">
              {#if subAlbum.albumThumbnailAssetId}
                <img
                  src={getAssetMediaUrl({ id: subAlbum.albumThumbnailAssetId, size: AssetMediaSize.Thumbnail })}
                  alt=""
                  loading="lazy"
                />
              {:else}
                <Icon
                  icon={subAlbum.kind === AlbumKind.Collection ? mdiFolderOutline : mdiImageMultipleOutline}
                  size="24"
                />
              {/if}
            </span>
            <span class="pv-subalbum-meta">
              <strong>{subAlbum.albumName}</strong>
              <small>{$t('frameleaf_sharing.individual_items', { values: { count: subAlbum.assetCount } })}</small>
            </span>
          </button>
        {/each}
      </div>
    </section>
  {/if}
{/snippet}

<PublicViewerShell
  sharedLink={{ ...sharedLink, allowUpload: canUpload }}
  title={currentAlbum.albumName}
  count={currentAlbum.assetCount}
  {selecting}
  {selectedCount}
  onSelectingChange={updateSelectionMode}
  onUpload={() => handlePromiseError(announceUploads(openFileUploadDialog({ albumId: rootAlbum.id })))}
  onDownloadAll={() => handlePromiseError(handleDownloadAlbum(currentAlbum))}
  onDownloadSelected={downloadSelection}
  onSendCopy={() => void sendCopiesWithFeedback([...librarySession.selection])}
  onAddToLibrary={() => void addToLibraryWithFeedback([...librarySession.selection], linkSource(sharedLink))}
  onSelectAll={() => handlePromiseError(selectAllItems())}
  onClear={() => librarySession.clearSelection()}
>
  <div class="pv-album h-full">
    {#if isCustomOrder}
      <div class="h-full overflow-y-auto">
        {#await import('$lib/components/frameleaf/AlbumCustomOrderView.svelte') then { default: CustomOrderView }}
          <CustomOrderView
            bind:this={customView}
            album={currentAlbum}
            editable={false}
            publicView
            selectionMode={selecting}
            {bulkContext}
            {downloadFileName}
            header={headerContent}
            onOpen={(asset) => void navigateToAsset(asset)}
          />
        {/await}
      </div>
    {:else}
      <LibraryView
        enableRouting
        syncUrl={false}
        selectAll="loaded"
        bind:timelineManager
        options={timelineOptions}
        destination={{ kind: 'album', id: currentAlbum.id }}
        {bulkContext}
        {downloadFileName}
        selectionMode={selecting}
        noSelectionBar
        publicView
        onOpen={(asset) => void navigateToAsset(asset)}
      >
        {@render headerContent()}

        {#snippet empty()}
          {#if childSubAlbums.length === 0}
            <EmptyState
              title={$t('frameleaf_public_empty_title')}
              message={canUpload ? $t('frameleaf_public_empty_upload') : $t('frameleaf_public_empty_owner')}
            />
          {/if}
        {/snippet}

        {#snippet viewer()}
          <Portal target="body">
            {#if assetViewerManager.isViewing}
              <TimelineAssetViewer bind:invisible={viewerHidden} {timelineManager} album={currentAlbum} />
            {/if}
          </Portal>
        {/snippet}
      </LibraryView>
    {/if}
  </div>
</PublicViewerShell>

<style>
  .pv-album {
    padding-top: var(--fl-space-3);
  }

  .pv-album-description {
    margin: 0 0 1rem;
    color: var(--fl-muted);
    white-space: pre-line;
  }

  .pv-breadcrumbs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-1);
    margin-bottom: var(--fl-space-3);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }

  .pv-crumb {
    padding: var(--fl-space-1) var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    cursor: pointer;
  }

  .pv-crumb:hover {
    background: var(--fl-raised);
  }

  .pv-crumb-current {
    padding: var(--fl-space-1) var(--fl-space-2);
    color: var(--fl-muted);
    font-weight: 500;
  }

  .pv-subalbums {
    margin-bottom: var(--fl-space-5);
  }

  .pv-subalbum-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr));
    gap: var(--fl-space-3);
  }

  .pv-subalbum-card {
    display: flex;
    flex-direction: column;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    color: var(--fl-text);
    text-align: start;
    cursor: pointer;
    transition:
      background var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }

  .pv-subalbum-card:hover {
    background: var(--fl-raised);
    border-color: var(--fl-accent);
  }

  .pv-subalbum-thumb {
    display: grid;
    place-items: center;
    aspect-ratio: 16 / 10;
    width: 100%;
    overflow: hidden;
    background: var(--fl-raised);
    color: var(--fl-muted);
  }

  .pv-subalbum-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .pv-subalbum-meta {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    padding: var(--fl-space-3);
    min-width: 0;
  }

  .pv-subalbum-meta strong {
    font-size: var(--fl-font-small);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pv-subalbum-meta small {
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
</style>
