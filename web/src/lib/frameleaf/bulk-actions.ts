import { AssetTypeEnum, AssetVisibility, type AssetResponseDto } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';

/**
 * Bulk action descriptors for the Frameleaf selection bar.
 *
 * Ported for FL-32 from the approved prototype `design/frameleaf/template/src/selection.mjs`
 * (`bulkActions`, `bulkActionGroups`, `actionLabel`) and the `bulkAction` dispatcher in `App.jsx`.
 * The September 22, 2026 interaction revision fixes what this module has to guarantee:
 *
 * - Selection is a multi-select state separate from the open item, and the floating selection bar
 *   carries the complete bulk set: favorite, add to album, share link, download, stack, link motion
 *   clips, change date, description and location, archive, Lock and Unlock,
 *   tag, delete with undo, and the per-item refresh jobs.
 * - Trash undo uses restore; partial failures report per item.
 *
 * This module is pure: it decides which actions a selection offers and what they are called. The
 * calls themselves live in `bulk-operations.ts`, which binds each id to an existing endpoint.
 */
export type BulkActionGroupId = 'primary' | 'order' | 'organize' | 'visibility' | 'album' | 'jobs';

export const BULK_ACTION_GROUP_ORDER: readonly BulkActionGroupId[] = [
  'primary',
  'order',
  'organize',
  'visibility',
  'album',
  'jobs',
];

export type BulkActionGroup = { id: BulkActionGroupId; titleKey: Translations };

/** Menu section headings, in the prototype's order. */
export const bulkActionGroups: readonly BulkActionGroup[] = [
  { id: 'primary', titleKey: 'frameleaf_bulk_group_primary' },
  // FL-1936: Move earlier / Move later in an album in Custom order; the More menu's first group.
  { id: 'order', titleKey: 'frameleaf_album_order_label' },
  { id: 'organize', titleKey: 'frameleaf_bulk_group_organize' },
  { id: 'visibility', titleKey: 'frameleaf_bulk_group_visibility' },
  { id: 'album', titleKey: 'frameleaf_bulk_group_album' },
  { id: 'jobs', titleKey: 'frameleaf_bulk_group_jobs' },
];

export type BulkActionId =
  /**
   * FL-837: "Add to my library" on someone else's items in a shared album or space. The bar runs it
   * itself (`$lib/frameleaf/add-to-library`): it makes the person's own copies and has its own toasts.
   */
  | 'add-to-library'
  | 'favorite'
  | 'unfavorite'
  | 'add-to-album'
  | 'create-shared-link'
  /**
   * FL-35 / FL-54: "Send a copy…" through the browser's share sheet. It changes nothing on the server,
   * so the selection bar runs it itself (`$lib/frameleaf/send-copy`) instead of the bulk runner.
   */
  | 'send-copy'
  | 'download'
  | 'delete'
  | 'restore'
  | 'delete-permanently'
  | 'stack'
  | 'unstack'
  | 'link-live-photo'
  | 'unlink-live-photo'
  /**
   * The Live Photo Utilities candidate review page's batch relink (FL-70). Distinct from
   * `link-live-photo`, which links exactly the one pair the selection bar has selected: this one
   * carries any number of reviewed pairs and is the action that goes durable above the threshold.
   */
  | 'relink-live-photo'
  | 'tag'
  /** Undo-only: reverses a tag. It has no descriptor row, so it never appears in the bar. */
  | 'untag'
  | 'change-date'
  /** FL-943: "Fix dates…", the Date & Time Doctor's preview for a zone or a shift the person chooses (FL-930). */
  | 'fix-dates'
  | 'change-description'
  | 'change-credits'
  | 'change-location'
  | 'archive'
  | 'unarchive'
  | 'mark-sensitive'
  | 'unmark-sensitive'
  | 'remove-from-album'
  /** FL-846: out of this album and into another in one step; nothing leaves the library. */
  | 'move-to-album'
  /**
   * FL-1936: one place earlier or later in an album's custom order (FL-869). The page that holds the
   * order moves them (`ResultsView` `onOrderStep`), with its own Undo; nothing goes to the bulk runner.
   */
  | 'move-earlier'
  | 'move-later'
  | 'set-album-cover'
  | 'remove-from-shared-link'
  | 'refresh-thumbnails'
  | 'refresh-metadata'
  | 'refresh-encoded'
  | 'refresh-faces'
  /**
   * FL-74: "Export for preservation…" opens the preservation export on the selection, which makes its
   * own durable job; nothing is dispatched to the bulk runner. Only the signed-in account's own items
   * are exported, and the dialog says how many were left out.
   */
  | 'export-preservation'
  /** FL-955: "Repair or colourise" opens its batch sheet, which starts its own background jobs. */
  | 'repair-colourise';

/**
 * The part of an asset a descriptor reads. The production list DTO is a superset; `toBulkAsset`
 * narrows it so the selection bar never depends on fields a bucket response may omit.
 */
export type BulkAsset = {
  id: string;
  ownerId?: string;
  isVideo?: boolean;
  isFavorite?: boolean;
  isArchived?: boolean;
  isTrashed?: boolean;
  isLivePhoto?: boolean;
  /** In the Locked folder. Such an item may sit in an album but is never its cover. */
  isLocked?: boolean;
  /** Hidden from everyone else by the owner's Locked rules, so it is shared no more than a Locked item (FL-2513). */
  hiddenByRules?: boolean;
  stackId?: string | null;
  /**
   * The capture date and time on the item's own clock (`yyyy-MM-ddTHH:mm`), which the Change date
   * dialog opens on (prototype `ChangeDateDialog` reads the first selected item's `takenAt`).
   */
  localDateTime?: string;
  /** The item's UTC offset in minutes, so "keep each item's time zone" can keep it (FL-32). */
  utcOffsetMinutes?: number;
  /** FL-936: the date is known only to a year or a decade; the dialog opens on that. */
  dateAccuracy?: string | null;
};

export const toBulkAsset = (asset: AssetResponseDto): BulkAsset => ({
  id: asset.id,
  ownerId: asset.ownerId,
  isVideo: asset.type === AssetTypeEnum.Video,
  isFavorite: asset.isFavorite,
  isArchived: asset.isArchived || asset.visibility === AssetVisibility.Archive,
  isTrashed: asset.isTrashed,
  isLivePhoto: !!asset.livePhotoVideoId,
  isLocked: asset.visibility === AssetVisibility.Locked,
  hiddenByRules: asset.hiddenByRules,
  stackId: asset.stack?.id ?? null,
});

export type BulkActionContext = {
  /** The selected assets when they are loaded. May be empty for a snapshot selection. */
  assets?: BulkAsset[];
  /** How many items are selected. Used when the assets themselves are not loaded. */
  count?: number;
  /** Set when the results are an album's contents; enables the album-scoped actions. */
  albumId?: string | null;
  /** The album photos are being picked for (FL-2121): the bar's Add to album button adds straight to it. */
  addTo?: { id: string; name: string };
  /** Set when the results are a shared link's contents. */
  sharedLinkId?: string | null;
  /** True on the trash destination: the live actions are replaced by restore and permanent delete. */
  trash?: boolean;
  /**
   * True on the Locked destination. Locked browsing is its own, elevated context: the items are
   * deliberately out of the library, so the sharing actions are not offered and the only removal is
   * the permanent one, exactly as the legacy locked select bar behaved. Adding to an album is
   * offered (owner decision, September 22, 2026): the items keep their Locked visibility and the
   * album hides them outside the owner's unlocked session.
   */
  locked?: boolean;
  /**
   * True where the viewer may look and download but not change anything — a shared link opened by
   * someone who is not signed in. Only the download survives; nothing that mutates is offered.
   */
  readOnly?: boolean;
  /** The authenticated user. Assets owned by anyone else cannot be mutated. */
  currentUserId?: string;
  /**
   * True for a "select everything matching" snapshot, where the ids are not resolved yet. Actions
   * that need the individual assets (stack, Live Photo linking, album cover) are not offered.
   */
  snapshot?: boolean;
  /**
   * True when the results are a shared space's contents and the signed-in person is only a viewer
   * there (FL-48 map/space follow-ups). Combined with `snapshot`, this narrows the matching set's
   * actions to the two a viewer's role always permits: download and adding what they can see to an
   * album of their own — neither one touches the space. The album-level actions (remove from album,
   * tag, change date, archive, Lock, stacking, ...) need the editor or owner role the server
   * already checks per item; offering them over a set the client has not resolved would just fail
   * across items the member cannot act on. A manually built selection is unaffected by this flag —
   * those items are already visible, and the per-item check still decides, as it always has.
   */
  spaceViewerMatching?: boolean;
  /** The browser's share sheet takes files, so "Send a copy…" can be offered (`canSendCopies`). */
  canSendCopy?: boolean;
  /** A child account, which can't make public links (FL-814, `isChildAccount`). */
  isChild?: boolean;
  /**
   * False when the server has trash turned off. A delete then cannot be undone, so the bar offers the
   * confirmed permanent delete in its place, as the viewer's delete does (FL-529).
   */
  trashEnabled?: boolean;
  /**
   * FL-1936: set where the results are an album in Custom order and the signed-in person may arrange
   * it (owner or editor): whether the selection can still go one place earlier, and one place later.
   * Never set for a viewer or a shared link, so neither is offered the Order group.
   */
  customOrder?: { earlier: boolean; later: boolean } | null;
};

/** Locked, or hidden by a Locked rule: it never reaches other people, in a link or a copy (`mayLeave`). */
const staysIn = (asset: BulkAsset) => !!asset.isLocked || !!asset.hiddenByRules;

/** The only actions a shared space's "select everything matching" offers a viewer (FL-48). */
const SPACE_VIEWER_MATCHING_ACTIONS: ReadonlySet<BulkActionId> = new Set<BulkActionId>(['download', 'add-to-album']);

export type BulkAction = {
  id: BulkActionId;
  labelKey: Translations;
  icon: string;
  group: BulkActionGroupId;
  /** Values for the label's own words, such as the count in "Move 3 earlier". */
  labelValues?: Record<string, number>;
  available: boolean;
  /** Destructive styling and, with `confirm`, a deliberate confirmation. */
  danger: boolean;
  /** Opens a dialog to collect a payload before anything is sent. */
  dialog: boolean;
  /** Requires an explicit confirmation; used only where there is no undo. */
  confirm: boolean;
  /** Offers an undo entry once it has run. Trash undoes through restore. */
  undoable: boolean;
  /** Album the action acts on, for the album-scoped entries. */
  albumId?: string;
};

const asAssets = (context: BulkActionContext): BulkAsset[] =>
  Array.isArray(context.assets) ? context.assets.filter(Boolean) : [];

/** Assets the authenticated user may mutate. Without an owner the caller has not resolved it yet. */
export const ownedAssets = (assets: BulkAsset[], currentUserId?: string): BulkAsset[] =>
  currentUserId ? assets.filter((asset) => !asset.ownerId || asset.ownerId === currentUserId) : assets;

/** FL-837: loaded assets someone else owns, which Add to my library copies. Needs a signed-in user. */
export const foreignAssets = (assets: BulkAsset[], currentUserId?: string): BulkAsset[] =>
  currentUserId
    ? assets.filter(
        (asset) => !!asset.ownerId && asset.ownerId !== currentUserId && !asset.isLocked && !asset.isTrashed,
      )
    : [];

/** The single photo/video pair that can become a Live Photo, or null. */
export const livePhotoPair = (assets: BulkAsset[]): { photoId: string; videoId: string } | null => {
  const photos = assets.filter((asset) => !asset.isVideo);
  const videos = assets.filter((asset) => asset.isVideo);
  if (photos.length !== 1 || videos.length !== 1 || photos[0].isLivePhoto) {
    return null;
  }
  return { photoId: photos[0].id, videoId: videos[0].id };
};

/** Distinct stack ids across a selection, for Unstack. */
export const selectedStackIds = (assets: BulkAsset[]): string[] => [
  ...new Set(assets.map((asset) => asset.stackId).filter((id): id is string => !!id)),
];

/**
 * The ordered descriptors for a selection. Mirrors the prototype's availability rules; where the
 * production list response cannot answer a predicate (the sensitive mark is not carried on the
 * asset DTO) both directions of the action are offered and the server decides per item.
 */
export const bulkActions = (context: BulkActionContext = {}): BulkAction[] => {
  const assets = asAssets(context);
  const count = assets.length || Math.max(0, Number(context.count) || 0);
  const has = count > 0;
  const albumId = typeof context.albumId === 'string' && context.albumId ? context.albumId : null;
  const sharedLinkId = typeof context.sharedLinkId === 'string' && context.sharedLinkId ? context.sharedLinkId : null;
  const trash = !!context.trash;
  const locked = !!context.locked;
  const readOnly = !!context.readOnly;
  /** The ordinary library destinations: neither trash nor the Locked folder. */
  const live = !trash && !locked && !readOnly;
  const noTrash = context.trashEnabled === false;
  const snapshot = !!context.snapshot;
  /** A shared-space viewer's matching set: only download and add-to-album are ever available. */
  const spaceViewerMatching = snapshot && !!context.spaceViewerMatching;
  /** True when no asset is loaded: the descriptor cannot inspect the selection, so it offers. */
  const unknown = assets.length === 0;
  const any = (predicate: (asset: BulkAsset) => boolean) => assets.some((asset) => predicate(asset));
  const resolved = has && !snapshot;

  const rows: (Omit<BulkAction, 'danger' | 'dialog' | 'confirm' | 'undoable' | 'albumId'> &
    Partial<Pick<BulkAction, 'danger' | 'dialog' | 'confirm' | 'undoable'>>)[] = [
    {
      id: 'add-to-library',
      labelKey: 'frameleaf_bulk_add_to_library',
      icon: 'mdiImagePlusOutline',
      group: 'primary',
      // FL-837: first on a selection that holds someone else's items, for a signed-in person. It needs
      // the loaded items to know whose they are; Locked items never travel this way (the server).
      available: live && resolved && foreignAssets(assets, context.currentUserId).length > 0,
    },
    {
      id: 'favorite',
      labelKey: 'frameleaf_bulk_favorite',
      icon: 'mdiHeartOutline',
      group: 'primary',
      undoable: true,
      available: live && has && (unknown || any((asset) => !asset.isFavorite)),
    },
    {
      id: 'unfavorite',
      labelKey: 'frameleaf_bulk_unfavorite',
      icon: 'mdiHeart',
      group: 'primary',
      undoable: true,
      available: live && has && (unknown || any((asset) => !!asset.isFavorite)),
    },
    {
      id: 'add-to-album',
      labelKey: 'frameleaf_bulk_add_to_album',
      icon: 'mdiImageAlbum',
      group: 'primary',
      undoable: true,
      dialog: true,
      // The Locked folder is only open in an unlocked session, and an unlocked person may put Locked
      // items in an album (owner decision, September 22, 2026). The items stay Locked; the album
      // hides them from anyone who is not the owner in an unlocked session.
      available: !readOnly && (live || locked) && has,
    },
    {
      id: 'create-shared-link',
      labelKey: 'frameleaf_bulk_create_shared_link',
      icon: 'mdiLinkVariant',
      group: 'primary',
      // The prototype never creates a public link silently: Share link opens the shared-link form
      // (expiry, password, permissions) over the selected items. A scope snapshot has no item list
      // to hand the form, so the action waits until the selection is explicit. A revealed mark or
      // detection (FL-195) is never shared: a link must never carry it to anybody else.
      dialog: true,
      // Nor is a photo the owner's Locked rules hide, which the link would not show (FL-2513).
      available: live && has && !snapshot && !context.isChild && !any(staysIn),
    },
    {
      id: 'send-copy',
      labelKey: 'frameleaf_bulk_send_copy',
      icon: 'mdiExportVariant',
      group: 'primary',
      // A copy of each original through the native share sheet, separate from Frameleaf sharing. It
      // needs the explicit items (a snapshot has none), and Locked and trashed items are never sent: from a
      // mixed selection the others go, and the toast says how many stayed (`send-copy.ts`).
      available:
        !trash && !locked && has && !snapshot && !!context.canSendCopy && (unknown || any((asset) => !staysIn(asset))),
    },
    {
      id: 'download',
      labelKey: 'frameleaf_bulk_download',
      icon: 'mdiDownloadOutline',
      group: 'primary',
      available: has,
    },
    {
      id: 'delete',
      labelKey: 'frameleaf_bulk_delete',
      icon: 'mdiDeleteOutline',
      group: 'primary',
      danger: true,
      // Trash is reversible: it offers undo rather than a confirmation.
      undoable: true,
      available: live && has && !noTrash,
    },
    {
      id: 'restore',
      labelKey: 'frameleaf_bulk_restore',
      icon: 'mdiDeleteRestore',
      group: 'primary',
      available: !readOnly && trash && has,
    },
    {
      id: 'delete-permanently',
      labelKey: 'frameleaf_bulk_delete_permanently',
      icon: 'mdiDeleteForeverOutline',
      group: 'primary',
      danger: true,
      confirm: true,
      // The Locked folder has no trash step of its own: a delete there is the permanent one. Neither
      // does a server with trash turned off.
      available: !readOnly && (trash || locked || noTrash) && has,
    },
    {
      id: 'stack',
      labelKey: 'frameleaf_bulk_stack',
      icon: 'mdiLayersPlus',
      group: 'organize',
      undoable: true,
      // Stacking needs the exact members and their order; a snapshot has neither.
      available: live && resolved && count >= 2,
    },
    {
      id: 'unstack',
      labelKey: 'frameleaf_bulk_unstack',
      icon: 'mdiLayersOutline',
      group: 'organize',
      available: live && resolved && any((asset) => !!asset.stackId),
    },
    {
      id: 'link-live-photo',
      labelKey: 'frameleaf_bulk_link_live_photo',
      icon: 'mdiMotionPlayOutline',
      group: 'organize',
      undoable: true,
      available: live && resolved && !!livePhotoPair(assets),
    },
    {
      id: 'unlink-live-photo',
      labelKey: 'frameleaf_bulk_unlink_live_photo',
      icon: 'mdiMotionPauseOutline',
      group: 'organize',
      available: live && resolved && any((asset) => !!asset.isLivePhoto),
    },
    {
      id: 'tag',
      labelKey: 'frameleaf_bulk_tag',
      icon: 'mdiTagPlusOutline',
      group: 'organize',
      undoable: true,
      dialog: true,
      available: live && has,
    },
    {
      id: 'change-date',
      labelKey: 'frameleaf_bulk_change_date',
      icon: 'mdiCalendarEdit',
      group: 'organize',
      dialog: true,
      available: !readOnly && (live || locked) && has,
    },
    {
      id: 'fix-dates',
      labelKey: 'frameleaf_bulk_fix_dates',
      icon: 'mdiCalendarClock',
      group: 'organize',
      dialog: true,
      available: !readOnly && (live || locked) && has,
    },
    {
      id: 'change-description',
      labelKey: 'frameleaf_bulk_change_description',
      icon: 'mdiTextBoxOutline',
      group: 'organize',
      dialog: true,
      available: live && has,
    },
    {
      id: 'change-credits',
      labelKey: 'frameleaf_metadata_bulk',
      icon: 'mdiTextBoxOutline',
      group: 'organize',
      dialog: true,
      available: !readOnly && (live || locked) && has,
    },
    {
      id: 'change-location',
      labelKey: 'frameleaf_bulk_change_location',
      icon: 'mdiMapMarkerOutline',
      group: 'organize',
      dialog: true,
      available: !readOnly && (live || locked) && has,
    },
    {
      id: 'archive',
      labelKey: 'frameleaf_bulk_archive',
      icon: 'mdiArchiveOutline',
      group: 'visibility',
      undoable: true,
      // FL-195: a revealed mark or detection archives like any other item; a visibility change never
      // unlocks (FL-34), so it stays Locked in the archive
      available: live && has && (unknown || any((asset) => !asset.isArchived)),
    },
    {
      id: 'unarchive',
      labelKey: 'frameleaf_bulk_unarchive',
      icon: 'mdiArchiveArrowUpOutline',
      group: 'visibility',
      undoable: true,
      available: live && has && (unknown || any((asset) => !!asset.isArchived)),
    },
    {
      // Lock (FL-34, the prototype's `lock`): one lock record per item, metadata
      // that never relocates it. Album membership and organization are untouched; the item is hidden
      // everywhere until the session is unlocked, and the Locked view lists it.
      id: 'mark-sensitive',
      labelKey: 'frameleaf_bulk_mark_sensitive',
      icon: 'mdiLockOutline',
      group: 'visibility',
      available: live && has && (unknown || any((asset) => !asset.isLocked)),
    },
    {
      // Unlock: each item goes back exactly where it was. Offered in the Locked view
      // and wherever an unlocked session shows a marked item; a Locked-rule match the Locked view also
      // lists has no lock to remove, so it alone never offers it.
      id: 'unmark-sensitive',
      labelKey: 'frameleaf_bulk_unmark_sensitive',
      icon: 'mdiLockOpenVariantOutline',
      group: 'visibility',
      undoable: true,
      available: !readOnly && has && (locked || live) && (unknown || any((asset) => !!asset.isLocked)),
    },
    {
      id: 'remove-from-album',
      labelKey: 'frameleaf_bulk_remove_from_album',
      icon: 'mdiPlaylistRemove',
      group: 'album',
      undoable: true,
      available: live && has && !!albumId,
    },
    {
      // FL-846 (prototype `move-to-album`): pick one album; the items leave this one and go into it.
      id: 'move-to-album',
      labelKey: 'frameleaf_bulk_move_to_album',
      icon: 'mdiImageMove',
      group: 'album',
      dialog: true,
      undoable: true,
      available: live && has && !!albumId,
    },
    {
      // FL-1936 (prototype `move-earlier`): the selection, gathered, goes one place earlier in the custom order.
      id: 'move-earlier',
      labelKey: count > 1 ? 'frameleaf_album_order_move_earlier_count' : 'frameleaf_album_order_move_earlier',
      labelValues: { count },
      icon: 'mdiArrowLeft',
      group: 'order',
      available: live && resolved && !!albumId && !!context.customOrder?.earlier,
    },
    {
      id: 'move-later',
      labelKey: count > 1 ? 'frameleaf_album_order_move_later_count' : 'frameleaf_album_order_move_later',
      labelValues: { count },
      icon: 'mdiArrowRight',
      group: 'order',
      available: live && resolved && !!albumId && !!context.customOrder?.later,
    },
    {
      id: 'set-album-cover',
      labelKey: 'frameleaf_bulk_set_album_cover',
      icon: 'mdiImageOutline',
      group: 'album',
      // An album cover is never a Locked photo (owner decision, September 22, 2026).
      available: live && resolved && count === 1 && !!albumId && !any((asset) => !!asset.isLocked),
    },
    {
      id: 'remove-from-shared-link',
      labelKey: 'frameleaf_bulk_remove_from_shared_link',
      icon: 'mdiLinkOff',
      group: 'album',
      // The link's own owner may prune it even from a read-only viewer, which is the only
      // mutation that viewer ever offered. The caller passes the id only when they own it.
      available: !trash && !locked && has && !!sharedLinkId,
    },
    {
      id: 'refresh-thumbnails',
      labelKey: 'frameleaf_bulk_refresh_thumbnails',
      icon: 'mdiImageMultipleOutline',
      group: 'jobs',
      available: !readOnly && !locked && has,
    },
    {
      id: 'refresh-metadata',
      labelKey: 'frameleaf_bulk_refresh_metadata',
      icon: 'mdiDatabaseRefreshOutline',
      group: 'jobs',
      available: !readOnly && !locked && has,
    },
    {
      id: 'refresh-faces',
      labelKey: 'frameleaf_bulk_refresh_faces',
      icon: 'mdiFaceRecognition',
      group: 'jobs',
      available: !readOnly && !locked && has,
    },
    {
      id: 'refresh-encoded',
      labelKey: 'frameleaf_bulk_refresh_encoded',
      icon: 'mdiMovieEditOutline',
      group: 'jobs',
      available: !readOnly && !locked && has && (unknown || assets.some((asset) => asset.isVideo)),
    },
    {
      id: 'repair-colourise',
      labelKey: 'frameleaf_bulk_repair_colourise',
      icon: 'mdiImageEditOutline',
      group: 'jobs',
      dialog: true,
      // Photos of the viewer's own; a matching-set snapshot has no list of ids to estimate.
      available:
        !readOnly &&
        !trash &&
        resolved &&
        (unknown || ownedAssets(assets, context.currentUserId).some((asset) => !asset.isVideo)),
    },
    {
      id: 'export-preservation',
      labelKey: 'frameleaf_bulk_export_preservation',
      icon: 'mdiPackageVariantClosed',
      group: 'jobs',
      dialog: true,
      // A resolved selection with at least one item of the viewer's own: a package only ever holds
      // its owner's originals. A matching-set snapshot is preserved as a Search scope instead.
      available: !readOnly && !trash && resolved && (unknown || ownedAssets(assets, context.currentUserId).length > 0),
    },
  ];

  return rows
    .map((row) => ({
      danger: false,
      dialog: false,
      confirm: false,
      undoable: false,
      ...row,
      ...(row.group === 'album' && albumId && { albumId }),
      // A space viewer's matching set never offers more than download and add-to-album, whatever the
      // asset-shaped predicates above decided.
      ...(spaceViewerMatching && !SPACE_VIEWER_MATCHING_ACTIONS.has(row.id) && { available: false }),
    }))
    .sort((left, right) => BULK_ACTION_GROUP_ORDER.indexOf(left.group) - BULK_ACTION_GROUP_ORDER.indexOf(right.group));
};

export const bulkActionById = (actions: BulkAction[]): Partial<Record<BulkActionId, BulkAction>> =>
  Object.fromEntries(actions.map((action) => [action.id, action]));

/** The actions the bar shows as buttons; everything else sits in the More menu. */
export const PRIMARY_BULK_ACTIONS: readonly BulkActionId[] = [
  'add-to-library',
  'favorite',
  'add-to-album',
  'create-shared-link',
  'send-copy',
  'download',
  'delete',
];
export const TRASH_PRIMARY_BULK_ACTIONS: readonly BulkActionId[] = ['restore', 'download', 'delete-permanently'];
export const LOCKED_PRIMARY_BULK_ACTIONS: readonly BulkActionId[] = [
  'unmark-sensitive',
  'add-to-album',
  'download',
  'delete-permanently',
];
export const MENU_BULK_ACTION_GROUPS: readonly BulkActionGroupId[] = [
  'order',
  'organize',
  'visibility',
  'album',
  'jobs',
];

/**
 * The bar's buttons. Favorite collapses to whichever direction applies so a selection that is
 * already favorited offers the removal in the same slot, exactly as the prototype does.
 */
export const primaryBulkActions = (actions: BulkAction[], trash: boolean, locked = false): BulkAction[] => {
  const byId = bulkActionById(actions);
  const order = trash ? TRASH_PRIMARY_BULK_ACTIONS : locked ? LOCKED_PRIMARY_BULK_ACTIONS : PRIMARY_BULK_ACTIONS;
  return order
    .map((id) => {
      if (id === 'favorite' && !byId.favorite?.available && byId.unfavorite?.available) {
        return byId.unfavorite;
      }
      // With trash off the permanent delete takes Delete's slot.
      if (id === 'delete' && !byId.delete?.available) {
        return byId['delete-permanently'];
      }
      return byId[id];
    })
    .filter((action): action is BulkAction => !!action?.available);
};

export type BulkActionMenuGroup = BulkActionGroup & { items: BulkAction[] };

/** The More menu, grouped, without repeating anything already drawn as a button. */
export const menuBulkActions = (actions: BulkAction[], trash: boolean, locked = false): BulkActionMenuGroup[] => {
  const primary = new Set(primaryBulkActions(actions, trash, locked).map((action) => action.id));
  return bulkActionGroups
    .filter((group) => MENU_BULK_ACTION_GROUPS.includes(group.id))
    .map((group) => ({
      ...group,
      items: actions.filter((action) => action.group === group.id && action.available && !primary.has(action.id)),
    }))
    .filter((group) => group.items.length > 0);
};

/**
 * What a right-click on photos offers after the bar's buttons (approved design, 2026-11-04,
 * PhotoMenu.jsx): the edits, Lock or Unlock, Archive, Stack and the album's own commands, for one
 * photo or the whole selection. The rest (Live Photo links, refresh jobs, export) stays under More.
 */
export const CONTEXT_BULK_ACTIONS: readonly BulkActionId[] = [
  'tag',
  'change-date',
  'change-location',
  'change-description',
  'mark-sensitive',
  'unmark-sensitive',
  'archive',
  'unarchive',
  'stack',
  'set-album-cover',
  'move-to-album',
  'move-earlier',
  'move-later',
  'remove-from-album',
];

/** The right-click menu: the bar's buttons (without "Send a copy…"), then the above, with Delete last. */
export const contextBulkActions = (actions: BulkAction[], trash: boolean, locked = false): BulkAction[] => {
  const primary = primaryBulkActions(actions, trash, locked).filter((action) => action.id !== 'send-copy');
  const shown = new Set(primary.map((action) => action.id));
  const byId = bulkActionById(actions);
  const extra = CONTEXT_BULK_ACTIONS.map((id) => byId[id]).filter(
    (action): action is BulkAction => !!action?.available && !shown.has(action.id),
  );
  return [...primary.filter((action) => !action.danger), ...extra, ...primary.filter((action) => action.danger)];
};

/** The name of a bulk action as the page shows it (`add-to-album` → `frameleaf_bulk_add_to_album`). */
export const bulkActionTitleKey = (action: string): Translations =>
  // FL-2144: "Edit title and credits" keeps its menu label, which has no `frameleaf_bulk_` key.
  action === 'change-credits'
    ? 'frameleaf_metadata_bulk'
    : (`frameleaf_bulk_${action.replaceAll('-', '_')}` as Translations);
