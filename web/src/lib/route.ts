import {
  getBaseUrl,
  IntegrityReport,
  QueueName,
  type MediaHealthStatus,
  type MetadataSearchDto,
  type SmartSearchDto,
} from '@frameleaf/sdk';
import { asQueryString } from '@frameleaf/ui/common';
import { omitBy } from 'lodash-es';
import { OpenQueryParam, QueryParameter, type SharedLinkTab } from '$lib/constants';
import { printsSearch, type PrintsRoute } from '$lib/frameleaf/prints/route';
import {
  analyticsAreaPath,
  areaForSection,
  commandCenterPath,
  serverSectionKey as legacyServerSectionKey,
} from '$lib/frameleaf/settings-areas';
import { studioHandoffQuery } from '$lib/frameleaf/studio/handoff';
import { utilitiesPath } from '$lib/frameleaf/utilities';
import { appPath, withBase } from '$lib/utils/base-path';

/** The sections of the Command Center's Maintenance area (FL-71), as the old maintenance page's `isOpen` named them. */
export const MAINTENANCE_SECTIONS = ['mode', 'backups', 'integrity'] as const;
export type MaintenanceSectionKey = (typeof MAINTENANCE_SECTIONS)[number];
export const asMaintenanceSection = (value: string | null | undefined): MaintenanceSectionKey | undefined =>
  MAINTENANCE_SECTIONS.find((key) => key === value);

/** The server settings section an `isOpen` key opens; the OAuth group sits in the sign-in methods form. */
const serverSectionKey = (key: string) =>
  key === OpenQueryParam.OAUTH ? 'authentication' : legacyServerSectionKey(key);

const asQueueSlug = (name: QueueName) => {
  return name.replaceAll(/[A-Z]/g, (m) => '-' + m.toLowerCase());
};

export const fromQueueSlug = (slug: string): QueueName | undefined => {
  const name = slug.replaceAll(/-([a-z])/g, (_, c) => c.toUpperCase());
  if (Object.values(QueueName).includes(name as QueueName)) {
    return name as QueueName;
  }
};

/** The path as the router matches it, so `/%61uth/logout` is read as `/auth/logout`; null when malformed. */
const routerPath = (pathname: string) => {
  try {
    return pathname
      .split('%25')
      .map((part) => decodeURI(part))
      .join('%25');
  } catch {
    return null;
  }
};

const isSignInPage = (pathname: string) => {
  const path = routerPath(appPath(pathname));
  return path === null || (/^\/auth(?:\/|$)/.test(path) && !/^\/auth\/allow-(?:extension|app)\/?$/.test(path));
};

const routes = {
  /** `shoot` opens that shoot; `section: 'galleries'` opens its galleries (the editor's Proof, FL-420). */
  photography: (params?: { shoot?: string; section?: 'galleries' }) => '/photography' + asQueryString(params),
  /**
   * The RAW develop editor for a shoot (FL-420, PhotographyEditor.jsx): `photo` is the one to open
   * first, `only` a comma-separated choice of photos (else every RAW photo of the shoot).
   */
  photographyDevelop: (params: { shoot: string; photo?: string; only?: string }) =>
    '/photography/develop' + asQueryString(params),
  /** Universal RAW support under Library Care (FL-420, RawLibraryCare.jsx). */
  rawSupport: () => '/raw-support',

  // activity
  /** The durable job feed (FL-104). Renders, restorations, transfers and bulk operations. */
  activity: (params?: { filter?: 'all' | 'running' | 'done' | 'failed' }) => '/activity' + asQueryString(params),

  // auth
  login: (params?: { continue?: string; autoLaunch?: 0 | 1 }) => '/auth/login' + asQueryString(params),
  logout: (params?: { continue?: string }) => '/auth/logout' + asQueryString(params),
  register: () => '/auth/register',
  /** FL-876: "Request an account", linked from the sign-in page while the server takes requests. */
  requestAccount: () => '/auth/request-account',
  changePassword: (params?: { local?: string; continue?: string }) => '/auth/change-password' + asQueryString(params),
  onboarding: (params?: { step?: string; continue?: string }) => '/auth/onboarding' + asQueryString(params),
  pinPrompt: (params?: { continue?: string }) => '/auth/pin-prompt' + asQueryString({ continue: params?.continue }),

  // albums
  albums: () => '/albums',
  /** FL-1300: the Magic Albums cleanup review, opened from the banner and Library Care. */
  albumCleanup: () => '/albums/cleanup',
  /**
   * The Albums page with its create dialog open, as the rail's "+" does (LibraryRail.jsx `onSave`,
   * `onNewSpace`). The page consumes the request and drops it from the address, so opening All
   * albums later never replays it.
   */
  newAlbum: ({ kind }: { kind: 'album' | 'space' }) => `/albums?create=${kind}`,
  viewAlbum: ({ id }: { id: string }) => `/albums/${id}`,
  viewAlbumAsset: ({ albumId, assetId }: { albumId: string; assetId: string }) =>
    `/albums/${albumId}/photos/${assetId}`,

  // buy
  buy: () => '/buy',

  // explore
  explore: () => '/explore',
  places: () => '/places',

  // frames
  /** FL-848: frame mode, photos full screen on this device. */
  frame: () => '/frame',

  // folders
  folders: (params?: { path?: string }) => '/folders' + asQueryString(params),

  // libraries
  // FL-78: Libraries is an area of the Command Center, as in the design template; the
  // `/admin/library-management` addresses redirect here.
  libraries: () => commandCenterPath('libraries'),
  newLibrary: () => commandCenterPath('libraries', undefined, { new: 1 }),
  viewLibrary: ({ id }: { id: string }) => commandCenterPath('libraries', undefined, { selected: `library:${id}` }),
  editLibrary: ({ id }: { id: string }) =>
    commandCenterPath('libraries', undefined, { selected: `library:${id}`, edit: 1 }),

  // maintenance
  maintenanceMode: (params?: { continue?: string }) => '/maintenance' + asQueryString(params),

  // map
  map: (point?: { zoom: number; lat: number; lng: number }) =>
    '/map' + (point ? `#${point.zoom}/${point.lat}/${point.lng}` : ''),
  /** FL-1019: the Map, with the panel for naming a new place open. */
  mapNaming: () => '/map?naming=1',
  /** The Map screen scoped to one album's located items (prototype `setMapScope("collection")`). */
  mapAlbum: ({ id }: { id: string }) => '/map' + asQueryString({ albumId: id }),

  // memories
  memories: (params?: { isSaved?: boolean }) => '/memories' + asQueryString(params),
  viewMemory: ({ id, ...params }: { id: string; assetId?: string; isSaved?: boolean }) =>
    `/memories/${id}` + asQueryString(params),
  viewMemoryAsset: ({ id, assetId, ...params }: { id: string; assetId: string; isSaved?: boolean }) =>
    `/memories/${id}/photos/${assetId}` + asQueryString({ assetId, ...params }),

  // prints & books (FL-1066): one page whose view and flow are in the query (lib/frameleaf/prints/route.ts)
  prints: (route?: PrintsRoute) => '/prints' + (route ? printsSearch(route) : ''),

  // tidy (FL-971, FL-975, FL-992): the daily Rewind, the cleanup queues and the clutter lanes
  tidy: () => '/tidy',
  tidyRewind: () => '/tidy/rewind',
  tidyLane: ({ lane }: { lane: string }) => `/tidy/lanes/${encodeURIComponent(lane)}`,
  /** Library care › Tidy up (FL-1470), which suggests clutter for the Archive; Tidy links to it. */
  tidyUp: () => commandCenterPath('care', 'tidy-up'),

  // partners
  viewPartner: ({ id }: { id: string }) => `/partners/${id}`,

  // people
  people: () => '/people',
  viewPerson: ({ id }: { id: string }, params?: { previousRoute?: string; action?: 'merge' }) =>
    `/people/${id}` + asQueryString(params),
  /** FL-981: the family tree, starting from `root` (a person) or else from the person who is the caller. */
  familyTree: (params?: { root?: string }) => '/people/family-tree' + asQueryString(params),

  // create (FL-1082): Animate and Restyle
  create: () => '/create',

  // documents (FL-63)
  documents: (params?: { query?: string }) => '/documents' + asQueryString(params),
  viewDocumentAsset: ({ id }: { id: string }) => `/documents/photos/${id}`,

  // wildlife names (FL-1002): the photos with one name, or with any name in one group
  wildlife: (params?: { name?: string; group?: string }) => '/wildlife' + asQueryString(params),

  // pets
  pets: () => '/pets',
  viewPet: ({ id }: { id: string }) => `/pets/${id}`,

  // photos
  /** `area` is a map area (`west,south,east,north`) from the Map screen's "Search this area". */
  photos: (params?: { at?: string; area?: string }) => '/photos' + asQueryString(params),
  // Encoded: `/link?id=../auth/logout` must not resolve to another page.
  viewAsset: ({ id }: { id: string }) => `/photos/${encodeURIComponent(id)}`,
  recentlyAdded: (params?: { at?: string }) => '/recently-added' + asQueryString(params),
  viewRecentlyAddedAsset: ({ id }: { id: string }) => `/recently-added/${id}`,
  bestPhotos: (params?: { page?: number; limit?: number; minScore?: number }) => '/best-photos' + asQueryString(params),
  viewBestPhotosAsset: ({ id }: { id: string }) => `/best-photos/photos/${id}`,
  archive: (params?: { at?: string }) => '/archive' + asQueryString(params),
  favorites: () => '/favorites',
  // FL-34: `reason` narrows the Locked view by why items are locked; left out, it shows them all
  locked: (params?: { reason?: string; at?: string }) => '/locked' + asQueryString(params),
  suppressed: (params?: { tab?: 'timeline' | 'albums' }) => '/suppressed' + asQueryString(params),
  suppressedAlbum: ({ id }: { id: string }) => `/suppressed/albums/${id}`,
  // FL-71: the account's Trash is a Command Center area (the rail's Trash opens it); `/trash` redirects.
  trash: () => commandCenterPath('trash', 'contents'),
  viewTrashedAsset: ({ id }: { id: string }) => commandCenterPath('trash', 'contents', { assetId: id }),

  // search
  search: (dto?: MetadataSearchDto | SmartSearchDto) => {
    const metadata = omitBy(dto ?? {}, (value) => value === undefined);
    const query = Object.keys(metadata).length === 0 ? undefined : JSON.stringify(metadata);
    return `/search` + asQueryString({ query });
  },

  /** The search page with Frameleaf Assistant, whatever the person's classic search choice. */
  askAssistant: () => '/search?assistant=1',

  // sharing
  sharing: () => '/sharing',
  /** FL-861: family feed of new shared photos, partner arrivals, comments, likes and reactions. */
  feed: () => '/feed',
  /** One shared space: its photos, linked albums, people, places, activity and members. */
  viewSharedSpace: ({ id }: { id: string }) => `/sharing/${id}`,
  /** One item in a shared space's own viewer; next and previous stay inside the space. */
  viewSharedSpaceAsset: ({ spaceId, assetId }: { spaceId: string; assetId: string }) =>
    `/sharing/${spaceId}/photos/${assetId}`,

  // shared links
  sharedLinks: (params?: { filter?: SharedLinkTab; edit?: string }) => '/shared-links' + asQueryString(params),
  /** Editing is the list's Frameleaf form (AL-23); the old `/shared-links/{id}/edit` address redirects here. */
  editSharedLink: ({ id }: { id: string }) => '/shared-links' + asQueryString({ edit: id }),
  viewSharedLink: ({ slug, key }: { slug?: string | null; key: string }) =>
    slug ? `/s/${encodeURIComponent(slug)}` : `/share/${key}`,

  // imports
  /** The Google Photos import dialog in Command Center → Backup & import (FL-83), optionally on one import. */
  takeout: (params?: { import?: string }) =>
    commandCenterPath('backup', 'takeout', { workflow: 'import', import: params?.import }),

  // settings
  /**
   * The Command Center (FL-71), one address for every account. A bare `isOpen` key names one of the
   * account's own sections, as it did on the old personal settings page.
   */
  userSettings: (params?: { isOpen?: OpenQueryParam }) => '/user-settings' + asQueryString(params),

  // system
  /**
   * A server settings section of the Command Center, with its area named so the key cannot be read
   * as an account section. `openSetting` drills past the section into a control within it (e.g. the
   * enrichment workbench trigger inside the machine-learning section) that reads the same-named
   * query param on mount. See the Jobs manager's "Enrichment tasks" entry (FL-59).
   */
  systemSettings: (params?: { isOpen?: OpenQueryParam; openSetting?: string }) =>
    // The OAuth group is part of the sign-in methods form (Access & security).
    commandCenterPath(
      params?.isOpen ? areaForSection(serverSectionKey(params.isOpen)) : undefined,
      params?.isOpen ? serverSectionKey(params.isOpen) : undefined,
      {
        isOpen: params?.isOpen,
        [QueryParameter.OPEN_SETTING]: params?.openSetting,
      },
    ),
  /** Library analytics in the command center (FL-79); `/admin/server-status` redirects here. */
  libraryAnalytics: (params?: { scope?: string; range?: string }) => analyticsAreaPath(params),
  // FL-71: the old administration pages are Command Center sections; their addresses redirect.
  // FL-413: per-account merging is retired; identical files merge automatically (Duplicates)
  physicalDeduplication: () => commandCenterPath('care', 'duplicates'),
  /** Maintenance (FL-71): the area's directory, or one of its sections (mode, database backups, integrity checks). */
  systemMaintenance: (params?: { section?: MaintenanceSectionKey; continue?: string }) =>
    commandCenterPath('maintenance', params?.section, { continue: params?.continue }),
  /** Processing destinations (FL-110): where machine-learning work may run, with consent and cost controls. */
  systemProcessingDestinations: () => commandCenterPath('processing', 'computers'),
  /** Computers (FL-364): this server and every computer that helps it. */
  computers: () => commandCenterPath('processing', 'computers'),
  /** Workers & endpoints (FL-72) is part of Computers; older callers keep this name. */
  systemWorkers: () => commandCenterPath('processing', 'computers'),
  systemMaintenanceIntegrityReport: ({ reportType }: { reportType: IntegrityReport }) =>
    commandCenterPath('maintenance', 'integrity', { report: reportType }),

  // studio
  /**
   * Opening Studio, optionally with a project and the "make a movie" selection. The query
   * is built by `studioHandoffQuery` so the link and the route's parser stay one contract.
   */
  studio: (params?: {
    projectId?: string | null;
    assetIds?: readonly string[];
    restorationIds?: readonly string[];
    returnTo?: string | null;
    at?: { num: number; den: number } | null;
  }) => '/studio' + studioHandoffQuery(params ?? {}),
  /** The Studio project library (FL-91): every project, the archive and the trash. */
  studioProjects: (params?: { shelf?: 'active' | 'archived' | 'trashed' }) =>
    '/studio/projects' +
    asQueryString(params?.shelf && params.shelf !== 'active' ? { shelf: params.shelf } : undefined),

  // tags
  tags: (params?: { path?: string }) => '/tags' + asQueryString(params),

  // users
  users: () => commandCenterPath('users', 'accounts'),
  newUser: () => commandCenterPath('users', 'accounts', { new: 1 }),
  viewUser: ({ id }: { id: string }) => commandCenterPath('users', 'accounts', { user: id }),
  editUser: ({ id }: { id: string }) => commandCenterPath('users', 'accounts', { user: id, edit: 1 }),
  // FL-805: one household group's page, opened in place of the Users list.
  viewUserGroup: ({ id }: { id: string }) => commandCenterPath('users', 'accounts', { group: id }),
  // FL-824: the household Activity log, for everyone or narrowed to one account.
  activityLog: (params: { who?: string } = {}) =>
    commandCenterPath('users', 'accounts', { show: 'activity', who: params.who }),

  // utilities
  // FL-1807: the Tools directory is gone; its address opens Library care.
  utilities: () => commandCenterPath('care'),
  // The rail's Library care opens the Library care area, the hub for fixes (September 24).
  libraryCare: () => commandCenterPath('care'),
  // FL-1808: the one Import page, every way to bring photos in (the rail footer's Import).
  importPlace: () => commandCenterPath('backup'),
  duplicatesUtility: (params?: { index?: number }) => utilitiesPath('duplicates', params),
  largeFileUtility: () => utilitiesPath('large-files'),
  livePhotosUtility: () => utilitiesPath('live-photos'),
  geolocationUtility: () => utilitiesPath('geolocation'),
  locationHistoryUtility: () => utilitiesPath('location-history'),
  icloudSyncUtility: () => utilitiesPath('icloud'),
  missingMediaUtility: (params?: { status?: MediaHealthStatus }) => utilitiesPath('missing-media', params),
  corruptMediaUtility: (params?: { status?: MediaHealthStatus }) => utilitiesPath('corrupt-media', params),

  downloadsUtility: () => utilitiesPath('downloads'),

  // automations (FL-1969): a page of its own. `automation` is an automation's id, or `new` for a blank one,
  // one built from `template`, or one copied from a search (`workflowQuery`) or an album (`workflowAlbum`).
  automations: (params?: {
    automation?: string;
    template?: string;
    workflowQuery?: string;
    workflowName?: string;
    workflowAlbum?: string;
  }) => '/automations' + asQueryString(params),
  // Workflows became Automations; the old names open the new page.
  workflows: () => '/automations',
  viewWorkflow: ({ id }: { id: string }) => '/automations' + asQueryString({ automation: id }),

  // render workers
  renderWorkers: () => commandCenterPath('processing', 'computers'),

  // queues
  queues: () => commandCenterPath('processing', 'queues'),
  /** FL-159: Compute & jobs → Frameleaf Cloud. */
  cloudMl: () => commandCenterPath('cloud', 'cloud-processing'),
  /** FL-159: Compute & jobs → Hardware & GPU. */
  hardware: () => commandCenterPath('processing', 'hardware'),
  /** One queue in the Job manager, optionally on one of its job-state tabs (active, waiting, failed, history). */
  viewQueue: ({ name, tab }: { name: QueueName; tab?: string }) =>
    commandCenterPath('processing', 'queues', { queue: asQueueSlug(name), tab }),

  // integrity checks
  integrityReportFile: (reportId: string) => `${getBaseUrl()}/admin/integrity/report/${reportId}/file`,
  integrityReportCsv: (reportType: IntegrityReport) => `${getBaseUrl()}/admin/integrity/report/${reportType}/csv`,

  // continue helper for ensuring same-origin URLs
  /**
   * FL-146: the in-app page to land on after first-time setup, as a path. The Library when the target
   * is another sign-in page (setup again, logout) or a path the router would read as another host.
   * The extension's and connected apps' Allow pages go through, as for `continue` (FL-1771): a forced
   * password change or onboarding no longer loses the request; the page still asks for Allow.
   */
  setupContinue: (target: string | URL, base: string | URL): string => {
    const resolved = new URL(String(target), base);
    const path = routerPath(resolved.pathname);
    return path === null || /^\/[/\\]/.test(path) || isSignInPage(resolved.pathname)
      ? withBase('/photos')
      : resolved.pathname + resolved.search + resolved.hash;
  },

  /**
   * A same-origin address to land on, or the fallback. Another sign-in page is never a landing
   * (`?continue=/auth/logout` would sign the visitor out on a single GET); the Allow pages of the
   * extension (FL-655) and of connected apps (FL-860) are the `/auth` targets a sign-in continues to.
   */
  continue: (url: string | null, fallback: string): string | URL => {
    let resolved: URL;
    try {
      resolved = new URL(url ?? fallback, document.baseURI);
    } catch {
      return fallback;
    }

    if (resolved.origin !== location.origin || isSignInPage(resolved.pathname)) {
      return fallback;
    }

    return resolved;
  },
};

/** Entries that are not app pages: API addresses (already under the base) and the same-origin checks. */
const NOT_PAGES = new Set<keyof typeof routes>([
  'integrityReportFile',
  'integrityReportCsv',
  'setupContinue',
  'continue',
]);

/**
 * Every app address, as the browser opens it: FL-962 puts each page under the base path (`/photos/...`
 * behind a reverse proxy); at the root they are unchanged. Build addresses here, not by hand.
 */
export const Route = Object.fromEntries(
  Object.entries(routes).map(([key, build]) => [
    key,
    NOT_PAGES.has(key as keyof typeof routes)
      ? build
      : (...args: unknown[]) => withBase((build as (...args: unknown[]) => string)(...args)),
  ]),
) as typeof routes;
