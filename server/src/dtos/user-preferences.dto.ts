import { IANAZone } from 'luxon';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { HistoryBuilder } from 'src/decorators.js';
import { AssetOrderSchema, DownloadFormatSchema, UserAvatarColorSchema } from 'src/enum.js';
import {
  LIBRARY_COVERS,
  LOOK_DESIGNS,
  LOOK_FEATURES,
  LOOK_VIEWS,
  LOOK_WORKSPACES,
  SIDEBAR_SECTIONS,
} from 'src/types.js';
import {
  AUTO_STACK_RAW_JPEG_PRIMARIES,
  MAX_AUTO_STACK_SUFFIXES,
  MAX_AUTO_STACK_SUFFIX_LENGTH,
  normalizeAutoStackSuffixes,
} from 'src/utils/auto-stack.js';
import { DUPLICATE_KEEP_RULES } from 'src/utils/duplicate-keep-rules.js';
import { lookLayoutOf } from 'src/utils/look-layout.js';
import { NotificationLocalePreferencesSchema } from 'src/utils/notification-locale.js';
import { OCCASION_REGION_SETTINGS } from 'src/utils/occasions.js';
import {
  type FrameleafUserPreferences,
  getPreferencesRevision,
  withoutLockedSavedSearches,
} from 'src/utils/preferences.js';

// ============================================================================
// Constants & Shared Enum Schemas
// ============================================================================

export const PINNED_ALBUMS_MAX = 50;
export const SAVED_SEARCH_MAX_COUNT = 50;
export const SAVED_SEARCH_NAME_MAX_LENGTH = 100;
export const SAVED_SEARCH_QUERY_MAX_BYTES = 8192;

const ALLOWED_RELOCK_MINUTES = new Set([5, 15, 60]);
const LIBRARY_VIEW_GROUPS = new Set(['none', 'day', 'month', 'year']);
const PUSH_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const PATH_SEPARATOR_PATTERN = /[/\\\0]/;

const v3History = () => new HistoryBuilder().added('v3').getExtensions();

const AutoStackRawJpegPrimarySchema = z
  .enum(AUTO_STACK_RAW_JPEG_PRIMARIES)
  .describe('Which copy sits on top of an automatic RAW + JPEG stack: jpeg (default) or raw')
  .meta({ id: 'AutoStackRawJpegPrimary' });

const DuplicateKeepRuleSchema = z
  .enum(DUPLICATE_KEEP_RULES)
  .describe(
    'FL-832: a rule for which duplicate copy to keep. raw and heic prefer that format; largest the biggest file; highestResolution the most pixels; oldest and newest the capture date; inAlbum a copy in one of your albums; hasEdits an edited copy; favorite a favourite; mostMetadata the most details',
  )
  .meta({ id: 'DuplicateKeepRule' });

const DateFormatSchema = z
  .enum(['auto', 'iso', 'dmy', 'mdy'])
  .describe('FL-783: date order. auto follows the region; iso is 2026-11-01, dmy 01/11/2026, mdy 11/01/2026')
  .meta({ id: 'DisplayDateFormat' });

const HourCycleSchema = z
  .enum(['auto', 'h12', 'h23'])
  .describe('FL-783: clock. auto follows the region; h12 is 2:30 PM, h23 is 14:30')
  .meta({ id: 'DisplayHourCycle' });

const SuppressionScopeSchema = z.enum(['owned', 'visible']).meta({ id: 'SuppressionScope' });

const LookDesignSchema = z
  .enum(LOOK_DESIGNS)
  .describe('The web app design: classic, or v2 for Frameleaf 2.0')
  .meta({ id: 'LookDesign' });

const LibraryCoverSchema = z
  .enum(LIBRARY_COVERS)
  .describe("How large the photo at the top of Everyday's pages is: full (default), compact, or off")
  .meta({ id: 'LibraryCover' });

const LookViewSchema = z
  .enum(LOOK_VIEWS)
  .describe('The Frameleaf 2.0 view: everyday, or advanced')
  .meta({ id: 'LookView' });

const LookWorkspaceSchema = z.enum(LOOK_WORKSPACES).describe('A workspace').meta({ id: 'LookWorkspace' });

const LookFeatureSchema = z
  .enum(LOOK_FEATURES)
  .describe('A page the Frameleaf 2.0 sidebar and top bar can show')
  .meta({ id: 'LookFeature' });

const SidebarSectionSchema = z
  .enum(SIDEBAR_SECTIONS)
  .describe('A section of the web sidebar')
  .meta({ id: 'SidebarSection' });

const SavedSearchSchema = z
  .object({
    name: z.string().trim().min(1).max(SAVED_SEARCH_NAME_MAX_LENGTH).describe('Name shown in the search palette'),
    query: z
      .record(z.string(), z.unknown())
      .refine((query) => Buffer.byteLength(JSON.stringify(query)) <= SAVED_SEARCH_QUERY_MAX_BYTES, {
        message: `Saved search query must be at most ${SAVED_SEARCH_QUERY_MAX_BYTES} bytes of JSON`,
      })
      .describe('The search body to run, as the client sends it to the search endpoints'),
    pinned: z.boolean().optional().describe('Whether the search is a button in the quick filters row'),
  })
  .meta({ id: 'SavedSearch' });

// ============================================================================
// Preference Update Schemas
// ============================================================================

const AlbumsUpdateSchema = z
  .object({
    defaultAssetOrder: AssetOrderSchema.optional(),
    showPartnerAlbums: z.boolean().optional().describe('Whether albums a partner shared appear in the album list'),
    cleanupBannerDismissed: z.boolean().optional().describe('The Magic Albums cleanup banner has been dismissed'),
    pinned: z
      .array(z.uuidv4())
      .max(PINNED_ALBUMS_MAX)
      .optional()
      .describe('FL-1836: albums pinned to the sidebar, in the order last saved'),
    pinnedCustomOrder: z
      .boolean()
      .optional()
      .describe('FL-1836: pinned albums keep the saved order; false lists them A to Z'),
  })
  .optional()
  .describe('Album preferences')
  .meta({ id: 'AlbumsUpdate' });

const AvatarUpdateSchema = z
  .object({
    color: UserAvatarColorSchema.optional(),
  })
  .optional()
  .meta({ id: 'AvatarUpdate' });

const ClientsUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether Clients is in use and shown in the top bar'),
  })
  .optional()
  .meta({ id: 'ClientsUpdate' });

const BoardsUpdateSchema = z
  .object({
    showInPhotos: z
      .boolean()
      .optional()
      .describe(
        'Whether Boards albums, and the photos and videos in them, also show in Photos. Fonts, audio and other files stay in Boards, and so does an item in no album. Turning it on shares the ones that exist; while on, new downloads and new Boards albums are shared too. Turning it off stops sharing new ones and leaves the rest as they are',
      ),
  })
  .optional()
  .meta({ id: 'BoardsUpdate' });

const MemoriesUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether memories are enabled'),
    duration: z.int().min(1).optional().describe('Memory duration in seconds'),
    sidebarWeb: z.boolean().optional().describe('Whether memories appear in web sidebar'),
    occasions: z.boolean().optional().describe("Whether to make Mother's Day and Father's Day memories"),
    occasionRegion: z
      .enum(OCCASION_REGION_SETTINGS)
      .optional()
      .describe("Whose Mother's Day and Father's Day dates to use; auto follows the account's language and country"),
    weeklyRecapPush: z
      .boolean()
      .optional()
      .describe('Whether to send a notification when the weekly recap is ready; off by default'),
    onThisDayPush: z
      .boolean()
      .optional()
      .describe('Whether to send one photo from this day in past years, at most once a day; on by default'),
    pushTime: z
      .string()
      .regex(PUSH_TIME_PATTERN)
      .optional()
      .describe("When the On this day notification arrives, as HH:mm on each device's own clock"),
    pushTimeZone: z
      .string()
      .max(64)
      .refine((zone) => zone === '' || IANAZone.isValidZone(zone), 'Unknown time zone')
      .optional()
      .describe(
        'The time zone for pushTime on a device that has not registered its own, such as America/Edmonton; empty follows the server, so a client that sets pushTime sends this too',
      ),
    autoMovies: z
      .boolean()
      .optional()
      .describe(
        'Whether Frameleaf highlights auto-drafted Made for you movies from major trips, holidays, and milestones',
      ),
  })
  .optional()
  .meta({ id: 'MemoriesUpdate' });

const RatingsUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether ratings are enabled'),
  })
  .optional()
  .meta({ id: 'RatingsUpdate' });

const AutoStackUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether bursts and quick retakes stack themselves, best photo on top'),
    ask: z.boolean().optional().describe('Whether to ask once to turn automatic stacking on (accounts from before it)'),
    rawJpeg: z
      .boolean()
      .optional()
      .describe('Whether RAW and JPEG/HEIC copies that share a filename stem stack themselves automatically'),
    rawJpegPrimary: AutoStackRawJpegPrimarySchema.optional(),
    filenameSuffixes: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(MAX_AUTO_STACK_SUFFIX_LENGTH)
          .refine((value) => !PATH_SEPARATOR_PATTERN.test(value), 'Suffix cannot contain path separators'),
      )
      .max(MAX_AUTO_STACK_SUFFIXES)
      .transform((values) => normalizeAutoStackSuffixes(values))
      .optional()
      .describe(
        'Filename suffixes before the extension to stack with their base photo, such as _edited or -Edit. Empty turns suffix stacking off',
      ),
    preferSuffixOnTop: z
      .boolean()
      .optional()
      .describe('Whether a suffix-matched copy such as _edited sits on top of its base photo'),
  })
  .optional()
  .meta({ id: 'AutoStackUpdate' });

const CloudProcessingUpdateSchema = z
  .object({
    enabled: z
      .boolean()
      .optional()
      .describe('Whether AI work on your photos may use Frameleaf Cloud (false: only at home)'),
  })
  .optional()
  .meta({ id: 'CloudProcessingUpdate' });

const BackupUpdateSchema = z
  .object({
    skipDeleted: z
      .object({
        enabled: z
          .boolean()
          .optional()
          .describe(
            'Whether photos and videos you permanently delete from now on are refused when a phone or app uploads them again',
          ),
      })
      .optional()
      .meta({ id: 'BackupSkipDeletedUpdate' }),
  })
  .optional()
  .meta({ id: 'BackupPreferencesUpdate' });

const FoldersUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether folders are enabled'),
    sidebarWeb: z.boolean().optional().describe('Whether folders appear in web sidebar'),
  })
  .optional()
  .meta({ id: 'FoldersUpdate' });

const PeopleUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether people are enabled'),
    sidebarWeb: z.boolean().optional().describe('Whether people appear in web sidebar'),
    minimumFaces: z.int().min(1).optional().describe('People face threshold'),
    suggestInSpaces: z
      .boolean()
      .optional()
      .describe('Whether a shared Space suggests which of my named people appear in it')
      .meta(v3History()),
    includeArchived: z
      .boolean()
      .optional()
      .describe(
        "Whether archived photos appear on person pages and count in People. Off by default: People shows only photos on the timeline. Pages and counts follow each viewer's own choice, partners included; clients apply it on the person page by naming no visibility. The featured photo picked automatically for a person follows the person owner's choice",
      )
      .meta(new HistoryBuilder().added('v3.4.0').getExtensions()),
  })
  .optional()
  .meta({ id: 'PeopleUpdate' });

const SharedLinksUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether shared links are enabled'),
    sidebarWeb: z.boolean().optional().describe('Whether shared links appear in web sidebar'),
    defaultExpiryDays: z
      .int()
      .min(1)
      .max(3650)
      .nullable()
      .optional()
      .describe(
        "Days a new shared link lasts when created with the default expiry; null uses the server's default (none: never expires)",
      )
      .meta(v3History()),
  })
  .optional()
  .meta({ id: 'SharedLinksUpdate' });

const TagsUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether tags are enabled'),
    sidebarWeb: z.boolean().optional().describe('Whether tags appear in web sidebar'),
  })
  .optional()
  .meta({ id: 'TagsUpdate' });

const EmailNotificationsUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether email notifications are enabled'),
    albumInvite: z.boolean().optional().describe('Whether to receive email notifications for album invites'),
    albumUpdate: z.boolean().optional().describe('Whether to receive email notifications for album updates'),
    newSignIn: z.boolean().optional().describe('Whether to receive email when a new device signs in'),
  })
  .optional()
  .meta({ id: 'EmailNotificationsUpdate' });

const DownloadUpdateSchema = z
  .object({
    archiveSize: z.int().min(1).optional().describe('Maximum archive size in bytes'),
    includeEmbeddedVideos: z.boolean().optional().describe('Whether to include embedded videos in downloads'),
    includeSidecar: z
      .boolean()
      .optional()
      .describe("Whether an archive download puts each photo's details file (XMP sidecar) beside it")
      .meta(v3History()),
    defaultFormat: DownloadFormatSchema.optional()
      .describe(
        'FL-826: the format downloads use unless one is chosen: original, jpeg (high-quality JPEG, full size) or web (2048 px JPEG). Archive downloads that name no format follow it',
      )
      .meta(v3History()),
  })
  .optional()
  .meta({ id: 'DownloadUpdate' });

const DuplicatesUpdateSchema = z
  .object({
    keepRules: z
      .array(DuplicateKeepRuleSchema)
      .max(DUPLICATE_KEEP_RULES.length)
      .transform((rules) => [...new Set(rules)])
      .optional()
      .describe(
        'Rules for which duplicate copy is suggested as the keeper, most important first; a tie goes to the next rule. Empty uses the default order (raw, heic, largest, mostMetadata). Repeats are dropped',
      )
      .meta(v3History()),
  })
  .optional()
  .meta({ id: 'DuplicatesUpdate' });

const DisplayUpdateSchema = z
  .object({
    dateFormat: DateFormatSchema.optional(),
    hourCycle: HourCycleSchema.optional(),
  })
  .optional()
  .describe('FL-783: how dates and times appear, independent of the language')
  .meta({ id: 'DisplayPreferencesUpdate' });

const SearchPreferencesUpdateSchema = z
  .object({
    includeArchived: z
      .boolean()
      .optional()
      .describe(
        'Whether the search screens show archived photos. Clients apply it by sending a visibility; the server does not change a search that names none',
      ),
    classic: z
      .boolean()
      .optional()
      .describe('FL-918: whether search questions use classic search instead of the Library Assistant'),
    cloudConsent: z
      .boolean()
      .optional()
      .describe('FL-2048: whether this person consented to route Frameleaf Assistant questions to Frameleaf Cloud'),
  })
  .optional()
  .meta({ id: 'SearchPreferencesUpdate' });

const PurchaseUpdateSchema = z
  .object({
    showSupportBadge: z.boolean().optional().describe('Whether to show support badge'),
    hideBuyButtonUntil: z.string().optional().describe('Date until which to hide buy button'),
  })
  .optional()
  .meta({ id: 'PurchaseUpdate' });

const TrashUpdateSchema = z
  .object({
    reuploadUntil: z
      .string()
      .optional()
      .describe(
        'Until when uploading a photo that is in the Trash brings it back instead of reporting a duplicate (empty to turn off; at most 24 hours ahead)',
      ),
  })
  .optional()
  .meta({ id: 'TrashPreferencesUpdate' });

const CastUpdateSchema = z
  .object({
    gCastEnabled: z.boolean().optional().describe('Whether Google Cast is enabled'),
    adminDisabled: z
      .boolean()
      .optional()
      .describe(
        'Administrator only: turn casting off for this user. Accepted only by the admin user preferences endpoint; ignored when a user updates their own preferences',
      ),
  })
  .optional()
  .meta({ id: 'CastUpdate' });

const LockedPinUpdateSchema = z
  .object({
    relockMinutes: z
      .int()
      .min(5)
      .max(60)
      .refine((minutes) => ALLOWED_RELOCK_MINUTES.has(minutes), { message: 'relockMinutes must be 5, 15 or 60' })
      .optional()
      .describe('How long Locked photos stay open after the PIN unlocks them: 5, 15 or 60 minutes'),
  })
  .optional()
  .describe('Locked PIN preferences (FL-517). Only the account itself can change them')
  .meta({ id: 'LockedPinUpdate' });

const SuppressionUpdateSchema = z
  .object({
    tagIds: z.array(z.uuidv4()).optional().describe('Tag IDs to suppress from locked browsing sessions'),
    personIds: z.array(z.uuidv4()).optional().describe('Person IDs to suppress from locked browsing sessions'),
    petIds: z.array(z.uuidv4()).optional().describe('Pet IDs to suppress from locked browsing sessions'),
    scope: SuppressionScopeSchema.optional().describe(
      'Whether suppression applies only to owned assets or all visible assets',
    ),
  })
  .optional()
  .meta({ id: 'SuppressionUpdate' });

const PrivacyUpdateSchema = z
  .object({
    suppression: SuppressionUpdateSchema,
  })
  .optional()
  .describe('Privacy preferences')
  .meta({ id: 'PrivacyUpdate' });

const RecentlyAddedUpdateSchema = z
  .object({
    sidebarWeb: z.boolean().optional().describe('Whether the recently added page appears in the web sidebar'),
  })
  .optional()
  .meta({ id: 'RecentlyAddedUpdate' });

const PetsUpdateSchema = z
  .object({
    sidebarWeb: z.boolean().optional().describe('Whether pets appear in web sidebar'),
  })
  .optional()
  .meta({ id: 'PetsUpdate' });

const BestPhotosUpdateSchema = z
  .object({
    enabled: z.boolean().optional().describe("Whether Best Photos is used; off, the account's photos are not scored"),
    sidebarWeb: z.boolean().optional().describe('Whether Best Photos appears in web sidebar'),
  })
  .optional()
  .meta({ id: 'BestPhotosUpdate' });

const SidebarUpdateSchema = z
  .object({
    favorites: z.boolean().optional().describe('Whether the web sidebar shows Favorites'),
    archive: z.boolean().optional().describe('Whether the web sidebar shows Archive'),
    locked: z.boolean().optional().describe('Whether the web sidebar shows Locked'),
    explore: z.boolean().optional().describe('Whether the web sidebar shows Explore'),
    places: z.boolean().optional().describe('Whether the web sidebar shows Places'),
    documents: z.boolean().optional().describe('Whether the web sidebar shows Documents'),
    libraryCare: z.boolean().optional().describe('Whether the web sidebar shows Library care'),
    trash: z.boolean().optional().describe('Whether the web sidebar shows Trash'),
    support: z.boolean().optional().describe('Whether the web sidebar shows the support entry'),
    allAlbums: z.boolean().optional().describe('Whether the web sidebar shows All albums'),
    allShared: z.boolean().optional().describe('Whether the web sidebar shows All shared'),
    sharedSpaces: z.boolean().optional().describe('Whether the web sidebar shows shared spaces and partner libraries'),
    recentAlbums: z.boolean().optional().describe('Whether the web sidebar shows recently opened albums'),
    recentAlbumsCount: z
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe('How many recently opened albums the web sidebar lists'),
    tidy: z.boolean().optional().describe('Whether the web sidebar shows Tidy'),
    create: z.boolean().optional().describe('Whether the web sidebar shows Create'),
    automations: z.boolean().optional().describe('Whether the web sidebar shows Automations'),
    feed: z.boolean().optional().describe('Whether the web sidebar shows Family feed'),
    albumsCount: z
      .int()
      .min(-1)
      .max(1000)
      .optional()
      .describe('How many top-level albums the web sidebar lists: 0 lists none, -1 every one'),
    spacesCount: z
      .int()
      .min(-1)
      .max(1000)
      .optional()
      .describe('How many shared spaces the web sidebar lists: -1 lists every one'),
    sectionOrder: z
      .array(SidebarSectionSchema)
      .refine(
        (order) => order.length === SIDEBAR_SECTIONS.length && new Set(order).size === order.length,
        'Each section must be named once',
      )
      .optional()
      .describe('The order of the web sidebar sections. Names every section once.'),
  })
  .optional()
  .meta({ id: 'SidebarUpdate' });

// Plain text, not the enum: a name this server does not know (from a newer or older app) is dropped, not refused.
const LookFeatureNamesSchema = z.array(z.string().max(40)).max(100);

const LookLayoutUpdateSchema = z
  .object({
    lists: z
      .object({
        main: LookFeatureNamesSchema.describe('The main list, under Library'),
        shared: LookFeatureNamesSchema.describe('The Shared section'),
        explore: LookFeatureNamesSchema.describe('The Explore and Tools section'),
        foot: LookFeatureNamesSchema.describe('The bottom of the sidebar, beside Settings'),
        bar: LookFeatureNamesSchema.describe('The top bar, beside Library; five at most'),
        used: LookFeatureNamesSchema.describe('Workspaces that join the top bar once they have been opened'),
        hidden: LookFeatureNamesSchema.describe('Only in search'),
      })
      .optional()
      .describe(
        'The features in each place, in order. Each is kept once, unknown names are dropped, and one that is missing goes to its usual place',
      )
      .meta({ id: 'LookListsUpdate' }),
    sectionOrder: z.array(z.string().max(40)).max(20).optional().describe('The order of the sidebar sections'),
    albumsCount: z
      .int()
      .min(-1)
      .max(1000)
      .optional()
      .describe('How many top-level albums the sidebar lists: 0 lists none, -1 every one'),
    recentAlbumsCount: z.int().min(0).max(10).optional().describe('How many recently opened albums it lists'),
    spacesCount: z
      .int()
      .min(-1)
      .max(1000)
      .optional()
      .describe('How many shared spaces the sidebar lists: 0 lists none, -1 every one'),
    allAlbums: z.boolean().optional().describe('Whether the sidebar shows All Albums'),
  })
  .meta({ id: 'LookLayoutUpdate' });

const LookUpdateSchema = z
  .object({
    design: LookDesignSchema.optional(),
    view: LookViewSchema.optional(),
    used: z
      .array(LookWorkspaceSchema)
      .max(LOOK_WORKSPACES.length)
      .refine((used) => new Set(used).size === used.length, 'Each workspace may be named once')
      .meta({ uniqueItems: true })
      .optional()
      .describe('The workspaces this account has opened. They join the Everyday menu'),
    layouts: z
      .object({ everyday: LookLayoutUpdateSchema.optional(), advanced: LookLayoutUpdateSchema.optional() })
      .optional()
      .describe('How each view of Frameleaf 2.0 is arranged')
      .meta({ id: 'LookLayoutsUpdate' }),
  })
  .optional()
  .meta({ id: 'LookUpdate' });

const TopNavUpdateSchema = z
  .object({
    boards: z.boolean().optional().describe('Whether the top navigation bar shows Boards'),
    clients: z.boolean().optional().describe('Whether the top navigation bar shows Clients'),
    studio: z.boolean().optional().describe('Whether the top navigation bar shows Studio'),
  })
  .optional()
  .meta({ id: 'TopNavUpdate' });

const LibraryViewUpdateSchema = z
  .object({
    scrubber: z.boolean().optional().describe('Whether the Timeline shows the year scrubber'),
    crop: z
      .boolean()
      .optional()
      .describe('Whether Browse and Work crop each photo to fill its tile; off shows the whole photo'),
    groupBy: z
      .string()
      .refine((value) => LIBRARY_VIEW_GROUPS.has(value), { message: 'groupBy must be none, day, month or year' })
      .optional()
      .describe('How Browse and Work group photos into sections: none, day, month or year'),
    stacksTogether: z
      .boolean()
      .optional()
      .describe('Whether a stack shows as one photo with a count; off shows every photo in it'),
    partnerPhotos: z.boolean().optional().describe('Whether the Library also shows photos a partner shares'),
    archived: z.boolean().optional().describe('Whether the Library also shows archived items'),
    ratings: z.boolean().optional().describe('Whether photos show their rating'),
    favorites: z.boolean().optional().describe('Whether favorite photos show a heart'),
    badges: z.boolean().optional().describe('Whether photos show video length and badges'),
    timelineTime: z.boolean().optional().describe('Timeline: whether photos show the time taken'),
    timelineNames: z.boolean().optional().describe('Timeline: whether photos show the file name'),
    browseTime: z.boolean().optional().describe('Browse: whether photos show the time taken'),
    browseNames: z.boolean().optional().describe('Browse: whether photos show the file name'),
    workTime: z.boolean().optional().describe('Work: whether photos show the time taken'),
    workNames: z.boolean().optional().describe('Work: whether photos show the file name'),
    quickFilters: z.boolean().optional().describe('Whether the library shows the quick filters row'),
    quickFilterButtons: z
      .array(z.string().min(1).max(50))
      .max(50)
      .optional()
      .describe('The buttons in the quick filters row, by id'),
    highlights: z
      .boolean()
      .optional()
      .describe('Whether the library shows the Highlights & Memories strip above photos'),
    cover: LibraryCoverSchema.optional(),
  })
  .optional()
  .describe('Library View menu choices')
  .meta({ id: 'LibraryViewUpdate' });

const SavedSearchesUpdateSchema = z
  .array(SavedSearchSchema)
  .max(SAVED_SEARCH_MAX_COUNT)
  .refine((items) => new Set(items.map(({ name }) => name.toLocaleLowerCase())).size === items.length, {
    message: 'Saved search names must be unique',
  })
  .optional()
  .describe(
    `Saved searches, replacing the whole list (at most ${SAVED_SEARCH_MAX_COUNT}). Only the account itself can change them`,
  );

const UserPreferencesUpdateSchema = z
  .object({
    develop: z.object({ importXmpEdits: z.boolean().optional() }).optional(),
    notifications: NotificationLocalePreferencesSchema.optional().describe(
      'Origin-server system notification language: account locale and optional session-specific device overrides. Save devices as a whole list with expectedRevision.',
    ),
    albums: AlbumsUpdateSchema,
    avatar: AvatarUpdateSchema,
    cast: CastUpdateSchema,
    download: DownloadUpdateSchema,
    emailNotifications: EmailNotificationsUpdateSchema,
    folders: FoldersUpdateSchema,
    clients: ClientsUpdateSchema,
    boards: BoardsUpdateSchema,
    memories: MemoriesUpdateSchema,
    people: PeopleUpdateSchema,
    privacy: PrivacyUpdateSchema,
    purchase: PurchaseUpdateSchema,
    trash: TrashUpdateSchema,
    backup: BackupUpdateSchema,
    ratings: RatingsUpdateSchema,
    autoStack: AutoStackUpdateSchema,
    cloudProcessing: CloudProcessingUpdateSchema,
    search: SearchPreferencesUpdateSchema,
    display: DisplayUpdateSchema,
    sharedLinks: SharedLinksUpdateSchema,
    tags: TagsUpdateSchema,
    recentlyAdded: RecentlyAddedUpdateSchema,
    libraryView: LibraryViewUpdateSchema.meta(new HistoryBuilder().added('v3.5.0').getExtensions()),
    pets: PetsUpdateSchema,
    bestPhotos: BestPhotosUpdateSchema,
    sidebar: SidebarUpdateSchema,
    look: LookUpdateSchema.meta(new HistoryBuilder().added('v3.5.0').getExtensions()),
    topNav: TopNavUpdateSchema,
    lockedPin: LockedPinUpdateSchema,
    savedSearches: SavedSearchesUpdateSchema.meta(new HistoryBuilder().added('v3.2.0').getExtensions()),
    duplicates: DuplicatesUpdateSchema,
    expectedRevision: z
      .string()
      .optional()
      .describe(
        'The revision these changes were made against. When it no longer matches the stored preferences the update is rejected with 409 and nothing is changed',
      ),
  })
  .meta({ id: 'UserPreferencesUpdateDto' });

// ============================================================================
// Preference Response Schemas
// ============================================================================

const AlbumsResponseSchema = z
  .object({
    defaultAssetOrder: AssetOrderSchema,
    showPartnerAlbums: z.boolean().describe('Whether albums a partner shared appear in the album list'),
    cleanupBannerDismissed: z.boolean().describe('The Magic Albums cleanup banner has been dismissed'),
    pinned: z.array(z.uuidv4()).describe('FL-1836: albums pinned to the sidebar, in the order last saved'),
    pinnedCustomOrder: z.boolean().describe('FL-1836: pinned albums keep the saved order; false lists them A to Z'),
  })
  .meta({ id: 'AlbumsResponse' });

const FoldersResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether folders are enabled'),
    sidebarWeb: z.boolean().describe('Whether folders appear in web sidebar'),
  })
  .meta({ id: 'FoldersResponse' });

const ClientsResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether Clients is in use and shown in the top bar'),
  })
  .meta({ id: 'ClientsResponse' });

const BoardsResponseSchema = z
  .object({
    showInPhotos: z
      .boolean()
      .describe(
        'Whether Boards albums, and the photos and videos in them, also show in Photos. Fonts, audio and other files stay in Boards, and so does an item in no album. Turning it on shares the ones that exist; while on, new downloads and new Boards albums are shared too. Turning it off stops sharing new ones and leaves the rest as they are',
      ),
  })
  .meta({ id: 'BoardsResponse' });

const MemoriesResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether memories are enabled'),
    duration: z.int().describe('Memory duration in seconds'),
    sidebarWeb: z.boolean().describe('Whether memories appear in web sidebar'),
    occasions: z.boolean().describe("Whether to make Mother's Day and Father's Day memories"),
    occasionRegion: z
      .string()
      .describe("Whose Mother's Day and Father's Day dates to use; auto follows the account's language and country"),
    weeklyRecapPush: z
      .boolean()
      .describe('Whether to send a notification when the weekly recap is ready; off by default'),
    onThisDayPush: z
      .boolean()
      .describe('Whether to send one photo from this day in past years, at most once a day; on by default'),
    pushTime: z.string().describe("When the On this day notification arrives, as HH:mm on each device's own clock"),
    pushTimeZone: z
      .string()
      .describe('The time zone for pushTime on a device that has not registered its own; empty follows the server'),
    autoMovies: z
      .boolean()
      .optional()
      .describe(
        'Whether Frameleaf highlights auto-drafted Made for you movies from major trips, holidays, and milestones',
      ),
  })
  .meta({ id: 'MemoriesResponse' });

const PeopleResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether people are enabled'),
    sidebarWeb: z.boolean().describe('Whether people appear in web sidebar'),
    minimumFaces: z.int().min(1).optional().describe('People face threshold'),
    suggestInSpaces: z
      .boolean()
      .describe('Whether a shared Space suggests which of my named people appear in it')
      .meta(v3History()),
    includeArchived: z
      .boolean()
      .describe(
        "Whether archived photos appear on person pages and count in People. Off by default: People shows only photos on the timeline. Pages and counts follow each viewer's own choice, partners included; clients apply it on the person page by naming no visibility. The featured photo picked automatically for a person follows the person owner's choice",
      )
      .meta(new HistoryBuilder().added('v3.4.0').getExtensions()),
  })
  .meta({ id: 'PeopleResponse' });

const RatingsResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether ratings are enabled'),
  })
  .meta({ id: 'RatingsResponse' });

const AutoStackResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether bursts and quick retakes stack themselves, best photo on top'),
    ask: z.boolean().describe('Whether to ask once to turn automatic stacking on (accounts from before it)'),
    rawJpeg: z
      .boolean()
      .optional()
      .describe('Whether RAW and JPEG/HEIC copies that share a filename stem stack themselves automatically'),
    rawJpegPrimary: z
      .string()
      .optional()
      .describe('Which copy sits on top of an automatic RAW + JPEG stack: jpeg (default) or raw'),
    filenameSuffixes: z
      .array(z.string())
      .optional()
      .describe('Filename suffixes before the extension stacked with their base photo, such as _edited or -Edit'),
    preferSuffixOnTop: z
      .boolean()
      .optional()
      .describe('Whether a suffix-matched copy such as _edited sits on top of its base photo'),
  })
  .meta({ id: 'AutoStackResponse' });

const CloudProcessingResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether AI work on your photos may use Frameleaf Cloud (false: only at home)'),
  })
  .meta({ id: 'CloudProcessingResponse' });

const SharedLinksResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether shared links are enabled'),
    sidebarWeb: z.boolean().describe('Whether shared links appear in web sidebar'),
    defaultExpiryDays: z
      .int()
      .nullable()
      .optional()
      .describe(
        "Days a new shared link lasts when created with the default expiry; null uses the server's default (none: never expires)",
      )
      .meta(v3History()),
  })
  .meta({ id: 'SharedLinksResponse' });

const TagsResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether tags are enabled'),
    sidebarWeb: z.boolean().describe('Whether tags appear in web sidebar'),
  })
  .meta({ id: 'TagsResponse' });

const EmailNotificationsResponseSchema = z
  .object({
    enabled: z.boolean().describe('Whether email notifications are enabled'),
    albumInvite: z.boolean().describe('Whether to receive email notifications for album invites'),
    albumUpdate: z.boolean().describe('Whether to receive email notifications for album updates'),
    newSignIn: z.boolean().optional().describe('Whether to receive email when a new device signs in'),
  })
  .meta({ id: 'EmailNotificationsResponse' });

const DownloadResponseSchema = z
  .object({
    archiveSize: z.int().describe('Maximum archive size in bytes'),
    includeEmbeddedVideos: z.boolean().describe('Whether to include embedded videos in downloads'),
    includeSidecar: z
      .boolean()
      .describe("Whether an archive download puts each photo's details file (XMP sidecar) beside it")
      .meta(v3History()),
    defaultFormat: z
      .string()
      .optional()
      .describe('FL-826: the format downloads use unless one is chosen: original, jpeg or web (always sent)')
      .meta(v3History()),
  })
  .meta({ id: 'DownloadResponse' });

const DuplicatesResponseSchema = z
  .object({
    keepRules: z
      .array(z.string())
      .describe(
        'FL-832: rules for which duplicate copy is suggested as the keeper, most important first (values of DuplicateKeepRule). Empty uses the default order',
      )
      .meta(v3History()),
  })
  .meta({ id: 'DuplicatesResponse' });

const DisplayPreferencesResponseSchema = z
  .object({
    dateFormat: DateFormatSchema,
    hourCycle: HourCycleSchema,
  })
  .meta({ id: 'DisplayPreferencesResponse' });

const SearchPreferencesResponseSchema = z
  .object({
    includeArchived: z
      .boolean()
      .describe(
        'Whether the search screens show archived photos. Clients apply it by sending a visibility; the server does not change a search that names none',
      ),
    classic: z
      .boolean()
      .describe('FL-918: whether search questions use classic search instead of the Library Assistant'),
    cloudConsent: z
      .boolean()
      .describe('FL-2048: whether this person consented to route Frameleaf Assistant questions to Frameleaf Cloud'),
  })
  .meta({ id: 'SearchPreferencesResponse' });

const PurchaseResponseSchema = z
  .object({
    showSupportBadge: z.boolean().describe('Whether to show support badge'),
    hideBuyButtonUntil: z.string().describe('Date until which to hide buy button'),
  })
  .meta({ id: 'PurchaseResponse' });

const TrashResponseSchema = z
  .object({
    reuploadUntil: z
      .string()
      .describe('Until when uploading a photo that is in the Trash brings it back (empty when off)'),
  })
  .meta({ id: 'TrashPreferencesResponse' });

const BackupResponseSchema = z
  .object({
    skipDeleted: z
      .object({
        enabled: z
          .boolean()
          .describe('Whether photos and videos you permanently delete are refused when uploaded again'),
        since: z
          .string()
          .meta({ format: 'date-time' })
          .nullable()
          .describe('When it was turned on; only items deleted from then on are refused (null while off)'),
      })
      .meta({ id: 'BackupSkipDeletedResponse' }),
  })
  .meta({ id: 'BackupPreferencesResponse' });

const CastResponseSchema = z
  .object({
    gCastEnabled: z
      .boolean()
      .describe('Whether Google Cast is enabled (always false while an administrator has turned casting off)'),
    adminDisabled: z.boolean().describe('Whether an administrator has turned casting off for this user'),
  })
  .meta({ id: 'CastResponse' });

const SuppressionResponseSchema = z
  .object({
    tagIds: z.array(z.string()).describe('Tag IDs to suppress from locked browsing sessions'),
    personIds: z.array(z.string()).describe('Person IDs to suppress from locked browsing sessions'),
    petIds: z.array(z.string()).describe('Pet IDs to suppress from locked browsing sessions'),
    scope: SuppressionScopeSchema.describe('Whether suppression applies only to owned assets or all visible assets'),
  })
  .meta({ id: 'SuppressionResponse' });

const PrivacyResponseSchema = z
  .object({
    suppression: SuppressionResponseSchema,
  })
  .describe('Privacy preferences')
  .meta({ id: 'PrivacyResponse' });

const RecentlyAddedResponseSchema = z
  .object({
    sidebarWeb: z.boolean().describe('Whether the recently added page appears in the web sidebar'),
  })
  .meta({ id: 'RecentlyAddedResponse' });

const PetsResponseSchema = z
  .object({
    sidebarWeb: z.boolean().describe('Whether pets appear in web sidebar'),
  })
  .meta({ id: 'PetsResponse' });

const BestPhotosResponseSchema = z
  .object({
    enabled: z.boolean().describe("Whether Best Photos is used; off, the account's photos are not scored"),
    sidebarWeb: z.boolean().describe('Whether Best Photos appears in web sidebar'),
  })
  .meta({ id: 'BestPhotosResponse' });

const SidebarResponseSchema = z
  .object({
    favorites: z.boolean().describe('Whether the web sidebar shows Favorites'),
    archive: z.boolean().describe('Whether the web sidebar shows Archive'),
    locked: z.boolean().describe('Whether the web sidebar shows Locked'),
    explore: z.boolean().describe('Whether the web sidebar shows Explore'),
    places: z.boolean().describe('Whether the web sidebar shows Places'),
    documents: z.boolean().describe('Whether the web sidebar shows Documents'),
    libraryCare: z.boolean().describe('Whether the web sidebar shows Library care'),
    trash: z.boolean().describe('Whether the web sidebar shows Trash'),
    support: z.boolean().describe('Whether the web sidebar shows the support entry'),
    allAlbums: z.boolean().describe('Whether the web sidebar shows All albums'),
    allShared: z.boolean().describe('Whether the web sidebar shows All shared'),
    sharedSpaces: z.boolean().describe('Whether the web sidebar shows shared spaces and partner libraries'),
    recentAlbums: z.boolean().describe('Whether the web sidebar shows recently opened albums'),
    recentAlbumsCount: z.int().describe('How many recently opened albums the web sidebar lists'),
    tidy: z.boolean().describe('Whether the web sidebar shows Tidy'),
    create: z.boolean().describe('Whether the web sidebar shows Create'),
    automations: z.boolean().describe('Whether the web sidebar shows Automations'),
    feed: z.boolean().describe('Whether the web sidebar shows Family feed'),
    albumsCount: z.int().describe('How many top-level albums the web sidebar lists: 0 lists none, -1 every one'),
    spacesCount: z.int().describe('How many shared spaces the web sidebar lists: -1 lists every one'),
    sectionOrder: z
      .array(SidebarSectionSchema)
      .describe('The order of the web sidebar sections. Names every section once.'),
  })
  .meta({ id: 'SidebarResponse' });

const LookLayoutResponseSchema = z
  .object({
    lists: z
      .object({
        main: z.array(LookFeatureSchema).describe('The main list, under Library'),
        shared: z.array(LookFeatureSchema).describe('The Shared section'),
        explore: z.array(LookFeatureSchema).describe('The Explore and Tools section'),
        foot: z.array(LookFeatureSchema).describe('The bottom of the sidebar, beside Settings'),
        bar: z.array(LookFeatureSchema).describe('The top bar, beside Library'),
        used: z.array(LookFeatureSchema).describe('Workspaces that join the top bar once they have been opened'),
        hidden: z.array(LookFeatureSchema).describe('Only in search'),
      })
      .describe('The features in each place, in order. Names every feature once')
      .meta({ id: 'LookListsResponse' }),
    sectionOrder: z.array(SidebarSectionSchema).describe('The order of the sidebar sections. Names every section once'),
    albumsCount: z.int().describe('How many top-level albums the sidebar lists: 0 lists none, -1 every one'),
    recentAlbumsCount: z.int().describe('How many recently opened albums the sidebar lists'),
    spacesCount: z.int().describe('How many shared spaces the sidebar lists: 0 lists none, -1 every one'),
    allAlbums: z.boolean().describe('Whether the sidebar shows All Albums'),
  })
  .meta({ id: 'LookLayoutResponse' });

const LookResponseSchema = z
  .object({
    design: LookDesignSchema,
    view: LookViewSchema,
    used: z.array(LookWorkspaceSchema).describe('The workspaces this account has opened'),
    layouts: z
      .object({ everyday: LookLayoutResponseSchema, advanced: LookLayoutResponseSchema })
      .describe('How each view of Frameleaf 2.0 is arranged')
      .meta({ id: 'LookLayoutsResponse' }),
    noteSeen: z
      .boolean()
      .optional()
      .describe(
        'Whether the note about the new look is done with. Choosing a design answers it; new accounts never get it',
      ),
  })
  .meta({ id: 'LookResponse' });

const TopNavResponseSchema = z
  .object({
    boards: z.boolean().describe('Whether the top navigation bar shows Boards'),
    clients: z.boolean().describe('Whether the top navigation bar shows Clients'),
    studio: z.boolean().describe('Whether the top navigation bar shows Studio'),
  })
  .meta({ id: 'TopNavResponse' });

const LibraryViewResponseSchema = z
  .object({
    scrubber: z.boolean().describe('Whether the Timeline shows the year scrubber'),
    crop: z.boolean().describe('Whether Browse and Work crop each photo to fill its tile; off shows the whole photo'),
    groupBy: z.string().describe('How Browse and Work group photos into sections: none, day, month or year'),
    stacksTogether: z
      .boolean()
      .describe('Whether a stack shows as one photo with a count; off shows every photo in it'),
    partnerPhotos: z.boolean().describe('Whether the Library also shows photos a partner shares'),
    archived: z.boolean().describe('Whether the Library also shows archived items'),
    ratings: z.boolean().describe('Whether photos show their rating'),
    favorites: z.boolean().describe('Whether favorite photos show a heart'),
    badges: z.boolean().describe('Whether photos show video length and badges'),
    timelineTime: z.boolean().describe('Timeline: whether photos show the time taken'),
    timelineNames: z.boolean().describe('Timeline: whether photos show the file name'),
    browseTime: z.boolean().describe('Browse: whether photos show the time taken'),
    browseNames: z.boolean().describe('Browse: whether photos show the file name'),
    workTime: z.boolean().describe('Work: whether photos show the time taken'),
    workNames: z.boolean().describe('Work: whether photos show the file name'),
    quickFilters: z.boolean().describe('Whether the library shows the quick filters row'),
    quickFilterButtons: z.array(z.string()).describe('The buttons in the quick filters row, by id'),
    highlights: z
      .boolean()
      .optional()
      .describe('Whether the library shows the Highlights & Memories strip above photos'),
    cover: LibraryCoverSchema.optional(),
  })
  .describe('Library View menu choices')
  .meta({ id: 'LibraryViewResponse' });

const LockedPinResponseSchema = z
  .object({
    relockMinutes: z.int().describe('How long Locked photos stay open after the PIN unlocks them, in minutes'),
  })
  .meta({ id: 'LockedPinResponse' });

const UserPreferencesResponseSchema = z
  .object({
    develop: z.object({ importXmpEdits: z.boolean() }).optional(),
    notifications: NotificationLocalePreferencesSchema.optional(),
    albums: AlbumsResponseSchema,
    folders: FoldersResponseSchema,
    clients: ClientsResponseSchema.optional(),
    boards: BoardsResponseSchema.optional(),
    memories: MemoriesResponseSchema,
    people: PeopleResponseSchema,
    privacy: PrivacyResponseSchema,
    ratings: RatingsResponseSchema,
    autoStack: AutoStackResponseSchema.optional(),
    cloudProcessing: CloudProcessingResponseSchema.optional(),
    search: SearchPreferencesResponseSchema,
    display: DisplayPreferencesResponseSchema.optional(),
    sharedLinks: SharedLinksResponseSchema,
    tags: TagsResponseSchema,
    emailNotifications: EmailNotificationsResponseSchema,
    download: DownloadResponseSchema,
    purchase: PurchaseResponseSchema,
    trash: TrashResponseSchema,
    backup: BackupResponseSchema.optional(),
    cast: CastResponseSchema,
    recentlyAdded: RecentlyAddedResponseSchema,
    libraryView: LibraryViewResponseSchema.optional().meta(new HistoryBuilder().added('v3.5.0').getExtensions()),
    pets: PetsResponseSchema.optional(),
    bestPhotos: BestPhotosResponseSchema.optional(),
    sidebar: SidebarResponseSchema.optional(),
    look: LookResponseSchema.optional().meta(new HistoryBuilder().added('v3.5.0').getExtensions()),
    topNav: TopNavResponseSchema.optional(),
    lockedPin: LockedPinResponseSchema.optional(),
    savedSearches: z
      .array(SavedSearchSchema)
      .optional()
      .describe(
        'Saved searches (always present). Empty for an administrator, and without any that names a Locked person, pet or tag while the session is locked',
      )
      .meta(new HistoryBuilder().added('v3.2.0').getExtensions()),
    duplicates: DuplicatesResponseSchema.optional(),
    revision: z
      .string()
      .describe(
        'Changes whenever the stored preferences change; send it back as expectedRevision to reject stale saves',
      ),
    lockedRulesRevealed: z
      .boolean()
      .describe(
        "Whether privacy.suppression names the account's Locked people, pets and tags. False when they were blanked (a session that is not unlocked, or an administrator); such rules must never be edited and saved back (FL-67)",
      ),
  })
  .meta({ id: 'UserPreferencesResponseDto' });

// ============================================================================
// Locked Rules Preview & Preference History Schemas
// ============================================================================

const LockedRulesDraftSchema = z
  .object({
    tagIds: z.array(z.uuidv4()).max(1000).describe('Tag IDs the draft locks'),
    personIds: z.array(z.uuidv4()).max(1000).describe('Person IDs the draft locks'),
    petIds: z.array(z.uuidv4()).max(1000).describe('Pet IDs the draft locks'),
  })
  .meta({ id: 'LockedRulesDraftDto' });

const LockedRulesCountResponseSchema = z
  .object({
    photos: z.int().min(0).describe('Your photos the draft would keep Locked'),
    videos: z.int().min(0).describe('Your videos the draft would keep Locked'),
  })
  .meta({ id: 'LockedRulesCountResponseDto' });

const UserPreferenceHistoryChangeSchema = z
  .object({
    path: z.string().describe('The changed preference, as a dotted path such as memories.enabled'),
    before: z.string().nullable().describe('The value before, JSON encoded; null when protected'),
    after: z.string().nullable().describe('The value after, JSON encoded; null when protected'),
    protected: z.boolean().optional().describe('Changed, but its values are not recorded (Locked content)'),
  })
  .meta({ id: 'UserPreferenceHistoryChangeDto' });

const UserPreferenceHistoryEntrySchema = z
  .object({
    id: z.string().describe('Entry ID'),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When the change was saved'),
    deviceLabel: z.string().nullable().describe('The device that saved it, such as "macOS · Web"'),
    changes: z.array(UserPreferenceHistoryChangeSchema).describe('Every changed preference'),
    omittedChanges: z.int().min(0).describe('Changed preferences left out because the entry reached its limit'),
  })
  .meta({ id: 'UserPreferenceHistoryEntryDto' });

const UserPreferenceHistoryResponseSchema = z
  .object({
    entries: z.array(UserPreferenceHistoryEntrySchema).describe('The newest preference changes first'),
  })
  .meta({ id: 'UserPreferenceHistoryResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class LockedRulesDraftDto extends createZodDto(LockedRulesDraftSchema) {}
export class LockedRulesCountResponseDto extends createZodDto(LockedRulesCountResponseSchema) {}
export class UserPreferencesUpdateDto extends createZodDto(UserPreferencesUpdateSchema) {}
export class UserPreferencesResponseDto extends createZodDto(UserPreferencesResponseSchema) {}
export class UserPreferenceHistoryResponseDto extends createZodDto(UserPreferenceHistoryResponseSchema) {}

// ============================================================================
// Audience Policy & Mapper
// ============================================================================

/**
 * Target audience for a preferences projection:
 * - `self`: unlocked account session (sees full Locked suppression rules and saved searches)
 * - `locked`: non-elevated account session (redacts Locked suppression IDs and searches referencing them)
 * - `admin`: administrator view (redacts Locked suppression IDs and omits saved searches)
 */
export type PreferencesAudience = 'self' | 'locked' | 'admin';

function projectSavedSearches(
  preferences: FrameleafUserPreferences,
  audience: PreferencesAudience,
): FrameleafUserPreferences['savedSearches'] {
  if (audience === 'admin') {
    return [];
  }
  if (audience === 'locked') {
    return withoutLockedSavedSearches(preferences.savedSearches, preferences.privacy.suppression);
  }
  return preferences.savedSearches;
}

export const mapPreferences = (
  preferences: FrameleafUserPreferences,
  audience: PreferencesAudience = 'self',
): UserPreferencesResponseDto => {
  const { gCastEnabled, adminDisabled } = preferences.cast;
  const { suppression } = preferences.privacy;
  const { automations: _automations, ...publicPreferences } = preferences;
  const revealLockedRules = audience === 'self';

  return {
    ...publicPreferences,
    backup: {
      skipDeleted: {
        enabled: preferences.backup.skipDeleted.enabled,
        since: preferences.backup.skipDeleted.since || null,
      },
    },
    cast: {
      gCastEnabled: gCastEnabled && !adminDisabled,
      adminDisabled,
    },
    boards: {
      showInPhotos: preferences.boards.showInPhotos,
    },
    privacy: revealLockedRules
      ? preferences.privacy
      : { suppression: { tagIds: [], personIds: [], petIds: [], scope: suppression.scope } },
    savedSearches: projectSavedSearches(preferences, audience),
    look: {
      ...preferences.look,
      layouts: { everyday: lookLayoutOf(preferences, 'everyday'), advanced: lookLayoutOf(preferences, 'advanced') },
    },
    revision: getPreferencesRevision(preferences),
    lockedRulesRevealed: revealLockedRules,
  };
};
