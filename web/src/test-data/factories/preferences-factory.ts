import {
  AssetOrder,
  DisplayDateFormat,
  DisplayHourCycle,
  LookDesign,
  LookView,
  SidebarSection,
  SuppressionScope,
  type UserPreferencesResponseDto,
} from '@frameleaf/sdk';
import { Sync } from 'factory.ts';
import { USUAL_LOOK_LAYOUTS } from '$lib/frameleaf/look-layout';

const buildNavigationPreferences = (): Pick<UserPreferencesResponseDto, 'look' | 'sidebar' | 'topNav'> => ({
  look: { design: LookDesign.Classic, layouts: USUAL_LOOK_LAYOUTS, used: [], view: LookView.Everyday },
  sidebar: {
    allAlbums: true,
    allShared: true,
    albumsCount: 10,
    archive: true,
    automations: false,
    create: true,
    documents: true,
    explore: true,
    favorites: true,
    feed: true,
    libraryCare: false,
    locked: true,
    places: true,
    recentAlbums: true,
    recentAlbumsCount: 5,
    sectionOrder: [SidebarSection.Shared, SidebarSection.Explore, SidebarSection.Albums],
    sharedSpaces: true,
    spacesCount: 5,
    support: true,
    tidy: true,
    trash: true,
  },
  topNav: {
    boards: true,
    clients: false,
    studio: true,
  },
});

const buildLibraryPreferences = (): Pick<
  UserPreferencesResponseDto,
  'albums' | 'autoStack' | 'bestPhotos' | 'download' | 'folders' | 'ratings' | 'recentlyAdded' | 'tags' | 'trash'
> => ({
  albums: {
    cleanupBannerDismissed: false,
    defaultAssetOrder: AssetOrder.Desc,
    pinned: [],
    pinnedCustomOrder: false,
    showPartnerAlbums: true,
  },
  autoStack: {
    ask: false,
    enabled: false,
    filenameSuffixes: ['_edited', '-Edit', '-Enhanced-NR', '_HDR', '_PANO'],
    preferSuffixOnTop: true,
    rawJpeg: true,
    rawJpegPrimary: 'jpeg',
  },
  bestPhotos: {
    enabled: true,
    sidebarWeb: true,
  },
  download: {
    archiveSize: 0,
    includeEmbeddedVideos: false,
    includeSidecar: true,
  },
  folders: {
    enabled: false,
    sidebarWeb: false,
  },
  ratings: {
    enabled: false,
  },
  recentlyAdded: {
    sidebarWeb: false,
  },
  tags: {
    enabled: false,
    sidebarWeb: false,
  },
  trash: {
    reuploadUntil: '',
  },
});

const buildDiscoveryPreferences = (): Pick<
  UserPreferencesResponseDto,
  'memories' | 'people' | 'pets' | 'privacy' | 'search' | 'sharedLinks'
> => ({
  memories: {
    duration: 5,
    enabled: false,
    occasionRegion: 'auto',
    occasions: false,
    onThisDayPush: true,
    pushTime: '09:00',
    pushTimeZone: '',
    sidebarWeb: false,
    weeklyRecapPush: false,
  },
  people: {
    enabled: false,
    includeArchived: false,
    sidebarWeb: false,
    suggestInSpaces: false,
  },
  pets: {
    sidebarWeb: true,
  },
  privacy: {
    suppression: {
      personIds: [],
      petIds: [],
      scope: SuppressionScope.Owned,
      tagIds: [],
    },
  },
  search: {
    classic: false,
    cloudConsent: false,
    includeArchived: false,
  },
  sharedLinks: {
    enabled: false,
    sidebarWeb: false,
  },
});

const buildAccountPreferences = (): Pick<
  UserPreferencesResponseDto,
  'cast' | 'display' | 'emailNotifications' | 'lockedRulesRevealed' | 'purchase' | 'revision'
> => ({
  cast: {
    adminDisabled: false,
    gCastEnabled: false,
  },
  display: {
    dateFormat: DisplayDateFormat.Auto,
    hourCycle: DisplayHourCycle.Auto,
  },
  emailNotifications: {
    albumInvite: false,
    albumUpdate: false,
    enabled: false,
  },
  lockedRulesRevealed: true,
  purchase: {
    hideBuyButtonUntil: '',
    showSupportBadge: false,
  },
  revision: 'revision-1',
});

const buildDefaultPreferences = (): UserPreferencesResponseDto => ({
  ...buildLibraryPreferences(),
  ...buildDiscoveryPreferences(),
  ...buildNavigationPreferences(),
  ...buildAccountPreferences(),
});

export const preferencesFactory = Sync.makeFactory<UserPreferencesResponseDto>(buildDefaultPreferences);
