import { FRAMELEAF_EVENT_TRIGGERS, NEWER_PHOTO_TRIGGERS, WorkflowTrigger } from '@frameleaf/plugin-sdk';
import z from 'zod';

// eslint-disable-next-line no-restricted-imports -- Native Node pre-import consumers share pure environment values without application aliases.
export {
  FrameleafEnvironment,
  FrameleafEnvironmentSchema,
  FrameleafWorker,
  LogFormat,
  LogFormatSchema,
  LogLevel,
  LogLevelSchema,
} from './utils/environment-values.ts';

// ============================================================================
// Frameleaf 1.4.0 Core Domain Enumerations & Schema Helpers
// ============================================================================

type EnumLikeRecord = Record<string, string | number>;

/** Builds a Zod enum schema with consistent OpenAPI metadata and optional description. */
const defineEnumSchema = <const T extends EnumLikeRecord>(
  source: T,
  id: string,
  description?: string,
  extraMeta?: Record<string, unknown>,
): z.ZodEnum<T> => {
  const base = z.enum(source);
  const described = description === undefined ? base : base.describe(description);
  return described.meta(extraMeta ? { id, ...extraMeta } : { id });
};

// ============================================================================
// 1. Runtime Lifecycle, Infrastructure & Database Coordination
// ============================================================================

/** Process exit codes recognized by Frameleaf supervisors. */
export enum ExitCode {
  /** Signals a controlled restart after configuration or safety-copy preparation. */
  AppRestart = 7,
}

/** Ordering priorities for server bootstrap listeners. */
export enum BootstrapEventPriority {
  /** Database connectivity initializes first so downstream services can query immediately. */
  DatabaseService = -200,
  /** Media storage layout is validated before any background queues enqueue work. */
  StorageService = -195,
  /** Queue dispatchers start before high-level configuration listeners. */
  JobService = -190,
  /** System configuration loads once foundational services are ready. */
  SystemConfig = 100,
  /** Plugin manifests synchronize prior to runtime loading. */
  PluginSync = 190,
  /** Synchronized plugins are mounted into memory last. */
  PluginLoad = 200,
}

/** Named recurring schedules managed by the Frameleaf server scheduler. */
export enum CronJob {
  /** Periodic scan of configured external libraries. */
  LibraryScan = 'LibraryScan',
  /** Overnight maintenance and indexing sequence. */
  NightlyJobs = 'NightlyJobs',
  /** Scheduled Frameleaf release check. */
  VersionCheck = 'VersionCheck',
  /** FL-2415: prepares the holiday message for the season that begins. */
  HolidayMessage = 'HolidayMessage',
}

/** PostgreSQL extensions required or inspected by Frameleaf. */
export enum DatabaseExtension {
  Cube = 'cube',
  EarthDistance = 'earthdistance',
  Vector = 'vector',
}

/** Vector index identifiers maintained for similarity search. */
export enum VectorIndex {
  /** CLIP semantic image embedding index. */
  Clip = 'clip_index',
  /** Facial recognition embedding index. */
  Face = 'face_index',
  /** Reusable video moment frame embedding index. */
  VideoMomentFrame = 'video_moment_frame_index',
}

/** OpenTelemetry instrumentation scopes. */
export enum ImmichTelemetry {
  Host = 'host',
  Api = 'api',
  Io = 'io',
  Repo = 'repo',
  Job = 'job',
}

/** PostgreSQL advisory lock identifiers coordinating multi-worker operations. */
export enum DatabaseLock {
  // Core bootstrap & schema locks
  GeodataImport = 100,
  Migrations = 200,
  SystemFileMounts = 300,
  StorageTemplateMigration = 420,
  /** @deprecated Preserved lock identifier for retired physical deduplication apply flows. */
  PhysicalDeduplicationApply = 425,
  VersionHistory = 500,

  // Vector, library & maintenance coordination
  CLIPDimSize = 512,
  Library = 1337,
  NightlyJobs = 600,
  PluginImport = 666,
  // Media location, config & backup locks
  MediaLocation = 700,
  GetSystemConfig = 69,
  BackupDatabase = 42,
  MaintenanceOperation = 621,
  // Memories, integrity & version checks
  MemoryCreation = 777,
  IntegrityCheck = 67,
  VersionCheck = 800,
  MlDestinationBootstrap = 910,
  HlsSessionCleanup = 850,
  /** Serializes optimistic revision checks and writes when saving system settings. */
  SystemConfigUpdate = 930,
  /** Ensures a single worker schedules incremental Library Care scans. */
  LibraryCareSchedule = 940,

  // Frameleaf Cloud identity, licensing & heartbeat locks
  /** Guards initial Ed25519 instance identity generation. */
  FrameleafIdentity = 945,
  /** Serializes Frameleaf Cloud check-ins across workers. */
  FrameleafHeartbeat = 946,
  /** Serializes daily licence certificate refreshes. */
  FrameleafLicenseRefresh = 947,
  /** Atomically validates administrator counts during role changes. */
  FrameleafRoleChange = 948,
  /** Coordinates daily ML token probes while cloud processing is suspended. */
  FrameleafMlProbe = 949,

  // Cloud backup & cloud ML batch serialization
  /** Ensures one cloud backup, verification, prune, or restore runs at a time. */
  FrameleafCloudBackup = 956,
  /** Held for process lifetime by the active cloud backup schedule owner. */
  FrameleafCloudBackupCheck = 957,
  /** Serializes Frameleaf Cloud description batch progression. */
  FrameleafCloudMlBatch = 960,
  /** Serializes updates to the automatic cloud description queue. */
  FrameleafCloudMlBatchQueue = 961,
  /** Prevents duplicate description backfill submissions. */
  FrameleafCloudMlBackfill = 962,
  /** Held by the active edge worker managing remote access certificates and tunnels. */
  FrameleafEdge = 963,
  /** Serializes Frameleaf Cloud smart search and face batch progression. */
  FrameleafCloudMlLibraryBatch = 964,
  /** Serializes cloud ML job estimate consumption and confirmation. */
  FrameleafCloudMlJobEstimates = 970,

  // Server claim, backups, mail & workspace coordination
  /** Serializes first-run server claim requests. */
  FrameleafServerClaim = 971,
  BuddyBackup = 972,
  /** Coordinates backup sequence ownership across schedule ticks. */
  BackupSequence = 973,
  /** Prevents overlap between cloud link authority updates and account confirmations. */
  FrameleafLinkAuthority = 974,
  /** Serializes connected mail account token refreshes and replacements. */
  FrameleafMailConnection = 975,
  /** Serializes backup sequence state transitions across workers. */
  BackupSequenceRun = 976,
  /** Coordinates overnight sequence step progression. */
  OvernightSequence = 977,
  /** Serializes overnight sequence state writes. */
  OvernightSequenceRun = 978,
  /** Per-checksum lock paired with a checksum key during universal storage registration. */
  UniversalStorageChecksum = 980,
  /** Ensures daily client gallery reminders dispatch once. */
  PhotographyReminders = 981,
  /** Serializes studio payment event collection from Frameleaf Cloud. */
  ClientsPaymentEvents = 982,
  /** Serializes folder album synchronization per library. */
  LibraryFolderAlbums = 988,
  /** Per-asset lock coordinating Frameleaf Desktop playback conversion. */
  DesktopTranscode = 989,
  /** Held for process lifetime by the worker driving the Best Photos scan. */
  BestPhotosScan = 990,
}

// ============================================================================
// 2. HTTP Transport, Headers, Cookies & OpenAPI Metadata
// ============================================================================

/** Authentication mechanisms supported for user sessions. */
export enum AuthType {
  Password = 'password',
  OAuth = 'oauth',
}

/** HTTP cookie names issued and validated by Frameleaf authentication middleware. */
export enum AuthCookie {
  AccessToken = 'frameleaf_access_token',
  MaintenanceToken = 'frameleaf_maintenance_token',
  AuthType = 'frameleaf_auth_type',
  IsAuthenticated = 'frameleaf_is_authenticated',
  SharedLinkToken = 'frameleaf_shared_link_token',
  OAuthState = 'frameleaf_oauth_state',
  OAuthCodeVerifier = 'frameleaf_oauth_code_verifier',
  /** Signed browser-trust cookie issued after two-step sign-in and bound to password state. */
  TwoFactorTrust = 'frameleaf_2fa_trust',
}

/** Custom HTTP request headers consumed across API, HLS, worker, and edge routes. */
export enum RequestHeader {
  // Authentication & session headers
  ApiKey = 'x-api-key',
  UserToken = 'x-frameleaf-user-token',
  SessionToken = 'x-frameleaf-session-token',
  SharedLinkKey = 'x-frameleaf-share-key',
  SharedLinkSlug = 'x-frameleaf-share-slug',

  // Integrity, tracing & streaming headers
  Checksum = 'x-frameleaf-checksum',
  CorrelationId = 'X-Correlation-ID',
  HlsInitSegment = 'x-frameleaf-hls-msn',
  HlsPosition = 'x-frameleaf-hls-pos',

  // Worker & edge routing headers
  /** Scoped expiring session token assigned to an admitted render worker. */
  RenderWorkerSession = 'x-frameleaf-worker-session',
  /** Edge worker transport provenance (`lan`, `wan`, or `relay`), trusted only with `FrameleafViaAuth`. */
  FrameleafVia = 'x-frameleaf-via',
  /** Per-boot shared secret authenticating `x-frameleaf-via` from the edge worker. */
  FrameleafViaAuth = 'x-frameleaf-via-auth',
}

/** Query parameter names accepted for token and shared-link authentication. */
export enum RequestQuery {
  SharedLinkKey = 'key',
  SharedLinkSlug = 'slug',
  ApiKey = 'apiKey',
  SessionKey = 'sessionKey',
}

/** Top-level URL route prefixes shared by file and resource controllers. */
export enum RouteKey {
  Asset = 'assets',
  User = 'users',
}

/** HTTP Cache-Control response profiles applied by media and API endpoints. */
export enum CacheControl {
  PrivateWithCache = 'private_with_cache',
  PrivateWithoutCache = 'private_without_cache',
  PrivateImmutable = 'private_immutable',
  None = 'none',
}

/** Custom OpenAPI specification extension keys emitted by Frameleaf decorators. */
export enum ApiCustomExtension {
  Permission = 'x-frameleaf-permission',
  AdminOnly = 'x-frameleaf-admin-only',
  History = 'x-frameleaf-history',
  State = 'x-frameleaf-state',
  Required = 'x-frameleaf-required',
}

/** NestJS reflection metadata keys attached to route handlers and controllers. */
export enum MetadataKey {
  // Core route & messaging decorators
  AuthRoute = 'auth_route',
  ApiKeySecurity = 'api_key',
  EventConfig = 'event_config',
  JobConfig = 'job_config',

  // Remote access & rate-limiting route policies
  /** Route-specific `@RateLimited()` descriptor. */
  RateLimit = 'rate_limit',
  /** Marks heavy original/archive/backup downloads disallowed over relay by default. */
  OriginalTransfer = 'original_transfer',
  /** Restricts routes or controllers to local home-network clients only. */
  HomeNetworkOnly = 'home_network_only',
  /** Counts thumbnail/preview traffic under the elevated remote media ceiling. */
  RemoteMediaCeiling = 'remote_media_ceiling',
  /** Permits authenticated sign-out routes through remote access checks. */
  RemoteSignInExempt = 'remote_sign_in_exempt',
}

/** OpenAPI tag groups organizing the Frameleaf REST API reference. */
export enum ApiTag {
  // Content, capture & library browsing
  Capture = 'Capture',
  Bookmarks = 'Bookmarks',
  Feed = 'Feed',
  Activities = 'Activities',
  Albums = 'Albums',
  AlbumSources = 'Album sources',
  Analytics = 'Analytics',

  // Auth, assets & configuration
  ApiKeys = 'API keys',
  Authentication = 'Authentication',
  AuthenticationAdmin = 'Authentication (admin)',
  Assets = 'Assets',
  AssetFiles = 'Asset files',
  Attention = 'Attention (admin)',
  ConfigUser = 'Config (user)',
  ConfigAdmin = 'Config (admin)',
  ConfigPublic = 'Config (public)',

  // Storage, backups & curation
  DatabaseBackups = 'Database Backups (admin)',
  Deprecated = 'Deprecated',
  Documents = 'Documents',
  Download = 'Download',
  Duplicates = 'Duplicates',
  Enrichment = 'Enrichment',
  Faces = 'Faces',
  FileTrash = 'File trash (admin)',

  // Frameleaf Cloud & licensing
  FrameleafCloud = 'Frameleaf Cloud (admin)',
  FrameleafCloudMl = 'Frameleaf Cloud processing (admin)',
  FrameleafCloudJobs = 'Frameleaf Cloud jobs',
  FrameleafCloudBackup = 'Frameleaf Cloud backup (admin)',
  FrameleafLicense = 'Frameleaf licence',

  // Operations, workers & library infrastructure
  Integrity = 'Integrity (admin)',
  Jobs = 'Jobs',
  Libraries = 'Libraries',
  LivePhoto = 'Live Photo',
  LockedEncryption = 'Locked encryption',
  LegacyContact = 'Legacy contact',
  Maintenance = 'Maintenance (admin)',
  Map = 'Map',
  MediaHealth = 'Media Health',
  MediaOperations = 'Media operations',
  RenderWorkers = 'Render workers',

  // Memories, people, plugins & communications
  Memories = 'Memories',
  MlDestinations = 'ML destinations',
  Notifications = 'Notifications',
  NotificationsAdmin = 'Notifications (admin)',
  ClusterGroups = 'Cluster groups',
  UserGroups = 'User groups',
  Partners = 'Partners',
  People = 'People',
  Pets = 'Pets',
  Plugins = 'Plugins',
  Preservation = 'Preservation',
  Prints = 'Prints',
  Push = 'Push',

  // Search, sharing, studio, sync & administration
  Queues = 'Queues',
  Search = 'Search',
  Help = 'Help',
  Server = 'Server',
  Sessions = 'Sessions',
  SharedLinks = 'Shared links',
  ItemShares = 'Item shares',
  SharedSpaces = 'Shared spaces',
  Stacks = 'Stacks',
  StudioPreviews = 'Studio previews',
  StudioProjects = 'Studio projects',
  Sync = 'Sync',
  SystemConfig = 'System config',
  SystemMetadata = 'System metadata',
  Tags = 'Tags',
  Timeline = 'Timeline',
  Trash = 'Trash',
  UsersAdmin = 'Users (admin)',
  Users = 'Users',
  VideoUnderstanding = 'Video understanding',
  Views = 'Views',
  Workflows = 'Workflows',
}

// ============================================================================
// 3. Access Control, Roles & User Lifecycle
// ============================================================================

/** Account role reported for the authenticated user on this server. */
export enum ServerRole {
  /** Administrator whose Frameleaf account owns this server's cloud link. */
  Owner = 'owner',
  /** Server administrator without cloud link ownership. */
  Admin = 'admin',
  /** Standard account with its own personal library. */
  User = 'user',
}

/** Fine-grained API key and route authorization scopes. */
export enum Permission {
  All = 'all',

  // Bookmarks, imports & capture
  BookmarkCreate = 'bookmark.create',
  BookmarkRead = 'bookmark.read',
  BookmarkUpdate = 'bookmark.update',
  BookmarkDelete = 'bookmark.delete',

  MediaImportRead = 'media-import.read',
  MediaImportCreate = 'media-import.create',
  MediaImportUpdate = 'media-import.update',
  MediaConnectionRead = 'media-connection.read',
  MediaConnectionWrite = 'media-connection.write',
  MediaSubscriptionRead = 'media-subscription.read',
  MediaSubscriptionWrite = 'media-subscription.write',
  CaptureCreate = 'capture.create',
  CaptureCatalogRead = 'capture.catalog.read',

  // Activities
  ActivityCreate = 'activity.create',
  ActivityRead = 'activity.read',
  ActivityUpdate = 'activity.update',
  ActivityDelete = 'activity.delete',
  ActivityStatistics = 'activity.statistics',

  // API keys
  ApiKeyCreate = 'apiKey.create',
  ApiKeyRead = 'apiKey.read',
  ApiKeyUpdate = 'apiKey.update',
  ApiKeyDelete = 'apiKey.delete',
  ApiKeyRotate = 'apiKey.rotate',

  // Assets
  AssetRead = 'asset.read',
  AssetSourceRead = 'assetSource.read',
  AssetUpdate = 'asset.update',
  AssetDelete = 'asset.delete',
  AssetStatistics = 'asset.statistics',
  // Asset sharing & media transfer
  AssetShare = 'asset.share',
  AssetView = 'asset.view',
  AssetDownload = 'asset.download',
  AssetUpload = 'asset.upload',
  AssetCopy = 'asset.copy',
  AssetDerive = 'asset.derive',

  // Asset files
  AssetFileRead = 'assetFile.read',
  AssetFileDelete = 'assetFile.delete',
  AssetFileDownload = 'assetFile.download',

  // Asset non-destructive edits
  AssetEditGet = 'asset.edit.get',
  AssetEditCreate = 'asset.edit.create',
  AssetEditDelete = 'asset.edit.delete',

  // Albums
  AlbumCreate = 'album.create',
  AlbumRead = 'album.read',
  AlbumUpdate = 'album.update',
  AlbumDelete = 'album.delete',
  AlbumStatistics = 'album.statistics',
  AlbumShare = 'album.share',
  AlbumDownload = 'album.download',

  // Album assets & membership
  AlbumAssetCreate = 'albumAsset.create',
  AlbumAssetDelete = 'albumAsset.delete',
  AlbumUserCreate = 'albumUser.create',
  AlbumUserUpdate = 'albumUser.update',
  AlbumUserDelete = 'albumUser.delete',

  // Auth & archives
  AuthChangePassword = 'auth.changePassword',
  AuthDeviceDelete = 'authDevice.delete',
  ArchiveRead = 'archive.read',

  // Database backups
  BackupList = 'backup.list',
  BackupDownload = 'backup.download',
  BackupUpload = 'backup.upload',
  BackupDelete = 'backup.delete',

  // Cluster groups
  ClusterGroupRead = 'clusterGroup.read',
  ClusterGroupLeave = 'clusterGroup.leave',
  ClusterGroupRequestCreate = 'clusterGroupRequest.create',
  ClusterGroupRequestRead = 'clusterGroupRequest.read',
  ClusterGroupRequestDelete = 'clusterGroupRequest.delete',

  // Configuration
  AdminConfigRead = 'adminConfig.read',
  AdminConfigUpdate = 'adminConfig.update',
  UserConfigRead = 'userConfig.read',

  // Duplicates
  DuplicateRead = 'duplicate.read',
  DuplicateDelete = 'duplicate.delete',

  // Faces
  FaceCreate = 'face.create',
  FaceRead = 'face.read',
  FaceUpdate = 'face.update',
  FaceDelete = 'face.delete',

  // Folders & jobs
  FolderRead = 'folder.read',
  JobCreate = 'job.create',
  JobRead = 'job.read',

  // Libraries
  LibraryCreate = 'library.create',
  LibraryRead = 'library.read',
  LibraryUpdate = 'library.update',
  LibraryDelete = 'library.delete',
  LibraryStatistics = 'library.statistics',

  // Timeline, maintenance & maps
  TimelineRead = 'timeline.read',
  TimelineDownload = 'timeline.download',
  Maintenance = 'maintenance',
  MapRead = 'map.read',
  MapSearch = 'map.search',

  // Memories
  MemoryCreate = 'memory.create',
  MemoryRead = 'memory.read',
  MemoryUpdate = 'memory.update',
  MemoryDelete = 'memory.delete',
  MemoryStatistics = 'memory.statistics',
  // Memory assets
  MemoryAssetCreate = 'memoryAsset.create',
  MemoryAssetDelete = 'memoryAsset.delete',

  // Notifications
  NotificationCreate = 'notification.create',
  NotificationRead = 'notification.read',
  NotificationUpdate = 'notification.update',
  NotificationDelete = 'notification.delete',

  // Partners
  PartnerCreate = 'partner.create',
  PartnerRead = 'partner.read',
  PartnerUpdate = 'partner.update',
  PartnerDelete = 'partner.delete',

  // People
  PersonCreate = 'person.create',
  PersonRead = 'person.read',
  PersonUpdate = 'person.update',
  PersonDelete = 'person.delete',
  // People statistics & clustering
  PersonStatistics = 'person.statistics',
  PersonMerge = 'person.merge',
  PersonReassign = 'person.reassign',

  // PIN code
  PinCodeCreate = 'pinCode.create',
  PinCodeUpdate = 'pinCode.update',
  PinCodeDelete = 'pinCode.delete',

  // Plugins
  PluginCreate = 'plugin.create',
  PluginRead = 'plugin.read',
  PluginUpdate = 'plugin.update',
  PluginDelete = 'plugin.delete',

  // Server diagnostics
  ServerAbout = 'server.about',
  /** @deprecated Kept for compatibility with API keys that still reference this scope. */
  ServerApkLinks = 'server.apkLinks',
  ServerStorage = 'server.storage',
  ServerStatistics = 'server.statistics',
  ServerVersionCheck = 'server.versionCheck',

  // Frameleaf Cloud link & remote access
  AdminCloudRead = 'adminCloud.read',
  AdminCloudUpdate = 'adminCloud.update',
  AdminCloudLink = 'adminCloud.link',
  AdminRemoteAccessUpdate = 'adminRemoteAccess.update',
  FrameleafAccountRead = 'frameleafAccount.read',
  FrameleafAccountUpdate = 'frameleafAccount.update',

  // Frameleaf Cloud ML & backup
  AdminCloudMlRead = 'adminCloudMl.read',
  AdminCloudMlUpdate = 'adminCloudMl.update',
  CloudMlJobCreate = 'cloudMlJob.create',
  CloudMlJobRead = 'cloudMlJob.read',
  AdminCloudBackupRead = 'adminCloudBackup.read',
  AdminCloudBackupUpdate = 'adminCloudBackup.update',
  AdminCloudBackupRun = 'adminCloudBackup.run',

  // Server licences
  ServerLicenseRead = 'serverLicense.read',
  ServerLicenseUpdate = 'serverLicense.update',
  ServerLicenseDelete = 'serverLicense.delete',

  // Sessions
  SessionCreate = 'session.create',
  SessionRead = 'session.read',
  SessionUpdate = 'session.update',
  SessionDelete = 'session.delete',
  SessionLock = 'session.lock',

  // Shared links
  SharedLinkCreate = 'sharedLink.create',
  SharedLinkRead = 'sharedLink.read',
  SharedLinkUpdate = 'sharedLink.update',
  SharedLinkDelete = 'sharedLink.delete',

  // Stacks
  StackCreate = 'stack.create',
  StackRead = 'stack.read',
  StackUpdate = 'stack.update',
  StackDelete = 'stack.delete',

  // Sync checkpoints
  SyncStream = 'sync.stream',
  SyncCheckpointRead = 'syncCheckpoint.read',
  SyncCheckpointUpdate = 'syncCheckpoint.update',
  SyncCheckpointDelete = 'syncCheckpoint.delete',

  // System settings & metadata
  SystemConfigRead = 'systemConfig.read',
  SystemConfigUpdate = 'systemConfig.update',
  SystemMetadataRead = 'systemMetadata.read',
  SystemMetadataUpdate = 'systemMetadata.update',

  // Tags
  TagCreate = 'tag.create',
  TagRead = 'tag.read',
  TagUpdate = 'tag.update',
  TagDelete = 'tag.delete',
  TagAsset = 'tag.asset',

  // User accounts & licences
  UserRead = 'user.read',
  UserUpdate = 'user.update',
  UserLicenseCreate = 'userLicense.create',
  UserLicenseRead = 'userLicense.read',
  UserLicenseUpdate = 'userLicense.update',
  UserLicenseDelete = 'userLicense.delete',

  // User onboarding & preferences
  UserOnboardingRead = 'userOnboarding.read',
  UserOnboardingUpdate = 'userOnboarding.update',
  UserOnboardingDelete = 'userOnboarding.delete',
  UserPreferenceRead = 'userPreference.read',
  UserPreferenceUpdate = 'userPreference.update',

  // User profile images
  UserProfileImageCreate = 'userProfileImage.create',
  UserProfileImageRead = 'userProfileImage.read',
  UserProfileImageUpdate = 'userProfileImage.update',
  UserProfileImageDelete = 'userProfileImage.delete',

  // Queues & queue jobs
  QueueRead = 'queue.read',
  QueueUpdate = 'queue.update',
  QueueJobCreate = 'queueJob.create',
  QueueJobRead = 'queueJob.read',
  QueueJobUpdate = 'queueJob.update',
  QueueJobDelete = 'queueJob.delete',

  // Workflows
  WorkflowCreate = 'workflow.create',
  WorkflowRead = 'workflow.read',
  WorkflowUpdate = 'workflow.update',
  WorkflowDelete = 'workflow.delete',
  WorkflowLogs = 'workflow.logs',

  // Admin user & session controls
  AdminUserCreate = 'adminUser.create',
  AdminUserRead = 'adminUser.read',
  AdminUserUpdate = 'adminUser.update',
  AdminUserDelete = 'adminUser.delete',
  AdminSessionRead = 'adminSession.read',
  AdminSessionDelete = 'adminSession.delete',
  AdminAuthUnlinkAll = 'adminAuth.unlinkAll',
}

/** Lifecycle status of a Frameleaf user account. */
export enum UserStatus {
  Active = 'active',
  Removing = 'removing',
  Deleted = 'deleted',
}

export const UserStatusSchema = defineEnumSchema(UserStatus, 'UserStatus', 'User status');

/** Palette options for generated user avatars. */
export enum UserAvatarColor {
  // Primary and warm tones
  Primary = 'primary',
  Pink = 'pink',
  Red = 'red',
  Yellow = 'yellow',
  // Cool and neutral tones
  Blue = 'blue',
  Green = 'green',
  Purple = 'purple',
  Orange = 'orange',
  Gray = 'gray',
  Amber = 'amber',
}

export const UserAvatarColorSchema = defineEnumSchema(UserAvatarColor, 'UserAvatarColor', 'User avatar color');

/** Storage path categories owned by a user record. */
export enum UserPathType {
  Profile = 'profile',
}

/** Persisted per-user metadata document keys. */
export enum UserMetadataKey {
  Preferences = 'preferences',
  PinnedCollections = 'pinned-collections',
  PhotographyWorkspace = 'photography-workspace',
  License = 'license',
  Onboarding = 'onboarding',
  /** Tracks completion or dismissal of the linked-server administrator tour. */
  FrameleafCloudTour = 'frameleaf-cloud-tour',
  /** One-time notice recorded when locked partner items arrive for an account without a PIN. */
  PartnerLockedNotice = 'partner-locked-notice',
  /** FL-2415: the last holiday the account saw the holiday message, and whether it asked to see it again. */
  HolidayMessage = 'holiday-message',
  /** FL-2415: the photos prepared for this account's holiday message. */
  HolidayShow = 'holiday-show',
}

export const UserMetadataKeySchema = defineEnumSchema(UserMetadataKey, 'UserMetadataKey', 'User metadata key');

/** Client authentication modes supported at OAuth 2.0 token endpoints. */
export enum OAuthTokenEndpointAuthMethod {
  ClientSecretPost = 'client_secret_post',
  ClientSecretBasic = 'client_secret_basic',
}

export const OAuthTokenEndpointAuthMethodSchema = defineEnumSchema(
  OAuthTokenEndpointAuthMethod,
  'OAuthTokenEndpointAuthMethod',
  'OAuth token endpoint auth method',
);

// ============================================================================
// 4. System Configuration, Maintenance & Audit Trails
// ============================================================================

/** Access audience tiers for configuration endpoints. */
export enum ConfigVisibility {
  Public = 'Public',
  User = 'User',
  Admin = 'Admin',
}

/** Write-only server credentials managed via `/admin/config/credentials`. */
export enum ConfigCredential {
  /** SMTP transport password (`notifications.smtp.transport.password`). */
  SmtpPassword = 'smtp-password',
  /** OAuth client secret (`oauth.clientSecret`). */
  OAuthClientSecret = 'oauth-client-secret',
  /** Customer-managed S3 secret access key (`frameleafCloud.cloudBackup.s3.secretAccessKey`). */
  CloudBackupS3SecretKey = 'cloud-backup-s3-secret-key',
}

export const ConfigCredentialSchema = defineEnumSchema(
  ConfigCredential,
  'ConfigCredential',
  'A server secret that can be replaced or cleared but never read back',
);

/** Server update release tracks. */
export enum ReleaseChannel {
  Stable = 'stable',
  ReleaseCandidate = 'releaseCandidate',
}

export const ReleaseChannelSchema = defineEnumSchema(ReleaseChannel, 'ReleaseChannel', 'Release channel');

/** Polling cadence for automatic release availability checks. */
export enum VersionCheckFrequency {
  Daily = 'daily',
  Weekly = 'weekly',
}

export const VersionCheckFrequencySchema = defineEnumSchema(
  VersionCheckFrequency,
  'VersionCheckFrequency',
  'Check frequency',
);

/** Scheduling policy for individual overnight maintenance steps. */
export enum OvernightStepTiming {
  Nightly = 'nightly',
  Weekly = 'weekly',
  Manual = 'manual',
}

export const OvernightStepTimingSchema = defineEnumSchema(
  OvernightStepTiming,
  'OvernightStepTiming',
  'When the step runs',
);

/** Actions accepted by the maintenance mode controller. */
export enum MaintenanceAction {
  Start = 'start',
  End = 'end',
  SelectDatabaseRestore = 'select_database_restore',
  RestoreDatabase = 'restore_database',
}

export const MaintenanceActionSchema = defineEnumSchema(MaintenanceAction, 'MaintenanceAction', 'Maintenance action');

/** Persisted server-wide metadata document keys stored in `system_metadata`. */
export enum SystemMetadataKey {
  // Storage, geocoding & recognition state
  MediaLocation = 'MediaLocation',
  ReverseGeocodingState = 'reverse-geocoding-state',
  /** Tracks which place-name dataset digest populates `geodata_place_name`. */
  PlaceNamesState = 'place-names-state',
  /** Which place data `geodata_community` holds, and how far the photos taken before it have been matched. */
  CommunityState = 'community-state',
  FacialRecognitionState = 'facial-recognition-state',
  /** Tracks the face model most recently used across the library. */
  FaceModelState = 'face-model-state',
  /** The steps phones' copies of the smart search index are written in, and the index they were measured on. */
  SmartSearchScale = 'smart-search-scale',
  /** Records completion timestamps for nightly people-care maintenance. */
  PeopleCareState = 'people-care-state',
  MemoriesState = 'memories-state',

  // Server onboarding, maintenance & desktop coordination
  AdminOnboarding = 'admin-onboarding',
  MaintenanceMode = 'maintenance-mode',
  /** Active library-move pause state held by Frameleaf Manager. */
  FrameleafLibraryMovePause = 'frameleaf-library-move-pause',
  FrameleafDesktopAssistance = 'frameleaf-desktop-assistance',
  /** Consecutive failure counters and cooldowns per Frameleaf Desktop and model. */
  FrameleafDesktopModelFailures = 'frameleaf-desktop-model-failures',
  SystemConfig = 'system-config',
  SystemFlags = 'system-flags',
  VersionCheckState = 'version-check-state',
  /** Stage, cursor, counts, and recovery albums for the identical-files pass. */
  IdenticalFiles = 'identical-files',

  // Frameleaf Cloud identity, mail, licensing & billing state
  /** Active Frameleaf Cloud link status and OIDC registration metadata. */
  FrameleafCloudLink = 'frameleaf-cloud-link',
  /** Public Ed25519 identity record for this server instance. */
  FrameleafInstance = 'frameleaf-instance',
  /** Stable local server identifier generated on first ping independent of cloud linking. */
  FrameleafServerId = 'frameleaf-server-id',
  /** Cached Frameleaf Cloud service discovery document. */
  FrameleafServiceDiscovery = 'frameleaf-service-discovery',
  /** Sealed outbound mail account connection (Gmail or Microsoft). */
  FrameleafMailConnection = 'frameleaf-mail-connection',
  /** In-progress administrator mail OAuth state and sealed PKCE verifier. */
  FrameleafMailSignIn = 'frameleaf-mail-sign-in',
  /** Cached Frameleaf AI Wallet balance snapshot in USD. */
  FrameleafMlWallet = 'frameleaf-ml-wallet',
  /** Optional sealed Hugging Face token for accelerated model downloads. */
  ModelDownloadKey = 'model-download-key',
  /** Sealed server-generated C2PA signing key pair and certificate chain (FL-913). */
  ContentCredentialSigningKey = 'content-credential-signing-key',
  /** Cached per-studio Stripe onboarding state from Frameleaf Cloud. */
  ClientsPayments = 'clients-payments',
  /** Installed Frameleaf licence certificates and refresh metadata. */
  FrameleafLicense = 'frameleaf-license',
  /** Cached plan discount schedule published via Frameleaf Cloud heartbeats. */
  FrameleafPricing = 'frameleaf-pricing',
  /** Current server boot identifier shared across all worker processes. */
  FrameleafBoot = 'frameleaf-boot',
  /** Temporary ML token suspension state when Frameleaf Cloud flags clone suspicion. */
  FrameleafMlSuspension = 'frameleaf-ml-suspension',

  // Cloud backup, remote access & diagnostics
  /** Claimed cloud backup bucket metadata, key fingerprint, and recent run summaries. */
  FrameleafCloudBackup = 'frameleaf-cloud-backup',
  /** Live edge worker remote-access enrolment, certificates, and connection candidates. */
  FrameleafRemoteAccess = 'frameleaf-remote-access',
  /** Chosen server hostname on frameleaf.net and active redirect history. */
  FrameleafRemoteName = 'frameleaf-remote-name',
  /** Most recent remote-access self-check result triggered by an administrator. */
  FrameleafRemoteAccessTest = 'frameleaf-remote-access-test',
  /** Most recent server and ML container hardware/GPU diagnostic snapshot. */
  HardwareCheck = 'hardware-check',
  /** Cached help center article index for offline in-app search. */
  HelpIndex = 'help-index',
  /** One-time administrator notice summarizing migrated cloud destinations. */
  FrameleafCloudMigrationNotice = 'frameleaf-cloud-migration-notice',

  // Cloud ML queues & estimates
  /** Queued photos awaiting automatic Frameleaf Cloud description batching. */
  FrameleafCloudDescriptionQueue = 'frameleaf-cloud-description-queue',
  /** Queued photos awaiting Frameleaf Cloud smart search or face batches. */
  FrameleafCloudLibraryQueue = 'frameleaf-cloud-library-queue',
  /** Stored cloud description backfill estimates awaiting administrator confirmation. */
  FrameleafCloudDescriptionEstimates = 'frameleaf-cloud-description-estimates',
  /** Stored owner-facing cloud ML job estimates and prepared input references. */
  FrameleafCloudMlJobEstimates = 'frameleaf-cloud-ml-job-estimates',

  // Configuration history, integrity checks & operational sequences
  IntegrityChecksumCheckpoint = 'integrity-checksum-checkpoint',
  /** Tracks initial locking transitions when sensitive-detection hiding is enabled. */
  LockedDetectionsState = 'locked-detections-state',
  /** Redacted audit log of recent saved system configuration changes. */
  SystemConfigHistory = 'system-config-history',
  EffectiveConfigEpoch = 'effective-config-epoch',
  /** Recovery quarantine state ensuring imported settings never grant ML authority. */
  FrameleafRecoveryMlAuthority = 'frameleaf-recovery-ml-authority',
  /** Last full completion timestamps and active run progress per integrity check type. */
  IntegrityCheckRuns = 'integrity-check-runs',
  /** Rolling throughput samples for library processing progress estimates. */
  LibraryProgressSamples = 'library-progress-samples',
  /** Queues scheduled for a full pass on the next overnight run. */
  OvernightRedo = 'overnight-redo',
  /** GPU fallback timestamp and latest hardware transcode benchmark result. */
  VideoCardState = 'video-card-state',
  /** One-time marker recording automatic playback-video hardware acceleration detection. */
  VideoCardAuto = 'video-card-auto',
  /** Recent file integrity check history entries, newest first. */
  IntegrityCheckHistory = 'integrity-check-history',
  /** Timestamp of the latest administrator stop request for file integrity checks. */
  IntegrityCheckStop = 'integrity-check-stop',
  /** Policy governing routed ML work when a LAN helper computer is unreachable. */
  MlUnavailableBehaviour = 'ml-unavailable-behaviour',
  /** Kinds of work given to one chosen Frameleaf Desktop, and the ones that came back when it was removed. */
  DesktopWorkChoice = 'desktop-work-choice',
  /** Marker queuing a full duplicate re-comparison on the next overnight run. */
  DuplicateRecompare = 'duplicate-recompare',
  /** Recorded restore verification timestamps for database metadata and original files. */
  BackupRestoreVerification = 'backup-restore-verification',
  /** Active backup sequence stage and pending trigger state. */
  BackupSequence = 'backup-sequence',
  /** Debounced last-used timestamps keyed by API key identifier. */
  ApiKeyLastUsed = 'api-key-last-used',
  /** Active overnight sequence progress and recent nightly summaries. */
  OvernightSequence = 'overnight-sequence',
  /** Resumable pagination cursor for C2PA content credentials backfill. */
  ContentCredentialsBackfill = 'content-credentials-backfill',
  ProcessingReconcileLastRun = 'processing-reconcile-last-run',
  /** Manual queue pause timestamps keyed by queue name. */
  QueuePausedAt = 'queue-paused-at',
  /** Administrator-dismissed overview attention item identifiers. */
  OverviewDismissed = 'overview-dismissed',
  /** Saved first-run setup flow progress (never contains credentials). */
  FrameleafSetup = 'frameleaf-setup',
  /** One-time completion record for AI description filler-tag cleanup. */
  DescriptionFillerTagCleanup = 'description-filler-tag-cleanup',
  /** One-time completion record for removing automatic tags that no longer pass. */
  AutomaticTagCleanup = 'automatic-tag-cleanup',
  /** Mounted source roots recorded during library import for missing-file recovery. */
  FileFixSourceRoots = 'file-fix-source-roots',
}

/** Administrative audit events persisted in `admin_audit_event`. */
export enum AdminAuditAction {
  // Account & security administration
  AccountCreated = 'account-created',
  AccountUpdated = 'account-updated',
  AdminGranted = 'admin-granted',
  AdminRevoked = 'admin-revoked',
  QuotaChanged = 'quota-changed',
  StorageLabelChanged = 'storage-label-changed',
  PasswordReset = 'password-reset',
  PinSet = 'pin-set',
  PinReset = 'pin-reset',
  SessionRevoked = 'session-revoked',
  PreferencesUpdated = 'preferences-updated',
  CastingDisabled = 'casting-disabled',
  CastingAllowed = 'casting-allowed',
  AccountDeleted = 'account-deleted',
  AccountRemovalScheduled = 'account-removal-scheduled',
  AccountRestored = 'account-restored',

  // External library lifecycle
  LibraryCreated = 'library-created',
  LibraryUpdated = 'library-updated',
  LibraryScanQueued = 'library-scan-queued',
  LibraryScanCancelled = 'library-scan-cancelled',
  LibraryDeleted = 'library-deleted',

  // Frameleaf Cloud link & licence administration
  CloudLinked = 'cloud-linked',
  CloudUnlinked = 'cloud-unlinked',
  CloudRevoked = 'cloud-revoked',
  CloudPermissionsChanged = 'cloud-permissions-changed',
  CloudKeyRecoveryRotation = 'cloud-key-recovery-rotation',
  LicenseActivated = 'license-activated',
  LicenseRemoved = 'license-removed',
  FrameleafAccountLinked = 'frameleaf-account-linked',
  FrameleafAccountUnlinked = 'frameleaf-account-unlinked',
}

export const AdminAuditActionSchema = defineEnumSchema(
  AdminAuditAction,
  'AdminAuditAction',
  'What an administrator did to an account or one of its libraries',
);

/** Personal account activity log actions (served as plain strings for forward compatibility). */
export enum AccountEventAction {
  // Authentication & credentials
  SignedIn = 'signed-in',
  SignInFailed = 'sign-in-failed',
  SignedOut = 'signed-out',
  SessionRevoked = 'session-revoked',
  PasswordChanged = 'password-changed',
  PinChanged = 'pin-changed',
  TwoFactorChanged = 'two-factor-changed',
  PasskeyAdded = 'passkey-added',
  PasskeyRemoved = 'passkey-removed',
  PasskeysRemovedByAdmin = 'passkeys-removed-by-admin',
  ApiKeyCreated = 'api-key-created',
  ApiKeyDeleted = 'api-key-deleted',

  // Sharing & library actions
  SharedLinkCreated = 'shared-link-created',
  SharedLinkRemoved = 'shared-link-removed',
  PartnerAdded = 'partner-added',
  PartnerRemoved = 'partner-removed',
  ItemShared = 'item-shared',
  DatesFixed = 'dates-fixed',

  // Frameleaf Connect & Assistant actions
  AppConnected = 'app-connected',
  AppDisconnected = 'app-disconnected',
  AppDenied = 'app-denied',
  AppUsed = 'app-used',
  AssistantActionApplied = 'assistant-action-applied',
  AssistantActionUndone = 'assistant-action-undone',
}

// ============================================================================
// 5. Assets, Albums, Storage & Downloads
// ============================================================================

/** Primary media classification of an asset record. */
export enum AssetType {
  Image = 'IMAGE',
  Video = 'VIDEO',
  Audio = 'AUDIO',
  Other = 'OTHER',
}

export const AssetTypeSchema = defineEnumSchema(AssetType, 'AssetTypeEnum', 'Asset type');

/** Retention lifecycle state of an asset row. */
export enum AssetStatus {
  Active = 'active',
  Trashed = 'trashed',
  Deleted = 'deleted',
}

/** Presentation and privacy visibility surface for an asset. */
export enum AssetVisibility {
  Archive = 'archive',
  Timeline = 'timeline',
  /** Companion video track for Live Photos and Motion Photos. */
  Hidden = 'hidden',
  /** Virtual API visibility representing assets protected by an `asset_lock` record. */
  Locked = 'locked',
}

export const AssetVisibilitySchema = defineEnumSchema(AssetVisibility, 'AssetVisibility', 'Asset visibility');

/** Provenance explaining why an asset carries an `asset_lock` record. */
export enum AssetLockReason {
  /** Explicitly locked by the asset owner. */
  Marked = 'marked',
  /** Flagged automatically by sensitive-content detection and reviewable in the Locked view. */
  Detected = 'detected',
  /** Migrated from a pre-existing locked folder during library upgrade. */
  FrameleafLockedFolder = 'frameleaf-locked-folder',
}

export const AssetLockReasonSchema = defineEnumSchema(AssetLockReason, 'AssetLockReason', 'Why an asset is locked');

/** Per-asset structured JSON metadata keys. */
export enum AssetMetadataKey {
  MobileApp = 'mobile-app',
  MlEnrichment = 'ml-enrichment',
}

/** Derived and auxiliary file variants attached to an asset. */
export enum AssetFileType {
  // Image derivatives
  /** Full-resolution still extracted or converted from RAW captures. */
  FullSize = 'fullsize',
  Preview = 'preview',
  HdrPreview = 'hdr_preview',
  HdrFullSize = 'hdr_fullsize',
  Thumbnail = 'thumbnail',
  // Sidecar & video derivatives
  Sidecar = 'sidecar',
  EncodedVideo = 'encoded_video',
}

export const AssetFileTypeSchema = defineEnumSchema(AssetFileType, 'AssetFileType', 'Type of file');

/** Canonical asset file path categories. */
export enum AssetPathType {
  Original = 'original',
  EncodedVideo = 'encoded_video',
}

/** Physical file roles tracked by universal storage deduplication and trash. */
export enum PhysicalFileType {
  Original = 'original',
  Thumbnail = 'thumbnail',
  Preview = 'preview',
  HdrPreview = 'hdr_preview',
  HdrFullSize = 'hdr_fullsize',
  FullSize = 'fullsize',
  EncodedVideo = 'encoded_video',
}

/** Storage path categories belonging to a person entity. */
export enum PersonPathType {
  Face = 'face',
}

export type PathType = AssetFileType | AssetPathType | PersonPathType | UserPathType;

/** Content digest algorithms accepted when hashing or verifying media files. */
export enum ChecksumAlgorithm {
  /** Legacy whole-file SHA-1 digest accepted on read. */
  sha1File = 'sha1',
  /** Deprecated path-derived SHA-1 digest used by external library imports. */
  sha1Path = 'sha1-path',
  /** Default whole-file SHA-256 digest for server-managed uploads. */
  sha256File = 'sha256',
}

/** Top-level managed directories under the Frameleaf media root. */
export enum StorageFolder {
  // Primary media & derivative folders
  EncodedVideo = 'encoded-video',
  Library = 'library',
  Upload = 'upload',
  Profile = 'profile',
  // Cache, backup & export folders
  Thumbnails = 'thumbs',
  Backups = 'backups',
  /** Expiring owner-private export artifacts generated by export operations. */
  Exports = 'exports',
}

export const StorageFolderSchema = defineEnumSchema(StorageFolder, 'StorageFolder', 'Storage folder');

/** Structural container kind represented by an album row. */
export enum AlbumKind {
  Album = 'album',
  Collection = 'collection',
  Space = 'space',
}

export const AlbumKindSchema = defineEnumSchema(
  AlbumKind,
  'AlbumKind',
  'Album kind: album (holds photos), collection (groups albums one level deep) or space (shared, top level)',
);

/** Membership roles granted to participants on an album or shared space. */
export enum AlbumUserRole {
  Editor = 'editor',
  Owner = 'owner',
  Viewer = 'viewer',
}

export const AlbumUserRoleSchema = defineEnumSchema(AlbumUserRole, 'AlbumUserRole', 'Album user role');

/** Target scope of a public or password-protected shared link. */
export enum SharedLinkType {
  Album = 'ALBUM',
  /** Single asset or ad-hoc asset selection outside an album. */
  Individual = 'INDIVIDUAL',
}

export const SharedLinkTypeSchema = defineEnumSchema(SharedLinkType, 'SharedLinkType', 'Shared link type');

/** Workspace library domain filter. */
export enum LibraryScope {
  Personal = 'personal',
  Design = 'design',
  Both = 'both',
}

export const LibraryScopeSchema = defineEnumSchema(LibraryScope, 'LibraryScope');

export const LibraryViewScopeSchema = z
  .enum([LibraryScope.Personal, LibraryScope.Design])
  .meta({ id: 'LibraryViewScope' });

export type LibraryViewScope = z.infer<typeof LibraryViewScopeSchema>;

/** Validation outcome codes for external library import directory paths. */
export enum LibraryImportPathReason {
  // Path syntax & boundary validation
  Valid = 'valid',
  NotAbsolute = 'not_absolute',
  InvalidCharacters = 'invalid_characters',
  ParentTraversal = 'parent_traversal',
  UploadFolder = 'upload_folder',
  ContainsUploadFolder = 'contains_upload_folder',
  // Filesystem availability & overlap checks
  NotFound = 'not_found',
  NotDirectory = 'not_directory',
  NotReadable = 'not_readable',
  Unavailable = 'unavailable',
  Duplicate = 'duplicate',
  Nested = 'nested',
  OtherLibrary = 'other_library',
}

export const LibraryImportPathReasonSchema = defineEnumSchema(
  LibraryImportPathReason,
  'LibraryImportPathReason',
  'Why an import folder was accepted or refused',
);

/** Thumbnail generation timing strategy for external libraries. */
export enum LibraryThumbnailMode {
  /** Generate thumbnails proactively during library scans. */
  Ahead = 'ahead',
  /** Generate thumbnails lazily when an asset is first viewed. */
  OnDemand = 'on-demand',
}

export const LibraryThumbnailModeSchema = defineEnumSchema(
  LibraryThumbnailMode,
  'LibraryThumbnailMode',
  'When thumbnails and previews are made: while the library is scanned (ahead), or when a photo is first shown (on-demand)',
);

/** Supported photo download renditions (videos always download as original). */
export const DOWNLOAD_FORMATS = ['original', 'jpeg', 'web'] as const;

export type DownloadFormat = (typeof DOWNLOAD_FORMATS)[number];

export const DownloadFormatSchema = z
  .enum(DOWNLOAD_FORMATS)
  .describe(
    'FL-826: original (the file as uploaded), jpeg (high-quality JPEG, full size) or web (JPEG, 2048 px on the long edge). Videos are always original',
  )
  .meta({ id: 'DownloadFormat' });

// ============================================================================
// 6. Ordering, Timeline, Search & Calendar
// ============================================================================

/** Sort direction for asset queries. */
export enum AssetOrder {
  Asc = 'asc',
  Desc = 'desc',
}

export const AssetOrderSchema = defineEnumSchema(AssetOrder, 'AssetOrder', 'Asset sort order');

/** Timestamp field used when ordering assets. */
export enum AssetOrderBy {
  TakenAt = 'takenAt',
  CreatedAt = 'createdAt',
}

export const AssetOrderBySchema = defineEnumSchema(AssetOrderBy, 'AssetOrderBy', 'Asset sorting property');

/** Sort modes supporting deterministic ordering or randomized sampling. */
export enum AssetOrderWithRandom {
  Asc = AssetOrder.Asc,
  Desc = AssetOrder.Desc,
  /** Randomized order for memory discovery queries. */
  Random = 'random',
}

export const AssetOrderWithRandomSchema = defineEnumSchema(AssetOrderWithRandom, 'MemorySearchOrder', 'Sort order');

/** Date dimension used when grouping timeline buckets. */
export enum TimeBucketDateType {
  Added = 'added',
  Taken = 'taken',
}

export const TimeBucketDateTypeSchema = defineEnumSchema(
  TimeBucketDateType,
  'TimeBucketDateType',
  'Date source for timeline bucket grouping',
);

/** Sortable fields exposed on structured metadata search queries. */
export enum SearchOrderField {
  FileCreatedAt = 'fileCreatedAt',
  LocalDateTime = 'localDateTime',
  FileSizeInBytes = 'fileSizeInBytes',
  Rating = 'rating',
}

export const SearchOrderFieldSchema = defineEnumSchema(SearchOrderField, 'SearchOrderField');

/** Activity date axis rendered on calendar heatmaps. */
export enum CalendarHeatmapType {
  Upload = 'Upload',
  Taken = 'Taken',
}

// ============================================================================
// 7. Media Codecs, Colorimetry & Transcoding
// ============================================================================

/** EXIF orientation tag values (1–8). */
export enum ExifOrientation {
  // Standard and mirrored orientations
  Horizontal = 1,
  MirrorHorizontal = 2,
  Rotate180 = 3,
  MirrorVertical = 4,
  // 90-degree and 270-degree rotated orientations
  MirrorHorizontalRotate270CW = 5,
  Rotate90CW = 6,
  MirrorHorizontalRotate90CW = 7,
  Rotate270CW = 8,
}

/** Output color profiles for generated image derivatives. */
export enum Colorspace {
  Srgb = 'srgb',
  P3 = 'p3',
}

export const ColorspaceSchema = defineEnumSchema(Colorspace, 'Colorspace', 'Colorspace');

/** Encoded image formats supported for generated thumbnails and previews. */
export enum ImageFormat {
  Jpeg = 'jpeg',
  Webp = 'webp',
}

export const ImageFormatSchema = defineEnumSchema(ImageFormat, 'ImageFormat', 'Image format');

/** The files of a search model's text half that a phone downloads. */
export enum PhoneModelFileName {
  Config = 'config.json',
  Tokenizer = 'tokenizer.json',
  Graph = 'model.onnx',
  Weights = 'model.data',
}

export const PhoneModelFileNameSchema = defineEnumSchema(
  PhoneModelFileName,
  'PhoneModelFileName',
  'File of a search model for phones',
);

/** Intermediate formats produced when decoding camera RAW files. */
export enum RawExtractedFormat {
  Jpeg = 'jpeg',
  Jxl = 'jxl',
  Tiff = 'tiff',
}

/** ITU-T H.273 colour primaries identifiers. */
export enum ColorPrimaries {
  // Core broadcast & SDR primaries
  Reserved = 0,
  Bt709 = 1,
  Unknown = 2,
  Bt470M = 4,
  Bt470Bg = 5,
  Smpte170M = 6,
  Smpte240M = 7,
  // Cinema, wide-gamut & UHD primaries
  Film = 8,
  Bt2020 = 9,
  Smpte428 = 10,
  Smpte431 = 11,
  Smpte432 = 12,
  Ebu3213 = 22,
}

/** ITU-T H.273 transfer characteristics identifiers. */
export enum ColorTransfer {
  // Standard gamma & broadcast transfer functions
  Reserved = 0,
  Bt709 = 1,
  Unknown = 2,
  Bt470M = 4,
  Bt470Bg = 5,
  Smpte170M = 6,
  Smpte240M = 7,
  // Linear, logarithmic & sRGB transfer functions
  Linear = 8,
  Log100 = 9,
  Log316 = 10,
  Iec6196624 = 11,
  Bt1361E = 12,
  Iec6196621 = 13,
  // Wide-gamut & HDR (PQ / HLG) transfer functions
  Bt202010 = 14,
  Bt202012 = 15,
  Smpte2084 = 16,
  Smpte428 = 17,
  AribStdB67 = 18,
}

/** ITU-T H.273 matrix coefficients identifiers. */
export enum ColorMatrix {
  // Identity & standard definition matrices
  Gbr = 0,
  Bt709 = 1,
  Unknown = 2,
  Reserved = 3,
  Fcc = 4,
  Bt470Bg = 5,
  Smpte170M = 6,
  Smpte240M = 7,
  // Wide-gamut & perceptual matrices
  Ycgco = 8,
  Bt2020Nc = 9,
  Bt2020C = 10,
  Smpte2085 = 11,
  ChromaDerivedNc = 12,
  ChromaDerivedC = 13,
  Ictcp = 14,
}

/** H.264/AVC `profile_idc` numeric identifiers (aliases retained for name lookups). */
export enum H264Profile {
  // Baseline & Main tier profiles
  ConstrainedBaseline = 66,
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  Baseline = 66,
  Main = 77,
  Extended = 88,
  // High tier profiles
  ConstrainedHigh = 100,
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  ProgressiveHigh = 100,
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  High = 100,
  High10 = 110,
  High422 = 122,
  High444Predictive = 244,
}

/** H.265/HEVC `profile_idc` numeric identifiers. */
export enum HevcProfile {
  Main = 1,
  Main10 = 2,
  MainStillPicture = 3,
  Rext = 4,
}

/** AV1 `seq_profile` numeric identifiers. */
export enum Av1Profile {
  Main = 0,
  High = 1,
  Professional = 2,
}

/** MPEG-4 Audio Object Type values for AAC streams. */
export enum AacProfile {
  // Core AAC profiles
  Main = 1,
  Lc = 2,
  Ssr = 3,
  Ltp = 4,
  // High-efficiency & low-delay profiles
  HeAac = 5,
  Ld = 23,
  HeAacv2 = 29,
  Eld = 39,
  XheAac = 42,
}

/** Dolby Vision profile numbers parsed from DOVI configuration records. */
export enum DvProfile {
  // HEVC-based Dolby Vision profiles
  Dvhe03 = 3,
  Dvhe04 = 4,
  Dvhe05 = 5,
  Dvhe07 = 7,
  Dvhe08 = 8,
  // AVC & AV1 Dolby Vision profiles
  Dvav09 = 9,
  Dav110 = 10,
}

/** Dolby Vision base-layer compatibility identifiers for fallback decoders. */
export enum DvSignalCompatibility {
  None = 0,
  Hdr10 = 1,
  Sdr709 = 2,
  Hlg = 4,
  Sdr2020 = 6,
}

/** Qualification refusal codes returned when a video stream cannot be safely decoded. */
export enum DecodeRefusal {
  /** Dolby Vision profile 5 lacks a compatible base layer and requires qualified reshaping. */
  DolbyVisionProfile5 = 'dolbyVisionProfile5',
  /** Dolby Vision profile 7 dual-layer enhancement stream is not qualified for rendering. */
  DolbyVisionEnhancementLayer = 'dolbyVisionEnhancementLayer',
  /** Dolby Vision profile outside the supported qualification matrix. */
  DolbyVisionProfileUnqualified = 'dolbyVisionProfileUnqualified',
  /** Dolby Vision profile 8 missing a recognized base-layer compatibility identifier. */
  DolbyVisionBaseLayerUnknown = 'dolbyVisionBaseLayerUnknown',
  /** Unrecognized pixel format that cannot be safely mapped. */
  UnknownPixelFormat = 'unknownPixelFormat',
  /** Bit depth exceeding 12 bits per component is unsupported by available encoders. */
  UnsupportedBitDepth = 'unsupportedBitDepth',
  /** Missing or invalid frame width/height geometry. */
  UnusableGeometry = 'unusableGeometry',
}

export const DecodeRefusalSchema = defineEnumSchema(
  DecodeRefusal,
  'DecodeRefusal',
  'Why this server cannot decode a video source',
);

/** Video codecs targeted during transcoding and HLS playback. */
export enum VideoCodec {
  H264 = 'h264',
  Hevc = 'hevc',
  Vp9 = 'vp9',
  Av1 = 'av1',
}

export const VideoCodecSchema = defineEnumSchema(VideoCodec, 'VideoCodec', 'Target video codec');

export type VideoSegmentCodec = VideoCodec.Av1 | VideoCodec.Hevc | VideoCodec.H264;

/** Audio codecs targeted during video transcoding. */
export enum AudioCodec {
  Mp3 = 'mp3',
  Aac = 'aac',
  /** @deprecated Prefer `AudioCodec.Opus`. */
  Libopus = 'libopus',
  Opus = 'opus',
  PcmS16le = 'pcm_s16le',
}

export const AudioCodecSchema = defineEnumSchema(AudioCodec, 'AudioCodec', 'Target audio codec');

/** Container formats accepted without mandatory remux/transcode. */
export enum VideoContainer {
  Mov = 'mov',
  Mp4 = 'mp4',
  Ogg = 'ogg',
  Webm = 'webm',
}

export const VideoContainerSchema = defineEnumSchema(VideoContainer, 'VideoContainer', 'Accepted video containers');

/** Policy controlling which library videos receive playback transcode copies. */
export enum TranscodePolicy {
  All = 'all',
  Optimal = 'optimal',
  Bitrate = 'bitrate',
  Required = 'required',
  Disabled = 'disabled',
}

export const TranscodePolicySchema = defineEnumSchema(TranscodePolicy, 'TranscodePolicy', 'Transcode policy');

/** Stream subsets selected for transcoding within an ffmpeg pipeline. */
export enum TranscodeTarget {
  None = 'NONE',
  Audio = 'AUDIO',
  Video = 'VIDEO',
  All = 'ALL',
}

/** Hardware video acceleration backends supported by ffmpeg transcoding. */
export enum TranscodeHardwareAcceleration {
  Nvenc = 'nvenc',
  Qsv = 'qsv',
  Vaapi = 'vaapi',
  Rkmpp = 'rkmpp',
  Disabled = 'disabled',
}

export const TranscodeHardwareAccelerationSchema = defineEnumSchema(
  TranscodeHardwareAcceleration,
  'TranscodeHWAccel',
  'Transcode hardware acceleration',
);

/** HDR-to-SDR tone-mapping algorithms applied during video transcoding. */
export enum ToneMapping {
  Hable = 'hable',
  Mobius = 'mobius',
  Reinhard = 'reinhard',
  Disabled = 'disabled',
}

export const ToneMappingSchema = defineEnumSchema(ToneMapping, 'ToneMapping', 'Tone mapping');

/** Constant-quality rate control modes for hardware video encoders. */
export enum CQMode {
  Auto = 'auto',
  Cqp = 'cqp',
  Icq = 'icq',
}

export const CQModeSchema = defineEnumSchema(CQMode, 'CQMode', 'CQ mode');

/** Standard vertical resolutions emitted by adaptive HLS ladders. */
export enum HlsVideoResolution {
  p480 = 480,
  p720 = 720,
  p1080 = 1080,
  p1440 = 1440,
  p2160 = 2160,
}

export const HlsVideoResolutionSchema = defineEnumSchema(
  HlsVideoResolution,
  'HlsVideoResolution',
  'HLS video resolution',
  { type: 'integer' },
);

// ============================================================================
// 8. Queues & Background Jobs
// ============================================================================

/** Durable PostgreSQL-backed background processing queues. */
export enum QueueName {
  // Core media ingestion & rendering
  ThumbnailGeneration = 'thumbnailGeneration',
  MetadataExtraction = 'metadataExtraction',
  VideoConversion = 'videoConversion',

  // Computer vision, search & deduplication
  FaceDetection = 'faceDetection',
  FacialRecognition = 'facialRecognition',
  SmartSearch = 'smartSearch',
  DuplicateDetection = 'duplicateDetection',
  VideoDuplicateDetection = 'videoDuplicateDetection',

  // System orchestration, storage & library operations
  BackgroundTask = 'backgroundTask',
  StorageTemplateMigration = 'storageTemplateMigration',
  Migration = 'migration',
  Search = 'search',
  Sidecar = 'sidecar',
  Library = 'library',
  Notification = 'notifications',
  BackupDatabase = 'backupDatabase',

  // Enrichment, media health, integrity & editor queues
  Ocr = 'ocr',
  ImageEnrichment = 'imageEnrichment',
  ImageDescription = 'imageDescription',
  NsfwDetection = 'nsfwDetection',
  MediaHealth = 'mediaHealth',
  Workflow = 'workflow',
  IntegrityCheck = 'integrityCheck',
  Editor = 'editor',
  PetRecognition = 'petRecognition',
}

export const QueueNameSchema = defineEnumSchema(QueueName, 'QueueName', 'Queue name');

/** Execution states reported for individual queued jobs. */
export enum QueueJobStatus {
  Active = 'active',
  Failed = 'failed',
  Complete = 'completed',
  Delayed = 'delayed',
  Waiting = 'waiting',
  Paused = 'paused',
}

export const QueueJobStatusSchema = defineEnumSchema(QueueJobStatus, 'QueueJobStatus', 'Queue job status');

/** Execution target class displayed for a queue job in the Job Manager. */
export enum QueueJobWorkerKind {
  Server = 'server',
  Local = 'local',
  Lan = 'lan',
  FrameleafCloud = 'frameleaf-cloud',
}

export const QueueJobWorkerKindSchema = defineEnumSchema(
  QueueJobWorkerKind,
  'QueueJobWorkerKind',
  'Where a queue job runs',
);

/** Administrative commands accepted on queue management endpoints. */
export enum QueueCommand {
  Start = 'start',
  /** @deprecated Prefer `updateQueue`. */
  Pause = 'pause',
  /** @deprecated Prefer `updateQueue`. */
  Resume = 'resume',
  /** @deprecated Prefer `emptyQueue`. */
  Empty = 'empty',
  /** @deprecated Prefer `emptyQueue`. */
  ClearFailed = 'clear-failed',
}

export const QueueCommandSchema = defineEnumSchema(QueueCommand, 'QueueCommand', 'Queue command to execute');

/** Cleanable job buckets for queue maintenance operations. */
export enum QueueCleanType {
  Failed = 'failed',
}

/** Terminal handler execution outcomes returned by job processors. */
export enum JobStatus {
  Success = 'success',
  Failed = 'failed',
  Skipped = 'skipped',
}

/** One-shot administrative jobs triggerable via the manual jobs endpoint. */
export enum ManualJobName {
  // Housekeeping & library maintenance
  PersonCleanup = 'person-cleanup',
  TagCleanup = 'tag-cleanup',
  UserCleanup = 'user-cleanup',
  MemoryCleanup = 'memory-cleanup',
  MemoryCreate = 'memory-create',
  BackupDatabase = 'backup-database',
  BestPhotosBackfill = 'best-photos-backfill',
  HolidayMessagePrepare = 'holiday-message-prepare',

  // Deduplication & identical-file scans
  /** @deprecated Retired; use `identical-files-check`. */
  PhysicalDeduplicationDryRun = 'physical-deduplication-dry-run',
  /** @deprecated Retired; use `identical-files-check`. */
  PhysicalDeduplicationApply = 'physical-deduplication-apply',
  /** Re-runs identical-file discovery and recovery. */
  IdenticalFilesCheck = 'identical-files-check',

  // File integrity verification & report management
  IntegrityMissingFiles = 'integrity-missing-files',
  IntegrityUntrackedFiles = 'integrity-untracked-files',
  IntegrityChecksumFiles = 'integrity-checksum-mismatch',
  IntegrityMissingFilesRefresh = 'integrity-missing-files-refresh',
  IntegrityUntrackedFilesRefresh = 'integrity-untracked-files-refresh',
  IntegrityChecksumFilesRefresh = 'integrity-checksum-mismatch-refresh',
  IntegrityMissingFilesDeleteAll = 'integrity-missing-files-delete-all',
  IntegrityUntrackedFilesDeleteAll = 'integrity-untracked-files-delete-all',
  IntegrityChecksumFilesDeleteAll = 'integrity-checksum-mismatch-delete-all',

  // Local analytics collection
  AnalyticsCollect = 'analytics-collect',
}

export const ManualJobNameSchema = defineEnumSchema(ManualJobName, 'ManualJobName', 'Manual job name');

/** Canonical job handler names dispatched across Frameleaf queues. */
export enum JobName {
  // Ingestion, sync & analytics
  MediaImport = 'media-import',
  ICloudSync = 'ICloudSync',
  ICloudRelations = 'ICloudRelations',
  AnalyticsCollect = 'AnalyticsCollect',

  // Asset lifecycle, vision, duplicates & editing
  AssetDelete = 'AssetDelete',
  AssetDeleteCheck = 'AssetDeleteCheck',
  AssetDetectFacesQueueAll = 'AssetDetectFacesQueueAll',
  AssetDetectFaces = 'AssetDetectFaces',
  FaceEyeScoreQueueAll = 'FaceEyeScoreQueueAll',
  FaceEyeScore = 'FaceEyeScore',
  AssetDetectDuplicatesQueueAll = 'AssetDetectDuplicatesQueueAll',
  AssetDetectDuplicates = 'AssetDetectDuplicates',
  DuplicateResolutionLifecycle = 'DuplicateResolutionLifecycle',
  /** @deprecated No-op retained for compatibility with previously queued jobs. */
  AssetGenerateVideoDuplicateFramesQueueAll = 'AssetGenerateVideoDuplicateFramesQueueAll',
  /** @deprecated No-op retained for compatibility with previously queued jobs. */
  AssetGenerateVideoDuplicateFrames = 'AssetGenerateVideoDuplicateFrames',
  AssetVideoFingerprintQueueAll = 'AssetVideoFingerprintQueueAll',
  AssetVideoFingerprint = 'AssetVideoFingerprint',
  AssetEditThumbnailGeneration = 'AssetEditThumbnailGeneration',
  AssetDevelopRender = 'AssetDevelopRender',
  DevelopImport = 'DevelopImport',
  ScanSplit = 'ScanSplit',
  AssetPaletteExtract = 'AssetPaletteExtract',
  AssetPaletteQueueAll = 'AssetPaletteQueueAll',
  PhotographyWorkflowRender = 'PhotographyWorkflowRender',
  PhotographyBulkGallery = 'PhotographyBulkGallery',
  PhotographyCampaignSend = 'PhotographyCampaignSend',
  AssetVideoEditGeneration = 'AssetVideoEditGeneration',
  AssetEncodeVideoQueueAll = 'AssetEncodeVideoQueueAll',
  AssetEncodeVideo = 'AssetEncodeVideo',
  AssetWarmFilmstrip = 'AssetWarmFilmstrip',
  StudioHdrProxyGenerate = 'StudioHdrProxyGenerate',
  AssetEmptyTrash = 'AssetEmptyTrash',
  AssetExtractMetadataQueueAll = 'AssetExtractMetadataQueueAll',
  AssetExtractMetadata = 'AssetExtractMetadata',
  AssetFileMigration = 'AssetFileMigration',
  AssetGenerateThumbnailsQueueAll = 'AssetGenerateThumbnailsQueueAll',
  AssetGenerateThumbnails = 'AssetGenerateThumbnails',
  BestPhotosScoreQueueAll = 'BestPhotosScoreQueueAll',
  BestPhotosScore = 'BestPhotosScore',
  FrameDepthMap = 'FrameDepthMap',

  // Media Health & Library Care
  MediaHealthScanMissing = 'MediaHealthScanMissing',
  MediaHealthLocateMissing = 'MediaHealthLocateMissing',
  MediaHealthScanCorrupt = 'MediaHealthScanCorrupt',
  MediaHealthDeleteCorrupt = 'MediaHealthDeleteCorrupt',
  MediaHealthFixAsset = 'MediaHealthFixAsset',
  MediaHealthPutBackUpload = 'MediaHealthPutBackUpload',

  // Audit, backups, faces & file migration
  AuditTableCleanup = 'AuditTableCleanup',
  DatabaseBackup = 'DatabaseBackup',
  FacialRecognitionQueueAll = 'FacialRecognitionQueueAll',
  FacialRecognition = 'FacialRecognition',
  FileDelete = 'FileDelete',
  FileMigrationQueueAll = 'FileMigrationQueueAll',

  // Locked encryption, legacy contacts & print fulfillment
  LockedSeal = 'LockedSeal',
  LockedUnseal = 'LockedUnseal',
  LockedRewrap = 'LockedRewrap',
  LockedSweep = 'LockedSweep',
  LegacyClaimRelease = 'LegacyClaimRelease',
  PrintOrderRender = 'PrintOrderRender',
  PrintOrderSync = 'PrintOrderSync',

  // External libraries & HLS session lifecycle
  LibraryDeleteCheck = 'LibraryDeleteCheck',
  LibraryDelete = 'LibraryDelete',
  LibraryRemoveAsset = 'LibraryRemoveAsset',
  LibrarySyncAssetsQueueAll = 'LibraryScanAssetsQueueAll',
  LibrarySyncAssets = 'LibrarySyncAssets',
  LibrarySyncFilesQueueAll = 'LibrarySyncFilesQueueAll',
  LibrarySyncFiles = 'LibrarySyncFiles',
  LibraryScanQueueAll = 'LibraryScanQueueAll',
  LibraryScanRun = 'LibraryScanRun',
  LibraryFolderAlbumSync = 'LibraryFolderAlbumSync',
  HlsSessionCleanup = 'HlsSessionCleanup',

  // Memories, geolocation, album curation & date/location doctors
  MemoryCleanup = 'MemoryCleanup',
  MemoryGenerate = 'MemoryGenerate',
  LandmarkMatchAll = 'LandmarkMatchAll',
  LandmarkInfer = 'LandmarkInfer',
  PlaceNameBackfill = 'PlaceNameBackfill',
  ContentCredentialsBackfill = 'ContentCredentialsBackfill',
  AlbumSuggestionAutoAdd = 'AlbumSuggestionAutoAdd',
  AlbumSuggestionOutfit = 'AlbumSuggestionOutfit',
  AlbumCleanupScan = 'AlbumCleanupScan',
  AlbumCleanupApply = 'AlbumCleanupApply',
  DateDoctorScan = 'DateDoctorScan',
  DateDoctorScanQueueAll = 'DateDoctorScanQueueAll',
  AssetDetectRotation = 'AssetDetectRotation',
  AssetDetectRotationQueueAll = 'AssetDetectRotationQueueAll',
  LocationHistoryImport = 'LocationHistoryImport',
  LocationFillPropose = 'LocationFillPropose',
  LocationFillApply = 'LocationFillApply',
  LocationFillUndo = 'LocationFillUndo',
  MemoryExport = 'MemoryExport',
  HolidayMessagePrepare = 'HolidayMessagePrepare',

  // Notifications, accounts, people, sessions & sidecars
  NotificationsCleanup = 'NotificationsCleanup',
  NotifyUserSignup = 'NotifyUserSignup',
  NotifyAlbumInvite = 'NotifyAlbumInvite',
  NotifyAlbumUpdate = 'NotifyAlbumUpdate',
  UserDelete = 'UserDelete',
  UserDeleteCheck = 'UserDeleteCheck',
  UserSyncUsage = 'UserSyncUsage',
  UserAccessEnd = 'UserAccessEnd',
  PersonCleanup = 'PersonCleanup',
  PersonFileMigration = 'PersonFileMigration',
  ProfileImageRepair = 'profile-image-repair',
  PersonGenerateThumbnail = 'PersonGenerateThumbnail',
  PersonIdentityRefresh = 'PersonIdentityRefresh',
  PersonReset = 'PersonReset',
  SessionCleanup = 'SessionCleanup',
  SendMail = 'SendMail',
  SidecarQueueAll = 'SidecarQueueAll',
  SidecarCheck = 'SidecarCheck',
  SidecarWrite = 'SidecarWrite',

  // Smart search, storage migration & tag cleanup
  SmartSearchQueueAll = 'SmartSearchQueueAll',
  SmartSearch = 'SmartSearch',
  SmartSearchPostprocess = 'SmartSearchPostprocess',
  AssetMetadataPostprocess = 'AssetMetadataPostprocess',
  ImageEnrichmentPostprocess = 'ImageEnrichmentPostprocess',
  StorageTemplateMigration = 'StorageTemplateMigration',
  StorageTemplateMigrationSingle = 'StorageTemplateMigrationSingle',
  /** @deprecated No-op retained for compatibility with previously queued jobs. */
  PhysicalDeduplicationMigrationDryRun = 'PhysicalDeduplicationMigrationDryRun',
  /** @deprecated No-op retained for compatibility with previously queued jobs. */
  PhysicalDeduplicationMigrationApply = 'PhysicalDeduplicationMigrationApply',
  IdenticalFilesCheck = 'IdenticalFilesCheck',
  TagCleanup = 'TagCleanup',
  DescriptionFillerTagCleanup = 'DescriptionFillerTagCleanup',
  AutomaticTagCleanup = 'AutomaticTagCleanup',
  VersionCheck = 'VersionCheck',

  // Frameleaf Cloud, backups, overnight sequences, push & partner sharing
  FrameleafHeartbeat = 'FrameleafHeartbeat',
  FrameleafLicenseRefresh = 'FrameleafLicenseRefresh',
  CloudMlDescriptionBatch = 'CloudMlDescriptionBatch',
  CloudMlLibraryBatch = 'CloudMlLibraryBatch',
  CloudBackupSchedule = 'CloudBackupSchedule',
  BackupSequence = 'BackupSequence',
  OvernightSequence = 'OvernightSequence',
  CloudBackupVerify = 'CloudBackupVerify',
  PushDeliver = 'PushDeliver',
  PushBackupStaleCheck = 'PushBackupStaleCheck',
  PartnerBackfill = 'PartnerBackfill',
  PartnerCopyAsset = 'PartnerCopyAsset',
  PartnerCopyAlbum = 'PartnerCopyAlbum',
  PartnerPropagate = 'PartnerPropagate',
  PartnerRemoveCopies = 'PartnerRemoveCopies',
  SharedSpaceSyncBackfill = 'SharedSpaceSyncBackfill',
  SharedSpaceCopyAsset = 'SharedSpaceCopyAsset',
  SharedSpaceCopyAlbum = 'SharedSpaceCopyAlbum',
  SharedSpaceRemoveCopies = 'SharedSpaceRemoveCopies',

  // OCR, enrichment, video understanding, pets, stacking, smart albums & workflows
  OcrQueueAll = 'OcrQueueAll',
  Ocr = 'Ocr',
  ImageDescriptionQueueAll = 'ImageDescriptionQueueAll',
  ImageDescription = 'ImageDescription',
  VideoMomentCaptions = 'VideoMomentCaptions',
  VideoUnderstandingQueueAll = 'VideoUnderstandingQueueAll',
  VideoUnderstanding = 'VideoUnderstanding',
  VideoUnderstandingRematch = 'VideoUnderstandingRematch',
  NsfwDetectionQueueAll = 'NsfwDetectionQueueAll',
  NsfwDetection = 'NsfwDetection',
  PetRecognitionQueueAll = 'PetRecognitionQueueAll',
  PetRecognition = 'PetRecognition',
  PetRecognitionNearest = 'PetRecognitionNearest',
  AutoStackQueueAll = 'AutoStackQueueAll',
  AutoStack = 'AutoStack',
  SmartAlbumReevaluateAll = 'SmartAlbumReevaluateAll',
  SmartAlbumReevaluate = 'SmartAlbumReevaluate',
  WorkflowAssetTrigger = 'WorkflowAssetTrigger',
  WorkflowEventDispatch = 'WorkflowEventDispatch',
  WorkflowEventTrigger = 'WorkflowEventTrigger',

  // Integrity check jobs (untracked, missing, checksums & report cleanup)
  IntegrityUntrackedFilesQueueAll = 'IntegrityUntrackedFilesQueueAll',
  IntegrityUntrackedFiles = 'IntegrityUntrackedFiles',
  IntegrityUntrackedFilesRefresh = 'IntegrityUntrackedRefresh',
  IntegrityMissingFilesQueueAll = 'IntegrityMissingFilesQueueAll',
  IntegrityMissingFiles = 'IntegrityMissingFiles',
  IntegrityMissingFilesRefresh = 'IntegrityMissingFilesRefresh',
  // Checksum verification & report deletion
  IntegrityChecksumFiles = 'IntegrityChecksumFiles',
  IntegrityChecksumFilesRefresh = 'IntegrityChecksumFilesRefresh',
  IntegrityDeleteReportType = 'IntegrityDeleteReportType',
  IntegrityDeleteReports = 'IntegrityDeleteReports',
}

/** Public job name schema excluding internal or feature-scoped jobs for strict client decoders. */
export const JobNameSchema = z
  .enum(JobName)
  .exclude([
    JobName.UserAccessEnd,
    JobName.AutoStack,
    JobName.AutoStackQueueAll,
    JobName.FaceEyeScore,
    JobName.FaceEyeScoreQueueAll,
    JobName.PhotographyWorkflowRender,
    JobName.PhotographyBulkGallery,
    JobName.PhotographyCampaignSend,
    JobName.DevelopImport,
    JobName.AssetWarmFilmstrip,
    JobName.AssetVideoFingerprintQueueAll,
    JobName.AssetVideoFingerprint,
    JobName.DescriptionFillerTagCleanup,
    JobName.AutomaticTagCleanup,
    JobName.LandmarkInfer,
    JobName.PlaceNameBackfill,
    JobName.ContentCredentialsBackfill,
    JobName.AlbumSuggestionAutoAdd,
    JobName.AlbumSuggestionOutfit,
    JobName.AlbumCleanupScan,
    JobName.PersonReset,
    JobName.AlbumCleanupApply,
    JobName.DateDoctorScan,
    JobName.DateDoctorScanQueueAll,
    JobName.AssetDetectRotation,
    JobName.AssetDetectRotationQueueAll,
    JobName.HolidayMessagePrepare,
    JobName.LocationHistoryImport,
    JobName.LocationFillPropose,
    JobName.LocationFillApply,
    JobName.LocationFillUndo,
    JobName.LockedSeal,
    JobName.LockedUnseal,
    JobName.LockedRewrap,
    JobName.LockedSweep,
    JobName.LegacyClaimRelease,
    JobName.PrintOrderRender,
    JobName.PrintOrderSync,
    JobName.MediaHealthFixAsset,
    JobName.MediaHealthPutBackUpload,
    JobName.WorkflowEventDispatch,
    JobName.WorkflowEventTrigger,
    JobName.LibraryFolderAlbumSync,
    JobName.ScanSplit,
    JobName.VideoUnderstandingQueueAll,
    JobName.VideoUnderstanding,
    JobName.VideoUnderstandingRematch,
    JobName.PartnerRemoveCopies,
    JobName.SharedSpaceSyncBackfill,
    JobName.SharedSpaceCopyAsset,
    JobName.SharedSpaceCopyAlbum,
    JobName.SharedSpaceRemoveCopies,
    JobName.FrameDepthMap,
    'MediaImport',
  ])
  .describe('Job name')
  .meta({ id: 'JobName' });

// ============================================================================
// 9. Durable Media Operations, Studio & Render Workers
// ============================================================================

/** Durable workload categories tracked in the `media_operation` ledger. */
export enum MediaOperationKind {
  // Studio rendering, preview & project portability
  StudioExport = 'studio_export',
  StudioPreview = 'studio_preview',
  StudioReverseConform = 'studio_reverse_conform',
  StudioTranscription = 'studio_transcription',
  SpeechTranscription = 'speech_transcription',
  PlaybackTranscode = 'playback_transcode',
  StudioMovie = 'studio_movie',
  StudioEditorImport = 'studio_editor_import',
  StudioPreviewStream = 'studio_preview_stream',
  Restoration = 'restoration',
  RestorationPreview = 'restoration_preview',
  QuickEdit = 'quick_edit',
  Bulk = 'bulk',
  StudioBundleExport = 'studio_bundle_export',
  StudioBundleImport = 'studio_bundle_import',

  // Library enrichment, care, sync & preservation workflows
  EnrichmentPlan = 'enrichment_plan',
  MediaHealth = 'media_health',
  ICloudSync = 'icloud_sync',
  TakeoutImport = 'takeout_import',
  PhysicalDeduplication = 'physical_deduplication',
  LibraryScan = 'library_scan',
  PreservationExport = 'preservation_export',
  PreservationVerify = 'preservation_verify',
  PreservationReview = 'preservation_review',
  PreservationRestore = 'preservation_restore',
  StudioExportPublish = 'studio_export_publish',

  // Cloud ML batches, cloud backup & buddy backup operations
  CloudDescriptionBatch = 'cloud_description_batch',
  CloudLibraryBatch = 'cloud_library_batch',
  CloudMlJob = 'cloud_ml_job',
  CloudBackup = 'cloud_backup',
  CloudRestore = 'cloud_restore',
  BuddyBackup = 'buddy_backup',
  BuddyRestore = 'buddy_restore',
}

export const MediaOperationKindSchema = z
  .enum(MediaOperationKind)
  .exclude(['SpeechTranscription', 'PlaybackTranscode'])
  .describe('Media operation kind')
  .meta({ id: 'MediaOperationKind' });

/** Persistent state machine statuses for durable media operations. */
export enum MediaOperationStatus {
  Queued = 'queued',
  Preparing = 'preparing',
  Rendering = 'rendering',
  Validating = 'validating',
  Completed = 'completed',
  Cancelling = 'cancelling',
  Cancelled = 'cancelled',
  Failed = 'failed',
  /** Explicitly paused by the owner so workers skip claiming until resumed. */
  Paused = 'paused',
}

export const MediaOperationStatusSchema = defineEnumSchema(
  MediaOperationStatus,
  'MediaOperationStatus',
  'Media operation status',
);

/** Explicit immutable execution target assigned when a media operation is created. */
export enum MediaOperationDestination {
  Local = 'local',
  Lan = 'lan',
  FrameleafCloud = 'frameleaf-cloud',
}

export const MediaOperationDestinationSchema = defineEnumSchema(
  MediaOperationDestination,
  'MediaOperationDestination',
  'Media operation destination',
);

/** Validation status of an individual checkpoint segment within a render operation. */
export enum MediaOperationCheckpointState {
  Pending = 'pending',
  Complete = 'complete',
  Invalid = 'invalid',
}

export const MediaOperationCheckpointStateSchema = defineEnumSchema(
  MediaOperationCheckpointState,
  'MediaOperationCheckpointState',
  'Media operation checkpoint state',
);

/** Server-executed durable bulk actions over frozen asset selections. */
export enum MediaOperationBulkAction {
  // Organization & metadata mutations
  Favorite = 'favorite',
  Unfavorite = 'unfavorite',
  Archive = 'archive',
  Unarchive = 'unarchive',
  AddToAlbum = 'add-to-album',
  RemoveFromAlbum = 'remove-from-album',
  Tag = 'tag',
  Untag = 'untag',
  ChangeDate = 'change-date',
  ChangeDescription = 'change-description',
  ChangeLocation = 'change-location',
  MarkSensitive = 'mark-sensitive',
  UnmarkSensitive = 'unmark-sensitive',

  // Lifecycle, stacking & refresh actions
  Delete = 'delete',
  DeletePermanently = 'delete-permanently',
  Restore = 'restore',
  Stack = 'stack',
  Unstack = 'unstack',
  RefreshThumbnails = 'refresh-thumbnails',
  RefreshMetadata = 'refresh-metadata',
  RefreshEncoded = 'refresh-encoded',
  RefreshFaces = 'refresh-faces',

  // Live Photo, duplicate resolution, Library Care & rules
  RelinkLivePhoto = 'relink-live-photo',
  ResolveDuplicates = 'resolve-duplicates',
  UndoDuplicates = 'undo-duplicates',
  RelinkMissingMedia = 'relink-missing-media',
  RecoverDamagedMedia = 'recover-damaged-media',
  TrashDamagedMedia = 'trash-damaged-media',
  ApplyClassificationRule = 'apply-classification-rule',
}

export const MediaOperationBulkActionSchema = defineEnumSchema(
  MediaOperationBulkAction,
  'MediaOperationBulkAction',
  'Bulk action a durable media operation applies',
);

/** Per-item execution outcomes recorded inside bulk media operations. */
export enum MediaOperationItemStatus {
  Ok = 'ok',
  Skipped = 'skipped',
  Failed = 'failed',
}

export const MediaOperationItemStatusSchema = defineEnumSchema(
  MediaOperationItemStatus,
  'MediaOperationItemStatus',
  'Per-item outcome of a bulk media operation',
);

/** Precision tier requested for revision-bound Studio preview frames. */
export enum StudioPreviewQuality {
  Draft = 'draft',
  Standard = 'standard',
  Full = 'full',
}

export const StudioPreviewQualitySchema = defineEnumSchema(
  StudioPreviewQuality,
  'StudioPreviewQuality',
  'Studio preview quality',
);

/** Storage lifecycle states for cached Studio preview frames. */
export enum StudioPreviewStatus {
  Pending = 'pending',
  Rendering = 'rendering',
  Ready = 'ready',
  Superseded = 'superseded',
  Failed = 'failed',
  Evicted = 'evicted',
}

export const StudioPreviewStatusSchema = defineEnumSchema(
  StudioPreviewStatus,
  'StudioPreviewStatus',
  'Studio preview status',
);

/** Publication pipeline states for Studio export versions. */
export enum StudioExportVersionState {
  Rendering = 'rendering',
  Staged = 'staged',
  Published = 'published',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

export const StudioExportVersionStateSchema = defineEnumSchema(
  StudioExportVersionState,
  'StudioExportVersionState',
  'Studio export version state',
);

/** Visibility scope of a published Studio export artifact. */
export enum StudioExportScope {
  Library = 'library',
  Project = 'project',
}

export const StudioExportScopeSchema = defineEnumSchema(
  StudioExportScope,
  'StudioExportScope',
  'Where a published Studio export lives',
);

/** Cleanup instructions sent to remote workers holding Studio export artifacts. */
export enum StudioExportRemoteReason {
  Cancel = 'cancel',
  Delete = 'delete',
}

export const StudioExportRemoteReasonSchema = defineEnumSchema(
  StudioExportRemoteReason,
  'StudioExportRemoteReason',
  'Why a remote destination is asked to drop Studio export data',
);

/** Enrollment status of an external Studio render worker. */
export enum RenderWorkerStatus {
  Active = 'active',
  Revoked = 'revoked',
}

export const RenderWorkerStatusSchema = defineEnumSchema(
  RenderWorkerStatus,
  'RenderWorkerStatus',
  'Render worker status',
);

/** Audit events emitted during render worker enrollment, admission, and execution. */
export enum RenderWorkerAuditEvent {
  Enrolled = 'enrolled',
  Admitted = 'admitted',
  Refused = 'refused',
  ClaimRefused = 'claim_refused',
  LimitExceeded = 'limit_exceeded',
  Revoked = 'revoked',
  Updated = 'updated',
  DeviceLost = 'device_lost',
}

export const RenderWorkerAuditEventSchema = defineEnumSchema(
  RenderWorkerAuditEvent,
  'RenderWorkerAuditEvent',
  'Render worker audit event',
);

/** Stable rejection reason codes emitted when render worker admission or claims fail. */
export enum RenderWorkerRefusalReason {
  // Credential & session validation
  InvalidCredential = 'invalid_credential',
  WorkerRevoked = 'worker_revoked',
  SessionExpired = 'session_expired',
  ConformanceStale = 'conformance_stale',
  ConformanceReplayed = 'conformance_replayed',
  EngineDigestMismatch = 'engine_digest_mismatch',
  SoftwareRenderer = 'software_renderer',

  // Routing, scope & capacity limits
  DestinationMismatch = 'destination_mismatch',
  WorkerMismatch = 'worker_mismatch',
  ScopeExceeded = 'scope_exceeded',
  WorkerConcurrency = 'worker_concurrency_exceeded',
  UserConcurrency = 'user_concurrency_exceeded',
  GpuMemoryInsufficient = 'gpu_memory_insufficient',
  WallClockExceeded = 'wall_clock_exceeded',
  OutputBytesExceeded = 'output_bytes_exceeded',
  DestinationUnavailable = 'destination_unavailable',
  ManifestIncomplete = 'manifest_incomplete',
  CodecUnsupported = 'codec_unsupported',
}

export const RenderWorkerRefusalReasonSchema = defineEnumSchema(
  RenderWorkerRefusalReason,
  'RenderWorkerRefusalReason',
  'Render worker refusal reason',
);

// ============================================================================
// 10. Machine Learning Routing & Worker Inventory
// ============================================================================

/** Hardware acceleration providers available to local machine-learning containers. */
export enum MachineLearningHardwareAcceleration {
  Auto = 'auto',
  OpenVino = 'openvino',
  Cuda = 'cuda',
}

export const MachineLearningHardwareAccelerationSchema = defineEnumSchema(
  MachineLearningHardwareAcceleration,
  'MachineLearningHardwareAcceleration',
  'Machine learning hardware acceleration backend',
);

/** Network locality class of a configured machine-learning destination. */
export enum MlDestinationKind {
  Local = 'local',
  Lan = 'lan',
  FrameleafCloud = 'frameleaf-cloud',
}

export const MlDestinationKindSchema = defineEnumSchema(
  MlDestinationKind,
  'MlDestinationKind',
  'Kind of machine-learning destination',
);

/** Destination kinds that transmit media outside the operator's local network. */
export const CLOUD_ML_DESTINATION_KINDS: ReadonlySet<MlDestinationKind> = new Set([MlDestinationKind.FrameleafCloud]);

/** Most recent probe health state of a machine-learning destination. */
export enum MlDestinationHealth {
  Healthy = 'healthy',
  Unhealthy = 'unhealthy',
  Unknown = 'unknown',
}

export const MlDestinationHealthSchema = defineEnumSchema(
  MlDestinationHealth,
  'MlDestinationHealth',
  'Last probed health of a machine-learning destination',
);

/** Discrete machine-learning workloads admitted independently per destination. */
export enum MlWorkload {
  Face = 'face',
  Clip = 'clip',
  Ocr = 'ocr',
  Enrichment = 'enrichment',
  RestorationFaithful = 'restoration-faithful',
  RestorationCreative = 'restoration-creative',
  StudioAi = 'studio-ai',
  Upscale = 'upscale',
  Interpolation = 'interpolation',
  StudioRender = 'studio-render',
  PetRecognition = 'pet-recognition',
}

export const MlWorkloadSchema = defineEnumSchema(MlWorkload, 'MlWorkload', 'Machine-learning workload');

/** Ordered execution tiers selectable for library machine-learning processing. */
export enum MlProcessingSource {
  Local = 'local',
  Desktops = 'desktops',
  Cloud = 'cloud',
}

export const MlProcessingSourceSchema = defineEnumSchema(
  MlProcessingSource,
  'MlProcessingSource',
  'Where processing can run',
);

/** Default priority sequence for routing library ML jobs. */
export const DEFAULT_ML_PROCESSING_ORDER: readonly MlProcessingSource[] = [
  MlProcessingSource.Local,
  MlProcessingSource.Desktops,
  MlProcessingSource.Cloud,
];

/** Readiness status displayed for each tier in the ML processing order settings. */
export enum MlProcessingSourceState {
  Ready = 'ready',
  NotAnswering = 'not-answering',
  TurnedOff = 'turned-off',
  NeedsPermission = 'needs-permission',
  NotSetUp = 'not-set-up',
}

export const MlProcessingSourceStateSchema = defineEnumSchema(
  MlProcessingSourceState,
  'MlProcessingSourceState',
  'Whether a place in the processing order can take work now',
);

/** Workloads served by the standard `/predict` machine-learning container. */
export const LIBRARY_ML_WORKLOADS: readonly MlWorkload[] = [
  MlWorkload.Face,
  MlWorkload.Clip,
  MlWorkload.Ocr,
  MlWorkload.Enrichment,
  MlWorkload.PetRecognition,
];

/** Workloads unconditionally eligible on Frameleaf Cloud destinations. */
export const FRAMELEAF_CLOUD_ML_WORKLOADS: readonly MlWorkload[] = [
  MlWorkload.Enrichment,
  MlWorkload.Upscale,
  MlWorkload.RestorationFaithful,
  MlWorkload.RestorationCreative,
  MlWorkload.StudioAi,
  MlWorkload.Interpolation,
];

/** Catalog-pinned library workloads eligible on Frameleaf Cloud when model digests match. */
export const FRAMELEAF_CLOUD_CATALOG_WORKLOADS: readonly MlWorkload[] = [MlWorkload.Clip, MlWorkload.Face];

/** Complete set of workloads that may be enabled on a Frameleaf Cloud destination. */
export const FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS: readonly MlWorkload[] = [
  ...FRAMELEAF_CLOUD_ML_WORKLOADS,
  ...FRAMELEAF_CLOUD_CATALOG_WORKLOADS,
];

/** Workloads reserved for dedicated restoration and frame-interpolation workers. */
export const RESTORATION_ML_WORKLOADS: readonly MlWorkload[] = [
  MlWorkload.RestorationFaithful,
  MlWorkload.RestorationCreative,
  MlWorkload.Interpolation,
];

/** Functional role inferred from the workloads permitted on a worker destination. */
export enum MlWorkerRole {
  LibraryAnalysis = 'library-analysis',
  Restoration = 'restoration',
  Studio = 'studio',
  Mixed = 'mixed',
  Unassigned = 'unassigned',
}

export const MlWorkerRoleSchema = defineEnumSchema(MlWorkerRole, 'MlWorkerRole', 'What a worker is for');

/** Aggregated inventory readiness derived from reachability, model support, and acceleration. */
export enum MlWorkerReadiness {
  Unknown = 'unknown',
  Disabled = 'disabled',
  Unreachable = 'unreachable',
  NotServing = 'not-serving',
  Cpu = 'cpu',
  ModelReady = 'model-ready',
}

export const MlWorkerReadinessSchema = defineEnumSchema(
  MlWorkerReadiness,
  'MlWorkerReadiness',
  'State of one worker in the inventory',
);

/** Compute accelerator tier reported by a worker on its latest probe. */
export enum MlWorkerAcceleration {
  Unknown = 'unknown',
  Cpu = 'cpu',
  Gpu = 'gpu',
}

export const MlWorkerAccelerationSchema = defineEnumSchema(
  MlWorkerAcceleration,
  'MlWorkerAcceleration',
  'Acceleration a worker reported on its last check',
);

/** Registry table backing an entry in the unified worker inventory. */
export enum WorkerInventorySource {
  MlDestination = 'ml-destination',
  RenderWorker = 'render-worker',
}

export const WorkerInventorySourceSchema = defineEnumSchema(
  WorkerInventorySource,
  'WorkerInventorySource',
  'Where an inventory entry comes from',
);

/** Storage posture of a worker's authentication credential (secrets are never returned). */
export enum WorkerCredentialState {
  None = 'none',
  Stored = 'stored',
  Managed = 'managed',
  Enrolled = 'enrolled',
}

export const WorkerCredentialStateSchema = defineEnumSchema(
  WorkerCredentialState,
  'WorkerCredentialState',
  'How a worker credential is held',
);

/** Explicit refusal codes returned when an ML destination rejects a workload admission. */
export enum MlAdmissionRefusal {
  // Destination & routing policy refusals
  DestinationMissing = 'destination-missing',
  DestinationDisabled = 'destination-disabled',
  WorkloadNotRouted = 'workload-not-routed',
  WorkloadNotAllowed = 'workload-not-allowed',
  WorkloadNotServed = 'workload-not-served',
  ConsentMissing = 'consent-missing',
  DisclosurePending = 'disclosure-pending',
  BudgetExceeded = 'budget-exceeded',
  EndpointUnresolved = 'endpoint-unresolved',
  DestinationUnhealthy = 'destination-unhealthy',
  RoleConflict = 'role-conflict',

  // Cloud entitlement, billing & hardware refusals
  CloudUnavailable = 'cloud-unavailable',
  EntitlementMissing = 'entitlement-missing',
  ConsentVersionOutdated = 'consent-version-outdated',
  WalletInsufficient = 'wallet-insufficient',
  QuotaExceeded = 'quota-exceeded',
  ModelMismatch = 'model-mismatch',
  InsufficientMemory = 'insufficient-memory',
  RequestInvalid = 'request-invalid',
}

export const MlAdmissionRefusalSchema = defineEnumSchema(
  MlAdmissionRefusal,
  'MlAdmissionRefusal',
  'Reason a destination refused a workload',
);

// ============================================================================
// 11. Enrichment, Classification, Documents, Pets & Video Understanding
// ============================================================================

/** Provenance of a detected face bounding box. */
export enum SourceType {
  MachineLearning = 'machine-learning',
  Exif = 'exif',
  Manual = 'manual',
}

export const SourceTypeSchema = defineEnumSchema(SourceType, 'SourceType', 'Face detection source type');

/** Filter values for inspecting private image enrichment and review queues. */
export enum ImageEnrichmentFilter {
  Nsfw = 'nsfw',
  NsfwReview = 'nsfw-review',
  NsfwReviewed = 'nsfw-reviewed',
  NsfwOverridden = 'nsfw-overridden',
  ImageDescriptionFailed = 'image-description-failed',
  NsfwDetectionFailed = 'nsfw-detection-failed',
  MissingImageDescription = 'missing-image-description',
  MissingNsfwDetection = 'missing-nsfw-detection',
}

export const ImageEnrichmentFilterSchema = defineEnumSchema(
  ImageEnrichmentFilter,
  'ImageEnrichmentFilter',
  'Filter by private image enrichment state',
);

/** Ordered processing stages executed inside an enrichment plan. */
export enum EnrichmentStage {
  Frames = 'frames',
  LockedCheck = 'locked-check',
  Description = 'description',
  MomentIndex = 'moment-index',
  MomentCaptions = 'moment-captions',
}

export const EnrichmentStageSchema = defineEnumSchema(EnrichmentStage, 'EnrichmentStage', 'Enrichment plan stage');

/** Per-asset or per-stage status inside an enrichment plan. */
export enum EnrichmentItemState {
  Queued = 'queued',
  Running = 'running',
  Skipped = 'skipped',
  Failed = 'failed',
  Completed = 'completed',
  Cancelled = 'cancelled',
}

export const EnrichmentItemStateSchema = defineEnumSchema(
  EnrichmentItemState,
  'EnrichmentItemState',
  'Enrichment plan item state',
);

/** Provenance of a timestamped video moment entry. */
export enum VideoMomentSource {
  Generated = 'generated',
  Manual = 'manual',
}

export const VideoMomentSourceSchema = defineEnumSchema(VideoMomentSource, 'VideoMomentSource', 'Video moment source');

/** Reasons a generated enrichment artifact is marked stale. */
export enum EnrichmentStaleReason {
  SourceChanged = 'source-changed',
  IdentityChanged = 'identity-changed',
  ConfigChanged = 'config-changed',
}

export const EnrichmentStaleReasonSchema = defineEnumSchema(
  EnrichmentStaleReason,
  'EnrichmentStaleReason',
  'Why a generated result is out of date',
);

/** Sample execution outcome for enrichment dry-run previews. */
export enum EnrichmentPreviewStatus {
  Success = 'success',
  Failed = 'failed',
  Skipped = 'skipped',
}

export const EnrichmentPreviewStatusSchema = defineEnumSchema(
  EnrichmentPreviewStatus,
  'EnrichmentPreviewStatus',
  'Enrichment preview sample status',
);

/** Freshness of reusable video frames indexed for moment search. */
export enum VideoMomentIndexState {
  None = 'none',
  Ready = 'ready',
  Stale = 'stale',
}

export const VideoMomentIndexStateSchema = defineEnumSchema(
  VideoMomentIndexState,
  'VideoMomentIndexState',
  'Whether the video has current reusable frames',
);

/** Modality that produced a video moment search match. */
export enum VideoMomentMatch {
  Visual = 'visual',
  Caption = 'caption',
  Transcript = 'transcript',
}

export const VideoMomentMatchSchema = defineEnumSchema(
  VideoMomentMatch,
  'VideoMomentMatch',
  'What a moment search hit matched on',
);

/** Progress state of Frameleaf's people and chapter video understanding pipeline. */
export enum VideoUnderstandingState {
  Waiting = 'waiting',
  Reading = 'reading',
  Ready = 'ready',
  Short = 'short',
  Failed = 'failed',
}

export const VideoUnderstandingStateSchema = defineEnumSchema(
  VideoUnderstandingState,
  'VideoUnderstandingState',
  'How far Frameleaf has read the video',
);

/** Action taken when an asset satisfies an automated classification rule. */
export enum ClassificationRuleAction {
  Review = 'review',
  Tag = 'tag',
}

export const ClassificationRuleActionSchema = defineEnumSchema(
  ClassificationRuleAction,
  'ClassificationRuleAction',
  'What a classification rule does with a match',
);

/** Asset media subset evaluated by a classification rule. */
export enum ClassificationMediaType {
  Any = 'any',
  Photo = 'photo',
  Video = 'video',
}

export const ClassificationMediaTypeSchema = defineEnumSchema(
  ClassificationMediaType,
  'ClassificationMediaType',
  'Which media a classification rule considers',
);

/** Durable review disposition for an asset matched by a classification rule. */
export enum ClassificationMatchDecision {
  Matched = 'matched',
  Suggested = 'suggested',
  Accepted = 'accepted',
  Rejected = 'rejected',
}

export const ClassificationMatchDecisionSchema = defineEnumSchema(
  ClassificationMatchDecision,
  'ClassificationMatchDecision',
  'What became of an asset a classification rule matched',
);

/** Owner correction operations layered over OCR document output. */
export enum DocumentEditAction {
  Confirm = 'confirm',
  Correct = 'correct',
  Dismiss = 'dismiss',
}

export const DocumentEditActionSchema = defineEnumSchema(
  DocumentEditAction,
  'DocumentEditAction',
  'What the owner decided about recognized text',
);

/** Structured field categories extracted as suggestions from OCR text. */
export enum DocumentField {
  Date = 'date',
  Total = 'total',
  Reference = 'reference',
  Email = 'email',
  Phone = 'phone',
}

export const DocumentFieldSchema = defineEnumSchema(
  DocumentField,
  'DocumentField',
  'A value suggested from recognized text',
);

/** Effective source status of a rendered OCR line after owner edits. */
export enum DocumentLineStatus {
  Recognized = 'recognized',
  Corrected = 'corrected',
  Dismissed = 'dismissed',
  Kept = 'kept',
}

export const DocumentLineStatusSchema = defineEnumSchema(
  DocumentLineStatus,
  'DocumentLineStatus',
  'Where the text of a document line comes from',
);

/** Review state of an extracted document field value. */
export enum DocumentFieldStatus {
  Suggested = 'suggested',
  Confirmed = 'confirmed',
  Corrected = 'corrected',
  Dismissed = 'dismissed',
}

export const DocumentFieldStatusSchema = defineEnumSchema(
  DocumentFieldStatus,
  'DocumentFieldStatus',
  'Whether a document field is a suggestion or the owner decided it',
);

/** Owner-assigned species taxonomy for named pets. */
export enum PetSpecies {
  Cat = 'cat',
  Dog = 'dog',
  Bird = 'bird',
  Rabbit = 'rabbit',
  Horse = 'horse',
  Reptile = 'reptile',
  Fish = 'fish',
  SmallMammal = 'small_mammal',
  Other = 'other',
}

export const PetSpeciesSchema = defineEnumSchema(PetSpecies, 'PetSpecies', 'Pet species');

/** Durable owner confirmation or rejection state for a pet appearing in an asset. */
export enum PetObservationState {
  Confirmed = 'confirmed',
  Rejected = 'rejected',
}

export const PetObservationStateSchema = defineEnumSchema(
  PetObservationState,
  'PetObservationState',
  'Pet observation state',
);

/** Workflow through which a durable pet observation was recorded. */
export enum PetObservationSource {
  Manual = 'manual',
  Review = 'review',
}

export const PetObservationSourceSchema = defineEnumSchema(
  PetObservationSource,
  'PetObservationSource',
  'How a pet observation was recorded',
);

/** Execution status of an owner's library-wide pet recognition run. */
export enum PetRecognitionRunStatus {
  Queued = 'queued',
  Running = 'running',
  Completed = 'completed',
  Cancelled = 'cancelled',
  Failed = 'failed',
}

export const PetRecognitionRunStatusSchema = defineEnumSchema(
  PetRecognitionRunStatus,
  'PetRecognitionRunStatus',
  'State of a pet recognition run',
);

/** Feature-gate and ML-admission reasons explaining why pet recognition cannot run. */
export enum PetRecognitionUnavailableReason {
  // Feature flags & destination readiness
  MachineLearningDisabled = 'machine-learning-disabled',
  SmartSearchDisabled = 'smart-search-disabled',
  DestinationMissing = 'destination-missing',
  DestinationDisabled = 'destination-disabled',
  WorkloadNotRouted = 'workload-not-routed',
  WorkloadNotAllowed = 'workload-not-allowed',
  WorkloadNotServed = 'workload-not-served',
  ConsentMissing = 'consent-missing',
  BudgetExceeded = 'budget-exceeded',
  EndpointUnresolved = 'endpoint-unresolved',
  DestinationUnhealthy = 'destination-unhealthy',
  RoleConflict = 'role-conflict',
  InsufficientMemory = 'insufficient-memory',

  // Cloud gateway & entitlement refusals
  CloudUnavailable = 'cloud-unavailable',
  EntitlementMissing = 'entitlement-missing',
  ConsentVersionOutdated = 'consent-version-outdated',
  WalletInsufficient = 'wallet-insufficient',
  QuotaExceeded = 'quota-exceeded',
  ModelMismatch = 'model-mismatch',
  RequestInvalid = 'request-invalid',
}

export const PetRecognitionUnavailableReasonSchema = defineEnumSchema(
  PetRecognitionUnavailableReason,
  'PetRecognitionUnavailableReason',
  'Why pet recognition is unavailable',
);

// ============================================================================
// 12. Duplicates, Integrity & Media Health
// ============================================================================

/** Owner resolution strategy applied to a duplicate asset group. */
export enum DuplicateDecisionKind {
  Keepers = 'keepers',
  KeepAll = 'keep-all',
  Stack = 'stack',
  TrashAll = 'trash-all',
}

export const DuplicateDecisionKindSchema = defineEnumSchema(
  DuplicateDecisionKind,
  'DuplicateDecisionKind',
  'What the owner decided for a duplicate group',
);

/** Classification distinguishing exact/near duplicate copies from rapid burst sequences. */
export enum DuplicateGroupKind {
  Duplicates = 'duplicates',
  Burst = 'burst',
}

export const DuplicateGroupKindSchema = defineEnumSchema(
  DuplicateGroupKind,
  'DuplicateGroupKind',
  'Whether a duplicate group holds copies of one photo or frames of a burst',
);

/** Session-level reasons preventing immediate resolution of a duplicate group. */
export enum DuplicateGroupBlock {
  HiddenMembers = 'hidden-members',
  OtherOwner = 'other-owner',
}

export const DuplicateGroupBlockSchema = defineEnumSchema(
  DuplicateGroupBlock,
  'DuplicateGroupBlock',
  'Why a duplicate group cannot be decided from this session',
);

/** Quality heuristics surfaced to explain automatic keeper suggestions. */
export enum DuplicateQualityReason {
  OriginalFormat = 'original-format',
  LargestFile = 'largest-file',
  HighestResolution = 'highest-resolution',
  MostMetadata = 'most-metadata',
  CompressedCopy = 'compressed-copy',
  LowerResolution = 'lower-resolution',
}

export const DuplicateQualityReasonSchema = defineEnumSchema(
  DuplicateQualityReason,
  'DuplicateQualityReason',
  'Evidence behind a duplicate keeper suggestion',
);

/** @deprecated Retained for deprecated physical deduplication endpoints. */
export enum PhysicalDeduplicationDecision {
  Share = 'share',
  Skip = 'skip',
}

export const PhysicalDeduplicationDecisionSchema = defineEnumSchema(
  PhysicalDeduplicationDecision,
  'PhysicalDeduplicationDecision',
  'Physical deduplication plan decision for a duplicate copy',
);

/** Reasons a candidate copy was skipped during physical deduplication planning. */
export enum PhysicalDeduplicationSkipReason {
  ExternalLibrary = 'external-library',
  MissingSize = 'missing-size',
  NoRetainedMatch = 'no-retained-match',
  AlreadyShared = 'already-shared',
  RetainedFileMissing = 'retained-file-missing',
}

export const PhysicalDeduplicationSkipReasonSchema = defineEnumSchema(
  PhysicalDeduplicationSkipReason,
  'PhysicalDeduplicationSkipReason',
  'Why a duplicate copy is skipped by the physical deduplication plan',
);

/** Execution mode of a historical physical deduplication plan. */
export enum PhysicalDeduplicationPlanMode {
  DryRun = 'dry-run',
  Apply = 'apply',
}

export const PhysicalDeduplicationPlanModeSchema = defineEnumSchema(
  PhysicalDeduplicationPlanMode,
  'PhysicalDeduplicationPlanMode',
  'Whether the physical deduplication plan was a preview or an applied run',
);

/** Storage file integrity discrepancy categories. */
export enum IntegrityReport {
  UntrackedFile = 'untracked_file',
  MissingFile = 'missing_file',
  ChecksumFail = 'checksum_mismatch',
}

export const IntegrityReportSchema = defineEnumSchema(IntegrityReport, 'IntegrityReport', 'Integrity report type');

/** Top-level defect categories tracked by Library Care media health scans. */
export enum MediaHealthCategory {
  Missing = 'missing',
  Corrupt = 'corrupt',
}

export const MediaHealthCategorySchema = defineEnumSchema(
  MediaHealthCategory,
  'MediaHealthCategory',
  'Media health category',
);

/** Severity ratings attached to media health findings. */
export enum MediaHealthSeverity {
  Info = 'info',
  Warning = 'warning',
  Critical = 'critical',
}

export const MediaHealthSeveritySchema = defineEnumSchema(
  MediaHealthSeverity,
  'MediaHealthSeverity',
  'Media health severity',
);

/** Investigation and recovery states for a tracked media health finding. */
export enum MediaHealthStatus {
  // Missing-file states
  Found = 'found',
  Missing = 'missing',
  Candidate = 'candidate',
  Relinked = 'relinked',
  Dismissed = 'dismissed',
  Resolved = 'resolved',
  // Corruption & disposal states
  UnsupportedRaw = 'unsupported_raw',
  CorruptSuspect = 'corrupt_suspect',
  CorruptConfirmed = 'corrupt_confirmed',
  TrashQueued = 'trash_queued',
  Trashed = 'trashed',
  DeleteQueued = 'delete_queued',
  Deleted = 'deleted',
}

export const MediaHealthStatusSchema = defineEnumSchema(MediaHealthStatus, 'MediaHealthStatus', 'Media health status');

// ============================================================================
// 13. Memories, Sharing, Notifications, Mail & Push
// ============================================================================

/** Curated memory collection generators. */
export enum MemoryType {
  /** Photos captured on the same calendar day in prior years. */
  OnThisDay = 'on_this_day',
  /** Multi-day trips and occasions grouped by local capture time and location. */
  EventStory = 'event_story',
  /** Calendar-year retrospective across the owner's library. */
  YearInReview = 'year_in_review',
  /** Monthly highlight featuring a confirmed named pet. */
  PetStory = 'pet_story',
  /** Birthday highlight based on a person's recorded birth date. */
  Birthday = 'birthday',
  /** Annual recap centered on a named person or pet. */
  PersonRecap = 'person_recap',
}

export const MemoryTypeSchema = defineEnumSchema(MemoryType, 'MemoryType', 'Memory type');

/** Target dimension excluded by a memories "show less" rule. */
export enum MemoryShowLessKind {
  Person = 'person',
  Pet = 'pet',
  Date = 'date',
  Type = 'type',
}

export const MemoryShowLessKindSchema = defineEnumSchema(
  MemoryShowLessKind,
  'MemoryShowLessKind',
  'What a memories show-less rule names',
);

/** Execution status of a private memory archive or highlight export. */
export enum MemoryExportStatus {
  Pending = 'pending',
  Running = 'running',
  Ready = 'ready',
  Failed = 'failed',
  Cancelling = 'cancelling',
  Cancelled = 'cancelled',
}

export const MemoryExportStatusSchema = defineEnumSchema(
  MemoryExportStatus,
  'MemoryExportStatus',
  'Memory export status',
);

/** Output packaging format for memory exports. */
export enum MemoryExportFormat {
  Archive = 'archive',
  Highlight = 'highlight',
}

export const MemoryExportFormatSchema = defineEnumSchema(
  MemoryExportFormat,
  'MemoryExportFormat',
  'Memory export format',
);

/** Audio track behavior for rendered memory highlight videos. */
export enum MemoryHighlightAudio {
  Original = 'original',
  Silent = 'silent',
}

export const MemoryHighlightAudioSchema = defineEnumSchema(
  MemoryHighlightAudio,
  'MemoryHighlightAudio',
  'Sound of a memory highlight video',
);

/** Durable activity feed event types stored per shared space. */
export enum SharedSpaceEventType {
  // Content & linking events
  AssetsAdded = 'AssetsAdded',
  AssetsRemoved = 'AssetsRemoved',
  AlbumLinked = 'AlbumLinked',
  AlbumUnlinked = 'AlbumUnlinked',
  PersonLinked = 'PersonLinked',
  PersonUnlinked = 'PersonUnlinked',

  // Membership & social interaction events
  MemberJoined = 'MemberJoined',
  MemberLeft = 'MemberLeft',
  MemberRemoved = 'MemberRemoved',
  MemberRoleChanged = 'MemberRoleChanged',
  Comment = 'Comment',
  Reply = 'Reply',
  Like = 'Like',
}

export const SharedSpaceEventTypeSchema = defineEnumSchema(
  SharedSpaceEventType,
  'SharedSpaceEventType',
  'Shared space event type',
);

/** Visual severity levels for in-app notifications. */
export enum NotificationLevel {
  Success = 'success',
  Error = 'error',
  Warning = 'warning',
  Info = 'info',
}

export const NotificationLevelSchema = defineEnumSchema(NotificationLevel, 'NotificationLevel', 'Notification level');

/** Categories of persisted in-app notifications. */
export enum NotificationType {
  // Operational & system alerts
  JobFailed = 'JobFailed',
  BackupFailed = 'BackupFailed',
  SystemMessage = 'SystemMessage',
  // Collaborative & social notifications
  AlbumInvite = 'AlbumInvite',
  AlbumUpdate = 'AlbumUpdate',
  ItemShare = 'ItemShare',
  ClusterGroupRequest = 'ClusterGroupRequest',
  SharedSpaceMention = 'SharedSpaceMention',
  SharedSpaceReply = 'SharedSpaceReply',
  Custom = 'Custom',
}

export const NotificationTypeSchema = defineEnumSchema(NotificationType, 'NotificationType', 'Notification type');

/** Outbound email transport backends supported by Frameleaf. */
export enum MailTransportType {
  Smtp = 'smtp',
  Gmail = 'gmail',
  Microsoft = 'microsoft',
}

export const MailTransportTypeSchema = defineEnumSchema(
  MailTransportType,
  'MailTransportType',
  'How this server sends email: a mail server entered by hand, Gmail or Microsoft',
);

/** OAuth mail providers supporting one-click administrator sign-in. */
export enum MailSignInProvider {
  Gmail = 'gmail',
  Microsoft = 'microsoft',
}

export const MailSignInProviderSchema = defineEnumSchema(
  MailSignInProvider,
  'MailSignInProvider',
  'A mail provider connected by signing in',
);

/** Health state of an OAuth-connected outbound mail account. */
export enum MailConnectionStatus {
  Connected = 'connected',
  NeedsSignIn = 'needs-sign-in',
}

export const MailConnectionStatusSchema = defineEnumSchema(
  MailConnectionStatus,
  'MailConnectionStatus',
  'Whether the connected mail account can still send',
);

/** Precondition failure codes when one-click mail sign-in is unavailable. */
export enum MailSignInUnavailableReason {
  NotConfigured = 'not-configured',
  NotLinked = 'not-linked',
  CloudUnreachable = 'cloud-unreachable',
}

export const MailSignInUnavailableReasonSchema = defineEnumSchema(
  MailSignInUnavailableReason,
  'MailSignInUnavailableReason',
  'Why one-click mail sign-in is not offered on this server',
);

/** Progress state of an administrator's in-flight mail OAuth authorization. */
export enum MailSignInState {
  None = 'none',
  Pending = 'pending',
  Connected = 'connected',
  Denied = 'denied',
  Expired = 'expired',
}

export const MailSignInStateSchema = defineEnumSchema(
  MailSignInState,
  'MailSignInState',
  'Where a mail sign-in an administrator started stands',
);

/** Mobile push delivery platforms registered by Frameleaf clients. */
export enum PushPlatform {
  Ios = 'ios',
  Android = 'android',
}

export const PushPlatformSchema = defineEnumSchema(
  PushPlatform,
  'PushPlatform',
  'The push service a device receives notifications through',
);

/** Notification event families delivered over encrypted push channels. */
export enum PushEventType {
  BackupNeedsAttention = 'backup-needs-attention',
  BackupStale = 'backup-stale',
  CloudBackupActivation = 'cloud-backup-activation',
  SharedActivity = 'shared-activity',
  Memories = 'memories',
  RenderFinished = 'render-finished',
  RenderProgress = 'render-progress',
  AccessChanged = 'access-changed',
}

export const PushEventTypeSchema = defineEnumSchema(
  PushEventType,
  'PushEventType',
  'An event this server delivers as a push notification',
);

/** Reasons mobile push delivery is currently unavailable on this server. */
export enum PushUnavailableReason {
  NotConfigured = 'not-configured',
  NotLinked = 'not-linked',
  CloneSuspected = 'clone-suspected',
}

export const PushUnavailableReasonSchema = defineEnumSchema(
  PushUnavailableReason,
  'PushUnavailableReason',
  'Why push notifications are unavailable on this server',
);

// ============================================================================
// 14. Synchronization, Workflows & Analytics
// ============================================================================

/** Subscription channels requested by clients opening a delta sync stream. */
export enum SyncRequestType {
  // Access, curation & collaborative spaces
  AlbumAssetAccessV1 = 'AlbumAssetAccessV1',
  PartnerAssetAccessV1 = 'PartnerAssetAccessV1',
  PinnedCollectionEventsV1 = 'PinnedCollectionEventsV1',
  AssetTrashStatesV1 = 'AssetTrashStatesV1',
  DuplicateGroupsV1 = 'DuplicateGroupsV1',
  SharedSpacesV1 = 'SharedSpacesV1',
  SharedSpaceMembersV1 = 'SharedSpaceMembersV1',
  SharedSpaceAlbumsV1 = 'SharedSpaceAlbumsV1',
  SharedSpacePeopleV1 = 'SharedSpacePeopleV1',
  PetsV1 = 'PetsV1',
  PetObservationsV1 = 'PetObservationsV1',

  // Tags & albums
  TagsV1 = 'TagsV1',
  AssetTagsV1 = 'AssetTagsV1',
  AlbumsV1 = 'AlbumsV1',
  AlbumsV2 = 'AlbumsV2',
  AlbumsV3 = 'AlbumsV3',
  AlbumUsersV1 = 'AlbumUsersV1',
  AlbumToAssetsV1 = 'AlbumToAssetsV1',
  /** @deprecated */
  AlbumAssetsV1 = 'AlbumAssetsV1',
  AlbumAssetsV2 = 'AlbumAssetsV2',
  AlbumAssetExifsV1 = 'AlbumAssetExifsV1',

  // Assets, metadata, users & memories
  /** @deprecated */
  AssetsV1 = 'AssetsV1',
  AssetsV2 = 'AssetsV2',
  AssetsV3 = 'AssetsV3',
  AssetExifsV1 = 'AssetExifsV1',
  AssetEditsV1 = 'AssetEditsV1',
  AssetMetadataV1 = 'AssetMetadataV1',
  AssetOcrV1 = 'AssetOcrV1',
  AssetSmartSearchV1 = 'AssetSmartSearchV1',
  AuthUsersV1 = 'AuthUsersV1',
  AuthUsersV2 = 'AuthUsersV2',
  MemoriesV1 = 'MemoriesV1',
  MemoryToAssetsV1 = 'MemoryToAssetsV1',

  // Partners
  PartnersV1 = 'PartnersV1',
  /** @deprecated */
  PartnerAssetsV1 = 'PartnerAssetsV1',
  PartnerAssetsV2 = 'PartnerAssetsV2',
  PartnerAssetExifsV1 = 'PartnerAssetExifsV1',
  PartnerStacksV1 = 'PartnerStacksV1',

  // Stacks, directory users & people
  StacksV1 = 'StacksV1',
  UsersV1 = 'UsersV1',
  PeopleV1 = 'PeopleV1',

  // Faces & user-scoped metadata
  /** @deprecated */
  AssetFacesV1 = 'AssetFacesV1',
  /** @deprecated */
  AssetFacesV2 = 'AssetFacesV2',
  AssetFacesV3 = 'AssetFacesV3',
  UserMetadataV1 = 'UserMetadataV1',
  PinnedCollectionsV1 = 'PinnedCollectionsV1',
  AlbumSourceLinksV1 = 'AlbumSourceLinksV1',
}

export const SyncRequestTypeSchema = defineEnumSchema(SyncRequestType, 'SyncRequestType', 'Sync request type');

/** Typed event frames emitted over the delta synchronization stream. */
export enum SyncEntityType {
  // Access, curation, spaces, pets & tags
  AlbumAssetAccessV1 = 'AlbumAssetAccessV1',
  AlbumAssetAccessDeleteV1 = 'AlbumAssetAccessDeleteV1',
  PartnerAssetAccessV1 = 'PartnerAssetAccessV1',
  PartnerAssetAccessDeleteV1 = 'PartnerAssetAccessDeleteV1',
  PinnedCollectionV1 = 'PinnedCollectionV1',
  PinnedCollectionDeleteV1 = 'PinnedCollectionDeleteV1',
  AssetTrashStateV1 = 'AssetTrashStateV1',
  AssetTrashStateDeleteV1 = 'AssetTrashStateDeleteV1',
  DuplicateGroupV1 = 'DuplicateGroupV1',
  DuplicateGroupDeleteV1 = 'DuplicateGroupDeleteV1',
  SharedSpaceV1 = 'SharedSpaceV1',
  SharedSpaceDeleteV1 = 'SharedSpaceDeleteV1',
  SharedSpaceMemberV1 = 'SharedSpaceMemberV1',
  SharedSpaceMemberDeleteV1 = 'SharedSpaceMemberDeleteV1',
  SharedSpaceAlbumV1 = 'SharedSpaceAlbumV1',
  SharedSpaceAlbumDeleteV1 = 'SharedSpaceAlbumDeleteV1',
  SharedSpacePersonV1 = 'SharedSpacePersonV1',
  SharedSpacePersonDeleteV1 = 'SharedSpacePersonDeleteV1',
  PetV1 = 'PetV1',
  PetDeleteV1 = 'PetDeleteV1',
  AlbumSourceLinkV1 = 'AlbumSourceLinkV1',
  AlbumSourceLinkDeleteV1 = 'AlbumSourceLinkDeleteV1',
  PetObservationV1 = 'PetObservationV1',
  PetObservationDeleteV1 = 'PetObservationDeleteV1',
  TagV1 = 'TagV1',
  TagDeleteV1 = 'TagDeleteV1',
  AssetTagV1 = 'AssetTagV1',
  AssetTagDeleteV1 = 'AssetTagDeleteV1',

  // Authenticated & directory users
  AuthUserV1 = 'AuthUserV1',
  AuthUserV2 = 'AuthUserV2',
  UserV1 = 'UserV1',
  UserDeleteV1 = 'UserDeleteV1',

  // Assets, EXIF, edits, metadata & OCR
  /** @deprecated */
  AssetV1 = 'AssetV1',
  AssetV2 = 'AssetV2',
  AssetV3 = 'AssetV3',
  AssetBootstrapV1 = 'AssetBootstrapV1',
  AssetDeleteV2 = 'AssetDeleteV2',
  AssetDeleteV1 = 'AssetDeleteV1',
  AssetExifV1 = 'AssetExifV1',
  AssetEditV1 = 'AssetEditV1',
  AssetEditDeleteV1 = 'AssetEditDeleteV1',
  AssetMetadataV1 = 'AssetMetadataV1',
  AssetMetadataDeleteV1 = 'AssetMetadataDeleteV1',
  AssetOcrV1 = 'AssetOcrV1',
  AssetOcrDeleteV1 = 'AssetOcrDeleteV1',
  AssetSmartSearchV1 = 'AssetSmartSearchV1',

  // Partners
  PartnerV1 = 'PartnerV1',
  PartnerDeleteV1 = 'PartnerDeleteV1',
  // Partner assets & backfill
  /** @deprecated */
  PartnerAssetV1 = 'PartnerAssetV1',
  PartnerAssetV2 = 'PartnerAssetV2',
  /** @deprecated */
  PartnerAssetBackfillV1 = 'PartnerAssetBackfillV1',
  PartnerAssetBackfillV2 = 'PartnerAssetBackfillV2',
  PartnerAssetDeleteV1 = 'PartnerAssetDeleteV1',
  // Partner EXIF & stacks
  PartnerAssetExifV1 = 'PartnerAssetExifV1',
  PartnerAssetExifBackfillV1 = 'PartnerAssetExifBackfillV1',
  PartnerStackBackfillV1 = 'PartnerStackBackfillV1',
  PartnerStackDeleteV1 = 'PartnerStackDeleteV1',
  PartnerStackV1 = 'PartnerStackV1',

  // Albums
  AlbumV1 = 'AlbumV1',
  AlbumV2 = 'AlbumV2',
  AlbumV3 = 'AlbumV3',
  AlbumBootstrapV1 = 'AlbumBootstrapV1',
  AlbumDeleteV2 = 'AlbumDeleteV2',
  AlbumDeleteV1 = 'AlbumDeleteV1',
  // Album users
  AlbumUserV1 = 'AlbumUserV1',
  AlbumUserBackfillV1 = 'AlbumUserBackfillV1',
  AlbumUserDeleteV1 = 'AlbumUserDeleteV1',
  // Album assets (create, update & backfill)
  /** @deprecated */
  AlbumAssetCreateV1 = 'AlbumAssetCreateV1',
  AlbumAssetCreateV2 = 'AlbumAssetCreateV2',
  /** @deprecated */
  AlbumAssetUpdateV1 = 'AlbumAssetUpdateV1',
  AlbumAssetUpdateV2 = 'AlbumAssetUpdateV2',
  /** @deprecated */
  AlbumAssetBackfillV1 = 'AlbumAssetBackfillV1',
  AlbumAssetBackfillV2 = 'AlbumAssetBackfillV2',
  // Album asset EXIF & membership edges
  AlbumAssetExifCreateV1 = 'AlbumAssetExifCreateV1',
  AlbumAssetExifUpdateV1 = 'AlbumAssetExifUpdateV1',
  AlbumAssetExifBackfillV1 = 'AlbumAssetExifBackfillV1',
  AlbumToAssetV1 = 'AlbumToAssetV1',
  AlbumToAssetDeleteV1 = 'AlbumToAssetDeleteV1',
  AlbumToAssetBackfillV1 = 'AlbumToAssetBackfillV1',

  // Memories & stacks
  MemoryV1 = 'MemoryV1',
  MemoryDeleteV1 = 'MemoryDeleteV1',
  MemoryToAssetV1 = 'MemoryToAssetV1',
  MemoryToAssetDeleteV1 = 'MemoryToAssetDeleteV1',
  StackV1 = 'StackV1',
  StackDeleteV1 = 'StackDeleteV1',
  // People & faces
  PersonV1 = 'PersonV1',
  PersonDeleteV1 = 'PersonDeleteV1',
  /** @deprecated */
  AssetFaceV1 = 'AssetFaceV1',
  /** @deprecated */
  AssetFaceV2 = 'AssetFaceV2',
  AssetFaceV3 = 'AssetFaceV3',
  AssetFaceDeleteV1 = 'AssetFaceDeleteV1',
  // User metadata & stream control frames
  UserMetadataV1 = 'UserMetadataV1',
  PinnedCollectionsV1 = 'PinnedCollectionsV1',
  UserMetadataDeleteV1 = 'UserMetadataDeleteV1',
  SyncAckV1 = 'SyncAckV1',
  SyncResetV1 = 'SyncResetV1',
  SyncCompleteV1 = 'SyncCompleteV1',
}

export const SyncEntityTypeSchema = defineEnumSchema(SyncEntityType, 'SyncEntityType', 'Sync entity type');

/** Published workflow trigger schema keeping newer event triggers in string discovery endpoints. */
export const WorkflowTriggerSchema = z
  .enum(WorkflowTrigger)
  .exclude([...FRAMELEAF_EVENT_TRIGGERS, ...NEWER_PHOTO_TRIGGERS])
  .describe('Plugin trigger type')
  .meta({ id: 'WorkflowTrigger' });

/** Closed trigger subset retained for compatibility with earlier discovery clients. */
export const LegacyWorkflowTriggerSchema = z.enum([
  WorkflowTrigger.AssetCreate,
  WorkflowTrigger.AssetMetadataExtraction,
  WorkflowTrigger.AssetTagged,
]);

/** Supported automation workflow execution contracts. */
export enum WorkflowType {
  AssetV1 = 'AssetV1',
  EventV1 = 'EventV1',
}

/** Public workflow type schema exposing asset workflows while event workflows advertise via discovery. */
export const WorkflowTypeSchema = z
  .enum(WorkflowType)
  .exclude([WorkflowType.EventV1])
  .describe('Workflow type')
  .meta({ id: 'WorkflowType' });

/** Complete workflow type schema accepted inside plugin manifests. */
export const PluginManifestWorkflowTypeSchema = z.enum(WorkflowType);

/** Terminal outcomes recorded for a workflow execution run. */
export enum WorkflowResult {
  Completed = 'completed',
  Halted = 'halted',
  Error = 'error',
}

export const WorkflowResultSchema = defineEnumSchema(WorkflowResult, 'WorkflowResult', 'Workflow run result');

/** Validation issue codes preventing a stored workflow definition from running. */
export enum WorkflowIssueCode {
  TriggerUnavailable = 'trigger_unavailable',
  MethodUnavailable = 'method_unavailable',
  MethodIncompatible = 'method_incompatible',
  ConfigInvalid = 'config_invalid',
}

export const WorkflowIssueCodeSchema = defineEnumSchema(
  WorkflowIssueCode,
  'WorkflowIssueCode',
  'Why a workflow definition cannot run',
);

/** Failure classifications recorded on unsuccessful workflow runs. */
export enum WorkflowRunErrorCode {
  Unsupported = 'unsupported',
  StepFailed = 'step_failed',
}

export const WorkflowRunErrorCodeSchema = defineEnumSchema(
  WorkflowRunErrorCode,
  'WorkflowRunErrorCode',
  'Why a workflow run failed',
);

/** Approved local analytics time-series identifiers. */
export enum AnalyticsSeriesId {
  // Library inventory & footprint
  LibraryItems = 'library.items',
  LibraryPhotos = 'library.photos',
  LibraryVideos = 'library.videos',
  LibraryLogicalBytes = 'library.logicalBytes',
  LibraryPhysicalBytes = 'library.physicalBytes',

  // Host storage volumes & derivatives
  HostVolumeUsedBytes = 'host.volumeUsedBytes',
  HostCapacityBytes = 'host.capacityBytes',
  HostThumbnailBytes = 'host.thumbnailBytes',
  HostEncodedVideoBytes = 'host.encodedVideoBytes',
  HostThumbnailOtherDiskBytes = 'host.thumbnailOtherDiskBytes',
  HostEncodedVideoOtherDiskBytes = 'host.encodedVideoOtherDiskBytes',

  // Ingest activity & processing volume
  Arrivals = 'library.arrivals',
  Captures = 'library.captures',
  ProcessingCompleted = 'processing.completed',
  ProcessingFailed = 'processing.failed',
  ProcessingEstimatedCost = 'processing.estimatedCostUsd',
}

export const AnalyticsSeriesIdSchema = defineEnumSchema(
  AnalyticsSeriesId,
  'AnalyticsSeriesId',
  'Approved analytics series',
);

/** Retention resolution for persisted analytics collector samples. */
export enum AnalyticsSampleGrain {
  Day = 'day',
  Week = 'week',
}

/** Query windows supported on analytics report endpoints. */
export enum AnalyticsRange {
  NinetyDays = '90days',
  Year = 'year',
}

export const AnalyticsRangeSchema = defineEnumSchema(AnalyticsRange, 'AnalyticsRange', 'Analytics date range');

/** Entity granularity selectable when querying analytics. */
export enum AnalyticsScopeKind {
  Host = 'host',
  Account = 'account',
  Library = 'library',
}

export const AnalyticsScopeKindSchema = defineEnumSchema(
  AnalyticsScopeKind,
  'AnalyticsScopeKind',
  'Analytics scope kind',
);

/** Measurement units associated with analytics series. */
export enum AnalyticsUnit {
  Items = 'items',
  Bytes = 'bytes',
  Attempts = 'attempts',
  Usd = 'usd',
}

export const AnalyticsUnitSchema = defineEnumSchema(AnalyticsUnit, 'AnalyticsUnit', 'Analytics unit');

/** Finest temporal resolution of an analytics series. */
export enum AnalyticsGrain {
  Snapshot = 'snapshot',
  Day = 'day',
}

export const AnalyticsGrainSchema = defineEnumSchema(AnalyticsGrain, 'AnalyticsGrain', 'Analytics grain');

/** Whether a series tracks the active filter selection or always reflects the entire host. */
export enum AnalyticsMeasurementScope {
  Selection = 'selection',
  Host = 'host',
}

export const AnalyticsMeasurementScopeSchema = defineEnumSchema(
  AnalyticsMeasurementScope,
  'AnalyticsMeasurementScope',
  'Analytics measurement scope',
);

/** Freshness state of a reported analytics reading. */
export enum AnalyticsState {
  Measured = 'measured',
  Stale = 'stale',
  Unknown = 'unknown',
}

export const AnalyticsStateSchema = defineEnumSchema(AnalyticsState, 'AnalyticsState', 'Analytics reading state');
