/**
 * Account preference rules for the Frameleaf account preferences editor (FL-77).
 *
 * Ported from the design template's `account-preferences.mjs`, `account-preference-settings.mjs`
 * and `AccountPreferences.jsx`. These are account preferences, not administrator-enforced module
 * permissions: a feature switch only decides which tools and navigation an account sees and never
 * denies API access. The one administrator-enforced value is `cast.adminDisabled`, which only the
 * admin endpoint accepts.
 *
 * The draft is a flat record keyed by `group.field`, so a change, a comparison and the partial
 * update sent to the server all work on the same keys. Only changed keys are ever sent, which is
 * what keeps unrelated groups (and the account's private Locked choices) untouched.
 */
import {
  AssetOrder,
  type SidebarSection,
  type UserPreferencesResponseDto,
  type UserPreferencesUpdateDto,
} from '@frameleaf/sdk';
import { isEqual } from 'lodash-es';
import type { DisplayFormat } from '$lib/frameleaf/date-format';
import { DEFAULT_TOP_NAV, USUAL_SIDEBAR } from '$lib/frameleaf/navigation';

/** D5: one GB is 1,000,000,000 bytes. Archive sizes are stored as exact byte counts. */
export const GB = 1000 ** 3;
/** The binary GB the split sizes were saved in before D5 (1,073,741,824 bytes). */
export const LEGACY_GIB = 1024 ** 3;

/** The server stores "show the support reminder now" as the epoch. */
export const REMINDER_ALLOWED_NOW = new Date(0).toISOString();

export type AccountPreferencesDraft = {
  'albums.defaultAssetOrder': AssetOrder;
  /** Partner sharing: albums a partner shared appear in the album list. */
  'albums.showPartnerAlbums': boolean;
  'folders.enabled': boolean;
  'folders.sidebarWeb': boolean;
  /** Clients (photography studios) is opt-in; on, it sits in the top bar. */
  'clients.enabled': boolean;
  'develop.importXmpEdits': boolean;
  'memories.enabled': boolean;
  'memories.sidebarWeb': boolean;
  /** Seconds; `null` while the field is empty. */
  'memories.duration': number | null;
  /** FL-880: Mother's Day and Father's Day memories. */
  'memories.occasions': boolean;
  /** FL-880: whose dates they use; `auto` follows the account's language and country. */
  'memories.occasionRegion': string;
  /** FL-2019: one photo from this day in past years, on the person's phones. */
  'memories.onThisDayPush': boolean;
  /** HH:mm, on each phone's own clock. */
  'memories.pushTime': string;
  /** The time zone for a phone that has not told the server its own: this browser's, sent with the time. */
  'memories.pushTimeZone': string;
  'people.enabled': boolean;
  'people.sidebarWeb': boolean;
  /** `null` while the field is empty. */
  'people.minimumFaces': number | null;
  /** FL-795: archived photos appear on person pages and count in People. */
  'people.includeArchived': boolean;
  'sharedLinks.enabled': boolean;
  'sharedLinks.sidebarWeb': boolean;
  'tags.enabled': boolean;
  'tags.sidebarWeb': boolean;
  'ratings.enabled': boolean;
  /** FL-953: bursts, quick retakes, RAW+JPEG pairs and filename-suffix variants stack themselves. */
  'autoStack.enabled': boolean;
  'autoStack.rawJpeg': boolean;
  'autoStack.rawJpegPrimary': 'jpeg' | 'raw';
  'autoStack.filenameSuffixes': string[];
  'autoStack.preferSuffixOnTop': boolean;
  'cast.gCastEnabled': boolean;
  /** Administrator only. */
  'cast.adminDisabled': boolean;
  'recentlyAdded.sidebarWeb': boolean;
  'pets.sidebarWeb': boolean;
  /** FL-1886: off, Best Photos leaves the sidebar and Explore and the account's photos are not scored. */
  'bestPhotos.enabled': boolean;
  'bestPhotos.sidebarWeb': boolean;
  /** FL-1886: the sidebar's other entries, each shown or hidden. */
  'sidebar.favorites': boolean;
  'sidebar.archive': boolean;
  'sidebar.locked': boolean;
  'sidebar.explore': boolean;
  'sidebar.places': boolean;
  'sidebar.documents': boolean;
  'sidebar.libraryCare': boolean;
  'sidebar.trash': boolean;
  'sidebar.support': boolean;
  'sidebar.allAlbums': boolean;
  'sidebar.allShared': boolean;
  'sidebar.sharedSpaces': boolean;
  'sidebar.recentAlbums': boolean;
  /** How many recently opened albums the sidebar lists: 3, 5 or 10. */
  'sidebar.recentAlbumsCount': number;
  /** FL-2069 */
  'sidebar.tidy': boolean;
  'sidebar.create': boolean;
  'sidebar.automations': boolean;
  'sidebar.feed': boolean;
  /** Top-level albums listed: 0 lists none, -1 every one. */
  'sidebar.albumsCount': number;
  /** Shared spaces listed while `sidebar.sharedSpaces` is on: -1 lists every one. */
  'sidebar.spacesCount': number;
  'sidebar.sectionOrder': SidebarSection[];
  /** Whether optional workspaces appear in the top navigation bar. */
  'topNav.boards': boolean;
  'topNav.clients': boolean;
  'topNav.studio': boolean;
  'emailNotifications.enabled': boolean;
  'emailNotifications.albumInvite': boolean;
  'emailNotifications.albumUpdate': boolean;
  'emailNotifications.newSignIn': boolean;
  /** Exact bytes; `null` while the field is empty or does not resolve to a byte count. */
  'download.archiveSize': number | null;
  'download.includeEmbeddedVideos': boolean;
  /** ACCOUNT-P5: archives put each photo's details file (XMP) beside it. */
  'download.includeSidecar': boolean;
  /** FL-826: `original`, `jpeg` or `web` (the SDK's `DownloadFormat`). */
  'download.defaultFormat': string;
  /** ACCOUNT-P3: searches that name no visibility include archived photos. */
  'search.includeArchived': boolean;
  /** FL-918: search questions go to classic search instead of the Library Assistant. */
  'search.classic': boolean;
  /** FL-2048: allow routing Frameleaf Assistant questions to Frameleaf Cloud when no home computer can plan them. */
  'search.cloudConsent': boolean;
  /** FL-1986: Boards albums, and what is in them, also show in Photos. */
  'boards.showInPhotos': boolean;
  /** FL-783: date order, independent of the language (`auto` follows the region). */
  'display.dateFormat': DisplayFormat['dateFormat'];
  /** FL-783: 12- or 24-hour clock, independent of the language (`auto` follows the region). */
  'display.hourCycle': DisplayFormat['hourCycle'];
  /** ACCOUNT-P2: a shared Space suggests which of my named people appear in it. */
  'people.suggestInSpaces': boolean;
  'purchase.showSupportBadge': boolean;
  'purchase.hideBuyButtonUntil': string;
  /** FL-556: Look & playback › Safety, the account's own choice (never on an administrator's editor) */
  'trash.reuploadUntil': string;
  /** FL-1484: AI work on this person's photos may use Frameleaf Cloud (the account's own choice) */
  'cloudProcessing.enabled': boolean;
  /** FL-922: days a new shared link lasts; `null` follows the server's default. */
  'sharedLinks.defaultExpiryDays': number | null;
};

export type AccountPreferenceKey = keyof AccountPreferencesDraft;
export type AccountPreferencesSection = 'features' | 'preferences' | 'notifications';
/** Who is editing: an administrator editing an account, or the signed-in account itself. */
export type AccountPreferencesEditorRole = 'admin' | 'self';

export type AccountFeatureId = 'folders' | 'memories' | 'people' | 'sharedLinks' | 'tags' | 'ratings' | 'cast';
export type AccountFeature = {
  id: AccountFeatureId;
  enabledKey: AccountPreferenceKey;
  sidebarKey?: AccountPreferenceKey;
};

/** The template's `ACCOUNT_FEATURES`, in its order. */
export const ACCOUNT_FEATURES: readonly AccountFeature[] = [
  { id: 'folders', enabledKey: 'folders.enabled', sidebarKey: 'folders.sidebarWeb' },
  { id: 'memories', enabledKey: 'memories.enabled', sidebarKey: 'memories.sidebarWeb' },
  { id: 'people', enabledKey: 'people.enabled', sidebarKey: 'people.sidebarWeb' },
  { id: 'sharedLinks', enabledKey: 'sharedLinks.enabled', sidebarKey: 'sharedLinks.sidebarWeb' },
  { id: 'tags', enabledKey: 'tags.enabled', sidebarKey: 'tags.sidebarWeb' },
  { id: 'ratings', enabledKey: 'ratings.enabled' },
  { id: 'cast', enabledKey: 'cast.gCastEnabled' },
];

export const ACCOUNT_PREFERENCES_SECTIONS: readonly AccountPreferencesSection[] = [
  'features',
  'preferences',
  'notifications',
];

/** The keys each editor page shows, matching the template's `PAGE_GROUPS`. */
export const SECTION_KEYS: Record<AccountPreferencesSection, readonly AccountPreferenceKey[]> = {
  features: [
    'folders.enabled',
    'folders.sidebarWeb',
    'clients.enabled',
    'memories.enabled',
    'memories.sidebarWeb',
    'memories.duration',
    'people.enabled',
    'people.sidebarWeb',
    'people.minimumFaces',
    'sharedLinks.enabled',
    'sharedLinks.sidebarWeb',
    'tags.enabled',
    'tags.sidebarWeb',
    'ratings.enabled',
    'cast.gCastEnabled',
    'cast.adminDisabled',
    'recentlyAdded.sidebarWeb',
    'pets.sidebarWeb',
    'topNav.boards',
    'topNav.clients',
    'topNav.studio',
  ],
  preferences: [
    'albums.defaultAssetOrder',
    'download.archiveSize',
    'develop.importXmpEdits',
    'download.includeEmbeddedVideos',
    'purchase.showSupportBadge',
    'purchase.hideBuyButtonUntil',
  ],
  notifications: [
    'emailNotifications.enabled',
    'emailNotifications.albumInvite',
    'emailNotifications.albumUpdate',
    'emailNotifications.newSignIn',
  ],
};

export const ALL_PREFERENCE_KEYS: readonly AccountPreferenceKey[] = ACCOUNT_PREFERENCES_SECTIONS.flatMap(
  (section) => SECTION_KEYS[section],
);

/** Only the admin endpoint accepts these; the account's own editor never sends them. */
const ADMIN_ONLY_KEYS: ReadonlySet<AccountPreferenceKey> = new Set(['cast.adminDisabled']);

/** An administrator decision, not an account preference: "Reset this page" leaves it alone. */
const RESET_EXCLUDED_KEYS: ReadonlySet<AccountPreferenceKey> = new Set(['cast.adminDisabled']);

/** The server's defaults (`server/src/utils/preferences.ts`), as the template's `createAccountPreferences`. */
export const createDefaultDraft = (): AccountPreferencesDraft => ({
  'albums.defaultAssetOrder': AssetOrder.Desc,
  'albums.showPartnerAlbums': true,
  // FL-146 (2026-09-27): what the prototype rail and tab bar show is on by default.
  'folders.enabled': true,
  'folders.sidebarWeb': true,
  'clients.enabled': false,
  'develop.importXmpEdits': true,
  'memories.enabled': true,
  'memories.sidebarWeb': true,
  'memories.duration': 5,
  'memories.occasions': true,
  'memories.occasionRegion': 'auto',
  'memories.onThisDayPush': true,
  'memories.pushTime': '09:00',
  'memories.pushTimeZone': '',
  'people.enabled': true,
  'people.sidebarWeb': true,
  'people.minimumFaces': 3,
  'people.includeArchived': false,
  'sharedLinks.enabled': true,
  'sharedLinks.sidebarWeb': true,
  'tags.enabled': true,
  'tags.sidebarWeb': true,
  // D6 (owner, 2026-10-16): star ratings are on by default.
  'ratings.enabled': true,
  'autoStack.enabled': true,
  'autoStack.rawJpeg': true,
  'autoStack.rawJpegPrimary': 'jpeg',
  'autoStack.filenameSuffixes': ['_edited', '-Edit', '-Enhanced-NR', '_HDR', '_PANO'],
  'autoStack.preferSuffixOnTop': true,
  'cast.gCastEnabled': false,
  'cast.adminDisabled': false,
  'recentlyAdded.sidebarWeb': true,
  'pets.sidebarWeb': true,
  'bestPhotos.enabled': true,
  'bestPhotos.sidebarWeb': true,
  'sidebar.favorites': true,
  'sidebar.archive': true,
  'sidebar.locked': true,
  'sidebar.explore': true,
  'sidebar.places': true,
  'sidebar.documents': true,
  'sidebar.libraryCare': false,
  'sidebar.trash': true,
  'sidebar.support': true,
  'sidebar.allAlbums': true,
  'sidebar.allShared': true,
  'sidebar.sharedSpaces': true,
  'sidebar.recentAlbums': true,
  'sidebar.recentAlbumsCount': USUAL_SIDEBAR.recentAlbumsCount,
  'sidebar.tidy': true,
  'sidebar.create': true,
  'sidebar.automations': false,
  'sidebar.feed': true,
  'sidebar.albumsCount': USUAL_SIDEBAR.albumsCount,
  'sidebar.spacesCount': USUAL_SIDEBAR.spacesCount,
  'sidebar.sectionOrder': USUAL_SIDEBAR.sectionOrder,
  'topNav.boards': DEFAULT_TOP_NAV.boards,
  'topNav.clients': DEFAULT_TOP_NAV.clients,
  'topNav.studio': DEFAULT_TOP_NAV.studio,
  'emailNotifications.enabled': true,
  'emailNotifications.albumInvite': true,
  'emailNotifications.albumUpdate': true,
  'emailNotifications.newSignIn': true,
  'download.archiveSize': 4 * GB,
  'download.includeEmbeddedVideos': false,
  'download.includeSidecar': true,
  'download.defaultFormat': 'original',
  'search.includeArchived': false,
  'search.classic': false,
  'search.cloudConsent': false,
  'boards.showInPhotos': false,
  'display.dateFormat': 'auto',
  'display.hourCycle': 'auto',
  'people.suggestInSpaces': false,
  'purchase.showSupportBadge': true,
  'purchase.hideBuyButtonUntil': new Date(2022, 1, 12).toISOString(),
  'trash.reuploadUntil': '',
  'cloudProcessing.enabled': true,
  'sharedLinks.defaultExpiryDays': null,
});

export const draftFromPreferences = (preferences: UserPreferencesResponseDto): AccountPreferencesDraft => ({
  'albums.defaultAssetOrder': preferences.albums.defaultAssetOrder,
  'albums.showPartnerAlbums': preferences.albums.showPartnerAlbums ?? true,
  'folders.enabled': preferences.folders.enabled,
  'folders.sidebarWeb': preferences.folders.sidebarWeb,
  'clients.enabled': preferences.clients?.enabled ?? false,
  'develop.importXmpEdits': preferences.develop?.importXmpEdits ?? true,
  'memories.enabled': preferences.memories.enabled,
  'memories.sidebarWeb': preferences.memories.sidebarWeb,
  'memories.duration': preferences.memories.duration,
  'memories.occasions': preferences.memories.occasions ?? true,
  'memories.occasionRegion': preferences.memories.occasionRegion ?? 'auto',
  'memories.onThisDayPush': preferences.memories.onThisDayPush ?? true,
  'memories.pushTime': preferences.memories.pushTime ?? '09:00',
  'memories.pushTimeZone': preferences.memories.pushTimeZone ?? '',
  'people.enabled': preferences.people.enabled,
  'people.sidebarWeb': preferences.people.sidebarWeb,
  'people.minimumFaces': preferences.people.minimumFaces ?? 3,
  'people.includeArchived': preferences.people.includeArchived ?? false,
  'sharedLinks.enabled': preferences.sharedLinks.enabled,
  'sharedLinks.sidebarWeb': preferences.sharedLinks.sidebarWeb,
  'tags.enabled': preferences.tags.enabled,
  'tags.sidebarWeb': preferences.tags.sidebarWeb,
  'ratings.enabled': preferences.ratings.enabled,
  'autoStack.enabled': preferences.autoStack?.enabled ?? true,
  'autoStack.rawJpeg': preferences.autoStack?.rawJpeg ?? true,
  'autoStack.rawJpegPrimary': preferences.autoStack?.rawJpegPrimary === 'raw' ? 'raw' : 'jpeg',
  'autoStack.filenameSuffixes': preferences.autoStack?.filenameSuffixes ?? [
    '_edited',
    '-Edit',
    '-Enhanced-NR',
    '_HDR',
    '_PANO',
  ],
  'autoStack.preferSuffixOnTop': preferences.autoStack?.preferSuffixOnTop ?? true,
  'cast.gCastEnabled': preferences.cast.gCastEnabled,
  'cast.adminDisabled': preferences.cast.adminDisabled,
  'recentlyAdded.sidebarWeb': preferences.recentlyAdded.sidebarWeb,
  'pets.sidebarWeb': preferences.pets?.sidebarWeb ?? true,
  'bestPhotos.enabled': preferences.bestPhotos?.enabled ?? true,
  'bestPhotos.sidebarWeb': preferences.bestPhotos?.sidebarWeb ?? true,
  'sidebar.favorites': preferences.sidebar?.favorites ?? true,
  'sidebar.archive': preferences.sidebar?.archive ?? true,
  'sidebar.locked': preferences.sidebar?.locked ?? true,
  'sidebar.explore': preferences.sidebar?.explore ?? true,
  'sidebar.places': preferences.sidebar?.places ?? true,
  'sidebar.documents': preferences.sidebar?.documents ?? true,
  'sidebar.libraryCare': preferences.sidebar?.libraryCare ?? false,
  'sidebar.trash': preferences.sidebar?.trash ?? true,
  'sidebar.support': preferences.sidebar?.support ?? true,
  'sidebar.allAlbums': preferences.sidebar?.allAlbums ?? true,
  'sidebar.allShared': preferences.sidebar?.allShared ?? true,
  'sidebar.sharedSpaces': preferences.sidebar?.sharedSpaces ?? true,
  'sidebar.recentAlbums': preferences.sidebar?.recentAlbums ?? true,
  'sidebar.recentAlbumsCount': preferences.sidebar?.recentAlbumsCount ?? USUAL_SIDEBAR.recentAlbumsCount,
  'sidebar.tidy': preferences.sidebar?.tidy ?? true,
  'sidebar.create': preferences.sidebar?.create ?? true,
  'sidebar.automations': preferences.sidebar?.automations ?? false,
  'sidebar.feed': preferences.sidebar?.feed ?? true,
  'sidebar.albumsCount': preferences.sidebar?.albumsCount ?? USUAL_SIDEBAR.albumsCount,
  'sidebar.spacesCount': preferences.sidebar?.spacesCount ?? USUAL_SIDEBAR.spacesCount,
  'sidebar.sectionOrder': preferences.sidebar?.sectionOrder ?? USUAL_SIDEBAR.sectionOrder,
  'topNav.boards': preferences.topNav?.boards ?? DEFAULT_TOP_NAV.boards,
  'topNav.clients': preferences.topNav?.clients ?? (preferences.clients?.enabled ? true : DEFAULT_TOP_NAV.clients),
  'topNav.studio': preferences.topNav?.studio ?? DEFAULT_TOP_NAV.studio,
  'emailNotifications.enabled': preferences.emailNotifications.enabled,
  'emailNotifications.albumInvite': preferences.emailNotifications.albumInvite,
  'emailNotifications.albumUpdate': preferences.emailNotifications.albumUpdate,
  'emailNotifications.newSignIn': preferences.emailNotifications.newSignIn ?? true,
  'download.archiveSize': preferences.download.archiveSize,
  'download.includeEmbeddedVideos': preferences.download.includeEmbeddedVideos,
  'download.includeSidecar': preferences.download.includeSidecar,
  'download.defaultFormat': preferences.download.defaultFormat ?? 'original',
  'search.includeArchived': preferences.search.includeArchived,
  'search.classic': preferences.search.classic ?? false,
  'search.cloudConsent': preferences.search.cloudConsent ?? false,
  'boards.showInPhotos': preferences.boards?.showInPhotos ?? false,
  'display.dateFormat': preferences.display?.dateFormat ?? 'auto',
  'display.hourCycle': preferences.display?.hourCycle ?? 'auto',
  'people.suggestInSpaces': preferences.people.suggestInSpaces,
  'purchase.showSupportBadge': preferences.purchase.showSupportBadge,
  'purchase.hideBuyButtonUntil': preferences.purchase.hideBuyButtonUntil,
  'trash.reuploadUntil': preferences.trash.reuploadUntil,
  'cloudProcessing.enabled': preferences.cloudProcessing?.enabled ?? true,
  'sharedLinks.defaultExpiryDays': preferences.sharedLinks.defaultExpiryDays ?? null,
});

export const changedPreferenceKeys = (
  baseline: AccountPreferencesDraft,
  draft: AccountPreferencesDraft,
  keys: readonly AccountPreferenceKey[] = ALL_PREFERENCE_KEYS,
): AccountPreferenceKey[] => keys.filter((key) => !isEqual(draft[key], baseline[key]));

export const isDraftDirty = (
  baseline: AccountPreferencesDraft,
  draft: AccountPreferencesDraft,
  keys: readonly AccountPreferenceKey[] = ALL_PREFERENCE_KEYS,
) => changedPreferenceKeys(baseline, draft, keys).length > 0;

const isPositiveWholeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export type AccountPreferencesValidationError = 'minimum_faces' | 'memory_duration' | 'archive_size';

/**
 * The template's save checks, in its order. Only changed values are checked: an unchanged value is
 * never sent, so an older stored value can never block saving something else.
 */
export const validateDraft = (
  baseline: AccountPreferencesDraft,
  draft: AccountPreferencesDraft,
  keys: readonly AccountPreferenceKey[] = ALL_PREFERENCE_KEYS,
): AccountPreferencesValidationError | null => {
  const changed = new Set(changedPreferenceKeys(baseline, draft, keys));
  if (changed.has('people.minimumFaces') && !isPositiveWholeNumber(draft['people.minimumFaces'])) {
    return 'minimum_faces';
  }
  if (changed.has('memories.duration') && !isPositiveWholeNumber(draft['memories.duration'])) {
    return 'memory_duration';
  }
  if (changed.has('download.archiveSize') && !isPositiveWholeNumber(draft['download.archiveSize'])) {
    return 'archive_size';
  }
  return null;
};

/**
 * The partial update for the changed keys only. The account's own editor never sends the
 * administrator's casting decision, and nobody sends the casting choice while casting is turned
 * off (the server keeps the account's stored choice for when it is allowed again).
 */
export const preferencesPatch = (
  baseline: AccountPreferencesDraft,
  draft: AccountPreferencesDraft,
  role: AccountPreferencesEditorRole,
  keys: readonly AccountPreferenceKey[] = ALL_PREFERENCE_KEYS,
): UserPreferencesUpdateDto => {
  const patch: Record<string, Record<string, unknown>> = {};
  for (const key of changedPreferenceKeys(baseline, draft, keys)) {
    if (role === 'self' && ADMIN_ONLY_KEYS.has(key)) {
      continue;
    }
    if (key === 'cast.gCastEnabled' && draft['cast.adminDisabled']) {
      continue;
    }
    const [group, field] = key.split('.', 2);
    patch[group] ??= {};
    patch[group][field] = draft[key];
  }
  return patch as UserPreferencesUpdateDto;
};

/** Turning email off also turns off album invitations and updates, as in the template. */
export const withEmailNotifications = (draft: AccountPreferencesDraft, enabled: boolean): AccountPreferencesDraft => ({
  ...draft,
  'emailNotifications.enabled': enabled,
  ...(!enabled && { 'emailNotifications.albumInvite': false, 'emailNotifications.albumUpdate': false }),
});

/** "Reset this page": the page's defaults go into the draft; nothing is saved until Save. */
export const resetSection = (
  draft: AccountPreferencesDraft,
  section: AccountPreferencesSection,
  keys: readonly AccountPreferenceKey[] = SECTION_KEYS[section],
): AccountPreferencesDraft => {
  const defaults = createDefaultDraft();
  const next = { ...draft };
  for (const key of keys) {
    if (RESET_EXCLUDED_KEYS.has(key)) {
      continue;
    }
    (next as Record<AccountPreferenceKey, unknown>)[key] = defaults[key];
  }
  return next;
};

/** Bytes shown as decimal GB in the size field (D5). */
export const archiveSizeToGb = (bytes: number | null): number | null => (bytes === null ? null : bytes / GB);

/** A GB value from the size field, rounded to a whole number of bytes (`null` when empty). */
export const gbToArchiveSize = (gb: number | null | undefined): number | null =>
  typeof gb === 'number' && Number.isFinite(gb) ? Math.round(gb * GB) : null;

/**
 * D5: whether a stored split size is the `gb` preset, either as decimal bytes or as the binary bytes
 * saved before D5, so a legacy "4 GB" still reads as 4 GB until it is next changed.
 */
export const isArchiveSizePreset = (bytes: number | null, gb: number): boolean =>
  bytes !== null && (bytes === gb * GB || bytes === gb * LEGACY_GIB);

/** The support reminder date field: blank means "allow it now". */
export const reminderDateInput = (value: string): string =>
  !value || value === REMINDER_ALLOWED_NOW || !/^\d{4}-\d{2}-\d{2}/.test(value) ? '' : value.slice(0, 10);

export const reminderDateFromInput = (value: string): string =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : REMINDER_ALLOWED_NOW;

export type AccountPreferencesDraftState = {
  baseline: AccountPreferencesDraft;
  draft: AccountPreferencesDraft;
  /** The revision the baseline was loaded at, sent back as `expectedRevision`. */
  revision: string;
  /** Set when the account changed while this draft had unsaved changes. */
  stale: boolean;
};

export const createDraftState = (preferences: UserPreferencesResponseDto): AccountPreferencesDraftState => {
  const baseline = draftFromPreferences(preferences);
  return { baseline, draft: { ...baseline }, revision: preferences.revision, stale: false };
};

/**
 * Newer preferences arrived (a reload, another editor on this page, or a save elsewhere).
 * - Same revision: nothing to do.
 * - No unsaved changes: take them.
 * - Unsaved changes: the draft is never replaced. With `rebaseUnrelated` (an account's own
 *   settings groups, each editing a few keys) the draft moves onto the new revision when none of
 *   its keys changed; otherwise it is marked stale and the next save would be refused, until the
 *   editor loads the latest preferences. The administrator editor follows the template: any
 *   newer revision marks an unsaved draft stale.
 */
export const followLatestPreferences = (
  state: AccountPreferencesDraftState,
  latest: UserPreferencesResponseDto,
  options: { keys?: readonly AccountPreferenceKey[]; rebaseUnrelated?: boolean } = {},
): AccountPreferencesDraftState => {
  const { keys = ALL_PREFERENCE_KEYS, rebaseUnrelated = false } = options;
  if (latest.revision === state.revision) {
    return state;
  }

  const latestDraft = draftFromPreferences(latest);
  if (!isDraftDirty(state.baseline, state.draft, keys)) {
    return { baseline: latestDraft, draft: { ...latestDraft }, revision: latest.revision, stale: false };
  }

  if (rebaseUnrelated && !state.stale && !isDraftDirty(state.baseline, latestDraft, keys)) {
    const draft = { ...latestDraft };
    for (const key of keys) {
      (draft as Record<AccountPreferenceKey, unknown>)[key] = state.draft[key];
    }
    return { baseline: latestDraft, draft, revision: latest.revision, stale: false };
  }

  return { ...state, stale: true };
};
