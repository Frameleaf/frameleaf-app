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
  serverSectionKey as resolveLegacyServerSection,
} from '$lib/frameleaf/settings-areas';
import { studioHandoffQuery } from '$lib/frameleaf/studio/handoff';
import { utilitiesPath } from '$lib/frameleaf/utilities';
import { appPath, withBase } from '$lib/utils/base-path';

/** Command Center Maintenance area sections (FL-71). */
export const MAINTENANCE_SECTIONS = ['mode', 'backups', 'integrity'] as const;
export type MaintenanceSectionKey = (typeof MAINTENANCE_SECTIONS)[number];

export const asMaintenanceSection = (value: string | null | undefined): MaintenanceSectionKey | undefined =>
  MAINTENANCE_SECTIONS.find((section) => section === value);

const toQueueSlug = (name: QueueName): string => name.replaceAll(/[A-Z]/g, (upper) => `-${upper.toLowerCase()}`);

export const fromQueueSlug = (slug: string): QueueName | undefined => {
  const camel = slug.replaceAll(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return Object.values(QueueName).includes(camel as QueueName) ? (camel as QueueName) : undefined;
};

const resolveServerSectionKey = (key: string): string =>
  key === OpenQueryParam.OAUTH ? 'authentication' : resolveLegacyServerSection(key);

const decodeRouterPathname = (pathname: string): string | null => {
  try {
    return pathname
      .split('%25')
      .map((segment) => decodeURI(segment))
      .join('%25');
  } catch {
    return null;
  }
};

const AUTH_PREFIX_RE = /^\/auth(?:\/|$)/;
const ALLOW_CLIENT_PATH_RE = /^\/auth\/allow-(?:extension|app)\/?$/;
const PROTOCOL_RELATIVE_RE = /^\/[/\\]/;

const isDisallowedAuthLanding = (pathname: string): boolean => {
  const decoded = decodeRouterPathname(appPath(pathname));
  if (decoded === null) {
    return true;
  }
  return AUTH_PREFIX_RE.test(decoded) && !ALLOW_CLIENT_PATH_RE.test(decoded);
};

const rawRoutes = {
  // photography & RAW develop (FL-420)
  photography: (params?: { shoot?: string; section?: 'galleries' }) => `/photography${asQueryString(params)}`,
  photographyDevelop: (params: { shoot: string; photo?: string; only?: string }) =>
    `/photography/develop${asQueryString(params)}`,
  rawSupport: () => '/raw-support',

  // durable job feed (FL-104)
  activity: (params?: { filter?: 'all' | 'running' | 'done' | 'failed' }) => `/activity${asQueryString(params)}`,

  // authentication & account onboarding
  login: (params?: { continue?: string; autoLaunch?: 0 | 1 }) => `/auth/login${asQueryString(params)}`,
  logout: (params?: { continue?: string }) => `/auth/logout${asQueryString(params)}`,
  register: () => '/auth/register',
  requestAccount: () => '/auth/request-account',
  changePassword: (params?: { local?: string; continue?: string }) => `/auth/change-password${asQueryString(params)}`,
  onboarding: (params?: { step?: string; continue?: string }) => `/auth/onboarding${asQueryString(params)}`,
  pinPrompt: (params?: { continue?: string }) => `/auth/pin-prompt${asQueryString({ continue: params?.continue })}`,

  // albums
  albums: () => '/albums',
  albumCleanup: () => '/albums/cleanup',
  newAlbum: ({ kind }: { kind: 'album' | 'space' }) => `/albums?create=${kind}`,
  viewAlbum: ({ id }: { id: string }) => `/albums/${id}`,
  viewAlbumAsset: ({ albumId, assetId }: { albumId: string; assetId: string }) =>
    `/albums/${albumId}/photos/${assetId}`,

  // purchase
  buy: () => '/buy',

  // explore & places
  explore: () => '/explore',
  /** `place` opens one place's own page (Frameleaf 2.0). */
  places: (params?: { place?: string }) => `/places${asQueryString(params)}`,

  // frame mode (FL-848)
  frame: () => '/frame',

  // folders
  folders: (params?: { path?: string }) => `/folders${asQueryString(params)}`,

  // libraries (FL-78)
  libraries: () => commandCenterPath('libraries'),
  newLibrary: () => commandCenterPath('libraries', undefined, { new: 1 }),
  viewLibrary: ({ id }: { id: string }) => commandCenterPath('libraries', undefined, { selected: `library:${id}` }),
  editLibrary: ({ id }: { id: string }) =>
    commandCenterPath('libraries', undefined, { selected: `library:${id}`, edit: 1 }),

  // maintenance
  maintenanceMode: (params?: { continue?: string }) => `/maintenance${asQueryString(params)}`,

  // map
  map: (point?: { zoom: number; lat: number; lng: number }) =>
    point ? `/map#${point.zoom}/${point.lat}/${point.lng}` : '/map',
  mapNaming: (point?: { zoom: number; lat: number; lng: number }) =>
    point ? `/map?naming=1#${point.zoom}/${point.lat}/${point.lng}` : '/map?naming=1',
  /** Frameleaf 2.0: the map at a place with its card, moving one of your places, or playing a trip memory. */
  mapAt: (params: { place?: string; move?: string; trip?: string }) => `/map${asQueryString(params)}`,
  mapAlbum: ({ id }: { id: string }) => `/map${asQueryString({ albumId: id })}`,

  // memories
  memories: (params?: { isSaved?: boolean }) => `/memories${asQueryString(params)}`,
  viewMemory: ({ id, ...params }: { id: string; assetId?: string; isSaved?: boolean }) =>
    `/memories/${id}${asQueryString(params)}`,
  viewMemoryAsset: ({ id, assetId, ...params }: { id: string; assetId: string; isSaved?: boolean }) =>
    `/memories/${id}/photos/${assetId}${asQueryString({ assetId, ...params })}`,

  // prints & books (FL-1066)
  prints: (route?: PrintsRoute) => `/prints${route ? printsSearch(route) : ''}`,

  // tidy (FL-971, FL-975, FL-992, FL-1470)
  tidy: () => '/tidy',
  tidyRewind: () => '/tidy/rewind',
  tidyLane: ({ lane }: { lane: string }) => `/tidy/lanes/${encodeURIComponent(lane)}`,
  tidyUp: () => commandCenterPath('care', 'tidy-up'),

  // partners & people
  viewPartner: ({ id }: { id: string }) => `/partners/${id}`,
  people: () => '/people',
  viewPerson: ({ id }: { id: string }, params?: { previousRoute?: string; action?: 'merge' }) =>
    `/people/${id}${asQueryString(params)}`,
  familyTree: (params?: { root?: string }) => `/people/family-tree${asQueryString(params)}`,

  // creative tools, documents, wildlife & pets
  create: () => '/create',
  documents: (params?: { query?: string }) => `/documents${asQueryString(params)}`,
  viewDocumentAsset: ({ id }: { id: string }) => `/documents/photos/${id}`,
  wildlife: (params?: { name?: string; group?: string }) => `/wildlife${asQueryString(params)}`,
  pets: () => '/pets',
  viewPet: ({ id }: { id: string }) => `/pets/${id}`,

  // photos & library views
  photos: (params?: { at?: string; area?: string }) => `/photos${asQueryString(params)}`,
  viewAsset: ({ id }: { id: string }) => `/photos/${encodeURIComponent(id)}`,
  recentlyAdded: (params?: { at?: string }) => `/recently-added${asQueryString(params)}`,
  viewRecentlyAddedAsset: ({ id }: { id: string }) => `/recently-added/${id}`,
  bestPhotos: (params?: { page?: number; limit?: number; minScore?: number }) => `/best-photos${asQueryString(params)}`,
  viewBestPhotosAsset: ({ id }: { id: string }) => `/best-photos/photos/${id}`,
  archive: (params?: { at?: string }) => `/archive${asQueryString(params)}`,
  favorites: () => '/favorites',
  locked: (params?: { reason?: string; at?: string }) => `/locked${asQueryString(params)}`,
  suppressed: (params?: { tab?: 'timeline' | 'albums' }) => `/suppressed${asQueryString(params)}`,
  suppressedAlbum: ({ id }: { id: string }) => `/suppressed/albums/${id}`,
  trash: () => commandCenterPath('trash', 'contents'),
  viewTrashedAsset: ({ id }: { id: string }) => commandCenterPath('trash', 'contents', { assetId: id }),

  // search & assistant
  search: (dto?: MetadataSearchDto | SmartSearchDto) => {
    const cleaned = omitBy(dto ?? {}, (value) => value === undefined);
    const query = Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : undefined;
    return `/search${asQueryString({ query })}`;
  },
  askAssistant: () => '/search?assistant=1',

  // sharing & spaces
  sharing: () => '/sharing',
  feed: () => '/feed',
  viewSharedSpace: ({ id }: { id: string }) => `/sharing/${id}`,
  viewSharedSpaceAsset: ({ spaceId, assetId }: { spaceId: string; assetId: string }) =>
    `/sharing/${spaceId}/photos/${assetId}`,

  // shared links
  sharedLinks: (params?: { filter?: SharedLinkTab; edit?: string }) => `/shared-links${asQueryString(params)}`,
  editSharedLink: ({ id }: { id: string }) => `/shared-links${asQueryString({ edit: id })}`,
  viewSharedLink: ({ slug, key }: { slug?: string | null; key: string }) =>
    slug ? `/s/${encodeURIComponent(slug)}` : `/share/${key}`,

  // imports
  takeout: (params?: { import?: string }) =>
    commandCenterPath('backup', 'takeout', { workflow: 'import', import: params?.import }),

  // command center & system administration
  userSettings: (params?: { isOpen?: OpenQueryParam }) => `/user-settings${asQueryString(params)}`,
  systemSettings: (params?: { isOpen?: OpenQueryParam; openSetting?: string }) => {
    const sectionKey = params?.isOpen ? resolveServerSectionKey(params.isOpen) : undefined;
    return commandCenterPath(sectionKey ? areaForSection(sectionKey) : undefined, sectionKey, {
      isOpen: params?.isOpen,
      [QueryParameter.OPEN_SETTING]: params?.openSetting,
    });
  },
  libraryAnalytics: (params?: { scope?: string; range?: string }) => analyticsAreaPath(params),
  physicalDeduplication: () => commandCenterPath('care', 'duplicates'),
  systemMaintenance: (params?: { section?: MaintenanceSectionKey; continue?: string }) =>
    commandCenterPath('maintenance', params?.section, { continue: params?.continue }),
  systemProcessingDestinations: () => commandCenterPath('processing', 'computers'),
  computers: () => commandCenterPath('processing', 'computers'),
  systemWorkers: () => commandCenterPath('processing', 'computers'),
  systemMaintenanceIntegrityReport: ({ reportType }: { reportType: IntegrityReport }) =>
    commandCenterPath('maintenance', 'integrity', { report: reportType }),

  // studio
  studio: (params?: {
    projectId?: string | null;
    assetIds?: readonly string[];
    restorationIds?: readonly string[];
    returnTo?: string | null;
    at?: { num: number; den: number } | null;
  }) => `/studio${studioHandoffQuery(params ?? {})}`,
  studioProjects: (params?: { shelf?: 'active' | 'archived' | 'trashed' }) =>
    `/studio/projects${asQueryString(params?.shelf && params.shelf !== 'active' ? { shelf: params.shelf } : undefined)}`,

  // tags
  tags: (params?: { path?: string }) => `/tags${asQueryString(params)}`,

  // users & household groups
  users: () => commandCenterPath('users', 'accounts'),
  newUser: () => commandCenterPath('users', 'accounts', { new: 1 }),
  viewUser: ({ id }: { id: string }) => commandCenterPath('users', 'accounts', { user: id }),
  editUser: ({ id }: { id: string }) => commandCenterPath('users', 'accounts', { user: id, edit: 1 }),
  viewUserGroup: ({ id }: { id: string }) => commandCenterPath('users', 'accounts', { group: id }),
  activityLog: (params: { who?: string } = {}) =>
    commandCenterPath('users', 'accounts', { show: 'activity', who: params.who }),

  // library care & utilities
  utilities: () => commandCenterPath('care'),
  libraryCare: () => commandCenterPath('care'),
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

  // automations (FL-1969)
  automations: (params?: {
    automation?: string;
    template?: string;
    workflowQuery?: string;
    workflowName?: string;
    workflowAlbum?: string;
  }) => `/automations${asQueryString(params)}`,
  workflows: () => '/automations',
  viewWorkflow: ({ id }: { id: string }) => `/automations${asQueryString({ automation: id })}`,

  // compute & queues
  renderWorkers: () => commandCenterPath('processing', 'computers'),
  queues: () => commandCenterPath('processing', 'queues'),
  cloudMl: () => commandCenterPath('cloud', 'cloud-processing'),
  hardware: () => commandCenterPath('processing', 'hardware'),
  viewQueue: ({ name, tab }: { name: QueueName; tab?: string }) =>
    commandCenterPath('processing', 'queues', { queue: toQueueSlug(name), tab }),

  // integrity report API links (already prefixed with API base URL)
  integrityReportFile: (reportId: string) => `${getBaseUrl()}/admin/integrity/report/${reportId}/file`,
  integrityReportCsv: (reportType: IntegrityReport) => `${getBaseUrl()}/admin/integrity/report/${reportType}/csv`,

  /** FL-146 / FL-1771: validates a post-setup landing path, permitting only non-auth pages and Allow pages. */
  setupContinue: (target: string | URL, base: string | URL): string => {
    const resolved = new URL(String(target), base);
    const decoded = decodeRouterPathname(resolved.pathname);
    if (decoded === null || PROTOCOL_RELATIVE_RE.test(decoded) || isDisallowedAuthLanding(resolved.pathname)) {
      return withBase('/photos');
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  },

  /** Validates a same-origin continue target, rejecting sign-in pages except extension/app Allow routes. */
  continue: (url: string | null, fallback: string): string | URL => {
    let resolved: URL;
    try {
      resolved = new URL(url ?? fallback, document.baseURI);
    } catch {
      return fallback;
    }
    if (resolved.origin !== location.origin || isDisallowedAuthLanding(resolved.pathname)) {
      return fallback;
    }
    return resolved;
  },
};

type RouteMap = typeof rawRoutes;

const NON_PAGE_KEYS = new Set<keyof RouteMap>([
  'integrityReportFile',
  'integrityReportCsv',
  'setupContinue',
  'continue',
]);

/** FL-962: central URL builder ensuring every page route receives the active base path prefix once. */
export const Route = Object.fromEntries(
  Object.entries(rawRoutes).map(([name, builder]) => [
    name,
    NON_PAGE_KEYS.has(name as keyof RouteMap)
      ? builder
      : (...args: unknown[]) => withBase((builder as (...params: unknown[]) => string)(...args)),
  ]),
) as RouteMap;
