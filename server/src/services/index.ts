import { AccountEventService } from 'src/services/account-event.service.js';
import { AccountRequestService } from 'src/services/account-request.service.js';
import { ActivityService } from 'src/services/activity.service.js';
import { AlbumActionsService } from 'src/services/album-actions.service.js';
import { AlbumChangeRunService } from 'src/services/album-change-run.service.js';
import { AlbumCleanupService } from 'src/services/album-cleanup.service.js';
import { AlbumDateHealService } from 'src/services/album-date-heal.service.js';
import { AlbumItemsService } from 'src/services/album-items.service.js';
import { AlbumMergeService } from 'src/services/album-merge.service.js';
import { AlbumOrderService } from 'src/services/album-order.service.js';
import { AlbumSourceService } from 'src/services/album-source.service.js';
import { AlbumSuggestionService } from 'src/services/album-suggestion.service.js';
import { AlbumService } from 'src/services/album.service.js';
import { AnalyticsService } from 'src/services/analytics.service.js';
import { ApiKeyService } from 'src/services/api-key.service.js';
import { ApiService } from 'src/services/api.service.js';
import { ArchiveOperationService } from 'src/services/archive-operation.service.js';
import { AssetAnnotationService } from 'src/services/asset-annotation.service.js';
import { AssetCompanionService } from 'src/services/asset-companion.service.js';
import { AssetDevelopService } from 'src/services/asset-develop.service.js';
import { AssetFileService } from 'src/services/asset-file.service.js';
import { AssetLedgerService } from 'src/services/asset-ledger.service.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { AssetPaletteService } from 'src/services/asset-palette.service.js';
import { AssetRestorationService } from 'src/services/asset-restoration.service.js';
import { AssetSourceService } from 'src/services/asset-source.service.js';
import { AssetUploadDirectService } from 'src/services/asset-upload-direct.service.js';
import { AssetUploadResourceService } from 'src/services/asset-upload-resource.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { AssistantActionService } from 'src/services/assistant-action.service.js';
import { AssistantService } from 'src/services/assistant.service.js';
import { AttentionService } from 'src/services/attention.service.js';
import { AuthAdminService } from 'src/services/auth-admin.service.js';
import { AuthService } from 'src/services/auth.service.js';
import { AutoStackService } from 'src/services/auto-stack.service.js';
import { BackupDeviceService } from 'src/services/backup-device.service.js';
import { BackupSequenceService } from 'src/services/backup-sequence.service.js';
import { BestPhotosService } from 'src/services/best-photos.service.js';
import { BoardsLibraryService } from 'src/services/boards-library.service.js';
import { BookmarkService } from 'src/services/bookmark.service.js';
import { BrowserExtensionSignInService } from 'src/services/browser-extension-sign-in.service.js';
import { BuddyBackupCaptureService } from 'src/services/buddy-backup-capture.service.js';
import { BuddyBackupPeerService } from 'src/services/buddy-backup-peer.service.js';
import { BuddyBackupRecoveryService } from 'src/services/buddy-backup-recovery.service.js';
import { BuddyBackupRestoreService } from 'src/services/buddy-backup-restore.service.js';
import { BuddyBackupService } from 'src/services/buddy-backup.service.js';
import { BulkOperationService } from 'src/services/bulk-operation.service.js';
import { BundledRenderWorkerService } from 'src/services/bundled-render-worker.service.js';
import { CaptureService } from 'src/services/capture.service.js';
import { CastService } from 'src/services/cast.service.js';
import { ClassificationService } from 'src/services/classification.service.js';
import { CliService } from 'src/services/cli.service.js';
import { ClientsPaymentsService } from 'src/services/clients-payments.service.js';
import { CloudBackupDetailsService } from 'src/services/cloud-backup-details.service.js';
import { CloudBackupService } from 'src/services/cloud-backup.service.js';
import { CloudCreateService } from 'src/services/cloud-create.service.js';
import { CloudLibraryBatchService } from 'src/services/cloud-library-batch.service.js';
import { CloudMlBatchService } from 'src/services/cloud-ml-batch.service.js';
import { CloudMlJobService } from 'src/services/cloud-ml-job.service.js';
import { CloudMlService } from 'src/services/cloud-ml.service.js';
import { ClusterGroupService } from 'src/services/cluster-group.service.js';
import { ConnectEventService } from 'src/services/connect-event.service.js';
import { ConnectMediaService } from 'src/services/connect-media.service.js';
import { ConnectService } from 'src/services/connect.service.js';
import { ContentCredentialSigningService } from 'src/services/content-credential-signing.service.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { DatabaseService } from 'src/services/database.service.js';
import { DateDoctorService } from 'src/services/date-doctor.service.js';
import { DescriptionTagCleanupService } from 'src/services/description-tag-cleanup.service.js';
import { DesktopAssistanceActivationService } from 'src/services/desktop-assistance-activation.service.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { DesktopDeviceService } from 'src/services/desktop-device.service.js';
import { DesktopMlService } from 'src/services/desktop-ml.service.js';
import { DesktopOfflineAlbumService } from 'src/services/desktop-offline-album.service.js';
import { DesktopOfflineGrantService } from 'src/services/desktop-offline-grant.service.js';
import { DesktopQualificationService } from 'src/services/desktop-qualification.service.js';
import { DesktopTranscodeService } from 'src/services/desktop-transcode.service.js';
import { DesktopWorkerAuthService } from 'src/services/desktop-worker-auth.service.js';
import { DesktopWorkerService } from 'src/services/desktop-worker.service.js';
import { DevelopBatchService } from 'src/services/develop-batch.service.js';
import { DevelopImportService } from 'src/services/develop-import.service.js';
import { DevelopStyleService } from 'src/services/develop-style.service.js';
import { DocumentService } from 'src/services/document.service.js';
import { DownloadService } from 'src/services/download.service.js';
import { DuplicateDecisionService } from 'src/services/duplicate-decision.service.js';
import { DuplicateService } from 'src/services/duplicate.service.js';
import { EagleImportWorkerService } from 'src/services/eagle-import-worker.service.js';
import { EagleImportService } from 'src/services/eagle-import.service.js';
import { EnrichmentPlanService } from 'src/services/enrichment-plan.service.js';
import { FaceFolderExclusionService } from 'src/services/face-folder-exclusion.service.js';
import { FeedService } from 'src/services/feed.service.js';
import { FolderAlbumService } from 'src/services/folder-album.service.js';
import { FoundFilesService } from 'src/services/found-files.service.js';
import { FrameDepthMapService } from 'src/services/frame-depth-map.service.js';
import { FrameService } from 'src/services/frame.service.js';
import { FrameleafAuthService } from 'src/services/frameleaf-auth.service.js';
import { FrameleafCloudTourService } from 'src/services/frameleaf-cloud-tour.service.js';
import { FrameleafCloudService } from 'src/services/frameleaf-cloud.service.js';
import { FrameleafLibraryMoveService } from 'src/services/frameleaf-library-move.service.js';
import { FrameleafLibrarySetupService } from 'src/services/frameleaf-library-setup.service.js';
import { FrameleafLicenseService } from 'src/services/frameleaf-license.service.js';
import { FrameleafRemoteAccessService } from 'src/services/frameleaf-remote-access.service.js';
import { FrameleafServerSetupService } from 'src/services/frameleaf-server-setup.service.js';
import { GedcomService } from 'src/services/gedcom.service.js';
import { HardwareCheckService } from 'src/services/hardware-check.service.js';
import { HelpService } from 'src/services/help.service.js';
import { HlsService } from 'src/services/hls.service.js';
import { HolidayMessageService } from 'src/services/holiday-message.service.js';
import { HouseholdLinkService } from 'src/services/household-link.service.js';
import { HouseholdPeerService } from 'src/services/household-peer.service.js';
import { HouseholdReceiveService } from 'src/services/household-receive.service.js';
import { HouseholdShareService } from 'src/services/household-share.service.js';
import { ICloudAlbumService } from 'src/services/icloud-album.service.js';
import { ICloudAuditService } from 'src/services/icloud-audit.service.js';
import { ICloudIdentityAdoptionService } from 'src/services/icloud-identity-adoption.service.js';
import { ICloudIdentityService } from 'src/services/icloud-identity.service.js';
import { ICloudMetadataService } from 'src/services/icloud-metadata.service.js';
import { ICloudRelationsService } from 'src/services/icloud-relations.service.js';
import { ICloudScheduledStagingService } from 'src/services/icloud-scheduled-staging.service.js';
import { ICloudScheduledWorkerService } from 'src/services/icloud-scheduled-worker.service.js';
import { ICloudStagingService } from 'src/services/icloud-staging.service.js';
import { ICloudSyncService } from 'src/services/icloud-sync.service.js';
import { ICloudWeeklyService } from 'src/services/icloud-weekly.service.js';
import { IdenticalFilesService } from 'src/services/identical-files.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { ImportConnectorWorkerService } from 'src/services/import-connector-worker.service.js';
import { ImportConnectorService } from 'src/services/import-connector.service.js';
import { ImportSignInService } from 'src/services/import-sign-in.service.js';
import { IntegrityService } from 'src/services/integrity.service.js';
import { ItemShareService } from 'src/services/item-share.service.js';
import { JobService } from 'src/services/job.service.js';
import { LanDiscoveryService } from 'src/services/lan-discovery.service.js';
import { LegacyContactService } from 'src/services/legacy-contact.service.js';
import { LibraryItemService } from 'src/services/library-item.service.js';
import { LibraryProgressService } from 'src/services/library-progress.service.js';
import { LibraryScanService } from 'src/services/library-scan.service.js';
import { LibraryService } from 'src/services/library.service.js';
import { LivePhotoService } from 'src/services/live-photo.service.js';
import { LocationFillService } from 'src/services/location-fill.service.js';
import { LocationHistoryService } from 'src/services/location-history.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { LockedSealService } from 'src/services/locked-seal.service.js';
import { MailConnectionService } from 'src/services/mail-connection.service.js';
import { MaintenanceService } from 'src/services/maintenance.service.js';
import { MapService } from 'src/services/map.service.js';
import { McpPreviewService } from 'src/services/mcp-preview.service.js';
import { McpService } from 'src/services/mcp.service.js';
import { MediaHealthOperationService } from 'src/services/media-health-operation.service.js';
import { MediaHealthService } from 'src/services/media-health.service.js';
import { MediaImportService } from 'src/services/media-import.service.js';
import { MediaIntegrityService } from 'src/services/media-integrity.service.js';
import { MediaOperationEventService } from 'src/services/media-operation-event.service.js';
import { MediaOperationSweepService } from 'src/services/media-operation-sweep.service.js';
import { MediaOperationService } from 'src/services/media-operation.service.js';
import { MediaRecoveryService } from 'src/services/media-recovery.service.js';
import { MediaService } from 'src/services/media.service.js';
import { MemoryHighlightService } from 'src/services/memory-highlight.service.js';
import { MemoryService } from 'src/services/memory.service.js';
import { MetadataService } from 'src/services/metadata.service.js';
import { MlDestinationService } from 'src/services/ml-destination.service.js';
import { ModelDownloadKeyService } from 'src/services/model-download-key.service.js';
import { MultilingualSearchService } from 'src/services/multilingual-search.service.js';
import { NotificationAdminService } from 'src/services/notification-admin.service.js';
import { NotificationService } from 'src/services/notification.service.js';
import { OAuthAppService } from 'src/services/oauth-app.service.js';
import { OcrService } from 'src/services/ocr.service.js';
import { OvernightService } from 'src/services/overnight.service.js';
import { PartnerCopyService } from 'src/services/partner-copy.service.js';
import { PartnerLockService } from 'src/services/partner-lock.service.js';
import { PartnerLockedNoticeService } from 'src/services/partner-locked-notice.service.js';
import { PartnerPeopleService } from 'src/services/partner-people.service.js';
import { PartnerService } from 'src/services/partner.service.js';
import { PasskeyService } from 'src/services/passkey.service.js';
import { PersonCategoryService } from 'src/services/person-category.service.js';
import { PersonLinkService } from 'src/services/person-link.service.js';
import { PersonRelationshipService } from 'src/services/person-relationship.service.js';
import { PersonResetService } from 'src/services/person-reset.service.js';
import { PersonService } from 'src/services/person.service.js';
import { PetRecognitionService } from 'src/services/pet-recognition.service.js';
import { PetService } from 'src/services/pet.service.js';
import { PhoneSignInCodeService } from 'src/services/phone-sign-in-code.service.js';
import { PhotoLocationsService } from 'src/services/photo-locations.service.js';
import { PhotoSourceCatalogService } from 'src/services/photo-source-catalog.service.js';
import { PhotoSourceService } from 'src/services/photo-source.service.js';
import { PhotoToolsService } from 'src/services/photo-tools.service.js';
import { PhotographyBookingService } from 'src/services/photography-booking.service.js';
import { PhotographyBulkService } from 'src/services/photography-bulk.service.js';
import { PhotographyCampaignService } from 'src/services/photography-campaign.service.js';
import { PhotographyContractService } from 'src/services/photography-contract.service.js';
import { PhotographyInvoiceService } from 'src/services/photography-invoice.service.js';
import { PhotographyPaymentService } from 'src/services/photography-payment.service.js';
import { PhotographyReminderService } from 'src/services/photography-reminder.service.js';
import { PhotographySelfieService } from 'src/services/photography-selfie.service.js';
import { PhotographySiteService } from 'src/services/photography-site.service.js';
import { PhotographyWorkflowService } from 'src/services/photography-workflow.service.js';
import { PhotographyWorkspaceService } from 'src/services/photography-workspace.service.js';
import { PhysicalFileTrashService } from 'src/services/physical-file-trash.service.js';
import { PinnedCollectionService } from 'src/services/pinned-collection.service.js';
import { PlaybackSelfTestService } from 'src/services/playback-self-test.service.js';
import { PluginService } from 'src/services/plugin.service.js';
import { PreservationWorkerService } from 'src/services/preservation-worker.service.js';
import { PreservationService } from 'src/services/preservation.service.js';
import { PrintBackService } from 'src/services/print-back.service.js';
import { PrintCloudService } from 'src/services/print-cloud.service.js';
import { PrintDesignService } from 'src/services/print-design.service.js';
import { PrintStoreService } from 'src/services/print-store.service.js';
import { PrintService } from 'src/services/print.service.js';
import { PrivateLogsService } from 'src/services/private-logs.service.js';
import { PrivateMlLogsService } from 'src/services/private-ml-logs.service.js';
import { PushService } from 'src/services/push.service.js';
import { QueueProgressEventService } from 'src/services/queue-progress-event.service.js';
import { QueueService } from 'src/services/queue.service.js';
import { RawSupportService } from 'src/services/raw-support.service.js';
import { RenderWorkerService } from 'src/services/render-worker.service.js';
import { RestorationWorkerService } from 'src/services/restoration-worker.service.js';
import { RotationSuggestionService } from 'src/services/rotation-suggestion.service.js';
import { RunningJobService } from 'src/services/running-job.service.js';
import { SafetyService } from 'src/services/safety.service.js';
import { SamePhotoService } from 'src/services/same-photo.service.js';
import { ScanSplitService } from 'src/services/scan-split.service.js';
import { SearchService } from 'src/services/search.service.js';
import { SeenLabelsService } from 'src/services/seen-labels.service.js';
import { ServerService } from 'src/services/server.service.js';
import { SessionService } from 'src/services/session.service.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { SharedSpaceService } from 'src/services/shared-space.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { SmartAlbumService } from 'src/services/smart-album.service.js';
import { SmartInfoService } from 'src/services/smart-info.service.js';
import { SourceResourceAuthService } from 'src/services/source-resource-auth.service.js';
import { SpeechService } from 'src/services/speech.service.js';
import { StackService } from 'src/services/stack.service.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { StorageService } from 'src/services/storage.service.js';
import { StudioBundleService } from 'src/services/studio-bundle.service.js';
import { StudioCaptionTranslationService } from 'src/services/studio-caption-translation.service.js';
import { StudioCatalogService } from 'src/services/studio-catalog.service.js';
import { StudioCutoutService } from 'src/services/studio-cutout.service.js';
import { StudioEditorImportService } from 'src/services/studio-editor-import.service.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { StudioImportPublicationService } from 'src/services/studio-import-publication.service.js';
import { StudioMediaService } from 'src/services/studio-media.service.js';
import { StudioMovieService } from 'src/services/studio-movie.service.js';
import { StudioPreviewStreamService } from 'src/services/studio-preview-stream.service.js';
import { StudioPreviewService } from 'src/services/studio-preview.service.js';
import { StudioProjectImportService } from 'src/services/studio-project-import.service.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import { StudioReframeService } from 'src/services/studio-reframe.service.js';
import { StudioResourceService } from 'src/services/studio-resource.service.js';
import { StudioReverseConformCommandService } from 'src/services/studio-reverse-conform-command.service.js';
import { StudioReverseConformService } from 'src/services/studio-reverse-conform.service.js';
import { StudioRevocationService } from 'src/services/studio-revocation.service.js';
import { StudioSendBackService } from 'src/services/studio-send-back.service.js';
import { StudioSourceResolutionService } from 'src/services/studio-source-resolution.service.js';
import { StudioStabiliseService } from 'src/services/studio-stabilise.service.js';
import { StudioTranscriptionService } from 'src/services/studio-transcription.service.js';
import { StudioVoiceCleanupService } from 'src/services/studio-voice-cleanup.service.js';
import { StudioWorkspaceService } from 'src/services/studio-workspace.service.js';
import { SyncService } from 'src/services/sync.service.js';
import { SystemConfigService } from 'src/services/system-config.service.js';
import { SystemMetadataService } from 'src/services/system-metadata.service.js';
import { TagService } from 'src/services/tag.service.js';
import { TakeoutWorkerService } from 'src/services/takeout-worker.service.js';
import { TakeoutService } from 'src/services/takeout.service.js';
import { TidyUpService } from 'src/services/tidy-up.service.js';
import { TidyService } from 'src/services/tidy.service.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { TranscodingService } from 'src/services/transcoding.service.js';
import { TrashService } from 'src/services/trash.service.js';
import { UpgradeCheckService } from 'src/services/upgrade-check.service.js';
import { UserAdminService } from 'src/services/user-admin.service.js';
import { UserGroupService } from 'src/services/user-group.service.js';
import { UserPlaceService } from 'src/services/user-place.service.js';
import { UserService } from 'src/services/user.service.js';
import { UtilitiesService } from 'src/services/utilities.service.js';
import { VersionService } from 'src/services/version.service.js';
import { VideoMomentIndexService } from 'src/services/video-moment-index.service.js';
import { VideoUnderstandingService } from 'src/services/video-understanding.service.js';
import { ViewService } from 'src/services/view.service.js';
import { WildlifeService } from 'src/services/wildlife.service.js';
import { WorkerInventoryService } from 'src/services/worker-inventory.service.js';
import { WorkflowExecutionService } from 'src/services/workflow-execution.service.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { ZeroShotTaggingService } from 'src/services/zero-shot-tagging.service.js';

const authAndAccountServices = [
  AccountEventService,
  AccountRequestService,
  ApiKeyService,
  AuthAdminService,
  AuthService,
  BrowserExtensionSignInService,
  FrameleafAuthService,
  FrameleafLicenseService,
  LegacyContactService,
  OAuthAppService,
  PasskeyService,
  PhoneSignInCodeService,
  SessionService,
  SignInSecurityService,
  UserAdminService,
  UserGroupService,
  UserPlaceService,
  UserService,
] as const;

const albumAndSharingServices = [
  ActivityService,
  AlbumActionsService,
  AlbumChangeRunService,
  AlbumCleanupService,
  AlbumDateHealService,
  AlbumItemsService,
  AlbumMergeService,
  AlbumOrderService,
  AlbumService,
  AlbumSourceService,
  AlbumSuggestionService,
  BoardsLibraryService,
  BookmarkService,
  FeedService,
  FolderAlbumService,
  HouseholdLinkService,
  HouseholdPeerService,
  HouseholdReceiveService,
  HouseholdShareService,
  ItemShareService,
  PartnerCopyService,
  PartnerLockService,
  HolidayMessageService,
  PartnerLockedNoticeService,
  PartnerPeopleService,
  PartnerService,
  PinnedCollectionService,
  SharedLinkService,
  SharedSpaceService,
  SmartAlbumService,
] as const;

const assetAndMediaServices = [
  ArchiveOperationService,
  AssetAnnotationService,
  AssetCompanionService,
  AssetDevelopService,
  AssetFileService,
  AssetLedgerService,
  AssetMediaService,
  AssetPaletteService,
  AssetRestorationService,
  AssetService,
  AssetSourceService,
  AssetUploadDirectService,
  AssetUploadResourceService,
  AutoStackService,
  BulkOperationService,
  CaptureService,
  DocumentService,
  DuplicateDecisionService,
  DuplicateService,
  FoundFilesService,
  SamePhotoService,
  HlsService,
  IdenticalFilesService,
  LibraryItemService,
  LibraryProgressService,
  LibraryScanService,
  LibraryService,
  LivePhotoService,
  LockedEncryptionService,
  LockedSealService,
  MediaHealthOperationService,
  MediaHealthService,
  MediaImportService,
  MediaIntegrityService,
  MediaOperationEventService,
  MediaOperationService,
  MediaOperationSweepService,
  MediaRecoveryService,
  MediaService,
  MetadataService,
  PhysicalFileTrashService,
  PlaybackSelfTestService,
  PreservationService,
  PreservationWorkerService,
  RawSupportService,
  ScanSplitService,
  StackService,
  StorageService,
  StorageTemplateService,
  TidyService,
  TidyUpService,
  TimelineService,
  TranscodingService,
  TrashService,
  ViewService,
] as const;

const searchDiscoveryAndAiServices = [
  AnalyticsService,
  AssistantActionService,
  AssistantService,
  AttentionService,
  BestPhotosService,
  ClassificationService,
  ClusterGroupService,
  DateDoctorService,
  RotationSuggestionService,
  DescriptionTagCleanupService,
  EnrichmentPlanService,
  FaceFolderExclusionService,
  ImageEnrichmentService,
  LocationFillService,
  LocationHistoryService,
  MapService,
  MemoryHighlightService,
  MemoryService,
  MlDestinationService,
  ModelDownloadKeyService,
  OcrService,
  PersonCategoryService,
  PersonLinkService,
  PersonRelationshipService,
  GedcomService,
  PersonService,
  PersonResetService,
  PetRecognitionService,
  PetService,
  PhotoLocationsService,
  PhotoToolsService,
  SafetyService,
  SearchService,
  SeenLabelsService,
  SmartInfoService,
  SpeechService,
  TagService,
  VideoMomentIndexService,
  VideoUnderstandingService,
  WildlifeService,
  MultilingualSearchService,
  ZeroShotTaggingService,
] as const;

const studioAndDevelopServices = [
  ContentCredentialSigningService,
  DevelopBatchService,
  DevelopImportService,
  DevelopStyleService,
  StudioBundleService,
  StudioCaptionTranslationService,
  StudioCatalogService,
  StudioCutoutService,
  StudioEditorImportService,
  StudioExportService,
  StudioImportPublicationService,
  StudioMediaService,
  StudioMovieService,
  StudioPreviewService,
  StudioPreviewStreamService,
  StudioProjectImportService,
  StudioProjectService,
  StudioReframeService,
  StudioResourceService,
  StudioReverseConformCommandService,
  StudioReverseConformService,
  StudioRevocationService,
  StudioSendBackService,
  StudioSourceResolutionService,
  StudioStabiliseService,
  StudioTranscriptionService,
  StudioVoiceCleanupService,
  StudioWorkspaceService,
] as const;

const syncBackupAndCloudServices = [
  BackupDeviceService,
  BackupSequenceService,
  BuddyBackupCaptureService,
  BuddyBackupPeerService,
  BuddyBackupRecoveryService,
  BuddyBackupRestoreService,
  BuddyBackupService,
  CastService,
  CloudBackupDetailsService,
  CloudBackupService,
  CloudCreateService,
  CloudLibraryBatchService,
  CloudMlBatchService,
  CloudMlJobService,
  CloudMlService,
  ConnectEventService,
  ConnectMediaService,
  ConnectService,
  FrameDepthMapService,
  FrameService,
  FrameleafCloudService,
  FrameleafCloudTourService,
  FrameleafLibraryMoveService,
  FrameleafLibrarySetupService,
  FrameleafRemoteAccessService,
  FrameleafServerSetupService,
  ICloudAlbumService,
  ICloudAuditService,
  ICloudIdentityAdoptionService,
  ICloudIdentityService,
  ICloudMetadataService,
  ICloudRelationsService,
  ICloudScheduledStagingService,
  ICloudScheduledWorkerService,
  ICloudStagingService,
  ICloudSyncService,
  ICloudWeeklyService,
  LanDiscoveryService,
  SyncService,
] as const;

const importAndConnectorServices = [
  EagleImportService,
  EagleImportWorkerService,
  ImportConnectorService,
  ImportConnectorWorkerService,
  ImportSignInService,
  PhotoSourceCatalogService,
  PhotoSourceService,
  SourceResourceAuthService,
  TakeoutService,
  TakeoutWorkerService,
] as const;

const photographyAndPrintServices = [
  ClientsPaymentsService,
  PhotographyBookingService,
  PhotographyBulkService,
  PhotographyCampaignService,
  PhotographyContractService,
  PhotographyInvoiceService,
  PhotographyPaymentService,
  PhotographyReminderService,
  PhotographySelfieService,
  PhotographySiteService,
  PhotographyWorkflowService,
  PhotographyWorkspaceService,
  PrintBackService,
  PrintCloudService,
  PrintService,
  PrintDesignService,
  PrintStoreService,
] as const;

const desktopAndWorkerServices = [
  BundledRenderWorkerService,
  DesktopAssistanceActivationService,
  DesktopAssistancePolicyService,
  DesktopDeviceService,
  DesktopMlService,
  DesktopOfflineAlbumService,
  DesktopOfflineGrantService,
  DesktopQualificationService,
  DesktopTranscodeService,
  DesktopWorkerAuthService,
  DesktopWorkerService,
  RenderWorkerService,
  RestorationWorkerService,
  WorkerInventoryService,
] as const;

const platformAndSystemServices = [
  ApiService,
  CliService,
  DatabaseBackupService,
  DatabaseService,
  DownloadService,
  HardwareCheckService,
  HelpService,
  IntegrityService,
  JobService,
  MailConnectionService,
  MaintenanceService,
  McpPreviewService,
  McpService,
  NotificationAdminService,
  NotificationService,
  OvernightService,
  PluginService,
  PrivateLogsService,
  PrivateMlLogsService,
  PushService,
  QueueProgressEventService,
  QueueService,
  RunningJobService,
  ServerService,
  SystemConfigService,
  SystemMetadataService,
  UpgradeCheckService,
  UtilitiesService,
  VersionService,
  WorkflowExecutionService,
  WorkflowService,
] as const;

export const services = [
  ...authAndAccountServices,
  ...albumAndSharingServices,
  ...assetAndMediaServices,
  ...searchDiscoveryAndAiServices,
  ...studioAndDevelopServices,
  ...syncBackupAndCloudServices,
  ...importAndConnectorServices,
  ...photographyAndPrintServices,
  ...desktopAndWorkerServices,
  ...platformAndSystemServices,
];
