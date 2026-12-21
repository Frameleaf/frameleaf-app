import { type BrowserContext, type Route } from '@playwright/test';
import { playwrightHost } from 'src/../playwright.config.js';
import { adminConfigDefaults } from 'src/ui/mock-network/admin-config.js';

const sendJson = (route: Route, payload: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    json: payload,
  });

const buildMockAdminUser = (id: string) => ({
  id,
  email: 'admin@example.com',
  name: 'Immich Admin',
  profileImagePath: '',
  avatarColor: 'orange',
  profileChangedAt: '2025-01-22T21:31:23.996Z',
  storageLabel: 'admin',
  shouldChangePassword: true,
  isAdmin: true,
  createdAt: '2025-01-22T21:31:23.996Z',
  deletedAt: null,
  updatedAt: '2025-11-14T00:00:00.369Z',
  oauthId: '',
  quotaSizeInBytes: null,
  quotaUsageInBytes: 20_849_000_159,
  status: 'active',
  license: null,
});

const MOCK_PREFERENCES = {
  albums: { defaultAssetOrder: 'desc' },
  folders: { enabled: false, sidebarWeb: false },
  memories: { enabled: true, duration: 5 },
  people: { enabled: true, sidebarWeb: false, suggestInSpaces: false },
  sharedLinks: { enabled: true, sidebarWeb: false },
  ratings: { enabled: false },
  tags: { enabled: false, sidebarWeb: false },
  emailNotifications: { enabled: true, albumInvite: true, albumUpdate: true },
  download: { archiveSize: 4_294_967_296, includeEmbeddedVideos: false, includeSidecar: true },
  search: { includeArchived: false, classic: false },
  purchase: { showSupportBadge: true, hideBuyButtonUntil: '2100-02-12T00:00:00.000Z' },
  trash: { reuploadUntil: '' },
  cast: { gCastEnabled: false },
  recentlyAdded: { sidebarWeb: false },
};

const MOCK_SERVER_ABOUT = {
  version: 'v2.2.3',
  versionUrl: 'https://github.com/Frameleaf/frameleaf-app/releases?q=frameleaf-v2.2.3&expanded=true',
  licensed: false,
  build: '1234567890',
  buildUrl: 'https://github.com/immich-app/immich/actions/runs/1234567890',
  buildImage: 'e2e',
  buildImageUrl: 'https://github.com/Frameleaf/frameleaf-app/pkgs/container/frameleaf-server',
  repository: 'immich-app/immich',
  repositoryUrl: 'https://github.com/immich-app/immich',
  sourceRef: 'e2e',
  sourceCommit: 'e2eeeeeeeeeeeeeeeeee',
  sourceUrl: 'https://github.com/immich-app/immich/commit/e2eeeeeeeeeeeeeeeeee',
  nodejs: 'v22.18.0',
  exiftool: '13.41',
  ffmpeg: '7.1.1-6',
  libvips: '8.17.2',
  imagemagick: '7.1.2-2',
};

const DEFAULT_FEATURE_FLAGS: Record<string, boolean> = {
  smartSearch: false,
  askSearch: false,
  assistant: false,
  mcp: false,
  facialRecognition: false,
  duplicateDetection: false,
  map: true,
  reverseGeocoding: true,
  importFaces: false,
  sidecar: true,
  search: true,
  trash: true,
  oauth: false,
  oauthAutoLaunch: false,
  ocr: false,
  passwordLogin: true,
  configFile: false,
  email: false,
};

const MOCK_SERVER_CONFIG = {
  loginPageMessage: '',
  loginPageMessageFormat: 'plain',
  serverName: '',
  trashDays: 30,
  userDeleteDelay: 7,
  oauthButtonText: 'Sign in with your provider',
  isInitialized: true,
  isOnboarded: true,
  isNewServerSetup: false,
  externalDomain: '',
  publicUsers: true,
  userVisibility: 'everyone',
  mapDarkStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/dark.json',
  mapLightStyleUrl: 'https://tiles.frameleaf.cloud/v1/style/light.json',
  maintenanceMode: false,
  placesRestoring: false,
  frameleaf: {
    via: null,
    cloudConfigured: false,
    signInAvailable: false,
    signInRequired: false,
    publicUrl: null,
  },
};

const MOCK_MEDIA_TYPES = {
  video: [
    '.3gp',
    '.3gpp',
    '.avi',
    '.flv',
    '.insv',
    '.m2t',
    '.m2ts',
    '.m4v',
    '.mkv',
    '.mov',
    '.mp4',
    '.mpe',
    '.mpeg',
    '.mpg',
    '.mts',
    '.ts',
    '.vob',
    '.webm',
    '.wmv',
  ],
  image: [
    '.3fr',
    '.ari',
    '.arw',
    '.cap',
    '.cin',
    '.cr2',
    '.cr3',
    '.crw',
    '.dcr',
    '.dng',
    '.erf',
    '.fff',
    '.iiq',
    '.k25',
    '.kdc',
    '.mrw',
    '.nef',
    '.nrw',
    '.orf',
    '.ori',
    '.pef',
    '.psd',
    '.raf',
    '.raw',
    '.rw2',
    '.rwl',
    '.sr2',
    '.srf',
    '.srw',
    '.x3f',
    '.avif',
    '.gif',
    '.jpeg',
    '.jpg',
    '.png',
    '.webp',
    '.bmp',
    '.heic',
    '.heif',
    '.hif',
    '.insp',
    '.jp2',
    '.jpe',
    '.jxl',
    '.mpo',
    '.svg',
    '.tif',
    '.tiff',
  ],
  sidecar: ['.xmp'],
  font: ['.otf', '.ttf', '.woff', '.woff2'],
};

const MOCK_STORAGE_INFO = {
  diskSize: '100.0 GiB',
  diskUse: '74.4 GiB',
  diskAvailable: '25.6 GiB',
  diskSizeRaw: 107_374_182_400,
  diskUseRaw: 79_891_660_800,
  diskAvailableRaw: 27_482_521_600,
  diskUsagePercentage: 74.4,
};

const MOCK_VERSION_HISTORY = [
  {
    id: 'd1fbeadc-cb4f-4db3-8d19-8c6a921d5d8e',
    createdAt: '2025-11-15T20:14:01.935Z',
    version: '2.2.3',
  },
];

const ALBUM_LIST_SUFFIXES = ['albums?isShared=true', 'albums?isOwned=true', 'albums'];

export const setupBaseMockApiRoutes = async (
  context: BrowserContext,
  adminUserId: string,
  features: Record<string, boolean> = {},
) => {
  await context.addCookies([
    {
      name: 'frameleaf_is_authenticated',
      value: 'true',
      domain: playwrightHost,
      path: '/',
    },
  ]);

  const staticRoutes: Array<[string, unknown]> = [
    ['**/api/users/me', buildMockAdminUser(adminUserId)],
    ['**/users/me/preferences', MOCK_PREFERENCES],
    ['**/server/about', MOCK_SERVER_ABOUT],
    ['**/api/server/features', { ...DEFAULT_FEATURE_FLAGS, ...features }],
    ['**/api/auth/status', { isElevated: false, password: true, pinCode: false }],
    ['**/api/server/config', MOCK_SERVER_CONFIG],
    ['**/api/server/media-types', MOCK_MEDIA_TYPES],
    ['**/api/notifications*', []],
  ];

  for (const [pattern, body] of staticRoutes) {
    await context.route(pattern, (route) => sendJson(route, body));
  }

  await context.route('**/api/albums*', async (route, req) => {
    const requestUrl = req.url();
    if (ALBUM_LIST_SUFFIXES.some((suffix) => requestUrl.endsWith(suffix))) {
      return sendJson(route, []);
    }
    await route.fallback();
  });

  const secondaryStaticRoutes: Array<[string, unknown]> = [
    ['**/api/albums/rail*', { albums: [] }],
    ['**/api/memories*', []],
    ['**/api/assets/favorites/shared', { total: 0, groups: [] }],
    ['**/api/server/storage', MOCK_STORAGE_INFO],
  ];

  for (const [pattern, body] of secondaryStaticRoutes) {
    await context.route(pattern, (route) => sendJson(route, body));
  }

  await context.route('**/api/system-config', (route) =>
    route.request().method() === 'GET' ? sendJson(route, adminConfigDefaults) : route.fallback(),
  );
  await context.route('**/api/system-config/defaults', (route) => sendJson(route, adminConfigDefaults));
  await context.route('**/api/admin/config/revision', (route) =>
    route.request().method() === 'GET'
      ? sendJson(route, { config: adminConfigDefaults, revision: 'e2e-defaults' })
      : route.fallback(),
  );
  await context.route('**/api/admin/config/history', (route) => sendJson(route, { entries: [] }));
  await context.route('**/api/analytics/scopes', (route) => sendJson(route, { scopes: [] }));
  await context.route('**/api/server/version-history', (route) => sendJson(route, MOCK_VERSION_HISTORY));
};
