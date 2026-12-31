import { AccessRepository } from 'src/repositories/access.repository.js';
import { AccountEventRepository } from 'src/repositories/account-event.repository.js';
import { AccountRequestRepository } from 'src/repositories/account-request.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AdminAuditRepository } from 'src/repositories/admin-audit.repository.js';
import { AlbumChangeRunRepository } from 'src/repositories/album-change-run.repository.js';
import { AlbumCleanupRepository } from 'src/repositories/album-cleanup.repository.js';
import { AlbumMergeRepository } from 'src/repositories/album-merge.repository.js';
import { AlbumSourceRepository } from 'src/repositories/album-source.repository.js';
import { AlbumSummaryRepository } from 'src/repositories/album-summary.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AnalyticsRepository } from 'src/repositories/analytics.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { ArchiveOperationRepository } from 'src/repositories/archive-operation.repository.js';
import { AssetAnnotationRepository } from 'src/repositories/asset-annotation.repository.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetLedgerRepository } from 'src/repositories/asset-ledger.repository.js';
import { AssetPaletteRepository } from 'src/repositories/asset-palette.repository.js';
import { AssetRestorationRepository } from 'src/repositories/asset-restoration.repository.js';
import { AssetSourceRepository } from 'src/repositories/asset-source.repository.js';
import { AssetUploadResourceRepository } from 'src/repositories/asset-upload-resource.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { AssistantActionRepository } from 'src/repositories/assistant-action.repository.js';
import { BackupDeviceRepository } from 'src/repositories/backup-device.repository.js';
import { BackupRestoreReportRepository } from 'src/repositories/backup-restore-report.repository.js';
import { BestPhotosRepository } from 'src/repositories/best-photos.repository.js';
import { BoardsLibraryRepository } from 'src/repositories/boards-library.repository.js';
import { BookmarkRepository } from 'src/repositories/bookmark.repository.js';
import { BrowserExtensionSignInRepository } from 'src/repositories/browser-extension-sign-in.repository.js';
import { BuddyBackupRepository } from 'src/repositories/buddy-backup.repository.js';
import { CaptureRepository } from 'src/repositories/capture.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { CloudBackupIndexRepository } from 'src/repositories/cloud-backup-index.repository.js';
import { CloudBackupKeyRepository } from 'src/repositories/cloud-backup-key.repository.js';
import { CloudBackupSelectionRepository } from 'src/repositories/cloud-backup-selection.repository.js';
import { CloudBackupStoreRepository } from 'src/repositories/cloud-backup-store.repository.js';
import { CloudCreateRepository } from 'src/repositories/cloud-create.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { ConnectEventRepository } from 'src/repositories/connect-event.repository.js';
import { ConnectMediaRepository } from 'src/repositories/connect-media.repository.js';
import { ConnectRepository } from 'src/repositories/connect.repository.js';
import { ContentCredentialRepository } from 'src/repositories/content-credential.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DateDoctorRepository } from 'src/repositories/date-doctor.repository.js';
import { RotationSuggestionRepository } from 'src/repositories/rotation-suggestion.repository.js';
import { DerivativePrivacyRepository } from 'src/repositories/derivative-privacy.repository.js';
import { DesktopClipIndexRepository } from 'src/repositories/desktop-clip-index.repository.js';
import { DesktopDeviceRepository } from 'src/repositories/desktop-device.repository.js';
import { DesktopMlRepository } from 'src/repositories/desktop-ml.repository.js';
import { DesktopTranscodeRepository } from 'src/repositories/desktop-transcode.repository.js';
import { DesktopWorkerChallengeRepository } from 'src/repositories/desktop-worker-challenge.repository.js';
import { DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { DevelopBatchRepository } from 'src/repositories/develop-batch.repository.js';
import { DevelopStyleRepository } from 'src/repositories/develop-style.repository.js';
import { DocumentRepository } from 'src/repositories/document.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { DuplicateDecisionRepository } from 'src/repositories/duplicate-decision.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EagleImportRepository } from 'src/repositories/eagle-import.repository.js';
import { EagleLibraryRepository } from 'src/repositories/eagle-library.repository.js';
import { EmailRepository } from 'src/repositories/email.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FeedRepository } from 'src/repositories/feed.repository.js';
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { FrameRepository } from 'src/repositories/frame.repository.js';
import { FrameleafAccountRepository } from 'src/repositories/frameleaf-account.repository.js';
import { FrameleafCloudBackupRepository } from 'src/repositories/frameleaf-cloud-backup.repository.js';
import { FrameleafCloudMlRepository } from 'src/repositories/frameleaf-cloud-ml.repository.js';
import { FrameleafCloudPushRepository } from 'src/repositories/frameleaf-cloud-push.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { FrameleafConsentRepository } from 'src/repositories/frameleaf-consent.repository.js';
import { FrameleafUserLicenseRepository } from 'src/repositories/frameleaf-user-license.repository.js';
import { HardwareProbeRepository } from 'src/repositories/hardware-probe.repository.js';
import { HouseholdCommentRepository } from 'src/repositories/household-comment.repository.js';
import { HouseholdLinkRepository } from 'src/repositories/household-link.repository.js';
import { HouseholdReceiveRepository } from 'src/repositories/household-receive.repository.js';
import { HouseholdShareRepository } from 'src/repositories/household-share.repository.js';
import { ICloudAlbumRepository } from 'src/repositories/icloud-album.repository.js';
import { ICloudAuditRepository } from 'src/repositories/icloud-audit.repository.js';
import { ICloudIdentityAdoptionRepository } from 'src/repositories/icloud-identity-adoption.repository.js';
import { ICloudIdentityRepository } from 'src/repositories/icloud-identity.repository.js';
import { ICloudMetadataRepository } from 'src/repositories/icloud-metadata.repository.js';
import { ICloudPeopleRepository } from 'src/repositories/icloud-people.repository.js';
import { ICloudRelationsRepository } from 'src/repositories/icloud-relations.repository.js';
import { ICloudScheduledStagingRepository } from 'src/repositories/icloud-scheduled-staging.repository.js';
import { ICloudScheduledWorkerRepository } from 'src/repositories/icloud-scheduled-worker.repository.js';
import { ICloudSyncRepository } from 'src/repositories/icloud-sync.repository.js';
import { ICloudTransportRepository } from 'src/repositories/icloud-transport.repository.js';
import { ICloudWeeklyRepository } from 'src/repositories/icloud-weekly.repository.js';
import { IdenticalFilesRepository } from 'src/repositories/identical-files.repository.js';
import { ImportConnectorRepository } from 'src/repositories/import-connector.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { ItemShareRepository } from 'src/repositories/item-share.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LegacyContactRepository } from 'src/repositories/legacy-contact.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LivePhotoRepository } from 'src/repositories/live-photo.repository.js';
import { LocationFillRepository } from 'src/repositories/location-fill.repository.js';
import { LocationHistoryRepository } from 'src/repositories/location-history.repository.js';
import { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';
import { LockedFileRepository } from 'src/repositories/locked-file.repository.js';
import { LockedKeyRepository } from 'src/repositories/locked-key.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaDownloaderRepository } from 'src/repositories/media-downloader.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
import { MediaImportRepository } from 'src/repositories/media-import.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRecoveryRepository } from 'src/repositories/media-recovery.repository.js';
import { MediaSessionRepository } from 'src/repositories/media-session.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { MoveRepository } from 'src/repositories/move.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { OAuthAppRepository } from 'src/repositories/oauth-app.repository.js';
import { OAuthRepository } from 'src/repositories/oauth.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PetRepository } from 'src/repositories/pet.repository.js';
import { PhoneSignInCodeRepository } from 'src/repositories/phone-sign-in-code.repository.js';
import { PhotoLocationsRepository } from 'src/repositories/photo-locations.repository.js';
import { PhotoSourceRepository } from 'src/repositories/photo-source.repository.js';
import { PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import { PhotographyBookingRepository } from 'src/repositories/photography-booking.repository.js';
import { PhotographyCampaignRepository } from 'src/repositories/photography-campaign.repository.js';
import { PhotographyContractRepository } from 'src/repositories/photography-contract.repository.js';
import { PhotographyInvoiceRepository } from 'src/repositories/photography-invoice.repository.js';
import { PhotographyPaymentRepository } from 'src/repositories/photography-payment.repository.js';
import { PhotographyWorkflowRepository } from 'src/repositories/photography-workflow.repository.js';
import { PhotographyWorkspaceRepository } from 'src/repositories/photography-workspace.repository.js';
import { PhysicalFileTrashRepository } from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { PreservationFileRepository } from 'src/repositories/preservation-files.repository.js';
import { PreservationRepository } from 'src/repositories/preservation.repository.js';
import { PrintBackRepository } from 'src/repositories/print-back.repository.js';
import { PrintRepository } from 'src/repositories/print.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { PushDeviceRepository } from 'src/repositories/push-device.repository.js';
import { RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { RawSupportRepository } from 'src/repositories/raw-support.repository.js';
import { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { SamePhotoRepository } from 'src/repositories/same-photo.repository.js';
import { ScanSplitRepository } from 'src/repositories/scan-split.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { ServerInfoRepository } from 'src/repositories/server-info.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { SourceResourceRepository } from 'src/repositories/source-resource.repository.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioEditorImportRepository } from 'src/repositories/studio-editor-import.repository.js';
import { StudioExportRepository } from 'src/repositories/studio-export.repository.js';
import { StudioImportFileRepository } from 'src/repositories/studio-import-file.repository.js';
import { StudioImportPublicationRepository } from 'src/repositories/studio-import-publication.repository.js';
import { StudioMovieRepository } from 'src/repositories/studio-movie.repository.js';
import { StudioPreviewRepository } from 'src/repositories/studio-preview.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { StudioReverseConformRepository } from 'src/repositories/studio-reverse-conform.repository.js';
import { StudioSourceResolutionRepository } from 'src/repositories/studio-source-resolution.repository.js';
import { StudioStabiliseRepository } from 'src/repositories/studio-stabilise.repository.js';
import { StudioTranscriptionRepository } from 'src/repositories/studio-transcription.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TakeoutStagingRepository } from 'src/repositories/takeout-staging.repository.js';
import { TakeoutRepository } from 'src/repositories/takeout.repository.js';
import { TidyRepository } from 'src/repositories/tidy.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UnifiedPushRepository } from 'src/repositories/unified-push.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { VersionHistoryRepository } from 'src/repositories/version-history.repository.js';
import { VideoMomentRepository } from 'src/repositories/video-moment.repository.js';
import { VideoStreamRepository } from 'src/repositories/video-stream.repository.js';
import { VideoUnderstandingRepository } from 'src/repositories/video-understanding.repository.js';
import { ViewRepository } from 'src/repositories/view-repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';

export const repositories = [
  AccessRepository,
  AccountEventRepository,
  AccountRequestRepository,
  ActivityRepository,
  AdminAuditRepository,
  AlbumChangeRunRepository,
  AlbumCleanupRepository,
  AlbumMergeRepository,
  AlbumRepository,
  AlbumSourceRepository,
  AlbumSummaryRepository,
  AlbumUserRepository,
  AnalyticsRepository,
  ApiKeyRepository,
  AppRepository,
  ArchiveOperationRepository,
  AssetAnnotationRepository,
  AssetChecksumRepository,
  AssetDevelopRepository,
  AssetEditRepository,
  AssetFileRepository,
  AssetJobRepository,
  AssetLedgerRepository,
  AssetPaletteRepository,
  AssetRepository,
  AssetRestorationRepository,
  AssetSourceRepository,
  AssetUploadResourceRepository,
  AssistantActionRepository,
  BackupDeviceRepository,
  BackupRestoreReportRepository,
  BestPhotosRepository,
  BoardsLibraryRepository,
  BookmarkRepository,
  BrowserExtensionSignInRepository,
  BuddyBackupRepository,
  CaptureRepository,
  ClassificationRepository,
  CloudBackupIndexRepository,
  CloudBackupKeyRepository,
  CloudBackupSelectionRepository,
  CloudBackupStoreRepository,
  CloudCreateRepository,
  ClusterGroupRepository,
  ConfigRepository,
  ConnectEventRepository,
  ConnectMediaRepository,
  ConnectRepository,
  ContentCredentialRepository,
  CronRepository,
  CryptoRepository,
  DatabaseRepository,
  DateDoctorRepository,
  RotationSuggestionRepository,
  DerivativePrivacyRepository,
  DesktopClipIndexRepository,
  DesktopDeviceRepository,
  DesktopMlRepository,
  DesktopTranscodeRepository,
  DesktopWorkerChallengeRepository,
  DesktopWorkerRepository,
  DevelopBatchRepository,
  DevelopStyleRepository,
  DocumentRepository,
  DownloadRepository,
  DuplicateDecisionRepository,
  DuplicateRepository,
  EagleImportRepository,
  EagleLibraryRepository,
  EmailRepository,
  EventRepository,
  FeedRepository,
  FoundFileRepository,
  SamePhotoRepository,
  FrameRepository,
  FrameleafAccountRepository,
  FrameleafCloudBackupRepository,
  FrameleafCloudMlRepository,
  FrameleafCloudPushRepository,
  FrameleafCloudRepository,
  FrameleafConsentRepository,
  FrameleafUserLicenseRepository,
  HardwareProbeRepository,
  HouseholdCommentRepository,
  HouseholdLinkRepository,
  HouseholdReceiveRepository,
  HouseholdShareRepository,
  ICloudAlbumRepository,
  ICloudAuditRepository,
  ICloudIdentityAdoptionRepository,
  ICloudIdentityRepository,
  ICloudMetadataRepository,
  ICloudPeopleRepository,
  ICloudRelationsRepository,
  ICloudScheduledStagingRepository,
  ICloudScheduledWorkerRepository,
  ICloudSyncRepository,
  ICloudTransportRepository,
  ICloudWeeklyRepository,
  IdenticalFilesRepository,
  ImportConnectorRepository,
  InstanceIdentityRepository,
  IntegrityRepository,
  ItemShareRepository,
  JobRepository,
  LegacyContactRepository,
  LibraryRepository,
  LivePhotoRepository,
  LocationFillRepository,
  LocationHistoryRepository,
  LockedEncryptionRepository,
  LockedFileRepository,
  LockedKeyRepository,
  LoggingRepository,
  MachineLearningRepository,
  MapRepository,
  MediaDownloaderRepository,
  MediaHealthRepository,
  MediaImportRepository,
  MediaOperationRepository,
  MediaRecoveryRepository,
  MediaRepository,
  MediaSessionRepository,
  MemoryRepository,
  MetadataRepository,
  MlDestinationRepository,
  MoveRepository,
  NotificationRepository,
  OAuthAppRepository,
  OAuthRepository,
  OcrRepository,
  PartnerOriginRepository,
  PartnerRepository,
  PasskeyRepository,
  PersonRepository,
  PhoneSignInCodeRepository,
  PersonResetRepository,
  PetRepository,
  PhotoLocationsRepository,
  PhotoSourceRepository,
  PhotoToolsRepository,
  PhotographyBookingRepository,
  PhotographyCampaignRepository,
  PhotographyContractRepository,
  PhotographyInvoiceRepository,
  PhotographyPaymentRepository,
  PhotographyWorkflowRepository,
  PhotographyWorkspaceRepository,
  PhysicalFileRepository,
  PhysicalFileTrashRepository,
  PluginRepository,
  PreservationFileRepository,
  PreservationRepository,
  PrintBackRepository,
  PrintRepository,
  ProcessRepository,
  PushDeviceRepository,
  RateLimitRepository,
  RawSupportRepository,
  RenderWorkerRepository,
  ScanSplitRepository,
  SearchRepository,
  ServerInfoRepository,
  SessionRepository,
  SharedLinkAssetRepository,
  SharedLinkRepository,
  SmartAlbumRepository,
  SourceResourceRepository,
  SpeechRepository,
  StackRepository,
  StorageRepository,
  StudioEditorImportRepository,
  StudioExportRepository,
  StudioImportFileRepository,
  StudioImportPublicationRepository,
  StudioMovieRepository,
  StudioPreviewRepository,
  StudioProjectRepository,
  StudioReverseConformRepository,
  StudioSourceResolutionRepository,
  StudioStabiliseRepository,
  StudioTranscriptionRepository,
  SyncCheckpointRepository,
  SyncRepository,
  SystemMetadataRepository,
  TagRepository,
  TakeoutRepository,
  TakeoutStagingRepository,
  TidyRepository,
  TrashRepository,
  UnifiedPushRepository,
  UserRepository,
  VersionHistoryRepository,
  VideoMomentRepository,
  VideoStreamRepository,
  VideoUnderstandingRepository,
  ViewRepository,
  WebsocketRepository,
  WorkflowRepository,
];
