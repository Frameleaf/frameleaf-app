import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { get, isEqual, isNil, set } from 'lodash-es';
import { createHash } from 'node:crypto';
import { SAVED_SEARCH_MAX_COUNT, type UserPreferencesUpdateDto } from 'src/dtos/user-preferences.dto.js';
import { AssetOrder, UserMetadataKey } from 'src/enum.js';
import {
  DeepPartial,
  LOOK_VIEWS,
  SIDEBAR_SECTIONS,
  SavedSearch,
  UserMetadataItem,
  UserPreferences,
} from 'src/types.js';
import { DEFAULT_AUTO_STACK_SUFFIXES } from 'src/utils/auto-stack.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { emptySuppressionPreferences } from 'src/utils/hidden-content.js';
import { lookLayoutOf } from 'src/utils/look-layout.js';
import { getKeysDeep } from 'src/utils/misc.js';
import {
  type NotificationText,
  type SystemNotificationTemplate,
  notificationLocaleOf,
  renderSystemNotification,
} from 'src/utils/notification-locale.js';
import { canonicalJson } from 'src/utils/object.js';

export const LOCKED_RELOCK_MINUTES = [5, 15, 60] as const;
export const LOCKED_RELOCK_MINUTES_DEFAULT = 60;
export const TRASH_REUPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export const CAST_DISABLED_BY_ADMIN_MESSAGE = 'Casting has been turned off by your administrator';
export const LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE = 'Unlock with your PIN before changing Locked rules';
export const PREFERENCES_CHANGED_MESSAGE =
  'These preferences changed after they were loaded. Load the latest preferences and try again.';

export type FrameleafUserPreferences = UserPreferences & {
  cast: {
    adminDisabled: boolean;
  };
  automations: {
    dismissedSuggestions: string[];
  };
};

export type PreferencesEditor = 'user' | 'admin';

const ALLOWED_RELOCK_SET: ReadonlySet<number> = new Set(LOCKED_RELOCK_MINUTES);

const buildDefaultPreferences = (): FrameleafUserPreferences => ({
  develop: { importXmpEdits: true },
  notifications: { locale: 'en', devices: [] },
  albums: {
    defaultAssetOrder: AssetOrder.Desc,
    showPartnerAlbums: true,
    cleanupBannerDismissed: false,
    pinned: [],
    pinnedCustomOrder: false,
  },
  folders: {
    enabled: true,
    sidebarWeb: true,
  },
  clients: {
    enabled: false,
  },
  boards: {
    showInPhotos: false,
    downloadsPaused: false,
  },
  memories: {
    enabled: true,
    duration: 5,
    sidebarWeb: true,
    occasions: true,
    occasionRegion: 'auto',
    weeklyRecapPush: false,
    onThisDayPush: true,
    pushTime: '09:00',
    pushTimeZone: '',
    autoMovies: true,
  },
  people: {
    enabled: true,
    sidebarWeb: true,
    minimumFaces: 3,
    suggestInSpaces: false,
    includeArchived: false,
  },
  sharedLinks: {
    enabled: true,
    sidebarWeb: true,
    defaultExpiryDays: null,
  },
  ratings: {
    enabled: true,
  },
  autoStack: {
    enabled: true,
    ask: false,
    rawJpeg: true,
    rawJpegPrimary: 'jpeg',
    filenameSuffixes: [...DEFAULT_AUTO_STACK_SUFFIXES],
    preferSuffixOnTop: true,
  },
  cloudProcessing: {
    enabled: true,
  },
  tags: {
    enabled: true,
    sidebarWeb: true,
  },
  emailNotifications: {
    enabled: true,
    albumInvite: true,
    albumUpdate: true,
    newSignIn: true,
  },
  download: {
    archiveSize: DecimalSize.GB * 4,
    includeEmbeddedVideos: false,
    includeSidecar: true,
    defaultFormat: 'original',
  },
  search: {
    includeArchived: false,
    classic: false,
    cloudConsent: false,
  },
  display: {
    dateFormat: 'auto',
    hourCycle: 'auto',
  },
  purchase: {
    showSupportBadge: true,
    hideBuyButtonUntil: new Date(2022, 1, 12).toISOString(),
  },
  trash: {
    reuploadUntil: '',
  },
  backup: {
    skipDeleted: {
      enabled: false,
      since: '',
    },
  },
  cast: {
    gCastEnabled: false,
    adminDisabled: false,
  },
  privacy: {
    suppression: emptySuppressionPreferences(),
  },
  recentlyAdded: {
    sidebarWeb: true,
  },
  libraryView: {
    scrubber: true,
    crop: true,
    groupBy: 'none',
    stacksTogether: true,
    partnerPhotos: true,
    archived: false,
    ratings: true,
    favorites: true,
    badges: true,
    timelineTime: true,
    timelineNames: false,
    browseTime: false,
    browseNames: false,
    workTime: true,
    workNames: false,
    quickFilters: true,
    quickFilterButtons: ['favorites', 'topRated', 'videos', 'ask'],
    highlights: true,
    cover: 'full',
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
    sectionOrder: [...SIDEBAR_SECTIONS],
  },
  look: {
    design: 'v2',
    view: 'everyday',
    used: [],
    layouts: { everyday: null, advanced: null },
    noteSeen: false,
  },
  topNav: {
    boards: true,
    clients: false,
    studio: true,
  },
  lockedPin: {
    relockMinutes: LOCKED_RELOCK_MINUTES_DEFAULT,
  },
  savedSearches: [],
  duplicates: {
    keepRules: [],
  },
  automations: {
    dismissedSuggestions: [],
  },
});

export const relockMinutesOf = (preferences: Pick<UserPreferences, 'lockedPin'>): number =>
  ALLOWED_RELOCK_SET.has(preferences.lockedPin.relockMinutes)
    ? preferences.lockedPin.relockMinutes
    : LOCKED_RELOCK_MINUTES_DEFAULT;

export const changesLockedRules = (dto: UserPreferencesUpdateDto): boolean => {
  const suppression = dto.privacy?.suppression;
  return Boolean(suppression && Object.values(suppression).some((value) => value !== undefined));
};

const normalizedSuppressionShape = ({ privacy: { suppression } }: Pick<UserPreferences, 'privacy'>) => ({
  scope: suppression.scope,
  tagIds: suppression.tagIds.toSorted(),
  personIds: suppression.personIds.toSorted(),
  petIds: suppression.petIds.toSorted(),
});

export const changesSyncVisibility = (
  previous: Pick<UserPreferences, 'privacy'>,
  updated: Pick<UserPreferences, 'privacy'>,
): boolean => !isEqual(normalizedSuppressionShape(previous), normalizedSuppressionShape(updated));

export const withoutLockedSavedSearches = (
  savedSearches: SavedSearch[],
  suppression: DeepPartial<UserPreferences['privacy']['suppression']> | undefined,
): SavedSearch[] => {
  const suppressedIds = [
    ...(suppression?.tagIds ?? []),
    ...(suppression?.personIds ?? []),
    ...(suppression?.petIds ?? []),
  ]
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.toLowerCase());

  if (suppressedIds.length === 0) {
    return savedSearches;
  }

  return savedSearches.filter(({ query }) => {
    const serialized = JSON.stringify(query).toLowerCase();
    return suppressedIds.every((id) => !serialized.includes(id));
  });
};

export const withoutStoredLockedRuleIds = <T>(value: T): T => {
  const partial = value as DeepPartial<UserPreferences> | null | undefined;
  const suppression = partial?.privacy?.suppression;
  if (!suppression) {
    return value;
  }

  const { tagIds: _tags, personIds: _people, petIds: _pets, ...remainingSuppression } = suppression;
  const savedSearches = partial.savedSearches as SavedSearch[] | undefined;

  return {
    ...partial,
    privacy: { ...partial.privacy, suppression: remainingSuppression },
    ...(savedSearches && { savedSearches: withoutLockedSavedSearches(savedSearches, suppression) }),
  } as T;
};

export const withoutServerOnlyPreferences = <T>(value: T): T => {
  const stored = value as DeepPartial<FrameleafUserPreferences> | null | undefined;
  if (!stored || !(stored.automations || (stored.boards && 'downloadsPaused' in stored.boards))) {
    return value;
  }

  const { automations: _automations, boards, ...rest } = stored;
  const { downloadsPaused: _downloadsPaused, ...publicBoards } = boards ?? {};

  return (Object.keys(publicBoards).length > 0 ? { ...rest, boards: publicBoards } : rest) as T;
};

export const getPreferences = (metadata: UserMetadataItem[]): FrameleafUserPreferences => {
  const resolved = buildDefaultPreferences();
  const entry = metadata.find((item) => item.key === UserMetadataKey.Preferences);
  const stored = entry?.value || {};

  for (const path of getKeysDeep(stored)) {
    set(resolved, path, get(stored, path));
  }

  if (!resolved.sidebar.allAlbums && get(stored, 'sidebar.albumsCount') === undefined) {
    resolved.sidebar.albumsCount = 0;
  }
  if (get(stored, 'sidebar') !== undefined && get(stored, 'sidebar.libraryCare') === undefined) {
    resolved.sidebar.libraryCare = true;
  }
  // Someone who chose a look before 2.0 became the default needs no note about it. An administrator's choice says so itself.
  if (get(stored, 'look.design') !== undefined && get(stored, 'look.noteSeen') === undefined) {
    resolved.look.noteSeen = true;
  }
  if (resolved.clients.enabled && get(stored, 'topNav.clients') === undefined) {
    resolved.topNav.clients = true;
  }

  return resolved;
};

export const localNotificationText = async (
  users: { getMetadata(userId: string): Promise<UserMetadataItem[]> },
  userId: string,
  template: SystemNotificationTemplate | undefined,
  fallback: NotificationText,
): Promise<NotificationText> => {
  if (!template) {
    return fallback;
  }

  let metadata: UserMetadataItem[] = [];
  try {
    metadata = (await users.getMetadata(userId)) ?? [];
  } catch {
    // Fall back to default English locale if metadata cannot be read
  }

  return renderSystemNotification(template, notificationLocaleOf(getPreferences(metadata)), fallback);
};

export const localeOf = (metadata?: UserMetadataItem[]) => notificationLocaleOf(getPreferences(metadata ?? []));

export const getPreferencesPartial = (newPreferences: UserPreferences): DeepPartial<UserPreferences> => {
  const defaults = buildDefaultPreferences();
  const partial: DeepPartial<UserPreferences> = {};

  for (const path of getKeysDeep(defaults)) {
    const value = get(newPreferences, path);
    if (value === '' || isNil(value)) {
      continue;
    }
    const defaultValue = get(defaults, path);
    if (value === defaultValue || isEqual(value, defaultValue)) {
      continue;
    }
    set(partial, path, value);
  }

  if (partial.sidebar?.allAlbums === false) {
    partial.sidebar.albumsCount = newPreferences.sidebar.albumsCount;
  }
  if (partial.sidebar) {
    partial.sidebar.libraryCare = newPreferences.sidebar.libraryCare;
  }
  if (partial.look?.design) {
    partial.look.noteSeen = newPreferences.look.noteSeen;
  }
  if (partial.clients?.enabled === true) {
    partial.topNav = { ...partial.topNav, clients: newPreferences.topNav.clients };
  }

  return partial;
};

const stripOwnerOnlyFields = (dto: UserPreferencesUpdateDto): UserPreferencesUpdateDto => {
  const {
    privacy: _privacy,
    savedSearches: _savedSearches,
    lockedPin: _lockedPin,
    trash: _trash,
    cloudProcessing: _cloudProcessing,
    backup: _backup,
    ...adminEditable
  } = dto;
  return adminEditable;
};

export const restrictPreferencesUpdate = (
  current: FrameleafUserPreferences,
  dto: UserPreferencesUpdateDto,
  editor: PreferencesEditor,
): UserPreferencesUpdateDto => {
  const hasOwnerOnlyKey =
    dto.privacy !== undefined ||
    dto.savedSearches !== undefined ||
    dto.lockedPin !== undefined ||
    dto.trash !== undefined ||
    dto.cloudProcessing !== undefined ||
    dto.backup !== undefined;

  const filtered = editor === 'admin' && hasOwnerOnlyKey ? stripOwnerOnlyFields(dto) : dto;
  if (!filtered.cast) {
    return filtered;
  }

  const nextCast = { ...filtered.cast };
  if (editor === 'user') {
    delete nextCast.adminDisabled;
    if (current.cast.adminDisabled) {
      if (nextCast.gCastEnabled === true) {
        throw new ForbiddenException(CAST_DISABLED_BY_ADMIN_MESSAGE);
      }
      delete nextCast.gCastEnabled;
    }
  } else {
    const effectiveAdminDisabled = nextCast.adminDisabled ?? current.cast.adminDisabled;
    if (effectiveAdminDisabled) {
      delete nextCast.gCastEnabled;
    }
  }

  return { ...filtered, cast: nextCast };
};

export const getPreferencesRevision = (preferences: FrameleafUserPreferences): string => {
  const stored: DeepPartial<FrameleafUserPreferences> = getPreferencesPartial(preferences);
  if (stored.boards) {
    delete stored.boards.downloadsPaused;
    if (Object.keys(stored.boards).length === 0) {
      delete stored.boards;
    }
  }
  delete stored.automations;
  return createHash('sha256').update(canonicalJson(stored)).digest('hex').slice(0, 32);
};

export const assertPreferencesRevision = (current: FrameleafUserPreferences, expectedRevision?: string): void => {
  if (expectedRevision !== undefined && expectedRevision !== getPreferencesRevision(current)) {
    throw new ConflictException(PREFERENCES_CHANGED_MESSAGE);
  }
};

const mergeLockedSavedSearches = (current: FrameleafUserPreferences, incoming: SavedSearch[]): SavedSearch[] => {
  const visible = new Set(withoutLockedSavedSearches(current.savedSearches, current.privacy.suppression));
  const hiddenKept = current.savedSearches.filter((entry) => !visible.has(entry));
  const combined = [...incoming, ...hiddenKept];

  if (combined.length > SAVED_SEARCH_MAX_COUNT) {
    throw new BadRequestException(`At most ${SAVED_SEARCH_MAX_COUNT} saved searches, including any kept Locked`);
  }

  const normalizedNames = combined.map(({ name }) => name.toLocaleLowerCase());
  if (new Set(normalizedNames).size !== normalizedNames.length) {
    throw new BadRequestException('Saved search names must be unique, including any kept Locked');
  }

  return combined;
};

export const mergePreferences = (
  preferences: FrameleafUserPreferences,
  dto: UserPreferencesUpdateDto,
  editor: PreferencesEditor,
  { lockedSession = false }: { lockedSession?: boolean } = {},
): FrameleafUserPreferences => {
  const { expectedRevision, ...changes } = dto;
  assertPreferencesRevision(preferences, expectedRevision);

  const sanitized = restrictPreferencesUpdate(preferences, changes, editor);
  if (lockedSession && sanitized.savedSearches) {
    sanitized.savedSearches = mergeLockedSavedSearches(preferences, sanitized.savedSearches);
  }

  const previousSkipDeleted = { ...preferences.backup.skipDeleted };
  for (const path of getKeysDeep(sanitized)) {
    set(preferences, path, get(sanitized, path));
  }
  if (sanitized.look?.design && editor === 'user') {
    preferences.look.noteSeen = true;
  }
  for (const view of LOOK_VIEWS) {
    if (sanitized.look?.layouts?.[view]) {
      preferences.look.layouts[view] = lookLayoutOf(preferences, view);
    }
  }

  const maxReuploadTimestamp = Date.now() + TRASH_REUPLOAD_WINDOW_MS;
  if (Date.parse(preferences.trash.reuploadUntil) > maxReuploadTimestamp) {
    preferences.trash.reuploadUntil = new Date(maxReuploadTimestamp).toISOString();
  }

  const nextSkipDeleted = preferences.backup.skipDeleted;
  if (!nextSkipDeleted.enabled) {
    nextSkipDeleted.since = '';
  } else if (!previousSkipDeleted.enabled || Number.isNaN(Date.parse(previousSkipDeleted.since))) {
    nextSkipDeleted.since = new Date().toISOString();
  } else {
    nextSkipDeleted.since = previousSkipDeleted.since;
  }

  return preferences;
};

export const uploadSkipSince = (preferences: Pick<UserPreferences, 'backup'>): Date | undefined => {
  const { enabled, since } = preferences.backup.skipDeleted;
  const parsed = Date.parse(since);
  return enabled && !Number.isNaN(parsed) ? new Date(parsed) : undefined;
};

export const isTrashReuploadOpen = (preferences: UserPreferences, now = Date.now()): boolean =>
  Date.parse(preferences.trash.reuploadUntil) > now;
