import type {
  AdminConfigDto,
  AlbumResponseDto,
  AlbumUserRole,
  ApiKeyResponseDto,
  AssetResponseDto,
  IntegrityReport,
  JobCreateDto,
  LoginResponseDto,
  PersonResponseDto,
  QueueResponseDto,
  ReleaseEventV1,
  ServerFeaturesDto,
  SharedLinkResponseDto,
  TagResponseDto,
  UserAdminResponseDto,
} from '@frameleaf/sdk';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { BaseEventManager } from '$lib/utils/base-event-manager.svelte';

export type Events = {
  // Application lifecycle and localization
  AppInit: [];
  AppNavigate: [];
  SpeechIndexChange: [];
  LanguageChange: [{ name: string; code: string; rtl?: boolean }];

  // Authentication and session boundaries
  AuthLogin: [LoginResponseDto];
  AuthLogout: [];
  AuthUserLoaded: [UserAdminResponseDto];
  UserPinCodeReset: [];
  /** FL-67: emitted when the signed-in account creates its first PIN. */
  UserPinCodeCreated: [];
  SessionLocked: [];
  /**
   * FL-34: emitted when the server revokes elevated access for this session or account (`on_session_lock`).
   * Separate from `SessionLocked` so non-elevated tabs do not react unnecessarily.
   */
  SessionLockedRemote: [];
  /** FL-146 (FL-77): emitted after preferences are re-fetched due to a remote administrator update. */
  UserPreferencesRemoteUpdate: [];
  SessionAccessChanged: [{ isElevated: boolean }];
  SessionDelete: [];

  // API keys
  ApiKeyCreate: [ApiKeyResponseDto];
  ApiKeyUpdate: [ApiKeyResponseDto];
  ApiKeyDelete: [ApiKeyResponseDto];

  // Assets and bookmarks
  AssetUpdate: [AssetResponseDto];
  /** Server-pushed asset update (`on_asset_update`), kept separate from local edits to preserve view throttling. */
  AssetRemoteUpdate: [AssetResponseDto];
  /** FL-2080: HDR renditions finished generating for this asset id. */
  AssetHdrReady: [string];
  AssetsArchive: [string[]];
  AssetsUnarchive: [TimelineAsset[]];
  AssetsUndoArchive: [TimelineAsset[]];
  AssetsDelete: [string[]];
  AssetsMarkNsfw: [string[]];
  AssetEditsApplied: [string];
  AssetsTag: [string[]];
  /** FL-2127: bookmark additions or trash transitions occurred locally. */
  BookmarksChange: [];

  // Albums and partner sharing
  AlbumAddAssets: [{ assetIds: string[]; albumIds: string[] }];
  AlbumRemoveAssets: [{ assetIds: string[]; albumIds: string[] }];
  AlbumCreate: [AlbumResponseDto];
  AlbumUpdate: [AlbumResponseDto];
  /** Server notification that an album changed remotely and should be re-read. */
  AlbumRemoteUpdate: [{ id: string }];
  AlbumDelete: [AlbumResponseDto];
  AlbumShare: [];
  AlbumUserUpdate: [{ albumId: string; userId: string; role: AlbumUserRole }];
  AlbumUserDelete: [{ albumId: string; userId: string }];
  /** FL-54: partner library sharing was revoked between two accounts. */
  PartnerRevoke: [{ sharedById: string; sharedWithId: string }];

  // People and faces
  PersonUpdate: [PersonResponseDto];
  PersonThumbnailReady: [{ id: string }];
  PersonAssetDelete: [{ id: string; assetId: string }];
  /** FL-37: face assignments changed across people (merge, reassign, or removal). */
  PersonFacesChange: [{ personIds: string[]; removedPersonIds?: string[] }];
  /** FL-2385: a reset (or its undo) ended, so people were put back or merged again; lists of people re-read. */
  PersonResetFinish: [{ personIds: string[]; undone: boolean }];

  /**
   * FL-2486: a pet changed. Whoever shows pets reads them again, except the store that made the change itself (`by`).
   * `photos`: which photos a pet is in changed too.
   */
  PetsChange: [{ by?: object; photos?: boolean }];

  // Shared links and tags
  SharedLinkCreate: [SharedLinkResponseDto];
  SharedLinkUpdate: [SharedLinkResponseDto];
  SharedLinkDelete: [SharedLinkResponseDto];
  TagCreate: [TagResponseDto];
  TagUpdate: [TagResponseDto];

  // Libraries, uploads, queues, jobs, and backups
  LibrariesChange: [];
  /** Resolves to asset IDs created while retrying failed uploads. */
  UploadRetry: [Promise<(string | undefined)[]>];
  QueueUpdate: [QueueResponseDto];
  /** FL-1794: throttled administrator queue progress notification (`on_queue_progress`). */
  QueueProgress: [];
  JobCreate: [{ dto: JobCreateDto }];
  /** FL-43: media operation status update (`on_media_operation_update`). */
  MediaOperationUpdate: [{ id: string }];
  BackupDeleteStatus: [{ filename: string; isDeleting: boolean }];
  BackupDeleted: [{ filename: string }];
  BackupUpload: [{ progress: number; isComplete: boolean }];

  // Administration, configuration, cloud, integrity, and connectivity
  UserAdminCreate: [UserAdminResponseDto];
  UserAdminUpdate: [UserAdminResponseDto];
  UserAdminRestore: [UserAdminResponseDto];
  UserAdminDelete: [UserAdminResponseDto];
  UserAdminDeleted: [{ id: string }];
  SystemConfigUpdate: [AdminConfigDto];
  /** Server feature flags loaded outside FeatureFlagsManager (e.g. during auth refresh). */
  ServerFeaturesLoaded: [ServerFeaturesDto];
  IntegrityReportDeleteStatus: [{ id: string; isDeleting: boolean }];
  IntegrityReportDeleted: [{ type?: IntegrityReport; id?: string }];
  ReleaseEvent: [ReleaseEventV1];
  /** FL-155: Frameleaf Cloud link, licence, or account state changed (`on_frameleaf_cloud`). */
  FrameleafCloudUpdate: [{ topic: 'link' | 'license' | 'account' }];
  WebsocketConnect: [];
  WebsocketDisconnect: [];
};

export const eventManager = new BaseEventManager<Events>();
