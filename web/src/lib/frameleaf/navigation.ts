import { SidebarSection } from '@frameleaf/sdk';
import {
  mdiAccountMultipleOutline,
  mdiAccountOutline,
  mdiCameraIris,
  mdiArchiveOutline,
  mdiBroom,
  mdiClockOutline,
  mdiCogOutline,
  mdiCreationOutline,
  mdiDeleteOutline,
  mdiFolderMultipleOutline,
  mdiHandHeartOutline,
  mdiHeartOutline,
  mdiHistory,
  mdiHomeHeart,
  mdiImageAlbum,
  mdiImageMultipleOutline,
  mdiImageSearchOutline,
  mdiLinkVariant,
  mdiMapMarkerMultipleOutline,
  mdiMovieEditOutline,
  mdiPrinterOutline,
  mdiProgressClock,
  mdiRobotOutline,
  mdiShieldCheckOutline,
  mdiShieldLockOutline,
  mdiStarOutline,
  mdiTagMultipleOutline,
  mdiTextBoxSearchOutline,
  mdiViewDashboardOutline,
} from '@mdi/js';
import type { Translations } from 'svelte-i18n';
import { isChildAccount } from '$lib/frameleaf/child-account';
import { earlierLinks } from '$lib/frameleaf/earlier-links.svelte';
import { isImportTool } from '$lib/frameleaf/utilities';
import { Route } from '$lib/route';
import { appPath, withBase } from '$lib/utils/base-path';

/**
 * Frameleaf primary destinations (FL-30).
 *
 * The top bar's switcher in `design/frameleaf/template/src/App.jsx` (`.primary-nav`): Library,
 * Studio and Activity, in that order, as text only. They are the product's three workspaces, so
 * they live in the top bar and never in the rail.
 *
 * - Library opens the library home.
 * - Studio opens the project library (FL-91), where every project, the archive and the trash
 *   live; the editor itself is reached from there.
 * - Activity opens the Activity page (FL-104).
 *
 * The icons are the ones the prototype's command index gives the same pages; the switcher itself
 * shows only the labels.
 *
 * Boards, Clients and Studio can each be shown or hidden from the top bar in User Preferences
 * (`topNav.boards`, `topNav.clients`, `topNav.studio`). Library and Activity always stay. Clients
 * defaults to hidden from the top bar (and shows its introduction until started).
 */

export type PrimaryDestinationId = 'library' | 'pro' | 'clients' | 'studio' | 'activity';

export type TopNavDestinationKey = 'boards' | 'clients' | 'studio';

export interface TopNavVisibility {
  boards?: boolean;
  clients?: boolean;
  studio?: boolean;
}

export const DEFAULT_TOP_NAV: Readonly<Record<TopNavDestinationKey, boolean>> = Object.freeze({
  boards: true,
  clients: false,
  studio: true,
});

export const TOP_NAV_DESTINATIONS: readonly { key: TopNavDestinationKey; id: PrimaryDestinationId }[] = Object.freeze([
  { key: 'boards', id: 'pro' },
  { key: 'clients', id: 'clients' },
  { key: 'studio', id: 'studio' },
]);

export interface PrimaryDestination {
  id: PrimaryDestinationId;
  /** Key in i18n/en.json. */
  labelKey: Translations;
  icon: string;
  href: string;
}

const ALL_PRIMARY_DESTINATIONS = (): PrimaryDestination[] => [
  { id: 'library', labelKey: 'library', icon: mdiImageMultipleOutline, href: Route.photos() },
  { id: 'pro', labelKey: 'frameleaf_pro_title', icon: mdiViewDashboardOutline, href: withBase('/pro') },
  { id: 'clients', labelKey: 'frameleaf_photography', icon: mdiCameraIris, href: Route.photography() },
  { id: 'studio', labelKey: 'frameleaf_studio_title', icon: mdiMovieEditOutline, href: Route.studioProjects() },
  { id: 'activity', labelKey: 'activity', icon: mdiProgressClock, href: Route.activity() },
];

/**
 * Primary top-bar destinations. With no visibility map, returns every primary destination (used by
 * the command palette so hidden workspaces stay reachable). Pass `topNavOptionsFromPreferences(...)`
 * for the top bar and phone menu.
 */
export const buildPrimaryDestinations = (visibility?: TopNavVisibility): PrimaryDestination[] =>
  ALL_PRIMARY_DESTINATIONS().filter(({ id }) => {
    if (id === 'pro') {
      return visibility?.boards !== false;
    }
    if (id === 'clients') {
      return visibility?.clients !== false;
    }
    if (id === 'studio') {
      return visibility?.studio !== false;
    }
    return true;
  });

/**
 * Resolves top-bar visibility from account preferences. Boards and Studio default to shown; Clients
 * defaults to hidden unless explicitly shown or already enabled on a server predating `topNav`.
 */
export const topNavOptionsFromPreferences = (
  preferences:
    | {
        clients?: { enabled?: boolean };
        topNav?: { boards?: boolean; clients?: boolean; studio?: boolean };
      }
    | undefined,
): Record<TopNavDestinationKey, boolean> => ({
  boards: preferences?.topNav?.boards ?? DEFAULT_TOP_NAV.boards,
  clients: preferences?.topNav?.clients ?? (preferences?.clients?.enabled ? true : DEFAULT_TOP_NAV.clients),
  studio: preferences?.topNav?.studio ?? DEFAULT_TOP_NAV.studio,
});

/**
 * The sections that head the phone ☰ menu (UI review 2026-10-30 #8): phones have no top tabs, so
 * every visible section but Library (which the tab bar and the rail below already cover) opens from here.
 */
export const buildPhoneMenuDestinations = (visibility?: TopNavVisibility): PrimaryDestination[] =>
  buildPrimaryDestinations(visibility).filter(({ id }) => id !== 'library');

/**
 * Whether the account has started using Clients. Missing from preferences written before Clients
 * existed (and from servers that predate it), which reads as off, the default.
 */
export const isClientsEnabled = (preferences: { clients?: { enabled: boolean } } | undefined): boolean =>
  !!preferences?.clients?.enabled;

/**
 * The app path of a `Route` address, without query, fragment or base path (FL-962): the matchers below
 * work on app paths, and their callers pass `appPath(page.url.pathname)`.
 */
const pathOf = (href: string) => appPath(href.split('?', 1)[0].split('#', 1)[0]);

const isWithin = (pathname: string, root: string) => pathname === root || pathname.startsWith(`${root}/`);

/**
 * Settings, account and administration: the prototype's `openSettings()` in App.jsx always sets
 * `screen("admin")`, whatever area it opens (account preferences, system administration,
 * utilities, trash settings), so the switcher leaves no workspace current there.
 */
const SETTINGS_ROOTS = ['/admin', '/user-settings'];

/** Whether `pathname` is one of the prototype's single "admin" screen's routes. */
export const isSettingsRoute = (pathname: string): boolean => SETTINGS_ROOTS.some((root) => isWithin(pathname, root));

/**
 * Roots that are the prototype's "library" screen: every named collection reached through
 * `navigate()`/`navigateCollection()`/`exploreQuery()` in App.jsx (Library, Favorites, Recently
 * added, Best Photos, Archive, Locked, Pets, Documents, an individual album or shared space), plus the
 * "explore" screen (`goExplore()`). Each root's own child routes (an asset viewer, an
 * album/space's own photos) stay current with it. `/search` has no screen of its own in the
 * prototype — it opens as a panel over whatever screen was already current — so it is treated
 * as library, the screen search is always reached from.
 */
const LIBRARY_ROOTS = [
  Route.photos(),
  Route.favorites(),
  Route.recentlyAdded(),
  Route.bestPhotos(),
  Route.archive(),
  Route.locked(),
  // Unlinked (FL-83): the rule-suppressed listing stays reachable by URL, PIN-guarded, until the
  // Locked view becomes the prototype's union of lock records and rule matches (FL-34).
  Route.suppressed(),
  Route.pets(),
  Route.documents(),
  Route.albums(),
  Route.sharing(),
  Route.feed(),
  Route.explore(),
  Route.search(),
].map((route) => pathOf(route));

/**
 * The other pages the Library rail opens, with their child pages (a person, a memory, a lane of Tidy).
 * FL-2129: someone on one of them is still in Library, so the switcher says so.
 */
const RAIL_PAGE_ROOTS = [
  Route.people(),
  Route.places(),
  Route.map(),
  Route.memories(),
  Route.tidy(),
  Route.create(),
  Route.prints(),
  Route.wildlife(),
  Route.tags(),
  Route.folders(),
  Route.sharedLinks(),
  Route.automations(),
].map((route) => pathOf(route));

const isLibraryPage = (pathname: string) => LIBRARY_ROOTS.some((root) => isWithin(pathname, root));

/**
 * Which workspace the current page belongs to, for the switcher's current state.
 *
 * Studio covers the project library and the editor (`/studio`, `/studio/projects`); Activity covers
 * its own page; Library covers every page its rail opens. In Boards (`proContext`) the library's own
 * pages belong to Boards. Settings, administration and Buy belong to none.
 */
export const currentPrimaryDestination = (pathname: string, proContext = false): PrimaryDestinationId | null => {
  if (isWithin(pathname, '/pro')) {
    return 'pro';
  }
  // Clients and its RAW develop editor.
  if (isWithin(pathname, pathOf(Route.photography()))) {
    return 'clients';
  }
  if (isWithin(pathname, pathOf(Route.studio()))) {
    return 'studio';
  }
  if (isWithin(pathname, pathOf(Route.activity()))) {
    return 'activity';
  }
  if (isSettingsRoute(pathname)) {
    return null;
  }
  if (isLibraryPage(pathname)) {
    return proContext ? 'pro' : 'library';
  }
  return RAIL_PAGE_ROOTS.some((root) => isWithin(pathname, root)) ? 'library' : null;
};

/**
 * Frameleaf rail destinations (FL-30).
 *
 * The order and grouping come from the September 24, 2026 polish pass of the interaction
 * requirements ("Navigation rail") and from `design/frameleaf/template/src/LibraryRail.jsx`:
 *
 *   Library, Favorites, Recently added, Best Photos, Archive, Locked
 *   Shared (+ New shared space): each shared space, Family feed, All shared, Shared links
 *   Explore: Explore, People & pets, Places & map, Memories, Tidy, Create, Documents, Tags, Folders
 *   Albums (+ New album): Pinned, Recent, Your albums (All albums and the first of them)
 *   Trash, Settings, Support
 *
 * FL-2069 (approved 2026-12-12): everything shared is in one section, above Explore so it stays on
 * screen. An account can put the three named sections in another order and choose how many albums and
 * spaces they list. Library care and Automations are in Settings' own list; an account can add them to the
 * foot of the rail. Support leaves once the server or the person has a licence.
 *
 * FL-1806 (approved 2026-11-26): the rail has no Tools section. Clients is always in the top bar
 * and RAW support opens from Clients. "People & pets" opens
 * People and "Places & map" opens Places (Pets and the Map are one click from each). Trash is a
 * place: it opens beside this rail, not inside Settings. Import is back in
 * Settings (FL-1886), and an account can take any entry but Library and Settings out of its rail.
 *
 * Each labelled section folds away from its heading, remembered per device
 * (`RAIL_CLOSED_SECTIONS_KEY`); the icon-only rail always shows everything.
 *
 * Studio and Activity are primary destinations in the top bar (see above), not rail entries.
 *
 * Every entry points at a route that exists in production, so the rail never renders a
 * dead link. Pets landed with the identity model in FL-58 and is always on; an account can
 * only hide it from the sidebar (`pets.sidebarWeb`). Documents (FL-63) is unconditional for the same reason:
 * it lists the photos whose recognized text is visible, and says so when text
 * recognition is switched off rather than disappearing.
 *
 * Duplicate review, Missing media, Damaged media and Live Photo pairing deliberately have no
 * rail entry. Library Care opens the Library care settings area, the hub that lists them
 * beside health, repairs and duplicates (September 24, FL-71/FL-81).
 */

export type RailDestinationId =
  | 'library'
  | 'favorites'
  | 'recentlyAdded'
  | 'bestPhotos'
  | 'archive'
  | 'locked'
  | 'allAlbums'
  | 'sharedLinks'
  | 'explore'
  | 'people'
  | 'memories'
  | 'tidy'
  | 'create'
  | 'prints'
  | 'places'
  | 'tags'
  | 'folders'
  | 'documents'
  | 'allShared'
  | 'feed'
  | 'trash'
  | 'libraryCare'
  | 'automations'
  | 'settings'
  | 'support'
  // Frameleaf 2.0 can put the workspaces and Activity in the sidebar too (look-layout.ts).
  | 'boards'
  | 'studio'
  | 'clients'
  | 'activity'
  | 'sentOut';

export interface RailDestination {
  id: RailDestinationId;
  /** Key in i18n/en.json. */
  labelKey: Translations;
  icon: string;
  href: string;
  /** When true the entry is only current for its exact path, not for child routes. */
  exact?: boolean;
}

export type RailSectionId = 'library' | 'albums' | 'shared' | 'explore' | 'footer';

export interface RailSection {
  id: RailSectionId;
  /** Key in i18n/en.json, or undefined for an unlabelled group. */
  labelKey?: Translations;
  destinations: RailDestination[];
}

/**
 * What the signed-in account can currently reach. Server capabilities come from the
 * feature flags manager; the rest are the account's own feature preferences, which are
 * display choices and never an access control (hiding a destination does not revoke
 * data or API access).
 */
export interface RailCapabilities {
  /** FL-146: the account's "Recently added in navigation" choice (on by default, as in the prototype). */
  recentlyAdded: boolean;
  search: boolean;
  /** The server has the map, which Places links to. */
  map: boolean;
  trash: boolean;
  people: boolean;
  /** The account's "show Pets in sidebar" choice (on by default). */
  pets: boolean;
  memories: boolean;
  tags: boolean;
  folders: boolean;
  sharedLinks: boolean;
  /** The server has prints and books (FL-754): only once a print partner is set up. */
  prints: boolean;
}

export const defaultRailCapabilities = (): RailCapabilities => ({
  recentlyAdded: false,
  search: false,
  map: false,
  trash: false,
  people: false,
  pets: false,
  memories: false,
  tags: false,
  folders: false,
  sharedLinks: false,
  prints: false,
});

const destination = (
  id: RailDestinationId,
  labelKey: Translations,
  icon: string,
  href: string,
  options: { exact?: boolean } = {},
): RailDestination => ({ id, labelKey, icon, href, ...options });

/**
 * FL-1886: the entries an account can take out of its own sidebar besides the tools (`*.sidebarWeb`). Each is a
 * field of the `sidebar` preference named after its rail entry. Library and Settings always stay.
 */
export const SIDEBAR_PLACES = Object.freeze([
  'favorites',
  'archive',
  'locked',
  'explore',
  'places',
  'tidy',
  'create',
  'documents',
  'libraryCare',
  'automations',
  'trash',
  'support',
] as const satisfies readonly RailDestinationId[]);
const SIDEBAR_SWITCHES = [...SIDEBAR_PLACES, 'allAlbums', 'allShared', 'feed'] as const;
/** FL-2069: pages Settings lists, so the rail shows them only for an account that asked for them. */
export const SETTINGS_PLACES: readonly RailDestinationId[] = Object.freeze(['libraryCare', 'automations']);

/** The usual sidebar's counts (FL-2069). -1 lists every one. */
export const SIDEBAR_ALL = -1;
export const USUAL_SIDEBAR = Object.freeze({
  recentAlbumsCount: 5,
  albumsCount: 10,
  spacesCount: 5,
  sectionOrder: [SidebarSection.Shared, SidebarSection.Explore, SidebarSection.Albums],
});

/** The first `count` rows (every one for `SIDEBAR_ALL`), always with those `keep` picks: the open album or space. */
export const capRows = <T>(rows: readonly T[], count: number, keep: (row: T) => boolean): readonly T[] =>
  count === SIDEBAR_ALL ? rows : rows.filter((row, index) => index < count || keep(row));

/** The rail entries an account's sidebar choices hide. Display choices only: every page still opens by its address. */
export const hiddenRailDestinations = (
  sidebar: Partial<Record<(typeof SIDEBAR_SWITCHES)[number], boolean>> | undefined,
  bestPhotos = true,
): Set<RailDestinationId> =>
  new Set<RailDestinationId>([
    ...SIDEBAR_SWITCHES.filter((id) => !(sidebar?.[id] ?? !SETTINGS_PLACES.includes(id))),
    ...(bestPhotos ? [] : (['bestPhotos'] as const)),
  ]);

/**
 * `hidden`: entries the account took out of its own sidebar (`hiddenRailDestinations`). The command palette
 * passes none, so a hidden page is still found by searching. A labelled section left with nothing is dropped,
 * except Shared, whose spaces the rail adds itself. `order` is the account's order of the named sections.
 */
export const buildRailSections = (
  capabilities: RailCapabilities,
  hidden: ReadonlySet<RailDestinationId> = new Set(),
  order: readonly SidebarSection[] = USUAL_SIDEBAR.sectionOrder,
): RailSection[] => {
  const keep = (available: boolean, value: RailDestination) => (available ? [value] : []);

  const sections: RailSection[] = [
    {
      id: 'library',
      destinations: [
        destination('library', 'library', mdiImageMultipleOutline, Route.photos()),
        destination('favorites', 'favorites', mdiHeartOutline, Route.favorites()),
        ...keep(
          capabilities.recentlyAdded,
          destination('recentlyAdded', 'recently_added', mdiClockOutline, Route.recentlyAdded()),
        ),
        destination('bestPhotos', 'best_photos', mdiStarOutline, Route.bestPhotos()),
        // S-26: the rail icons are LibraryRail.jsx's (Archive `mdiArchiveOutline`, Trash `mdiDeleteOutline`).
        destination('archive', 'archive', mdiArchiveOutline, Route.archive()),
        // The one Locked view (FL-34): every item its owner locked, whatever locked it, behind
        // the PIN. Locking is metadata; nothing is relocated.
        destination('locked', 'frameleaf_locked', mdiShieldLockOutline, Route.locked()),
      ],
    },
    {
      id: 'shared',
      labelKey: 'shared',
      // The rail lists each shared space above these.
      destinations: [
        destination('feed', 'frameleaf_feed_title', mdiHomeHeart, Route.feed()),
        // FL-1809: everything shared with you (spaces, partners, albums).
        destination('allShared', 'frameleaf_rail_all_shared', mdiAccountMultipleOutline, Route.sharing(), {
          exact: true,
        }),
        ...keep(
          // A child account can't make public links; it has the page only to find and stop those from before.
          capabilities.sharedLinks && (!isChildAccount() || earlierLinks.any),
          destination('sharedLinks', 'shared_links', mdiLinkVariant, Route.sharedLinks()),
        ),
      ],
    },
    {
      id: 'explore',
      labelKey: 'explore',
      destinations: [
        ...keep(capabilities.search, destination('explore', 'explore', mdiImageSearchOutline, Route.explore())),
        // People & pets opens People, which links to Pets; it shows while either is on in the sidebar,
        // and opens Pets when People is the one turned off.
        ...keep(
          capabilities.people || capabilities.pets,
          destination(
            'people',
            'frameleaf_rail_people_pets',
            mdiAccountOutline,
            capabilities.people ? Route.people() : Route.pets(),
          ),
        ),
        // Places & map opens Places, which links to the Map; without the map it is plain Places.
        destination(
          'places',
          capabilities.map ? 'frameleaf_rail_places_map' : 'places',
          mdiMapMarkerMultipleOutline,
          Route.places(),
        ),
        ...keep(capabilities.memories, destination('memories', 'memories', mdiHistory, Route.memories())),
        // FL-971: Tidy (Rewind, cleanup queues, clutter lanes) right after Memories, as the approved mock places it.
        destination('tidy', 'tidy_title', mdiBroom, Route.tidy()),
        // FL-1082: Create (Animate and Restyle), after Memories.
        destination('create', 'frameleaf_create_title', mdiCreationOutline, Route.create()),
        // FL-1066: Prints & books, after Memories (approved mock FL-857, owner decision 9).
        ...keep(
          capabilities.prints,
          destination('prints', 'frameleaf_prints_title', mdiPrinterOutline, Route.prints()),
        ),
        destination('documents', 'frameleaf_documents_title', mdiTextBoxSearchOutline, Route.documents()),
        ...keep(capabilities.tags, destination('tags', 'tags', mdiTagMultipleOutline, Route.tags())),
        ...keep(capabilities.folders, destination('folders', 'folders', mdiFolderMultipleOutline, Route.folders())),
      ],
    },
    {
      id: 'albums',
      labelKey: 'albums',
      destinations: [destination('allAlbums', 'all_albums', mdiImageAlbum, Route.albums(), { exact: true })],
    },
    {
      id: 'footer',
      destinations: [
        // One entry into Library care, the page that lists every repair and tidying tool.
        destination('libraryCare', 'frameleaf_library_care', mdiShieldCheckOutline, Route.libraryCare()),
        destination('automations', 'automation_title', mdiRobotOutline, Route.automations()),
        ...keep(capabilities.trash, destination('trash', 'trash', mdiDeleteOutline, Route.trash())),
        destination('settings', 'settings', mdiCogOutline, Route.userSettings()),
        destination('support', 'frameleaf_support_product', mdiHandHeartOutline, Route.buy()),
      ],
    },
  ];
  const ordered = [...new Set([...order, ...USUAL_SIDEBAR.sectionOrder])];
  return [sections[0], ...ordered.flatMap((id) => sections.filter((section) => section.id === id)), sections.at(-1)!]
    .map((section) => ({ ...section, destinations: section.destinations.filter(({ id }) => !hidden.has(id)) }))
    .filter((section) => section.destinations.length > 0 || section.id === 'shared');
};

const ALSO_CURRENT: Partial<Record<RailDestinationId, string[]>> = {
  people: [pathOf(Route.pets())],
  places: [pathOf(Route.map())],
  studio: [pathOf(Route.studio())],
};

/** The rail entry a Command Center area belongs to when it is a place rather than a setting (FL-1806). */
const PLACE_OF_AREA: Partial<Record<string, RailDestinationId>> = {
  care: 'libraryCare',
  utilities: 'libraryCare',
  trash: 'trash',
};
const placeOfArea = (area: string | null, section: string | null): RailDestinationId | undefined => {
  // FL-1808, FL-1886: iCloud Photos and the phone apps belong to Import, which is part of Settings.
  if (area === 'utilities' && isImportTool(section)) {
    return undefined;
  }
  return area ? PLACE_OF_AREA[area] : undefined;
};

/**
 * Whether a destination is the current page. Child routes keep their parent current
 * (`/photos/<id>` keeps Library current), except for entries marked `exact`, where a
 * child belongs to a more specific entry (an album page belongs to its tree item, not
 * to All albums).
 */
export const isDestinationCurrent = (current: string | URL, destination: RailDestination) => {
  const url = new URL(current, 'https://frameleaf.local');
  const target = new URL(destination.href, url);
  // FL-962: the address and the destination both carry the base path; the app's own roots do not
  const path = appPath(url.pathname);
  if (path === '/user-settings') {
    // FL-1806: Library care and Trash are places with their own rail entries; Settings is
    // current everywhere else in the Command Center.
    const place = placeOfArea(url.searchParams.get('area'), url.searchParams.get('section'));
    if (destination.id === 'settings') {
      return !place;
    }
    if (['libraryCare', 'trash'].includes(destination.id)) {
      return place === destination.id;
    }
  }
  // People & pets and Places & map stand for both pages.
  const alsoCurrent = ALSO_CURRENT[destination.id];
  if (alsoCurrent?.some((root) => isWithin(path, root))) {
    return true;
  }
  // A search is the Library narrowed by it (prototype App.jsx; owner, 2026-11-05), so the rail's
  // Library entry stays current on the results and the viewer opened from them.
  if (destination.id === 'library' && isWithin(path, pathOf(Route.search()))) {
    return true;
  }
  if ([...target.searchParams].some(([key, value]) => url.searchParams.get(key) !== value)) {
    return false;
  }
  if (url.pathname === target.pathname) {
    return true;
  }
  return destination.exact ? false : url.pathname.startsWith(`${target.pathname}/`);
};

/* -------------------------------------------------------------------------- */
/* Folding rail sections (September 24 polish pass)                            */
/* -------------------------------------------------------------------------- */

/** The sections whose heading folds them away (`heading()` in LibraryRail.jsx). */
export const FOLDABLE_RAIL_SECTIONS: readonly RailSectionId[] = Object.freeze(['shared', 'explore', 'albums']);

/** The prototype's per-device key (`CLOSED_KEY` in LibraryRail.jsx). */
export const RAIL_CLOSED_SECTIONS_KEY = 'frameleaf.rail.closedSections';
/** Frameleaf 2.0 folds its own sections, so neither look changes the other. */
export const LOOK2_CLOSED_SECTIONS_KEY = 'frameleaf.look2.closedSections';

const isFoldable = (value: unknown): value is RailSectionId =>
  typeof value === 'string' && FOLDABLE_RAIL_SECTIONS.includes(value as RailSectionId);

/**
 * The sections folded on this device. Anything unreadable (no storage, a private window, a value
 * another version wrote) reads as "everything open", because this is a convenience only.
 */
export const readClosedRailSections = (
  storage: Pick<Storage, 'getItem'> | undefined,
  key = RAIL_CLOSED_SECTIONS_KEY,
  usual: RailSectionId[] = [],
): RailSectionId[] => {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null');
    return Array.isArray(value) ? [...new Set(value.filter((item) => isFoldable(item)))] : usual;
  } catch {
    return usual;
  }
};

/** Folds or unfolds one section and remembers the result on this device. */
export const toggleRailSection = (
  closed: readonly RailSectionId[],
  id: RailSectionId,
  storage?: Pick<Storage, 'setItem'>,
  key = RAIL_CLOSED_SECTIONS_KEY,
): RailSectionId[] => {
  const next = closed.includes(id) ? closed.filter((item) => item !== id) : [...closed, id];
  try {
    storage?.setItem(key, JSON.stringify(next));
  } catch {
    // Per-device convenience only; the rail still folds for this visit.
  }
  return next;
};

/* -------------------------------------------------------------------------- */
/* Phone tab bar (September 24, second pass #7)                                */
/* -------------------------------------------------------------------------- */

export type TabBarId = 'library' | 'memories' | 'albums' | 'shared' | 'search';

/** Trash is drawn by the Settings page but stands with the library: in 2.0 it has the library's search and tab bar. */
export const isTrashPage = (url: { pathname: string; searchParams: Pick<URLSearchParams, 'get'> }): boolean =>
  isSettingsRoute(appPath(url.pathname)) && url.searchParams.get('area') === 'trash';

/**
 * Studio, Clients and the settings screens have no tab bar (`!["studio", "admin", "review",
 * "photography", …]` in App.jsx).
 */
export const showsTabBar = (pathname: string): boolean =>
  !isWithin(pathname, pathOf(Route.studio())) &&
  !isWithin(pathname, pathOf(Route.photography())) &&
  !isSettingsRoute(pathname);

/**
 * The tab that is current, as App.jsx's tab bar decides it: Memories on its screen, Albums on the
 * albums index, Shared on the page of everything shared (FL-2069), Search on its page, and Library on the
 * prototype's "library" screen — the library itself and every named collection, album or space
 * opened from it, but not People, Explore or the other screens the ☰ drawer reaches.
 */
export const currentTab = (pathname: string): TabBarId | null => {
  if (isWithin(pathname, pathOf(Route.memories()))) {
    return 'memories';
  }
  if (pathname === pathOf(Route.albums())) {
    return 'albums';
  }
  if (pathname === pathOf(Route.sharing())) {
    return 'shared';
  }
  if (isWithin(pathname, pathOf(Route.search()))) {
    return 'search';
  }
  if (isWithin(pathname, pathOf(Route.explore())) || isWithin(pathname, pathOf(Route.pets()))) {
    return null;
  }
  return isLibraryPage(pathname) ? 'library' : null;
};
