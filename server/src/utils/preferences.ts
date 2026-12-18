import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { get, isEqual, isNil, set } from 'lodash-es';
import { createHash } from 'node:crypto';
import { SAVED_SEARCH_MAX_COUNT, type UserPreferencesUpdateDto } from 'src/dtos/user-preferences.dto.js';
import { AssetOrder, UserMetadataKey } from 'src/enum.js';
import { DeepPartial, SIDEBAR_SECTIONS, SavedSearch, UserMetadataItem, UserPreferences } from 'src/types.js';
import { DEFAULT_AUTO_STACK_SUFFIXES } from 'src/utils/auto-stack.js';
import { DecimalSize } from 'src/utils/bytes.js';
import { emptySuppressionPreferences } from 'src/utils/hidden-content.js';
import { getKeysDeep } from 'src/utils/misc.js';
import {
  type NotificationText,
  type SystemNotificationTemplate,
  notificationLocaleOf,
  renderSystemNotification,
} from 'src/utils/notification-locale.js';
import { canonicalJson } from 'src/utils/object.js';

/** FL-517: the choices for "Lock again after"; an hour is what an unlock always lasted before. */
export const LOCKED_RELOCK_MINUTES = [5, 15, 60] as const;
export const LOCKED_RELOCK_MINUTES_DEFAULT = 60;

/** How long an unlock lasts for these preferences, never outside the offered choices. */
export const relockMinutesOf = (preferences: Pick<UserPreferences, 'lockedPin'>) =>
  (LOCKED_RELOCK_MINUTES as readonly number[]).includes(preferences.lockedPin.relockMinutes)
    ? preferences.lockedPin.relockMinutes
    : LOCKED_RELOCK_MINUTES_DEFAULT;

/**
 * FL-77: preferences plus the Frameleaf admin-enforced casting permission.
 *
 * `cast.adminDisabled` is written only through the admin user-preferences endpoint. While it
 * is true the user's own `cast.gCastEnabled` choice is kept in storage but is reported as
 * false everywhere (see `mapPreferences`) and the user cannot turn it back on. Clearing it
 * lets the user's own choice apply again.
 */
export type FrameleafUserPreferences = UserPreferences & {
  cast: {
    adminDisabled: boolean;
  };
  /** FL-1979: the automation suggestions the person dismissed, by template key. Kept here, never returned. */
  automations: {
    dismissedSuggestions: string[];
  };
};

export type PreferencesEditor = 'user' | 'admin';

export const CAST_DISABLED_BY_ADMIN_MESSAGE = 'Casting has been turned off by your administrator';
export const LOCKED_RULES_REQUIRE_UNLOCK_MESSAGE = 'Unlock with your PIN before changing Locked rules';

/**
 * FL-67: whether an update changes the account's Locked rules (the people, pets and tags kept
 * Locked, and where the rules apply). Such an update is accepted only from an unlocked session.
 */
export const changesLockedRules = (dto: UserPreferencesUpdateDto): boolean => {
  const suppression = dto.privacy?.suppression;
  return !!suppression && Object.values(suppression).some((value) => value !== undefined);
};

/**
 * FL-218: whether a saved preferences change alters what the account's sync stream may contain. Only the
 * Locked rules (`privacy.suppression`: people, pets, tags and their scope) filter the stream, so only a
 * real change to them needs every session to re-sync from scratch. The order of the ids is irrelevant.
 */
export const changesSyncVisibility = (
  previous: Pick<UserPreferences, 'privacy'>,
  updated: Pick<UserPreferences, 'privacy'>,
): boolean => {
  const rules = ({ privacy: { suppression } }: Pick<UserPreferences, 'privacy'>) => ({
    scope: suppression.scope,
    tagIds: [...suppression.tagIds].sort(),
    personIds: [...suppression.personIds].sort(),
    petIds: [...suppression.petIds].sort(),
  });
  return !isEqual(rules(previous), rules(updated));
};

/**
 * FL-67: a stored preferences value (the partial kept in `user_metadata`) without the Locked
 * people, pets and tags, for a reader whose session is not unlocked, such as the sync stream. The
 * scope and every other preference are kept.
 */
export const withoutStoredLockedRuleIds = <T>(value: T): T => {
  const suppression = (value as DeepPartial<UserPreferences> | null | undefined)?.privacy?.suppression;
  if (!suppression) {
    return value;
  }

  const { tagIds: _tagIds, personIds: _personIds, petIds: _petIds, ...rest } = suppression;
  const partial = value as DeepPartial<UserPreferences>;
  const savedSearches = partial.savedSearches as SavedSearch[] | undefined;
  return {
    ...partial,
    privacy: { ...partial.privacy, suppression: rest },
    ...(savedSearches && { savedSearches: withoutLockedSavedSearches(savedSearches, suppression) }),
  } as T;
};

/**
 * A stored preferences value without what is not a setting, as the preferences responses leave it out: "Pause all" on
 * the Downloads page (FL-1745, read from the media imports API) and the dismissed automation suggestions (FL-1979).
 */
export const withoutServerOnlyPreferences = <T>(value: T): T => {
  const stored = value as DeepPartial<FrameleafUserPreferences> | null | undefined;
  if (!stored || !(stored.automations || (stored.boards && 'downloadsPaused' in stored.boards))) {
    return value;
  }
  const { automations: _automations, boards, ...partial } = stored;
  const { downloadsPaused: _downloadsPaused, ...rest } = boards ?? {};
  return (Object.keys(rest).length > 0 ? { ...partial, boards: rest } : partial) as T;
};

/**
 * FL-49: saved searches that name none of the account's Locked people, pets or tags. A saved search
 * is the owner's own search body, so it can carry those ids; a reader whose session is not unlocked
 * must not learn them from it (FL-67), so such a search is left out rather than rewritten.
 */
export const withoutLockedSavedSearches = (
  savedSearches: SavedSearch[],
  suppression: DeepPartial<UserPreferences['privacy']['suppression']> | undefined,
): SavedSearch[] => {
  const lockedIds = [...(suppression?.tagIds ?? []), ...(suppression?.personIds ?? []), ...(suppression?.petIds ?? [])]
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.toLowerCase());
  if (lockedIds.length === 0) {
    return savedSearches;
  }

  return savedSearches.filter(({ query }) => {
    const text = JSON.stringify(query).toLowerCase();
    return lockedIds.every((id) => !text.includes(id));
  });
};
export const PREFERENCES_CHANGED_MESSAGE =
  'These preferences changed after they were loaded. Load the latest preferences and try again.';

/**
 * Only values that differ from these defaults are stored (`getPreferencesPartial`), so a changed default
 * reaches every account that never changed that value.
 *
 * FL-30 residue (FL-146, owner decision 2026-09-27): "Whatever the prototype displays, that should be
 * default, they can be hidden by the admin." The navigation destinations the prototype rail
 * (`LibraryRail.jsx`) and phone tab bar (`App.jsx` `fl-tabbar`) show — Recently added, People,
 * Memories, Tags, Folders and Shared links — are on by default; the account or an administrator
 * (Users → Features) can still hide each one, and that choice is stored because it now differs.
 */
const getDefaultPreferences = (): FrameleafUserPreferences => {
  return {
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
    // FL-1986: Boards keeps its albums out of Photos until the owner asks for them there
    boards: {
      showInPhotos: false,
      // FL-1745: in the defaults so a preferences save keeps it; `MediaImportRepository.pauseDownloads` writes it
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
    },
    people: {
      enabled: true,
      sidebarWeb: true,
      minimumFaces: 3,
      // ACCOUNT-P2, prototype `settings-v2/server/sharing.jsx`: "Suggest matching people in shared Spaces" off
      suggestInSpaces: false,
      // FL-795: People shows timeline photos only, as before the option existed
      includeArchived: false,
    },
    sharedLinks: {
      enabled: true,
      sidebarWeb: true,
      // FL-922: no personal default; a new link follows the server's default expiry, if any
      defaultExpiryDays: null,
    },
    // D6 (owner, 2026-10-16): star ratings are on by default.
    ratings: {
      enabled: true,
    },
    // FL-953: on for a new account; the upgrade sets it off and asks once (migration 1795920000000-AutoStack)
    autoStack: {
      enabled: true,
      ask: false,
      rawJpeg: true,
      rawJpegPrimary: 'jpeg',
      filenameSuffixes: [...DEFAULT_AUTO_STACK_SUFFIXES],
      preferSuffixOnTop: true,
    },
    // FL-1484: AI work on this person's photos may use Frameleaf Cloud where Computers sends it.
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
      // D5: 4 GB is 4,000,000,000 bytes. An account that stored another size keeps it exactly.
      archiveSize: DecimalSize.GB * 4,
      includeEmbeddedVideos: false,
      // ACCOUNT-P5, prototype `preferences.jsx` Downloads: a details file beside each photo. There is no
      // original-or-edited choice: a download is the version on screen (owner, 2026-10-16).
      includeSidecar: true,
      // FL-826: the file as it was uploaded, as before the choice existed
      defaultFormat: 'original',
    },
    // ACCOUNT-P3, prototype `preferences.jsx` Look: the search screens leave archived photos out unless asked
    // for. Applied by the client (it sends the visibility); search with no visibility is unchanged.
    search: {
      includeArchived: false,
      classic: false,
    },
    // FL-783: dates and times follow the region until the person picks a format.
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
    // FL-813: off until the person asks for it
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
    // FL-1398, prototype `LibraryViewMenu.jsx` `DEFAULT_VIEW`: Browse is a bare grid, Timeline and Work
    // show the time taken; stacks stay together and partner photos show.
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
    },
    pets: {
      sidebarWeb: true,
    },
    bestPhotos: {
      enabled: true,
      sidebarWeb: true,
    },
    // FL-1886: the usual sidebar. FL-2069: Library care and Automations are in Settings unless turned on here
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
    topNav: {
      boards: true,
      clients: false,
      studio: true,
    },
    lockedPin: {
      relockMinutes: LOCKED_RELOCK_MINUTES_DEFAULT,
    },
    savedSearches: [],
    // FL-832: no rules of the person's own; duplicates suggest the keeper in Frameleaf's order
    duplicates: {
      keepRules: [],
    },
    automations: {
      dismissedSuggestions: [],
    },
  };
};

export const getPreferences = (metadata: UserMetadataItem[]): FrameleafUserPreferences => {
  const preferences = getDefaultPreferences();
  const item = metadata.find(({ key }) => key === UserMetadataKey.Preferences);
  const partial = item?.value || {};
  for (const property of getKeysDeep(partial)) {
    set(preferences, property, get(partial, property));
  }
  // FL-2069: turning All albums off used to take the album list with it; keep it away until the person picks a number
  if (!preferences.sidebar.allAlbums && get(partial, 'sidebar.albumsCount') === undefined) {
    preferences.sidebar.albumsCount = 0;
  }
  // FL-2069: Library care used to be on unless turned off; a sidebar saved before the change keeps it
  if (get(partial, 'sidebar') !== undefined && get(partial, 'sidebar.libraryCare') === undefined) {
    preferences.sidebar.libraryCare = true;
  }
  // Accounts that enabled Clients before `topNav.clients` existed keep Clients in the top bar until hidden
  if (preferences.clients.enabled && get(partial, 'topNav.clients') === undefined) {
    preferences.topNav.clients = true;
  }

  return preferences;
};

/**
 * FL-329/FL-406: a system notice's text in the recipient's current account locale. Without a template, or
 * when the locale, catalog or arguments do not fit, the producer's supplied English is kept.
 */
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
    // an unreadable preference keeps English, like an absent one
  }
  return renderSystemNotification(template, notificationLocaleOf(getPreferences(metadata)), fallback);
};

/** The language a person's emails and notifications use: English until they choose one. */
export const localeOf = (metadata?: UserMetadataItem[]) => notificationLocaleOf(getPreferences(metadata ?? []));

export const getPreferencesPartial = (newPreferences: UserPreferences) => {
  const defaultPreferences = getDefaultPreferences();
  const partial: DeepPartial<UserPreferences> = {};
  for (const property of getKeysDeep(defaultPreferences)) {
    const newValue = get(newPreferences, property);
    if (newValue === '' || isNil(newValue)) {
      continue;
    }
    const defaultValue = get(defaultPreferences, property);
    if (newValue === defaultValue || isEqual(newValue, defaultValue)) {
      continue;
    }

    set(partial, property, newValue);
  }
  // FL-2069: without All albums, a missing count reads as none (`getPreferences`), so the usual count is kept too
  if (partial.sidebar?.allAlbums === false) {
    partial.sidebar.albumsCount = newPreferences.sidebar.albumsCount;
  }
  // FL-2069: a saved sidebar without Library care reads as on (`getPreferences`), so the choice is always kept
  if (partial.sidebar) {
    partial.sidebar.libraryCare = newPreferences.sidebar.libraryCare;
  }
  // With Clients enabled, an omitted `topNav.clients` reads as on (`getPreferences`), so keep the explicit choice
  if (partial.clients?.enabled === true) {
    partial.topNav = { ...partial.topNav, clients: newPreferences.topNav.clients };
  }

  return partial;
};

/**
 * FL-77: enforce who may change what before an update is merged.
 * - A user can never set `cast.adminDisabled`; it is dropped from their update.
 * - While casting is turned off by an administrator, a user cannot turn casting on (403), and
 *   a request that sends it as off leaves their stored choice untouched so it applies again
 *   when the administrator allows casting.
 * - An administrator may set `cast.adminDisabled`; while it is (or becomes) true, the user's
 *   own `cast.gCastEnabled` choice is preserved rather than overwritten.
 * - An administrator never rewrites the account's private Locked choices (`privacy`) or its saved
 *   searches (`savedSearches`, FL-49); both are dropped from an administrator's update.
 */
export const restrictPreferencesUpdate = (
  current: FrameleafUserPreferences,
  dto: UserPreferencesUpdateDto,
  editor: PreferencesEditor,
): UserPreferencesUpdateDto => {
  // Locked people, pets and tags, saved searches (FL-49) and how long an unlock lasts (FL-517) are the
  // account owner's private choices.
  // FL-556: so is letting uploads bring photos back from the Trash.
  // FL-1484: and whether their photos may use Frameleaf Cloud.
  // FL-813: and whether what they deleted may be uploaded again.
  const {
    privacy: _privacy,
    savedSearches: _savedSearches,
    lockedPin: _lockedPin,
    trash: _trash,
    cloudProcessing: _cloudProcessing,
    backup: _backup,
    ...ownerOnly
  } = dto;
  const allowed =
    editor === 'admin' &&
    (dto.privacy !== undefined ||
      dto.savedSearches !== undefined ||
      dto.lockedPin !== undefined ||
      dto.trash !== undefined ||
      dto.cloudProcessing !== undefined ||
      dto.backup !== undefined)
      ? ownerOnly
      : dto;

  if (!allowed.cast) {
    return allowed;
  }

  const cast = { ...allowed.cast };

  if (editor === 'user') {
    delete cast.adminDisabled;
    if (current.cast.adminDisabled) {
      if (cast.gCastEnabled === true) {
        throw new ForbiddenException(CAST_DISABLED_BY_ADMIN_MESSAGE);
      }
      delete cast.gCastEnabled;
    }
  } else {
    const adminDisabled = cast.adminDisabled ?? current.cast.adminDisabled;
    if (adminDisabled) {
      delete cast.gCastEnabled;
    }
  }

  return { ...allowed, cast };
};

/**
 * FL-77: a digest of the preferences exactly as they are stored (the partial that
 * `getPreferencesPartial` writes), reported to clients as `revision`. It changes whenever a
 * stored value changes, including values a response does not show as stored (the user's own
 * casting choice while an administrator has turned casting off, or Locked choices hidden from
 * administrators), so an editor can tell that the account changed since it loaded it. No
 * schema change is needed: user_metadata keeps one JSON value per key.
 */
export const getPreferencesRevision = (preferences: FrameleafUserPreferences): string => {
  const partial: DeepPartial<FrameleafUserPreferences> = getPreferencesPartial(preferences);
  // FL-1745: "Pause all" on the Downloads page is not a setting; pausing must not make an open Settings page stale
  if (partial.boards) {
    delete partial.boards.downloadsPaused;
    if (Object.keys(partial.boards).length === 0) {
      delete partial.boards;
    }
  }
  // FL-1979: nor is a dismissed automation suggestion
  delete partial.automations;
  return createHash('sha256').update(canonicalJson(partial)).digest('hex').slice(0, 32);
};

/** FL-77: reject an update made against preferences that have since changed (409). */
export const assertPreferencesRevision = (current: FrameleafUserPreferences, expectedRevision?: string) => {
  if (expectedRevision !== undefined && expectedRevision !== getPreferencesRevision(current)) {
    throw new ConflictException(PREFERENCES_CHANGED_MESSAGE);
  }
};

/**
 * Merges an update into the current preferences. When the update carries `expectedRevision`
 * (and `lockedSession` says the editor cannot see searches naming Locked people, pets or tags, which
 * a replaced list then keeps)
 * it is applied only if the stored preferences still match that revision; the field itself is
 * never stored. Only the groups and fields the update names change, so unrelated groups are
 * preserved.
 */
export const mergePreferences = (
  preferences: FrameleafUserPreferences,
  dto: UserPreferencesUpdateDto,
  editor: PreferencesEditor,
  { lockedSession = false }: { lockedSession?: boolean } = {},
) => {
  const { expectedRevision, ...changes } = dto;
  assertPreferencesRevision(preferences, expectedRevision);
  const update = restrictPreferencesUpdate(preferences, changes, editor);
  if (lockedSession && update.savedSearches) {
    // FL-49: a locked session never saw the searches that name a Locked person, pet or tag, so
    // replacing the list from it keeps them rather than deleting what it could not show
    const visible = new Set(withoutLockedSavedSearches(preferences.savedSearches, preferences.privacy.suppression));
    update.savedSearches = [
      ...update.savedSearches,
      ...preferences.savedSearches.filter((search) => !visible.has(search)),
    ];
    // the kept searches count towards the same limits the request was checked against
    if (update.savedSearches.length > SAVED_SEARCH_MAX_COUNT) {
      throw new BadRequestException(`At most ${SAVED_SEARCH_MAX_COUNT} saved searches, including any kept Locked`);
    }
    const names = update.savedSearches.map(({ name }) => name.toLocaleLowerCase());
    if (new Set(names).size !== names.length) {
      throw new BadRequestException('Saved search names must be unique, including any kept Locked');
    }
  }
  const skippedDeleted = { ...preferences.backup.skipDeleted };
  for (const key of getKeysDeep(update)) {
    set(preferences, key, get(update, key));
  }
  // FL-556: the window is temporary whatever the client asked for.
  const latest = Date.now() + TRASH_REUPLOAD_WINDOW_MS;
  if (Date.parse(preferences.trash.reuploadUntil) > latest) {
    preferences.trash.reuploadUntil = new Date(latest).toISOString();
  }
  // FL-813: the server keeps the time it was turned on, so turning it on never reaches back to earlier
  // deletions, and turning it off and on again starts afresh.
  const skipDeleted = preferences.backup.skipDeleted;
  if (!skipDeleted.enabled) {
    skipDeleted.since = '';
  } else if (!skippedDeleted.enabled || Number.isNaN(Date.parse(skippedDeleted.since))) {
    skipDeleted.since = new Date().toISOString();
  } else {
    skipDeleted.since = skippedDeleted.since;
  }

  return preferences;
};

/**
 * FL-813: the time from which this account's permanent deletions keep their bytes from being uploaded
 * again, or undefined while the account has not asked for that.
 */
export const uploadSkipSince = (preferences: Pick<UserPreferences, 'backup'>): Date | undefined => {
  const { enabled, since } = preferences.backup.skipDeleted;
  const time = Date.parse(since);
  return enabled && !Number.isNaN(time) ? new Date(time) : undefined;
};

/** FL-556: how long uploads may bring photos back from the Trash once an account allows it. */
export const TRASH_REUPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export const isTrashReuploadOpen = (preferences: UserPreferences, now = Date.now()) =>
  Date.parse(preferences.trash.reuploadUntil) > now;
