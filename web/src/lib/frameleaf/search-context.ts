import {
  LibraryScope,
  LibraryViewScope,
  type AlbumResponseDto,
  type AssetBulkDeleteResponseDto,
  type IdsFilter,
} from '@frameleaf/sdk';
import { emptyDiscoveryQuery, contextDiscoveryState, type DiscoveryContext } from '$lib/components/discovery/query';
import { writeLibraryView, createLibrarySession, readLibraryView } from '$lib/frameleaf/library-session';
import { appPath } from '$lib/utils/base-path';

/**
 * The query the top bar's search opens on (FL-48).
 *
 * The page's own search, or the scope the route stands for (an album, a pet, a shared space), comes
 * from `contextDiscoveryState`. A library page also carries its session's portable view state in the
 * URL (`fl`); its query and scope are added, so the filters the results toolbar shows as chips are
 * the filters the search dialog opens with. Searching again never resets a scope nobody asked to
 * leave.
 */

/** Require one more id in an id-list condition, keeping every group it already has. */
const requireId = (condition: IdsFilter | undefined, id: string): IdsFilter => {
  if (!condition) {
    return { any: [id] };
  }
  if ((condition.all ?? []).includes(id) || (condition.any?.length === 1 && condition.any[0] === id)) {
    return condition;
  }
  return { ...condition, all: [...new Set([...(condition.all ?? []), id])] };
};

export const searchContextFor = (url: URL): DiscoveryContext => {
  const context = contextDiscoveryState(url);
  if (/^\/(?:search|discover|pro)(?:\/|$)/.test(appPath(url.pathname))) {
    return context;
  }
  const view = readLibraryView(url);
  if (!view) {
    return context;
  }
  const route = context.query;
  const query = structuredClone(view.query);
  if (view.scope.kind === 'album' && view.scope.id) {
    query.filter.albumIds = requireId(query.filter.albumIds, view.scope.id);
  }
  if (view.scope.kind === 'space' && view.scope.id && !query.spaceId) {
    query.spaceId = view.scope.id;
  }
  for (const field of ['albumIds', 'petIds'] as const) {
    for (const id of route.filter[field]?.any ?? []) {
      query.filter[field] = requireId(query.filter[field], id);
    }
  }
  if (route.spaceId && !query.spaceId) {
    query.spaceId = route.spaceId;
  }
  return { query, unsupported: [] };
};

/**
 * Album membership remains required. A Boards album (or an explicit workspace in the address) also
 * supplies its content scope; otherwise none is added: what the album holds is what it shows, as its
 * timeline and its item count do, a Boards link or file added to it included. The server applies no
 * scope to a search confined to an album.
 */
export const albumSearchContext = (url: URL, album: Pick<AlbumResponseDto, 'id' | 'libraryScope'>) => {
  const query = searchContextFor(url).query;
  const libraryScope =
    query.filter.libraryScope ?? (album.libraryScope === LibraryScope.Design ? LibraryViewScope.Design : undefined);
  const filter = { ...query.filter, albumIds: requireId(query.filter.albumIds, album.id) };
  return { ...query, filter: libraryScope ? { ...filter, libraryScope } : filter };
};

/** Workspace context travels through existing album routes without copying their data. */
export const workspaceHref = (href: string, scope: LibraryViewScope | undefined, origin: string) => {
  if (scope !== LibraryViewScope.Design) {
    return href;
  }
  const url = writeLibraryView(new URL(href, origin), {
    ...createLibrarySession().state,
    query: { ...emptyDiscoveryQuery(), filter: { libraryScope: LibraryViewScope.Design } },
  });
  return url.pathname + url.search;
};

/** New file publication uses the workspace that admitted the picker or drop. */
export const libraryUploadScope = (url: URL, album?: Pick<AlbumResponseDto, 'libraryScope'>) =>
  searchContextFor(url).query.filter.libraryScope === LibraryViewScope.Design ||
  album?.libraryScope === LibraryScope.Design
    ? LibraryScope.Design
    : undefined;

/**
 * FL-1986: nothing done in Photos removes an item from Boards. A trash asked from Photos says so, and the
 * server takes a Boards item out of Photos instead of trashing it; one asked from Boards is a real trash.
 * A Boards album opened without the Boards view in its address is still Boards: the loaded album says so.
 */
export const trashScope = (page: { url?: { href: string }; data?: unknown }) =>
  page.url && libraryUploadScope(new URL(page.url.href), (page.data as { album?: AlbumResponseDto } | undefined)?.album)
    ? undefined
    : LibraryViewScope.Personal;

/** The answer to a trash that named where it was asked from: the items that stay in Boards. */
export const keptInBoards = (answer: unknown): string[] =>
  (answer as AssetBulkDeleteResponseDto | undefined)?.keptInBoards ?? [];
