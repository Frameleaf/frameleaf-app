<script lang="ts">
  import { page } from '$app/state';
  import { shouldIgnoreEvent } from '$lib/actions/shortcut';
  import { motionFade } from '$lib/frameleaf/motion';
  import { getPrivateBrowserStateGeneration } from '$lib/frameleaf/private-browser-state';
  import { libraryUploadScope, searchContextFor } from '$lib/frameleaf/search-context';
  import { DURATION } from '$lib/frameleaf/tokens';
  import '$lib/frameleaf/tokens.css';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getDropUploadContext } from '$lib/stores/drag-and-drop-files.store';
  import { appPath } from '$lib/utils/base-path';
  import { fileUploadHandler } from '$lib/utils/file-uploader';
  import { isAlbumsRoute, isLockedFolderRoute } from '$lib/utils/navigation';
  import { rememberDroppedPath } from '$lib/utils/xmp-pairing';
  import { getAlbumInfo, type AlbumResponseDto } from '@frameleaf/sdk';
  import { Icon, Theme as AppTheme, themeManager, toastManager } from '@frameleaf/ui';
  import { mdiCloudUploadOutline, mdiShieldLockOutline } from '@mdi/js';
  import { boards2 } from '$lib/frameleaf/boards2.svelte';
  import { t } from '$lib/frameleaf/boards-words';

  // Display destination feedback during external file drags across library, album, Boards, and locked views.
  const isBoardsRoute = $derived(/^\/pro(?:\/|$)/.test(appPath(page.url.pathname)));

  const activeBoardsCollectionId = $derived.by(() => {
    if (!isBoardsRoute) {
      return undefined;
    }
    const scopedIds = searchContextFor(new URL(page.url.href)).query.filter.albumIds?.any;
    return scopedIds?.length === 1 ? scopedIds[0] : undefined;
  });

  const pageAlbumId = $derived(
    isAlbumsRoute(page.route?.id) ? page.params.albumId : isBoardsRoute ? activeBoardsCollectionId : undefined,
  );
  /** 2.0: a collection the person may only look at takes nothing, so files go to their own Boards. */
  const viewOnly = $derived(boards2.parts?.viewOnly(pageAlbumId));
  const targetAlbumId = $derived(viewOnly ? undefined : pageAlbumId);
  const inLockedView = $derived(isLockedFolderRoute(page.route.id));
  const colorScheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');

  let cachedCollection = $state<{ id: string; label: string | null } | undefined>();

  const fetchCollectionName = (collectionId: string) => {
    if (cachedCollection?.id === collectionId) {
      return;
    }
    cachedCollection = { id: collectionId, label: null };
    void getAlbumInfo({ id: collectionId })
      .then((info) => {
        if (cachedCollection?.id === collectionId) {
          cachedCollection = { id: collectionId, label: info.albumName.trim() || null };
        }
      })
      .catch(() => {
        // Fallback label remains active if lookup fails.
      });
  };

  const destinationAlbumName = $derived.by(() => {
    if (!targetAlbumId) {
      return null;
    }
    if (targetAlbumId === activeBoardsCollectionId) {
      return cachedCollection?.id === targetAlbumId ? cachedCollection.label : null;
    }
    const routeAlbum = (page.data as { album?: { id?: string; albumName?: string } } | undefined)?.album;
    return routeAlbum?.id === targetAlbumId ? routeAlbum.albumName?.trim() || null : null;
  });

  const overlayHeading = $derived.by(() => {
    if (inLockedView) {
      return $t('frameleaf_transfer_drop_title_locked');
    }
    if (targetAlbumId) {
      return destinationAlbumName
        ? $t('frameleaf_transfer_drop_title_album', { values: { album: destinationAlbumName } })
        : $t('frameleaf_transfer_drop_title_this_album');
    }
    if (isBoardsRoute || viewOnly) {
      return $t('frameleaf_boards_drop_title');
    }
    return $t('frameleaf_transfer_drop_title');
  });

  const overlaySubtext = $derived.by(() => {
    if (inLockedView) {
      return $t('frameleaf_transfer_drop_hint_locked');
    }
    if (targetAlbumId) {
      return $t('frameleaf_transfer_drop_hint_album');
    }
    if (viewOnly) {
      return $t(viewOnly);
    }
    if (isBoardsRoute) {
      return $t('frameleaf_boards_drop_hint');
    }
    return $t('frameleaf_transfer_drop_hint');
  });

  let overlayVisible = $state(false);
  let activeDragCounter = 0;
  let draggingInternally = false;
  let isAlive = true;

  $effect(() => {
    return () => {
      isAlive = false;
    };
  });

  const dropContext = getDropUploadContext();

  const clearDragState = () => {
    activeDragCounter = 0;
    overlayVisible = false;
  };

  const carriesFiles = (event: DragEvent): boolean =>
    Boolean(event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files'));

  // eslint-disable-next-line tscompat/tscompat -- Runtime capability probe for directory entry traversal.
  const supportsDirectoryEntries = () => typeof DataTransferItem.prototype.webkitGetAsEntry === 'function';

  const isDirectoryEntry = (entry?: FileSystemEntry): entry is FileSystemDirectoryEntry => Boolean(entry?.isDirectory);

  const isFileEntry = (entry?: FileSystemEntry): entry is FileSystemFileEntry => Boolean(entry?.isFile);

  const resolveFileEntry = (entry: FileSystemFileEntry) =>
    new Promise<File>((resolve, reject) => {
      entry.file(resolve, reject);
    });

  const readDirectoryChunk = (reader: FileSystemDirectoryReader) =>
    new Promise<FileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });

  const collectDirectoryChildren = async (
    directory: FileSystemDirectoryEntry,
    stillValid: () => boolean,
  ): Promise<FileSystemEntry[]> => {
    const reader = directory.createReader();
    const collected: FileSystemEntry[] = [];

    while (stillValid()) {
      const batch = await readDirectoryChunk(reader);
      if (batch.length === 0) {
        break;
      }
      collected.push(...batch);
    }

    return collected;
  };

  const flattenTransferEntries = async (
    initialEntries: FileSystemEntry[],
    stillValid: () => boolean,
  ): Promise<File[]> => {
    const resolvedFiles: File[] = [];
    const stack = [...initialEntries];

    while (stillValid() && stack.length > 0) {
      const next = stack.pop();
      if (isDirectoryEntry(next)) {
        const children = await collectDirectoryChildren(next, stillValid);
        for (const child of children) {
          stack.push(child);
        }
      } else if (isFileEntry(next)) {
        const file = await resolveFileEntry(next);
        rememberDroppedPath(file, next.fullPath);
        resolvedFiles.push(file);
      }
    }

    return resolvedFiles;
  };

  const extractTransferFiles = async (transfer: DataTransfer, stillValid: () => boolean): Promise<File[]> => {
    if (!supportsDirectoryEntries()) {
      return Array.from(transfer.files);
    }

    const pendingEntries: FileSystemEntry[] = [];
    const directFiles: File[] = [];

    for (const item of transfer.items) {
      // eslint-disable-next-line tscompat/tscompat -- Checked via supportsDirectoryEntries() above.
      const entry = item.webkitGetAsEntry();
      if (entry) {
        pendingEntries.push(entry);
      } else {
        const rawFile = item.getAsFile();
        if (rawFile) {
          directFiles.push(rawFile);
        }
      }
    }

    const nestedFiles = await flattenTransferEntries(pendingEntries, stillValid);
    return [...directFiles, ...nestedFiles];
  };

  const dispatchTransferUpload = async (transfer?: DataTransfer | null, pasted = false) => {
    if (!transfer) {
      return;
    }

    const stateGeneration = getPrivateBrowserStateGeneration();
    const originPath = page.url.pathname;
    const ownerUserId = authManager.authenticated ? authManager.user.id : undefined;
    const viaSharedLink = authManager.isSharedLink;
    const { key: shareKey, slug: shareSlug } = authManager.params;
    const destinationAlbum = targetAlbumId;
    // The overlay has said it for a drop; a paste shows none.
    const notice = pasted && viewOnly;
    const scope = libraryUploadScope(
      new URL(page.url.href),
      (page.data as { album?: AlbumResponseDto } | undefined)?.album,
    );
    const lockedDestination = inLockedView;
    const sharedReceiver = dropContext?.capture();

    const stillOwned = () =>
      isAlive &&
      getPrivateBrowserStateGeneration() === stateGeneration &&
      page.url.pathname === originPath &&
      (authManager.authenticated ? authManager.user.id : undefined) === ownerUserId &&
      authManager.isSharedLink === viaSharedLink &&
      authManager.params.key === shareKey &&
      authManager.params.slug === shareSlug;

    const files = await extractTransferFiles(transfer, stillOwned);
    if (!stillOwned()) {
      return;
    }

    if (viaSharedLink) {
      sharedReceiver?.(files);
      return;
    }

    if (notice && files.length > 0) {
      toastManager.primary($t(notice));
    }
    await fileUploadHandler({
      files,
      albumId: destinationAlbum,
      isLockedAssets: lockedDestination,
      libraryScope: scope,
    });
  };

  const handlePaste = (event: ClipboardEvent) => {
    if (shouldIgnoreEvent(event)) {
      return;
    }
    return dispatchTransferUpload(event.clipboardData, true);
  };

  const handleDragStart = () => {
    draggingInternally = true;
  };

  const handleDragEnd = () => {
    draggingInternally = false;
    clearDragState();
  };

  const handleDragEnter = (event: DragEvent) => {
    if (draggingInternally || !carriesFiles(event)) {
      return;
    }
    event.preventDefault();
    activeDragCounter += 1;
    if (!overlayVisible && activeBoardsCollectionId) {
      fetchCollectionName(activeBoardsCollectionId);
    }
    overlayVisible = true;
  };

  const handleDragLeave = (event: DragEvent) => {
    if (draggingInternally || !carriesFiles(event)) {
      return;
    }
    activeDragCounter = Math.max(0, activeDragCounter - 1);
    if (activeDragCounter === 0) {
      overlayVisible = false;
    }
  };

  const handleDragOver = (event: DragEvent) => {
    if (draggingInternally || !carriesFiles(event)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDrop = async (event: DragEvent) => {
    if (draggingInternally) {
      clearDragState();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clearDragState();
    await dispatchTransferUpload(event.dataTransfer);
  };
</script>

<svelte:window
  onpaste={handlePaste}
  ondragenter={handleDragEnter}
  ondragleave={handleDragLeave}
  ondragover={handleDragOver}
  ondragend={handleDragEnd}
/>

<svelte:body ondragstart={handleDragStart} ondrop={handleDrop} />

{#if overlayVisible}
  <div
    class="frameleaf fl-drop-overlay"
    data-theme={colorScheme}
    role="status"
    aria-live="polite"
    transition:motionFade={{ duration: DURATION.fade }}
  >
    <div class="fl-drop-frame" aria-hidden="true"></div>
    <div class="fl-drop-card fl-pop fl-origin-center">
      <Icon icon={inLockedView ? mdiShieldLockOutline : mdiCloudUploadOutline} size="40" aria-hidden="true" />
      <strong>{overlayHeading}</strong>
      <span>{overlaySubtext}</span>
    </div>
  </div>
{/if}

<style>
  .fl-drop-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--fl-z-toast);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--fl-canvas) 55%, transparent);
    -webkit-backdrop-filter: var(--fl-scrim-blur);
    backdrop-filter: var(--fl-scrim-blur);
  }
  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-drop-overlay {
      background: color-mix(in srgb, var(--fl-canvas), transparent 8%);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
  .fl-drop-frame {
    position: absolute;
    inset: 0.75rem;
    border: 2px dashed var(--fl-accent);
    border-radius: var(--fl-radius-card);
    pointer-events: none;
  }
  .fl-drop-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 2rem 2.5rem;
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-sheet);
    box-shadow: var(--fl-shadow-4);
    max-width: min(28rem, calc(100vw - 3rem));
    text-align: center;
  }
  .fl-drop-card :global(svg) {
    color: var(--fl-accent);
  }
  .fl-drop-card strong {
    font-size: 1.0625rem;
    overflow-wrap: anywhere;
  }
  .fl-drop-card span {
    color: var(--fl-muted);
    font-size: 0.8125rem;
  }
</style>
