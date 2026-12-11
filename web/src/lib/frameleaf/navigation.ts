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
 * Clients (the photography-studio suite, formerly Photography) always sits in the top bar between
 * Boards and Studio (FL-1806, approved 2026-11-26): until the account starts using it, the page
 * opens its introduction (`ClientsIntro.jsx`).
 */

export type PrimaryDestinationId = 'library' | 'pro' | 'clients' | 'studio' | 'activity';

export interface PrimaryDestination {
  id: PrimaryDestinationId;
  /** Key in i18n/en.json. */
  labelKey: Translations;
  icon: string;
  href: string;
}

export const buildPrimaryDestinations = (): PrimaryDestination[] => [
  { id: 'library', labelKey: 'library', icon: mdiImageMultipleOutline, href: Route.photos() },
  { id: 'pro', labelKey: 'frameleaf_pro_title', icon: mdiViewDashboardOutline, href: withBase('/pro') },
  { id: 'clients', labelKey: 'frameleaf_photography', icon: mdiCameraIris, href: Route.photography() },
  { id: 'studio', labelKey: 'frameleaf_studio_title', icon: mdiMovieEditOutline, href: Route.studioProjects() },
  { id: 'activity', labelKey: 'activity', icon: mdiProgressClock, href: Route.activity() },
];

/**
 * The sections that head the phone ☰ menu (UI review 2026-10-30 #8): phones have no top tabs, so
 * every section but Library (which the tab bar and the rail below already cover) opens from here.
 */
export const buildPhoneMenuDestinations = (): PrimaryDestination[] =>
  buildPrimaryDestinations().filter(({ id }) => id !== 'library');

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
 * Index pages the prototype's own "collections" screen (`setScreen("collections")` in App.jsx):
 * browsing every album or every shared space. The switcher leaves Library uncurrent there.
 * Opening one specific album or space (`navigateCollection` in App.jsx) lands back on the
 * library screen, so only the index itself — not its children — is excluded.
 */
const LIBRARY_INDEX_ROOTS = new Set([pathOf(Route.albums()), pathOf(Route.sharing())]);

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
 * `people` is the prototype's "people" screen, in the Library-highlight set — but only its list.
 * Opening one person (`openPerson` in App.jsx) switches to a separate "person" screen that the
 * switcher leaves uncurrent, unlike every other library child route above.
 */
const PEOPLE_ROOT = pathOf(Route.people());

/**
 * Which workspace the current page belongs to, for the switcher's current state.
 *
 * Studio covers the project library and the editor (`/studio`, `/studio/projects`); Activity
 * covers its own page. Settings and administration belong to none. Library is current on its own
 * screens and "people"/"explore", exactly as the prototype's `.primary-nav` decides it in
 * App.jsx (`screen === value || (value === "library" && ["people", "explore"].includes(screen))`).
 * Every other screen the prototype has — Places, Map, Memories, Tags, Folders, the all-albums and
 * all-spaces indexes, a person's own page, a partner's library, Buy, Automations, Trash, Utilities —
 * leaves the switcher without a current item there too, even though the rail still navigates them.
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
  if (pathname === PEOPLE_ROOT) {
    return 'library';
  }
  if (proContext && (LIBRARY_INDEX_ROOTS.has(pathname) || LIBRARY_ROOTS.some((root) => isWithin(pathname, root)))) {
    return 'pro';
  }
  if (LIBRARY_INDEX_ROOTS.has(pathname)) {
    return null;
  }
  if (LIBRARY_ROOTS.some((root) => isWithin(pathname, root))) {
    return 'library';
  }
  return null;
};

/**
 * Frameleaf rail destinations (FL-30).
 *
 * The order and grouping come from the September 24, 2026 polish pass of the interaction
 * requirements ("Navigation rail") and from `design/frameleaf/template/src/LibraryRail.jsx`:
 *
 *   Library, Favorites, Recently added, Best Photos, Archive, Locked
 *   Explore: Explore, People & pets, Places & map, Memories, Tidy, Documents, Tags, Folders
 *   Albums (+ New album): All albums, each collection with its albums, All shared, Shared links
 *   Shared spaces (+ New shared space)
 *   Library care, Automations, Trash, Settings, Support
 *
 * FL-1806 (approved 2026-11-26): the rail has no Tools section. Clients is always in the top bar
 * and RAW support opens from Clients. "People & pets" opens
 * People and "Places & map" opens Places (Pets and the Map are one click from each). Library
 * care and Trash are places: they open beside this rail, not inside Settings. Import is back in
 * Settings (FL-1886), and an account can take any entry but Library and Settings out of its rail.
 *
 * FL-1969: Workflows became Automations, a page of its own reached from the rail beside Library care.
 * It has no sidebar choice of its own yet, so it always shows.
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
  | 'support';

export interface RailDestination {
  id: RailDestinationId;
  /** Key in i18n/en.json. */
  labelKey: Translations;
  icon: string;
  href: string;
  /** When true the entry is only current for its exact path, not for child routes. */
  exact?: boolean;
}

export type RailSectionId = 'library' | 'albums' | 'spaces' | 'explore' | 'footer';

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
  'documents',
  'libraryCare',
  'trash',
  'support',
] as const satisfies readonly RailDestinationId[]);
const SIDEBAR_SWITCHES = [...SIDEBAR_PLACES, 'allAlbums', 'allShared'] as const;

/** The rail entries an account's sidebar choices hide. Display choices only: every page still opens by its address. */
export const hiddenRailDestinations = (
  sidebar: Partial<Record<(typeof SIDEBAR_SWITCHES)[number], boolean>> | undefined,
  bestPhotos = true,
): Set<RailDestinationId> =>
  new Set<RailDestinationId>([
    ...SIDEBAR_SWITCHES.filter((id) => sidebar?.[id] === false),
    ...(bestPhotos ? [] : (['bestPhotos'] as const)),
  ]);

/**
 * `hidden`: entries the account took out of its own sidebar (`hiddenRailDestinations`). The command palette
 * passes none, so a hidden page is still found by searching. A labelled section left with nothing is dropped,
 * except Shared spaces, whose entries the rail adds itself.
 */
export const buildRailSections = (
  capabilities: RailCapabilities,
  hidden: ReadonlySet<RailDestinationId> = new Set(),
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
        destination('documents', 'frameleaf_documents_title', mdiTextBoxSearchOutline, Route.documents()),
        ...keep(capabilities.tags, destination('tags', 'tags', mdiTagMultipleOutline, Route.tags())),
        ...keep(capabilities.folders, destination('folders', 'folders', mdiFolderMultipleOutline, Route.folders())),
      ],
    },
    {
      id: 'albums',
      labelKey: 'albums',
      destinations: [
        destination('allAlbums', 'all_albums', mdiImageAlbum, Route.albums(), { exact: true }),
        // FL-1809: everything shared with you (spaces, partners, albums) had no way in from the rail.
        destination('allShared', 'frameleaf_rail_all_shared', mdiAccountMultipleOutline, Route.sharing(), {
          exact: true,
        }),
        ...keep(
          capabilities.sharedLinks,
          destination('sharedLinks', 'shared_links', mdiLinkVariant, Route.sharedLinks()),
        ),
      ],
    },
    {
      id: 'spaces',
      labelKey: 'frameleaf_shared_spaces',
      // FL-861: Family feed heads the shared spaces section; the rail fills each space beneath it.
      destinations: [destination('feed', 'frameleaf_feed_title', mdiHomeHeart, Route.feed())],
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
  return sections
    .map((section) => ({ ...section, destinations: section.destinations.filter(({ id }) => !hidden.has(id)) }))
    .filter((section) => section.destinations.length > 0 || section.id === 'spaces');
};

const ALSO_CURRENT: Partial<Record<RailDestinationId, string[]>> = {
  people: [pathOf(Route.pets())],
  places: [pathOf(Route.map())],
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
export const FOLDABLE_RAIL_SECTIONS: readonly RailSectionId[] = Object.freeze(['explore', 'albums', 'spaces']);

/** The prototype's per-device key (`CLOSED_KEY` in LibraryRail.jsx). */
export const RAIL_CLOSED_SECTIONS_KEY = 'frameleaf.rail.closedSections';

const isFoldable = (value: unknown): value is RailSectionId =>
  typeof value === 'string' && FOLDABLE_RAIL_SECTIONS.includes(value as RailSectionId);

/**
 * The sections folded on this device. Anything unreadable (no storage, a private window, a value
 * another version wrote) reads as "everything open", because this is a convenience only.
 */
export const readClosedRailSections = (storage: Pick<Storage, 'getItem'> | undefined): RailSectionId[] => {
  try {
    const value: unknown = JSON.parse(storage?.getItem(RAIL_CLOSED_SECTIONS_KEY) ?? '[]');
    return Array.isArray(value) ? [...new Set(value.filter((item) => isFoldable(item)))] : [];
  } catch {
    return [];
  }
};

/** Folds or unfolds one section and remembers the result on this device. */
export const toggleRailSection = (
  closed: readonly RailSectionId[],
  id: RailSectionId,
  storage?: Pick<Storage, 'setItem'>,
): RailSectionId[] => {
  const next = closed.includes(id) ? closed.filter((item) => item !== id) : [...closed, id];
  try {
    storage?.setItem(RAIL_CLOSED_SECTIONS_KEY, JSON.stringify(next));
  } catch {
    // Per-device convenience only; the rail still folds for this visit.
  }
  return next;
};

/* -------------------------------------------------------------------------- */
/* Phone tab bar (September 24, second pass #7)                                */
/* -------------------------------------------------------------------------- */

export type TabBarId = 'library' | 'memories' | 'albums' | 'search';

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
 * collections index (every album and every shared space), Search on its page, and Library on the
 * prototype's "library" screen — the library itself and every named collection, album or space
 * opened from it, but not People, Explore or the other screens the ☰ drawer reaches.
 */
export const currentTab = (pathname: string): TabBarId | null => {
  if (isWithin(pathname, pathOf(Route.memories()))) {
    return 'memories';
  }
  if (LIBRARY_INDEX_ROOTS.has(pathname)) {
    return 'albums';
  }
  if (isWithin(pathname, pathOf(Route.search()))) {
    return 'search';
  }
  if (
    isWithin(pathname, pathOf(Route.explore())) ||
    isWithin(pathname, PEOPLE_ROOT) ||
    isWithin(pathname, pathOf(Route.pets()))
  ) {
    return null;
  }
  return currentPrimaryDestination(pathname) === 'library' ? 'library' : null;
};
