<script lang="ts">
  /**
   * Frameleaf Folders: storage folders as a visual browser (FL-46, redesigned after the approved
   * mock `design/frameleaf/template/src/FoldersV2.jsx` and `discovery-v2.css`).
   *
   * One layout for the top and every folder: the folder's name as the title, its path as pills, its
   * folders as piles of their own photos, then the photos directly in it. Columns is the fast way
   * down a deep tree on a wide screen.
   *
   * - The tree, counts, sizes, covers and dates come from `GET /view/folder/summary`
   *   (`$lib/frameleaf/folder-tree`), the open folder's files from `GET /view/folder`; both list only
   *   the owner's Timeline items the session may see, so nothing archived, trashed, Locked or hidden
   *   is listed or counted. No card asks the server for anything.
   * - The open folder is the page address (`?path=`), so a link opens it and browser Back returns to
   *   the previous one. The top is the first folder that holds files or branches, never "/".
   * - A folder named after an account's id reads as that person's uploads; its real path stays
   *   visible ("On disk: ...") and is what Copy path copies.
   * - The files are the Frameleaf results grid (`ResultsView`), so they open in the viewer and carry
   *   the library's selection and bulk actions, with an offline badge for an external library file
   *   that went missing.
   *
   * A storage folder is where originals live on disk, not an album: nothing here moves, renames or
   * deletes a folder.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { afterNavigate, beforeNavigate, goto, invalidateAll } from '$app/navigation';
  import { gotoWithFocusAndScroll } from '$lib/utils/navigation';
  import { emptyDiscoveryQuery } from '$lib/components/discovery/query';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import DatesToCheckLink from '$lib/components/frameleaf/DatesToCheckLink.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import FolderCardGrid from '$lib/components/frameleaf/folders/FolderCardGrid.svelte';
  import FolderColumns from '$lib/components/frameleaf/folders/FolderColumns.svelte';
  import FolderPath from '$lib/components/frameleaf/folders/FolderPath.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import Status from '$lib/components/frameleaf/Status.svelte';
  import { monthSpan } from '$lib/frameleaf/album-directory';
  import {
    exclusionOf,
    faceFolderExclusions,
    isFaceFolderExcluded,
  } from '$lib/frameleaf/face-folder-exclusions.svelte';
  import {
    FOLDER_ROOT_PATH,
    findFolders,
    firstUsefulFolder,
    folderAccountName,
    folderSorts,
    folderTrail,
    formatBytes,
    normalizeFoldersView,
    resolveFolder,
    sortFolderFiles,
    sortFolders,
    type FolderAccounts,
    type FolderLabel,
    type FolderNode,
    type FolderSort,
    type FoldersViewMode,
    type FolderTree,
  } from '$lib/frameleaf/folder-tree';
  import type { CellGridOptions } from '$lib/frameleaf/library-grid';
  import { libraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
  import { viewInLibraryHref } from '$lib/frameleaf/library-query-options';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { Route } from '$lib/route';
  import { FOLDER_FILES_PAGE, foldersColumnsFit, foldersStore, foldersView } from '$lib/stores/folders.svelte';
  import { writeToClipboard } from '$lib/utils';
  import { navigateToAsset } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import type { AssetResponseDto, FaceFolderExclusionPreviewResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountCheckOutline,
    mdiChevronLeft,
    mdiContentCopy,
    mdiDotsHorizontal,
    mdiFaceRecognition,
    mdiFolderCancelOutline,
    mdiFolderOpenOutline,
    mdiFolderOutline,
    mdiFormatText,
    mdiMagnify,
    mdiSortVariant,
    mdiTimelineClockOutline,
    mdiUndoVariant,
    mdiViewColumnOutline,
    mdiViewGridOutline,
  } from '@mdi/js';
  import { onMount, tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { locale, t } from 'svelte-i18n';

  interface Props {
    tree: FolderTree;
    /** The open folder's path. */
    path: string;
    /** The open folder's own files. */
    assets: AssetResponseDto[];
    /** The open folder's files could not be loaded; everything else still shows. */
    assetsFailed?: boolean;
    /** The files were not asked for, because the page opened in columns, which show none. */
    assetsDeferred?: boolean;
    /** Account id to name, for friendly upload folders. Defaults to the signed-in account. */
    accounts?: FolderAccounts;
  }

  let { tree, path, assets, assetsFailed = false, assetsDeferred = false, accounts }: Props = $props();

  const headingId = $props.id();

  const top = $derived(firstUsefulFolder(tree));
  const folder = $derived(resolveFolder(tree, path));
  const isTop = $derived(folder === top);
  const trail = $derived(folderTrail(folder, top));
  const parent = $derived(isTop ? null : folder.parent);
  const hasFolders = $derived(tree.root.count > 0 || tree.root.children.length > 0);

  // The accounts the session already holds: the signed-in one. Nothing is requested to name more.
  const knownAccounts = $derived<FolderAccounts>(
    accounts ?? (authManager.authenticated ? { [authManager.user.id]: authManager.user.name } : {}),
  );
  const accountName = (node: FolderNode) => folderAccountName(node, knownAccounts);
  /** A folder's name: an account's uploads by the person's name, anything else as it is on disk. */
  const label = $derived.by<FolderLabel>(() => {
    const translate = $t;
    const known = knownAccounts;
    return (node) => {
      const account = folderAccountName(node, known);
      return account ? translate('frameleaf_folders_uploads_of', { values: { name: account } }) : node.name;
    };
  });
  /** The same, with the top of the browser as "All folders". */
  const nameOf = $derived.by<FolderLabel>(() => {
    const allFolders = $t('frameleaf_folders_all');
    const named = label;
    const first = top;
    return (node) => (node === first ? allFolders : named(node));
  });
  // A friendly name hides where the folder is, and so does a top that sits below "/": say it.
  const showsDisk = $derived(
    trail.some((node) => accountName(node) !== null) || (isTop && top.path !== FOLDER_ROOT_PATH),
  );
  const diskTitle = (node: FolderNode) =>
    accountName(node) ? $t('frameleaf_folders_on_disk', { values: { path: node.name } }) : undefined;
  // "On disk: " and whatever a language puts after the path, so the path alone is clipped when long.
  // The object replacement character stands in for the path while the sentence is translated.
  const PATH_SLOT = '\u{FFFC}';
  const diskWords = $derived($t('frameleaf_folders_on_disk', { values: { path: PATH_SLOT } }).split(PATH_SLOT));

  const itemCount = (count: number) => $t('frameleaf_folders_item_count', { values: { count } });
  const dateRange = (node: FolderNode) =>
    monthSpan(node.startDate ?? undefined, node.endDate ?? undefined, $locale ?? undefined);
  /** "108 items · 2.6 GB · Aug 2026" */
  const summary = $derived([itemCount(folder.count), formatBytes(folder.size), dateRange(folder)].filter(Boolean));
  /** "108 items · 4 folders · 2.6 GB" */
  const cardNote = (node: FolderNode) =>
    [
      itemCount(node.count),
      node.children.length > 0
        ? $t('frameleaf_folders_folder_count', { values: { count: node.children.length } })
        : null,
      formatBytes(node.size),
    ]
      .filter(Boolean)
      .join(' · ');
  /** "19 items · in uploads": where a found folder is. */
  const foundNote = (node: FolderNode) =>
    `${itemCount(node.count)} · ${$t('frameleaf_folders_found_in', {
      values: {
        place:
          folderTrail(node, top)
            .slice(1, -1)
            .map((crumb) => label(crumb))
            .join(' › ') || $t('frameleaf_folders_all'),
      },
    })}`;

  // The viewer's choices, remembered on this device like the Albums page's view.
  const stored = $derived(normalizeFoldersView($foldersView));
  const columnsFit = $derived(foldersColumnsFit());
  const view = $derived<FoldersViewMode>(stored.view === 'columns' && columnsFit ? 'columns' : 'grid');
  const fileNames = $derived(stored.fileNames);
  const setView = (mode: FoldersViewMode) => {
    $foldersView = { ...stored, view: mode };
  };
  const phone = $derived(libraryGridPreferences.phone);

  const sortLabels: Record<FolderSort, () => string> = {
    name: () => $t('frameleaf_folders_sort_name'),
    newest: () => $t('frameleaf_folders_sort_newest'),
    largest: () => $t('frameleaf_folders_sort_largest'),
    items: () => $t('frameleaf_folders_sort_items'),
  };
  let sort = $state<FolderSort>('name');
  let search = $state('');
  let status = $state('');
  const query = $derived(search.trim());
  const found = $derived(query ? sortFolders(findFolders(top, query, label), sort, label) : []);
  const folders = $derived(sortFolders(folder.children, sort, label));

  const hrefOf = (node: FolderNode) => Route.folders({ path: node.path });
  /** A step inside the page (a neighbouring folder, a row in the columns): focus stays where it is. */
  const go = (node: FolderNode, { replace = false }: { replace?: boolean } = {}) =>
    goto(hrefOf(node), { reset: false, replace });
  /** Open a folder in the grid from the columns (Enter, a double click, Open). */
  const openInGrid = async (node: FolderNode) => {
    setView('grid');
    if (node !== folder) {
      await gotoWithFocusAndScroll(hrefOf(node), { keepFocus: true });
    }
    // The row or button that was pressed went with the columns; reading starts at the folder's name.
    await tick();
    scrollerOf()?.scrollTo({ top: 0, behavior: 'instant' });
    heading?.focus({ preventScroll: true });
  };
  /** A found folder's card is a link; it opens in the grid, whichever view the search began in. */
  const onFoundOpen = (node: FolderNode) => {
    if (stored.view !== 'grid') {
      setView('grid');
    }
    // Already the open folder: the link goes nowhere new, so only the search is in the way.
    if (node === folder) {
      search = '';
    }
  };

  // Another folder starts clean: its own selection, no search and no message about the last one.
  $effect(() => {
    void folder.path;
    untrack(() => {
      librarySession.clearSelection();
      search = '';
      status = '';
    });
  });

  let section = $state<HTMLElement>();
  let heading = $state<HTMLElement>();
  const scrollerOf = (): HTMLElement | null => {
    for (let node = section?.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') {
        return node;
      }
    }
    return null;
  };
  // Where each folder was scrolled to, so Back from a subfolder lands on the card that opened it.
  const scrolledTo = new Map<string, number>();
  let arrivedAt = untrack(() => folder.path);
  beforeNavigate(() => {
    const scroller = scrollerOf();
    if (scroller) {
      scrolledTo.set(folder.path, scroller.scrollTop);
    }
  });
  afterNavigate(({ type }) => {
    const from = arrivedAt;
    arrivedAt = folder.path;
    // The same folder: the viewer opening or closing over it.
    if (from === folder.path) {
      return;
    }
    const scroller = scrollerOf();
    if (type === 'popstate') {
      const offset = scrolledTo.get(folder.path) ?? 0;
      void tick().then(() => scroller?.scrollTo({ top: offset, behavior: 'instant' }));
      return;
    }
    // A followed link dropped focus on the page; the folder's name is where reading starts.
    if (type === 'link') {
      heading?.focus({ preventScroll: true });
    }
    // A step in the columns leaves the page where it is.
    if (view !== 'columns') {
      scroller?.scrollTo({ top: 0, behavior: 'instant' });
    }
  });

  // The page opened in columns without the folder's files; the grid asks for them once.
  let askedForFiles = false;
  $effect(() => {
    if (!assetsDeferred) {
      askedForFiles = false;
      return;
    }
    if (view === 'grid' && !askedForFiles) {
      askedForFiles = true;
      void invalidateAll();
    }
  });

  let retrying = $state(false);
  const retryFiles = async () => {
    retrying = true;
    try {
      await invalidateAll();
    } finally {
      retrying = false;
    }
  };

  const removed = new SvelteSet<string>();
  let changed = $state<Record<string, AssetResponseDto>>({});
  // FL-1907: the folder's files are read a page at a time, in name order; the store holds the pages read so far
  const loaded = $derived(foldersStore.cachedFiles(path) ?? assets);
  // while a refresh has let the store's pages go, the page's own first page says whether more are to come
  const complete = $derived(
    assetsFailed ||
      assetsDeferred ||
      (foldersStore.cachedFiles(path) ? foldersStore.isComplete(path) : assets.length < FOLDER_FILES_PAGE),
  );
  /**
   * The folder's file count while pages are still to come: the tree's, less what left it here. Only files
   * of this folder's pages count, so a removal elsewhere, or one a fresh read already left out, is not taken off.
   */
  const fileTotal = $derived(Math.max(0, folder.directCount - loaded.filter((asset) => removed.has(asset.id)).length));
  /** Whether the read finished: for `all`, with every file of the folder read. */
  const readMore = async (all = false): Promise<boolean> => {
    try {
      if (!foldersStore.cachedFiles(path)) {
        // let go by a refresh whose tree read failed: read the folder's first page again, then on from it
        await foldersStore.fetchAssetsByPath(path);
        if (!all) {
          return true;
        }
      }
      if (all) {
        return await foldersStore.loadAllByPath(path);
      }
      await foldersStore.loadMoreByPath(path);
      return true;
    } catch (error) {
      handleError(error, $t('errors.frameleaf_folders_unable_to_load'));
      return false;
    }
  };
  // Only name order comes from the server a page at a time; the other orders need every file first.
  $effect(() => {
    if (!complete && sort !== 'name' && sort !== 'items') {
      void readMore(true);
    }
  });
  const files = $derived(
    sortFolderFiles(
      loaded
        .filter((asset) => !removed.has(asset.id))
        .map((asset) => ({
          ...(changed[asset.id] ?? asset),
          fileSizeInByte: (changed[asset.id] ?? asset).exifInfo?.fileSizeInByte ?? null,
        })),
      sort,
    ) as (AssetResponseDto & { fileSizeInByte: number | null })[],
  );
  const byId = $derived(new Map(files.map((asset) => [asset.id, asset])));
  const timelineAssets = $derived(files.map((asset) => toTimelineAsset(asset)));

  /**
   * Mock `.dv2-files`: square tiles 150px and up with a hair of space between them (three across on
   * phones); with File names on, room under each for its name and size (two across on phones).
   */
  const cellOptions = $derived<CellGridOptions>(
    fileNames
      ? { minCellWidth: 150, aspect: 1, gap: phone ? 10 : 12, captionHeight: 44, columns: phone ? 2 : undefined }
      : { minCellWidth: 150, aspect: 1, gap: phone ? 3 : 4, captionHeight: 0, columns: phone ? 3 : undefined },
  );

  const refresh = async () => {
    foldersStore.bustAssetCache();
    try {
      await foldersStore.fetchTree({ refresh: true });
      await invalidateAll();
    } catch (error) {
      handleError(error, $t('errors.frameleaf_folders_unable_to_load'));
    }
  };
  const onRemoved = (ids: string[]) => {
    for (const id of ids) {
      removed.add(id);
    }
    // The tree's counts, sizes and covers, and every cached folder, change with what left this folder.
    void refresh();
  };

  const showInTimeline = (node: FolderNode) => {
    status = $t('frameleaf_folders_show_in_timeline_status', { values: { name: nameOf(node) } });
    // The Photos timeline narrowed to the folder path (M3): the time buckets apply it (FL-425). With the
    // slash it is this folder and the folders in it, as its count is, and not `/photos/Trip2` (FL-1452).
    const prefix = node.path.endsWith('/') ? node.path : `${node.path}/`;
    void goto(
      viewInLibraryHref(
        { ...emptyDiscoveryQuery(), filter: { originalPath: { startsWith: prefix } } },
        location.origin,
      ),
    );
  };

  // FL-934 "Don't look for faces here": the folders the person leaves out of face recognition. Without the
  // list the cards simply show no flag; the menu still offers the choice.
  onMount(() => {
    faceFolderExclusions.load({ refresh: true }).catch(() => {});
  });
  const facesOff = (node: FolderNode) => isFaceFolderExcluded(faceFolderExclusions.list, node.path);
  let facesFolder = $state.raw<FolderNode | null>(null);
  let facesOpen = $state(false);
  let facesPreview = $state.raw<FaceFolderExclusionPreviewResponseDto | null>(null);
  const askNoFaces = async (node: FolderNode) => {
    facesFolder = node;
    facesPreview = null;
    facesOpen = true;
    try {
      const preview = await faceFolderExclusions.preview(node.path);
      if (facesFolder === node) {
        facesPreview = preview;
      }
    } catch (error) {
      // a later folder's dialog stays open
      if (facesFolder === node) {
        facesOpen = false;
      }
      handleError(error, $t('frameleaf_folders_no_faces_failed'));
    }
  };
  const confirmNoFaces = async () => {
    const node = facesFolder;
    if (!node) {
      return;
    }
    await faceFolderExclusions.exclude(node.path);
    status = $t('frameleaf_folders_no_faces_done', { values: { name: nameOf(node) } });
  };
  const lookForFacesAgain = async (node: FolderNode) => {
    const exclusion = exclusionOf(faceFolderExclusions.list, node.path);
    if (!exclusion) {
      return;
    }
    try {
      await faceFolderExclusions.remove(exclusion.id);
      // a folder it is in can still be left out
      status = facesOff(node)
        ? $t('frameleaf_folders_faces_off')
        : $t('frameleaf_folders_faces_again_done', { values: { name: nameOf(node) } });
    } catch (error) {
      handleError(error, $t('frameleaf_folders_faces_again_failed'));
    }
  };

  const copyPath = async (node: FolderNode) => {
    try {
      await writeToClipboard(node.path);
      status = $t('frameleaf_folders_copy_path_done', { values: { path: node.path } });
    } catch {
      // The browser refused: the path is shown, to be selected by hand.
      status = $t('frameleaf_folders_copy_path_failed', { values: { path: node.path } });
    }
  };
</script>

{#snippet folderMenu(node: FolderNode)}
  <Menu label={$t('frameleaf_folders_actions_for', { values: { name: nameOf(node) } })} align="end">
    {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="18" aria-hidden />{/snippet}
    <MenuItem
      onSelect={() => {
        // a found folder opens like its card: in the grid, closing the search when it is the open folder
        if (query) {
          onFoundOpen(node);
        }
        void go(node);
      }}
    >
      <Icon icon={mdiFolderOpenOutline} size="18" aria-hidden />{$headingName($t('open'))}
    </MenuItem>
    <MenuItem onSelect={() => showInTimeline(node)} disabled={node.count === 0}>
      <Icon icon={mdiTimelineClockOutline} size="18" aria-hidden />{$headingName(
        $t('frameleaf_folders_show_in_timeline'),
      )}
    </MenuItem>
    <MenuItem onSelect={() => void copyPath(node)}>
      <Icon icon={mdiContentCopy} size="18" aria-hidden />{$headingName($t('frameleaf_folders_copy_path'))}
    </MenuItem>
    {#if facesOff(node)}
      <!-- Only the folder that was left out takes it back; one inside it says so on its card. -->
      <MenuItem
        onSelect={() => void lookForFacesAgain(node)}
        disabled={!exclusionOf(faceFolderExclusions.list, node.path)}
      >
        <Icon icon={mdiFaceRecognition} size="18" aria-hidden />{$headingName($t('frameleaf_folders_faces_again'))}
      </MenuItem>
    {:else}
      <MenuItem onSelect={() => void askNoFaces(node)}>
        <Icon icon={mdiFolderCancelOutline} size="18" aria-hidden />{$headingName($t('frameleaf_folders_no_faces'))}
      </MenuItem>
    {/if}
  </Menu>
{/snippet}

<!-- The page layout already provides the main landmark. -->
<section class="folders fl2-page" aria-labelledby={headingId} bind:this={section}>
  <header class="head fl2-head">
    <div class="heading" class:has-back={phone && !!parent}>
      {#if phone && parent}
        <a
          class="back"
          href={hrefOf(parent)}
          aria-label={$t('frameleaf_folders_back_to', { values: { name: nameOf(parent) } })}
        >
          <Icon icon={mdiChevronLeft} size="26" aria-hidden />
        </a>
      {/if}
      <h1 id={headingId} tabindex="-1" bind:this={heading}>{isTop ? $headingName($t('folders')) : label(folder)}</h1>
      <!-- FoldersV2.jsx: the top has no path row; where it sits on disk stays in the subtitle's tooltip. -->
      <p title={isTop && showsDisk ? folder.path : undefined}>
        {isTop ? $t('frameleaf_folders_subtitle') : summary.join(' · ')}
        {#if !isTop && folder.datesToCheck > 0}
          <!-- FL-1410: the range leaves wrong dates out; the timeline of this folder is where they wait to be fixed. -->
          · <DatesToCheckLink count={folder.datesToCheck} onclick={() => showInTimeline(folder)} />
        {/if}
      </p>
      {#if phone && showsDisk && !isTop}
        <p class="disk">
          {diskWords.at(0)}<span class="disk-path" title={folder.path}><bdi>{folder.path}</bdi></span>{diskWords.at(1)}
        </p>
      {/if}
    </div>
    <div class="tools">
      {#if hasFolders}
        <label class="search">
          <Icon icon={mdiMagnify} size="17" aria-hidden />
          <input
            type="search"
            placeholder={$t('frameleaf_folders_find')}
            aria-label={$t('frameleaf_folders_find')}
            bind:value={search}
            oninput={() => (status = '')}
          />
        </label>
        <div class="sort">
          <Menu label={$t('frameleaf_folders_sort')} align={phone ? 'start' : 'end'}>
            {#snippet trigger()}
              <Icon icon={mdiSortVariant} size="17" aria-hidden />
              <span aria-hidden="true">{$headingName(sortLabels[sort]())}</span>
            {/snippet}
            {#each folderSorts as option (option)}
              <MenuItem checked={sort === option} onSelect={() => (sort = option)}
                >{$headingName(sortLabels[option]())}</MenuItem
              >
            {/each}
          </Menu>
        </div>
        {#if columnsFit}
          <div class="view" role="group" aria-label={$t('view')}>
            <button
              type="button"
              aria-pressed={view === 'grid'}
              aria-label={$t('frameleaf_folders_view_grid')}
              title={$t('frameleaf_folders_view_grid')}
              onclick={() => setView('grid')}
            >
              <Icon icon={mdiViewGridOutline} size="18" aria-hidden />
            </button>
            <button
              type="button"
              aria-pressed={view === 'columns'}
              aria-label={$t('frameleaf_folders_view_columns')}
              title={$t('frameleaf_folders_view_columns')}
              onclick={() => setView('columns')}
            >
              <Icon icon={mdiViewColumnOutline} size="18" aria-hidden />
            </button>
          </div>
        {/if}
      {/if}
      {#if hasFolders}
        <div class="push">
          <Button onclick={() => showInTimeline(folder)} disabled={folder.count === 0}>
            <Icon icon={mdiTimelineClockOutline} size="18" aria-hidden />
            {$t('frameleaf_folders_show_in_timeline')}
          </Button>
        </div>
      {/if}
    </div>
  </header>

  <!-- Phones have no path row; the back button and the path on disk stand in for it there. As in
       FoldersV2.jsx, the top of the browser has none either: its cards start under the header. -->
  {#if !phone && hasFolders && !isTop}
    <div class="path-row">
      {#if !isTop}
        <FolderPath {trail} label={nameOf} href={hrefOf} title={diskTitle} onGo={(node) => void go(node)} />
      {/if}
      {#if view === 'grid'}
        <span class="disk-line">
          {#if showsDisk}
            <span class="disk">
              {diskWords.at(0)}<span class="disk-path" title={folder.path}><bdi>{folder.path}</bdi></span>{diskWords.at(
                1,
              )}
            </span>
          {/if}
          <button type="button" class="copy" title={folder.path} onclick={() => void copyPath(folder)}>
            <Icon icon={mdiContentCopy} size="16" aria-hidden />
            {$t('frameleaf_folders_copy_path')}
          </button>
        </span>
      {/if}
    </div>
  {/if}

  <div class="status"><Status message={status} /></div>

  {#if !hasFolders}
    <!-- FL-1412 (M13): the one empty-page pattern; the header above carries no controls. -->
    <EmptyState
      icon={mdiFolderOutline}
      title={$t('frameleaf_folders_empty_title')}
      message={$t('frameleaf_folders_empty_description')}
    />
  {:else if query}
    {#if found.length > 0}
      <section class="group" aria-label={$t('frameleaf_folders_matching', { values: { query } })}>
        <div class="group-head">
          <h2>
            {$t('frameleaf_folders_matching', { values: { query } })}
            <small role="status">{$t('frameleaf_folders_folder_count', { values: { count: found.length } })}</small>
          </h2>
        </div>
        <FolderCardGrid
          folders={found}
          {label}
          note={foundNote}
          href={hrefOf}
          title={diskTitle}
          onOpen={onFoundOpen}
          {facesOff}
          actions={folderMenu}
        />
      </section>
    {:else}
      <EmptyState
        icon={mdiFolderOutline}
        title={$t('frameleaf_folders_find_none_title', { values: { query } })}
        message={$t('frameleaf_discovery_find_none_help')}
        secondaryAction={{ label: $t('frameleaf_discovery_find_clear'), onClick: () => (search = '') }}
      />
    {/if}
  {:else if view === 'columns'}
    <FolderColumns
      {top}
      {folder}
      {sort}
      label={nameOf}
      {accountName}
      {dateRange}
      onGo={(node, options) => void go(node, { replace: options?.keyboard })}
      onOpen={(node) => void openInGrid(node)}
      onCopy={(node) => void copyPath(node)}
      onTimeline={showInTimeline}
    />
  {:else}
    {#if folders.length > 0}
      <section class="group" aria-label={$t('folders')}>
        <div class="group-head">
          <h2>
            {$headingName($t('folders'))}
            <small>{$t('frameleaf_folders_folder_count', { values: { count: folders.length } })}</small>
          </h2>
        </div>
        <FolderCardGrid
          {folders}
          {label}
          note={cardNote}
          href={hrefOf}
          title={diskTitle}
          {facesOff}
          actions={folderMenu}
        />
      </section>
    {/if}
    {#if folder.directCount > 0}
      <section class="group" aria-label={$t('frameleaf_folders_in_this_folder')}>
        <div class="group-head">
          <h2>
            {$headingName($t('frameleaf_folders_in_this_folder'))}
            <small
              >{itemCount(
                assetsFailed || assetsDeferred ? folder.directCount : complete ? files.length : fileTotal,
              )}</small
            >
          </h2>
          {#if !assetsFailed && files.length > 0}
            <button
              type="button"
              class="names"
              aria-pressed={fileNames}
              onclick={() => ($foldersView = { ...stored, fileNames: !fileNames })}
            >
              <Icon icon={mdiFormatText} size="16" aria-hidden />
              {$t('frameleaf_folders_file_names')}
            </button>
          {/if}
        </div>
        {#if assetsFailed}
          <InlineError compact message={$t('frameleaf_folders_files_failed')} onRetry={retryFiles} {retrying} />
        {:else if files.length > 0}
          <div class="files" class:named={fileNames}>
            <ResultsView
              assets={timelineAssets}
              {cellOptions}
              offlineFor={(asset) => byId.get(asset.id)?.isOffline ?? false}
              onOpen={(asset) => void navigateToAsset(asset)}
              {onRemoved}
              knownTotal={complete ? undefined : fileTotal}
              onEndReached={complete ? undefined : () => void readMore()}
              onSelectAll={async () => {
                // every file of the folder, not only the pages read so far: the selection is left as it was when
                // a page failed, the folder was read afresh meanwhile, or another folder was opened
                const asked = path;
                if (
                  !(await readMore(true)) ||
                  path !== asked ||
                  !foldersStore.cachedFiles(asked) ||
                  !foldersStore.isComplete(asked)
                ) {
                  return;
                }
                librarySession.selectAll(files.map((asset) => asset.id));
              }}
              caption={fileNames ? fileCaption : undefined}
            />
          </div>
        {/if}
      </section>
    {/if}
  {/if}
</section>

{#snippet fileCaption(asset: TimelineAsset)}
  {@const file = byId.get(asset.id)}
  <span class="file-name" title={file?.originalFileName}>{file?.originalFileName}</span>
  <small class="file-size">{formatBytes(file?.fileSizeInByte)}</small>
{/snippet}

{#if facesFolder}
  <ConfirmDialog
    bind:open={facesOpen}
    title={$t('frameleaf_folders_no_faces_title')}
    confirmText={$t('frameleaf_folders_no_faces')}
    disabled={!facesPreview}
    onConfirm={confirmNoFaces}
    onClose={() => {
      facesFolder = null;
      facesPreview = null;
    }}
  >
    {#snippet prompt()}
      <p class="no-faces-lead">
        {$t('frameleaf_folders_no_faces_lead', { values: { name: facesFolder ? nameOf(facesFolder) : '' } })}
      </p>
      <ul class="no-faces-facts">
        <li>
          <Icon icon={mdiFaceRecognition} size="18" aria-hidden />
          <span>
            {#if facesPreview}
              <b>{$t('frameleaf_folders_no_faces_removed', { values: { count: facesPreview.removableFaceCount } })}</b>
              {$t('frameleaf_folders_no_faces_removed_help')}
            {:else}
              {$t('frameleaf_folders_no_faces_counting')}
            {/if}
          </span>
        </li>
        {#if facesPreview}
          <li>
            <Icon icon={mdiAccountCheckOutline} size="18" aria-hidden />
            <span>
              <b>{$t('frameleaf_folders_no_faces_kept', { values: { count: facesPreview.keptFaceCount } })}</b>
              {$t('frameleaf_folders_no_faces_kept_help')}
            </span>
          </li>
        {/if}
        <li>
          <Icon icon={mdiUndoVariant} size="18" aria-hidden />
          <span>{$t('frameleaf_folders_no_faces_undo')}</span>
        </li>
      </ul>
    {/snippet}
  </ConfirmDialog>
{/if}

<ResultsAssetViewer
  assets={files}
  onAssetChange={(asset) => (changed = { ...changed, [asset.id]: asset })}
  onRemove={(id) => onRemoved([id])}
  emptyRoute={hrefOf(folder)}
/>

<style>
  /* FL-934: the question before leaving a folder out of face recognition (approved mock `NoFacesDialog`). */
  .no-faces-lead {
    margin: 0 0 var(--fl-space-4);
  }
  .no-faces-facts {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .no-faces-facts li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: var(--fl-space-3);
    align-items: start;
    line-height: 1.5;
  }
  /* The Albums page's shell (AlbumDirectory.svelte), which the mock is built from. */
  .folders {
    /* The one page gutter: the page area's 8px + --fl-page-inline = 24px desktop, 16px phone. */
    padding: var(--fl-space-5) var(--fl-page-inline) var(--fl-space-16);
    color: var(--fl-text);
  }
  .folders > :global(*) {
    max-width: 1400px;
    margin-inline: auto;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--fl-space-4) var(--fl-space-5);
    margin-bottom: var(--fl-space-2);
  }
  .heading {
    min-width: 0;
  }
  .heading h1 {
    margin: 0;
    font: var(--fl-type-display);
    letter-spacing: var(--fl-tracking-display);
    overflow-wrap: anywhere;
  }
  /* Focused by script when a folder opens, so reading starts at its name; it is not a control. */
  .heading h1:focus {
    outline: none;
  }
  .heading p {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    /* One subtitle size under every discovery page title (the prototype's 13px). */
    font-size: var(--fl-font-callout);
    line-height: 1.6;
  }
  .tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-2);
  }
  .search {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 15rem;
    padding-inline-start: 0.75rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-panel);
    color: var(--fl-muted);
  }
  .search input {
    flex: 1;
    min-width: 0;
    /* With the field's 1px border, the row's one control height. */
    min-height: calc(var(--fl-control-height) - 2px);
    height: calc(var(--fl-control-height) - 2px);
    padding-inline: 0 0.75rem;
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
  }
  /* The field is the whole capsule, so the capsule wears the one focus ring in the input's place. */
  .search input:focus-visible {
    outline: none;
  }
  .search:has(input:focus-visible) {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  /* A two-way switch: the chosen view is the raised half. The switch is one control height (44px,
     48 on touch) like the row beside it; each half is that tall too, its raised fill inset 3px by a
     clear border so the prototype's segment spacing (3px around, 2px between) is kept. */
  .view {
    display: inline-flex;
    gap: var(--fl-space-half);
    padding: 0 var(--fl-space-1);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
  }
  .view button {
    display: grid;
    place-items: center;
    width: 42px;
    min-width: 0;
    min-height: var(--fl-control-height);
    padding: 0;
    border: 0;
    border-block: 3px solid transparent;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    background-clip: padding-box;
    color: var(--fl-muted);
  }
  .view button[aria-pressed='true'] {
    background: var(--fl-panel);
    color: var(--fl-text);
    box-shadow: var(--fl-shadow-1);
  }

  .path-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2) var(--fl-space-4);
    margin-block: var(--fl-space-1) var(--fl-space-2);
  }
  .disk-line {
    display: inline-flex;
    flex: 0 1 auto;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
    /* Alone on its line (the top of the browser, or wrapped under a long path) it keeps to the end. */
    margin-inline-start: auto;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .path-row > .disk-line:first-child {
    margin-inline-start: 0;
  }
  /* "On disk: " and the path. The end of a path says the most, so a long one loses its start. */
  .disk {
    display: inline-flex;
    min-width: 0;
    white-space: pre;
  }
  .disk-path {
    min-width: 0;
    max-width: 52ch;
    overflow: hidden;
    /* Clipped at its start: the ellipsis goes where a right-to-left line would put it. */
    direction: rtl;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .copy {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 32px;
    padding: var(--fl-space-1) var(--fl-space-3) var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    white-space: nowrap;
  }
  .copy:hover {
    color: var(--fl-text);
  }

  .status {
    min-height: 18px;
    margin-bottom: var(--fl-space-2);
    font-size: var(--fl-font-small);
    overflow-wrap: anywhere;
  }

  .group {
    margin-bottom: var(--fl-space-8);
  }
  .group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    min-height: 34px;
    margin-bottom: var(--fl-space-3);
  }
  .group-head h2 {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-half) var(--fl-space-2);
    min-width: 0;
    margin: 0;
    padding-inline-start: var(--fl-space-half);
    font-size: 17px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .group-head h2 small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
  }
  .names {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 32px;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    font-size: var(--fl-font-callout);
    white-space: nowrap;
  }
  .names:hover {
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  .names[aria-pressed='true'] {
    border-color: color-mix(in srgb, var(--fl-text) 28%, var(--fl-border));
    background: color-mix(in srgb, var(--fl-text) 12%, var(--fl-raised));
  }

  /* The file tiles are the library's; here they are rounded like the mock's (`.dv2-files .at-open`). */
  .files :global(.fl-grid-cell .fl-tile) {
    border-radius: var(--fl-radius-control);
  }
  .files :global(.fl-grid-caption) {
    display: flex;
    flex-direction: column;
    gap: 1px; /* fl-tokens-allow: hairline under the 2px step */
    padding: var(--fl-space-2) var(--fl-space-half) 0;
  }
  .file-name {
    overflow: hidden;
    font-size: var(--fl-font-small);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-size {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
  }

  @media (pointer: coarse) {
    .copy,
    .names {
      min-height: 44px;
    }
    .view button {
      width: 44px;
      min-height: var(--fl-control-height-touch);
    }
  }
  /* Phones: a back button and the name instead of pills, search on its own row, then sort and Show in timeline. */
  @media (max-width: 700px) {
    .heading h1 {
      font-size: var(--fl-font-title);
    }
    .head {
      flex-direction: column;
      /* One column: with wrapping on, a long path on disk would set the width of the whole header. */
      flex-wrap: nowrap;
      align-items: stretch;
    }
    .heading.has-back {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      align-items: center;
      column-gap: var(--fl-space-1);
    }
    .heading.has-back > p {
      grid-column: 1 / -1;
    }
    .back {
      display: inline-grid;
      place-items: center;
      width: 44px;
      height: 44px;
      margin-inline-start: calc(-1 * var(--fl-space-3));
      border-radius: var(--fl-radius-control);
      color: inherit;
    }
    .back:dir(rtl) {
      scale: -1 1;
    }
    .heading .disk {
      display: flex;
      font-size: var(--fl-font-small);
    }
    .heading .disk-path {
      max-width: none;
    }
    .search {
      flex: 1 1 100%;
      width: auto;
    }
    .push {
      margin-inline-start: auto;
    }
    .names {
      min-height: 44px;
    }
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .folders {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
</style>
