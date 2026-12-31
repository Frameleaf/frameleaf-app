import { AccountEventAdminController, AccountEventController } from 'src/controllers/account-event.controller.js';
import { AccountRequestAdminController, AccountRequestController } from 'src/controllers/account-request.controller.js';
import { ActivityController } from 'src/controllers/activity.controller.js';
import { AlbumActionsController } from 'src/controllers/album-actions.controller.js';
import { AlbumCleanupController } from 'src/controllers/album-cleanup.controller.js';
import { AlbumItemsController } from 'src/controllers/album-items.controller.js';
import { AlbumMergeController } from 'src/controllers/album-merge.controller.js';
import { AlbumOrderController } from 'src/controllers/album-order.controller.js';
import { AlbumSourceController } from 'src/controllers/album-source.controller.js';
import { AlbumSuggestionController } from 'src/controllers/album-suggestion.controller.js';
import { AlbumController } from 'src/controllers/album.controller.js';
import { AnalyticsController } from 'src/controllers/analytics.controller.js';
import { ApiKeyController } from 'src/controllers/api-key.controller.js';
import { AppController } from 'src/controllers/app.controller.js';
import { ArchiveOperationController } from 'src/controllers/archive-operation.controller.js';
import { AssetAnnotationController } from 'src/controllers/asset-annotation.controller.js';
import { AssetCompanionController } from 'src/controllers/asset-companion.controller.js';
import { AssetDevelopController } from 'src/controllers/asset-develop.controller.js';
import { AssetFilesController } from 'src/controllers/asset-file.controller.js';
import { AssetLedgerAdminController, AssetLedgerController } from 'src/controllers/asset-ledger.controller.js';
import { AssetMediaController } from 'src/controllers/asset-media.controller.js';
import { AssetPaletteController } from 'src/controllers/asset-palette.controller.js';
import { AssetRestorationController } from 'src/controllers/asset-restoration.controller.js';
import { AssetSourceController } from 'src/controllers/asset-source.controller.js';
import { AssetUploadResourceController } from 'src/controllers/asset-upload-resource.controller.js';
import { AssetController } from 'src/controllers/asset.controller.js';
import { AssistantController } from 'src/controllers/assistant.controller.js';
import { AttentionController } from 'src/controllers/attention.controller.js';
import { AuthAdminController } from 'src/controllers/auth-admin.controller.js';
import { AuthController } from 'src/controllers/auth.controller.js';
import { BackupDeviceAdminController, BackupDeviceController } from 'src/controllers/backup-device.controller.js';
import { BestPhotosController } from 'src/controllers/best-photos.controller.js';
import { BoardsLibraryController } from 'src/controllers/boards-library.controller.js';
import { BookmarkController } from 'src/controllers/bookmark.controller.js';
import { BrowserExtensionSignInController } from 'src/controllers/browser-extension-sign-in.controller.js';
import { BuddyBackupPeerController } from 'src/controllers/buddy-backup-peer.controller.js';
import { BuddyBackupAdminController, BuddyBackupOwnerController } from 'src/controllers/buddy-backup.controller.js';
import { CaptureController } from 'src/controllers/capture.controller.js';
import { CastController } from 'src/controllers/cast.controller.js';
import { ClassificationController } from 'src/controllers/classification.controller.js';
import { ClientsPaymentsController } from 'src/controllers/clients-payments.controller.js';
import { CloudAdminController } from 'src/controllers/cloud-admin.controller.js';
import { CloudBackupAdminController } from 'src/controllers/cloud-backup-admin.controller.js';
import { CloudBackupOwnerController } from 'src/controllers/cloud-backup-owner.controller.js';
import { CloudCreateController } from 'src/controllers/cloud-create.controller.js';
import { CloudMlAdminController } from 'src/controllers/cloud-ml-admin.controller.js';
import { CloudMlController } from 'src/controllers/cloud-ml.controller.js';
import { ClusterGroupController } from 'src/controllers/cluster-group.controller.js';
import { ConfigAdminController } from 'src/controllers/config-admin.controller.js';
import { ConfigPublicController } from 'src/controllers/config-public.controller.js';
import { ConfigUserController } from 'src/controllers/config-user.controller.js';
import { ConnectEventController } from 'src/controllers/connect-event.controller.js';
import { ConnectMediaController } from 'src/controllers/connect-media.controller.js';
import { ConnectController } from 'src/controllers/connect.controller.js';
import { DatabaseBackupController } from 'src/controllers/database-backup.controller.js';
import { DateDoctorController } from 'src/controllers/date-doctor.controller.js';
import { DesktopDeviceController } from 'src/controllers/desktop-device.controller.js';
import { DesktopOfflineAlbumController } from 'src/controllers/desktop-offline-album.controller.js';
import { DesktopOfflineGrantController } from 'src/controllers/desktop-offline-grant.controller.js';
import { DesktopTranscodeController } from 'src/controllers/desktop-transcode.controller.js';
import { DesktopWorkerController } from 'src/controllers/desktop-worker.controller.js';
import { DevelopBatchController } from 'src/controllers/develop-batch.controller.js';
import { DevelopStyleController } from 'src/controllers/develop-style.controller.js';
import { DocumentController } from 'src/controllers/document.controller.js';
import { DownloadController } from 'src/controllers/download.controller.js';
import { DuplicateAdminController } from 'src/controllers/duplicate-admin.controller.js';
import { DuplicateReviewController } from 'src/controllers/duplicate-review.controller.js';
import { DuplicateController } from 'src/controllers/duplicate.controller.js';
import { EagleImportController } from 'src/controllers/eagle-import.controller.js';
import { EnrichmentController } from 'src/controllers/enrichment.controller.js';
import { FaceController } from 'src/controllers/face.controller.js';
import { AssetReactionController, FeedController } from 'src/controllers/feed.controller.js';
import { FoundFileAdminController } from 'src/controllers/found-file-admin.controller.js';
import { FrameController } from 'src/controllers/frame.controller.js';
import { FrameleafAuthController } from 'src/controllers/frameleaf-auth.controller.js';
import {
  FrameleafLibraryMoveAdminController,
  FrameleafLibraryMoveController,
  FrameleafLibraryMoveNoticeController,
} from 'src/controllers/frameleaf-library-move.controller.js';
import { FrameleafLibrarySetupController } from 'src/controllers/frameleaf-library-setup.controller.js';
import { FrameleafServerSetupController } from 'src/controllers/frameleaf-server-setup.controller.js';
import { HardwareCheckController } from 'src/controllers/hardware-check.controller.js';
import { HelpController } from 'src/controllers/help.controller.js';
import { HolidayMessageController } from 'src/controllers/holiday-message.controller.js';
import { HouseholdLinkController } from 'src/controllers/household-link.controller.js';
import { HouseholdPeerController } from 'src/controllers/household-peer.controller.js';
import { HouseholdReceiveController } from 'src/controllers/household-receive.controller.js';
import { HouseholdShareController } from 'src/controllers/household-share.controller.js';
import { ICloudIdentityController } from 'src/controllers/icloud-identity.controller.js';
import { ICloudSyncController } from 'src/controllers/icloud-sync.controller.js';
import { IdenticalFilesController } from 'src/controllers/identical-files.controller.js';
import { ImportConnectorController } from 'src/controllers/import-connector.controller.js';
import { ImportPickController, ImportSignInController } from 'src/controllers/import-sign-in.controller.js';
import { IntegrityAdminController } from 'src/controllers/integrity-admin.controller.js';
import { ItemShareController } from 'src/controllers/item-share.controller.js';
import { JobController } from 'src/controllers/job.controller.js';
import { LegacyContactController } from 'src/controllers/legacy-contact.controller.js';
import { LibraryItemController } from 'src/controllers/library-item.controller.js';
import { LibraryProgressController } from 'src/controllers/library-progress.controller.js';
import { LibraryAdminController, LibraryController } from 'src/controllers/library.controller.js';
import { LicenseAdminController, LicenseController } from 'src/controllers/license-admin.controller.js';
import { LivePhotoController } from 'src/controllers/live-photo.controller.js';
import { LocationFillController } from 'src/controllers/location-fill.controller.js';
import { LocationHistoryController } from 'src/controllers/location-history.controller.js';
import { LockedEncryptionController } from 'src/controllers/locked-encryption.controller.js';
import { MailConnectionController } from 'src/controllers/mail-connection.controller.js';
import { MaintenanceController } from 'src/controllers/maintenance.controller.js';
import { MapController } from 'src/controllers/map.controller.js';
import { McpController } from 'src/controllers/mcp.controller.js';
import { MediaHealthController } from 'src/controllers/media-health.controller.js';
import {
  MediaConnectionController,
  MediaCreatorController,
  MediaImportController,
  MediaSubscriptionController,
  MediaWatchController,
} from 'src/controllers/media-import.controller.js';
import { MediaOperationController } from 'src/controllers/media-operation.controller.js';
import { MemoryController } from 'src/controllers/memory.controller.js';
import { MlDestinationController } from 'src/controllers/ml-destination.controller.js';
import { ModelDownloadKeyController } from 'src/controllers/model-download-key.controller.js';
import { NotificationAdminController } from 'src/controllers/notification-admin.controller.js';
import { NotificationController } from 'src/controllers/notification.controller.js';
import {
  OAuthAppAdminController,
  OAuthAppController,
  OAuthAppWellKnownController,
} from 'src/controllers/oauth-app.controller.js';
import { OAuthController } from 'src/controllers/oauth.controller.js';
import { OvernightController } from 'src/controllers/overnight.controller.js';
import { PartnerController } from 'src/controllers/partner.controller.js';
import { PasskeyController } from 'src/controllers/passkey.controller.js';
import { PersonController } from 'src/controllers/person.controller.js';
import { PetController } from 'src/controllers/pet.controller.js';
import {
  AssetLocationInsightController,
  PhotoLocationsController,
} from 'src/controllers/photo-locations.controller.js';
import { PhotoSourceCatalogController } from 'src/controllers/photo-source-catalog.controller.js';
import { PhotoSourceController } from 'src/controllers/photo-source.controller.js';
import { PhotoToolsController } from 'src/controllers/photo-tools.controller.js';
import { PhotographyBookingController } from 'src/controllers/photography-booking.controller.js';
import { PhotographyCampaignController } from 'src/controllers/photography-campaign.controller.js';
import { PhotographyContractController } from 'src/controllers/photography-contract.controller.js';
import { PhotographyInvoiceController } from 'src/controllers/photography-invoice.controller.js';
import { PhotographyPaymentController } from 'src/controllers/photography-payment.controller.js';
import { PhotographyWorkflowController } from 'src/controllers/photography-workflow.controller.js';
import { PhotographyWorkspaceController } from 'src/controllers/photography-workspace.controller.js';
import { PhysicalDeduplicationController } from 'src/controllers/physical-deduplication.controller.js';
import { PhysicalFileTrashController } from 'src/controllers/physical-file-trash.controller.js';
import { PlaybackSelfTestController } from 'src/controllers/playback-self-test.controller.js';
import { PluginController } from 'src/controllers/plugin.controller.js';
import { PreservationController } from 'src/controllers/preservation.controller.js';
import { PrintBackController } from 'src/controllers/print-back.controller.js';
import { PrintStoreController } from 'src/controllers/print-store.controller.js';
import { PrintController } from 'src/controllers/print.controller.js';
import { PrivateLogsController } from 'src/controllers/private-logs.controller.js';
import { PushController } from 'src/controllers/push.controller.js';
import { QueueController } from 'src/controllers/queue.controller.js';
import { RawSupportController } from 'src/controllers/raw-support.controller.js';
import { RenderWorkerAdminController, RenderWorkerController } from 'src/controllers/render-worker.controller.js';
import { RotationSuggestionController } from 'src/controllers/rotation-suggestion.controller.js';
import { SafetyController } from 'src/controllers/safety.controller.js';
import { SamePhotoController } from 'src/controllers/same-photo.controller.js';
import { ScanSplitController } from 'src/controllers/scan-split.controller.js';
import { SearchController } from 'src/controllers/search.controller.js';
import { ServerController } from 'src/controllers/server.controller.js';
import { SessionController } from 'src/controllers/session.controller.js';
import { SharedLinkController } from 'src/controllers/shared-link.controller.js';
import { SharedSpaceController } from 'src/controllers/shared-space.controller.js';
import { SmartAlbumController } from 'src/controllers/smart-album.controller.js';
import { SourceResourceController } from 'src/controllers/source-resource.controller.js';
import { SpeechController } from 'src/controllers/speech.controller.js';
import { StackController } from 'src/controllers/stack.controller.js';
import { StorageMigrationAdminController } from 'src/controllers/storage-migration-admin.controller.js';
import { StudioBundleController } from 'src/controllers/studio-bundle.controller.js';
import { StudioCaptionTranslationController } from 'src/controllers/studio-caption-translation.controller.js';
import { StudioCatalogController } from 'src/controllers/studio-catalog.controller.js';
import { StudioCutoutController } from 'src/controllers/studio-cutout.controller.js';
import { StudioEditorImportController } from 'src/controllers/studio-editor-import.controller.js';
import { StudioExportController } from 'src/controllers/studio-export.controller.js';
import { StudioMediaController } from 'src/controllers/studio-media.controller.js';
import { StudioMovieController } from 'src/controllers/studio-movie.controller.js';
import { StudioPreviewStreamController } from 'src/controllers/studio-preview-stream.controller.js';
import { StudioPreviewController } from 'src/controllers/studio-preview.controller.js';
import { StudioProjectImportController } from 'src/controllers/studio-project-import.controller.js';
import { StudioProjectController } from 'src/controllers/studio-project.controller.js';
import { StudioReframeController } from 'src/controllers/studio-reframe.controller.js';
import { StudioSendBackController } from 'src/controllers/studio-send-back.controller.js';
import { StudioSourceResolutionController } from 'src/controllers/studio-source-resolution.controller.js';
import { StudioSourceController } from 'src/controllers/studio-source.controller.js';
import { StudioVoiceCleanupController } from 'src/controllers/studio-voice-cleanup.controller.js';
import { StudioWorkspaceController } from 'src/controllers/studio-workspace.controller.js';
import { SyncController } from 'src/controllers/sync.controller.js';
import { SystemConfigController } from 'src/controllers/system-config.controller.js';
import { SystemMetadataController } from 'src/controllers/system-metadata.controller.js';
import { TagController } from 'src/controllers/tag.controller.js';
import { TakeoutController } from 'src/controllers/takeout.controller.js';
import { TidyUpController } from 'src/controllers/tidy-up.controller.js';
import { TidyController } from 'src/controllers/tidy.controller.js';
import { TimelineController } from 'src/controllers/timeline.controller.js';
import { TrashAdminController, TrashController } from 'src/controllers/trash.controller.js';
import { UpgradeCheckController } from 'src/controllers/upgrade-check.controller.js';
import { UserAdminController } from 'src/controllers/user-admin.controller.js';
import { UserGroupAdminController, UserGroupController } from 'src/controllers/user-group.controller.js';
import { UserPlaceController } from 'src/controllers/user-place.controller.js';
import { UserController } from 'src/controllers/user.controller.js';
import { UtilitiesController } from 'src/controllers/utilities.controller.js';
import { VideoStreamController } from 'src/controllers/video-stream.controller.js';
import { VideoUnderstandingController } from 'src/controllers/video-understanding.controller.js';
import { ViewController } from 'src/controllers/view.controller.js';
import { WildlifeController } from 'src/controllers/wildlife.controller.js';
import { WorkerInventoryController } from 'src/controllers/worker-inventory.controller.js';
import { WorkflowController } from 'src/controllers/workflow.controller.js';

/** Registered NestJS HTTP controllers grouped by functional domain. */
export const controllers = [
  // Core Application, Authentication, Accounts & Notifications
  AppController,
  AuthController,
  AuthAdminController,
  FrameleafAuthController,
  OAuthController,
  OAuthAppWellKnownController,
  OAuthAppAdminController,
  OAuthAppController,
  PasskeyController,
  ApiKeyController,
  SessionController,
  BrowserExtensionSignInController,
  UserController,
  UserAdminController,
  UserGroupAdminController,
  UserGroupController,
  UserPlaceController,
  AccountEventAdminController,
  AccountEventController,
  AccountRequestAdminController,
  AccountRequestController,
  HolidayMessageController,
  PartnerController,
  LegacyContactController,
  LockedEncryptionController,
  SafetyController,
  NotificationAdminController,
  NotificationController,
  PushController,
  MailConnectionController,

  // Assets, Media Delivery & Editing
  AssetSourceController,
  AssetUploadResourceController,
  AssetAnnotationController,
  AssetCompanionController,
  AssetDevelopController,
  AssetLedgerAdminController,
  AssetLedgerController,
  AssetMediaController,
  AssetPaletteController,
  AssetRestorationController,
  AssetFilesController,
  AssetController,
  DevelopBatchController,
  DevelopStyleController,
  LivePhotoController,
  DocumentController,
  DownloadController,
  StackController,
  RawSupportController,
  VideoStreamController,
  VideoUnderstandingController,
  PlaybackSelfTestController,
  PhotoToolsController,
  ScanSplitController,
  CaptureController,

  // Albums, Libraries, Sharing & Organization
  AlbumActionsController,
  AlbumItemsController,
  AlbumOrderController,
  AlbumSourceController,
  AlbumCleanupController,
  AlbumMergeController,
  AlbumSuggestionController,
  AlbumController,
  SmartAlbumController,
  SharedLinkController,
  SharedSpaceController,
  ItemShareController,
  ActivityController,
  FeedController,
  AssetReactionController,
  BoardsLibraryController,
  BookmarkController,
  FrameController,
  TimelineController,
  ViewController,
  TagController,
  MemoryController,
  SearchController,
  MapController,
  PhotoLocationsController,
  AssetLocationInsightController,
  LocationHistoryController,
  LocationFillController,
  DateDoctorController,
  RotationSuggestionController,
  LibraryItemController,
  LibraryProgressController,
  LibraryAdminController,
  LibraryController,
  TrashAdminController,
  TrashController,

  // People, Intelligence, ML & Deduplication
  FaceController,
  PersonController,
  PetController,
  WildlifeController,
  ClusterGroupController,
  ClassificationController,
  EnrichmentController,
  SpeechController,
  AssistantController,
  BestPhotosController,
  AttentionController,
  AnalyticsController,
  TidyController,
  TidyUpController,
  DuplicateAdminController,
  DuplicateReviewController,
  DuplicateController,
  IdenticalFilesController,
  PhysicalDeduplicationController,
  PhysicalFileTrashController,
  MlDestinationController,
  CloudMlAdminController,
  CloudMlController,
  ModelDownloadKeyController,

  // Imports, Sync & External Connections
  SyncController,
  ICloudIdentityController,
  ICloudSyncController,
  EagleImportController,
  TakeoutController,
  ImportConnectorController,
  ImportSignInController,
  ImportPickController,
  PhotoSourceCatalogController,
  PhotoSourceController,
  SourceResourceController,
  MediaConnectionController,
  MediaCreatorController,
  MediaImportController,
  MediaSubscriptionController,
  MediaWatchController,
  ConnectEventController,
  ConnectMediaController,
  ConnectController,

  // Studio & Video Production
  StudioBundleController,
  StudioCaptionTranslationController,
  StudioCatalogController,
  StudioCutoutController,
  StudioEditorImportController,
  StudioExportController,
  StudioMediaController,
  StudioMovieController,
  StudioPreviewStreamController,
  StudioPreviewController,
  StudioProjectImportController,
  StudioProjectController,
  StudioReframeController,
  StudioSendBackController,
  StudioSourceResolutionController,
  StudioSourceController,
  StudioVoiceCleanupController,
  StudioWorkspaceController,

  // Photography Business & Print
  PhotographyWorkspaceController,
  PhotographyBookingController,
  PhotographyCampaignController,
  PhotographyContractController,
  PhotographyInvoiceController,
  PhotographyPaymentController,
  PhotographyWorkflowController,
  ClientsPaymentsController,
  PrintBackController,
  PrintStoreController,
  PrintController,

  // Backups, Preservation, Household & Cloud
  DatabaseBackupController,
  BackupDeviceAdminController,
  BackupDeviceController,
  CloudAdminController,
  CloudBackupAdminController,
  CloudBackupOwnerController,
  CloudCreateController,
  BuddyBackupAdminController,
  BuddyBackupOwnerController,
  BuddyBackupPeerController,
  HouseholdLinkController,
  HouseholdPeerController,
  HouseholdReceiveController,
  HouseholdShareController,
  PreservationController,
  ArchiveOperationController,
  StorageMigrationAdminController,

  // Desktop, Render Workers & Integrations
  DesktopDeviceController,
  DesktopOfflineAlbumController,
  DesktopOfflineGrantController,
  DesktopTranscodeController,
  DesktopWorkerController,
  RenderWorkerAdminController,
  RenderWorkerController,
  WorkerInventoryController,
  CastController,
  McpController,
  PluginController,
  WorkflowController,
  HelpController,

  // System Configuration, Setup, Jobs & Maintenance
  ConfigAdminController,
  ConfigPublicController,
  ConfigUserController,
  SystemConfigController,
  SystemMetadataController,
  ServerController,
  FrameleafServerSetupController,
  FrameleafLibrarySetupController,
  FrameleafLibraryMoveAdminController,
  FrameleafLibraryMoveNoticeController,
  FrameleafLibraryMoveController,
  LicenseAdminController,
  LicenseController,
  HardwareCheckController,
  UpgradeCheckController,
  JobController,
  QueueController,
  OvernightController,
  MaintenanceController,
  IntegrityAdminController,
  FoundFileAdminController,
  SamePhotoController,
  MediaHealthController,
  MediaOperationController,
  PrivateLogsController,
  UtilitiesController,
];
