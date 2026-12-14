<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import type AlbumCustomOrderView from '$lib/components/frameleaf/AlbumCustomOrderView.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { shortcut } from '$lib/actions/shortcut';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import PublicViewerShell from '$lib/components/frameleaf/PublicViewerShell.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { addToLibraryWithFeedback, linkSource } from '$lib/frameleaf/add-to-library';
  import { namedArchiveName } from '$lib/frameleaf/archive-name';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { sendCopiesWithFeedback } from '$lib/frameleaf/send-copy';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { handleDownloadAlbum } from '$lib/services/album.service';
  import { getDropUploadContext } from '$lib/stores/drag-and-drop-files.store';
  import { getAssetMediaUrl, handlePromiseError, setSharedLink } from '$lib/utils';
  import { downloadArchive, ignoreCancelledDownload, navigateToAsset } from '$lib/utils/asset-utils';
  import { fileUploadHandler, openFileUploadDialog } from '$lib/utils/file-uploader';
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

  /**
   * A public album link (FL-56, prototype `PublicViewer.jsx`): the album's photos in the Frameleaf
   * timeline inside the public shell. Select mode picks tiles with a plain click; the header's
   * download takes everything or the selection, and only exists when the link allows downloads.
   */
  interface Props {
    sharedLink: SharedLinkResponseDto;
  }

  let { sharedLink }: Props = $props();

  const album = $derived(sharedLink.album as AlbumResponseDto);
  const subAlbums = $derived<SharedLinkSubAlbumResponseDto[]>(sharedLink.subAlbums ?? []);
  const subAlbumById = $derived(new Map(subAlbums.map((sub) => [sub.id, sub])));
  /** The open sub-album lives in the address (`?album=`), so Back, reload and a copied link all keep it. */
  const activeAlbumId = $derived(page.url.searchParams.get('album'));
  const activeSubAlbum = $derived(activeAlbumId ? subAlbumById.get(activeAlbumId) : undefined);
  const currentAlbum = $derived<AlbumResponseDto>(
    activeSubAlbum
      ? {
          ...album,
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
      : album,
  );
  /** Uploads through a link go into the album it was made for, so a sub-album's page does not offer them. */
  const canUpload = $derived(sharedLink.allowUpload && !activeSubAlbum);
  const childSubAlbums = $derived(subAlbums.filter((sub) => sub.parentId === currentAlbum.id));
  const breadcrumbs = $derived.by(() => {
    if (!activeSubAlbum) {
      return [] as { id: string | null; name: string }[];
    }
    const trail: { id: string | null; name: string }[] = [];
    const seen = new Set<string>();
    let cursor: SharedLinkSubAlbumResponseDto | undefined = activeSubAlbum;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      trail.push({ id: cursor.id, name: cursor.albumName });
      cursor = cursor.parentId ? subAlbumById.get(cursor.parentId) : undefined;
    }
    trail.push({ id: null, name: album.albumName });
    return trail.reverse();
  });

  const options = $derived({ albumId: currentAlbum.id, order: currentAlbum.order });
  let timelineManager = $state<TimelineManager>() as TimelineManager;
  /** FL-869: an album in Custom order shows that order here too, with its text cards (FL-881), read-only. */
  const customOrder = $derived(!!currentAlbum.isCustomOrder && childSubAlbums.length === 0);
  let customView = $state<AlbumCustomOrderView>();
  let viewerInvisible = $state(false);
  let selectMode = $state(false);

  const selectedCount = $derived(librarySession.selection.length);
  // A tile picked by its own checkbox is a selection too, so the header follows it.
  const selecting = $derived(selectMode || selectedCount > 0);
  const downloadFileName = $derived(namedArchiveName(currentAlbum.albumName, $t('frameleaf_archive_name_album')));

  const openSubAlbum = (id: string | null) => {
    const url = new URL(page.url.href);
    if (id && id !== album.id) {
      url.searchParams.set('album', id);
    } else {
      url.searchParams.delete('album');
    }
    selectMode = false;
    librarySession.clearSelection();
    handlePromiseError(goto(url));
  };

  /**
   * A shared link is not a library: its recipients get no bulk actions beyond the header's
   * download, so the library's selection bar is not mounted here.
   */
  const bulkContext = $derived({ sharedLinkId: sharedLink.id, readOnly: true });

  let alive = true;
  let generation = 0;
  let previousLinkId: string | undefined;
  let previousAlbumId: string | undefined;
  $effect.pre(() => {
    if (sharedLink.id === previousLinkId && album.id === previousAlbumId) {
      return;
    }
    previousLinkId = sharedLink.id;
    previousAlbumId = album.id;
    generation++;
    selectMode = false;
  });
  const captureView = () => {
    const owner = generation;
    const params = { ...authManager.params };
    const isCurrentSession = authManager.captureSession();
    return () =>
      alive &&
      owner === generation &&
      isCurrentSession() &&
      params.key === authManager.params.key &&
      params.slug === authManager.params.slug;
  };

  const stopDropUploads = getDropUploadContext()?.register((files) => {
    if (canUpload) {
      handlePromiseError(announceUploads(fileUploadHandler({ files, albumId: album.id })));
    }
  });
  const stopRetries = eventManager.on({ UploadRetry: (upload) => handlePromiseError(announceUploads(upload)) });
  onDestroy(() => {
    alive = false;
    stopRetries();
    stopDropUploads?.();
  });

  /**
   * FL-56 (`PublicViewer.jsx` handleFiles): "N items added to this share." A visitor has no event socket, so the
   * link and the photos are read again here to show what was added (FL-2120).
   */
  const announceUploads = async (upload: Promise<(string | undefined)[]>) => {
    const params = { ...authManager.params };
    const isCurrent = captureView();
    try {
      const uploaded = await upload;
      if (!isCurrent()) {
        return;
      }
      const count = uploaded.filter(Boolean).length;
      if (count === 0) {
        return;
      }
      toastManager.success($t('frameleaf_public_added', { values: { count } }));
      const updated = await getMySharedLink(params);
      if (!isCurrent()) {
        return;
      }
      // Kept for the route too: opening a photo loads the page again from this copy.
      setSharedLink(updated);
      sharedLink = updated;
      await Promise.all([timelineManager?.refresh(), customView?.reload()]);
    } catch (error) {
      if (isCurrent()) {
        throw error;
      }
    }
  };

  const setSelecting = (next: boolean) => {
    selectMode = next;
    librarySession.clearSelection();
  };

  /** Everything in the album, loading the months the timeline has not loaded yet. */
  const selectAll = async () => {
    if (customOrder) {
      librarySession.selectAll(customView?.assetIds() ?? []);
      return;
    }
    const manager = timelineManager;
    if (!manager) {
      return;
    }
    const isCurrentView = captureView();
    const isCurrent = () => manager === timelineManager && isCurrentView();
    try {
      const months = manager.months;
      const ids: string[] = [];
      for (const month of months) {
        if (!isCurrent()) {
          return;
        }
        if (!month.isLoaded) {
          await manager.loadTimelineMonth(month.yearMonth);
        }
        if (!isCurrent() || manager.months !== months || !month.isLoaded) {
          return;
        }
        for (const asset of month.assetsIterator()) {
          ids.push(asset.id);
        }
      }
      if (!isCurrent()) {
        return;
      }
      librarySession.selectAll(ids);
    } catch (error) {
      if (isCurrent()) {
        throw error;
      }
    }
  };

  const downloadSelected = () =>
    handlePromiseError(
      downloadArchive(downloadFileName, { assetIds: [...librarySession.selection] }).catch(ignoreCancelledDownload),
    );
</script>

<svelte:document
  use:shortcut={{
    shortcut: { key: 'Escape' },
    onShortcut: () => {
      if (!assetViewerManager.isViewing && selecting) {
        setSelecting(false);
      }
    },
  }}
/>

{#snippet description()}
  {#if breadcrumbs.length > 0}
    <nav class="pv-breadcrumbs" aria-label={$t('frameleaf_album_breadcrumbs')}>
      {#each breadcrumbs as crumb, index (crumb.id ?? 'root')}
        {#if index > 0}
          <Icon icon={mdiChevronRight} size="16" aria-hidden={true} />
        {/if}
        {#if index === breadcrumbs.length - 1}
          <span class="pv-crumb-current" aria-current="page">{crumb.name}</span>
        {:else}
          <button type="button" class="pv-crumb" onclick={() => openSubAlbum(crumb.id)}>{crumb.name}</button>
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
        {#each childSubAlbums as sub (sub.id)}
          <button type="button" class="pv-subalbum-card" onclick={() => openSubAlbum(sub.id)}>
            <span class="pv-subalbum-thumb" aria-hidden="true">
              {#if sub.albumThumbnailAssetId}
                <img
                  src={getAssetMediaUrl({ id: sub.albumThumbnailAssetId, size: AssetMediaSize.Thumbnail })}
                  alt=""
                  loading="lazy"
                />
              {:else}
                <Icon icon={sub.kind === AlbumKind.Collection ? mdiFolderOutline : mdiImageMultipleOutline} size="24" />
              {/if}
            </span>
            <span class="pv-subalbum-meta">
              <strong>{sub.albumName}</strong>
              <small>{$t('frameleaf_sharing.individual_items', { values: { count: sub.assetCount } })}</small>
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
  onSelectingChange={setSelecting}
  onUpload={() => handlePromiseError(announceUploads(openFileUploadDialog({ albumId: album.id })))}
  onDownloadAll={() => handlePromiseError(handleDownloadAlbum(currentAlbum))}
  onDownloadSelected={downloadSelected}
  onSendCopy={() => void sendCopiesWithFeedback([...librarySession.selection])}
  onAddToLibrary={() => void addToLibraryWithFeedback([...librarySession.selection], linkSource(sharedLink))}
  onSelectAll={() => handlePromiseError(selectAll())}
  onClear={() => librarySession.clearSelection()}
>
  <div class="pv-album h-full">
    {#if customOrder}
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
            header={description}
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
        {options}
        destination={{ kind: 'album', id: currentAlbum.id }}
        {bulkContext}
        {downloadFileName}
        selectionMode={selecting}
        noSelectionBar
        publicView
        onOpen={(asset) => void navigateToAsset(asset)}
      >
        {@render description()}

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
              <TimelineAssetViewer bind:invisible={viewerInvisible} {timelineManager} album={currentAlbum} />
            {/if}
          </Portal>
        {/snippet}
      </LibraryView>
    {/if}
  </div>
</PublicViewerShell>

<style>
  /*
   * PublicViewer (sharing.css .pv-grid): the photos start under the page header, not on its rule. The
   * space is outside the scrolling grid: as padding on the grid's own header it was scrolled away as
   * the page opened, because the grid opens on its first photo (FL-1870).
   */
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
