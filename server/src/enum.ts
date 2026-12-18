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

export enum AuthType {
  Password = 'password',
  OAuth = 'oauth',
}

export enum AuthCookie {
  AccessToken = 'immich_access_token',
  MaintenanceToken = 'immich_maintenance_token',
  AuthType = 'immich_auth_type',
  IsAuthenticated = 'immich_is_authenticated',
  SharedLinkToken = 'immich_shared_link_token',
  OAuthState = 'immich_oauth_state',
  OAuthCodeVerifier = 'immich_oauth_code_verifier',
  /** FL-793: "Trust this browser" after two-step sign-in, signed and bound to the account's password. */
  TwoFactorTrust = 'frameleaf_2fa_trust',
}

export enum RequestHeader {
  ApiKey = 'x-api-key',
  UserToken = 'x-immich-user-token',
  SessionToken = 'x-immich-session-token',
  SharedLinkKey = 'x-immich-share-key',
  SharedLinkSlug = 'x-immich-share-slug',
  Checksum = 'x-immich-checksum',
  CorrelationId = 'X-Correlation-ID',
  HlsInitSegment = 'x-frameleaf-hls-msn',
  HlsPosition = 'x-frameleaf-hls-pos',
  /** The scoped, expiring session credential a render worker was handed at admission (FL-95). */
  RenderWorkerSession = 'x-frameleaf-worker-session',
  /** FL-161: how the edge worker received a request (`lan`, `wan` or `relay`); counts only with the secret below. */
  FrameleafVia = 'x-frameleaf-via',
  /** FL-161: the edge worker's per-boot secret (`FRAMELEAF_EDGE_SECRET`), proving it set the via header. */
  FrameleafViaAuth = 'x-frameleaf-via-auth',
}

export enum RequestQuery {
  SharedLinkKey = 'key',
  SharedLinkSlug = 'slug',
  ApiKey = 'apiKey',
  SessionKey = 'sessionKey',
}

export enum AssetType {
  Image = 'IMAGE',
  Video = 'VIDEO',
  Audio = 'AUDIO',
  Other = 'OTHER',
}

export const AssetTypeSchema = z.enum(AssetType).describe('Asset type').meta({ id: 'AssetTypeEnum' });

export enum ChecksumAlgorithm {
  /** sha1 checksum of the whole file contents — legacy, accepted on read but never written for new uploads */
  sha1File = 'sha1',
  /** sha1 checksum of "path:" plus the file path, currently used in external libraries, deprecated */
  sha1Path = 'sha1-path',
  /** sha256 checksum of the whole file contents — default for new server-handled uploads */
  sha256File = 'sha256',
}

export enum AssetFileType {
  /**
   * An full/large-size image extracted/converted from RAW photos
   */
  FullSize = 'fullsize',
  Preview = 'preview',
  HdrPreview = 'hdr_preview',
  HdrFullSize = 'hdr_fullsize',
  Thumbnail = 'thumbnail',
  Sidecar = 'sidecar',
  EncodedVideo = 'encoded_video',
}

export const AssetFileTypeSchema = z.enum(AssetFileType).describe('Type of file').meta({ id: 'AssetFileType' });

export enum AlbumUserRole {
  Editor = 'editor',
  Owner = 'owner',
  Viewer = 'viewer',
}

export const AlbumUserRoleSchema = z.enum(AlbumUserRole).describe('Album user role').meta({ id: 'AlbumUserRole' });

/**
 * What an album row represents. An album holds photos; a collection is a named
 * group of albums, one level deep; a shared space is a top-level library that
 * several people add to. Albums nest only inside collections; collections and
 * spaces never nest.
 */
export enum AlbumKind {
  Album = 'album',
  Collection = 'collection',
  Space = 'space',
}

export const AlbumKindSchema = z
  .enum(AlbumKind)
  .describe('Album kind: album (holds photos), collection (groups albums one level deep) or space (shared, top level)')
  .meta({ id: 'AlbumKind' });

export enum AssetOrder {
  Asc = 'asc',
  Desc = 'desc',
}

export const AssetOrderSchema = z.enum(AssetOrder).describe('Asset sort order').meta({ id: 'AssetOrder' });

export enum AssetOrderBy {
  TakenAt = 'takenAt',
  CreatedAt = 'createdAt',
}

export const AssetOrderBySchema = z.enum(AssetOrderBy).describe('Asset sorting property').meta({ id: 'AssetOrderBy' });

export enum TimeBucketDateType {
  Added = 'added',
  Taken = 'taken',
}

export const TimeBucketDateTypeSchema = z
  .enum(TimeBucketDateType)
  .describe('Date source for timeline bucket grouping')
  .meta({ id: 'TimeBucketDateType' });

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

export const ImageEnrichmentFilterSchema = z
  .enum(ImageEnrichmentFilter)
  .describe('Filter by private image enrichment state')
  .meta({ id: 'ImageEnrichmentFilter' });

export enum MachineLearningHardwareAcceleration {
  Auto = 'auto',
  OpenVino = 'openvino',
  Cuda = 'cuda',
}

export const MachineLearningHardwareAccelerationSchema = z
  .enum(MachineLearningHardwareAcceleration)
  .describe('Machine learning hardware acceleration backend')
  .meta({ id: 'MachineLearningHardwareAcceleration' });

export enum MemoryType {
  /** pictures taken on this day X years ago */
  OnThisDay = 'on_this_day',
  /** a multi-day trip or occasion, grouped by the owner's local capture time and place */
  EventStory = 'event_story',
  /** a recap of one calendar year of the owner's library */
  YearInReview = 'year_in_review',
  /** a month of photos in which the owner confirmed one of their named pets (FL-58) */
  PetStory = 'pet_story',
  /** a named person's birthday, from the birth date the owner entered (FL-62) */
  Birthday = 'birthday',
  /** a year with one person or pet the owner named (FL-62) */
  PersonRecap = 'person_recap',
}

/**
 * What a "show less" rule on memories names (FL-62): one of the owner's people or pets, a calendar
 * date (`MM-dd`), or a kind of memory. Memories of it are no longer generated or shown.
 */
export enum MemoryShowLessKind {
  Person = 'person',
  Pet = 'pet',
  Date = 'date',
  Type = 'type',
}

export const MemoryShowLessKindSchema = z
  .enum(MemoryShowLessKind)
  .describe('What a memories show-less rule names')
  .meta({ id: 'MemoryShowLessKind' });

export const MemoryTypeSchema = z.enum(MemoryType).describe('Memory type').meta({ id: 'MemoryType' });

/**
 * Lifecycle of a private highlight export (FL-62). `Cancelling` is a request recorded by
 * the owner that the running worker observes between assets; the worker is what moves the
 * run to `Cancelled`, so a cancel is durable across a worker restart.
 */
export enum MemoryExportStatus {
  Pending = 'pending',
  Running = 'running',
  Ready = 'ready',
  Failed = 'failed',
  Cancelling = 'cancelling',
  Cancelled = 'cancelled',
}

export const MemoryExportStatusSchema = z
  .enum(MemoryExportStatus)
  .describe('Memory export status')
  .meta({ id: 'MemoryExportStatus' });

export enum MemoryExportFormat {
  /** a zip of the memory's original files */
  Archive = 'archive',
  /** a highlight video rendered through the Studio render pipeline (FL-194) */
  Highlight = 'highlight',
}

/** FL-194: the sound a memory's highlight video carries. */
export enum MemoryHighlightAudio {
  /** Each video keeps its own sound; photos are silent. */
  Original = 'original',
  /** No sound at all. */
  Silent = 'silent',
}

export const MemoryHighlightAudioSchema = z
  .enum(MemoryHighlightAudio)
  .describe('Sound of a memory highlight video')
  .meta({ id: 'MemoryHighlightAudio' });

export const MemoryExportFormatSchema = z
  .enum(MemoryExportFormat)
  .describe('Memory export format')
  .meta({ id: 'MemoryExportFormat' });

export enum AssetOrderWithRandom {
  // Include existing values
  Asc = AssetOrder.Asc,
  Desc = AssetOrder.Desc,
  /** Randomly Ordered */
  Random = 'random',
}

export const AssetOrderWithRandomSchema = z
  .enum(AssetOrderWithRandom)
  .describe('Sort order')
  .meta({ id: 'MemorySearchOrder' });

export enum Permission {
  All = 'all',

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

  ActivityCreate = 'activity.create',
  ActivityRead = 'activity.read',
  ActivityUpdate = 'activity.update',
  ActivityDelete = 'activity.delete',
  ActivityStatistics = 'activity.statistics',

  ApiKeyCreate = 'apiKey.create',
  ApiKeyRead = 'apiKey.read',
  ApiKeyUpdate = 'apiKey.update',
  ApiKeyDelete = 'apiKey.delete',
  ApiKeyRotate = 'apiKey.rotate',

  // ASSET_CREATE = 'asset.create',
  AssetRead = 'asset.read',
  AssetSourceRead = 'assetSource.read',
  AssetUpdate = 'asset.update',
  AssetDelete = 'asset.delete',
  AssetStatistics = 'asset.statistics',
  AssetShare = 'asset.share',
  AssetView = 'asset.view',
  AssetDownload = 'asset.download',
  AssetUpload = 'asset.upload',
  AssetCopy = 'asset.copy',
  AssetDerive = 'asset.derive',

  AssetFileRead = 'assetFile.read',
  AssetFileDelete = 'assetFile.delete',
  AssetFileDownload = 'assetFile.download',

  AssetEditGet = 'asset.edit.get',
  AssetEditCreate = 'asset.edit.create',
  AssetEditDelete = 'asset.edit.delete',

  AlbumCreate = 'album.create',
  AlbumRead = 'album.read',
  AlbumUpdate = 'album.update',
  AlbumDelete = 'album.delete',
  AlbumStatistics = 'album.statistics',
  AlbumShare = 'album.share',
  AlbumDownload = 'album.download',

  AlbumAssetCreate = 'albumAsset.create',
  AlbumAssetDelete = 'albumAsset.delete',

  AlbumUserCreate = 'albumUser.create',
  AlbumUserUpdate = 'albumUser.update',
  AlbumUserDelete = 'albumUser.delete',

  AuthChangePassword = 'auth.changePassword',

  AuthDeviceDelete = 'authDevice.delete',

  ArchiveRead = 'archive.read',

  BackupList = 'backup.list',
  BackupDownload = 'backup.download',
  BackupUpload = 'backup.upload',
  BackupDelete = 'backup.delete',

  ClusterGroupRead = 'clusterGroup.read',
  ClusterGroupLeave = 'clusterGroup.leave',
  ClusterGroupRequestCreate = 'clusterGroupRequest.create',
  ClusterGroupRequestRead = 'clusterGroupRequest.read',
  ClusterGroupRequestDelete = 'clusterGroupRequest.delete',

  AdminConfigRead = 'adminConfig.read',
  AdminConfigUpdate = 'adminConfig.update',

  UserConfigRead = 'userConfig.read',

  DuplicateRead = 'duplicate.read',
  DuplicateDelete = 'duplicate.delete',

  FaceCreate = 'face.create',
  FaceRead = 'face.read',
  FaceUpdate = 'face.update',
  FaceDelete = 'face.delete',

  FolderRead = 'folder.read',

  JobCreate = 'job.create',
  JobRead = 'job.read',

  LibraryCreate = 'library.create',
  LibraryRead = 'library.read',
  LibraryUpdate = 'library.update',
  LibraryDelete = 'library.delete',
  LibraryStatistics = 'library.statistics',

  TimelineRead = 'timeline.read',
  TimelineDownload = 'timeline.download',

  Maintenance = 'maintenance',

  MapRead = 'map.read',
  MapSearch = 'map.search',

  MemoryCreate = 'memory.create',
  MemoryRead = 'memory.read',
  MemoryUpdate = 'memory.update',
  MemoryDelete = 'memory.delete',
  MemoryStatistics = 'memory.statistics',

  MemoryAssetCreate = 'memoryAsset.create',
  MemoryAssetDelete = 'memoryAsset.delete',

  NotificationCreate = 'notification.create',
  NotificationRead = 'notification.read',
  NotificationUpdate = 'notification.update',
  NotificationDelete = 'notification.delete',

  PartnerCreate = 'partner.create',
  PartnerRead = 'partner.read',
  PartnerUpdate = 'partner.update',
  PartnerDelete = 'partner.delete',

  PersonCreate = 'person.create',
  PersonRead = 'person.read',
  PersonUpdate = 'person.update',
  PersonDelete = 'person.delete',
  PersonStatistics = 'person.statistics',
  PersonMerge = 'person.merge',
  PersonReassign = 'person.reassign',

  PinCodeCreate = 'pinCode.create',
  PinCodeUpdate = 'pinCode.update',
  PinCodeDelete = 'pinCode.delete',

  PluginCreate = 'plugin.create',
  PluginRead = 'plugin.read',
  PluginUpdate = 'plugin.update',
  PluginDelete = 'plugin.delete',

  ServerAbout = 'server.about',
  /** @deprecated FL-1200: the direct APK download is gone; kept so API keys that list it still load. */
  ServerApkLinks = 'server.apkLinks',
  ServerStorage = 'server.storage',
  ServerStatistics = 'server.statistics',
  ServerVersionCheck = 'server.versionCheck',

  /** FL-154: read the Frameleaf Cloud link status. */
  AdminCloudRead = 'adminCloud.read',
  /** FL-155: change what Frameleaf Cloud may ask this server to do. */
  AdminCloudUpdate = 'adminCloud.update',
  /** FL-155: link this server to a Frameleaf account, or unlink it. */
  AdminCloudLink = 'adminCloud.link',
  /** FL-165: turn remote access on or off, choose its connection, port and public address. */
  AdminRemoteAccessUpdate = 'adminRemoteAccess.update',
  /** FL-158: read your own Frameleaf account link. */
  FrameleafAccountRead = 'frameleafAccount.read',
  /** FL-158: link or unlink your own Frameleaf account. */
  FrameleafAccountUpdate = 'frameleafAccount.update',

  AdminCloudMlRead = 'adminCloudMl.read',
  AdminCloudMlUpdate = 'adminCloudMl.update',
  /** FL-162: estimate and confirm a Frameleaf Cloud restoration or Smooth motion job for your own media. */
  CloudMlJobCreate = 'cloudMlJob.create',
  /** FL-162: read your own Frameleaf Cloud jobs. */
  CloudMlJobRead = 'cloudMlJob.read',

  /** FL-160: read the cloud backup status. */
  AdminCloudBackupRead = 'adminCloudBackup.read',
  /** FL-160: set up, unlock or turn off cloud backup. */
  AdminCloudBackupUpdate = 'adminCloudBackup.update',
  /** FL-160: start, pause, resume or cancel a cloud backup run. */
  AdminCloudBackupRun = 'adminCloudBackup.run',

  ServerLicenseRead = 'serverLicense.read',
  ServerLicenseUpdate = 'serverLicense.update',
  ServerLicenseDelete = 'serverLicense.delete',

  SessionCreate = 'session.create',
  SessionRead = 'session.read',
  SessionUpdate = 'session.update',
  SessionDelete = 'session.delete',
  SessionLock = 'session.lock',

  SharedLinkCreate = 'sharedLink.create',
  SharedLinkRead = 'sharedLink.read',
  SharedLinkUpdate = 'sharedLink.update',
  SharedLinkDelete = 'sharedLink.delete',

  StackCreate = 'stack.create',
  StackRead = 'stack.read',
  StackUpdate = 'stack.update',
  StackDelete = 'stack.delete',

  SyncStream = 'sync.stream',
  SyncCheckpointRead = 'syncCheckpoint.read',
  SyncCheckpointUpdate = 'syncCheckpoint.update',
  SyncCheckpointDelete = 'syncCheckpoint.delete',

  SystemConfigRead = 'systemConfig.read',
  SystemConfigUpdate = 'systemConfig.update',

  SystemMetadataRead = 'systemMetadata.read',
  SystemMetadataUpdate = 'systemMetadata.update',

  TagCreate = 'tag.create',
  TagRead = 'tag.read',
  TagUpdate = 'tag.update',
  TagDelete = 'tag.delete',
  TagAsset = 'tag.asset',

  UserRead = 'user.read',
  UserUpdate = 'user.update',

  UserLicenseCreate = 'userLicense.create',
  UserLicenseRead = 'userLicense.read',
  UserLicenseUpdate = 'userLicense.update',
  UserLicenseDelete = 'userLicense.delete',

  UserOnboardingRead = 'userOnboarding.read',
  UserOnboardingUpdate = 'userOnboarding.update',
  UserOnboardingDelete = 'userOnboarding.delete',

  UserPreferenceRead = 'userPreference.read',
  UserPreferenceUpdate = 'userPreference.update',

  UserProfileImageCreate = 'userProfileImage.create',
  UserProfileImageRead = 'userProfileImage.read',
  UserProfileImageUpdate = 'userProfileImage.update',
  UserProfileImageDelete = 'userProfileImage.delete',

  QueueRead = 'queue.read',
  QueueUpdate = 'queue.update',

  QueueJobCreate = 'queueJob.create',
  QueueJobRead = 'queueJob.read',
  QueueJobUpdate = 'queueJob.update',
  QueueJobDelete = 'queueJob.delete',

  WorkflowCreate = 'workflow.create',
  WorkflowRead = 'workflow.read',
  WorkflowUpdate = 'workflow.update',
  WorkflowDelete = 'workflow.delete',
  WorkflowLogs = 'workflow.logs',

  AdminUserCreate = 'adminUser.create',
  AdminUserRead = 'adminUser.read',
  AdminUserUpdate = 'adminUser.update',
  AdminUserDelete = 'adminUser.delete',

  AdminSessionRead = 'adminSession.read',
  AdminSessionDelete = 'adminSession.delete',

  AdminAuthUnlinkAll = 'adminAuth.unlinkAll',
}

export enum SharedLinkType {
  Album = 'ALBUM',

  /**
   * Individual asset
   * or group of assets that are not in an album
   */
  Individual = 'INDIVIDUAL',
}

export const SharedLinkTypeSchema = z.enum(SharedLinkType).describe('Shared link type').meta({ id: 'SharedLinkType' });

export enum StorageFolder {
  EncodedVideo = 'encoded-video',
  Library = 'library',
  Upload = 'upload',
  Profile = 'profile',
  Thumbnails = 'thumbs',
  Backups = 'backups',
  /** owner-private, expiring artefacts produced by a user-requested export job (FL-62) */
  Exports = 'exports',
}

export const StorageFolderSchema = z.enum(StorageFolder).describe('Storage folder').meta({ id: 'StorageFolder' });

export enum SystemMetadataKey {
  MediaLocation = 'MediaLocation',
  ReverseGeocodingState = 'reverse-geocoding-state',
  /** FL-987: which place-name pack `geodata_place_name` holds. */
  PlaceNamesState = 'place-names-state',
  FacialRecognitionState = 'facial-recognition-state',
  /** FL-1493: the face model the library's faces were last found with. */
  FaceModelState = 'face-model-state',
  /** FL-1383, FL-1384: when the nightly people care last did its one-time and catch-up work. */
  PeopleCareState = 'people-care-state',
  MemoriesState = 'memories-state',
  AdminOnboarding = 'admin-onboarding',
  MaintenanceMode = 'maintenance-mode',
  /** FL-360: a Frameleaf Manager library move has paused uploads, changes and job queues. */
  FrameleafLibraryMovePause = 'frameleaf-library-move-pause',
  FrameleafDesktopAssistance = 'frameleaf-desktop-assistance',
  /** Failures in a row per desktop and model, and the hold before a withdrawn model can be qualified again. */
  FrameleafDesktopModelFailures = 'frameleaf-desktop-model-failures',
  /** How many tasks each desktop said it can run at once. */
  SystemConfig = 'system-config',
  SystemFlags = 'system-flags',
  VersionCheckState = 'version-check-state',
  /** FL-413: the identical-files run's stage, cursor, counts and problems, and every owner's Recovered Media album. */
  IdenticalFiles = 'identical-files',
  /** FL-159: the Frameleaf Cloud link written by linking the server (FL-155); read by cloud processing. */
  FrameleafCloudLink = 'frameleaf-cloud-link',
  /** FL-159: this server's Ed25519 identity (public part only; the private key is a 0600 file). */
  FrameleafInstance = 'frameleaf-instance',
  /**
   * FL-229: a stable id for this server, independent of Frameleaf Cloud linking - generated once,
   * on the first ping, and kept for the server's life so an app can verify identity on a route
   * before it is ever linked.
   */
  FrameleafServerId = 'frameleaf-server-id',
  /** FL-159: the cached Frameleaf Cloud service discovery document. */
  FrameleafServiceDiscovery = 'frameleaf-service-discovery',
  /**
   * FL-379: the Gmail or Microsoft account this server sends email from. The refresh token in it is
   * sealed with the server's own secret; nothing in it is returned by any API except the address.
   */
  FrameleafMailConnection = 'frameleaf-mail-connection',
  /** FL-379: a mail sign-in an administrator started and has not finished (state and PKCE verifier, sealed). */
  FrameleafMailSignIn = 'frameleaf-mail-sign-in',
  /** FL-159: the last AI Wallet balance read from Frameleaf Cloud (USD display). */
  FrameleafMlWallet = 'frameleaf-ml-wallet',
  /** FL-1825: the optional Hugging Face key for faster model downloads, sealed, and its last check. */
  ModelDownloadKey = 'model-download-key',
  /** FL-1037: each studio's Stripe account status as Frameleaf Cloud last reported it. */
  ClientsPayments = 'clients-payments',
  /** FL-156: this server's Frameleaf licence certificate and its refresh state. */
  FrameleafLicense = 'frameleaf-license',
  /**
   * The last valid plan pricing Frameleaf Cloud published on a heartbeat (prices version and the
   * Server and Individual licence plan discounts), so a restart keeps it instead of the bundled snapshot.
   */
  FrameleafPricing = 'frameleaf-pricing',
  /**
   * FL-177: this server's current boot id, written when the microservices worker starts and read by
   * every worker, so registration, "Check in now" and scheduled check-ins all send the same `bootId`.
   */
  FrameleafBoot = 'frameleaf-boot',
  /**
   * FL-185: Frameleaf Cloud refused ML-audience tokens because it suspects a copy of this server
   * (`clone_suspected`). While it is set no ML token is requested; a check-in clears it.
   */
  FrameleafMlSuspension = 'frameleaf-ml-suspension',
  /**
   * FL-160: this server's cloud backup: the claimed bucket, the key mode and fingerprint (never the
   * key), and the last run. The key itself is a 0600 file under the identity directory, or in memory.
   */
  FrameleafCloudBackup = 'frameleaf-cloud-backup',
  /**
   * FL-165: what the edge worker is doing for remote access: the enrolment, the certificates (facts
   * only; the keys are 0600 files under the identity directory), the listener and the connection
   * candidates. Written by the edge worker, read by the API.
   */
  FrameleafRemoteAccess = 'frameleaf-remote-access',
  /** FL-2187: the home address the LAN discovery sidecar reported, for a server in a container (written by the API). */
  FrameleafHomeAddress = 'frameleaf-home-address',
  /** FL-1197: this server's chosen name on frameleaf.net, as Frameleaf Cloud last reported it. */
  FrameleafRemoteName = 'frameleaf-remote-name',
  /** FL-165: the last remote access self-check an administrator ran (written by the API only). */
  FrameleafRemoteAccessTest = 'frameleaf-remote-access-test',
  /** FL-159: the last Hardware & GPU check of the server and ML containers. */
  HardwareCheck = 'hardware-check',
  /** FL-488: the last good copy of the help website's article index, kept for in-app help offline. */
  HelpIndex = 'help-index',
  /**
   * FL-159: set by migration 2100000000620 when it removed destinations of the previous cloud
   * provider, so administrators are told once, in plain language, what changed.
   */
  FrameleafCloudMigrationNotice = 'frameleaf-cloud-migration-notice',
  /**
   * FL-163: the photos waiting for an automatic Frameleaf Cloud description batch ("Describe new photos
   * automatically"), with when automatic batching last ran.
   */
  FrameleafCloudDescriptionQueue = 'frameleaf-cloud-description-queue',
  /** FL-455: the photos waiting for a Frameleaf Cloud smart search or faces batch. */
  FrameleafCloudLibraryQueue = 'frameleaf-cloud-library-queue',
  /** FL-163: the backfill estimates an administrator was shown, which queueing a backfill reads back. */
  FrameleafCloudDescriptionEstimates = 'frameleaf-cloud-description-estimates',
  /**
   * FL-162: the Frameleaf Cloud job estimates owners were shown and have not confirmed yet (or confirmed,
   * with the job they started), which confirming a job reads back. Each names its prepared inputs.
   */
  FrameleafCloudMlJobEstimates = 'frameleaf-cloud-ml-job-estimates',
  IntegrityChecksumCheckpoint = 'integrity-checksum-checkpoint',
  /**
   * FL-34: whether "hide sensitive detections from the library" was on the last time the server
   * started or the setting changed, so detections are locked once when hiding comes on, including
   * through a configuration file the upgrade migration cannot read.
   */
  LockedDetectionsState = 'locked-detections-state',
  /**
   * FL-66: the settings change history (the newest saved settings changes, who saved them and
   * their values before and after; credentials only as replaced or cleared, never a value).
   */
  SystemConfigHistory = 'system-config-history',
  EffectiveConfigEpoch = 'effective-config-epoch',
  /** Replacement recovery quarantine; imported health and consent never grant authority. */
  FrameleafRecoveryMlAuthority = 'frameleaf-recovery-ml-authority',
  /** FL-81 (CC-21): when each integrity check last ran in full, for "Last run …" in Maintenance. */
  IntegrityCheckRuns = 'integrity-check-runs',
  /** FL-521: counts of what each reading feature has done, a few hours of readings, for "N an hour". */
  LibraryProgressSamples = 'library-progress-samples',
  /** FL-521: work to start again over every photo in the next overnight run ("Save and … tonight"). */
  OvernightRedo = 'overnight-redo',
  /**
   * FL-537: when the graphics card last stopped helping the video converter (a copy was made on the
   * processor instead), and the last "Test it" of the card, for Video playback copies.
   */
  VideoCardState = 'video-card-state',
  /**
   * FL-1824: when start-up found the playback-video graphics card switch on, or turned it on after a test
   * transcode ran on a card. Set once; after it the switch is the administrator's alone. Its own key, so
   * no writer of VideoCardState can drop it.
   */
  VideoCardAuto = 'video-card-auto',
  /** FL-520: the most recent file checks, newest first: when each ran, how it ended and what it found. */
  IntegrityCheckHistory = 'integrity-check-history',
  /** FL-520: when an administrator last pressed Stop on the file checks; a check started before it stops. */
  IntegrityCheckStop = 'integrity-check-stop',
  /**
   * What routed work does when a computer at home isn't answering (approved design, 2026-11-04): wait for it, or
   * stop; either way administrators are told, once per computer while it stays away.
   */
  MlUnavailableBehaviour = 'ml-unavailable-behaviour',
  /** FL-520: look-alike photos are to be compared again in the next overnight run (after a change of "How alike"). */
  DuplicateRecompare = 'duplicate-recompare',
  /**
   * FL-71 (CC-9): when an administrator last proved a backup restores: the database (metadata) and
   * the original files, each recorded separately, and who recorded it.
   */
  BackupRestoreVerification = 'backup-restore-verification',
  /** FL-362: the backup run in progress: which place it has reached, and a start that is still due. */
  BackupSequence = 'backup-sequence',
  /** FL-367: when each API key was last used, by key id (recorded at most every few minutes). */
  ApiKeyLastUsed = 'api-key-last-used',
  /** FL-363: the overnight run in progress, and the last few nights' results. */
  OvernightSequence = 'overnight-sequence',
  /** FL-804: resumable cursor for backfilling C2PA content credentials on existing assets. */
  ContentCredentialsBackfill = 'content-credentials-backfill',
  ProcessingReconcileLastRun = 'processing-reconcile-last-run',
  /** FL-1486: when a person paused each queue (queue name to ISO time); the server's own pauses are not here */
  QueuePausedAt = 'queue-paused-at',
  /** FL-363: the Overview items an administrator dismissed, so they stop counting as needing attention. */
  OverviewDismissed = 'overview-dismissed',
  /**
   * FL-176: Frameleaf first-run setup — whether it is complete, which flow it runs (a new server or
   * the first Frameleaf launch on an existing library) and the saved per-step progress. Never a
   * password.
   */
  FrameleafSetup = 'frameleaf-setup',
  /** FL-667: when the one-off removal of filler tags left by AI descriptions before FL-659 finished. */
  DescriptionFillerTagCleanup = 'description-filler-tag-cleanup',
  /** FL-1337: the folders an Immich import read its photos from (a list of paths), searched for lost photos while mounted. */
  FileFixSourceRoots = 'file-fix-source-roots',
}

export enum UserMetadataKey {
  Preferences = 'preferences',
  PinnedCollections = 'pinned-collections',
  PhotographyWorkspace = 'photography-workspace',
  License = 'license',
  Onboarding = 'onboarding',
  /** FL-196: when this administrator ended the linked-server tour, and how. */
  FrameleafCloudTour = 'frameleaf-cloud-tour',
  /** FL-326: Locked items arrived from a partner for an account without a PIN; one-time notice. */
  PartnerLockedNotice = 'partner-locked-notice',
}

export const UserMetadataKeySchema = z
  .enum(UserMetadataKey)
  .describe('User metadata key')
  .meta({ id: 'UserMetadataKey' });

export enum AssetMetadataKey {
  MobileApp = 'mobile-app',
  MlEnrichment = 'ml-enrichment',
}

export enum UserAvatarColor {
  Primary = 'primary',
  Pink = 'pink',
  Red = 'red',
  Yellow = 'yellow',
  Blue = 'blue',
  Green = 'green',
  Purple = 'purple',
  Orange = 'orange',
  Gray = 'gray',
  Amber = 'amber',
}

export const UserAvatarColorSchema = z
  .enum(UserAvatarColor)
  .describe('User avatar color')
  .meta({ id: 'UserAvatarColor' });

export enum UserStatus {
  Active = 'active',
  Removing = 'removing',
  Deleted = 'deleted',
}

export const UserStatusSchema = z.enum(UserStatus).describe('User status').meta({ id: 'UserStatus' });

export enum AssetStatus {
  Active = 'active',
  Trashed = 'trashed',
  Deleted = 'deleted',
}

export enum SourceType {
  MachineLearning = 'machine-learning',
  Exif = 'exif',
  Manual = 'manual',
}

export const SourceTypeSchema = z.enum(SourceType).describe('Face detection source type').meta({ id: 'SourceType' });

export enum IntegrityReport {
  UntrackedFile = 'untracked_file',
  MissingFile = 'missing_file',
  ChecksumFail = 'checksum_mismatch',
}

export const IntegrityReportSchema = z
  .enum(IntegrityReport)
  .describe('Integrity report type')
  .meta({ id: 'IntegrityReport' });

export enum ManualJobName {
  PersonCleanup = 'person-cleanup',
  TagCleanup = 'tag-cleanup',
  UserCleanup = 'user-cleanup',
  MemoryCleanup = 'memory-cleanup',
  MemoryCreate = 'memory-create',
  BackupDatabase = 'backup-database',
  BestPhotosBackfill = 'best-photos-backfill',
  /** @deprecated FL-413: retired; refused. Use `identical-files-check`. */
  PhysicalDeduplicationDryRun = 'physical-deduplication-dry-run',
  /** @deprecated FL-413: retired; refused. Use `identical-files-check`. */
  PhysicalDeduplicationApply = 'physical-deduplication-apply',
  /** FL-413: "Check again" for identical files. */
  IdenticalFilesCheck = 'identical-files-check',
  IntegrityMissingFiles = `integrity-missing-files`,
  IntegrityUntrackedFiles = `integrity-untracked-files`,
  IntegrityChecksumFiles = `integrity-checksum-mismatch`,
  IntegrityMissingFilesRefresh = `integrity-missing-files-refresh`,
  IntegrityUntrackedFilesRefresh = `integrity-untracked-files-refresh`,
  IntegrityChecksumFilesRefresh = `integrity-checksum-mismatch-refresh`,
  IntegrityMissingFilesDeleteAll = `integrity-missing-files-delete-all`,
  IntegrityUntrackedFilesDeleteAll = `integrity-untracked-files-delete-all`,
  IntegrityChecksumFilesDeleteAll = `integrity-checksum-mismatch-delete-all`,
  /** FL-79: run the local analytics collector now, the manual retry after its one automatic retry. */
  AnalyticsCollect = 'analytics-collect',
}

export const ManualJobNameSchema = z.enum(ManualJobName).describe('Manual job name').meta({ id: 'ManualJobName' });

export enum AssetPathType {
  Original = 'original',
  EncodedVideo = 'encoded_video',
}

export enum PhysicalFileType {
  Original = 'original',
  Thumbnail = 'thumbnail',
  Preview = 'preview',
  HdrPreview = 'hdr_preview',
  HdrFullSize = 'hdr_fullsize',
  FullSize = 'fullsize',
  EncodedVideo = 'encoded_video',
}

export enum PersonPathType {
  Face = 'face',
}

export enum UserPathType {
  Profile = 'profile',
}

export type PathType = AssetFileType | AssetPathType | PersonPathType | UserPathType;

export enum TranscodePolicy {
  All = 'all',
  Optimal = 'optimal',
  Bitrate = 'bitrate',
  Required = 'required',
  Disabled = 'disabled',
}

export const TranscodePolicySchema = z
  .enum(TranscodePolicy)
  .describe('Transcode policy')
  .meta({ id: 'TranscodePolicy' });

export enum TranscodeTarget {
  None = 'NONE',
  Audio = 'AUDIO',
  Video = 'VIDEO',
  All = 'ALL',
}

export enum VideoCodec {
  H264 = 'h264',
  Hevc = 'hevc',
  Vp9 = 'vp9',
  Av1 = 'av1',
}

export const VideoCodecSchema = z.enum(VideoCodec).describe('Target video codec').meta({ id: 'VideoCodec' });

export type VideoSegmentCodec = VideoCodec.Av1 | VideoCodec.Hevc | VideoCodec.H264;

export enum AudioCodec {
  Mp3 = 'mp3',
  Aac = 'aac',
  /** @deprecated Use `Opus` instead */
  Libopus = 'libopus',
  Opus = 'opus',
  PcmS16le = 'pcm_s16le',
}

export const AudioCodecSchema = z.enum(AudioCodec).describe('Target audio codec').meta({ id: 'AudioCodec' });

export enum VideoContainer {
  Mov = 'mov',
  Mp4 = 'mp4',
  Ogg = 'ogg',
  Webm = 'webm',
}

export const VideoContainerSchema = z
  .enum(VideoContainer)
  .describe('Accepted video containers')
  .meta({ id: 'VideoContainer' });

export enum TranscodeHardwareAcceleration {
  Nvenc = 'nvenc',
  Qsv = 'qsv',
  Vaapi = 'vaapi',
  Rkmpp = 'rkmpp',
  Disabled = 'disabled',
}

export const TranscodeHardwareAccelerationSchema = z
  .enum(TranscodeHardwareAcceleration)
  .describe('Transcode hardware acceleration')
  .meta({ id: 'TranscodeHWAccel' });

export enum ToneMapping {
  Hable = 'hable',
  Mobius = 'mobius',
  Reinhard = 'reinhard',
  Disabled = 'disabled',
}

export const ToneMappingSchema = z.enum(ToneMapping).describe('Tone mapping').meta({ id: 'ToneMapping' });

export enum CQMode {
  Auto = 'auto',
  Cqp = 'cqp',
  Icq = 'icq',
}

export const CQModeSchema = z.enum(CQMode).describe('CQ mode').meta({ id: 'CQMode' });

export enum HlsVideoResolution {
  p480 = 480,
  p720 = 720,
  p1080 = 1080,
  p1440 = 1440,
  p2160 = 2160,
}

export const HlsVideoResolutionSchema = z
  .enum(HlsVideoResolution)
  .describe('HLS video resolution')
  .meta({ id: 'HlsVideoResolution', type: 'integer' });

export enum Colorspace {
  Srgb = 'srgb',
  P3 = 'p3',
}

export const ColorspaceSchema = z.enum(Colorspace).describe('Colorspace').meta({ id: 'Colorspace' });

export enum ImageFormat {
  Jpeg = 'jpeg',
  Webp = 'webp',
}

export const ImageFormatSchema = z.enum(ImageFormat).describe('Image format').meta({ id: 'ImageFormat' });

export enum RawExtractedFormat {
  Jpeg = 'jpeg',
  Jxl = 'jxl',
  Tiff = 'tiff',
}

export enum MediaHealthCategory {
  Missing = 'missing',
  Corrupt = 'corrupt',
}

export const MediaHealthCategorySchema = z
  .enum(MediaHealthCategory)
  .describe('Media health category')
  .meta({ id: 'MediaHealthCategory' });

export enum MediaHealthSeverity {
  Info = 'info',
  Warning = 'warning',
  Critical = 'critical',
}

export const MediaHealthSeveritySchema = z
  .enum(MediaHealthSeverity)
  .describe('Media health severity')
  .meta({ id: 'MediaHealthSeverity' });

export enum MediaHealthStatus {
  Found = 'found',
  Missing = 'missing',
  Candidate = 'candidate',
  Relinked = 'relinked',
  Dismissed = 'dismissed',
  Resolved = 'resolved',
  UnsupportedRaw = 'unsupported_raw',
  CorruptSuspect = 'corrupt_suspect',
  CorruptConfirmed = 'corrupt_confirmed',
  TrashQueued = 'trash_queued',
  Trashed = 'trashed',
  DeleteQueued = 'delete_queued',
  Deleted = 'deleted',
}

export const MediaHealthStatusSchema = z
  .enum(MediaHealthStatus)
  .describe('Media health status')
  .meta({ id: 'MediaHealthStatus' });

/**
 * Where a machine-learning workload may run (FL-110). Since FL-456 a library job goes to the first
 * available place in its processing order (`MlProcessingSource`), which the person sets; work never
 * goes to a place outside that order, and a destination a caller names explicitly is never swapped.
 */
export enum MlDestinationKind {
  /** The deployment's own machine-learning container (the configured ML URLs). */
  Local = 'local',
  /** Another machine on the home network, configured by URL. Media stays on the LAN. */
  Lan = 'lan',
  /**
   * Frameleaf Cloud (FL-146 owner decision, 2026-09-25; FL-42, FL-72). Created only by an
   * administrator, it has no URL or credential of its own: requests go to the regional gateway
   * the server is linked to. Until the gateway link exists (FL-159) it resolves to nothing, so
   * every admission is refused with `cloud-unavailable` and no work is ever sent elsewhere.
   * Media leaves the network.
   */
  FrameleafCloud = 'frameleaf-cloud',
}

export const MlDestinationKindSchema = z
  .enum(MlDestinationKind)
  .describe('Kind of machine-learning destination')
  .meta({ id: 'MlDestinationKind' });

/** Destination kinds whose selection sends media off the operator's network. */
export const CLOUD_ML_DESTINATION_KINDS: ReadonlySet<MlDestinationKind> = new Set([MlDestinationKind.FrameleafCloud]);

/**
 * A kind of work a destination can serve. Capabilities (what a destination can run) and
 * workloads (what a caller asks for) are separate on purpose: a reachable ML URL proves
 * nothing about restoration or Studio profiles, so each workload is admitted on its own.
 */
export enum MlWorkload {
  Face = 'face',
  Clip = 'clip',
  Ocr = 'ocr',
  /** Image description, tagging and NSFW classification. */
  Enrichment = 'enrichment',
  RestorationFaithful = 'restoration-faithful',
  RestorationCreative = 'restoration-creative',
  /** Studio AI features (transcription, captioning, speech, music, interpolation). */
  StudioAi = 'studio-ai',
  /** FL-159: image and video upscaling. Frameleaf Cloud only; no local worker serves it yet. */
  Upscale = 'upscale',
  /**
   * FL-159/FL-162: frame interpolation (Smooth motion). RIFE on a local or LAN restoration worker, or
   * RIFE on Frameleaf Cloud as its own confirmed job (RIFE only: FILM is retired, owner decision 2026-09-27).
   */
  Interpolation = 'interpolation',
  /** FL-159: Studio render on Frameleaf Cloud. Local renders go through enrolled render workers. */
  StudioRender = 'studio-render',
  /**
   * Pet recognition (FL-58): the CLIP text prompts that tell cats and dogs apart. It runs on the
   * ordinary `/predict` container with the configured CLIP model and is routed on its own, so an
   * administrator can keep pet recognition on this network while search runs elsewhere, or the
   * other way round.
   */
  PetRecognition = 'pet-recognition',
}

export const MlWorkloadSchema = z.enum(MlWorkload).describe('Machine-learning workload').meta({ id: 'MlWorkload' });

/**
 * FL-456: the places processing can run, in the order a person puts them. A job runs on the first one
 * that is available and allowed to do its work; when none is, it waits.
 */
export enum MlProcessingSource {
  /** This server's own machine learning (`local` destinations). */
  Local = 'local',
  /** The person's own computers: Frameleaf Desktop helpers and computers added by address (`lan`). */
  Desktops = 'desktops',
  /** Frameleaf Cloud. */
  Cloud = 'cloud',
}

export const MlProcessingSourceSchema = z
  .enum(MlProcessingSource)
  .describe('Where processing can run')
  .meta({ id: 'MlProcessingSource' });

/** FL-456 (owner 2026-10-18): this server first, then the person's computers, then Frameleaf Cloud. */
export const DEFAULT_ML_PROCESSING_ORDER: readonly MlProcessingSource[] = [
  MlProcessingSource.Local,
  MlProcessingSource.Desktops,
  MlProcessingSource.Cloud,
];

/** FL-456: what the settings page says about one place in the processing order. */
export enum MlProcessingSourceState {
  /** It can take work now. */
  Ready = 'ready',
  /** It is set up but did not answer when last checked. */
  NotAnswering = 'not-answering',
  /** It is set up and turned off. */
  TurnedOff = 'turned-off',
  /** Frameleaf Cloud is linked but nobody has agreed to send photos there yet. */
  NeedsPermission = 'needs-permission',
  /** Nothing is set up for it yet. */
  NotSetUp = 'not-set-up',
}

export const MlProcessingSourceStateSchema = z
  .enum(MlProcessingSourceState)
  .describe('Whether a place in the processing order can take work now')
  .meta({ id: 'MlProcessingSourceState' });

/** The workloads the ordinary `/predict` container serves; restoration and Studio need dedicated workers. */
export const LIBRARY_ML_WORKLOADS: readonly MlWorkload[] = [
  MlWorkload.Face,
  MlWorkload.Clip,
  MlWorkload.Ocr,
  MlWorkload.Enrichment,
  MlWorkload.PetRecognition,
];

/**
 * The workloads Frameleaf Cloud may always be allowed (FL-146, FL-159): descriptions, upscaling,
 * restoration, Studio AI and interpolation. Studio exports render at home only (this server or a
 * home-network worker). Smart search and faces are `FRAMELEAF_CLOUD_CATALOG_WORKLOADS`; text
 * recognition and pet recognition stay on this network.
 */
export const FRAMELEAF_CLOUD_ML_WORKLOADS: readonly MlWorkload[] = [
  MlWorkload.Enrichment,
  MlWorkload.Upscale,
  MlWorkload.RestorationFaithful,
  MlWorkload.RestorationCreative,
  MlWorkload.StudioAi,
  MlWorkload.Interpolation,
];

/**
 * FL-455: smart search (image embeddings) and faces (detection and recognition) may run on Frameleaf
 * Cloud only while its catalogue offers exactly this server's pinned model for them
 * (`cloud-model-identity.ts`) and the feature has its own consent. Search text is always encoded on
 * this network.
 */
export const FRAMELEAF_CLOUD_CATALOG_WORKLOADS: readonly MlWorkload[] = [MlWorkload.Clip, MlWorkload.Face];

/** Every workload a Frameleaf Cloud destination may be allowed (FL-455). */
export const FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS: readonly MlWorkload[] = [
  ...FRAMELEAF_CLOUD_ML_WORKLOADS,
  ...FRAMELEAF_CLOUD_CATALOG_WORKLOADS,
];

/** The workloads only the separate restoration worker serves (FL-114, FL-72, FL-162 Smooth motion). */
export const RESTORATION_ML_WORKLOADS: readonly MlWorkload[] = [
  MlWorkload.RestorationFaithful,
  MlWorkload.RestorationCreative,
  MlWorkload.Interpolation,
];

/**
 * What a worker is for, from the workloads it is allowed to run (FL-72). Library analysis and
 * restoration never share a worker: a destination may not allow both, and a restoration is
 * refused on any endpoint library analysis is routed to, so a long restoration cannot hold the
 * hardware library analysis needs.
 */
export enum MlWorkerRole {
  LibraryAnalysis = 'library-analysis',
  Restoration = 'restoration',
  Studio = 'studio',
  /** Allowed both library-analysis and restoration workloads; restoration is refused on it. */
  Mixed = 'mixed',
  Unassigned = 'unassigned',
}

export const MlWorkerRoleSchema = z.enum(MlWorkerRole).describe('What a worker is for').meta({ id: 'MlWorkerRole' });

/**
 * One worker's state in the inventory (FL-72). Reachability, model support and acceleration
 * are separate facts; this names the most useful combination for the administrator.
 */
export enum MlWorkerReadiness {
  /** Never checked, or no evidence yet. */
  Unknown = 'unknown',
  /** Turned off by the administrator, or revoked. */
  Disabled = 'disabled',
  /** Did not answer the last check, or has no address to check. */
  Unreachable = 'unreachable',
  /** Answered, but serves none of the work it is allowed to run. */
  NotServing = 'not-serving',
  /** Serves its work on the CPU only. */
  Cpu = 'cpu',
  /** Serves its work and reported an accelerator, or did not report its hardware at all. */
  ModelReady = 'model-ready',
}

export const MlWorkerReadinessSchema = z
  .enum(MlWorkerReadiness)
  .describe('State of one worker in the inventory')
  .meta({ id: 'MlWorkerReadiness' });

export enum MlWorkerAcceleration {
  Unknown = 'unknown',
  Cpu = 'cpu',
  Gpu = 'gpu',
}

export const MlWorkerAccelerationSchema = z
  .enum(MlWorkerAcceleration)
  .describe('Acceleration a worker reported on its last check')
  .meta({ id: 'MlWorkerAcceleration' });

/** Where an inventory entry comes from. */
export enum WorkerInventorySource {
  MlDestination = 'ml-destination',
  RenderWorker = 'render-worker',
}

export const WorkerInventorySourceSchema = z
  .enum(WorkerInventorySource)
  .describe('Where an inventory entry comes from')
  .meta({ id: 'WorkerInventorySource' });

/** How a worker's credential is held; the credential itself is never returned. */
export enum WorkerCredentialState {
  None = 'none',
  Stored = 'stored',
  /** Frameleaf Cloud: short-lived tokens minted from this server's key; nothing is stored. */
  Managed = 'managed',
  /** An enrolled render worker's hashed secret. */
  Enrolled = 'enrolled',
}

export const WorkerCredentialStateSchema = z
  .enum(WorkerCredentialState)
  .describe('How a worker credential is held')
  .meta({ id: 'WorkerCredentialState' });

export enum MlDestinationHealth {
  Healthy = 'healthy',
  Unhealthy = 'unhealthy',
  Unknown = 'unknown',
}

export const MlDestinationHealthSchema = z
  .enum(MlDestinationHealth)
  .describe('Last probed health of a machine-learning destination')
  .meta({ id: 'MlDestinationHealth' });

/** Why a selection was refused. Every value is a refusal; there is no "fell back" outcome. */
export enum MlAdmissionRefusal {
  DestinationMissing = 'destination-missing',
  DestinationDisabled = 'destination-disabled',
  WorkloadNotRouted = 'workload-not-routed',
  WorkloadNotAllowed = 'workload-not-allowed',
  WorkloadNotServed = 'workload-not-served',
  ConsentMissing = 'consent-missing',
  /** No owner-approved disclosure exists for this Cloud processing workload (FL-201). */
  DisclosurePending = 'disclosure-pending',
  BudgetExceeded = 'budget-exceeded',
  EndpointUnresolved = 'endpoint-unresolved',
  DestinationUnhealthy = 'destination-unhealthy',
  /** A restoration on an endpoint that library analysis is allowed or routed to (FL-72). */
  RoleConflict = 'role-conflict',
  /** Frameleaf Cloud is not configured or linked, turned off, or its gateway did not answer (FL-159). */
  CloudUnavailable = 'cloud-unavailable',
  /** The Frameleaf account has no cloud processing entitlement (FL-159). */
  EntitlementMissing = 'entitlement-missing',
  /** The recorded consent is older than the version Frameleaf Cloud requires now (FL-159). */
  ConsentVersionOutdated = 'consent-version-outdated',
  /** The AI Wallet is empty, or cannot cover the hold for a time-priced job (FL-159). */
  WalletInsufficient = 'wallet-insufficient',
  /** Frameleaf Cloud reported a rate or quota limit (FL-159). */
  QuotaExceeded = 'quota-exceeded',
  /** The chosen model is not in the Frameleaf Cloud catalogue any more, or changed (FL-159). */
  ModelMismatch = 'model-mismatch',
  /** The worker reported its GPU memory and none of its GPUs has enough for the workload (FL-58). */
  InsufficientMemory = 'insufficient-memory',
  /** Frameleaf Cloud refused the request itself as invalid (422 `request-invalid`), not an outage (FL-177). */
  RequestInvalid = 'request-invalid',
}

export const MlAdmissionRefusalSchema = z
  .enum(MlAdmissionRefusal)
  .describe('Reason a destination refused a workload')
  .meta({ id: 'MlAdmissionRefusal' });

/**
 * Pet identity model (FL-58).
 *
 * `PetSpecies` is what the owner says the animal is. A detector may guess a species on
 * a `pet_detection` row, but that guess never becomes the identity's species.
 */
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

export const PetSpeciesSchema = z.enum(PetSpecies).describe('Pet species').meta({ id: 'PetSpecies' });

/** Whether the owner said the pet is in an asset, or said it is not. Both are durable. */
export enum PetObservationState {
  Confirmed = 'confirmed',
  Rejected = 'rejected',
}

export const PetObservationStateSchema = z
  .enum(PetObservationState)
  .describe('Pet observation state')
  .meta({ id: 'PetObservationState' });

/** How the durable decision was made. Neither value makes it less durable. */
export enum PetObservationSource {
  /** The owner drew or named it directly. */
  Manual = 'manual',
  /** The owner accepted, reassigned or rejected a recognition proposal. */
  Review = 'review',
}

export const PetObservationSourceSchema = z
  .enum(PetObservationSource)
  .describe('How a pet observation was recorded')
  .meta({ id: 'PetObservationSource' });

/** Where an owner's run of pet recognition over their library stands (FL-58). */
export enum PetRecognitionRunStatus {
  Queued = 'queued',
  Running = 'running',
  Completed = 'completed',
  Cancelled = 'cancelled',
  Failed = 'failed',
}

export const PetRecognitionRunStatusSchema = z
  .enum(PetRecognitionRunStatus)
  .describe('State of a pet recognition run')
  .meta({ id: 'PetRecognitionRunStatus' });

/**
 * Why pet recognition cannot propose anything right now (FL-58). The destination refusals are the
 * FL-110 admission refusals, so the Pets page and the Processing destinations page say the same
 * thing; the first two are the reasons that come before any destination is considered.
 */
export enum PetRecognitionUnavailableReason {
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
  // FL-159: Frameleaf Cloud refusals, so every destination refusal has a Pets page reason.
  CloudUnavailable = 'cloud-unavailable',
  EntitlementMissing = 'entitlement-missing',
  ConsentVersionOutdated = 'consent-version-outdated',
  WalletInsufficient = 'wallet-insufficient',
  QuotaExceeded = 'quota-exceeded',
  ModelMismatch = 'model-mismatch',
  RequestInvalid = 'request-invalid',
}

export const PetRecognitionUnavailableReasonSchema = z
  .enum(PetRecognitionUnavailableReason)
  .describe('Why pet recognition is unavailable')
  .meta({ id: 'PetRecognitionUnavailableReason' });

/**
 * Documents: text read from photos, and the owner's corrections to it (FL-63).
 *
 * Recognized text (`asset_ocr`) is replaceable model output: reading a photo again deletes and
 * rewrites it. What the owner decides about that text is durable (`asset_document_edit`) and is
 * never written into the recognized rows, so the raw recognition stays inspectable as provenance.
 */
export enum DocumentEditAction {
  /** Accept a suggested field value as it was read. */
  Confirm = 'confirm',
  /** Replace the recognized text, or a field value, with the owner's own. */
  Correct = 'correct',
  /** Set a line or a field suggestion aside. */
  Dismiss = 'dismiss',
}

export const DocumentEditActionSchema = z
  .enum(DocumentEditAction)
  .describe('What the owner decided about recognized text')
  .meta({ id: 'DocumentEditAction' });

/** Values suggested from recognized text. A suggestion is never a verified record. */
export enum DocumentField {
  Date = 'date',
  Total = 'total',
  Reference = 'reference',
  Email = 'email',
  Phone = 'phone',
}

export const DocumentFieldSchema = z
  .enum(DocumentField)
  .describe('A value suggested from recognized text')
  .meta({ id: 'DocumentField' });

export enum DocumentLineStatus {
  /** As the text recognition read it. */
  Recognized = 'recognized',
  /** The owner's correction replaces the recognized text. */
  Corrected = 'corrected',
  /** The owner set the line aside. */
  Dismissed = 'dismissed',
  /**
   * The owner's correction whose recognized line is gone because the photo was read again. It is
   * kept, with its region, and only its owner sees it.
   */
  Kept = 'kept',
}

export const DocumentLineStatusSchema = z
  .enum(DocumentLineStatus)
  .describe('Where the text of a document line comes from')
  .meta({ id: 'DocumentLineStatus' });

export enum DocumentFieldStatus {
  /** Read from the text; not checked by anyone. */
  Suggested = 'suggested',
  Confirmed = 'confirmed',
  Corrected = 'corrected',
  Dismissed = 'dismissed',
}

export const DocumentFieldStatusSchema = z
  .enum(DocumentFieldStatus)
  .describe('Whether a document field is a suggestion or the owner decided it')
  .meta({ id: 'DocumentFieldStatus' });

/**
 * Durable, user-visible media operations (FL-43, FL-104).
 *
 * One persistent job contract covers every long-running workload a person can see in Activity.
 * The kind selects the workload; the immutable `snapshot` on the row carries whatever that
 * workload needs to reproduce the work exactly.
 */
export enum MediaOperationKind {
  /** A Studio project render to a finished file. */
  StudioExport = 'studio_export',
  /** A short Studio preview render; same graph, bounded range. */
  StudioPreview = 'studio_preview',
  /** Internal local source-level reversal; not a timeline clip command. */
  StudioReverseConform = 'studio_reverse_conform',
  /**
   * Speech to text for one Studio clip (protocol 15.1, owner decision 2026-10-09: Whisper). The clip's
   * audio is read on this server and sent only to the ML destination named at submit; the cues are
   * the job's result, and nothing else is kept once it settles.
   */
  StudioTranscription = 'studio_transcription',
  /** Internal library indexing. Its live status and controls use the dedicated speech API. */
  SpeechTranscription = 'speech_transcription',
  /** FL-1758: one video's playback copy, made on a Frameleaf Desktop. Internal, never an Activity row. */
  PlaybackTranscode = 'playback_transcode',
  /**
   * Make a movie (FL-561): the best moments of an album, a memory or a selection, cut on the beat of
   * music made for it or a song from the library, saved as a Studio project.
   */
  StudioMovie = 'studio_movie',
  /**
   * Import a project from another video editor (FL-1542): read the file and find its media, then
   * build one Studio project for each timeline the person picks.
   */
  StudioEditorImport = 'studio_editor_import',
  /**
   * A bounded WebRTC playback session of a stored Studio revision (FL-96): the worker holding the
   * claim streams to the browser that opened it, signalled and authorised through the server. It
   * lives as long as its lease, its keepalive and its bound allow, and never produces a file.
   */
  StudioPreviewStream = 'studio_preview_stream',
  /** A video restoration render. */
  Restoration = 'restoration',
  /** The five-second restoration motion preview a full render must inherit from. */
  RestorationPreview = 'restoration_preview',
  /** A still-image edit recipe render. */
  QuickEdit = 'quick_edit',
  /**
   * A library bulk operation over a frozen set of assets (FL-32). The server applies the action in
   * batches through the same services a single request would use, so it survives the browser.
   */
  Bulk = 'bulk',
  /**
   * A portable Studio project bundle written for download (FL-91): the project document, a
   * manifest with digests, and either references to or copies of the sources it uses.
   */
  StudioBundleExport = 'studio_bundle_export',
  /** A portable Studio project bundle read back into a new project of the importer's (FL-91). */
  StudioBundleImport = 'studio_bundle_import',
  /**
   * An enrichment plan over a frozen set of assets (FL-59): the chosen stages (descriptions, the
   * Locked-content check, reusable video frames, the moment index, optional moment captions) run
   * asset by asset on the destinations pinned at submit, with a per-asset state for every stage.
   */
  EnrichmentPlan = 'enrichment_plan',
  /**
   * Library Care (FL-69): an owner's media health scan, or a search of chosen locations for the
   * originals of missing or damaged media. It records a resume cursor after every batch, so it can
   * pause, survive a restart and carry on where it stopped.
   */
  MediaHealth = 'media_health',
  /**
   * One run of an iCloud Photos connection (FL-68): inventory, transfers and reconciliation. The
   * connection's own tables are its checkpoints, so a claim resumes wherever the last one stopped.
   */
  ICloudSync = 'icloud_sync',
  /**
   * A Google Photos import step (FL-65): scanning staged Takeout sources, or importing the reviewed
   * items into the owner's library. The import it works on is named in the snapshot; every step
   * records what it has done per file, so a resumed or retried run carries on without repeating it.
   */
  TakeoutImport = 'takeout_import',
  /**
   * Physical deduplication (FL-73): an administrator's reviewed plan applied copy by copy. The
   * snapshot freezes exactly the copies the reviewed plan listed with their checksum and reference
   * evidence; every copy is checked again before its file is shared, and the job records each one,
   * so it can pause, survive a restart and carry on without applying anything twice.
   */
  PhysicalDeduplication = 'physical_deduplication',
  /**
   * An external library scan (FL-78): checks the library's import folders are reachable, imports new
   * files, then checks every indexed item against its folder. It records its phase and cursor after
   * every batch, so it can pause, survive a restart and carry on; an unreachable or emptied folder
   * fails the scan instead of marking the library's items missing.
   */
  LibraryScan = 'library_scan',
  /**
   * A preservation package written from a frozen selection of the owner's originals (FL-74):
   * independent copies with checksums, metadata sidecars, albums, people, tags and edit recipes.
   */
  PreservationExport = 'preservation_export',
  /** A preservation package's files checked against its manifest, item by item (FL-74). */
  PreservationVerify = 'preservation_verify',
  /**
   * A package read for restoration (FL-74): verified and compared with the library, item by item,
   * so the owner can review conflicts. Nothing in the library is written.
   */
  PreservationReview = 'preservation_review',
  /** A reviewed package restored into the owner's library, never over an existing original (FL-74). */
  PreservationRestore = 'preservation_restore',
  /**
   * Publication of a validated Studio export (FL-106): the rendered file is checked against the
   * checksum its render reported, every source is checked again for the owner's current access,
   * the union of the sources' Locked and sensitive evidence is installed and only then does the
   * result become a new version, in one transaction. Runs on this server's own workers, never on a
   * render worker, and gets the one automatic retry every job gets.
   */
  StudioExportPublish = 'studio_export_publish',
  /**
   * FL-163 (`CLD-203`): one Frameleaf Cloud description batch, a frozen set of one owner's photos sent as
   * one cloud job. The snapshot pins the destination, model, pack key and idempotency key; the result
   * records the estimate, the cloud job and every photo's input, and the job is polled until it ends.
   */
  CloudDescriptionBatch = 'cloud_description_batch',
  /**
   * FL-455: one Frameleaf Cloud smart search or faces batch, a frozen set of one owner's photos sent as one
   * cloud job (`clip` or `face`, named in the snapshot). Each result is accepted only when it was made by
   * this server's own model, and is stored exactly as this server's own result would be.
   */
  CloudLibraryBatch = 'cloud_library_batch',
  /**
   * FL-162 (`CLD-202`): a Frameleaf Cloud restoration, upscaling or Smooth motion job for one asset,
   * preview or full. The snapshot pins the prepared inputs, model, request, estimate and consent; the
   * result records the cloud job, so a restart resumes it by its id and never submits it twice.
   */
  CloudMlJob = 'cloud_ml_job',
  /**
   * A cloud backup run (FL-160): the database dump, then every original, sidecar and profile image by
   * SHA-256 into the claimed bucket (each unique file uploaded once), then the run's manifest. It
   * records its cursor every 25 assets, so it can pause, survive a restart and resume the same manifest.
   */
  CloudBackup = 'cloud_backup',
  /**
   * A restore from a cloud backup manifest (FL-164): files to `<media>/frameleaf/restore/<id>` for Library
   * Care, one asset back to its place, the database dump into `<media>/backups` for the maintenance
   * restore, or the whole library. Every file is read out of the backup (FL-1676: the backup engine's snapshot)
   * and checked against its SHA-256 before it is written; a mismatch stops the restore with a report.
   */
  CloudRestore = 'cloud_restore',
  BuddyBackup = 'buddy_backup',
  BuddyRestore = 'buddy_restore',
}

export const MediaOperationKindSchema = z
  .enum(MediaOperationKind)
  // Legacy clients decode a closed enum. Internal indexing is never a generic Activity/render response.
  .exclude(['SpeechTranscription', 'PlaybackTranscode'])
  .describe('Media operation kind')
  .meta({ id: 'MediaOperationKind' });

/**
 * The bulk actions the server is willing to run durably (FL-32).
 *
 * Deliberately not the whole selection bar. Anything that only makes sense in the browser tab that
 * asked for it — a download, a shared link the user is about to copy — stays in the browser, and
 * so do moves into and out of the Locked folder, which the person confirms in the unlocked session
 * they are looking at. The worker itself may act on Locked items the owner submitted.
 */
export enum MediaOperationBulkAction {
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
  Delete = 'delete',
  DeletePermanently = 'delete-permanently',
  Restore = 'restore',
  Stack = 'stack',
  Unstack = 'unstack',
  RefreshThumbnails = 'refresh-thumbnails',
  RefreshMetadata = 'refresh-metadata',
  RefreshEncoded = 'refresh-encoded',
  RefreshFaces = 'refresh-faces',
  /** Reassemble a separated Live Photo still + motion video pair (FL-70). */
  RelinkLivePhoto = 'relink-live-photo',
  /** Apply the owner's duplicate review decisions, one complete group at a time (FL-61). */
  ResolveDuplicates = 'resolve-duplicates',
  /** Reverse earlier duplicate review decisions that nothing has changed since (FL-61). */
  UndoDuplicates = 'undo-duplicates',
  /** Library Care (FL-69): point missing originals at a verified exact copy. */
  RelinkMissingMedia = 'relink-missing-media',
  /** Library Care (FL-69): replace confirmed damage with a verified copy, keeping the damaged file. */
  RecoverDamagedMedia = 'recover-damaged-media',
  /** Library Care (FL-69): move confirmed damage to the trash after revalidating it. */
  TrashDamagedMedia = 'trash-damaged-media',
  /** Apply one classification rule to a frozen set of the owner's assets (FL-60). */
  ApplyClassificationRule = 'apply-classification-rule',
}

export const MediaOperationBulkActionSchema = z
  .enum(MediaOperationBulkAction)
  .describe('Bulk action a durable media operation applies')
  .meta({ id: 'MediaOperationBulkAction' });

/**
 * What the owner decided for one duplicate group (FL-61).
 *
 * - `keepers`: keep the chosen photos and move every other photo of the group to the trash.
 * - `keep-all`: every photo stays; the group is dismissed.
 * - `stack`: every photo stays, stacked together with the first keeper (or the first photo) on top.
 */
/**
 * What a classification rule does with a match (FL-60).
 *
 * - `review`: the match is suggested; nothing changes until the owner accepts it.
 * - `tag`: the match joins the rule's smart album and receives the rule-owned tag.
 *
 * Archiving is not an action of its own: it is a separate opt-in (`archive`) that is only stored with
 * the moment the owner consented to it.
 */
export enum ClassificationRuleAction {
  Review = 'review',
  Tag = 'tag',
}

export const ClassificationRuleActionSchema = z
  .enum(ClassificationRuleAction)
  .describe('What a classification rule does with a match')
  .meta({ id: 'ClassificationRuleAction' });

/** Which media a classification rule considers (FL-60). */
export enum ClassificationMediaType {
  Any = 'any',
  Photo = 'photo',
  Video = 'video',
}

export const ClassificationMediaTypeSchema = z
  .enum(ClassificationMediaType)
  .describe('Which media a classification rule considers')
  .meta({ id: 'ClassificationMediaType' });

/**
 * What became of one asset a rule matched (FL-60).
 *
 * - `matched`: applied by the rule; reprocessing may undo it when the asset stops matching.
 * - `suggested`: waiting for the owner's review; nothing has been applied.
 * - `accepted`: the owner kept it. Reprocessing never removes it.
 * - `rejected`: the owner turned it down or undid it by hand. Reprocessing never applies it again.
 */
export enum ClassificationMatchDecision {
  Matched = 'matched',
  Suggested = 'suggested',
  Accepted = 'accepted',
  Rejected = 'rejected',
}

export const ClassificationMatchDecisionSchema = z
  .enum(ClassificationMatchDecision)
  .describe('What became of an asset a classification rule matched')
  .meta({ id: 'ClassificationMatchDecision' });

export enum DuplicateDecisionKind {
  Keepers = 'keepers',
  KeepAll = 'keep-all',
  Stack = 'stack',
}

export const DuplicateDecisionKindSchema = z
  .enum(DuplicateDecisionKind)
  .describe('What the owner decided for a duplicate group')
  .meta({ id: 'DuplicateDecisionKind' });

/**
 * How a duplicate group reads (FL-61). A `burst` is several moments captured in quick succession, not
 * copies of one photo, so its frames are never suggested for the trash.
 */
export enum DuplicateGroupKind {
  Duplicates = 'duplicates',
  Burst = 'burst',
}

export const DuplicateGroupKindSchema = z
  .enum(DuplicateGroupKind)
  .describe('Whether a duplicate group holds copies of one photo or frames of a burst')
  .meta({ id: 'DuplicateGroupKind' });

/** Why a duplicate group cannot be decided from this session (FL-61). */
export enum DuplicateGroupBlock {
  /** Some photos of the group are not shown to this session (suppressed while not unlocked). */
  HiddenMembers = 'hidden-members',
  /** The group holds photos another account owns: only the owner of every photo may decide. */
  OtherOwner = 'other-owner',
}

export const DuplicateGroupBlockSchema = z
  .enum(DuplicateGroupBlock)
  .describe('Why a duplicate group cannot be decided from this session')
  .meta({ id: 'DuplicateGroupBlock' });

/** The evidence behind a keeper suggestion, per photo (FL-61). Translated by the client. */
export enum DuplicateQualityReason {
  OriginalFormat = 'original-format',
  LargestFile = 'largest-file',
  HighestResolution = 'highest-resolution',
  MostMetadata = 'most-metadata',
  CompressedCopy = 'compressed-copy',
  LowerResolution = 'lower-resolution',
}

export const DuplicateQualityReasonSchema = z
  .enum(DuplicateQualityReason)
  .describe('Evidence behind a duplicate keeper suggestion')
  .meta({ id: 'DuplicateQualityReason' });

/** The outcome recorded for one item of a bulk operation. */
export enum MediaOperationItemStatus {
  /** The server applied the action to this item. */
  Ok = 'ok',
  /** Not attempted, or refused before anything changed: no access, or nothing to do. */
  Skipped = 'skipped',
  /** Attempted and rejected. Retryable. */
  Failed = 'failed',
}

export const MediaOperationItemStatusSchema = z
  .enum(MediaOperationItemStatus)
  .describe('Per-item outcome of a bulk media operation')
  .meta({ id: 'MediaOperationItemStatus' });

/**
 * One stage of an enrichment plan (FL-59). Stages that depend on others pull them in: the moment
 * index and moment captions both need the reusable video frames. They run in this order per asset.
 */
export enum EnrichmentStage {
  /** Six evenly spaced, ranked video frames cached for reuse. Never tied to duplicate detection. */
  Frames = 'frames',
  /** The Locked-content (sensitive) check on photos. */
  LockedCheck = 'locked-check',
  /** Generated description and tags. Videos are described from their reusable frames. */
  Description = 'description',
  /** A timestamped search embedding for every reusable frame. */
  MomentIndex = 'moment-index',
  /** Optional generated caption per moment: one extra model request per frame. Off by default. */
  MomentCaptions = 'moment-captions',
}

export const EnrichmentStageSchema = z
  .enum(EnrichmentStage)
  .describe('Enrichment plan stage')
  .meta({ id: 'EnrichmentStage' });

/** Where one asset, or one stage of one asset, stands in an enrichment plan (FL-59). */
export enum EnrichmentItemState {
  Queued = 'queued',
  Running = 'running',
  Skipped = 'skipped',
  Failed = 'failed',
  Completed = 'completed',
  /** The plan was cancelled before this asset was reached. */
  Cancelled = 'cancelled',
}

export const EnrichmentItemStateSchema = z
  .enum(EnrichmentItemState)
  .describe('Enrichment plan item state')
  .meta({ id: 'EnrichmentItemState' });

/** Who made a video moment (FL-59). Refreshing generated results never touches a manual moment. */
export enum VideoMomentSource {
  Generated = 'generated',
  Manual = 'manual',
}

export const VideoMomentSourceSchema = z
  .enum(VideoMomentSource)
  .describe('Video moment source')
  .meta({ id: 'VideoMomentSource' });

/** Why a generated enrichment result no longer describes what it claims to (FL-59). */
export enum EnrichmentStaleReason {
  SourceChanged = 'source-changed',
  IdentityChanged = 'identity-changed',
  ConfigChanged = 'config-changed',
}

export const EnrichmentStaleReasonSchema = z
  .enum(EnrichmentStaleReason)
  .describe('Why a generated result is out of date')
  .meta({ id: 'EnrichmentStaleReason' });

/** How one preview sample went (FL-59). */
export enum EnrichmentPreviewStatus {
  Success = 'success',
  Failed = 'failed',
  Skipped = 'skipped',
}

export const EnrichmentPreviewStatusSchema = z
  .enum(EnrichmentPreviewStatus)
  .describe('Enrichment preview sample status')
  .meta({ id: 'EnrichmentPreviewStatus' });

/** Whether a video has current reusable frames (FL-59). */
export enum VideoMomentIndexState {
  None = 'none',
  Ready = 'ready',
  Stale = 'stale',
}

export const VideoMomentIndexStateSchema = z
  .enum(VideoMomentIndexState)
  .describe('Whether the video has current reusable frames')
  .meta({ id: 'VideoMomentIndexState' });

/** What a moment search hit matched on (FL-59). */
export enum VideoMomentMatch {
  Visual = 'visual',
  Caption = 'caption',
  Transcript = 'transcript',
}

export const VideoMomentMatchSchema = z
  .enum(VideoMomentMatch)
  .describe('What a moment search hit matched on')
  .meta({ id: 'VideoMomentMatch' });

/** FL-1022 / FL-1044: how far Frameleaf has read a video. */
export enum VideoUnderstandingState {
  Waiting = 'waiting',
  Reading = 'reading',
  Ready = 'ready',
  /** Read, and under the length chapters are made for: people only. */
  Short = 'short',
  Failed = 'failed',
}

export const VideoUnderstandingStateSchema = z
  .enum(VideoUnderstandingState)
  .describe('How far Frameleaf has read the video')
  .meta({ id: 'VideoUnderstandingState' });

/**
 * The durable state machine. `cancelling` is a real persisted state: the request is recorded
 * before the worker answers, so a cancel survives a restart and the remote acknowledgement is
 * still expected afterwards.
 */
export enum MediaOperationStatus {
  Queued = 'queued',
  Preparing = 'preparing',
  Rendering = 'rendering',
  Validating = 'validating',
  Completed = 'completed',
  Cancelling = 'cancelling',
  Cancelled = 'cancelled',
  Failed = 'failed',
  /**
   * Held by its owner (FL-104, owner request September 23, 2026). No worker claims a paused job;
   * resuming puts it back in the queue and the next claim carries on from its checkpoints.
   */
  Paused = 'paused',
}

export const MediaOperationStatusSchema = z
  .enum(MediaOperationStatus)
  .describe('Media operation status')
  .meta({ id: 'MediaOperationStatus' });

/**
 * Where the work runs. Always explicit and immutable for the life of a job: losing a local GPU
 * never promotes a job to the cloud, and changing the destination means a new job.
 */
export enum MediaOperationDestination {
  /** This server's own hardware. */
  Local = 'local',
  /** A qualified worker on the home network. */
  Lan = 'lan',
  /** Frameleaf Cloud (FL-159). Chosen by the person, never as a fallback. */
  FrameleafCloud = 'frameleaf-cloud',
}

export const MediaOperationDestinationSchema = z
  .enum(MediaOperationDestination)
  .describe('Media operation destination')
  .meta({ id: 'MediaOperationDestination' });

/** The state of one checkpointed chunk of a render. */
export enum MediaOperationCheckpointState {
  /** Claimed or planned, not yet proven. */
  Pending = 'pending',
  /** Rendered and validated; reusable when every digest still matches. */
  Complete = 'complete',
  /** Known not to describe the current inputs; never reusable. */
  Invalid = 'invalid',
}

export const MediaOperationCheckpointStateSchema = z
  .enum(MediaOperationCheckpointState)
  .describe('Media operation checkpoint state')
  .meta({ id: 'MediaOperationCheckpointState' });

/**
 * Revision-bound Studio preview frames (FL-96, `STU-402`).
 *
 * The quality tier is chosen by the client and is part of the store key, so switching quality
 * produces a different frame rather than reusing one rendered at another tier. `draft` exists
 * for scrubbing and is explicitly not a colour authority.
 */
export enum StudioPreviewQuality {
  /** Fast, reduced-precision scrub frame. Never used for inspection or as an export source. */
  Draft = 'draft',
  /** The ordinary paused-playhead frame. */
  Standard = 'standard',
  /** Full-precision inspection frame for scopes and pixel checks. */
  Full = 'full',
}

export const StudioPreviewQualitySchema = z
  .enum(StudioPreviewQuality)
  .describe('Studio preview quality')
  .meta({ id: 'StudioPreviewQuality' });

/**
 * The life of one stored preview frame.
 *
 * `superseded` is a real persisted state rather than a deletion: a frame whose revision has
 * advanced must keep answering "stale" for as long as anyone can still ask for it, because the
 * honest answer to a stale request is a refusal, not a miss.
 */
export enum StudioPreviewStatus {
  /** Recorded, not yet handed to a worker. */
  Pending = 'pending',
  /** A worker holds the render. */
  Rendering = 'rendering',
  /** A validated frame is on disk and may be delivered. */
  Ready = 'ready',
  /** The project revision advanced past this frame. Refused, never served. */
  Superseded = 'superseded',
  /** The render failed; the reason is in the operation. */
  Failed = 'failed',
  /** Retention removed the frame. The row survives so the answer stays "gone", not "missing". */
  Evicted = 'evicted',
}

export const StudioPreviewStatusSchema = z
  .enum(StudioPreviewStatus)
  .describe('Studio preview status')
  .meta({ id: 'StudioPreviewStatus' });

/**
 * Render worker admission (FL-95 `STU-401`).
 *
 * A worker is an identity an administrator enrolled, not a machine that showed up. It is
 * either active or revoked; there is no "pending" because a worker that has not been admitted
 * simply has no session, and an admission that fails is an audit row, not a worker state.
 */
export enum RenderWorkerStatus {
  Active = 'active',
  Revoked = 'revoked',
}

export const RenderWorkerStatusSchema = z
  .enum(RenderWorkerStatus)
  .describe('Render worker status')
  .meta({ id: 'RenderWorkerStatus' });

/** What the audit trail records about a worker. Never a secret, never media. */
export enum RenderWorkerAuditEvent {
  /** An administrator created the identity. */
  Enrolled = 'enrolled',
  /** A worker presented a valid enrolment secret and fresh evidence and received a session. */
  Admitted = 'admitted',
  /** Admission was refused; `reason` says why. */
  Refused = 'refused',
  /** A claim was refused at admission time by a worker, user or hardware limit. */
  ClaimRefused = 'claim_refused',
  /** A running operation was stopped because it exceeded a limit. */
  LimitExceeded = 'limit_exceeded',
  /** An administrator revoked the worker; every session it held is dead. */
  Revoked = 'revoked',
  /** An administrator changed the worker's limits or scopes. */
  Updated = 'updated',
  /**
   * FL-95: the worker reported that its GPU was lost mid-job. Every session it held is revoked, so
   * it must present fresh conformance evidence before it is given anything again.
   */
  DeviceLost = 'device_lost',
}

export const RenderWorkerAuditEventSchema = z
  .enum(RenderWorkerAuditEvent)
  .describe('Render worker audit event')
  .meta({ id: 'RenderWorkerAuditEvent' });

/**
 * Why a worker was turned away. Stable codes: the admin page turns them into messages, and
 * the same code is written on a refused operation so its owner sees why it is still queued.
 */
export enum RenderWorkerRefusalReason {
  InvalidCredential = 'invalid_credential',
  WorkerRevoked = 'worker_revoked',
  SessionExpired = 'session_expired',
  /** The conformance evidence is older than the worker's configured maximum age. */
  ConformanceStale = 'conformance_stale',
  /** The evidence has been presented before; a replayed report is not fresh evidence. */
  ConformanceReplayed = 'conformance_replayed',
  /** The engine or patch digest the worker reports is not the one it was enrolled with. */
  EngineDigestMismatch = 'engine_digest_mismatch',
  /** A software or fallback renderer was reported where a GPU is required. */
  SoftwareRenderer = 'software_renderer',
  /** The worker's destination is not the destination the operation was submitted to. */
  DestinationMismatch = 'destination_mismatch',
  /** The operation names a worker and this is not it. */
  WorkerMismatch = 'worker_mismatch',
  /** The operation kind is outside the worker's admitted scopes. */
  ScopeExceeded = 'scope_exceeded',
  /** The worker already holds as many operations as it is allowed. */
  WorkerConcurrency = 'worker_concurrency_exceeded',
  /** The operation's owner already has as many operations running as they are allowed. */
  UserConcurrency = 'user_concurrency_exceeded',
  /** The operation needs more GPU memory than the worker was admitted with. */
  GpuMemoryInsufficient = 'gpu_memory_insufficient',
  WallClockExceeded = 'wall_clock_exceeded',
  OutputBytesExceeded = 'output_bytes_exceeded',
  /** The chosen destination reports itself unavailable. */
  DestinationUnavailable = 'destination_unavailable',
  /** FL-90 refused at least one graph resource; a render needs a complete manifest. */
  ManifestIncomplete = 'manifest_incomplete',
  /**
   * FL-95: the operation's output needs an encoder or a container the session's conformance check
   * did not verify.
   */
  CodecUnsupported = 'codec_unsupported',
}

export const RenderWorkerRefusalReasonSchema = z
  .enum(RenderWorkerRefusalReason)
  .describe('Render worker refusal reason')
  .meta({ id: 'RenderWorkerRefusalReason' });

export enum ApiCustomExtension {
  Permission = 'x-immich-permission',
  AdminOnly = 'x-immich-admin-only',
  History = 'x-immich-history',
  State = 'x-immich-state',
  Required = 'x-immich-required',
}

export enum MetadataKey {
  AuthRoute = 'auth_route',
  ApiKeySecurity = 'api_key',
  EventConfig = 'event_config',
  JobConfig = 'job_config',
  /** FL-161: the `@RateLimited()` rule of a route. */
  RateLimit = 'rate_limit',
  /** FL-161: a route that sends originals, archives or database backups, refused over the relay by default. */
  OriginalTransfer = 'original_transfer',
  /** FL-161: a route (or controller) for machines on the home network only, refused over remote access. */
  HomeNetworkOnly = 'home_network_only',
  /** FL-161: a route counted against the higher remote-access media ceiling (thumbnails and previews). */
  RemoteMediaCeiling = 'remote_media_ceiling',
  /** FL-161: a route any valid session may reach through remote access (signing out). */
  RemoteSignInExempt = 'remote_sign_in_exempt',
}

/**
 * FL-235: a person's role on this server, reported by `GET /users/me`.
 *
 * - `owner`: an administrator whose Frameleaf account owns this server's Frameleaf Cloud link
 *   (`frameleaf_access` `owner`);
 * - `admin`: any other administrator;
 * - `user`: a person with their own library, including everyone Frameleaf Cloud invited to this
 *   server (owner decision, 2026-10-01: an invitation gives its own account, never a read-only role).
 */
export enum ServerRole {
  Owner = 'owner',
  Admin = 'admin',
  User = 'user',
}

export enum RouteKey {
  Asset = 'assets',
  User = 'users',
}

export enum CacheControl {
  PrivateWithCache = 'private_with_cache',
  PrivateWithoutCache = 'private_without_cache',
  PrivateImmutable = 'private_immutable',
  None = 'none',
}

export enum ImmichTelemetry {
  Host = 'host',
  Api = 'api',
  Io = 'io',
  Repo = 'repo',
  Job = 'job',
}

export enum ExifOrientation {
  Horizontal = 1,
  MirrorHorizontal = 2,
  Rotate180 = 3,
  MirrorVertical = 4,
  MirrorHorizontalRotate270CW = 5,
  Rotate90CW = 6,
  MirrorHorizontalRotate90CW = 7,
  Rotate270CW = 8,
}

/** ITU-T H.273 colour primaries codes. */
export enum ColorPrimaries {
  Reserved = 0,
  Bt709 = 1,
  Unknown = 2,
  Bt470M = 4,
  Bt470Bg = 5,
  Smpte170M = 6,
  Smpte240M = 7,
  Film = 8,
  Bt2020 = 9,
  Smpte428 = 10,
  Smpte431 = 11,
  Smpte432 = 12,
  Ebu3213 = 22,
}

/** ITU-T H.273 transfer characteristics codes. */
export enum ColorTransfer {
  Reserved = 0,
  Bt709 = 1,
  Unknown = 2,
  Bt470M = 4,
  Bt470Bg = 5,
  Smpte170M = 6,
  Smpte240M = 7,
  Linear = 8,
  Log100 = 9,
  Log316 = 10,
  Iec6196624 = 11,
  Bt1361E = 12,
  Iec6196621 = 13,
  Bt202010 = 14,
  Bt202012 = 15,
  Smpte2084 = 16,
  Smpte428 = 17,
  AribStdB67 = 18,
}

/** ITU-T H.273 matrix coefficients codes. */
export enum ColorMatrix {
  Gbr = 0,
  Bt709 = 1,
  Unknown = 2,
  Reserved = 3,
  Fcc = 4,
  Bt470Bg = 5,
  Smpte170M = 6,
  Smpte240M = 7,
  Ycgco = 8,
  Bt2020Nc = 9,
  Bt2020C = 10,
  Smpte2085 = 11,
  ChromaDerivedNc = 12,
  ChromaDerivedC = 13,
  Ictcp = 14,
}

/** H.264 `profile_idc` values. */
// H.264 has a few profiles that have the same value but different names, included so lookup by name works
export enum H264Profile {
  ConstrainedBaseline = 66,
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  Baseline = 66,
  Main = 77,
  Extended = 88,
  ConstrainedHigh = 100,
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  ProgressiveHigh = 100,
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
  High = 100,
  High10 = 110,
  High422 = 122,
  High444Predictive = 244,
}

/** HEVC `profile_idc` values. */
export enum HevcProfile {
  Main = 1,
  Main10 = 2,
  MainStillPicture = 3,
  Rext = 4,
}

/** AV1 `seq_profile` values. */
export enum Av1Profile {
  Main = 0,
  High = 1,
  Professional = 2,
}

/** MPEG-4 Audio Object Type values for AAC. */
export enum AacProfile {
  Main = 1,
  Lc = 2,
  Ssr = 3,
  Ltp = 4,
  HeAac = 5,
  Ld = 23,
  HeAacv2 = 29,
  Eld = 39,
  XheAac = 42,
}

/** Dolby Vision bitstream profile numbers from the DOVI configuration record. */
export enum DvProfile {
  Dvhe03 = 3,
  Dvhe04 = 4,
  Dvhe05 = 5,
  Dvhe07 = 7,
  Dvhe08 = 8,
  Dvav09 = 9,
  Dav110 = 10,
}

/**
 * Dolby Vision base-layer signal-compatibility ID from the DOVI configuration record.
 * Identifies what the base HEVC/AVC layer renders as on a non-DV decoder.
 */
export enum DvSignalCompatibility {
  None = 0,
  Hdr10 = 1,
  Sdr709 = 2,
  Hlg = 4,
  Sdr2020 = 6,
}

export enum DatabaseExtension {
  Cube = 'cube',
  EarthDistance = 'earthdistance',
  Vector = 'vector',
}

export enum BootstrapEventPriority {
  // Database service should be initialized before anything else, most other services need database access
  DatabaseService = -200,
  // Detect and configure the media location before jobs are queued which may use it
  StorageService = -195,
  // Other services may need to queue jobs on bootstrap.
  JobService = -190,
  // Initialize config after other bootstrap services, stop other services from using config on bootstrap
  SystemConfig = 100,
  PluginSync = 190,
  // Load plugins into memory after sync
  PluginLoad = 200,
}

export enum QueueName {
  ThumbnailGeneration = 'thumbnailGeneration',
  MetadataExtraction = 'metadataExtraction',
  VideoConversion = 'videoConversion',
  FaceDetection = 'faceDetection',
  FacialRecognition = 'facialRecognition',
  SmartSearch = 'smartSearch',
  DuplicateDetection = 'duplicateDetection',
  VideoDuplicateDetection = 'videoDuplicateDetection',
  BackgroundTask = 'backgroundTask',
  StorageTemplateMigration = 'storageTemplateMigration',
  Migration = 'migration',
  Search = 'search',
  Sidecar = 'sidecar',
  Library = 'library',
  Notification = 'notifications',
  BackupDatabase = 'backupDatabase',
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

export const QueueNameSchema = z.enum(QueueName).describe('Queue name').meta({ id: 'QueueName' });

export enum QueueJobStatus {
  Active = 'active',
  Failed = 'failed',
  Complete = 'completed',
  Delayed = 'delayed',
  Waiting = 'waiting',
  Paused = 'paused',
}

export const QueueJobStatusSchema = z.enum(QueueJobStatus).describe('Queue job status').meta({ id: 'QueueJobStatus' });

/**
 * FL-71: where a queue job runs, for the Job manager's Worker column: the server itself, or the
 * machine-learning destination (local container, a LAN machine or Frameleaf Cloud) its workload is routed to.
 */
export enum QueueJobWorkerKind {
  Server = 'server',
  Local = 'local',
  Lan = 'lan',
  FrameleafCloud = 'frameleaf-cloud',
}

export const QueueJobWorkerKindSchema = z
  .enum(QueueJobWorkerKind)
  .describe('Where a queue job runs')
  .meta({ id: 'QueueJobWorkerKind' });

export enum JobName {
  MediaImport = 'media-import',
  ICloudSync = 'ICloudSync',
  ICloudRelations = 'ICloudRelations',
  /** FL-79: the nightly local analytics collector, with its retention and downsampling. */
  AnalyticsCollect = 'AnalyticsCollect',

  AssetDelete = 'AssetDelete',
  AssetDeleteCheck = 'AssetDeleteCheck',
  AssetDetectFacesQueueAll = 'AssetDetectFacesQueueAll',
  AssetDetectFaces = 'AssetDetectFaces',
  FaceEyeScoreQueueAll = 'FaceEyeScoreQueueAll',
  FaceEyeScore = 'FaceEyeScore',
  AssetDetectDuplicatesQueueAll = 'AssetDetectDuplicatesQueueAll',
  AssetDetectDuplicates = 'AssetDetectDuplicates',
  DuplicateResolutionLifecycle = 'DuplicateResolutionLifecycle',
  /** @deprecated FL-651 replaced the sampled CLIP frames: a queued job changes nothing. */
  AssetGenerateVideoDuplicateFramesQueueAll = 'AssetGenerateVideoDuplicateFramesQueueAll',
  /** @deprecated FL-651 replaced the sampled CLIP frames: a queued job changes nothing. */
  AssetGenerateVideoDuplicateFrames = 'AssetGenerateVideoDuplicateFrames',
  /** FL-651: timeline hashes from the seek-bar filmstrip, which video look-alikes are confirmed with. */
  AssetVideoFingerprintQueueAll = 'AssetVideoFingerprintQueueAll',
  AssetVideoFingerprint = 'AssetVideoFingerprint',
  AssetEditThumbnailGeneration = 'AssetEditThumbnailGeneration',
  AssetDevelopRender = 'AssetDevelopRender',
  DevelopImport = 'DevelopImport',
  /** FL-923: cut the confirmed prints out of a flatbed scan as new photos. */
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
  /** FL-97: make the Studio HDR intermediate of one HDR video. */
  StudioHdrProxyGenerate = 'StudioHdrProxyGenerate',
  AssetEmptyTrash = 'AssetEmptyTrash',
  AssetExtractMetadataQueueAll = 'AssetExtractMetadataQueueAll',
  AssetExtractMetadata = 'AssetExtractMetadata',
  AssetFileMigration = 'AssetFileMigration',
  AssetGenerateThumbnailsQueueAll = 'AssetGenerateThumbnailsQueueAll',
  AssetGenerateThumbnails = 'AssetGenerateThumbnails',
  BestPhotosScoreQueueAll = 'BestPhotosScoreQueueAll',
  BestPhotosScore = 'BestPhotosScore',

  MediaHealthScanMissing = 'MediaHealthScanMissing',
  MediaHealthLocateMissing = 'MediaHealthLocateMissing',
  MediaHealthScanCorrupt = 'MediaHealthScanCorrupt',
  MediaHealthDeleteCorrupt = 'MediaHealthDeleteCorrupt',
  /** FL-1337: check one damaged or missing file and fix what can be fixed by itself, step by step. */
  MediaHealthFixAsset = 'MediaHealthFixAsset',
  /** FL-1472: an upload of a damaged photo's own bytes takes the damaged file's place. */
  MediaHealthPutBackUpload = 'MediaHealthPutBackUpload',

  AuditTableCleanup = 'AuditTableCleanup',

  DatabaseBackup = 'DatabaseBackup',

  FacialRecognitionQueueAll = 'FacialRecognitionQueueAll',
  FacialRecognition = 'FacialRecognition',

  FileDelete = 'FileDelete',
  FileMigrationQueueAll = 'FileMigrationQueueAll',

  // Locked encryption
  LockedSeal = 'LockedSeal',
  LockedUnseal = 'LockedUnseal',
  LockedRewrap = 'LockedRewrap',
  LockedSweep = 'LockedSweep',

  /** FL-833: the daily legacy contact check (claim reminders, and releases whose wait has passed). */
  LegacyClaimRelease = 'LegacyClaimRelease',

  /** FL-1065: makes a print order's files and hands it to the lab. */
  PrintOrderRender = 'PrintOrderRender',
  /** FL-1065: the nightly print order status check, and the 30-day trash of book and calendar drafts. */
  PrintOrderSync = 'PrintOrderSync',

  LibraryDeleteCheck = 'LibraryDeleteCheck',
  LibraryDelete = 'LibraryDelete',
  LibraryRemoveAsset = 'LibraryRemoveAsset',
  LibrarySyncAssetsQueueAll = 'LibraryScanAssetsQueueAll',
  LibrarySyncAssets = 'LibrarySyncAssets',
  LibrarySyncFilesQueueAll = 'LibrarySyncFilesQueueAll',
  LibrarySyncFiles = 'LibrarySyncFiles',
  LibraryScanQueueAll = 'LibraryScanQueueAll',
  /** Drains queued external library scans (FL-78); the scan itself is a durable media operation. */
  LibraryScanRun = 'LibraryScanRun',
  /** FL-838: keeps a library's folder albums in step with its folders, after each scan and when turned on. */
  LibraryFolderAlbumSync = 'LibraryFolderAlbumSync',

  HlsSessionCleanup = 'HlsSessionCleanup',

  MemoryCleanup = 'MemoryCleanup',
  MemoryGenerate = 'MemoryGenerate',
  LandmarkMatchAll = 'LandmarkMatchAll',
  LandmarkInfer = 'LandmarkInfer',
  /** FL-987: links located items to the places their stored names came from, a slice at a time. */
  PlaceNameBackfill = 'PlaceNameBackfill',
  /** FL-804: reads C2PA content credentials for existing assets in low-priority slices during allowed hours. */
  ContentCredentialsBackfill = 'ContentCredentialsBackfill',
  AlbumSuggestionAutoAdd = 'AlbumSuggestionAutoAdd',
  AlbumSuggestionOutfit = 'AlbumSuggestionOutfit',
  AlbumCleanupScan = 'AlbumCleanupScan',
  AlbumCleanupApply = 'AlbumCleanupApply',
  // FL-912: the Date & Time Doctor, one scan per owner
  DateDoctorScan = 'DateDoctorScan',
  DateDoctorScanQueueAll = 'DateDoctorScanQueueAll',
  // FL-925: read one staged location history file into its owner's places
  LocationHistoryImport = 'LocationHistoryImport',
  // FL-964: propose, apply and undo locations from location history, one run at a time
  LocationFillPropose = 'LocationFillPropose',
  LocationFillApply = 'LocationFillApply',
  LocationFillUndo = 'LocationFillUndo',
  MemoryExport = 'MemoryExport',

  NotificationsCleanup = 'NotificationsCleanup',

  NotifyUserSignup = 'NotifyUserSignup',
  NotifyAlbumInvite = 'NotifyAlbumInvite',
  NotifyAlbumUpdate = 'NotifyAlbumUpdate',

  UserDelete = 'UserDelete',
  UserDeleteCheck = 'UserDeleteCheck',
  UserSyncUsage = 'UserSyncUsage',
  /** FL-814: sign out accounts whose access ended (internal, not in the public job list). */
  UserAccessEnd = 'UserAccessEnd',

  PersonCleanup = 'PersonCleanup',
  PersonFileMigration = 'PersonFileMigration',
  ProfileImageRepair = 'profile-image-repair',
  PersonGenerateThumbnail = 'PersonGenerateThumbnail',
  PersonIdentityRefresh = 'PersonIdentityRefresh',

  SessionCleanup = 'SessionCleanup',

  SendMail = 'SendMail',

  SidecarQueueAll = 'SidecarQueueAll',
  SidecarCheck = 'SidecarCheck',
  SidecarWrite = 'SidecarWrite',

  SmartSearchQueueAll = 'SmartSearchQueueAll',
  SmartSearch = 'SmartSearch',
  SmartSearchPostprocess = 'SmartSearchPostprocess',
  AssetMetadataPostprocess = 'AssetMetadataPostprocess',
  ImageEnrichmentPostprocess = 'ImageEnrichmentPostprocess',

  StorageTemplateMigration = 'StorageTemplateMigration',
  StorageTemplateMigrationSingle = 'StorageTemplateMigrationSingle',
  /** @deprecated FL-413 retired the per-account deduplication: a queued job changes nothing. */
  PhysicalDeduplicationMigrationDryRun = 'PhysicalDeduplicationMigrationDryRun',
  /** @deprecated FL-413 retired the per-account deduplication: a queued job changes nothing. */
  PhysicalDeduplicationMigrationApply = 'PhysicalDeduplicationMigrationApply',
  /** FL-413: identical files stored once, photos merged, orphans recovered; resumable, on the storage queue. */
  IdenticalFilesCheck = 'IdenticalFilesCheck',

  TagCleanup = 'TagCleanup',
  /** FL-667: once after upgrade, removes filler tags AI descriptions added before FL-659's stop list. */
  DescriptionFillerTagCleanup = 'DescriptionFillerTagCleanup',

  VersionCheck = 'VersionCheck',

  /** FL-155: the Frameleaf Cloud check-in, every five minutes plus jitter while linked. */
  FrameleafHeartbeat = 'FrameleafHeartbeat',
  /** FL-156: the daily Frameleaf licence certificate refresh, with jitter. */
  FrameleafLicenseRefresh = 'FrameleafLicenseRefresh',
  /**
   * FL-163: one pass over Frameleaf Cloud description batches: automatic batching of new photos, then
   * every batch's next step (estimate, submit, poll, cancel, settle).
   */
  CloudMlDescriptionBatch = 'CloudMlDescriptionBatch',
  /** FL-455: one pass over Frameleaf Cloud smart search and faces batches: batching, then each batch's next step. */
  CloudMlLibraryBatch = 'CloudMlLibraryBatch',
  /** FL-164: the cloud backup schedule's tick: queue a backup run unless an operation is in progress. */
  CloudBackupSchedule = 'CloudBackupSchedule',
  /** FL-362: the one backup schedule's tick: back up each place that is on, one after another. */
  BackupSequence = 'BackupSequence',
  /** FL-363: the overnight schedule's tick: run each night step that is due, one after another. */
  OvernightSequence = 'OvernightSequence',
  /** FL-164: the hourly check that queues the weekly sample or the monthly full verification when due. */
  CloudBackupVerify = 'CloudBackupVerify',
  /** FL-228: one push notice, encrypted per device and handed to the Frameleaf push gateway. */
  PushDeliver = 'PushDeliver',
  /** FL-228: the nightly wake-up of devices whose phone backup went stale. */
  PushBackupStaleCheck = 'PushBackupStaleCheck',
  /** FL-326: copy one partnership's library to the partner, in resumable batches. */
  PartnerBackfill = 'PartnerBackfill',
  /** FL-326: copy one asset into a partner's library. */
  PartnerCopyAsset = 'PartnerCopyAsset',
  /** FL-326: copy one album into a partner's library. */
  PartnerCopyAlbum = 'PartnerCopyAlbum',
  /** FL-326: push a source's edits into every copy that still follows it. */
  PartnerPropagate = 'PartnerPropagate',

  // OCR
  OcrQueueAll = 'OcrQueueAll',
  Ocr = 'Ocr',

  // Image enrichment
  ImageDescriptionQueueAll = 'ImageDescriptionQueueAll',
  ImageDescription = 'ImageDescription',
  VideoMomentCaptions = 'VideoMomentCaptions',
  /** FL-1022 / FL-1044: read the people and chapters of one video, and of every video still to read. */
  VideoUnderstandingQueueAll = 'VideoUnderstandingQueueAll',
  VideoUnderstanding = 'VideoUnderstanding',
  VideoUnderstandingRematch = 'VideoUnderstandingRematch',
  NsfwDetectionQueueAll = 'NsfwDetectionQueueAll',
  NsfwDetection = 'NsfwDetection',

  // Pet recognition (FL-58)
  PetRecognitionQueueAll = 'PetRecognitionQueueAll',
  PetRecognition = 'PetRecognition',
  PetRecognitionNearest = 'PetRecognitionNearest',

  // FL-953: automatic burst stacks
  AutoStackQueueAll = 'AutoStackQueueAll',
  AutoStack = 'AutoStack',

  // Smart albums
  SmartAlbumReevaluateAll = 'SmartAlbumReevaluateAll',
  SmartAlbumReevaluate = 'SmartAlbumReevaluate',

  // Workflow
  WorkflowAssetTrigger = 'WorkflowAssetTrigger',
  /** FL-819: one Frameleaf event, handed to each of its owner's workflows that start on it. */
  WorkflowEventDispatch = 'WorkflowEventDispatch',
  /** FL-819: one workflow run for one Frameleaf event. */
  WorkflowEventTrigger = 'WorkflowEventTrigger',

  // Integrity
  IntegrityUntrackedFilesQueueAll = 'IntegrityUntrackedFilesQueueAll',
  IntegrityUntrackedFiles = 'IntegrityUntrackedFiles',
  IntegrityUntrackedFilesRefresh = 'IntegrityUntrackedRefresh',
  IntegrityMissingFilesQueueAll = 'IntegrityMissingFilesQueueAll',
  IntegrityMissingFiles = 'IntegrityMissingFiles',
  IntegrityMissingFilesRefresh = 'IntegrityMissingFilesRefresh',
  IntegrityChecksumFiles = 'IntegrityChecksumFiles',
  IntegrityChecksumFilesRefresh = 'IntegrityChecksumFilesRefresh',
  IntegrityDeleteReportType = 'IntegrityDeleteReportType',
  IntegrityDeleteReports = 'IntegrityDeleteReports',
}

// Internal jobs stay out of the public enum, which strict native decoders reject new values of:
// photography jobs are observed through the scoped workflow API, FL-650's seek-bar preview
// warm-up is a background cache fill nobody watches, FL-651's video fingerprints run on the video
// duplicate queue, observed as that queue, FL-667's filler-tag clean-up runs once, and FL-721's
// Locked encryption jobs are observed through the Locked encryption status. Landmark inference
// is observed through asset details rather than the public job catalogue, and FL-1092's album auto-add
// and FL-1094's outfit crops through the album itself. FL-819's workflow event jobs are observed
// through the workflow's run history. FL-838's folder album sync is observed through the albums it keeps.
// FL-987's place-name backfill is a background fill nobody watches.
export const JobNameSchema = z
  .enum(JobName)
  .exclude([
    // FL-814: the nightly end-of-access sign-out, never in the public queue contract
    JobName.UserAccessEnd,
    // FL-953: internal automatic stacking, never in the public queue contract
    JobName.AutoStack,
    JobName.AutoStackQueueAll,
    // FL-863: internal eye scoring, never in the public queue contract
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
    JobName.LandmarkInfer,
    JobName.PlaceNameBackfill,
    JobName.ContentCredentialsBackfill,
    JobName.AlbumSuggestionAutoAdd,
    JobName.AlbumSuggestionOutfit,
    JobName.AlbumCleanupScan,
    JobName.AlbumCleanupApply,
    JobName.DateDoctorScan,
    JobName.DateDoctorScanQueueAll,
    JobName.LocationHistoryImport,
    JobName.LocationFillPropose,
    JobName.LocationFillApply,
    JobName.LocationFillUndo,
    JobName.LockedSeal,
    JobName.LockedUnseal,
    JobName.LockedRewrap,
    JobName.LockedSweep,
    // FL-833: the daily legacy contact check, observed through the claims it releases
    JobName.LegacyClaimRelease,
    // FL-1065: observed through the print orders they update
    JobName.PrintOrderRender,
    JobName.PrintOrderSync,
    JobName.MediaHealthFixAsset,
    JobName.MediaHealthPutBackUpload,
    JobName.WorkflowEventDispatch,
    JobName.WorkflowEventTrigger,
    JobName.LibraryFolderAlbumSync,
    // FL-923: observed through the photos it adds
    JobName.ScanSplit,
    // FL-1044: observed through each video's reading state
    JobName.VideoUnderstandingQueueAll,
    JobName.VideoUnderstanding,
    JobName.VideoUnderstandingRematch,
    // the member's key: its value is 'media-import', unlike the names above
    'MediaImport',
  ])
  .describe('Job name')
  .meta({ id: 'JobName' });

export enum QueueCommand {
  Start = 'start',
  /** @deprecated Use `updateQueue` instead */
  Pause = 'pause',
  /** @deprecated Use `updateQueue` instead */
  Resume = 'resume',
  /** @deprecated Use `emptyQueue` instead */
  Empty = 'empty',
  /** @deprecated Use `emptyQueue` instead */
  ClearFailed = 'clear-failed',
}

export const QueueCommandSchema = z
  .enum(QueueCommand)
  .describe('Queue command to execute')
  .meta({ id: 'QueueCommand' });

export enum JobStatus {
  Success = 'success',
  Failed = 'failed',
  Skipped = 'skipped',
}

export enum QueueCleanType {
  Failed = 'failed',
}

export enum VectorIndex {
  Clip = 'clip_index',
  Face = 'face_index',
  /** The frame index of video moments (FL-59, `2100000000500-AddVideoMomentFrameVectorIndex`). */
  VideoMomentFrame = 'video_moment_frame_index',
}

export enum DatabaseLock {
  GeodataImport = 100,
  Migrations = 200,
  SystemFileMounts = 300,
  StorageTemplateMigration = 420,
  /** @deprecated FL-73's one-plan-at-a-time lock; the plans were retired by FL-413. Kept so the id is never reused. */
  PhysicalDeduplicationApply = 425,
  VersionHistory = 500,
  CLIPDimSize = 512,
  Library = 1337,
  NightlyJobs = 600,
  PluginImport = 666,
  MediaLocation = 700,
  GetSystemConfig = 69,
  BackupDatabase = 42,
  MaintenanceOperation = 621,
  MemoryCreation = 777,
  IntegrityCheck = 67,
  VersionCheck = 800,
  MlDestinationBootstrap = 910,
  HlsSessionCleanup = 850,
  /** FL-66: an administrator's settings save compares the revision and writes as one step. */
  SystemConfigUpdate = 930,
  /** FL-69: one server schedules Library Care's incremental health scans. */
  LibraryCareSchedule = 940,
  /** FL-159: creating this server's Frameleaf identity key happens once, on one worker. */
  FrameleafIdentity = 945,
  /** FL-155: one server checks in with Frameleaf Cloud at a time. */
  FrameleafHeartbeat = 946,
  /** FL-156: one server refreshes the Frameleaf licence certificate at a time. */
  FrameleafLicenseRefresh = 947,
  /**
   * FL-177: a Sign in with Frameleaf role change counts the administrators and demotes as one step,
   * so two sign-ins at once can never demote the last two administrators.
   */
  FrameleafRoleChange = 948,
  /**
   * FL-185: claiming the daily ML token probe while cloud processing is suspended (re-read and rewrite
   * of the suspension as one step), so no two workers probe at once.
   */
  FrameleafMlProbe = 949,
  /**
   * FL-160: one cloud backup operation is queued or running across the whole server at a time. FL-164:
   * every operation that touches the bucket (a backup run, a verification, a clean-up, a restore) is
   * created under it, so they never overlap and a scheduled run never duplicates one in progress.
   */
  FrameleafCloudBackup = 956,
  /**
   * FL-164: held for the life of the process by the one server that runs the cloud backup schedule and
   * the verification check, so exactly one scheduler enqueues work.
   */
  FrameleafCloudBackupCheck = 957,
  /** FL-163: one pass over Frameleaf Cloud description batches runs at a time, across every worker. */
  FrameleafCloudMlBatch = 960,
  /** FL-163: adding photos to the automatic description queue is one read-modify-write at a time. */
  FrameleafCloudMlBatchQueue = 961,
  /** FL-163: queueing a description backfill is one step at a time, so two requests never both queue. */
  FrameleafCloudMlBackfill = 962,
  /**
   * FL-165: held for as long as an edge worker serves remote access, so exactly one edge worker
   * enrols, issues certificates and listens, however many containers run one.
   */
  FrameleafEdge = 963,
  /** FL-455: one pass over Frameleaf Cloud smart search and faces batches runs at a time, across every worker. */
  FrameleafCloudMlLibraryBatch = 964,
  /** FL-162: the kept Frameleaf Cloud job estimates change one at a time, so a confirmation is taken once. */
  FrameleafCloudMlJobEstimates = 970,
  /** FL-292: claims of a new server happen one at a time. */
  FrameleafServerClaim = 971,
  BuddyBackup = 972,
  /** FL-362: one server runs the backup schedule and moves a run from one place to the next. */
  BackupSequence = 973,
  /** FL-218: Cloud authority replacement/revocation and account-link confirmation cannot overlap. */
  FrameleafLinkAuthority = 974,
  /**
   * FL-379: reading, refreshing and replacing the mail account this server sends from is one step, so
   * two workers never refresh the same token at once and a disconnect never races a refresh.
   */
  FrameleafMailConnection = 975,
  /** Serialize backup run state changes across the schedule owner and job workers. */
  BackupSequenceRun = 976,
  /** FL-363: one server watches the overnight run and moves it from one step to the next. */
  OvernightSequence = 977,
  /** FL-363: overnight run state changes happen one at a time. */
  OvernightSequenceRun = 978,
  /**
   * Universal storage: linking an upload to the server's one file for its content, or registering a new
   * one, happens one upload at a time per checksum (taken with the checksum as the second key), so two
   * uploads of the same new content never store it twice.
   */
  UniversalStorageChecksum = 980,
  /** Approved design (2026-11-04): one server sends the day's client gallery reminders. */
  PhotographyReminders = 981,
  /** FL-1037: one worker collects the studios' payment events from Frameleaf Cloud at a time. */
  ClientsPaymentEvents = 982,
  /** FL-838: a library's folder albums are synced, or removed, by one worker at a time. */
  LibraryFolderAlbums = 988,
  /** FL-1758: one desktop conversion at a time per video (taken with the asset id as the second key). */
  DesktopTranscode = 989,
  /** FL-1827: held for the life of the process by the one worker that runs the Best Photos scan. */
  BestPhotosScan = 990,
}

export enum MaintenanceAction {
  Start = 'start',
  End = 'end',
  SelectDatabaseRestore = 'select_database_restore',
  RestoreDatabase = 'restore_database',
}

export const MaintenanceActionSchema = z
  .enum(MaintenanceAction)
  .describe('Maintenance action')
  .meta({ id: 'MaintenanceAction' });

/** @deprecated FL-413: kept only for the deprecated physical deduplication endpoints. */
export enum PhysicalDeduplicationDecision {
  Share = 'share',
  Skip = 'skip',
}

export const PhysicalDeduplicationDecisionSchema = z
  .enum(PhysicalDeduplicationDecision)
  .describe('Physical deduplication plan decision for a duplicate copy')
  .meta({ id: 'PhysicalDeduplicationDecision' });

export enum PhysicalDeduplicationSkipReason {
  ExternalLibrary = 'external-library',
  MissingSize = 'missing-size',
  NoRetainedMatch = 'no-retained-match',
  AlreadyShared = 'already-shared',
  RetainedFileMissing = 'retained-file-missing',
}

export const PhysicalDeduplicationSkipReasonSchema = z
  .enum(PhysicalDeduplicationSkipReason)
  .describe('Why a duplicate copy is skipped by the physical deduplication plan')
  .meta({ id: 'PhysicalDeduplicationSkipReason' });

export enum PhysicalDeduplicationPlanMode {
  DryRun = 'dry-run',
  Apply = 'apply',
}

export const PhysicalDeduplicationPlanModeSchema = z
  .enum(PhysicalDeduplicationPlanMode)
  .describe('Whether the physical deduplication plan was a preview or an applied run')
  .meta({ id: 'PhysicalDeduplicationPlanMode' });

export enum ExitCode {
  AppRestart = 7,
  /** FL-295: the "Getting Ready…" worker finished (or skipped) the safety copy; normal startup follows. */
}

export enum SyncRequestType {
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
  /** @deprecated */
  AssetsV1 = 'AssetsV1',
  AssetsV2 = 'AssetsV2',
  AssetsV3 = 'AssetsV3',
  AssetExifsV1 = 'AssetExifsV1',
  AssetEditsV1 = 'AssetEditsV1',
  AssetMetadataV1 = 'AssetMetadataV1',
  AssetOcrV1 = 'AssetOcrV1',
  AuthUsersV1 = 'AuthUsersV1',
  AuthUsersV2 = 'AuthUsersV2',
  MemoriesV1 = 'MemoriesV1',
  MemoryToAssetsV1 = 'MemoryToAssetsV1',
  PartnersV1 = 'PartnersV1',
  /** @deprecated */
  PartnerAssetsV1 = 'PartnerAssetsV1',
  PartnerAssetsV2 = 'PartnerAssetsV2',
  PartnerAssetExifsV1 = 'PartnerAssetExifsV1',
  PartnerStacksV1 = 'PartnerStacksV1',
  StacksV1 = 'StacksV1',
  UsersV1 = 'UsersV1',
  PeopleV1 = 'PeopleV1',
  /** @deprecated */
  AssetFacesV1 = 'AssetFacesV1',
  /** @deprecated */
  AssetFacesV2 = 'AssetFacesV2',
  AssetFacesV3 = 'AssetFacesV3',
  UserMetadataV1 = 'UserMetadataV1',
  PinnedCollectionsV1 = 'PinnedCollectionsV1',
  /** FL-331: phone album and folder links to server albums */
  AlbumSourceLinksV1 = 'AlbumSourceLinksV1',
}

export const SyncRequestTypeSchema = z
  .enum(SyncRequestType)
  .describe('Sync request type')
  .meta({ id: 'SyncRequestType' });

export enum SyncEntityType {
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
  AuthUserV1 = 'AuthUserV1',
  AuthUserV2 = 'AuthUserV2',

  UserV1 = 'UserV1',
  UserDeleteV1 = 'UserDeleteV1',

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

  PartnerV1 = 'PartnerV1',
  PartnerDeleteV1 = 'PartnerDeleteV1',

  /** @deprecated */
  PartnerAssetV1 = 'PartnerAssetV1',
  PartnerAssetV2 = 'PartnerAssetV2',
  /** @deprecated */
  PartnerAssetBackfillV1 = 'PartnerAssetBackfillV1',
  PartnerAssetBackfillV2 = 'PartnerAssetBackfillV2',
  PartnerAssetDeleteV1 = 'PartnerAssetDeleteV1',
  PartnerAssetExifV1 = 'PartnerAssetExifV1',
  PartnerAssetExifBackfillV1 = 'PartnerAssetExifBackfillV1',
  PartnerStackBackfillV1 = 'PartnerStackBackfillV1',
  PartnerStackDeleteV1 = 'PartnerStackDeleteV1',
  PartnerStackV1 = 'PartnerStackV1',

  AlbumV1 = 'AlbumV1',
  AlbumV2 = 'AlbumV2',
  AlbumV3 = 'AlbumV3',
  AlbumBootstrapV1 = 'AlbumBootstrapV1',
  AlbumDeleteV2 = 'AlbumDeleteV2',
  AlbumDeleteV1 = 'AlbumDeleteV1',

  AlbumUserV1 = 'AlbumUserV1',
  AlbumUserBackfillV1 = 'AlbumUserBackfillV1',
  AlbumUserDeleteV1 = 'AlbumUserDeleteV1',

  /** @deprecated */
  AlbumAssetCreateV1 = 'AlbumAssetCreateV1',
  AlbumAssetCreateV2 = 'AlbumAssetCreateV2',
  /** @deprecated */
  AlbumAssetUpdateV1 = 'AlbumAssetUpdateV1',
  AlbumAssetUpdateV2 = 'AlbumAssetUpdateV2',
  /** @deprecated */
  AlbumAssetBackfillV1 = 'AlbumAssetBackfillV1',
  AlbumAssetBackfillV2 = 'AlbumAssetBackfillV2',
  AlbumAssetExifCreateV1 = 'AlbumAssetExifCreateV1',
  AlbumAssetExifUpdateV1 = 'AlbumAssetExifUpdateV1',
  AlbumAssetExifBackfillV1 = 'AlbumAssetExifBackfillV1',

  AlbumToAssetV1 = 'AlbumToAssetV1',
  AlbumToAssetDeleteV1 = 'AlbumToAssetDeleteV1',
  AlbumToAssetBackfillV1 = 'AlbumToAssetBackfillV1',

  MemoryV1 = 'MemoryV1',
  MemoryDeleteV1 = 'MemoryDeleteV1',

  MemoryToAssetV1 = 'MemoryToAssetV1',
  MemoryToAssetDeleteV1 = 'MemoryToAssetDeleteV1',

  StackV1 = 'StackV1',
  StackDeleteV1 = 'StackDeleteV1',

  PersonV1 = 'PersonV1',
  PersonDeleteV1 = 'PersonDeleteV1',

  /** @deprecated */
  AssetFaceV1 = 'AssetFaceV1',
  /** @deprecated */
  AssetFaceV2 = 'AssetFaceV2',
  AssetFaceV3 = 'AssetFaceV3',
  AssetFaceDeleteV1 = 'AssetFaceDeleteV1',

  UserMetadataV1 = 'UserMetadataV1',
  PinnedCollectionsV1 = 'PinnedCollectionsV1',
  UserMetadataDeleteV1 = 'UserMetadataDeleteV1',

  SyncAckV1 = 'SyncAckV1',
  SyncResetV1 = 'SyncResetV1',
  SyncCompleteV1 = 'SyncCompleteV1',
}

export const SyncEntityTypeSchema = z.enum(SyncEntityType).describe('Sync entity type').meta({ id: 'SyncEntityType' });

export enum NotificationLevel {
  Success = 'success',
  Error = 'error',
  Warning = 'warning',
  Info = 'info',
}

export const NotificationLevelSchema = z
  .enum(NotificationLevel)
  .describe('Notification level')
  .meta({ id: 'NotificationLevel' });

export enum NotificationType {
  JobFailed = 'JobFailed',
  BackupFailed = 'BackupFailed',
  SystemMessage = 'SystemMessage',
  AlbumInvite = 'AlbumInvite',
  AlbumUpdate = 'AlbumUpdate',
  ItemShare = 'ItemShare',
  ClusterGroupRequest = 'ClusterGroupRequest',
  SharedSpaceMention = 'SharedSpaceMention',
  SharedSpaceReply = 'SharedSpaceReply',
  Custom = 'Custom',
}

export const NotificationTypeSchema = z
  .enum(NotificationType)
  .describe('Notification type')
  .meta({ id: 'NotificationType' });

/**
 * What a shared space's activity feed records (FL-55). Each value is one durable
 * row in `shared_space_event`, written by the service that made the change and
 * read back only by current members, with anything about media they cannot see
 * filtered out at read time.
 */
export enum SharedSpaceEventType {
  AssetsAdded = 'AssetsAdded',
  AssetsRemoved = 'AssetsRemoved',
  AlbumLinked = 'AlbumLinked',
  AlbumUnlinked = 'AlbumUnlinked',
  PersonLinked = 'PersonLinked',
  PersonUnlinked = 'PersonUnlinked',
  MemberJoined = 'MemberJoined',
  MemberLeft = 'MemberLeft',
  MemberRemoved = 'MemberRemoved',
  MemberRoleChanged = 'MemberRoleChanged',
  Comment = 'Comment',
  /** A reply to a comment (threaded replies); `targetUserId` is the author of the comment it answers. */
  Reply = 'Reply',
  Like = 'Like',
}

export const SharedSpaceEventTypeSchema = z
  .enum(SharedSpaceEventType)
  .describe('Shared space event type')
  .meta({ id: 'SharedSpaceEventType' });

/**
 * The approved analytics series (FL-79). Each one is defined — unit, grain, source, scopes, owner —
 * in `ANALYTICS_SERIES` (`src/utils/analytics.ts`); nothing outside this list is ever collected or
 * reported. `collected` series are written by the local collector; the rest are read live from
 * the tables that already hold them.
 */
export enum AnalyticsSeriesId {
  LibraryItems = 'library.items',
  LibraryPhotos = 'library.photos',
  LibraryVideos = 'library.videos',
  LibraryLogicalBytes = 'library.logicalBytes',
  LibraryPhysicalBytes = 'library.physicalBytes',
  HostVolumeUsedBytes = 'host.volumeUsedBytes',
  HostCapacityBytes = 'host.capacityBytes',
  HostThumbnailBytes = 'host.thumbnailBytes',
  HostEncodedVideoBytes = 'host.encodedVideoBytes',
  HostThumbnailOtherDiskBytes = 'host.thumbnailOtherDiskBytes',
  HostEncodedVideoOtherDiskBytes = 'host.encodedVideoOtherDiskBytes',
  Arrivals = 'library.arrivals',
  Captures = 'library.captures',
  ProcessingCompleted = 'processing.completed',
  ProcessingFailed = 'processing.failed',
  ProcessingEstimatedCost = 'processing.estimatedCostUsd',
}

export const AnalyticsSeriesIdSchema = z
  .enum(AnalyticsSeriesId)
  .describe('Approved analytics series')
  .meta({ id: 'AnalyticsSeriesId' });

/** How finely a stored collector sample is kept. */
export enum AnalyticsSampleGrain {
  Day = 'day',
  Week = 'week',
}

/** The date range of an analytics report. */
export enum AnalyticsRange {
  NinetyDays = '90days',
  Year = 'year',
}

export const AnalyticsRangeSchema = z
  .enum(AnalyticsRange)
  .describe('Analytics date range')
  .meta({ id: 'AnalyticsRange' });

/** What an analytics selection covers: the whole server, one account, or one external library. */
export enum AnalyticsScopeKind {
  Host = 'host',
  Account = 'account',
  Library = 'library',
}

export const AnalyticsScopeKindSchema = z
  .enum(AnalyticsScopeKind)
  .describe('Analytics scope kind')
  .meta({ id: 'AnalyticsScopeKind' });

export enum AnalyticsUnit {
  Items = 'items',
  Bytes = 'bytes',
  Attempts = 'attempts',
  Usd = 'usd',
}

export const AnalyticsUnitSchema = z.enum(AnalyticsUnit).describe('Analytics unit').meta({ id: 'AnalyticsUnit' });

/** The finest time step a series is defined at. `snapshot` is a single current reading. */
export enum AnalyticsGrain {
  Snapshot = 'snapshot',
  Day = 'day',
}

export const AnalyticsGrainSchema = z.enum(AnalyticsGrain).describe('Analytics grain').meta({ id: 'AnalyticsGrain' });

/**
 * Whether a series measures the selection or always the whole host, whatever is selected. Host
 * figures are never split between selections and never subtracted from to invent "other" usage.
 */
export enum AnalyticsMeasurementScope {
  Selection = 'selection',
  Host = 'host',
}

export const AnalyticsMeasurementScopeSchema = z
  .enum(AnalyticsMeasurementScope)
  .describe('Analytics measurement scope')
  .meta({ id: 'AnalyticsMeasurementScope' });

/** Whether a reading is current, too old to trust, or has never been taken. */
export enum AnalyticsState {
  Measured = 'measured',
  Stale = 'stale',
  Unknown = 'unknown',
}

export const AnalyticsStateSchema = z
  .enum(AnalyticsState)
  .describe('Analytics reading state')
  .meta({ id: 'AnalyticsState' });

/**
 * What an administrator did to an account or to one of its libraries (FL-76). Recorded in
 * `admin_audit_event` by the service that made the change and listed in the account's Activity tab.
 */
export enum AdminAuditAction {
  /**
   * FL-292: `detail` is `server-claimed:web`, `server-claimed:app-password` or
   * `server-claimed:app-frameleaf` when the account was the first administrator of a new server,
   * claimed from its home network; otherwise null.
   */
  AccountCreated = 'account-created',
  /**
   * Name, email, avatar colour or the require-password-change flag. FL-793: `detail` is
   * `two-factor-reset` when an administrator turned off the account's two-step sign-in (a new enum
   * value would break the apps' strict decoders).
   */
  AccountUpdated = 'account-updated',
  AdminGranted = 'admin-granted',
  AdminRevoked = 'admin-revoked',
  /** `detail` is the new quota in bytes, or null for unlimited. */
  QuotaChanged = 'quota-changed',
  /** `detail` is the new storage label, or null for automatic. */
  StorageLabelChanged = 'storage-label-changed',
  /** `detail` is `change-required` when the account must choose a new password at sign-in. */
  PasswordReset = 'password-reset',
  PinSet = 'pin-set',
  PinReset = 'pin-reset',
  /** `detail` is the signed-out device, as the session list names it. */
  SessionRevoked = 'session-revoked',
  /** `detail` is the changed preference sections, comma separated. */
  PreferencesUpdated = 'preferences-updated',
  CastingDisabled = 'casting-disabled',
  CastingAllowed = 'casting-allowed',
  /** `detail` is the recovery period in days. */
  AccountDeleted = 'account-deleted',
  AccountRemovalScheduled = 'account-removal-scheduled',
  AccountRestored = 'account-restored',
  LibraryCreated = 'library-created',
  LibraryUpdated = 'library-updated',
  LibraryScanQueued = 'library-scan-queued',
  /** FL-78: an administrator stopped a running scan. */
  LibraryScanCancelled = 'library-scan-cancelled',
  /** `detail` is the number of indexed items the removal covers (FL-78). */
  LibraryDeleted = 'library-deleted',
  /** FL-155: the server was linked to a Frameleaf account; `detail` is the account label. */
  CloudLinked = 'cloud-linked',
  /** FL-155: an administrator unlinked the server from Frameleaf Cloud. */
  CloudUnlinked = 'cloud-unlinked',
  /** FL-155: Frameleaf Cloud revoked the link; `detail` is the reason it gave. */
  CloudRevoked = 'cloud-revoked',
  /** FL-155: what Frameleaf Cloud may ask this server to do changed; `detail` lists the toggles now on. */
  CloudPermissionsChanged = 'cloud-permissions-changed',
  /**
   * FL-175: this server rotated its identity key again after the key the cloud accepted could not be
   * read; `detail` is `rotated`, `retrying` or `window-closed`. It runs whatever the permissions are.
   */
  CloudKeyRecoveryRotation = 'cloud-key-recovery-rotation',
  /** FL-156: a licence key or file was activated; `detail` is the key hint or `file`. */
  LicenseActivated = 'license-activated',
  /** FL-156: the licence was removed from this server. */
  LicenseRemoved = 'license-removed',
  /** FL-158: the account linked a Frameleaf account; `detail` is its email. */
  FrameleafAccountLinked = 'frameleaf-account-linked',
  /** FL-158: the account's Frameleaf account link was removed. */
  FrameleafAccountUnlinked = 'frameleaf-account-unlinked',
}

export const AdminAuditActionSchema = z
  .enum(AdminAuditAction)
  .describe('What an administrator did to an account or one of its libraries')
  .meta({ id: 'AdminAuditAction' });

/**
 * FL-808 (E16-02): what happened to an account, as its own activity log records it. Stored and
 * served as plain text (`AccountEventResponseDto.action`), never as an API enum, so new actions
 * don't break the apps' strict decoders. Rows hold names only: never a password, PIN, token, API
 * key secret or file path.
 */
export enum AccountEventAction {
  /** `detail` is how: `password`, `two-factor`, `passkey`, `oauth` or `frameleaf`. */
  SignedIn = 'signed-in',
  /** `detail` is the step that failed: `password`, `two-factor` or `passkey`. */
  SignInFailed = 'sign-in-failed',
  SignedOut = 'signed-out',
  /** `subject` is the signed-out device, as the session list names it. */
  SessionRevoked = 'session-revoked',
  PasswordChanged = 'password-changed',
  /** `detail` is `set`, `changed` or `reset`. */
  PinChanged = 'pin-changed',
  /** `detail` is `enabled`, `disabled`, `moved` or `admin-reset`. */
  TwoFactorChanged = 'two-factor-changed',
  /** FL-836: `subject` is the passkey's name. */
  PasskeyAdded = 'passkey-added',
  PasskeyRemoved = 'passkey-removed',
  /** FL-836: an administrator removed every passkey; `detail` is how many. */
  PasskeysRemovedByAdmin = 'passkeys-removed-by-admin',
  /** `subject` is the key's name. */
  ApiKeyCreated = 'api-key-created',
  ApiKeyDeleted = 'api-key-deleted',
  /** `subject` is the album name or link description; `detail` is the link type. */
  SharedLinkCreated = 'shared-link-created',
  SharedLinkRemoved = 'shared-link-removed',
  /** `subject` is the partner's name. */
  PartnerAdded = 'partner-added',
  PartnerRemoved = 'partner-removed',
  /** `subject` is the recipient's name; `detail` is how many items. */
  ItemShared = 'item-shared',
  /** FL-930: the Date & Time Doctor fixed photos' dates; `subject` is the account, `detail` how many photos. */
  DatesFixed = 'dates-fixed',
  /**
   * Written by Frameleaf Connect (E3); `subject` is the app's name. FL-803: `detail` of a connection
   * is the scopes allowed; of a disconnection, why: `removed` (by you), `app-signed-out` (the app
   * revoked its own access), `token-reused` (a used refresh token came back, so a copy leaked) or
   * `app-deleted` (an administrator removed the app).
   */
  AppConnected = 'app-connected',
  AppDisconnected = 'app-disconnected',
  /** FL-803: you chose Deny on the Allow page. */
  AppDenied = 'app-denied',
  /** FL-803: an app used its access; written at most once an hour per app. `detail` is the scopes. */
  AppUsed = 'app-used',
  /**
   * FL-938: you confirmed a change Frameleaf Assistant proposed, or undid one. `subject` is the album
   * or tags it wrote to (the account's name otherwise); `detail` is the kind of change and how many items.
   */
  AssistantActionApplied = 'assistant-action-applied',
  AssistantActionUndone = 'assistant-action-undone',
}

/**
 * Why an external library import folder was accepted or refused (FL-78). The web client turns these
 * into sentences; `message` on the same result stays operator detail.
 */
export enum LibraryImportPathReason {
  Valid = 'valid',
  NotAbsolute = 'not_absolute',
  InvalidCharacters = 'invalid_characters',
  ParentTraversal = 'parent_traversal',
  UploadFolder = 'upload_folder',
  ContainsUploadFolder = 'contains_upload_folder',
  NotFound = 'not_found',
  NotDirectory = 'not_directory',
  NotReadable = 'not_readable',
  Unavailable = 'unavailable',
  Duplicate = 'duplicate',
  Nested = 'nested',
  OtherLibrary = 'other_library',
}

export const LibraryImportPathReasonSchema = z
  .enum(LibraryImportPathReason)
  .describe('Why an import folder was accepted or refused')
  .meta({ id: 'LibraryImportPathReason' });

/** FL-980: when an external library's thumbnails and previews are made. */
export enum LibraryThumbnailMode {
  /** while the library is scanned, as always */
  Ahead = 'ahead',
  /** when someone first scrolls to a photo */
  OnDemand = 'on-demand',
}

export const LibraryThumbnailModeSchema = z
  .enum(LibraryThumbnailMode)
  .describe(
    'When thumbnails and previews are made: while the library is scanned (ahead), or when a photo is first shown (on-demand)',
  )
  .meta({ id: 'LibraryThumbnailMode' });

export enum OAuthTokenEndpointAuthMethod {
  ClientSecretPost = 'client_secret_post',
  ClientSecretBasic = 'client_secret_basic',
}

export const OAuthTokenEndpointAuthMethodSchema = z
  .enum(OAuthTokenEndpointAuthMethod)
  .describe('OAuth token endpoint auth method')
  .meta({ id: 'OAuthTokenEndpointAuthMethod' });

export enum LibraryScope {
  Personal = 'personal',
  Design = 'design',
  Both = 'both',
}

export const LibraryScopeSchema = z.enum(LibraryScope).meta({ id: 'LibraryScope' });
export const LibraryViewScopeSchema = z
  .enum([LibraryScope.Personal, LibraryScope.Design])
  .meta({ id: 'LibraryViewScope' });
export type LibraryViewScope = z.infer<typeof LibraryViewScopeSchema>;

export enum AssetVisibility {
  Archive = 'archive',
  Timeline = 'timeline',

  /**
   * Video part of the LivePhotos and MotionPhotos
   */
  Hidden = 'hidden',
  /**
   * Never stored (FL-34). In a request or a response it stands for a locked asset: one with an
   * `asset_lock` record, whatever its stored visibility. See `src/utils/locked.ts`.
   */
  Locked = 'locked',
}

export const AssetVisibilitySchema = z
  .enum(AssetVisibility)
  .describe('Asset visibility')
  .meta({ id: 'AssetVisibility' });

/**
 * Why an asset is locked (FL-34). A lock is metadata: the asset keeps its albums and organisation and
 * is hidden everywhere except its owner's elevated (PIN-unlocked) session.
 */
export enum AssetLockReason {
  /** The owner locked it (Lock, the former Mark Sensitive, or a request for `visibility: locked`). */
  Marked = 'marked',
  /** Sensitive-content detection flagged it; reviewable and reversible in the Locked view. */
  Detected = 'detected',
  /** It was in the upstream Locked folder (`visibility = locked`) when the library was upgraded. */
  FrameleafLockedFolder = 'frameleaf-locked-folder',
}

/**
 * Where a Studio export version stands (FL-106). A version is created with its render job and only
 * ever moves forward; a version that failed or was cancelled leaves every earlier published version
 * exactly as it was.
 */
export enum StudioExportVersionState {
  /** Queued or rendering. */
  Rendering = 'rendering',
  /** The render finished and its file is staged; publication is queued. */
  Staged = 'staged',
  /** Published: numbered, with its privacy installed and its provenance recorded. */
  Published = 'published',
  Failed = 'failed',
  /** Stopped by its owner, or because the owner, the project or a source went away, or a handoff. */
  Cancelled = 'cancelled',
}

export const StudioExportVersionStateSchema = z
  .enum(StudioExportVersionState)
  .describe('Studio export version state')
  .meta({ id: 'StudioExportVersionState' });

/**
 * Where a published Studio export lives (FL-106).
 *
 * - `library`: every library source is the owner's, so the result is a new asset in their library,
 *   carrying the union of its sources' Locked and sensitive evidence.
 * - `project`: at least one source reached the owner through sharing. The result stays with the
 *   project and every read re-checks that the owner can still see every source, so a temporary
 *   share never becomes a permanent, unrestricted copy.
 */
export enum StudioExportScope {
  Library = 'library',
  Project = 'project',
}

export const StudioExportScopeSchema = z
  .enum(StudioExportScope)
  .describe('Where a published Studio export lives')
  .meta({ id: 'StudioExportScope' });

/** Why a remote destination is asked to drop something it holds for a Studio export (FL-106). */
export enum StudioExportRemoteReason {
  /**
   * A render was handed to a remote worker. Recorded when it is claimed, so the obligation exists
   * before anything can go wrong; acknowledged when the render finishes or the worker confirms a
   * cancel released everything. Until then the remote job must be stopped if it is still running.
   */
  Cancel = 'cancel',
  /** The remote copy of the output is no longer needed (published, failed or cancelled). */
  Delete = 'delete',
}

export const StudioExportRemoteReasonSchema = z
  .enum(StudioExportRemoteReason)
  .describe('Why a remote destination is asked to drop Studio export data')
  .meta({ id: 'StudioExportRemoteReason' });

export const AssetLockReasonSchema = z
  .enum(AssetLockReason)
  .describe('Why an asset is locked')
  .meta({ id: 'AssetLockReason' });

export enum ReleaseChannel {
  Stable = 'stable',
  ReleaseCandidate = 'releaseCandidate',
}

export const ReleaseChannelSchema = z.enum(ReleaseChannel).describe('Release channel').meta({ id: 'ReleaseChannel' });

/** FL-71: how often the automatic Frameleaf update check asks (the prototype's "Check frequency"). */
export enum VersionCheckFrequency {
  Daily = 'daily',
  Weekly = 'weekly',
}

/** FL-363: when one overnight step runs: every night with the others, once a week, or only when started. */
export enum OvernightStepTiming {
  Nightly = 'nightly',
  Weekly = 'weekly',
  Manual = 'manual',
}

export const OvernightStepTimingSchema = z
  .enum(OvernightStepTiming)
  .describe('When the step runs')
  .meta({ id: 'OvernightStepTiming' });

export const VersionCheckFrequencySchema = z
  .enum(VersionCheckFrequency)
  .describe('Check frequency')
  .meta({ id: 'VersionCheckFrequency' });

export enum CronJob {
  LibraryScan = 'LibraryScan',
  NightlyJobs = 'NightlyJobs',
  VersionCheck = 'VersionCheck',
}

export enum ConfigVisibility {
  Public = 'Public',
  User = 'User',
  Admin = 'Admin',
}

export enum ApiTag {
  Capture = 'Capture',
  Bookmarks = 'Bookmarks',
  Feed = 'Feed',
  Activities = 'Activities',
  Albums = 'Albums',
  AlbumSources = 'Album sources',
  Analytics = 'Analytics',
  ApiKeys = 'API keys',
  Authentication = 'Authentication',
  AuthenticationAdmin = 'Authentication (admin)',
  Assets = 'Assets',
  AssetFiles = 'Asset files',
  Attention = 'Attention (admin)',
  ConfigUser = 'Config (user)',
  ConfigAdmin = 'Config (admin)',
  ConfigPublic = 'Config (public)',
  DatabaseBackups = 'Database Backups (admin)',
  Deprecated = 'Deprecated',
  Documents = 'Documents',
  Download = 'Download',
  Duplicates = 'Duplicates',
  Enrichment = 'Enrichment',
  Faces = 'Faces',
  FileTrash = 'File trash (admin)',
  FrameleafCloud = 'Frameleaf Cloud (admin)',
  FrameleafCloudMl = 'Frameleaf Cloud processing (admin)',
  FrameleafCloudJobs = 'Frameleaf Cloud jobs',
  FrameleafCloudBackup = 'Frameleaf Cloud backup (admin)',
  FrameleafLicense = 'Frameleaf licence',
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

// FL-819: Frameleaf events stay out of the published enum, whose closed list native apps decode;
// automation discovery lists them in `eventTriggers` as plain strings.
export const WorkflowTriggerSchema = z
  .enum(WorkflowTrigger)
  .exclude([...FRAMELEAF_EVENT_TRIGGERS, ...NEWER_PHOTO_TRIGGERS])
  .describe('Plugin trigger type')
  .meta({ id: 'WorkflowTrigger' });

// Existing discovery clients decode a closed enum; new clients use /workflows/automation/discovery.
export const LegacyWorkflowTriggerSchema = z.enum([
  WorkflowTrigger.AssetCreate,
  WorkflowTrigger.AssetMetadataExtraction,
  WorkflowTrigger.AssetTagged,
]);

export enum WorkflowType {
  AssetV1 = 'AssetV1',
  // AssetPersonV1 = 'AssetPersonV1',
  /** FL-819: a Frameleaf event (a finished Studio export, a Cloud Backup result and so on). */
  EventV1 = 'EventV1',
}

/** FL-819: `EventV1` is not published; a method that runs on events says so in `frameleafEvents`. */
export const WorkflowTypeSchema = z
  .enum(WorkflowType)
  .exclude([WorkflowType.EventV1])
  .describe('Workflow type')
  .meta({ id: 'WorkflowType' });

/** Every type a plugin manifest may declare, `EventV1` included; never part of a response. */
export const PluginManifestWorkflowTypeSchema = z.enum(WorkflowType);

export enum CalendarHeatmapType {
  Upload = 'Upload',
  Taken = 'Taken',
}

export enum WorkflowResult {
  Completed = 'completed',
  Halted = 'halted',
  Error = 'error',
}

export const WorkflowResultSchema = z
  .enum(WorkflowResult)
  .describe('Workflow run result')
  .meta({ id: 'WorkflowResult' });

/** Why a stored workflow definition cannot run on this server (FL-82). */
export enum WorkflowIssueCode {
  TriggerUnavailable = 'trigger_unavailable',
  MethodUnavailable = 'method_unavailable',
  MethodIncompatible = 'method_incompatible',
  ConfigInvalid = 'config_invalid',
}

export const WorkflowIssueCodeSchema = z
  .enum(WorkflowIssueCode)
  .describe('Why a workflow definition cannot run')
  .meta({ id: 'WorkflowIssueCode' });

/** Why a logged workflow run failed (FL-82). */
export enum WorkflowRunErrorCode {
  /** The definition could not run on this server; nothing was executed. */
  Unsupported = 'unsupported',
  /** A plugin step failed. */
  StepFailed = 'step_failed',
}

export const WorkflowRunErrorCodeSchema = z
  .enum(WorkflowRunErrorCode)
  .describe('Why a workflow run failed')
  .meta({ id: 'WorkflowRunErrorCode' });

export enum SearchOrderField {
  FileCreatedAt = 'fileCreatedAt',
  LocalDateTime = 'localDateTime',
  FileSizeInBytes = 'fileSizeInBytes',
  Rating = 'rating',
}

export const SearchOrderFieldSchema = z.enum(SearchOrderField).meta({ id: 'SearchOrderField' });

/**
 * FL-67: the server secrets an administrator can replace or clear but never read back. Each one
 * lives in the system configuration and is always returned redacted (an empty string plus a
 * `...Configured` flag); these names address them through `/admin/config/credentials`.
 */
export enum ConfigCredential {
  /** `notifications.smtp.transport.password` */
  SmtpPassword = 'smtp-password',
  /** `oauth.clientSecret` */
  OAuthClientSecret = 'oauth-client-secret',
  /** `frameleafCloud.cloudBackup.s3.secretAccessKey` (FL-160): the secret of your own S3 bucket. */
  CloudBackupS3SecretKey = 'cloud-backup-s3-secret-key',
}

/** FL-379: how this server hands an email over for delivery. */
export enum MailTransportType {
  /** A mail server entered by hand (host, port, account and password). */
  Smtp = 'smtp',
  /** The Gmail API, with a Google account connected by one-click sign-in. */
  Gmail = 'gmail',
  /** Microsoft Graph, with an Outlook.com or Microsoft 365 account connected by one-click sign-in. */
  Microsoft = 'microsoft',
}

export const MailTransportTypeSchema = z
  .enum(MailTransportType)
  .describe('How this server sends email: a mail server entered by hand, Gmail or Microsoft')
  .meta({ id: 'MailTransportType' });

/** FL-379: the mail providers an administrator can connect by signing in. */
export enum MailSignInProvider {
  Gmail = 'gmail',
  Microsoft = 'microsoft',
}

export const MailSignInProviderSchema = z
  .enum(MailSignInProvider)
  .describe('A mail provider connected by signing in')
  .meta({ id: 'MailSignInProvider' });

/** FL-379: whether the connected mail account can still send. */
export enum MailConnectionStatus {
  Connected = 'connected',
  /** The provider refused to renew access (revoked, or the password changed): sign in again. */
  NeedsSignIn = 'needs-sign-in',
}

export const MailConnectionStatusSchema = z
  .enum(MailConnectionStatus)
  .describe('Whether the connected mail account can still send')
  .meta({ id: 'MailConnectionStatus' });

/** FL-379: why one-click mail sign-in is not offered on this server. */
export enum MailSignInUnavailableReason {
  /** `FRAMELEAF_CLOUD_URL` is not set. */
  NotConfigured = 'not-configured',
  /** This server is not linked to a Frameleaf Cloud account. */
  NotLinked = 'not-linked',
  /** Frameleaf Cloud could not be asked which providers it offers. */
  CloudUnreachable = 'cloud-unreachable',
}

export const MailSignInUnavailableReasonSchema = z
  .enum(MailSignInUnavailableReason)
  .describe('Why one-click mail sign-in is not offered on this server')
  .meta({ id: 'MailSignInUnavailableReason' });

/** FL-379: where a mail sign-in an administrator started stands. */
export enum MailSignInState {
  /** Nothing is in progress. */
  None = 'none',
  /** Waiting for the administrator to finish at the provider. */
  Pending = 'pending',
  /** Finished: the account is connected. */
  Connected = 'connected',
  /** The administrator cancelled at the provider or on the confirmation page. */
  Denied = 'denied',
  /** Too late, or already used: start again. */
  Expired = 'expired',
}

export const MailSignInStateSchema = z
  .enum(MailSignInState)
  .describe('Where a mail sign-in an administrator started stands')
  .meta({ id: 'MailSignInState' });

export const ConfigCredentialSchema = z
  .enum(ConfigCredential)
  .describe('A server secret that can be replaced or cleared but never read back')
  .meta({ id: 'ConfigCredential' });

/** FL-101: why a video source was refused by the decode qualification (utils/media-decode.ts). */
export enum DecodeRefusal {
  /** Dolby Vision profile 5: no usable base layer, mandatory reshaping, no qualified path. */
  DolbyVisionProfile5 = 'dolbyVisionProfile5',
  /** Dolby Vision profile 7: the enhancement layer is not qualified in this renderer. */
  DolbyVisionEnhancementLayer = 'dolbyVisionEnhancementLayer',
  /** A Dolby Vision profile outside the advertised matrix. */
  DolbyVisionProfileUnqualified = 'dolbyVisionProfileUnqualified',
  /** Dolby Vision profile 8 whose base-layer compatibility id does not say what the base is. */
  DolbyVisionBaseLayerUnknown = 'dolbyVisionBaseLayerUnknown',
  /** The probed pixel format is not one this module can describe, so nothing is assumed. */
  UnknownPixelFormat = 'unknownPixelFormat',
  /** More than 12 bits per component; the encoders reachable from here cannot deliver it. */
  UnsupportedBitDepth = 'unsupportedBitDepth',
  /** The stream has no usable picture geometry. */
  UnusableGeometry = 'unusableGeometry',
}

export const DecodeRefusalSchema = z
  .enum(DecodeRefusal)
  .describe('Why this server cannot decode a video source')
  .meta({ id: 'DecodeRefusal' });

/** FL-228: the push service a registered device receives notifications through. */
export enum PushPlatform {
  /** Apple Push Notification service, including ActivityKit Live Activities. */
  Ios = 'ios',
  /** Firebase Cloud Messaging. */
  Android = 'android',
}

export const PushPlatformSchema = z
  .enum(PushPlatform)
  .describe('The push service a device receives notifications through')
  .meta({ id: 'PushPlatform' });

/** FL-228: the events this server delivers as push notifications. */
export enum PushEventType {
  /** A phone backup reconciliation found missing items, or the server's cloud backup needs the owner. */
  BackupNeedsAttention = 'backup-needs-attention',
  /** A background wake-up for a device whose phone backup has not succeeded for a while. */
  BackupStale = 'backup-stale',
  /** A step of the Cloud Backup activation chain (Live Activity on iOS, progress notification on Android). */
  CloudBackupActivation = 'cloud-backup-activation',
  /** Activity in a shared album or shared space: new items, invitations, mentions, replies, item shares. */
  SharedActivity = 'shared-activity',
  /** New memories are ready. */
  Memories = 'memories',
  /** A Studio render (export) finished. */
  RenderFinished = 'render-finished',
  /** A Studio render (export) started or made progress (Live Activity on iOS, progress notification on Android). */
  RenderProgress = 'render-progress',
  /** Access to an album, shared space or partner library was granted, changed or ended. */
  AccessChanged = 'access-changed',
}

export const PushEventTypeSchema = z
  .enum(PushEventType)
  .describe('An event this server delivers as a push notification')
  .meta({ id: 'PushEventType' });

/** FL-228: why push notifications are unavailable on this server. */
export enum PushUnavailableReason {
  /** `FRAMELEAF_CLOUD_URL` is not set. */
  NotConfigured = 'not-configured',
  /** The server is not linked to a Frameleaf account (or the link was revoked). */
  NotLinked = 'not-linked',
  /** Frameleaf Cloud suspects a copy of this server; nothing is sent until that is resolved. */
  CloneSuspected = 'clone-suspected',
}

export const PushUnavailableReasonSchema = z
  .enum(PushUnavailableReason)
  .describe('Why push notifications are unavailable on this server')
  .meta({ id: 'PushUnavailableReason' });

/**
 * FL-826: what a photo download holds: the original file, a high-quality JPEG at full size, or a web-size
 * JPEG (2048 px on the long edge). Videos are always downloaded as their original.
 */
export const DOWNLOAD_FORMATS = ['original', 'jpeg', 'web'] as const;

export type DownloadFormat = (typeof DOWNLOAD_FORMATS)[number];

export const DownloadFormatSchema = z
  .enum(DOWNLOAD_FORMATS)
  .describe(
    'FL-826: original (the file as uploaded), jpeg (high-quality JPEG, full size) or web (JPEG, 2048 px on the long edge). Videos are always original',
  )
  .meta({ id: 'DownloadFormat' });
