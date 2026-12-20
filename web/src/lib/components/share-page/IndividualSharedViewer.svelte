<script lang="ts">
  import { shortcut } from '$lib/actions/shortcut';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import PublicViewerShell from '$lib/components/frameleaf/PublicViewerShell.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import { addToLibraryWithFeedback, linkSource } from '$lib/frameleaf/add-to-library';
  import { namedArchiveName } from '$lib/frameleaf/archive-name';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { sendCopiesWithFeedback } from '$lib/frameleaf/send-copy';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { getDropUploadContext } from '$lib/stores/drag-and-drop-files.store';
  import { handlePromiseError, setSharedLink } from '$lib/utils';
  import { downloadArchive, ignoreCancelledDownload, navigateToAsset } from '$lib/utils/asset-utils';
  import { fileUploadHandler, openFileUploadDialog } from '$lib/utils/file-uploader';
  import { handleError } from '$lib/utils/handle-error';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { getMySharedLink, type SharedLinkResponseDto } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    sharedLink: SharedLinkResponseDto;
    isOwned: boolean;
  }

  let { sharedLink = $bindable(), isOwned }: Props = $props();

  const items = $derived(sharedLink.assets);
  const gridItems = $derived(items.map((item) => toTimelineAsset(item)));
  let manualSelectMode = $state(false);

  const selectedCount = $derived(librarySession.selection.length);
  const isSelecting = $derived(manualSelectMode || selectedCount > 0);
  const bulkContext = $derived({ readOnly: true, sharedLinkId: isOwned ? sharedLink.id : null });
  const archiveFileName = $derived(namedArchiveName(sharedLink.description, $t('frameleaf_archive_name_shared')));
  const viewerTitle = $derived(sharedLink.description || $t('frameleaf_public_default_title'));

  let mounted = true;
  let linkGeneration = 0;
  let activeLinkId: string | undefined;

  $effect.pre(() => {
    if (sharedLink.id === activeLinkId) {
      return;
    }
    activeLinkId = sharedLink.id;
    linkGeneration += 1;
    manualSelectMode = false;
  });

  const captureViewGuard = () => {
    const expectedGeneration = linkGeneration;
    const expectedParams = { ...authManager.params };
    const isSessionValid = authManager.captureSession();
    return () =>
      mounted &&
      expectedGeneration === linkGeneration &&
      isSessionValid() &&
      expectedParams.key === authManager.params.key &&
      expectedParams.slug === authManager.params.slug;
  };

  const syncUploadedAssets = async (uploadPromise: Promise<(string | undefined)[]>) => {
    const queryParams = { ...authManager.params };
    const stillActive = captureViewGuard();
    try {
      const ids = await uploadPromise;
      const addedCount = ids.filter(Boolean).length;
      if (addedCount === 0 || !stillActive()) {
        return;
      }
      const refreshed = await getMySharedLink(queryParams);
      if (!stillActive()) {
        return;
      }
      setSharedLink(refreshed);
      sharedLink = refreshed;
      toastManager.success($t('frameleaf_public_added', { values: { count: addedCount } }));
    } catch (error) {
      if (stillActive()) {
        handleError(error, $t('errors.unable_to_add_assets_to_shared_link'));
      }
    }
  };

  const uploadAssets = (files: File[] = []) =>
    syncUploadedAssets(files.length === 0 ? openFileUploadDialog() : fileUploadHandler({ files }));

  const dropContext = getDropUploadContext();
  const unregisterDrop = dropContext?.register((files) => {
    if (sharedLink.allowUpload) {
      handlePromiseError(uploadAssets(files));
    }
  });
  const unsubscribeRetry = eventManager.on({
    UploadRetry: (upload) => handlePromiseError(syncUploadedAssets(upload)),
  });

  onDestroy(() => {
    mounted = false;
    unsubscribeRetry();
    unregisterDrop?.();
  });

  const downloadAssets = (assetIds: string[]) =>
    handlePromiseError(downloadArchive(archiveFileName, { assetIds }).catch(ignoreCancelledDownload));

  const updateSelecting = (enabled: boolean) => {
    manualSelectMode = enabled;
    librarySession.clearSelection();
  };

  const pruneAssets = (removedIds: string[]) => {
    const excluded = new Set(removedIds);
    sharedLink = { ...sharedLink, assets: sharedLink.assets.filter((item) => !excluded.has(item.id)) };
  };

  const selectAllItems = () => {
    librarySession.selectAll(items.map((item) => item.id));
  };
</script>

<svelte:document
  use:shortcut={{
    shortcut: { key: 'Escape' },
    onShortcut: () => {
      if (!assetViewerManager.isViewing && isSelecting) {
        updateSelecting(false);
      }
    },
  }}
/>

<PublicViewerShell
  {sharedLink}
  title={viewerTitle}
  count={items.length}
  selecting={isSelecting}
  {selectedCount}
  onSelectingChange={updateSelecting}
  onUpload={() => handlePromiseError(uploadAssets())}
  onDownloadAll={() => downloadAssets(items.map((item) => item.id))}
  onDownloadSelected={() => downloadAssets([...librarySession.selection])}
  onSendCopy={() => void sendCopiesWithFeedback([...librarySession.selection])}
  onAddToLibrary={() => void addToLibraryWithFeedback([...librarySession.selection], linkSource(sharedLink))}
  onSelectAll={selectAllItems}
  onClear={() => librarySession.clearSelection()}
  noSelectBar={isOwned}
>
  <div class="pt-4">
    <ResultsView
      assets={gridItems}
      {bulkContext}
      downloadFileName={archiveFileName}
      selectionMode={isSelecting}
      noSelectionBar={!isOwned}
      onSelectAll={selectAllItems}
      onRemoved={pruneAssets}
      onOpen={(asset) => void navigateToAsset(asset)}
    >
      {#snippet empty()}
        <EmptyState
          title={$t('frameleaf_public_empty_title')}
          message={sharedLink.allowUpload ? $t('frameleaf_public_empty_upload') : $t('frameleaf_public_empty_owner')}
        />
      {/snippet}
    </ResultsView>
  </div>
</PublicViewerShell>

<ResultsAssetViewer assets={items} onRemove={(id) => pruneAssets([id])} emptyRoute={Route.photos()} />
