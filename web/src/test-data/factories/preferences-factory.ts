import {
  AssetOrder,
  DisplayDateFormat,
  DisplayHourCycle,
  SidebarSection,
  SuppressionScope,
  type UserPreferencesResponseDto,
} from '@frameleaf/sdk';
import { Sync } from 'factory.ts';

export const preferencesFactory = Sync.makeFactory<UserPreferencesResponseDto>({
  albums: {
    defaultAssetOrder: AssetOrder.Desc,
    showPartnerAlbums: true,
    cleanupBannerDismissed: false,
    pinned: [],
    pinnedCustomOrder: false,
  },
  cast: {
    adminDisabled: false,
    gCastEnabled: false,
  },
  download: {
    archiveSize: 0,
    includeEmbeddedVideos: false,
    includeSidecar: true,
  },
  emailNotifications: {
    albumInvite: false,
    albumUpdate: false,
    enabled: false,
  },
  folders: {
    enabled: false,
    sidebarWeb: false,
  },
  memories: {
    enabled: false,
    duration: 5,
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
    sidebarWeb: false,
    suggestInSpaces: false,
    includeArchived: false,
  },
  search: {
    includeArchived: false,
    classic: false,
  },
  display: {
    dateFormat: DisplayDateFormat.Auto,
    hourCycle: DisplayHourCycle.Auto,
  },
  privacy: {
    suppression: {
      personIds: [],
      petIds: [],
      scope: SuppressionScope.Owned,
      tagIds: [],
    },
  },
  purchase: {
    hideBuyButtonUntil: '',
    showSupportBadge: false,
  },
  trash: {
    reuploadUntil: '',
  },
  ratings: {
    enabled: false,
  },
  autoStack: {
    enabled: false,
    ask: false,
    rawJpeg: true,
    rawJpegPrimary: 'jpeg',
    filenameSuffixes: ['_edited', '-Edit', '-Enhanced-NR', '_HDR', '_PANO'],
    preferSuffixOnTop: true,
  },
  sharedLinks: {
    enabled: false,
    sidebarWeb: false,
  },
  tags: {
    enabled: false,
    sidebarWeb: false,
  },
  recentlyAdded: {
    sidebarWeb: false,
  },
  pets: {
    sidebarWeb: true,
  },
  bestPhotos: {
    enabled: true,
    sidebarWeb: true,
  },
  sidebar: {
    favorites: true,
    archive: true,
    locked: true,
    explore: true,
    places: true,
    documents: true,
    libraryCare: false,
    trash: true,
    support: true,
    allAlbums: true,
    allShared: true,
    sharedSpaces: true,
    recentAlbums: true,
    recentAlbumsCount: 5,
    tidy: true,
    create: true,
    automations: false,
    feed: true,
    albumsCount: 10,
    spacesCount: 5,
    sectionOrder: [SidebarSection.Shared, SidebarSection.Explore, SidebarSection.Albums],
  },
  topNav: {
    boards: true,
    clients: false,
    studio: true,
  },
  revision: 'revision-1',
  lockedRulesRevealed: true,
});
