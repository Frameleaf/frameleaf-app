import {
  addAssetsToAlbum,
  applyDateFix,
  undoDateFix,
  AssetJobName,
  AssetVisibility,
  createBulkMediaOperation,
  createSharedLink,
  createStack,
  deleteAssets,
  deleteStacks,
  LibraryScope,
  lockAssets,
  MediaOperationBulkAction,
  moveAlbumAssets,
  MediaOperationItemStatus,
  MediaOperationStatus,
  relinkLivePhotos,
  removeAssetFromAlbum,
  removeSharedLinkAssets,
  restoreAssets,
  runAssetJobs,
  searchAssetStatistics,
  searchAssets,
  searchSmart,
  SharedLinkType,
  unlockAssets,
  tagAssets,
  untagAssets,
  updateAlbumInfo,
  updateAsset,
  updateAssets,
  upsertTags,
  BulkIdErrorReason,
  type BulkIdResponseDto,
  type DateDetail,
  type MediaOperationBulkPayloadDto,
  type MediaOperationDetailDto,
  type MediaOperationDto,
  type MetadataSearchDto,
  type SearchFilter,
  type SearchResponseDto,
  type SmartSearchDto,
} from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import type { Translations } from 'svelte-i18n';
import { page } from '$app/state';
import {
  discoveryTextField,
  textFieldCondition,
  toServerFilter,
  withSearchDefaults,
  withSpaceScope,
} from '$lib/components/discovery/query';
import { toSdkDateAccuracy, type DateAccuracy } from '$lib/frameleaf/approximate-date';
import type { BulkActionId } from '$lib/frameleaf/bulk-actions';
import type { LibraryViewState } from '$lib/frameleaf/library-session';
import { handledLockedKeyError } from '$lib/frameleaf/locked-key-prompt';
import { keptInBoards, trashScope } from '$lib/frameleaf/search-context';
import { invalidateTags } from '$lib/frameleaf/tag-store';
import { getServerErrorMessage } from '$lib/utils/handle-error';

/**
 * Execution of the Frameleaf selection bar's bulk actions (FL-32).
 *
 * Every action here binds to an endpoint that already exists and is access checked on the server:
 * nothing in this module invents a route. Three rules from the September 22, 2026 revision and the
 * story's acceptance criteria shape it:
 *
 * - Partial failures report per item. Endpoints that answer per id (album membership, shared link
 *   membership) are mapped straight through; for the id-list endpoints a failing chunk is retried
 *   one item at a time so the report names the items that actually failed rather than the batch.
 * - A "select everything matching" selection is scope-bound. The matching set is resolved from the
 *   view state frozen at submit, so a later filter edit cannot change a running operation.
 * - Long operations run in the background with progress and cancellation. Cancellation stops
 *   between batches; work already acknowledged by the server is reported as done, never undone
 *   implicitly.
 *
 * Marking sensitive is metadata only. It never moves an asset and never touches album membership,
 * and it does not use the upstream move-to-Locked visibility action.
 */

/** Ids sent per request to the list endpoints. */
export const BULK_CHUNK_SIZE = 500;
/** Parallel requests for the endpoints that only take one asset at a time. */
export const BULK_ITEM_CONCURRENCY = 5;
/** Results per page while resolving a matching set. */
export const SNAPSHOT_PAGE_SIZE = 250;
/** Upper bound on a resolved matching set, so a runaway scope cannot exhaust the client. */
export const SNAPSHOT_MAX_ITEMS = 50_000;

export type BulkOutcomeStatus = 'ok' | 'skipped' | 'failed';

export type BulkOutcome = {
  id: string;
  status: BulkOutcomeStatus;
  /** i18n key describing why an item was skipped or failed. */
  reasonKey?: Translations;
  /** The server's message, kept for the details list. */
  message?: string;
};

export type BulkUndo = {
  action: BulkActionId;
  ids: string[];
  payload?: BulkPayload;
};

export type BulkResult = {
  action: BulkActionId;
  requested: number;
  outcomes: BulkOutcome[];
  succeeded: string[];
  failed: BulkOutcome[];
  skipped: BulkOutcome[];
  /** True when the caller cancelled before every item was attempted. */
  cancelled: boolean;
  /** Present when the action can be reversed; trash reverses through restore. */
  undo?: BulkUndo;
  /** FL-1986: of a trash asked from Photos, the items that left Photos and stay in Boards. */
  keptInBoards?: string[];
};

export type BulkPayload = {
  albumId?: string;
  /** Add to several albums at once; `albumId` is then the first of them. */
  albumIds?: string[];
  /** The names of `albumIds`, so a partial failure can say which albums it was. */
  albumNames?: Record<string, string>;
  /** For the undo of a several-album add: per album, only the items it newly received. */
  addedByAlbum?: Record<string, string[]>;
  /** FL-846 Move to album: the items leave `albumId` and go into this album. */
  targetAlbumId?: string;
  /**
   * For the undo of a move: items that were in the target before the move. They go back to `targetAlbumId`
   * (the album they left) and stay where they are, instead of leaving it.
   */
  alreadyInSource?: string[];
  /** FL-1986: for the undo of a trash, the items that only left Photos; they go back into Photos. */
  keptInBoards?: string[];
  sharedLinkId?: string;
  tagIds?: string[];
  newTagNames?: string[];
  /** For the undo of a tag: per tag, only the items it was newly added to (FL-529). */
  untagIdsByTag?: Record<string, string[]>;
  /** 'set' writes the same instant to every item; 'shift' moves each item by `minutes`. */
  dateMode?: 'set' | 'shift';
  /**
   * FL-936: date the items to a year or a decade (`year` is that year, or any year of the decade). It runs as one
   * Date & Time Doctor fix, the path with an undo; `undoDateFixId` is that undo.
   */
  dateAccuracy?: DateAccuracy;
  year?: number;
  /** FL-1814: with a `year` accuracy, a month (`month` is 1–12) or "around" that year. */
  dateDetail?: 'month' | 'about';
  month?: number;
  undoDateFixId?: string;
  dateTimeOriginal?: string;
  timeZone?: string;
  /**
   * "Keep each item's time zone" (prototype `ChangeDateDialog`, FL-32): `dateTimeOriginal` is a wall
   * time without an offset, and each item is set to that wall time in its own zone: its IANA zone
   * where known (`timeZoneById`, the offset then read for the new date), else its current UTC offset.
   * Only possible for loaded items, whose offsets are known; such a run stays in the browser.
   */
  offsetMinutesById?: Record<string, number>;
  /** Each item's IANA zone, where its metadata names one (FL-32 review N3). */
  timeZoneById?: Record<string, string>;
  minutes?: number;
  description?: string;
  credits?: Partial<Record<'title' | 'artist' | 'copyright', string | null>>;
  latitude?: number;
  longitude?: number;
  /** FL-51: remove the location instead of setting one (the geolocation utility's "Remove location"). */
  clearLocation?: boolean;
  primaryId?: string;
  stackIds?: string[];
  photoId?: string;
  videoId?: string;
  fileName?: string;
  force?: boolean;
  /** Still + video pairs for a batch Live Photo relink (FL-70). */
  pairs?: { photoId: string; videoId: string }[];
};

export type BulkProgress = {
  /** Items the server has answered for. */
  processed: number;
  /** Items in the operation, or null while a matching set is still being resolved. */
  total: number | null;
  phase: 'resolving' | 'running';
};

export type BulkRunContext = {
  /** The authenticated user. Assets owned by anyone else are skipped, never attempted. */
  currentUserId?: string;
  /** Owners of the selected assets, when the caller has them loaded. */
  ownerById?: Record<string, string>;
  /**
   * What each loaded item had before the action (FL-529). Undo reverses favorite and archive only on
   * items known to have changed; an item missing here is never touched by the undo.
   */
  stateById?: Record<string, { isFavorite?: boolean; isArchived?: boolean; isLocked?: boolean }>;
  /** The view the action runs from, for what leaves it afterwards (FL-34). */
  view?: BulkView;
};

/**
 * The view a bulk action runs from (FL-34), as far as Locked items go: whether it is the Locked view,
 * and whether it reveals the owner's marked and detected items to an unlocked session (the main
 * timeline, `revealsLocks`).
 */
export type BulkView = {
  isLocked: boolean;
  revealsLocks: boolean;
  /**
   * The visibility the view lists, when it lists only one (T-17): archiving takes an item out of a
   * Timeline view and unarchiving out of the Archive view, as the template's library scope does
   * (`App.jsx`: the library leaves `visibility === "archive"` out, Archive shows only those).
   */
  visibility?: AssetVisibility;
};

export type BulkRunOptions = {
  payload?: BulkPayload;
  context?: BulkRunContext;
  signal?: AbortSignal;
  onProgress?: (progress: BulkProgress) => void;
  gateway?: BulkGateway;
};

/**
 * The endpoints this module is allowed to call. Injecting them keeps the unit tests honest about
 * which endpoint each action uses and makes an unbound action a compile error rather than a stub.
 */
export type BulkGateway = {
  updateAssets: typeof updateAssets;
  updateAsset: typeof updateAsset;
  /** Lock and Unlock (FL-34). */
  lockAssets: typeof lockAssets;
  unlockAssets: typeof unlockAssets;
  addAssetsToAlbum: typeof addAssetsToAlbum;
  removeAssetFromAlbum: typeof removeAssetFromAlbum;
  /** FL-846: out of one album and into another in one transaction. */
  moveAlbumAssets: typeof moveAlbumAssets;
  updateAlbumInfo: typeof updateAlbumInfo;
  deleteAssets: typeof deleteAssets;
  restoreAssets: typeof restoreAssets;
  createStack: typeof createStack;
  deleteStacks: typeof deleteStacks;
  tagAssets: typeof tagAssets;
  untagAssets: typeof untagAssets;
  upsertTags: typeof upsertTags;
  runAssetJobs: typeof runAssetJobs;
  /** The Live Photo relink endpoint, shared by the immediate and durable paths (FL-70). */
  relinkLivePhotos: typeof relinkLivePhotos;
  createSharedLink: typeof createSharedLink;
  removeSharedLinkAssets: typeof removeSharedLinkAssets;
  searchAssets: typeof searchAssets;
  searchSmart: typeof searchSmart;
  searchAssetStatistics: typeof searchAssetStatistics;
  /** Queues a durable server-side bulk operation (FL-32). */
  createBulkMediaOperation: typeof createBulkMediaOperation;
  /** FL-943: the Date & Time Doctor's fix (FL-930), one batch its owner can undo for 30 days. */
  applyDateFix: typeof applyDateFix;
  undoDateFix: typeof undoDateFix;
  /** The web client's archive download flow, which already handles splitting and the manager. */
  downloadArchive: (fileName: string, options: { assetIds: string[] }) => Promise<unknown>;
};

/** The production bindings. `downloadArchive` is injected by the caller to avoid a cyclic import. */
export const createBulkGateway = (downloadArchive: BulkGateway['downloadArchive']): BulkGateway => ({
  updateAssets,
  updateAsset,
  lockAssets,
  unlockAssets,
  addAssetsToAlbum,
  removeAssetFromAlbum,
  moveAlbumAssets,
  updateAlbumInfo,
  deleteAssets,
  restoreAssets,
  createStack,
  deleteStacks,
  tagAssets,
  untagAssets,
  upsertTags,
  runAssetJobs,
  relinkLivePhotos,
  createSharedLink,
  removeSharedLinkAssets,
  searchAssets,
  searchSmart,
  searchAssetStatistics,
  createBulkMediaOperation,
  applyDateFix,
  undoDateFix,
  downloadArchive,
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const distinct = (ids: readonly string[]): string[] => [...new Set(ids.filter((id) => typeof id === 'string' && id))];

export const chunk = <T>(items: readonly T[], size = BULK_CHUNK_SIZE): T[][] => {
  const width = Number.isSafeInteger(size) && size > 0 ? size : BULK_CHUNK_SIZE;
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += width) {
    result.push(items.slice(index, index + width));
  }
  return result;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';

/** The reason key for a per-id error code the server returned (`not-found` → `..._not_found`). */
const serverReasonKey = (code: string | null | undefined): Translations =>
  `frameleaf_bulk_reason_${(code ?? 'failed').replaceAll('-', '_')}` as Translations;

const ok = (id: string): BulkOutcome => ({ id, status: 'ok' });
const failed = (id: string, error: unknown): BulkOutcome => ({
  id,
  status: 'failed',
  reasonKey: 'frameleaf_bulk_reason_failed',
  message: errorMessage(error),
});
/** Why the server refused a stack, for the codes a person can act on. */
const STACK_REFUSALS: Partial<Record<string, Translations>> = {
  edit_family_too_large: 'frameleaf_bulk_reason_stack_too_large',
  edit_family_unstable: 'frameleaf_bulk_reason_stack_changed',
  edit_evidence_unavailable: 'frameleaf_bulk_reason_stack_changed',
  edit_manual_stack_conflict: 'frameleaf_bulk_reason_stack_changed',
};
const stackFailed = (id: string, error: unknown): BulkOutcome => {
  const message = getServerErrorMessage(error) ?? errorMessage(error);
  return { ...failed(id, error), message, reasonKey: STACK_REFUSALS[message] ?? 'frameleaf_bulk_reason_failed' };
};
const skipped = (id: string, reasonKey: Translations): BulkOutcome => ({ id, status: 'skipped', reasonKey });

const isOutcomeList = (value: unknown): value is BulkOutcome[] =>
  Array.isArray(value) && value.every((item) => !!item && typeof item === 'object' && 'status' in item);

/** Map an endpoint that answers per id straight onto outcomes. */
const fromBulkIdResponses = (responses: readonly BulkIdResponseDto[]): BulkOutcome[] =>
  responses.map((response) =>
    response.success
      ? ok(response.id)
      : {
          id: response.id,
          status: 'failed' as const,
          reasonKey: serverReasonKey(response.error),
          message: response.errorMessage,
        },
  );

/** `stateById` for the loaded items among `ids` (FL-529). */
export const bulkStateById = (
  ids: readonly string[],
  find: (id: string) => { isFavorite: boolean; visibility: AssetVisibility } | null | undefined,
): NonNullable<BulkRunContext['stateById']> =>
  Object.fromEntries(
    ids.flatMap((id) => {
      const asset = find(id);
      return asset
        ? [
            [
              id,
              {
                isFavorite: asset.isFavorite,
                isArchived: asset.visibility === AssetVisibility.Archive,
                isLocked: asset.visibility === AssetVisibility.Locked,
              },
            ],
          ]
        : [];
    }),
  );

/** An undo over the items that really changed, or none when nothing did (FL-529). */
const changedUndo = (action: BulkActionId, succeeded: string[], changed: (id: string) => boolean) => {
  const ids = succeeded.filter((id) => changed(id));
  return ids.length > 0 ? { action, ids } : undefined;
};

const summarize = (
  action: BulkActionId,
  requested: number,
  outcomes: BulkOutcome[],
  cancelled: boolean,
): BulkResult => ({
  action,
  requested,
  outcomes,
  succeeded: outcomes.filter((outcome) => outcome.status === 'ok').map((outcome) => outcome.id),
  failed: outcomes.filter((outcome) => outcome.status === 'failed'),
  skipped: outcomes.filter((outcome) => outcome.status === 'skipped'),
  cancelled,
});

type Runner = {
  ids: string[];
  signal?: AbortSignal;
  onProgress?: (processed: number) => void;
};

/**
 * Send ids in batches. A batch that fails as a whole is retried one item at a time so the report
 * names the items that actually failed; every endpoint used here is idempotent for that retry.
 */
const runInChunks = async (
  { ids, signal, onProgress }: Runner,
  send: (batch: string[]) => Promise<unknown>,
  size = BULK_CHUNK_SIZE,
): Promise<{ outcomes: BulkOutcome[]; cancelled: boolean }> => {
  const outcomes: BulkOutcome[] = [];
  let processed = 0;
  for (const batch of chunk(ids, size)) {
    if (signal?.aborted) {
      return { outcomes, cancelled: true };
    }
    try {
      const answered = await send(batch);
      outcomes.push(...(isOutcomeList(answered) ? answered : batch.map((id) => ok(id))));
    } catch (error) {
      if (signal?.aborted) {
        return { outcomes, cancelled: true };
      }
      if (batch.length === 1) {
        outcomes.push(failed(batch[0], error));
      } else {
        // Isolate the failures rather than condemning the whole batch.
        for (const id of batch) {
          if (signal?.aborted) {
            return { outcomes, cancelled: true };
          }
          try {
            const answered = await send([id]);
            outcomes.push(...(isOutcomeList(answered) ? answered : [ok(id)]));
          } catch (itemError) {
            outcomes.push(failed(id, itemError));
          }
          processed += 1;
          onProgress?.(processed);
        }
        continue;
      }
    }
    processed += batch.length;
    onProgress?.(processed);
  }
  return { outcomes, cancelled: !!signal?.aborted };
};

/** Endpoints that take a single asset. Bounded concurrency, as the production NSFW action does. */
const runPerItem = async (
  { ids, signal, onProgress }: Runner,
  send: (id: string) => Promise<void>,
  concurrency = BULK_ITEM_CONCURRENCY,
): Promise<{ outcomes: BulkOutcome[]; cancelled: boolean }> => {
  const outcomes: BulkOutcome[] = [];
  let cursor = 0;
  let processed = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      if (signal?.aborted) {
        return;
      }
      const id = ids[cursor++];
      try {
        await send(id);
        outcomes.push(ok(id));
      } catch (error) {
        outcomes.push(signal?.aborted ? skipped(id, 'frameleaf_bulk_reason_cancelled') : failed(id, error));
      }
      processed += 1;
      onProgress?.(processed);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, () => worker()));
  return { outcomes, cancelled: !!signal?.aborted };
};

/* -------------------------------------------------------------------------- */
/* Scope-bound matching sets                                                   */
/* -------------------------------------------------------------------------- */

export type SnapshotSearch =
  | { kind: 'metadata'; dto: MetadataSearchDto }
  | { kind: 'smart'; dto: SmartSearchDto }
  | { kind: 'unsupported'; reasonKey: Translations };

/**
 * Turn the frozen view state into a search the server can answer. The scope is applied on top of
 * the query's own filter, so an album scope stays an album scope even if the filter says nothing
 * about albums. A scope or query the search API cannot express is refused rather than widened:
 * running a bulk operation over a larger set than the user saw is the failure this story exists to
 * prevent.
 */
export const snapshotSearch = (state: LibraryViewState): SnapshotSearch => {
  // FL-48: the same query-to-request translation the search page uses — calendar-day bounds become
  // the datetimes the server accepts — so a matching set is exactly the set the view showed.
  let filter: SearchFilter = toServerFilter(state.query.filter ?? {});
  const unsupported: SnapshotSearch = { kind: 'unsupported', reasonKey: 'frameleaf_bulk_reason_scope_unsupported' };
  // FL-1804: the page scopes a snapshot can carry (`matchingScope`). Each is required on top of the
  // query's own condition on the same field, never instead of it.
  if (state.scope.kind === 'tag' || state.scope.kind === 'pet') {
    if (!state.scope.id) {
      return unsupported;
    }
    const field = state.scope.kind === 'tag' ? 'tagIds' : 'petIds';
    const ids = filter[field];
    filter[field] = ids
      ? { ...ids, all: [...new Set([...(ids.all ?? []), state.scope.id])] }
      : { any: [state.scope.id] };
  } else if (state.scope.kind === 'archive') {
    // The archive page shows archived items only; a query that names another visibility is not it.
    if (filter.visibility) {
      return unsupported;
    }
    filter.visibility = { eq: AssetVisibility.Archive };
  }
  if ((state.scope.kind === 'album' || state.scope.kind === 'space') && state.scope.id && !filter.visibility) {
    // An album or space page shows its archived members too; the search default alone (timeline
    // only) would leave them out of the matching set.
    filter.visibility = { in: [AssetVisibility.Timeline, AssetVisibility.Archive] };
  }
  if (state.scope.kind === 'album') {
    if (!state.scope.id) {
      return unsupported;
    }
    // The scope is required on top of any album condition the query already has, never instead of it.
    const albums = filter.albumIds;
    filter.albumIds = albums
      ? { ...albums, all: [...new Set([...(albums.all ?? []), state.scope.id])] }
      : { any: [state.scope.id] };
  }
  if (state.scope.kind === 'space' && !state.scope.id) {
    return { kind: 'unsupported', reasonKey: 'frameleaf_bulk_reason_scope_unsupported' };
  }
  // FL-48 map/space follow-ups: a shared space is an album of kind `space` (`withSpaceScope`), so a
  // matching set is resolved for it exactly as an album scope is, on top of any album condition the
  // query already has. `resolveMatchingIds`/`countMatching` call the authenticated search endpoints,
  // which apply the caller's own album access, so a viewer's matching set is never wider than what
  // the space already shows them; the caller is the one that restricts which actions a viewer may
  // run over it (`bulk-actions.ts`'s `spaceViewerMatching`).
  const spaceId = state.scope.kind === 'space' ? state.scope.id : state.query.spaceId;
  if (spaceId) {
    filter = withSpaceScope(filter, spaceId);
  }
  // Locked browsing depends on an elevated session and its own visibility handling; a matching set
  // is never guessed for it.
  const namesLocked = (visibility: SearchFilter['visibility']) =>
    !!visibility &&
    [visibility.eq, visibility.ne, ...(visibility.in ?? []), ...(visibility.notIn ?? [])].includes(
      AssetVisibility.Locked,
    );
  if (namesLocked(filter.visibility) || filter.or?.some((branch) => namesLocked(branch.visibility))) {
    return { kind: 'unsupported', reasonKey: 'frameleaf_bulk_reason_scope_unsupported' };
  }
  const text = state.query.text?.trim() ?? '';
  if (text && state.query.mode !== 'smart') {
    // FL-48: the query names the field its text searches, so the text becomes that field's condition,
    // exactly as the search page sends it. A field the filter already constrains cannot take a second
    // condition without changing the matching set, so that one case is still refused.
    const field = discoveryTextField(state.query);
    if (filter[field] !== undefined) {
      return { kind: 'unsupported', reasonKey: 'frameleaf_bulk_reason_text_query_unsupported' };
    }
    filter = { ...filter, [field]: textFieldCondition(field, text) } as SearchFilter;
  }
  // A structured search's own default is everything that is not locked, the trash included, which is
  // wider than a library view shows. A view that wants archived or trashed items says so in its
  // filter (the trash destination filters on `trashedAt`); this adds the timeline and no-trash
  // defaults only where it does not. The deprecated `withDeleted` cannot ride beside a filter.
  filter = withSearchDefaults(filter);
  const enrichment = state.query.imageEnrichment ? { imageEnrichment: state.query.imageEnrichment } : {};
  const smartText = state.query.mode === 'smart' ? text : '';
  // A similar-photo reference makes it a smart search whatever the mode, as it does on the search page.
  if (smartText || state.query.queryAssetId) {
    return {
      kind: 'smart',
      dto: {
        ...(smartText && { query: smartText }),
        ...(state.query.queryAssetId && { queryAssetId: state.query.queryAssetId }),
        filter,
        size: SNAPSHOT_PAGE_SIZE,
        ...enrichment,
      },
    };
  }
  return { kind: 'metadata', dto: { filter, size: SNAPSHOT_PAGE_SIZE, ...enrichment } };
};

/**
 * FL-1804: the scope a page's own timeline request stands for, when the structured search can return
 * exactly the items that page shows; null when it cannot, and Select all then selects what is loaded.
 *
 * Only these requests qualify (checked against the server's timeline and search queries):
 *  - an album: `{ albumId, order }`, unless it was made from a folder: its page hides RAW files and other versions,
 *    which the search returns, so it asks for `selectAll="shown"` and never gets here;
 *  - a tag with its child tags: `{ visibility: timeline, tagId }`;
 *  - a pet: `{ visibility: timeline, petId }`;
 *  - the archive: `{ visibility: archive }`.
 * Anything else is refused rather than approximated. A person page also shows other people's photos
 * from shared albums, which the search does not; a request with `withStacked` shows one item per
 * stack where the search returns every member; "this tag only" and Best photos have no filter.
 */
export const matchingScope = (options: Record<string, unknown> | undefined): LibraryViewState['scope'] | null => {
  const entries = Object.entries(options ?? {}).filter(([, value]) => value !== undefined);
  const only = (...keys: string[]) => entries.every(([key]) => keys.includes(key));
  const { albumId, tagId, petId, visibility } = Object.fromEntries(entries);
  if (typeof albumId === 'string' && albumId) {
    return only('albumId', 'order') ? { kind: 'album', id: albumId } : null;
  }
  if (visibility === AssetVisibility.Archive) {
    return only('visibility') ? { kind: 'archive' } : null;
  }
  if (visibility !== AssetVisibility.Timeline) {
    return null;
  }
  if (typeof tagId === 'string' && tagId) {
    return only('visibility', 'tagId') ? { kind: 'tag', id: tagId } : null;
  }
  if (typeof petId === 'string' && petId) {
    return only('visibility', 'petId') ? { kind: 'pet', id: petId } : null;
  }
  return null;
};

/** The count the "Select all n" control offers, taken from the same frozen state. */
export const countMatching = async (
  state: LibraryViewState,
  gateway: Pick<BulkGateway, 'searchAssetStatistics'>,
): Promise<number | null> => {
  const search = snapshotSearch(state);
  if (search.kind !== 'metadata') {
    // Statistics take a metadata search only. A smart query and an unsupported scope report their
    // total with the first page of results instead, or not at all.
    return null;
  }
  const { total } = await gateway.searchAssetStatistics({
    statisticsSearchDto: {
      filter: search.dto.filter,
      ...(search.dto.imageEnrichment && { imageEnrichment: search.dto.imageEnrichment }),
    },
  });
  return total;
};

/**
 * FL-1804: scopes that are a page of their own. Select all there used to load and act on every
 * item, so their matching set is never cut short; the jobs it becomes are split downstream.
 */
const PAGE_SCOPES: ReadonlySet<string> = new Set(['album', 'tag', 'pet', 'archive']);

export type ResolvedSnapshot = {
  ids: string[];
  /** The total the server reported for the frozen state. */
  total: number | null;
  /** True when the matching set was larger than `SNAPSHOT_MAX_ITEMS` and was cut short. */
  truncated: boolean;
  cancelled: boolean;
};

/**
 * Page through the frozen state and collect the matching ids. The search endpoints are the
 * authenticated ones, so the result never crosses an ownership boundary the user cannot see; the
 * per-item permission check still happens again when the action runs.
 */
export const resolveMatchingIds = async (
  state: LibraryViewState,
  {
    gateway,
    signal,
    onProgress,
    limit = PAGE_SCOPES.has(state.scope.kind) ? Infinity : SNAPSHOT_MAX_ITEMS,
  }: {
    gateway: Pick<BulkGateway, 'searchAssets' | 'searchSmart'>;
    signal?: AbortSignal;
    onProgress?: (found: number, total: number | null) => void;
    limit?: number;
  },
): Promise<ResolvedSnapshot> => {
  const search = snapshotSearch(state);
  if (search.kind === 'unsupported') {
    throw new Error(search.reasonKey);
  }
  const found = new Set<string>();
  let total: number | null = null;
  // FL-48: a structured search pages by cursor. The server refuses the deprecated `page` next to a
  // `filter`, and every snapshot search carries one.
  let cursor: string | null = null;
  do {
    if (signal?.aborted) {
      return { ids: [...found], total, truncated: false, cancelled: true };
    }
    const page: { cursor: string } | undefined = cursor ? { cursor } : undefined;
    const { assets }: SearchResponseDto =
      search.kind === 'smart'
        ? await gateway.searchSmart({ smartSearchDto: search.dto })
        : await gateway.searchAssets({ metadataSearchDto: { ...search.dto, ...page } });
    total = typeof assets.total === 'number' ? assets.total : total;
    for (const asset of assets.items) {
      if (found.size >= limit) {
        return { ids: [...found], total, truncated: true, cancelled: false };
      }
      found.add(asset.id);
    }
    onProgress?.(found.size, total);
    if (search.kind === 'smart') {
      // A ranked smart search answers one page and has no cursor yet; a full page may hold back
      // more matches, which is said rather than hidden.
      return {
        ids: [...found],
        total,
        truncated: assets.items.length >= (search.dto.size ?? SNAPSHOT_PAGE_SIZE),
        cancelled: false,
      };
    }
    cursor = assets.nextCursor ?? null;
  } while (cursor);
  return { ids: [...found], total, truncated: false, cancelled: false };
};

/* -------------------------------------------------------------------------- */
/* Actions                                                                     */
/* -------------------------------------------------------------------------- */

const requirePayload = <K extends keyof BulkPayload>(
  payload: BulkPayload | undefined,
  key: K,
): NonNullable<BulkPayload[K]> => {
  const value = payload?.[key];
  if ((value ?? '') === '') {
    throw new Error(`Missing ${key} for this action`);
  }
  return value as NonNullable<BulkPayload[K]>;
};

const severalAlbums = (payload?: BulkPayload) => (payload?.albumIds?.length ?? 0) > 1;

/** Tag names the user typed are created first, then every id is applied in one call. */
const resolveTagIds = async (payload: BulkPayload | undefined, gateway: BulkGateway): Promise<string[]> => {
  const existing = payload?.tagIds ?? [];
  const names = (payload?.newTagNames ?? []).map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) {
    return distinct(existing);
  }
  const created = await gateway.upsertTags({ tagUpsertDto: { tags: names } });
  invalidateTags();
  return distinct([...existing, ...created.map((tag) => tag.id)]);
};

/**
 * Run one bulk action over an explicit id list.
 *
 * Every branch below names the endpoint it uses. Items owned by someone else are skipped before
 * anything is sent; the server checks again per item and its answer wins.
 */
export const runBulkAction = async (
  action: BulkActionId,
  requestedIds: readonly string[],
  { payload, context, signal, onProgress, gateway }: BulkRunOptions & { gateway: BulkGateway },
): Promise<BulkResult> => {
  const all = distinct(requestedIds);
  const outcomes: BulkOutcome[] = [];
  const ids: string[] = [];
  for (const id of all) {
    const owner = context?.ownerById?.[id];
    if (context?.currentUserId && owner && owner !== context.currentUserId && action !== 'download') {
      outcomes.push(skipped(id, 'frameleaf_bulk_reason_not_owner'));
      continue;
    }
    ids.push(id);
  }
  if (ids.length === 0) {
    return summarize(action, all.length, outcomes, false);
  }
  const report = (processed: number) => onProgress?.({ processed, total: all.length, phase: 'running' });
  const runner: Runner = { ids, signal, onProgress: report };

  const finish = (
    result: { outcomes: BulkOutcome[]; cancelled: boolean },
    undo?: (succeeded: string[]) => BulkUndo | undefined,
  ): BulkResult => {
    const merged = summarize(action, all.length, [...outcomes, ...result.outcomes], result.cancelled);
    const entry = merged.succeeded.length > 0 ? undo?.(merged.succeeded) : undefined;
    return entry ? { ...merged, undo: entry } : merged;
  };

  switch (action) {
    /* PUT /assets — the bulk update endpoint. */
    case 'favorite':
    case 'unfavorite': {
      const isFavorite = action === 'favorite';
      return finish(
        await runInChunks(runner, (batch) => gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, isFavorite } })),
        (succeeded) =>
          changedUndo(isFavorite ? 'unfavorite' : 'favorite', succeeded, (id) => {
            const before = context?.stateById?.[id]?.isFavorite;
            return before !== undefined && before !== isFavorite;
          }),
      );
    }
    case 'archive':
    case 'unarchive': {
      const visibility = action === 'archive' ? AssetVisibility.Archive : AssetVisibility.Timeline;
      return finish(
        await runInChunks(runner, (batch) => gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, visibility } })),
        (succeeded) =>
          changedUndo(action === 'archive' ? 'unarchive' : 'archive', succeeded, (id) => {
            const before = context?.stateById?.[id]?.isArchived;
            return before !== undefined && before !== (action === 'archive');
          }),
      );
    }
    /*
     * POST /date-doctor/apply (FL-930), once for the whole selection: one fix is one row in the Date & Time
     * Doctor's Recent fixes, with one Undo. A zone keeps each photo's clock time; a shift moves the moment.
     */
    case 'fix-dates': {
      if (signal?.aborted) {
        return finish({ outcomes: [], cancelled: true });
      }
      const dateDoctorFixDto = payload?.timeZone
        ? { assetIds: ids, timeZone: payload.timeZone, keepWallTime: true }
        : { assetIds: ids, shiftMinutes: Number(requirePayload(payload, 'minutes')) };
      try {
        // the server leaves a photo as it is when it already has that time or its date changed meanwhile
        const { skipped: left } = await gateway.applyDateFix({ dateDoctorFixDto });
        const unchanged = new Set(left);
        return finish({
          outcomes: ids.map((id) => (unchanged.has(id) ? skipped(id, 'frameleaf_bulk_reason_date_unchanged') : ok(id))),
          cancelled: false,
        });
      } catch (error) {
        return finish({ outcomes: ids.map((id) => failed(id, error)), cancelled: false });
      }
    }
    case 'change-date': {
      if (payload?.undoDateFixId) {
        try {
          await gateway.undoDateFix({ id: payload.undoDateFixId });
          return finish({ outcomes: ids.map((id) => ok(id)), cancelled: false });
        } catch (error) {
          return finish({ outcomes: ids.map((id) => failed(id, error)), cancelled: false });
        }
      }
      // FL-936: one Doctor batch for the whole selection, so one Undo puts every date and accuracy back
      if (payload?.dateAccuracy) {
        if (signal?.aborted) {
          return finish({ outcomes: [], cancelled: true });
        }
        const year = Number(requirePayload(payload, 'year'));
        try {
          const { batch, skipped: left } = await gateway.applyDateFix({
            dateDoctorFixDto: {
              assetIds: ids,
              dateAccuracy: toSdkDateAccuracy(payload.dateAccuracy),
              year,
              ...(payload.dateDetail && { dateDetail: payload.dateDetail as DateDetail }),
              ...(payload.month && { month: payload.month }),
            },
          });
          const unchanged = new Set(left);
          return finish(
            {
              outcomes: ids.map((id) =>
                unchanged.has(id) ? skipped(id, 'frameleaf_bulk_reason_date_unchanged') : ok(id),
              ),
              cancelled: false,
            },
            (succeeded) => ({ action: 'change-date', ids: succeeded, payload: { undoDateFixId: batch.id } }),
          );
        } catch (error) {
          return finish({ outcomes: ids.map((id) => failed(id, error)), cancelled: false });
        }
      }
      const mode = payload?.dateMode ?? 'set';
      const offsets = payload?.offsetMinutesById;
      if (mode === 'set' && offsets) {
        const wall = requirePayload(payload, 'dateTimeOriginal');
        return finish(
          await runInChunks(runner, async (batch) => {
            // One update per offset: every item keeps its own zone and gets the same wall time. An
            // item whose offset is not known is reported, never guessed.
            const outcomes: BulkOutcome[] = batch
              .filter((id) => !Number.isFinite(offsets[id]) && payload?.timeZoneById?.[id] === undefined)
              .map((id) => failed(id, new Error('unknown time zone')));
            for (const [zone, ids] of groupByZone(batch, offsets, payload?.timeZoneById ?? {})) {
              const dateTimeOriginal =
                typeof zone === 'string'
                  ? DateTime.fromISO(wall, { zone }).toISO({ suppressMilliseconds: true })
                  : `${wallTimeWithSeconds(wall)}${formatIsoOffset(zone)}`;
              if (!dateTimeOriginal) {
                outcomes.push(...ids.map((id) => failed(id, new Error('invalid date in time zone'))));
                continue;
              }
              await gateway.updateAssets({
                assetBulkUpdateDto: { ids, dateTimeOriginal, ...(typeof zone === 'string' && { timeZone: zone }) },
              });
              outcomes.push(...ids.map((id) => ok(id)));
            }
            return outcomes;
          }),
        );
      }
      const dto =
        mode === 'shift'
          ? { dateTimeRelative: Number(requirePayload(payload, 'minutes')) }
          : {
              dateTimeOriginal: requirePayload(payload, 'dateTimeOriginal'),
              ...(payload?.timeZone && { timeZone: payload.timeZone }),
            };
      return finish(
        await runInChunks(runner, (batch) => gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, ...dto } })),
      );
    }
    case 'change-description': {
      const description = payload?.description ?? '';
      return finish(
        await runInChunks(runner, (batch) => gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, description } })),
      );
    }
    case 'change-credits': {
      const credits = requirePayload(payload, 'credits');
      return finish(
        await runInChunks(runner, (batch) => gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, ...credits } })),
      );
    }
    case 'change-location': {
      if (payload?.clearLocation) {
        return finish(
          await runInChunks(runner, (batch) =>
            gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, latitude: null, longitude: null } }),
          ),
        );
      }
      const latitude = Number(requirePayload(payload, 'latitude'));
      const longitude = Number(requirePayload(payload, 'longitude'));
      return finish(
        await runInChunks(runner, (batch) =>
          gateway.updateAssets({ assetBulkUpdateDto: { ids: batch, latitude, longitude } }),
        ),
      );
    }

    /* PUT /albums/:id/assets and DELETE /albums/:id/assets — both answer per id. */
    case 'add-to-album': {
      if (severalAlbums(payload)) {
        const added: Record<string, string[]> = Object.fromEntries(payload!.albumIds!.map((id) => [id, []]));
        return finish(
          await runInChunks(runner, async (batch) => {
            // An album that refuses an item fails that item, so it stays selected for a retry,
            // even when another album took it. Already being in an album is not a refusal.
            const refused = new Map<string, BulkOutcome>();
            for (const albumId of payload!.albumIds!) {
              try {
                const responses = await gateway.addAssetsToAlbum({ id: albumId, bulkIdsDto: { ids: batch } });
                for (const [index, outcome] of fromBulkIdResponses(responses).entries()) {
                  if (responses[index].success) {
                    added[albumId].push(outcome.id);
                  } else if (responses[index].error !== BulkIdErrorReason.Duplicate && !refused.has(outcome.id)) {
                    refused.set(outcome.id, outcome);
                  }
                }
              } catch (error) {
                for (const id of batch) {
                  if (!refused.has(id)) {
                    refused.set(id, failed(id, error));
                  }
                }
              }
            }
            return batch.map((id) => refused.get(id) ?? ok(id));
          }),
          // Undo covers every item an album took, including one another album refused.
          () => {
            const ids = distinct(Object.values(added).flat());
            return ids.length > 0 ? { action: 'remove-from-album', ids, payload: { addedByAlbum: added } } : undefined;
          },
        );
      }
      const albumId = requirePayload(payload, 'albumId');
      // Already in the album is a success, but Undo must not take those items out.
      const added: string[] = [];
      return finish(
        await runInChunks(runner, async (batch) => {
          const responses = await gateway.addAssetsToAlbum({ id: albumId, bulkIdsDto: { ids: batch } });
          added.push(...responses.filter(({ success }) => success).map(({ id }) => id));
          return responses.map((response) =>
            response.error === BulkIdErrorReason.Duplicate ? ok(response.id) : fromBulkIdResponses([response])[0],
          );
        }),
        () => (added.length > 0 ? { action: 'remove-from-album', ids: added, payload: { albumId } } : undefined),
      );
    }
    case 'remove-from-album': {
      if (payload?.addedByAlbum) {
        const albums = Object.entries(payload.addedByAlbum).map(([id, added]) => [id, new Set(added)] as const);
        return finish(
          await runInChunks(runner, async (batch) => {
            const byId = new Map<string, BulkOutcome>();
            for (const [albumId, added] of albums) {
              const inAlbum = batch.filter((id) => added.has(id));
              if (inAlbum.length > 0) {
                try {
                  const responses = await gateway.removeAssetFromAlbum({ id: albumId, bulkIdsDto: { ids: inAlbum } });
                  for (const outcome of fromBulkIdResponses(responses)) {
                    if (outcome.status !== 'ok' && !byId.has(outcome.id)) {
                      byId.set(outcome.id, outcome);
                    }
                  }
                } catch (error) {
                  for (const id of inAlbum) {
                    if (!byId.has(id)) {
                      byId.set(id, failed(id, error));
                    }
                  }
                }
              }
            }
            return batch.map((id) => byId.get(id) ?? ok(id));
          }),
        );
      }
      const albumId = requirePayload(payload, 'albumId');
      return finish(
        await runInChunks(runner, async (batch) =>
          fromBulkIdResponses(await gateway.removeAssetFromAlbum({ id: albumId, bulkIdsDto: { ids: batch } })),
        ),
        (succeeded) => ({ action: 'add-to-album', ids: succeeded, payload: { albumId } }),
      );
    }
    /* POST /albums/:id/assets/move (FL-846): one transaction per chunk, answered per id. */
    case 'move-to-album': {
      const from = requirePayload(payload, 'albumId');
      const to = requirePayload(payload, 'targetAlbumId');
      // Already in the target before the move: answered as a success marked `duplicate`.
      const wereInTarget = new Set<string>();
      const stay = new Set(payload?.alreadyInSource);
      return finish(
        await runInChunks(runner, async (batch) => {
          const staying = batch.filter((id) => stay.has(id));
          const moving = batch.filter((id) => !stay.has(id));
          const outcomes: BulkOutcome[] = [];
          if (staying.length > 0) {
            // The undo of a move, for items that were in both albums: back into the one they left, nothing else.
            const responses = await gateway.addAssetsToAlbum({ id: to, bulkIdsDto: { ids: staying } });
            outcomes.push(
              ...responses.map((response) =>
                response.error === BulkIdErrorReason.Duplicate ? ok(response.id) : fromBulkIdResponses([response])[0],
              ),
            );
          }
          if (moving.length > 0) {
            const responses = await gateway.moveAlbumAssets({
              id: from,
              albumMoveAssetsDto: { targetAlbumId: to, assetIds: moving },
            });
            for (const response of responses) {
              if (response.success && response.error === BulkIdErrorReason.Duplicate) {
                wereInTarget.add(response.id);
              }
            }
            outcomes.push(...fromBulkIdResponses(responses));
          }
          return outcomes;
        }),
        // An undo's own undo would be a plain move again; one level of Undo is what the toast offers.
        payload?.alreadyInSource
          ? undefined
          : (succeeded) => ({
              action: 'move-to-album',
              ids: succeeded,
              payload: {
                albumId: to,
                targetAlbumId: from,
                alreadyInSource: succeeded.filter((id) => wereInTarget.has(id)),
              },
            }),
      );
    }
    case 'set-album-cover': {
      const albumId = requirePayload(payload, 'albumId');
      const [assetId] = ids;
      try {
        await gateway.updateAlbumInfo({ id: albumId, updateAlbumDto: { albumThumbnailAssetId: assetId } });
        return finish({ outcomes: [ok(assetId)], cancelled: false });
      } catch (error) {
        return finish({ outcomes: [failed(assetId, error)], cancelled: false });
      }
    }

    /* DELETE /assets and POST /trash/restore/assets — trash undoes through restore. */
    case 'delete':
    case 'delete-permanently': {
      const force = action === 'delete-permanently';
      // FL-1986: from Photos, an item that also shows in Boards leaves Photos and stays in Boards
      const libraryScope = force ? undefined : trashScope(page);
      const kept: string[] = [];
      const result = finish(
        await runInChunks(runner, async (batch) => {
          const answer = await gateway.deleteAssets({ assetBulkDeleteDto: { ids: batch, force, libraryScope } });
          kept.push(...keptInBoards(answer));
        }),
        (succeeded) =>
          force
            ? undefined
            : { action: 'restore', ids: succeeded, ...(kept.length > 0 && { payload: { keptInBoards: kept } }) },
      );
      return kept.length > 0 ? { ...result, keptInBoards: kept } : result;
    }
    case 'restore': {
      const kept = new Set(payload?.keptInBoards);
      return finish(
        await runInChunks(runner, async (batch) => {
          const shared = batch.filter((id) => kept.has(id));
          const trashed = batch.filter((id) => !kept.has(id));
          if (shared.length > 0) {
            await gateway.updateAssets({ assetBulkUpdateDto: { ids: shared, libraryScope: LibraryScope.Both } });
          }
          if (trashed.length > 0) {
            await gateway.restoreAssets({ bulkIdsDto: { ids: trashed } });
          }
        }),
      );
    }

    /* POST /stacks and DELETE /stacks — one stack per call, so no chunking. */
    case 'stack': {
      const primaryId = payload?.primaryId && ids.includes(payload.primaryId) ? payload.primaryId : ids[0];
      const ordered = [primaryId, ...ids.filter((id) => id !== primaryId)];
      if (ordered.length < 2) {
        const reason = skipped(ordered[0], 'frameleaf_bulk_reason_needs_two');
        return summarize(action, all.length, [...outcomes, reason], false);
      }
      try {
        const stack = await gateway.createStack({ stackCreateDto: { assetIds: ordered } });
        report(ordered.length);
        return finish({ outcomes: ordered.map((id) => ok(id)), cancelled: false }, (succeeded) => ({
          action: 'unstack',
          ids: succeeded,
          payload: { stackIds: [stack.id] },
        }));
      } catch (error) {
        return finish({ outcomes: ordered.map((id) => stackFailed(id, error)), cancelled: false });
      }
    }
    case 'unstack': {
      const stackIds = distinct(payload?.stackIds ?? []);
      if (stackIds.length === 0) {
        const reasons = ids.map((id) => skipped(id, 'frameleaf_bulk_reason_not_stacked'));
        return summarize(action, all.length, [...outcomes, ...reasons], false);
      }
      try {
        await gateway.deleteStacks({ bulkIdsDto: { ids: stackIds } });
        report(ids.length);
        return finish({ outcomes: ids.map((id) => ok(id)), cancelled: false });
      } catch (error) {
        return finish({ outcomes: ids.map((id) => failed(id, error)), cancelled: false });
      }
    }

    /* PUT /assets/:id — the Live Photo link lives on the still, one asset at a time. */
    case 'link-live-photo': {
      const photoId = requirePayload(payload, 'photoId');
      const videoId = requirePayload(payload, 'videoId');
      try {
        await gateway.updateAsset({ id: photoId, updateAssetDto: { livePhotoVideoId: videoId } });
        report(1);
        return finish({ outcomes: [ok(photoId)], cancelled: false }, () => ({
          action: 'unlink-live-photo',
          ids: [photoId],
        }));
      } catch (error) {
        return finish({ outcomes: [failed(photoId, error)], cancelled: false });
      }
    }
    case 'unlink-live-photo': {
      return finish(
        await runPerItem(runner, async (id) => {
          await gateway.updateAsset({ id, updateAssetDto: { livePhotoVideoId: null } });
        }),
      );
    }

    /*
     * POST /live-photo/relink — the batch candidate review page (FL-70). `ids` is every still in the
     * frozen selection; `payload.pairs` names each one's video. The endpoint answers per pair, so an
     * already-changed or now-invalid pair is reported rather than silently dropped or reapplied.
     */
    case 'relink-live-photo': {
      const pairs = (payload?.pairs ?? []).filter((pair) => ids.includes(pair.photoId));
      if (pairs.length === 0) {
        return summarize(action, all.length, outcomes, false);
      }
      try {
        const { results } = await gateway.relinkLivePhotos({
          livePhotoRelinkDto: { pairs: pairs.map(({ photoId, videoId }) => ({ photoId, videoId })) },
        });
        report(results.length);
        const mapped = results.map((result): BulkOutcome =>
          result.success
            ? ok(result.photoId)
            : {
                id: result.photoId,
                status: 'failed' as const,
                reasonKey: 'frameleaf_bulk_reason_live_photo_relink_rejected',
                message: result.error,
              },
        );
        return finish({ outcomes: mapped, cancelled: false });
      } catch (error) {
        return finish({ outcomes: pairs.map(({ photoId }) => failed(photoId, error)), cancelled: false });
      }
    }

    /*
     * POST /assets/lock and /assets/unlock — Lock (FL-34) writes a lock record, never a
     * visibility or an album change. Undoing a lock needs the PIN, which `BulkController` asks for
     * (FL-2107); items that were Locked already stay so.
     */
    case 'mark-sensitive': {
      return finish(
        await runInChunks(runner, (batch) => gateway.lockAssets({ bulkIdsDto: { ids: batch } })),
        (succeeded) => changedUndo('unmark-sensitive', succeeded, (id) => context?.stateById?.[id]?.isLocked === false),
      );
    }
    case 'unmark-sensitive': {
      // FL-721: Advanced Security without the passphrase typed asks for it once per run, whether the
      // prompt is still open or was dismissed; later refusals are only reported with the run's failures
      let asked = false;
      return finish(
        await runInChunks(runner, async (batch) => {
          try {
            return await gateway.unlockAssets({ bulkIdsDto: { ids: batch } });
          } catch (error) {
            if (!asked) {
              asked = handledLockedKeyError(error);
            }
            throw error;
          }
        }),
        (succeeded) => ({ action: 'mark-sensitive', ids: succeeded }),
      );
    }

    /* PUT /tags/assets and DELETE /tags/:id/assets. */
    case 'tag': {
      const tagIds = await resolveTagIds(payload, gateway);
      if (tagIds.length === 0) {
        throw new Error('Missing tagIds for this action');
      }
      // One call per tag: its per-item answer says which items already had the tag ('duplicate'),
      // so the undo removes the tag only where this run added it (FL-529).
      const added: Record<string, string[]> = {};
      return finish(
        await runInChunks(runner, async (batch) => {
          const failures = new Map<string, BulkOutcome>();
          for (const tagId of tagIds) {
            const responses = await gateway.tagAssets({ id: tagId, bulkIdsDto: { ids: batch } });
            for (const response of responses) {
              if (response.success) {
                (added[tagId] ??= []).push(response.id);
              } else if (response.error !== BulkIdErrorReason.Duplicate && !failures.has(response.id)) {
                failures.set(response.id, fromBulkIdResponses([response])[0]);
              }
            }
          }
          return batch.map((id) => failures.get(id) ?? ok(id));
        }),
        () => {
          const untagIdsByTag = Object.fromEntries(
            Object.entries(added).map(([tagId, ids]) => [tagId, distinct(ids)] as const),
          );
          const ids = distinct(Object.values(untagIdsByTag).flat());
          return ids.length > 0
            ? { action: 'untag', ids, payload: { tagIds: Object.keys(untagIdsByTag), untagIdsByTag } }
            : undefined;
        },
      );
    }
    case 'untag': {
      const tagIds = distinct(payload?.tagIds ?? []);
      if (tagIds.length === 0) {
        throw new Error('Missing tagIds for this action');
      }
      return finish(
        await runInChunks(runner, async (batch) => {
          for (const tagId of tagIds) {
            const only = payload?.untagIdsByTag?.[tagId];
            const ids = only ? batch.filter((id) => only.includes(id)) : batch;
            if (ids.length > 0) {
              await gateway.untagAssets({ id: tagId, bulkIdsDto: { ids } });
            }
          }
        }),
      );
    }

    /* POST /jobs on the asset job endpoint. */
    case 'refresh-thumbnails':
    case 'refresh-metadata':
    case 'refresh-encoded':
    case 'refresh-faces': {
      const name = {
        'refresh-thumbnails': AssetJobName.RegenerateThumbnail,
        'refresh-metadata': AssetJobName.RefreshMetadata,
        'refresh-encoded': AssetJobName.TranscodeVideo,
        'refresh-faces': AssetJobName.RefreshFaces,
      }[action];
      return finish(
        await runInChunks(runner, (batch) => gateway.runAssetJobs({ assetJobsDto: { assetIds: batch, name } })),
      );
    }

    /* POST /shared-links and DELETE /shared-links/:id/assets. */
    case 'create-shared-link': {
      try {
        await gateway.createSharedLink({
          sharedLinkCreateDto: { type: SharedLinkType.Individual, assetIds: ids },
        });
        report(ids.length);
        return finish({ outcomes: ids.map((id) => ok(id)), cancelled: false });
      } catch (error) {
        return finish({ outcomes: ids.map((id) => failed(id, error)), cancelled: false });
      }
    }
    case 'remove-from-shared-link': {
      const sharedLinkId = requirePayload(payload, 'sharedLinkId');
      return finish(
        await runInChunks(runner, async (batch) => {
          const responses = await gateway.removeSharedLinkAssets({
            id: sharedLinkId,
            assetIdsDto: { assetIds: batch },
          });
          return responses.map((response) =>
            response.success
              ? ok(response.assetId)
              : {
                  id: response.assetId,
                  status: 'failed' as const,
                  reasonKey: serverReasonKey(response.error),
                },
          );
        }),
      );
    }

    /*
     * The share sheet runs in the selection bar (FL-35 / FL-54, `sendCopiesWithFeedback`); nothing
     * reaches the server from here. Reaching this branch is a wiring mistake, so it fails loudly
     * instead of reporting an empty success.
     */
    case 'send-copy': {
      throw new Error('send-copy is not a bulk operation: send copies through the selection bar');
    }
    /* FL-837: Add to my library makes the person's own copies, from the selection bar. */
    case 'add-to-library': {
      throw new Error('add-to-library is not a bulk operation: add to the library through the selection bar');
    }

    /* FL-1936: the album page that holds the custom order moves them (`ResultsView` `onOrderStep`). */
    case 'move-earlier':
    case 'move-later': {
      throw new Error(`${action} is not a bulk operation: the album in Custom order moves its own photos`);
    }

    /* The preservation export dialog creates its own durable job (FL-74); like send-copy, never here. */
    case 'repair-colourise': {
      throw new Error('repair-colourise is not a bulk operation: start it from its batch sheet');
    }
    case 'export-preservation': {
      throw new Error('export-preservation is not a bulk operation: export through the preservation dialog');
    }

    /*
     * POST /download/info and /download/archive, through the web client's download manager. The
     * gateway settles when every archive is ready to save (FL-45), so a failed or cancelled
     * download is reported as such rather than as a success.
     */
    case 'download': {
      try {
        await gateway.downloadArchive(payload?.fileName ?? 'frameleaf', { assetIds: ids });
        report(ids.length);
        return finish({ outcomes: ids.map((id) => ok(id)), cancelled: false });
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === 'AbortError') {
          return finish({ outcomes: [], cancelled: true });
        }
        return finish({ outcomes: ids.map((id) => failed(id, error)), cancelled: false });
      }
    }
  }
};

/* -------------------------------------------------------------------------- */
/* Background operations over a scope-bound snapshot                           */
/* -------------------------------------------------------------------------- */

export type BulkOperationRequest = {
  /** Stable request key; a retry reuses it so the durable record stays one operation. */
  requestId: string;
  action: BulkActionId;
  /** The view state frozen at submit. Later filter edits cannot reach it. */
  scope: LibraryViewState;
  payload?: BulkPayload;
  /** The count shown next to "Select all n" when the user submitted. */
  submittedTotal: number | null;
};

export type BulkOperationOutcome = BulkResult & {
  requestId: string;
  /** The matching set the operation resolved, for a retry of the failed items. */
  resolvedTotal: number | null;
  truncated: boolean;
};

/**
 * Run a select-everything-matching operation in the background: resolve the frozen scope, then
 * apply the action with progress and cancellation. The snapshot is taken once; if the live session
 * has moved on the operation is unaffected, which is the whole point of freezing it.
 */
export const runBulkOperation = async (
  request: BulkOperationRequest,
  { gateway, signal, onProgress, context }: { gateway: BulkGateway } & Omit<BulkRunOptions, 'gateway' | 'payload'>,
): Promise<BulkOperationOutcome> => {
  onProgress?.({ processed: 0, total: request.submittedTotal, phase: 'resolving' });
  const snapshot = await resolveMatchingIds(request.scope, {
    gateway,
    signal,
    onProgress: (found, total) =>
      onProgress?.({ processed: found, total: total ?? request.submittedTotal, phase: 'resolving' }),
  });
  if (snapshot.cancelled) {
    return {
      ...summarize(request.action, snapshot.ids.length, [], true),
      requestId: request.requestId,
      resolvedTotal: snapshot.total,
      truncated: snapshot.truncated,
    };
  }
  const result = await runBulkAction(request.action, snapshot.ids, {
    payload: request.payload,
    context,
    signal,
    onProgress,
    gateway,
  });
  return {
    ...result,
    requestId: request.requestId,
    resolvedTotal: snapshot.total,
    truncated: snapshot.truncated,
  };
};

/** The i18n key and values for the result toast, including the partial-failure wording. */
export const bulkResultSummary = (
  result: BulkResult,
): { key: Translations; values: { count: number; failed: number; skipped: number; total: number } } => {
  const values = {
    count: result.succeeded.length,
    failed: result.failed.length,
    skipped: result.skipped.length,
    total: result.requested,
  };
  if (result.cancelled) {
    return { key: 'frameleaf_bulk_summary_cancelled', values };
  }
  if (result.failed.length === 0 && result.skipped.length === 0) {
    return { key: 'frameleaf_bulk_summary_done', values };
  }
  if (result.succeeded.length === 0) {
    return { key: 'frameleaf_bulk_summary_none', values };
  }
  return { key: 'frameleaf_bulk_summary_partial', values };
};

/* -------------------------------------------------------------------------- */
/* Durable operations                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Above this many items an explicit selection is handed to the server as a durable job instead of
 * being run from this tab. At or below it the action runs immediately and offers undo, which is
 * what a person expects from a handful of photos. "Select everything matching" is always durable.
 */
export const DURABLE_BULK_THRESHOLD = 500;

/** The largest frozen set one durable job accepts; a larger selection is split into several. */
export const DURABLE_BULK_MAX_ITEMS = 50_000;

/**
 * The actions the server runs durably, and their server name.
 *
 * Anything missing stays in this tab by design: a download or a shared link only makes sense to
 * the person waiting for it, and moves into or out of the Locked folder are confirmed in the
 * unlocked session the person is looking at.
 */
export const DURABLE_BULK_ACTIONS: Readonly<Partial<Record<BulkActionId, MediaOperationBulkAction>>> = {
  favorite: MediaOperationBulkAction.Favorite,
  unfavorite: MediaOperationBulkAction.Unfavorite,
  archive: MediaOperationBulkAction.Archive,
  unarchive: MediaOperationBulkAction.Unarchive,
  'add-to-album': MediaOperationBulkAction.AddToAlbum,
  'remove-from-album': MediaOperationBulkAction.RemoveFromAlbum,
  tag: MediaOperationBulkAction.Tag,
  untag: MediaOperationBulkAction.Untag,
  'change-date': MediaOperationBulkAction.ChangeDate,
  'change-description': MediaOperationBulkAction.ChangeDescription,
  'change-location': MediaOperationBulkAction.ChangeLocation,
  'mark-sensitive': MediaOperationBulkAction.MarkSensitive,
  'unmark-sensitive': MediaOperationBulkAction.UnmarkSensitive,
  delete: MediaOperationBulkAction.Delete,
  'delete-permanently': MediaOperationBulkAction.DeletePermanently,
  restore: MediaOperationBulkAction.Restore,
  'refresh-thumbnails': MediaOperationBulkAction.RefreshThumbnails,
  'refresh-metadata': MediaOperationBulkAction.RefreshMetadata,
  'refresh-encoded': MediaOperationBulkAction.RefreshEncoded,
  'refresh-faces': MediaOperationBulkAction.RefreshFaces,
  'relink-live-photo': MediaOperationBulkAction.RelinkLivePhoto,
};

export const durableBulkAction = (action: BulkActionId): MediaOperationBulkAction | null =>
  DURABLE_BULK_ACTIONS[action] ?? null;

/** Whether an explicit selection of this size goes to the server as a durable job. */
export const shouldRunDurably = (action: BulkActionId, count: number, payload?: BulkPayload): boolean =>
  !!durableBulkAction(action) &&
  count > DURABLE_BULK_THRESHOLD &&
  !payload?.offsetMinutesById &&
  // the durable album job takes one album; several run from here in chunks, with one undo
  !severalAlbums(payload) &&
  !payload?.addedByAlbum &&
  // FL-936: a year or a decade, and its undo, are one Doctor batch; the durable date job knows neither
  !payload?.dateAccuracy &&
  !payload?.undoDateFixId &&
  // the durable change-location job only sets coordinates; removing them runs from here in chunks
  !payload?.clearLocation;

/** `yyyy-MM-ddTHH:mm` or with seconds → with seconds. */
const wallTimeWithSeconds = (wall: string) => (/T\d{2}:\d{2}$/.test(wall) ? `${wall}:00` : wall);

/** An ISO offset for minutes east of UTC: `+05:30`, `-08:00`, `+00:00`. */
export const formatIsoOffset = (minutes: number) => {
  const sign = minutes < 0 ? '-' : '+';
  const whole = Math.abs(Math.round(minutes));
  return `${sign}${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
};

/**
 * Ids grouped by their IANA zone where known, else by their offset, in first-seen order. An id with
 * neither is left out.
 */
const groupByZone = (ids: string[], offsets: Record<string, number>, zones: Record<string, string>) => {
  const groups = new Map<string | number, string[]>();
  for (const id of ids) {
    const offset = offsets[id];
    const key = zones[id] ?? (typeof offset === 'number' && Number.isFinite(offset) ? offset : null);
    if (key === null) {
      continue;
    }
    groups.set(key, [...(groups.get(key) ?? []), id]);
  }
  return groups;
};

/** The server's payload for an action. Only the fields it knows are sent; nothing is defaulted. */
export const toDurablePayload = (payload: BulkPayload | undefined, tagIds?: string[]): MediaOperationBulkPayloadDto => {
  const source = payload ?? {};
  const result: MediaOperationBulkPayloadDto = {};
  if (source.albumId) {
    result.albumId = source.albumId;
  }
  if (tagIds && tagIds.length > 0) {
    result.tagIds = tagIds;
  }
  if (source.dateMode) {
    result.dateMode = source.dateMode as MediaOperationBulkPayloadDto['dateMode'];
  }
  if (source.dateTimeOriginal) {
    result.dateTimeOriginal = source.dateTimeOriginal;
  }
  if (source.timeZone) {
    result.timeZone = source.timeZone;
  }
  if (typeof source.minutes === 'number') {
    result.minutes = source.minutes;
  }
  if (typeof source.description === 'string') {
    result.description = source.description;
  }
  if (typeof source.latitude === 'number') {
    result.latitude = source.latitude;
  }
  if (typeof source.longitude === 'number') {
    result.longitude = source.longitude;
  }
  if (source.primaryId) {
    result.primaryId = source.primaryId;
  }
  if (source.stackIds && source.stackIds.length > 0) {
    result.stackIds = source.stackIds;
  }
  if (source.pairs && source.pairs.length > 0) {
    // Realistic selections are far below `DURABLE_BULK_MAX_ITEMS` (candidates are capped server side
    // at 200), so every pair always lands in the job's one and only part.
    result.pairs = source.pairs;
  }
  return result;
};

const UUID_V4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

export type DurableBulkRequest = {
  payload?: BulkPayload;
  /** The count the person saw when they submitted, for the audit trail. */
  submittedTotal?: number | null;
  /** The matching set was cut short by the client's own bound. */
  truncated?: boolean;
  /** The view the set came from. Recorded, never re-resolved. */
  scope?: LibraryViewState;
  /** Idempotency key. Sent only when it is a v4 uuid, which is what the server accepts. */
  requestId?: string;
};

/**
 * The frozen set exactly as the server will hold it: duplicates dropped in order, split into jobs
 * of at most `DURABLE_BULK_MAX_ITEMS`. The server keeps the same order, which is what lets this tab
 * read a job's cursor as "these items are done" (see `durableItemStates`).
 */
export const durableBulkParts = (requestedIds: readonly string[]): string[][] =>
  chunk(distinct(requestedIds), DURABLE_BULK_MAX_ITEMS);

/**
 * Hand a frozen set to the server as one or more durable jobs.
 *
 * The ids are the whole contract: the server applies the action to exactly these, checking access
 * on each as it goes, and nothing about the view they came from is resolved again. A set larger
 * than one job accepts is split in order; only the first part carries the idempotency key, so a
 * repeated submit cannot quietly queue the tail twice.
 */
export const submitDurableBulk = async (
  action: BulkActionId,
  requestedIds: readonly string[],
  request: DurableBulkRequest,
  gateway: Pick<BulkGateway, 'createBulkMediaOperation' | 'upsertTags'>,
): Promise<MediaOperationDto[]> => {
  const serverAction = durableBulkAction(action);
  if (!serverAction) {
    throw new Error('frameleaf_bulk_reason_not_durable');
  }
  const parts = durableBulkParts(requestedIds);
  if (parts.length === 0) {
    return [];
  }
  const tagIds =
    action === 'tag' || action === 'untag' ? await resolveTagIds(request.payload, gateway as BulkGateway) : undefined;
  const payload = toDurablePayload(request.payload, tagIds);
  const requestId = request.requestId && UUID_V4.test(request.requestId) ? request.requestId : undefined;

  const created: MediaOperationDto[] = [];
  for (const [index, part] of parts.entries()) {
    created.push(
      await gateway.createBulkMediaOperation({
        mediaOperationBulkCreateDto: {
          action: serverAction,
          assetIds: part,
          payload,
          ...(index === 0 && requestId && { requestId }),
          submittedTotal: request.submittedTotal ?? null,
          truncated: request.truncated ?? false,
          ...(request.scope && { scope: structuredClone(request.scope) as unknown as Record<string, unknown> }),
        },
      }),
    );
  }
  return created;
};

/* -------------------------------------------------------------------------- */
/* Durable jobs on the page (owner decision, September 22, 2026)                */
/* -------------------------------------------------------------------------- */

/**
 * The actions after which a finished item has left the view it was run from. The same list the
 * immediate path uses, so a durable delete and a small one end the same way on the page.
 */
const REMOVES_FROM_VIEW: ReadonlySet<BulkActionId> = new Set<BulkActionId>([
  'delete',
  'delete-permanently',
  'restore',
  'remove-from-album',
  // FL-846: moved items have left the album they were moved out of.
  'move-to-album',
  // A link's owner pruning it: the item is no longer part of the shared view they are looking at.
  'remove-from-shared-link',
]);

/**
 * Whether a finished item has left `view`. Marking sensitive (FL-34) hides an item everywhere except
 * the Locked view and a view that reveals the owner's marks, where it stays; unmarking only takes it
 * out of the Locked view. Archiving leaves a Timeline view and unarchiving leaves the Archive view
 * (T-17), so an archived item never lingers in the library with an "Archived" badge.
 */
const ORDINARY_VIEW: BulkView = { isLocked: false, revealsLocks: false };

export const removesFromView = (action: BulkActionId, view: BulkView = ORDINARY_VIEW): boolean => {
  if (action === 'mark-sensitive') {
    return !view.isLocked && !view.revealsLocks;
  }
  if (action === 'unmark-sensitive') {
    return view.isLocked;
  }
  if (action === 'archive') {
    return view.visibility === AssetVisibility.Timeline;
  }
  if (action === 'unarchive') {
    return view.visibility === AssetVisibility.Archive;
  }
  return REMOVES_FROM_VIEW.has(action);
};

/**
 * Where one item of a durable job stands, as the page shows it.
 *
 * - `pending`: the job has not answered for it yet, or it failed and has its automatic retry to
 *   come. The tile shows a small loader.
 * - `done`: changed. For an action in `removesFromView` it leaves the page.
 * - `failed`: the job answered and it did not work — refused, failed its retry too, or never
 *   reached by a job that failed. The loader gives way to a failure mark.
 * - `unchanged`: nothing to show — the job was cancelled before reaching it, it was already where
 *   the action would have put it, or the job cannot say for certain (see `itemsTruncated`).
 */
export type DurableItemState =
  { state: 'pending' } | { state: 'done' } | { state: 'failed'; reasonKey: Translations } | { state: 'unchanged' };

const FINISHED_JOB: ReadonlySet<MediaOperationStatus> = new Set([
  MediaOperationStatus.Completed,
  MediaOperationStatus.Cancelled,
  MediaOperationStatus.Failed,
]);

/**
 * Read every item's state out of a durable job's detail.
 *
 * `ids` must be the job's frozen set in the order the server holds it — `durableBulkParts` gives
 * exactly that — because the job's cursor (`processedUnits`) counts items in that order: the ones
 * before it have been answered for. Refusals are listed individually; successes are not, so an
 * answered item without a refusal is done. Two things keep that honest:
 *
 * - Items waiting in the automatic retry pass (`bulkRetryPending`) are pending wherever the cursor
 *   is, and an item that failed before the retry pass was planned is pending too, because it will
 *   be tried again. Only a failure that has had its retry is shown as failed.
 * - When the job recorded more refusals than it lists (`itemsTruncated`), an answered item without
 *   a refusal may still have failed, so it is `unchanged` rather than `done`: it stays on the page
 *   instead of being removed on a guess.
 */
export const durableItemStates = (
  ids: readonly string[],
  detail: Pick<MediaOperationDetailDto, 'status' | 'processedUnits' | 'bulkItems' | 'bulkRetryPending' | 'bulk'>,
): Map<string, DurableItemState> => {
  const finished = FINISHED_JOB.has(detail.status);
  const cursor = Math.max(0, Number(detail.processedUnits ?? 0) || 0);
  const refusals = new Map((detail.bulkItems ?? []).map((item) => [item.id, item]));
  const waiting = new Set(detail.bulkRetryPending);
  const retryPlanned = (detail.bulk?.retried ?? 0) > 0;
  const uncertain = detail.bulk?.itemsTruncated === true;
  // An item the job never got to: a cancel leaves it as it was; a failed job did not do it.
  const notReached: DurableItemState =
    detail.status === MediaOperationStatus.Cancelled
      ? { state: 'unchanged' }
      : { state: 'failed', reasonKey: 'frameleaf_bulk_reason_failed' };

  const states = new Map<string, DurableItemState>();
  for (const [index, id] of ids.entries()) {
    const refusal = refusals.get(id);
    if (refusal) {
      if (refusal.status === MediaOperationItemStatus.Failed && !finished && !retryPlanned) {
        states.set(id, { state: 'pending' });
      } else if (refusal.reasonKey === 'frameleaf_bulk_reason_duplicate') {
        states.set(id, { state: 'unchanged' });
      } else {
        // The server records the web's own reason keys against a refused item.
        states.set(id, {
          state: 'failed',
          reasonKey: (refusal.reasonKey as Translations | null | undefined) ?? 'frameleaf_bulk_reason_failed',
        });
      }
      continue;
    }

    if (waiting.has(id) || index >= cursor) {
      states.set(id, finished ? notReached : { state: 'pending' });
      continue;
    }

    states.set(id, uncertain ? { state: 'unchanged' } : { state: 'done' });
  }

  return states;
};
