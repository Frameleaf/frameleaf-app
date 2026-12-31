<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import {
    EVERY_FOLDABLE_ACTION,
    foldedAlbumActions,
    isWideAlbumHeader,
    type FoldableAction,
  } from '$lib/frameleaf/album-header-folds';
  import { boards2 } from '$lib/frameleaf/boards2.svelte';
  import { boardsCollectionUi } from '$lib/frameleaf/boards-collection-ui.svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import AlbumMoveDialog from '$lib/components/frameleaf/AlbumMoveDialog.svelte';
  import AlbumCoverDialog from '$lib/components/frameleaf/AlbumCoverDialog.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { deleteAlbumsWithUndo } from '$lib/frameleaf/album-delete.svelte';
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import DatesToCheckLink from '$lib/components/frameleaf/DatesToCheckLink.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import AlbumInlineEdit from '$lib/components/frameleaf/AlbumInlineEdit.svelte';
  import AlbumOptionsDialog from '$lib/components/frameleaf/AlbumOptionsDialog.svelte';
  import AlbumShareDialog from '$lib/components/frameleaf/AlbumShareDialog.svelte';
  import SharedSpaceAlbums from '$lib/components/frameleaf/SharedSpaceAlbums.svelte';
  import SpaceAlbumsDialog from '$lib/components/frameleaf/SpaceAlbumsDialog.svelte';
  import SharedSpaceAddMatching from '$lib/components/frameleaf/SharedSpaceAddMatching.svelte';
  import AlbumAvatarStack from '$lib/components/frameleaf/AlbumAvatarStack.svelte';
  import MoreRows, { rowPage } from '$lib/components/frameleaf/MoreRows.svelte';
  import { albumCoverUrl, showsCover } from '$lib/frameleaf/album-covers';
  import { descendantIds, type AnyAlbum } from '$lib/frameleaf/album-tree';
  import MakeMovieSheet from '$lib/components/frameleaf/MakeMovieSheet.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import RuleChips from '$lib/components/frameleaf/RuleChips.svelte';
  import SmartAlbumReevaluateDialog from '$lib/components/frameleaf/SmartAlbumReevaluateDialog.svelte';
  import SmartAlbumReviewDialog from '$lib/components/frameleaf/SmartAlbumReviewDialog.svelte';
  import SmartAlbumRuleDialog from '$lib/components/frameleaf/SmartAlbumRuleDialog.svelte';
  import { fromResponse, timeAgo } from '$lib/frameleaf/classification-rules';
  import { loadRuleSources, type RuleSources } from '$lib/frameleaf/classification-sources';
  import {
    canEdit,
    canTransfer,
    isOwner,
    monthSpan,
    othersOf,
    ownerOf,
    roleOf,
    spaceContents,
    type AlbumDetailsDraft,
  } from '$lib/frameleaf/album-directory';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { albumDetailsHidden, albumDetailsInAdvanced } from '$lib/stores/preferences.store';
  import Portal from '$lib/elements/Portal.svelte';
  import { ownLineWhenNarrow } from '$lib/frameleaf/album-row';
  import type { LibraryHead } from '$lib/frameleaf/library-head';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { orderAlbumPrints } from '$lib/frameleaf/prints/entry';
  import { libraryKey } from '$lib/frameleaf/libraries';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { workspaceHref } from '$lib/frameleaf/search-context';
  import {
    handleCreateAlbumEntry,
    handleDeleteAlbum,
    handleDownloadAlbum,
    handleEditAlbumDetails,
    handleLeaveAlbum,
    handleMoveAlbumToCollection,
    handleUpdateAlbumInfo,
  } from '$lib/services/album.service';
  import { hasLocalOfflineAlbums } from '$lib/frameleaf/local-offline';
  import { handleError } from '$lib/utils/handle-error';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import {
    AlbumKind,
    LibraryScope,
    LibraryViewScope,
    getWorkflowCapabilities,
    AlbumUserRole,
    getAlbumMapMarkers,
    getSharedSpaceAlbums,
    createClassificationRule,
    getClassificationRule,
    type ClassificationRuleCreateDto,
    type ClassificationRuleResponseDto,
    type AlbumResponseDto,
    type CreateAlbumDto,
    type MapMarkerResponseDto,
    type SharedSpaceAlbumResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountCircleOutline,
    mdiAccountClockOutline,
    mdiAccountGroupOutline,
    mdiAccountMultipleOutline,
    mdiAccountPlusOutline,
    mdiAccountSwitchOutline,
    mdiAlertOutline,
    mdiCheck,
    mdiChevronDown,
    mdiChevronRight,
    mdiChevronUp,
    mdiCommentTextOutline,
    mdiDeleteOutline,
    mdiDotsHorizontal,
    mdiDownloadOutline,
    mdiFolderCogOutline,
    mdiFolderMoveOutline,
    mdiFolderMultipleOutline,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiTextBoxPlusOutline,
    mdiImageOutline,
    mdiLogoutVariant,
    mdiMapOutline,
    mdiPencilOutline,
    mdiMovieOpenPlayOutline,
    mdiPlayCircleOutline,
    mdiPlaylistPlus,
    mdiPaletteOutline,
    mdiPlus,
    mdiRefresh,
    mdiRenameOutline,
    mdiTextBoxCheckOutline,
    mdiTuneVariant,
    mdiAutoFix,
    mdiCloudOffOutline,
    mdiFolderOutline,
    mdiUpload,
    mdiBookOpenPageVariantOutline,
    mdiPrinterOutline,
  } from '@mdi/js';
  import { t } from '$lib/frameleaf/boards-words';
  import { locale } from 'svelte-i18n';

  /**
   * The album detail header (FL-53), ported from
   * `design/frameleaf/template/src/CollectionHeader.jsx`.
   *
   * It carries inline title and description, "Icon and colour…" (the icon chooser over the whole
   * Material catalogue and the eight album colours), members with roles, links, map, slideshow, download, cover, options, delete
   * keeping assets, and leave — and, on a collection, the strip of its albums above its
   * photos with a New album tile and a New album primary action in place of Add photos.
   *
   * Every control calls an existing endpoint: `PATCH /albums/{id}` for the details, the
   * album user endpoints for membership, the shared-link endpoints for links,
   * `GET /albums/{id}/map-marker` for the map and `GET /albums/tree` (loaded by the route)
   * for the album strip. What a viewer, an editor and the owner may do follows the roles the
   * server returned in `albumUsers`, so a revoked role removes the control on the next read.
   *
   * What an action did is said in a toast. The line under the toolbar is only for what stays
   * true: that this person's role on the album changed while the page was open. Share opens one
   * dialog for the people and for this album's public links (FL-1812).
   */
  interface Props {
    album: AlbumResponseDto;
    uploadScope?: LibraryScope;
    /** Albums inside this collection, from the tree endpoint. Empty for an album or space. */
    childAlbums?: AnyAlbum[];
    /** The collection this album sits in, for the breadcrumb. */
    parent?: AnyAlbum;
    ancestors?: AnyAlbum[];
    /** Collections the current user may create an album in. */
    collections?: AnyAlbum[];
    /**
     * Every album the viewer can see (the page's directory), for "N inside" on the collection cards.
     * Without it the cards count only the albums passed in `childAlbums`.
     */
    albums?: AnyAlbum[];
    likeCount?: number;
    commentCount?: number;
    activityOpen?: boolean;
    /** True when the album has editors, so owner badges can be shown on its items. */
    canShowOwnerBadges?: boolean;
    ownerBadges?: boolean;
    /** Items on the page; the slideshow and download are offered only when there are some. */
    assetCount?: number;
    /** Total authorized media and bookmarks; media actions still use assetCount. */
    itemCount?: number;
    onAlbumChange: (album: AlbumResponseDto) => void;
    /** Re-read the album and the tree after membership or structure changed. */
    onRefresh: () => Promise<void> | void;
    onAddPhotos?: () => void;
    /** FL-881: "Add text card" under Add photos; the card goes at the top of the album. */
    onAddTextCard?: () => void;
    onSlideshow?: () => void;
    onToggleActivity?: () => void;
    onToggleOwnerBadges?: () => void;
    /** Replaces the immediate download, for Boards' Download dialog (FL-660). */
    onDownload?: () => void;
    /** What a filter or search shows, when one narrows the items; the summary counts it instead. */
    filteredCount?: number | null;
    /** A filter or a search narrows the page, also while its count is not known yet. */
    narrowed?: boolean;
    /**
     * Boards' Add menu (prototype `.pro-title-row`): on a Boards collection it sits top-right beside
     * "…", and Share moves into "…".
     */
    addMenu?: Snippet;
    /** A shared space's invitations nobody has answered yet (not members, so not in `albumUsers`). */
    pendingInvites?: number;
    /**
     * FL-1410: photos here whose date cannot be right. The date range already leaves them out; the
     * summary says how many there are and offers to fix them.
     */
    datesToCheck?: number;
    onFixDates?: () => void;
    /** FL-1838: opens "Folders in this album", on an album made from a folder that has folders inside it. */
    onFolders?: () => void;
    /** What the library lends 2.0's header (FL-2499); without it the header stands alone. */
    head?: LibraryHead;
  }

  let {
    album,
    uploadScope,
    childAlbums = [],
    parent,
    ancestors,
    collections = [],
    albums = [],
    likeCount = 0,
    commentCount = 0,
    activityOpen = false,
    canShowOwnerBadges = false,
    ownerBadges = false,
    assetCount = 0,
    itemCount,
    onAlbumChange,
    onRefresh,
    onAddPhotos,
    onAddTextCard,
    onSlideshow,
    onToggleActivity,
    onToggleOwnerBadges,
    onDownload,
    filteredCount = null,
    narrowed = false,
    addMenu,
    pendingInvites = 0,
    datesToCheck = 0,
    onFixDates,
    onFolders,
    head,
  }: Props = $props();
  const download = () => (onDownload ? onDownload() : void handleDownloadAlbum(album));

  const currentUserId = $derived(authManager.user.id);
  let automationAvailable = $state(false);
  let desktopOffline = $state(false);
  let localDesktopOffline = $state(false);
  let requestingOffline = $state(false);
  let offlineRequest: AbortController | undefined;
  onDestroy(() => offlineRequest?.abort());
  async function keepOffline() {
    if (typeof location === 'undefined' || requestingOffline) {
      return;
    }
    const id = album.id;
    const path = `/__frameleaf_desktop__/offline-albums/${id}`;
    if (!localDesktopOffline) {
      location.assign(path);
      return;
    }
    const sessionCurrent = authManager.captureSession();
    const request = new AbortController();
    offlineRequest = request;
    requestingOffline = true;
    try {
      const response = await fetch(withBase(`/api/albums/${id}/desktop-offline-grant`), {
        method: 'POST',
        cache: 'no-store',
        signal: request.signal,
      });
      const value = response.ok ? await response.json() : null;
      if (request.signal.aborted || !sessionCurrent() || album.id !== id) {
        return;
      }
      if (typeof value?.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) {
        throw new Error('Offline album unavailable');
      }
      location.assign(`${path}#${value.token}`);
    } catch (error) {
      if (!request.signal.aborted && sessionCurrent()) {
        handleError(error, $t('frameleaf_album_keep_offline_error'));
      }
    } finally {
      offlineRequest = undefined;
      requestingOffline = false;
    }
  }
  onMount(() => {
    desktopOffline =
      (globalThis as typeof globalThis & { __FRAMELEAF_DESKTOP_OFFLINE_ALBUMS__?: boolean })
        .__FRAMELEAF_DESKTOP_OFFLINE_ALBUMS__ === true;
    localDesktopOffline = hasLocalOfflineAlbums();
    void Promise.resolve(getWorkflowCapabilities())
      .then((value) => {
        automationAvailable = value?.sourceFilters ?? false;
      })
      .catch(() => {});
  });
  const owner = $derived(isOwner(album, currentUserId));
  const editor = $derived(canEdit(album, currentUserId));
  const breadcrumbAlbums = $derived(ancestors ?? (parent ? [parent] : []));
  const isCollection = $derived(album.kind === AlbumKind.Collection);
  const others = $derived(othersOf(album, currentUserId));
  const albumOwner = $derived(ownerOf(album));
  const viewOnly = $derived(roleOf(album, currentUserId) === AlbumUserRole.Viewer);
  const name = $derived(album.albumName || $t('unnamed_album'));
  const span = $derived(monthSpan(album.startDate, album.endDate, $locale ?? undefined));

  const kindLabel = $derived(
    isCollection || (uploadScope === LibraryScope.Design && album.kind !== AlbumKind.Space)
      ? $t('frameleaf_album_kind_collection')
      : album.kind === AlbumKind.Space
        ? $t('frameleaf_album_kind_space')
        : $t('frameleaf_album_kind_album'),
  );

  /** The albums a cover may be picked from: this album and every album nested under it (FL-1584). */
  const coverSourceIds = $derived([
    ...new Set([album.id, ...childAlbums.map(({ id }) => id), ...descendantIds(albums, album.id)]),
  ]);

  /** Phones (apple-style.css `max-width: 700px`): the secondary actions live in the "…" menu. */
  const phone = new MediaQuery('max-width: 700px');
  const compact = $derived(phone.current);
  /**
   * A Boards collection (prototype screen 02, FL-670): the path starts at Boards, the board's own Add
   * replaces Add photos, the secondary actions sit in "…", and the cards of collections inside show
   * only when there are any, so the items start near the top.
   */
  const boards = $derived(uploadScope === LibraryScope.Design);
  /** 2.0's Boards (FL-2493), once it has loaded: covers for the collections inside, and "Show in Library". */
  const two = $derived(boards ? boards2.parts : undefined);
  /** A Boards collection on a wide screen: Add and "…" top-right beside the title (prototype `.pro-title-row`). */
  const boardsHead = $derived(boards && !!addMenu && !phone.current);
  const folded = $derived(compact || boards);
  /** 2.0's album page (FL-2499), once its pieces are loaded. A Boards collection keeps the header above. */
  const album2 = $derived(boards ? undefined : look.shell);
  const everyday = $derived(!!album2 && !look.isAdvanced);
  const detailsHidden = $derived(album2 && !everyday ? !$albumDetailsInAdvanced : $albumDetailsHidden);
  const toggleDetails = () => {
    if (album2 && !everyday) {
      albumDetailsInAdvanced.set(detailsHidden);
    } else {
      albumDetailsHidden.set(!detailsHidden);
    }
  };
  /**
   * The header's width with the page gutters beside it (`.measure`), so the Work panel beside the
   * grid counts as well as the window: the secondary actions fold into "…" as it narrows, so the
   * row never wraps and leaves "…" alone on a second line. A header wide enough puts its actions
   * beside the title, so the photos start higher. The rules are the prototype's
   * (`album-header-folds.ts`). 0 until it has been measured.
   */
  let headerWidth = $state(0);
  const wide = $derived(!compact && isWideAlbumHeader(headerWidth));
  const foldedActions = $derived(
    new Set(
      album2
        ? // 2.0's one quiet row keeps Slideshow and Comments, where there is room; all else is in "…"
          EVERY_FOLDABLE_ACTION.filter(
            (action) => !everyday || compact || (action !== 'slideshow' && action !== 'activity'),
          )
        : folded
          ? EVERY_FOLDABLE_ACTION
          : foldedAlbumActions(headerWidth),
    ),
  );
  const inRow = (action: FoldableAction) => !foldedActions.has(action);
  /**
   * A shared space opens here (owner, 2026-11-05), so its contributors get the space's "Add matching…"
   * beside Add photos (CollectionHeader.jsx `add-matching`): the same dialog and background operation
   * as on /sharing/{id}.
   */
  const canAddMatching = $derived(editor && album.kind === AlbumKind.Space);
  let addMatchingOpen = $state(false);
  /** FL-2070: the whole albums in this space, and the dialog that adds more. Read again when the space is. */
  let spaceAlbums = $state<SharedSpaceAlbumResponseDto[]>([]);
  let addAlbumsOpen = $state(false);
  let toSpaceOpen = $state(false);
  const isSpace = $derived(album.kind === AlbumKind.Space);
  /** FL-2257: the albums linked into a space count towards it, as its Albums strip counts them. */
  const linkedAlbums = $derived(spaceContents(album)?.albums ?? 0);
  const linkedItems = $derived(album.spaceAlbumAssetCount ?? 0);
  const addLabel = $derived(isSpace ? $t('add') : $t('add_photos'));
  const canAddToSpace = $derived(owner && !boards && album.kind !== AlbumKind.Space && !album.isLocked);
  let spaceAlbumsRead = 0;
  const loadSpaceAlbums = async (id: string) => {
    const read = ++spaceAlbumsRead;
    try {
      const { albums } = await getSharedSpaceAlbums({ id });
      if (read === spaceAlbumsRead && album.id === id) {
        spaceAlbums = albums;
      }
    } catch (error) {
      handleError(error, $t('errors.frameleaf_unable_to_load_albums'));
    }
  };
  $effect(() => {
    if (album.kind === AlbumKind.Space) {
      void loadSpaceAlbums(album.id);
    }
  });
  /** Another collection, opened in Boards whatever its own scope (a "both" collection would open in Library). */
  const albumHref = (id: string) =>
    workspaceHref(Route.viewAlbum({ id }), boards ? LibraryViewScope.Design : undefined, page.url.origin);

  let titleEdit: AlbumInlineEdit | undefined = $state();
  /** Boards' "Move collection…" (prototype `MoveCollectionDialog`). */
  let moveOpen = $state(false);
  let moving = $state(false);
  const moveCollection = async (parentId: string | null) => {
    moving = true;
    try {
      const moved = await handleMoveAlbumToCollection(album, parentId);
      if (moved && moved !== 'stale') {
        onAlbumChange(moved);
        moveOpen = false;
      }
      await onRefresh();
    } finally {
      moving = false;
    }
  };
  /** "Icon and colour…" (README point 22): the header's icon tile and the "…" menu open it. */
  let iconOpen = $state(false);
  /** How many albums sit directly inside `id`, from the directory when the page passed one. */
  const insideCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const { parentId } of albums) {
      if (parentId) {
        counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
      }
    }
    return counts;
  });
  const insideCount = (id: string) => insideCounts.get(id) ?? 0;
  /** Cards drawn so far; more are drawn as the end of the strip is scrolled near. */
  let cardLimit = $state(rowPage());
  /** Where the albums inside move when this one is deleted: its parent, or the top level. */
  const deleteDestination = $derived(
    breadcrumbAlbums.at(-1)?.albumName || (breadcrumbAlbums.length > 0 ? $t('unnamed_album') : null),
  );
  const childNames = $derived(
    new Intl.ListFormat($locale ?? undefined, { style: 'long', type: 'conjunction' }).format(
      childAlbums.map((child) => child.albumName || $t('unnamed_album')),
    ),
  );
  const saveAppearance = async ({ icon, color }: { icon: string | null; color: string | null }) =>
    save({ icon, color }, $t('frameleaf_album_color_saved'));
  /** Make a movie (FL-561): beside Slideshow, in the "…" menu on phones. */
  let movieOpen = $state(false);
  let preservationExportOpen = $state(false);
  /** Prints and books: of a Locked album too for its owner, whose own Locked photos print after the PIN. */
  const canPrint = $derived(
    featureFlagsManager.value.prints && album.kind !== AlbumKind.Space && !boards && (!album.isLocked || owner),
  );
  const canExportAlbum = $derived(owner && album.kind === AlbumKind.Album && !album.isLocked);
  let shareOpen = $state(false);
  const openShare = () => {
    shareOpen = true;
  };
  let coverOpen = $state(false);
  let optionsOpen = $state(false);
  let deleteOpen = $state(false);
  let leaveOpen = $state(false);
  /** FL-846: hand the album or space to someone else. */
  let transferOpen = $state(false);
  /** Loaded the first time it is opened, and kept for its closing animation. */
  let transferRequested = $state(false);
  const canTransferAlbum = $derived(canTransfer(album, currentUserId));
  let createOpen = $state(false);
  /** Where New album lands: inside a collection, or next to a plain album in its own collection. */
  let createParentId = $state<string | null>(null);
  const siblingParentId = $derived(
    collections.some(({ id, kind }) => id === album.parentId && kind === AlbumKind.Collection)
      ? (album.parentId ?? null)
      : null,
  );
  const openCreate = (parentId: string | null) => {
    createParentId = parentId;
    createOpen = true;
  };
  let editOpen = $state(false);
  /** The persistent line: this person's access to the album changed while the page was open. */
  let status = $state('');

  /** "Edit details" (`CollectionFormDialog`, CollectionHeader.jsx:1303-1308): name, description, icon, collection. */
  const saveDetails = async (draft: AlbumDetailsDraft) => {
    const saved = await handleEditAlbumDetails(album, draft);
    if (!saved) {
      return false;
    }
    onAlbumChange(saved);
    toastManager.primary($t('frameleaf_albums_saved', { values: { name: saved.albumName || $t('unnamed_album') } }));
    await onRefresh();
    return true;
  };

  /* ---- smart album rule (FL-60): only the owner's own rule is ever returned ---- */
  let rule = $state<ClassificationRuleResponseDto | undefined>();
  let ruleSources = $state<RuleSources>({ people: [], tags: [] });
  let reevaluateOpen = $state(false);
  let reviewOpen = $state(false);
  let ruleOpen = $state(false);
  /** Edit details, owner badges, rule, cover and options: the "…" menu's middle group. */
  /** FL-707 item 11: "New album" (a sub-album here) in the … menu, where the empty shelf's tile was. */
  const canCreateChild = $derived(editor && !boards && album.kind !== AlbumKind.Space);
  /** The "…" menu's groups (FL-1812); a heading is drawn only over at least one item. */
  const canAutomate = $derived(editor && !rule && !album.isSmart && !isCollection && automationAvailable);
  const organiseGroup = $derived(canCreateChild || canAddToSpace || canAutomate || !!rule);
  const settingsGroup = $derived(editor || canShowOwnerBadges || !!rule);
  const keepOfflineOffered = $derived(
    (desktopOffline || localDesktopOffline) &&
      owner &&
      album.kind === AlbumKind.Album &&
      album.isLocked === false &&
      assetCount > 0,
  );
  /** Whether a folded action really puts an item in the menu: some depend on the album or the server. */
  const foldedShown = $derived(
    [...foldedActions].some((action) =>
      action === 'map'
        ? mapEnabled
        : action === 'matching'
          ? canAddMatching
          : action === 'activity'
            ? !!onToggleActivity
            : true,
    ),
  );
  const aboveDanger = $derived(
    !!album2 ||
      keepOfflineOffered ||
      foldedShown ||
      album.kind === AlbumKind.Space ||
      organiseGroup ||
      canExportAlbum ||
      settingsGroup,
  );

  const loadRule = async (id: string) => {
    let answer: ClassificationRuleResponseDto | undefined;
    try {
      answer = await getClassificationRule({ id });
    } catch {
      answer = undefined;
    }
    // The header stays mounted from album to album: a late answer must not land on the next one.
    if (album.smartRuleId === id) {
      rule = answer;
    }
  };

  $effect(() => {
    const id = album.smartRuleId;
    if (!id) {
      rule = undefined;
      return;
    }
    void loadRule(id);
  });

  // People, tags and settings are a heavy read: once per rule, not on every update of the album object.
  const smartRuleId = $derived(album.smartRuleId);
  $effect(() => {
    if (smartRuleId) {
      void loadRuleSources().then((sources) => (ruleSources = sources));
    }
  });

  const checkedLabel = $derived.by(() => {
    if (!rule) {
      return '';
    }
    if (!rule.lastAppliedAt) {
      return $t('frameleaf_rules_not_applied');
    }
    return $t('frameleaf_rules_checked', {
      values: { when: timeAgo(rule.lastAppliedAt, Date.now(), $locale ?? undefined) },
    });
  });

  const onRuleChanged = async (message: string) => {
    toastManager.primary(message);
    if (album.smartRuleId) {
      await loadRule(album.smartRuleId);
    }
    await onRefresh();
  };

  /**
   * A role can change while this page is open (FL-53): the server tells every open page at once
   * (`AlbumUserUpdateV1`), the page patches the album, and here every control and open dialog the
   * new role no longer allows closes, with a line saying why. The server refuses the same actions
   * again; this only keeps the page honest.
   */
  let lastAccess = $state<{ editor: boolean; owner: boolean } | undefined>();
  $effect(() => {
    const access = { editor, owner };
    const previous = untrack(() => lastAccess);
    lastAccess = access;
    if (!previous || (previous.editor === access.editor && previous.owner === access.owner)) {
      return;
    }
    if (!access.editor) {
      iconOpen = false;
      coverOpen = false;
      optionsOpen = false;
      editOpen = false;
      createOpen = false;
      reevaluateOpen = false;
      reviewOpen = false;
      ruleOpen = false;
    }
    if (!access.owner) {
      deleteOpen = false;
    }
    if (previous.editor && !access.editor) {
      status = $t('frameleaf_album_access_view_only');
    } else if (!previous.editor && access.editor) {
      status = $t('frameleaf_album_access_can_edit');
    }
  });

  let mapMarkers = $state<MapMarkerResponseDto[]>([]);
  let markerController: AbortController | undefined;

  const mapEnabled = $derived(featureFlagsManager.value.map);

  // The map button states honestly whether this album has anything to put on a map, so it is
  // disabled rather than opening an empty map.
  $effect(() => {
    const id = album.id;
    if (!mapEnabled) {
      mapMarkers = [];
      return;
    }
    markerController?.abort();
    const controller = new AbortController();
    markerController = controller;
    void getAlbumMapMarkers({ ...authManager.params, id }, { signal: controller.signal })
      .then((markers) => {
        if (!controller.signal.aborted) {
          mapMarkers = markers;
        }
      })
      .catch(() => {
        // A map that cannot be loaded simply stays unavailable; nothing else depends on it.
        if (!controller.signal.aborted) {
          mapMarkers = [];
        }
      });
    return () => controller.abort();
  });

  /** The prototype's cover status (FL-83): whether the cover now follows the newest item. */
  const onCoverChange = (updated: AlbumResponseDto) => {
    onAlbumChange(updated);
    toastManager.primary(
      updated.coverFollowsNewest ? $t('frameleaf_album_cover_follows_newest') : $t('frameleaf_album_cover_updated'),
    );
  };

  /** The service says `message` in a toast once the change is saved. */
  const save = async (dto: Parameters<typeof handleUpdateAlbumInfo>[1], message: string) => {
    const updated = await handleUpdateAlbumInfo(album.id, dto, { message });
    if (!updated) {
      return false;
    }
    onAlbumChange(updated);
    return true;
  };

  // The prototype opens the Map screen scoped to this album (App.jsx `setMapScope("collection")`),
  // not a dialog over the album.
  const openMap = () => goto(Route.mapAlbum({ id: album.id }));

  /** Creating inside a collection stays here and says so (CollectionHeader.jsx); the strip refreshes. */
  const createChildAlbum = async (dto: CreateAlbumDto) => {
    const created = await handleCreateAlbumEntry({
      ...dto,
      libraryScope: dto.libraryScope ?? uploadScope ?? album.libraryScope,
    });
    if (!created) {
      return false;
    }
    toastManager.primary(
      $t('frameleaf_albums_created', { values: { name: created.albumName || $t('unnamed_album') } }),
    );
    await onRefresh();
    return true;
  };

  /** A new smart album in this collection, created with its rule (FL-60). */
  const createChildSmartAlbum = async (dto: ClassificationRuleCreateDto) => {
    try {
      const scope = uploadScope ?? album.libraryScope;
      const libraryScope = scope === LibraryScope.Design ? LibraryViewScope.Design : LibraryViewScope.Personal;
      const created = await createClassificationRule({
        classificationRuleCreateDto: { ...dto, filter: { ...dto.filter, libraryScope } },
      });
      await goto(Route.viewAlbum({ id: created.albumId }));
      return true;
    } catch (error) {
      handleError(error, $t('frameleaf_rules_create_failed'));
      return false;
    }
  };

  const confirmDelete = async () => {
    if (look.isV2 && !boards) {
      deleteAlbumsWithUndo([album], $t('frameleaf_albums_deleted', { values: { name } }));
      await goto(isSpace ? Route.sharing() : Route.albums());
      return;
    }
    const deleted = await handleDeleteAlbum(album);
    if (deleted) {
      await goto(isSpace ? Route.sharing() : boards ? withBase('/pro') : Route.albums());
    }
  };
  let deleting = $state(false);
  const runDelete = async () => {
    deleting = true;
    try {
      await confirmDelete();
      deleteOpen = false;
    } finally {
      deleting = false;
    }
  };

  const confirmLeave = async () => {
    const left = await handleLeaveAlbum(album);
    if (left) {
      await goto(Route.albums());
    }
  };

  const upload = async () => {
    try {
      await openFileUploadDialog({
        albumId: album.id,
        libraryScope: uploadScope ?? (album.libraryScope === LibraryScope.Design ? LibraryScope.Design : undefined),
      });
    } catch (error) {
      handleError(error, $t('errors.unable_to_upload_file'));
    }
  };
</script>

{#snippet titleField()}
  <AlbumInlineEdit
    bind:this={titleEdit}
    as="h1"
    label={$t('frameleaf_album_edit_title')}
    value={album.albumName}
    editable={editor}
    placeholder={$t('unnamed_album')}
    onSave={(albumName) => save({ albumName }, $t('frameleaf_album_title_saved'))}
  />
{/snippet}

{#snippet badges()}
  {#if album.kind === AlbumKind.Space}
    <span class="badge-pill">{$t('frameleaf_album_kind_space')}</span>
  {:else if isCollection}
    <span class="badge-pill">{$t('frameleaf_album_kind_collection')}</span>
  {/if}
  {#if album.isSmart}
    <span class="badge-pill"><Icon icon={mdiAutoFix} size="14" />{$t('frameleaf_album_smart_badge')}</span>
  {/if}
  {#if album.icloudSharedAlbum === 'made' || album.icloudSharedAlbum === 'joined'}
    <!-- FL-1956: an iCloud Shared Album this account made or joined -->
    <span
      class="badge-pill"
      title="{$t('frameleaf_album_icloud_shared_title')} · {$t(
        album.icloudSharedAlbum === 'made'
          ? 'frameleaf_album_icloud_shared_made'
          : 'frameleaf_album_icloud_shared_joined',
      )}"
      data-testid="album-icloud-shared-badge">{$t('frameleaf_album_icloud_shared')}</span
    >
  {/if}
  {#if album.folderAlbum}
    <!-- FL-838: an album made from a folder in the viewer's library, kept in step with it. -->
    <span class="badge-pill" title={$t('frameleaf_album_folder_mark')} data-testid="album-folder-badge"
      ><Icon icon={mdiFolderOutline} size="14" />{$t('frameleaf_album_folder_badge')}</span
    >
  {/if}
{/snippet}

{#snippet sharedBy()}
  {#if !owner && albumOwner}
    <!-- CollectionHeader.jsx:1164-1170: who shared it, and whether this member may only view. -->
    <span class="shared-by">
      <span class="owner-avatar" aria-hidden="true"><UserAvatar user={albumOwner} size="full" noTitle /></span>
      {$t('frameleaf_album_shared_by', { values: { name: albumOwner.name } })}{viewOnly
        ? ` · ${$t('frameleaf_album_view_only')}`
        : ''}
    </span>
  {/if}
{/snippet}

{#snippet descriptionField()}
  {#if !boards || album.description || album.isSmart}<AlbumInlineEdit
      as="p"
      label={$t('frameleaf_album_edit_description')}
      value={album.description}
      editable={editor}
      multiline
      placeholder={$t('frameleaf_album_add_description')}
      onSave={(description) => save({ description }, $t('frameleaf_album_description_saved'))}
    />{/if}
{/snippet}

{#snippet endedNote()}
  {#if album.icloudSharedAlbum === 'ended'}
    <p class="rule-row folder-note" role="note" data-testid="album-icloud-shared-ended">
      <Icon icon={mdiCloudOffOutline} size="16" />
      <span class="muted">{$t('frameleaf_album_icloud_shared_ended_note')}</span>
    </p>
  {/if}
{/snippet}

{#snippet toReview()}
  {#if rule && rule.counts.suggested > 0}
    <button type="button" class="link" onclick={() => (reviewOpen = true)}>
      {$t('frameleaf_rules_to_review', { values: { count: rule.counts.suggested } })}
    </button>
  {/if}
{/snippet}

{#snippet notes()}
  {@render endedNote()}
  {#if album.folderAlbum}
    <p class="rule-row folder-note">
      <span class="muted"
        >{$t('frameleaf_album_folder_note', {
          values: { path: album.folderAlbum.folderPath.split('/').filter(Boolean).slice(-4).join(' › ') },
        })}</span
      >
      {#if authManager.user.isAdmin}
        <a
          class="link"
          href={commandCenterUrl('libraries', undefined, { selected: libraryKey(album.folderAlbum.libraryId) })}
          >{$t('frameleaf_album_folder_settings')}</a
        >
      {/if}
    </p>
  {/if}

  {#if rule}
    <div class="rule-row">
      <RuleChips rule={fromResponse(rule)} people={ruleSources.people} tags={ruleSources.tags} />
      {#if !rule.enabled}
        <span class="badge-pill">{$t('frameleaf_rules_paused')}</span>
      {/if}
      <span class="muted">{checkedLabel}</span>
      {@render toReview()}
    </div>
  {/if}
{/snippet}

{#snippet facts()}
  <span
    >{$t('frameleaf_albums_items', {
      values: { count: filteredCount ?? (itemCount ?? assetCount) + (isSpace ? linkedItems : 0) },
    })}</span
  >
  {#if boards && childAlbums.length > 0}
    <span>{$t('frameleaf_boards_collections_inside', { values: { count: childAlbums.length } })}</span>
  {:else if span && !boards}
    <span>{span}</span>
  {/if}
  {@render datesMark()}
  {#if others.length > 0}
    <button type="button" class="members" onclick={() => openShare()}>
      <AlbumAvatarStack users={others} />
      <span>{$t('frameleaf_album_shared_with_count', { values: { count: others.length } })}</span>
    </button>
  {:else if pendingInvites > 0}
    <!-- Nobody has joined the space yet, but it is shared: an invitation is waiting (as /sharing/{id} says). -->
    <button type="button" class="members" onclick={() => openShare()}>
      <span aria-hidden="true"><Icon icon={mdiAccountClockOutline} size="16" /></span>
      <span>{$t('frameleaf_spaces_invited_count', { values: { count: pendingInvites } })}</span>
    </button>
  {:else if owner}
    <button type="button" class="members" onclick={() => openShare()}>
      <span aria-hidden="true"><Icon icon={mdiAccountPlusOutline} size="16" /></span>
      <span>{$t('frameleaf_album_private_share_it')}</span>
    </button>
  {:else}
    <span>{$t('frameleaf_album_private')}</span>
  {/if}
  {#if likeCount + commentCount > 0}
    <span>
      {$t('frameleaf_album_activity_summary', { values: { likes: likeCount, comments: commentCount } })}
    </span>
  {/if}
{/snippet}

{#snippet actions()}
  <div class="actions" role="toolbar" aria-label={$t('frameleaf_album_actions', { values: { kind: kindLabel } })}>
    {#if boards && addMenu}
      {@render addMenu()}
    {:else if editor && isCollection}
      <button type="button" class="action primary fl-control" onclick={() => openCreate(album.id)}>
        <Icon icon={mdiPlus} size="18" />
        <span>{$t('frameleaf_albums_create_album')}</span>
      </button>
    {:else if editor && !album.isSmart && !boards}
      <!-- CollectionHeader.jsx:1373: Add photos is the header's primary menu. -->
      <div class="primary-menu">
        <Menu label={addLabel} align="start">
          {#snippet trigger()}
            <span class="trigger-content"><Icon icon={mdiPlus} size="18" /><span>{addLabel}</span></span>
          {/snippet}
          {#if isSpace}
            <!-- FL-2070: the whole album, not a copy of its photos. -->
            <MenuItem onSelect={() => (addAlbumsOpen = true)}>
              <Icon icon={mdiImageAlbum} size="18" />
              {$t('frameleaf_spaces_albums_add_menu')}
            </MenuItem>
          {/if}
          <MenuItem onSelect={() => onAddPhotos?.()}>
            <Icon icon={mdiImageMultipleOutline} size="18" />
            {isSpace ? $t('frameleaf_spaces_add_photos') : $t('frameleaf_album_select_from_library')}
          </MenuItem>
          <MenuItem onSelect={() => void upload()}>
            <Icon icon={mdiUpload} size="18" />
            {$t('frameleaf_album_upload_from_computer')}
          </MenuItem>
          {#if onAddTextCard}
            <MenuItem onSelect={() => onAddTextCard?.()}>
              <Icon icon={mdiTextBoxPlusOutline} size="18" />
              {$t('frameleaf_album_text_card_add')}
            </MenuItem>
          {/if}
        </Menu>
      </div>
    {/if}

    {#if canAddMatching && inRow('matching')}
      <button type="button" class="action fl-control" aria-haspopup="dialog" onclick={() => (addMatchingOpen = true)}>
        <Icon icon={mdiPlaylistPlus} size="18" />
        <span>{$t('frameleaf_spaces_add_matching_open')}</span>
      </button>
    {/if}

    {#if rule}
      <button
        type="button"
        class="action primary fl-control"
        disabled={!rule.enabled}
        onclick={() => (reevaluateOpen = true)}
      >
        <Icon icon={mdiRefresh} size="18" />
        <span>{$t('frameleaf_rules_reevaluate')}</span>
      </button>
    {/if}

    {#if !boardsHead}
      <button
        type="button"
        class="action fl-control"
        title={album2 && !everyday ? (owner ? $t('share') : $t('frameleaf_albums_members')) : undefined}
        onclick={() => openShare()}
      >
        <Icon icon={owner ? mdiAccountPlusOutline : mdiAccountMultipleOutline} size="18" />
        <span>{owner ? $t('share') : $t('frameleaf_albums_members')}</span>
      </button>
    {/if}

    {#if !folded && !album2 && canPrint}
      <button
        type="button"
        class="action fl-control"
        disabled={assetCount === 0}
        onclick={() => void orderAlbumPrints(album.id)}
      >
        <Icon icon={mdiPrinterOutline} size="18" />
        <span>{$t('frameleaf_prints_order_prints')}</span>
      </button>
    {/if}

    <!--
      On phones the secondary actions move into the "…" menu instead of running off-screen
      (CollectionHeader.jsx:1142-1154, 1410-1510; apple-style.css:872-877): only Add photos (or New
      album), Re-evaluate and Share stay in the row. Wider, the header's width folds some of them.
    -->
    {#if mapEnabled && inRow('map')}
      <button type="button" class="action fl-control" disabled={mapMarkers.length === 0} onclick={() => void openMap()}>
        <Icon icon={mdiMapOutline} size="18" />
        <span>{$t('map')}</span>
      </button>
    {/if}

    {#if inRow('slideshow')}
      <button type="button" class="action fl-control" disabled={assetCount === 0} onclick={() => onSlideshow?.()}>
        <Icon icon={mdiPlayCircleOutline} size="18" />
        <span>{$t('slideshow')}</span>
      </button>
    {/if}

    {#if inRow('movie')}
      <button type="button" class="action fl-control" disabled={assetCount === 0} onclick={() => (movieOpen = true)}>
        <Icon icon={mdiMovieOpenPlayOutline} size="18" />
        <span>{$t('frameleaf_movie_make')}</span>
      </button>
    {/if}

    {#if inRow('download')}
      <button type="button" class="action fl-control" disabled={assetCount === 0} onclick={download}>
        <Icon icon={mdiDownloadOutline} size="18" />
        <span>{$t('download')}</span>
      </button>
    {/if}

    <!-- Always offered, as in the design (CollectionHeader.jsx:1290-1297), shared or not. -->
    {#if onToggleActivity && inRow('activity')}
      <!-- SHARING-P7: "Comments" on album and space headers alike; "Activity" is the app's own workspace. -->
      <button
        type="button"
        class="action fl-control"
        aria-pressed={activityOpen}
        aria-label={$t('frameleaf_album_activity_button', { values: { count: commentCount } })}
        onclick={() => onToggleActivity?.()}
      >
        <Icon icon={mdiCommentTextOutline} size="18" />
        <span>{$t('frameleaf_album_comments_title')}</span>
        {#if commentCount > 0}
          <span class="count" aria-hidden="true">{commentCount}</span>
        {/if}
      </button>
    {/if}

    {#if onFolders && inRow('folders')}
      <button type="button" class="action fl-control" onclick={() => onFolders?.()}>
        <Icon icon={mdiFolderCogOutline} size="18" />
        <span>{$t('frameleaf_album_folders_button')}</span>
      </button>
    {/if}

    {@render head?.tools?.()}
    <span class="spacer"></span>

    <Menu label={$t('frameleaf_album_more_actions')} align="end">
      {#snippet trigger()}
        <span class="trigger-content"><Icon icon={mdiDotsHorizontal} size="18" /></span>
      {/snippet}
      {#if keepOfflineOffered}
        <MenuItem disabled={requestingOffline} onSelect={keepOffline}>
          <Icon icon={mdiDownloadOutline} size="18" />
          {$t('frameleaf_album_keep_offline')}
        </MenuItem>
      {/if}
      {#if boards && album.kind !== AlbumKind.Space}
        <!-- A Boards collection's menu is the prototype's (ProWorkspace.jsx `.pro-actions` "…"): Rename,
             Icon and colour, Move, Share, Download and Delete, worded for a collection. -->
        {#if editor && !addMenu}
          <!-- Without the page's Add menu, a new collection inside is still one step away. -->
          <MenuItem onSelect={() => boardsCollectionUi.newCollection(album.id)}>
            <Icon icon={mdiPlus} size="18" />
            {$t('frameleaf_boards_new_collection_inside')}
          </MenuItem>
        {/if}
        {#if editor}
          <MenuItem onSelect={() => setTimeout(() => titleEdit?.startEditing(), 0)}>
            <Icon icon={mdiRenameOutline} size="18" />
            {$t('rename')}
          </MenuItem>
          <MenuItem onSelect={() => (iconOpen = true)}>
            <Icon icon={mdiPaletteOutline} size="18" />
            {$t('frameleaf_album_color_menu')}
          </MenuItem>
        {/if}
        {#if owner}
          <MenuItem onSelect={() => (moveOpen = true)}>
            <Icon icon={mdiFolderMoveOutline} size="18" />
            {$t('frameleaf_boards_move_collection')}
          </MenuItem>
        {/if}
        <MenuItem onSelect={() => openShare()}>
          <Icon icon={owner ? mdiAccountPlusOutline : mdiAccountMultipleOutline} size="18" />
          {owner ? $t('frameleaf_boards_share_menu') : $t('frameleaf_albums_members')}
        </MenuItem>
        {#if two && owner}
          <two.BoardsLibraryItem target={{ collectionId: album.id }} {name} />
        {/if}
        <MenuItem disabled={assetCount === 0} onSelect={download}>
          <Icon icon={mdiDownloadOutline} size="18" />
          {$t('frameleaf_boards_download_menu')}
        </MenuItem>
        <div class="menu-separator" role="separator"></div>
        {#if owner}
          <MenuItem onSelect={() => (deleteOpen = true)}>
            <span class="danger-item">
              <Icon icon={mdiDeleteOutline} size="18" />
              {$t('frameleaf_boards_delete_collection')}
            </span>
          </MenuItem>
        {:else}
          <MenuItem onSelect={() => (leaveOpen = true)}>
            <span class="danger-item">
              <Icon icon={mdiLogoutVariant} size="18" />
              {$t('frameleaf_album_leave', { values: { kind: kindLabel } })}
            </span>
          </MenuItem>
        {/if}
      {:else}
        <!--
          FL-1812 (prototype CollectionHeader.jsx `group(`): what the button row has no room for stays at the
          top, then the album's own commands under Organise, Export and Album settings. Sharing, links
          included, is the Share button's dialog.
        -->
        {#if folded && boards && editor && !isCollection && !addMenu}
          <MenuItem onSelect={() => boardsCollectionUi.newCollection(album.id)}>
            <Icon icon={mdiPlus} size="18" />
            {$t('frameleaf_boards_new_collection')}
          </MenuItem>
        {/if}
        {#if canAddMatching && !inRow('matching')}
          <MenuItem onSelect={() => (addMatchingOpen = true)}>
            <Icon icon={mdiPlaylistPlus} size="18" />
            {$t('frameleaf_spaces_add_matching_open')}
          </MenuItem>
        {/if}
        {#if mapEnabled && !inRow('map')}
          <MenuItem disabled={mapMarkers.length === 0} onSelect={() => void openMap()}>
            <Icon icon={mdiMapOutline} size="18" />
            {$t('map')}
          </MenuItem>
        {/if}
        {#if !inRow('slideshow')}
          <MenuItem disabled={assetCount === 0} onSelect={() => onSlideshow?.()}>
            <Icon icon={mdiPlayCircleOutline} size="18" />
            {$t('slideshow')}
          </MenuItem>
        {/if}
        {#if !inRow('movie')}
          <MenuItem disabled={assetCount === 0} onSelect={() => (movieOpen = true)}>
            <Icon icon={mdiMovieOpenPlayOutline} size="18" />
            {$t('frameleaf_movie_make')}
          </MenuItem>
        {/if}
        {#if !inRow('download')}
          <MenuItem disabled={assetCount === 0} onSelect={download}>
            <Icon icon={mdiDownloadOutline} size="18" />
            {$t('download')}
          </MenuItem>
        {/if}
        {#if onFolders && !inRow('folders')}
          <MenuItem onSelect={() => onFolders?.()}>
            <Icon icon={mdiFolderCogOutline} size="18" />
            {$t('frameleaf_album_folders_button')}
          </MenuItem>
        {/if}
        {#if onToggleActivity && !inRow('activity')}
          <MenuItem checked={activityOpen} onSelect={() => onToggleActivity?.()}>
            <Icon icon={mdiCommentTextOutline} size="18" />
            {commentCount > 0
              ? $t('frameleaf_album_activity_menu', { values: { count: commentCount } })
              : $t('frameleaf_album_comments_title')}
          </MenuItem>
        {/if}
        {#if album.kind === AlbumKind.Space}
          <!-- The space opens here, in the library view (owner, 2026-11-05); its people, places, linked
             albums and members keep their own page. -->
          <MenuItem onSelect={() => void goto(Route.viewSharedSpace({ id: album.id }))}>
            <Icon icon={mdiAccountMultipleOutline} size="18" />
            {$t('frameleaf_spaces_open_details')}
          </MenuItem>
        {/if}
        {#if organiseGroup}
          <div role="group" aria-label={$t('frameleaf_album_menu_organise')}>
            <div class="menu-heading" aria-hidden="true">{$t('frameleaf_album_menu_organise')}</div>
            {#if canCreateChild}
              <!-- CollectionHeader.jsx "new-album": from a plain album it goes next to it, in the same collection
                 when you can add to that collection; otherwise at the top level. -->
              <MenuItem onSelect={() => openCreate(isCollection ? album.id : siblingParentId)}>
                <Icon icon={mdiPlus} size="18" />
                {$t('frameleaf_albums_create_album')}
              </MenuItem>
            {/if}
            {#if canAddToSpace}
              <MenuItem onSelect={() => (toSpaceOpen = true)}>
                <Icon icon={mdiAccountGroupOutline} size="18" />
                {$t('frameleaf_spaces_album_to_menu')}
              </MenuItem>
            {/if}
            {#if canAutomate}
              <MenuItem
                onSelect={() =>
                  void goto(Route.automations({ automation: 'new', workflowAlbum: album.id, workflowName: name }))}
              >
                <Icon icon={mdiAutoFix} size="18" />
                {$t('frameleaf_workflows.automate_album')}
              </MenuItem>
            {/if}
            {#if rule}
              <MenuItem disabled={rule.counts.suggested === 0} onSelect={() => (reviewOpen = true)}>
                <Icon icon={mdiTextBoxCheckOutline} size="18" />
                {$t('frameleaf_rules_review')}
              </MenuItem>
            {/if}
          </div>
        {/if}
        {#if canExportAlbum}
          <div role="group" aria-label={$t('export')}>
            <div class="menu-heading" aria-hidden="true">{$t('export')}</div>
            <MenuItem disabled={assetCount === 0} onSelect={() => (preservationExportOpen = true)}>
              <Icon icon={mdiDownloadOutline} size="18" />
              {$t('frameleaf_preservation_album_export')}
            </MenuItem>
          </div>
        {/if}
        {#if canPrint}
          <!-- FL-1066 / FL-1068 (approved mock FL-857): prints and a photo book from this album. -->
          <div role="group" aria-label={$t('frameleaf_prints_menu_group')}>
            <div class="menu-heading" aria-hidden="true">{$t('frameleaf_prints_menu_group')}</div>
            <MenuItem disabled={assetCount === 0} onSelect={() => void orderAlbumPrints(album.id)}>
              <Icon icon={mdiPrinterOutline} size="18" />
              {$t('frameleaf_prints_order_prints')}
            </MenuItem>
            <MenuItem
              disabled={assetCount === 0}
              onSelect={() => void goto(Route.prints({ view: 'book', source: `album:${album.id}` }))}
            >
              <Icon icon={mdiBookOpenPageVariantOutline} size="18" />
              {$t('frameleaf_prints_make_book')}
            </MenuItem>
          </div>
        {/if}
        {#if settingsGroup}
          <div role="group" aria-label={$t('frameleaf_album_menu_settings')}>
            <div class="menu-heading" aria-hidden="true">{$t('frameleaf_album_menu_settings')}</div>
            {#if rule}
              <MenuItem onSelect={() => (ruleOpen = true)}>
                <Icon icon={mdiPencilOutline} size="18" />
                {$t('frameleaf_album_edit_details')}
              </MenuItem>
            {:else if editor && !album.isSmart}
              <MenuItem onSelect={() => (editOpen = true)}>
                <Icon icon={mdiPencilOutline} size="18" />
                {$t('frameleaf_album_edit_details')}
              </MenuItem>
            {/if}
            {#if editor && album.kind !== AlbumKind.Space}
              <MenuItem onSelect={() => (iconOpen = true)}>
                <Icon icon={mdiPaletteOutline} size="18" />
                {$t('frameleaf_album_color_menu')}
              </MenuItem>
            {/if}
            {#if editor && !album.isSmart}
              <MenuItem disabled={coverSourceIds.length === 0} onSelect={() => (coverOpen = true)}>
                <Icon icon={mdiImageOutline} size="18" />
                {$t('frameleaf_album_cover_menu')}
              </MenuItem>
            {/if}
            {#if canShowOwnerBadges}
              <MenuItem checked={ownerBadges} onSelect={() => onToggleOwnerBadges?.()}>
                <Icon icon={mdiAccountCircleOutline} size="18" />
                {$t('frameleaf_album_owner_badges')}
              </MenuItem>
            {/if}
            {#if editor}
              <MenuItem onSelect={() => (optionsOpen = true)}>
                <Icon icon={mdiTuneVariant} size="18" />
                {$t('frameleaf_album_options_menu')}
              </MenuItem>
            {/if}
            {#if canTransferAlbum}
              <!-- FL-846 (prototype CollectionHeader "transfer"): to a member or a partner. -->
              <MenuItem
                onSelect={() => {
                  transferRequested = true;
                  transferOpen = true;
                }}
              >
                <Icon icon={mdiAccountSwitchOutline} size="18" />
                {$t('frameleaf_album_transfer_menu')}
              </MenuItem>
            {/if}
          </div>
        {/if}
        {#if album2}
          <!-- What today's header has above its title: the path, and hiding the details. -->
          <div role="group" aria-label={$t('frameleaf_library_view')}>
            <div class="menu-heading" aria-hidden="true">{$t('frameleaf_library_view')}</div>
            {@render head?.more?.()}
            <MenuItem onSelect={toggleDetails}>
              <Icon icon={detailsHidden ? mdiChevronDown : mdiChevronUp} size="18" />
              {detailsHidden ? $t('frameleaf_album_show_details') : $t('frameleaf_album_hide_details')}
            </MenuItem>
          </div>
          <div role="group" aria-label={$t('frameleaf_cloud_go_to')}>
            <div class="menu-heading" aria-hidden="true">{$t('frameleaf_cloud_go_to')}</div>
            <MenuItem href={isSpace ? Route.sharing() : Route.albums()}>
              <Icon icon={isSpace ? mdiAccountGroupOutline : mdiImageAlbum} size="18" />
              {isSpace ? $t('frameleaf_look_name_all_shared') : $t('albums')}
            </MenuItem>
            {#each breadcrumbAlbums as ancestor (ancestor.id)}
              <MenuItem href={albumHref(ancestor.id)}>
                <Icon icon={mdiFolderOutline} size="18" />
                {ancestor.albumName || $t('unnamed_album')}
              </MenuItem>
            {/each}
          </div>
        {/if}
        <!-- One separator, above the danger item, and only when something is above it. -->
        {#if aboveDanger}
          <div class="menu-separator" role="separator"></div>
        {/if}
        <!-- Delete and Leave are the danger items (CollectionHeader.jsx:1520-1536). -->
        {#if owner}
          <MenuItem onSelect={() => (deleteOpen = true)}>
            <span class="danger-item">
              <Icon icon={mdiDeleteOutline} size="18" />
              {$t('frameleaf_album_delete', { values: { kind: kindLabel } })}
            </span>
          </MenuItem>
        {:else}
          <MenuItem onSelect={() => (leaveOpen = true)}>
            <span class="danger-item">
              <Icon icon={mdiLogoutVariant} size="18" />
              {$t('frameleaf_album_leave', { values: { kind: kindLabel } })}
            </span>
          </MenuItem>
        {/if}
      {/if}
    </Menu>
  </div>
{/snippet}

{#snippet below()}
  <p class="status" role="status" aria-live="polite">{status}</p>

  {#if album.kind === AlbumKind.Space}
    <div class:strip={spaceAlbums.length > 0}>
      <SharedSpaceAlbums
        space={album}
        albums={spaceAlbums}
        library={albums}
        bind:addOpen={addAlbumsOpen}
        onChanged={async () => {
          await loadSpaceAlbums(album.id);
          await onRefresh();
        }}
      />
    </div>
  {/if}

  <!-- FL-707 item 11: no empty "Albums 0 albums + New album" block; New album is in the … menu. -->
  {#if two && album.kind !== AlbumKind.Space}
    {#if !narrowed}<two.BoardsCovers parentId={album.id} />{/if}
  {:else if album.kind !== AlbumKind.Space && childAlbums.length > 0}
    <!-- FL-1960 (B18): "Albums inside" on an album, as "3 albums inside" on the Albums page; a collection says "Albums". -->
    {@const stripTitle = isCollection ? $t('albums') : $t('frameleaf_album_albums_inside')}
    <section class="strip" class:boards aria-label={boards ? $t('frameleaf_boards_collections') : stripTitle}>
      {#if !boards}<div class="strip-head">
          <h2>{stripTitle}</h2>
          <small>{$t('frameleaf_albums_count', { values: { count: childAlbums.length } })}</small>
        </div>{/if}
      <div class="strip-grid">
        {#each childAlbums.slice(0, cardLimit) as child (child.id)}
          {@const cover = albumCoverUrl(child.id)}
          {@const inside = insideCount(child.id)}
          {@const childName = child.albumName || $t('unnamed_album')}
          <!-- The collections inside, as cards (prototype `pro-subcollections`): cover, own mark, counts. -->
          <!-- `data-album-menu`: a right-click opens the sidebar's album menu for it (LibraryRail). -->
          <a
            class="sub-card"
            href={albumHref(child.id)}
            data-testid="sub-collection-card"
            data-album-id={child.id}
            data-album-menu
            use:showsCover={child.id}
          >
            <span class="sub-cover" aria-hidden="true">
              {#if cover}
                <img src={cover} alt="" loading="lazy" draggable="false" />
              {:else}
                <AlbumMark icon={child.icon} color={child.color} kind={child.kind} hasChildren={inside > 0} size="28" />
              {/if}
            </span>
            <strong class="sub-name">
              <AlbumMark icon={child.icon} color={child.color} kind={child.kind} hasChildren={inside > 0} size="15" />
              <span>{childName}</span>
            </strong>
            <small class="sub-meta">
              {$t('frameleaf_albums_items', {
                values: { count: child.assetCount + (child.bookmarkCount ?? 0) },
              })}{inside > 0 ? ` · ${$t('frameleaf_boards_inside_count', { values: { count: inside } })}` : ''}
            </small>
          </a>
        {/each}
        {#if childAlbums.length > cardLimit}
          {#key cardLimit}<MoreRows tag="span" onNear={() => (cardLimit += rowPage())} />{/key}
        {/if}
        {#if editor && !boards}
          <button type="button" class="new-tile" onclick={() => openCreate(album.id)}>
            <Icon icon={mdiPlus} size="22" />
            <span>{$t('frameleaf_albums_create_album')}</span>
          </button>
        {/if}
      </div>
    </section>
  {/if}
{/snippet}

{#snippet factsLine()}
  <!-- What the album is, who shares it and what waits for an answer stay when its details are hidden. -->
  {#if detailsHidden}{@render endedNote()}{/if}
  <div class="summary">
    {@render badges()}
    {@render sharedBy()}
    {#if !detailsHidden}
      {@render facts()}
    {:else}
      {@render toReview()}
      {#if everyday}{@render datesMark()}{/if}
    {/if}
  </div>
{/snippet}

<!-- Where the library's row stands in this header, its "…" has Everyday's "Fix dates" (LibraryView.svelte). -->
{#snippet datesMark()}
  {#if datesToCheck > 0 && onFixDates && !boards && !head?.tools}
    <DatesToCheckLink count={datesToCheck} onclick={onFixDates} />
  {/if}
{/snippet}

{#snippet oneRow()}
  <div class="fl2-album-row" use:ownLineWhenNarrow={head?.bar}>
    <!-- The name in full where the row has to shorten it. -->
    <div class="fl2-album-name" title={name}>{@render titleField()}</div>
    {#if detailsHidden && datesToCheck > 0 && onFixDates}
      <span title={$t('frameleaf_dates_to_check_count', { values: { count: datesToCheck } })}>
        <DatesToCheckLink count={datesToCheck} onclick={onFixDates} />
      </span>
    {/if}
    {@render actions()}
  </div>
{/snippet}

{#snippet spaceTabs()}
  {#if isSpace}
    {#await import('$lib/components/frameleaf/look2/SpaceTabs.svelte') then { default: SpaceTabs }}
      <div class="fl2-album-space-tabs">
        <SpaceTabs
          panel="timeline"
          onChoose={(next) => {
            if (next !== 'timeline') {
              void goto(`${Route.viewSharedSpace({ id: album.id })}?panel=${encodeURIComponent(next)}`);
            }
          }}
        />
      </div>
    {/await}
  {/if}
{/snippet}

{#if album2 && everyday}
  <!-- 2.0's Everyday (FL-2499): the album's own cover, its name, what it says, one line of facts and one quiet row. -->
  {#snippet everydayCoverBody()}
    {#if !detailsHidden}
      {@render descriptionField()}
      {@render notes()}
    {/if}
    {@render factsLine()}
    {@render actions()}
  {/snippet}
  {#snippet everydayFallback()}
    <div class="fl2-cover-title">
      {@render titleField()}
      {@render everydayCoverBody()}
    </div>
  {/snippet}
  <header class="fl2-album" aria-label={kindLabel}>
    {#await import('$lib/components/frameleaf/look2/PageCover.svelte')}
      {@render everydayFallback()}
    {:then { default: PageCover }}
      <PageCover assetId={album.albumThumbnailAssetId} title={name} heading={titleField} fitted>
        {@render everydayCoverBody()}
      </PageCover>
    {:catch}
      {@render everydayFallback()}
    {/await}
    <div class="fl2-album-below">
      {@render spaceTabs()}
      {@render below()}
    </div>
  </header>
{:else if album2}
  <!-- 2.0's Advanced: the name and three buttons, at the start of the library's bar where the page has one. -->
  <header class="fl2-album" class:is-folded={head?.bar && detailsHidden} aria-label={kindLabel}>
    {#if head?.bar}
      <Portal target={head.bar}>{@render oneRow()}</Portal>
    {:else if !head}
      {@render oneRow()}
    {/if}
    <div class="fl2-album-below">
      {@render spaceTabs()}
      <div class="fl2-album-details">
        {#if !detailsHidden}
          {@render descriptionField()}
          {@render notes()}
        {/if}
        {@render factsLine()}
      </div>
      {@render below()}
    </div>
  </header>
{:else}
  <header
    class="album-header"
    class:wide={wide && !boardsHead}
    class:boards-head={boardsHead}
    class:boards-page={boards}
    class:details-hidden={$albumDetailsHidden}
    aria-label={kindLabel}
  >
    <div class="measure" bind:clientWidth={headerWidth}></div>
    {#if compact && uploadScope === LibraryScope.Design}
      <!-- Boards on a phone: the rail is the "Collections and filters" sheet (prototype screen 22). -->
      <button
        type="button"
        class="sheet-trigger"
        aria-haspopup="dialog"
        aria-expanded={sidebarStore.isOpen}
        aria-controls="sidebar"
        onclick={() => sidebarStore.toggle()}
      >
        <Icon icon={mdiFolderMultipleOutline} size="18" aria-hidden={true} />
        {$t('frameleaf_boards_collections_and_filters')}
        <Icon icon={mdiChevronDown} size="16" aria-hidden={true} />
      </button>
    {/if}
    <nav class="crumbs" aria-label={$t('frameleaf_album_breadcrumb')}>
      {#if album.kind === AlbumKind.Space}
        <a href={Route.sharing()}>{$t(look.isV2 ? 'frameleaf_look_name_all_shared' : 'frameleaf_shared_spaces')}</a>
      {:else if boards}
        <a href={withBase('/pro')}>{$t('frameleaf_pro_title')}</a>
      {:else}
        <a href={Route.albums()}>{$t('albums')}</a>
      {/if}
      {#each breadcrumbAlbums as ancestor (ancestor.id)}
        <span aria-hidden="true"><Icon icon={mdiChevronRight} size="16" /></span>
        <a href={albumHref(ancestor.id)}>{ancestor.albumName || $t('unnamed_album')}</a>
      {/each}
      <!-- FL-1411 (M12): on a phone the path stops at the parent; the name is the title just below. -->
      {#if !compact}
        <span aria-hidden="true"><Icon icon={mdiChevronRight} size="16" /></span>
        <span aria-current="page">{name}</span>
      {/if}
      <!-- Folds the details below the title away; remembered for every album. -->
      <button
        type="button"
        class="details-toggle"
        aria-expanded={!$albumDetailsHidden}
        onclick={() => albumDetailsHidden.set(!$albumDetailsHidden)}
      >
        {$albumDetailsHidden ? $t('frameleaf_album_show_details') : $t('frameleaf_album_hide_details')}
        <Icon icon={$albumDetailsHidden ? mdiChevronDown : mdiChevronUp} size="16" aria-hidden={true} />
      </button>
    </nav>

    <div class="main">
      <div class="icon-wrap">
        {#if editor}
          <button
            type="button"
            class="icon-button"
            class:open={iconOpen}
            aria-haspopup="dialog"
            aria-expanded={iconOpen}
            aria-label={$t('frameleaf_album_color_change', { values: { name } })}
            title={$t('frameleaf_album_color_menu')}
            onclick={() => (iconOpen = true)}
          >
            <AlbumMark
              icon={album.icon}
              color={album.color}
              kind={album.kind}
              size={$albumDetailsHidden ? '20' : '26'}
            />
            <span class="badge" aria-hidden="true"><Icon icon={mdiPencilOutline} size="12" /></span>
          </button>
        {:else}
          <span class="icon-button static" aria-hidden="true">
            <AlbumMark
              icon={album.icon}
              color={album.color}
              kind={album.kind}
              size={$albumDetailsHidden ? '20' : '26'}
            />
          </span>
        {/if}
      </div>

      <div class="text">
        <div class="title-row">
          {@render titleField()}
          {@render badges()}
          {#if $albumDetailsHidden && datesToCheck > 0 && onFixDates && !boards}
            <!-- Hidden details still say when dates need checking: the summary is this action's only home. -->
            <DatesToCheckLink count={datesToCheck} onclick={onFixDates} />
          {/if}
          {@render sharedBy()}
        </div>

        {#if !$albumDetailsHidden}{@render descriptionField()}

          {@render notes()}
          <div class="summary">
            {@render facts()}
          </div>{/if}
      </div>
    </div>

    {@render actions()}
    {@render below()}
  </header>
{/if}

<MakeMovieSheet
  bind:open={movieOpen}
  source={{
    kind: 'album',
    albumId: album.id,
    name,
    itemCount: itemCount ?? assetCount,
    previewIds: album.albumThumbnailAssetId ? [album.albumThumbnailAssetId] : [],
  }}
/>

{#if canAddToSpace}
  <SpaceAlbumsDialog {album} bind:open={toSpaceOpen} onChanged={onRefresh} />
{/if}

{#if canAddMatching}
  <SharedSpaceAddMatching space={album} {albums} bind:open={addMatchingOpen} />
{/if}

<AlbumShareDialog {album} bind:open={shareOpen} onChanged={onRefresh} onLeave={() => (leaveOpen = true)} />
{#if canTransferAlbum}
  {#if transferRequested}
    {#await import('$lib/components/frameleaf/AlbumTransferDialog.svelte') then { default: AlbumTransferDialog }}
      <AlbumTransferDialog {album} bind:open={transferOpen} onTransferred={onRefresh} />
    {/await}
  {/if}
{/if}
{#if moveOpen}
  <AlbumMoveDialog
    bind:open={moveOpen}
    moving={[album]}
    albums={collections}
    busy={moving}
    onMove={(parentId) => void moveCollection(parentId)}
  />
{/if}
<AlbumCoverDialog {album} albumIds={coverSourceIds} bind:open={coverOpen} onUpdated={onCoverChange} />
<AlbumOptionsDialog {album} bind:open={optionsOpen} onUpdated={onAlbumChange} />

{#if canExportAlbum && preservationExportOpen}
  {#key album.id}
    {#await import('$lib/components/frameleaf/PreservationExportDialog.svelte') then { default: PreservationExportDialog }}
      <PreservationExportDialog
        bind:open={preservationExportOpen}
        {album}
        onCreated={(created) => {
          toastManager.info($t('frameleaf_preservation_export_started'));
          void goto(commandCenterUrl('backup', 'preservation', { preservationPackage: created.id }));
        }}
      />
    {/await}
  {/key}
{/if}

{#if editOpen}{#await import('$lib/components/frameleaf/AlbumCreateDialog.svelte') then { default: AlbumCreateDialog }}
    <AlbumCreateDialog
      kind={album.kind}
      {album}
      collections={collections.filter(({ id }) => id !== album.id)}
      canMove={album.kind !== AlbumKind.Space && owner}
      bind:open={editOpen}
      onCreate={createChildAlbum}
      onSave={saveDetails}
    />
  {/await}{/if}

{#if createOpen}{#await import('$lib/components/frameleaf/AlbumCreateDialog.svelte') then { default: AlbumCreateDialog }}
    <AlbumCreateDialog
      kind={AlbumKind.Album}
      collections={collections.length > 0 || createParentId !== album.id ? collections : [album]}
      defaultParentId={createParentId}
      bind:open={createOpen}
      onCreate={createChildAlbum}
      onCreateSmart={createChildSmartAlbum}
    />
  {/await}{/if}

{#if rule}
  <SmartAlbumReevaluateDialog {rule} sources={ruleSources} bind:open={reevaluateOpen} onApplied={onRuleChanged} />
  <SmartAlbumReviewDialog {rule} bind:open={reviewOpen} onDecided={onRuleChanged} />
  <SmartAlbumRuleDialog
    {rule}
    sources={ruleSources}
    bind:open={ruleOpen}
    {album}
    onSaved={(saved, message, updatedAlbum) => {
      rule = saved ?? undefined;
      if (updatedAlbum) {
        onAlbumChange(updatedAlbum);
      }
      void onRuleChanged(message);
    }}
  />
{/if}

{#if editor && album.kind !== AlbumKind.Space}
  {#if iconOpen}{#await import('$lib/components/frameleaf/AlbumAppearanceDialog.svelte') then { default: AlbumAppearanceDialog }}
      <AlbumAppearanceDialog
        {album}
        hasChildren={childAlbums.length > 0}
        bind:open={iconOpen}
        onSave={saveAppearance}
      />
    {/await}{/if}
{/if}

<!--
  Delete spells out what happens (prototype `DeleteCollectionDialog`, README point 8): the items stay
  in the library, the albums inside move up a level, and people it was shared with lose access.
-->
<Dialog
  title={$t('frameleaf_album_delete_title', { values: { name } })}
  closeLabel={$t('close')}
  bind:open={deleteOpen}
>
  <ul class="consequences" data-testid="delete-consequences">
    {#if !(linkedAlbums > 0 && (itemCount ?? assetCount) === 0)}
      <li>
        <Icon icon={mdiCheck} size="16" aria-hidden={true} />
        <span>
          {album.isSmart
            ? $t('frameleaf_album_delete_smart_keep')
            : $t('frameleaf_boards_delete_items_stay', { values: { count: itemCount ?? assetCount } })}
        </span>
      </li>
    {/if}
    {#if linkedAlbums > 0}
      <li>
        <Icon icon={mdiCheck} size="16" aria-hidden={true} />
        <span>{$t('frameleaf_space_delete_albums_stay', { values: { count: linkedAlbums } })}</span>
      </li>
    {/if}
    {#if childAlbums.length > 0}
      <li>
        <Icon icon={mdiCheck} size="16" aria-hidden={true} />
        <span>
          {deleteDestination
            ? $t('frameleaf_boards_delete_children_move', {
                values: { children: childNames, count: childAlbums.length, parent: deleteDestination },
              })
            : $t('frameleaf_boards_delete_children_top', {
                values: { children: childNames, count: childAlbums.length },
              })}
        </span>
      </li>
    {/if}
    {#if others.length > 0}
      <li class="warn">
        <Icon icon={mdiAlertOutline} size="16" aria-hidden={true} />
        <span>
          {$t('frameleaf_boards_delete_people_lose_access', {
            values: {
              count: others.length,
              names: new Intl.ListFormat($locale ?? undefined, { style: 'long', type: 'conjunction' }).format(
                others.map((user) => user.name),
              ),
              kind: kindLabel,
            },
          })}
        </span>
      </li>
    {/if}
    {#if album.hasSharedLink}
      <li class="warn">
        <Icon icon={mdiAlertOutline} size="16" aria-hidden={true} />
        <span>{$t('frameleaf_boards_delete_links_stop')}</span>
      </li>
    {/if}
  </ul>
  {#snippet actions()}
    <button type="button" class="button" data-initial-focus disabled={deleting} onclick={() => (deleteOpen = false)}
      >{$t('cancel')}</button
    >
    <button type="button" class="button fl-danger" disabled={deleting} onclick={() => void runDelete()}
      >{$t('frameleaf_album_delete', { values: { kind: kindLabel } })}</button
    >
  {/snippet}
</Dialog>

<ConfirmDialog
  title={$t('frameleaf_album_leave_title', { values: { name } })}
  prompt={$t('frameleaf_album_leave_body')}
  confirmText={$t('frameleaf_album_leave', { values: { kind: kindLabel } })}
  danger
  bind:open={leaveOpen}
  onConfirm={confirmLeave}
/>

<style>
  .sheet-trigger {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    align-self: flex-start;
    min-height: 44px;
    padding: 0 0.25rem;
    border: 0;
    background: none;
    color: var(--fl-text);
    font: inherit;
    font-weight: 600;
  }
  .sheet-trigger:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .consequences {
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
    width: min(28rem, 100%);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 0.875rem;
  }
  .consequences li {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    color: var(--fl-text);
  }
  .consequences li > :global(svg) {
    flex-shrink: 0;
    margin-block-start: var(--fl-space-half);
    color: var(--fl-teal, var(--fl-accent));
  }
  .consequences li.warn > :global(svg) {
    color: var(--fl-warning, var(--fl-danger));
  }
  /* The collections inside (prototype .pro-subcollections): a cover, the own mark and name, counts. */
  .sub-card {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    min-width: 0;
    color: var(--fl-text);
    text-decoration: none;
    border-radius: var(--fl-radius-card);
  }
  .sub-card:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 3px;
  }
  .sub-cover {
    display: flex;
    align-items: center;
    justify-content: center;
    aspect-ratio: 1;
    overflow: hidden;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fl-text), transparent 91%);
  }
  .sub-cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .sub-card:hover .sub-cover {
    box-shadow:
      inset 0 0 0 1px var(--fl-border),
      var(--fl-shadow-1, none);
  }
  .sub-name {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
    font-size: 0.8125rem;
  }
  .sub-name span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub-meta {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .rule-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-block: 0.25rem;
  }
  .rule-row .muted {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .rule-row .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    text-decoration: underline;
    cursor: pointer;
  }
  .album-header {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    /* The layout switch follows the actions closely (`.collection-header.compact`), with no band between. */
    padding-block: 1rem 0.25rem;
    color: var(--fl-text);
  }
  /* As wide as the header and the page gutters beside it: the width the fold rules are written for. */
  .measure {
    position: absolute;
    inset-inline: calc(-1 * var(--fl-library-gutter-start, 0px)) calc(-1 * var(--fl-library-gutter-end, 0px));
    block-size: 0;
    visibility: hidden;
    pointer-events: none;
  }
  .crumbs {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    /* A link's hover box hangs outside, so its text starts on the content edge. */
    margin-inline-start: calc(-1 * var(--fl-space-2));
    font-size: 0.75rem;
    color: var(--fl-muted);
    flex-wrap: wrap;
  }
  .crumbs a,
  .crumbs span[aria-current='page'] {
    padding: var(--fl-space-1) var(--fl-space-2);
  }
  .crumbs a {
    color: var(--fl-muted);
    text-decoration: none;
    border-radius: var(--fl-radius);
  }
  .crumbs a:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .crumbs span[aria-current='page'] {
    color: var(--fl-text);
  }
  .details-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    margin-inline-start: auto;
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius);
    color: var(--fl-muted);
  }
  .details-toggle:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .album-header.details-hidden .main {
    align-items: center;
  }
  .album-header.details-hidden .icon-button {
    inline-size: 2rem;
    block-size: 2rem;
  }
  .main {
    display: flex;
    /* The title's edit button hangs 8px outside the text column and stays 12px clear of the icon. */
    gap: var(--fl-space-5);
    align-items: flex-start;
  }
  .icon-wrap {
    position: relative;
    flex-shrink: 0;
  }
  .icon-button {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 3rem;
    block-size: 3rem;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .icon-button.static {
    cursor: default;
  }
  .badge {
    position: absolute;
    inset-block-end: -0.25rem;
    inset-inline-end: -0.25rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    inline-size: 1.25rem;
    block-size: 1.25rem;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-radius: 50%;
    opacity: 0;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .icon-button:hover .badge,
  .icon-button:focus-visible .badge,
  .icon-button.open .badge {
    opacity: 1;
  }
  .text {
    flex: 1;
    min-inline-size: 0;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  /* collections.css .ch-badge: a filled, borderless pill in sentence case ("Shared space"). */
  .badge-pill {
    /* A block container (not flex) so ::first-letter applies. */
    display: inline-block;
    line-height: 22px;
    padding: 0 0.5rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
  }
  .badge-pill::first-letter {
    text-transform: uppercase;
  }
  .badge-pill :global(svg) {
    /* the icon is a block by default, which put it on a line of its own above the label */
    display: inline-block;
    margin-inline-end: var(--fl-space-1);
    vertical-align: -2px;
  }
  .shared-by {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  .owner-avatar {
    display: inline-flex;
    width: 18px;
    height: 18px;
  }
  .summary {
    --summary-gap: calc(2 * var(--fl-space-2) + 3px);
    display: flex;
    align-items: center;
    gap: var(--fl-space-1) var(--summary-gap);
    flex-wrap: wrap;
    /*
     * Room for a focus ring at either end, and the edge that hides a separator: the dot before the
     * first thing on a wrapped line falls outside this box, so no line starts or ends with one.
     */
    margin-inline: calc(-1 * var(--fl-space-1));
    padding-inline: var(--fl-space-1);
    overflow-x: clip;
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  .summary > * {
    position: relative;
  }
  .summary > * + *::before {
    content: '';
    position: absolute;
    inset-block-start: calc(50% - 1.5px);
    inset-inline-start: calc(-0.5 * var(--summary-gap) - 1.5px);
    inline-size: 3px;
    block-size: 3px;
    border-radius: 50%;
    background: var(--fl-muted);
  }
  .members {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    /*
     * A small leading inset, pulled back out of the row: the words sit as far from the separator
     * as their neighbours do and line up with the line above when the row wraps, and the hover
     * box and focus ring still start inside the row's clipped edge.
     */
    margin-inline-start: calc(-1 * var(--fl-space-1));
    padding-block: 0.125rem;
    padding-inline: var(--fl-space-1) var(--fl-space-2);
    font: inherit;
    color: var(--fl-muted);
    background: transparent;
    border: 1px solid transparent;
    border-radius: var(--fl-radius);
  }
  .summary > * + .members::before {
    inset-inline-start: calc(-0.5 * var(--summary-gap) - 1.5px + var(--fl-space-1));
  }
  .members:hover {
    background: var(--fl-raised);
    border-color: var(--fl-border);
    color: var(--fl-text);
  }
  /*
   * SHARING-P3: the title, description and summary rows sit at the prototype's 4px rhythm
   * (collections.css .ch-text). Each control there keeps its 44px target (48px on touch) as an
   * invisible box centred on it, so the rows no longer grow to the target's height.
   */
  .text :global(.trigger),
  .members {
    position: relative;
    min-height: 0;
  }
  .text :global(.trigger)::after,
  .members::after {
    content: '';
    position: absolute;
    inset-inline: 0;
    inset-block: min(0px, calc((100% - 44px) / 2));
  }
  @media (pointer: coarse) {
    .text :global(.trigger),
    .members {
      min-height: 0;
    }
    .text :global(.trigger)::after,
    .members::after {
      inset-block: min(0px, calc((100% - 48px) / 2));
    }
  }
  .actions {
    display: flex;
    align-items: center;
    /* 8px between buttons, 12px between the rows they wrap into. */
    gap: var(--fl-space-3) var(--fl-space-2);
    flex-wrap: wrap;
  }
  /* Wide headers: the actions sit beside the title instead of on a row of their own, so the photos
     start about 50px higher. */
  .album-header.wide {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: end;
    column-gap: var(--fl-space-6);
  }
  .album-header.wide > :not(.main, .actions) {
    grid-column: 1 / -1;
  }
  .album-header.wide > .actions {
    flex-wrap: nowrap;
    justify-content: flex-end;
  }
  .album-header.wide > .actions .spacer {
    display: none;
  }
  .action,
  .trigger-content {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    white-space: nowrap;
  }
  .action {
    padding: 0 var(--fl-space-3);
    min-height: var(--fl-control-height);
    font: inherit;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .action:hover:not(:disabled) {
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  .action.primary {
    font-weight: 600;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .action[aria-pressed='true']:not(.primary) {
    color: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .action:disabled {
    color: var(--fl-muted);
    background: var(--fl-canvas);
  }
  .count {
    font-variant-numeric: var(--fl-numeric);
    padding: 0 0.375rem;
    font-size: 0.75rem;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-radius: var(--fl-radius-pill);
  }
  .spacer {
    flex: 1;
  }
  .status {
    margin: 0;
    min-block-size: 1rem;
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  /* With nothing to say the line keeps no row (or gap) of its own; it stays in the page to be announced. */
  .status:empty {
    min-block-size: 0;
    margin-block-start: -0.75rem;
  }
  .strip {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    margin-block-start: var(--fl-space-2);
    padding-block-start: var(--fl-space-4);
    border-block-start: 1px solid var(--fl-border);
  }
  /* Boards (prototype screen 02): small cards in a row, cover beside the name, no rule above. */
  .strip.boards {
    padding-block-start: 0;
    border-block-start: 0;
  }
  .strip.boards .strip-grid {
    grid-template-columns: repeat(auto-fill, minmax(13.5rem, 1fr));
    gap: var(--fl-space-3);
  }
  .strip.boards .sub-card {
    display: grid;
    grid-template-columns: 3.5rem minmax(0, 1fr);
    grid-template-rows: auto auto;
    align-content: center;
    column-gap: var(--fl-space-3);
    row-gap: var(--fl-space-half);
    padding: var(--fl-space-2);
    border: 1px solid var(--fl-border);
  }
  .strip.boards .sub-cover {
    grid-row: span 2;
    border-radius: var(--fl-radius-control);
  }
  .strip.boards .sub-name,
  .strip.boards .sub-meta {
    align-self: end;
  }
  .strip.boards .sub-meta {
    align-self: start;
  }
  .strip-head {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
  }
  .strip-head h2 {
    margin: 0;
    font-size: 0.875rem;
  }
  .strip-head small {
    color: var(--fl-muted);
  }
  /* The collection's albums: the compact Albums grid (apple-style.css:973-983 .al-grid.compact). */
  .strip-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
    gap: var(--fl-space-5) var(--fl-space-3);
    align-items: start;
  }
  @media (max-width: 700px) {
    .strip-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    /* collections.css:1800: phones drop the icon tile so the title and description use the full width. */
    .icon-wrap {
      display: none;
    }
    /* collections.css:1874: on phones More sits right after the other actions, not at the far edge. */
    .spacer {
      display: none;
    }
  }
  /*
   * A Boards collection (prototype .pro-head / .pro-title-row): the path, then the title with Add and
   * "…" top-right; the page's 24px inset above (no extra band), the collections inside below.
   */
  /* In Boards the page's own 24px (16px on phones) inset is the only space above the header. */
  .album-header.boards-page {
    padding-block-start: 0;
  }
  .album-header.boards-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    column-gap: var(--fl-space-6);
    padding-block-start: 0;
  }
  .album-header.boards-head > :not(.main, .actions) {
    grid-column: 1 / -1;
  }
  .album-header.boards-head > .actions {
    flex-wrap: nowrap;
    justify-content: flex-end;
  }
  .album-header.boards-head > .actions .spacer {
    display: none;
  }
  .album-header.boards-head .main .title-row :global(h1) {
    font-size: var(--fl-font-title);
  }
  .album-header.boards-head > .strip {
    margin-block-start: 0;
  }
  .album-header.boards-head .icon-button {
    inline-size: 2.5rem;
    block-size: 2.5rem;
  }
  /* Prototype .pro-title-icon: the collection's mark on an accent-soft tile, no border. */
  .album-header.boards-page .icon-button {
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-color: transparent;
  }
  /* The prototype's primary Add photos menu (CollectionHeader.jsx:1373, Menu primary). */
  .primary-menu {
    display: contents;
  }
  /* The header's menus size to their items ("Select from library" on one line), not to the button. */
  .actions :global([role='menu']) {
    width: max-content;
  }
  .primary-menu :global(.menu-root > button) {
    font-weight: 600;
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .new-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    aspect-ratio: 1;
    font: inherit;
    color: var(--fl-muted);
    background: transparent;
    border: 1px dashed var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .new-tile:hover {
    color: var(--fl-text);
    background: var(--fl-raised);
  }
  .menu-separator {
    height: 1px;
    margin: var(--fl-space-1) var(--fl-space-2);
    background: var(--fl-border);
  }
  /* collections.css .cl-menu-heading */
  .menu-heading {
    padding: var(--fl-space-3) var(--fl-space-3) var(--fl-space-1);
    color: var(--fl-muted);
    font: var(--fl-type-micro);
    letter-spacing: var(--fl-tracking-micro);
    text-transform: uppercase;
    user-select: none;
  }
  .danger-item {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--fl-danger);
  }
  /*
   * The large title that shrinks as you scroll (apple-style.css:219-244), on album, collection and
   * shared-space headers alike: it follows whichever scroller holds the header (the timeline, the
   * collection's results or the page), and only fades under Reduce Motion.
   */
  .main .title-row :global(h1) {
    /* One page-title size on every page (tokens.css --fl-type-display: 28px / 600). */
    font-size: var(--fl-font-display);
    font-weight: 600;
    letter-spacing: -0.02em;
    transform-origin: left bottom;
  }
  /* D9: the phone title is the prototype's 19px (collections.css:1803). */
  @media (max-width: 700px) {
    .main .title-row :global(h1) {
      font-size: 19px;
    }
  }
  @supports (animation-timeline: scroll()) {
    .main .title-row :global(h1) {
      animation: fl-album-title-shrink linear both;
      animation-timeline: scroll(nearest block);
      animation-range: 0 90px;
    }
    @media (prefers-reduced-motion: reduce) {
      .main .title-row :global(h1) {
        animation-name: fl-album-title-fade;
      }
    }
  }
  @keyframes fl-album-title-shrink {
    to {
      scale: 0.62;
      opacity: 0.2;
    }
  }
  @keyframes fl-album-title-fade {
    to {
      opacity: 0.2;
    }
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .album-header {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
</style>
