<script lang="ts">
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { shortcut } from '$lib/actions/shortcut';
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

  /**
   * A public link to hand-picked items (FL-56, prototype `PublicViewer.jsx`): the items in the
   * Frameleaf grid inside the public shell, with the same Select mode and download as an album link.
   */
  interface Props {
    sharedLink: SharedLinkResponseDto;
    isOwned: boolean;
  }

  let { sharedLink = $bindable(), isOwned }: Props = $props();

  let assets = $derived(sharedLink.assets);
  const timelineAssets = $derived(assets.map((asset) => toTimelineAsset(asset)));
  let selectMode = $state(false);

  const selectedCount = $derived(librarySession.selection.length);
  // A tile picked by its own checkbox is a selection too, so the header follows it.
  const selecting = $derived(selectMode || selectedCount > 0);

  /**
   * A shared link is read-only for the people it is shared with, so they get the header's download
   * and no selection bar. Its owner may additionally prune the link, which is why the owner keeps
   * the library's selection bar and why the link id only reaches the bulk context when they own it.
   */
  const bulkContext = $derived({ readOnly: true, sharedLinkId: isOwned ? sharedLink.id : null });

  /** FL-45: an individual link has no album to name the download after; its description often is
   * descriptive, and the generic "Shared" label stands in when it is not. */
  const sharedDownloadFileName = $derived(
    namedArchiveName(sharedLink.description, $t('frameleaf_archive_name_shared')),
  );

  let alive = true;
  let generation = 0;
  let previousLinkId: string | undefined;
  $effect.pre(() => {
    if (sharedLink.id === previousLinkId) {
      return;
    }
    previousLinkId = sharedLink.id;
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
    if (sharedLink.allowUpload) {
      handlePromiseError(handleUploadAssets(files));
    }
  });
  const stopRetries = eventManager.on({ UploadRetry: (upload) => handlePromiseError(showUploaded(upload)) });
  onDestroy(() => {
    alive = false;
    stopRetries();
    stopDropUploads?.();
  });

  // A cancelled download is the user's choice, not an error to log.
  const download = (assetIds: string[]) =>
    handlePromiseError(downloadArchive(sharedDownloadFileName, { assetIds }).catch(ignoreCancelledDownload));

  /**
   * FL-56 (`PublicViewer.jsx` handleFiles): the server adds each upload through a link to that link,
   * so the link is read again to show the new items, and the count is announced.
   */
  const handleUploadAssets = (files: File[] = []) =>
    showUploaded(files.length === 0 ? openFileUploadDialog() : fileUploadHandler({ files }));
  const showUploaded = async (upload: Promise<(string | undefined)[]>) => {
    const params = { ...authManager.params };
    const isCurrent = captureView();
    try {
      const uploaded = await upload;
      const count = uploaded.filter(Boolean).length;
      if (count === 0 || !isCurrent()) {
        return;
      }
      const updated = await getMySharedLink(params);
      if (!isCurrent()) {
        return;
      }
      // Kept for the route too: opening a photo loads the page again from this copy (FL-2120).
      setSharedLink(updated);
      sharedLink = updated;
      toastManager.success($t('frameleaf_public_added', { values: { count } }));
    } catch (error) {
      if (isCurrent()) {
        handleError(error, $t('errors.unable_to_add_assets_to_shared_link'));
      }
    }
  };

  const setSelecting = (next: boolean) => {
    selectMode = next;
    librarySession.clearSelection();
  };

  /** The link's own asset list is what the grid reads, so a prune drops the ids from it. */
  const handleRemoved = (ids: string[]) => {
    const removed = new Set(ids);
    sharedLink = { ...sharedLink, assets: sharedLink.assets.filter((asset) => !removed.has(asset.id)) };
  };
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

<PublicViewerShell
  {sharedLink}
  title={sharedLink.description || $t('frameleaf_public_default_title')}
  count={assets.length}
  {selecting}
  {selectedCount}
  onSelectingChange={setSelecting}
  onUpload={() => handlePromiseError(handleUploadAssets())}
  onDownloadAll={() => download(assets.map((asset) => asset.id))}
  onDownloadSelected={() => download([...librarySession.selection])}
  onSendCopy={() => void sendCopiesWithFeedback([...librarySession.selection])}
  onAddToLibrary={() => void addToLibraryWithFeedback([...librarySession.selection], linkSource(sharedLink))}
  onSelectAll={() => librarySession.selectAll(assets.map((asset) => asset.id))}
  onClear={() => librarySession.clearSelection()}
  noSelectBar={isOwned}
>
  <div class="pt-4">
    <ResultsView
      assets={timelineAssets}
      {bulkContext}
      downloadFileName={sharedDownloadFileName}
      selectionMode={selecting}
      noSelectionBar={!isOwned}
      onSelectAll={() => librarySession.selectAll(assets.map((asset) => asset.id))}
      onRemoved={handleRemoved}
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

<ResultsAssetViewer {assets} onRemove={(id) => handleRemoved([id])} emptyRoute={Route.photos()} />
