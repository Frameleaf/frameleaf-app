import { Database, Extensions, Generated, Int8 } from '@frameleaf/sql-tools';
import type { QueueDatabase } from 'src/queue/table-types.js';
import {
  album_user_role_enum,
  asset_face_source_type,
  asset_visibility_enum,
  assets_status_enum,
  library_scope_enum,
} from 'src/schema/enums.js';
import {
  album_library_scope_refresh,
  album_user_after_insert,
  album_user_delete,
  album_user_delete_audit,
  asset_delete_audit,
  asset_exif_community_match,
  asset_exif_landmark_match,
  asset_face_audit,
  asset_face_updated_at,
  asset_library_scope_refresh,
  asset_lock_smart_search_change,
  asset_metadata_audit,
  asset_ocr_delete_audit,
  asset_print_back_not_shared,
  asset_print_back_released,
  community_at,
  desktop_clip_producer_guard,
  f_concat_ws,
  f_unaccent,
  ll_to_earth_public,
  media_import_asset_removed,
  media_import_collection_removed,
  memory_asset_delete_audit,
  memory_delete_audit,
  partner_delete_audit,
  person_delete_audit,
  person_group_delete_audit,
  photo_location_invalidate,
  session_updated_at,
  smart_search_change_track,
  stack_delete_audit,
  studio_project_updated_at,
  timeline_change_log,
  updated_at,
  updated_at_if_changed,
  user_delete_audit,
  user_metadata_audit,
} from 'src/schema/functions.js';
import { AccountEventTable } from 'src/schema/tables/account-event.table.js';
import { AccountRequestTable } from 'src/schema/tables/account-request.table.js';
import { ActivityCommentLikeTable } from 'src/schema/tables/activity-comment-like.table.js';
import { ActivityTable } from 'src/schema/tables/activity.table.js';
import { AdminAuditEventTable } from 'src/schema/tables/admin-audit-event.table.js';
import { AlbumAssetAuditTable } from 'src/schema/tables/album-asset-audit.table.js';
import { AlbumAssetTable } from 'src/schema/tables/album-asset.table.js';
import { AlbumAuditTable } from 'src/schema/tables/album-audit.table.js';
import { AlbumBookmarkTable } from 'src/schema/tables/album-bookmark.table.js';
import { AlbumChangeRunTable } from 'src/schema/tables/album-change-run.table.js';
import { AlbumChangeTable } from 'src/schema/tables/album-change.table.js';
import { AlbumCleanupApplyTable } from 'src/schema/tables/album-cleanup-apply.table.js';
import { AlbumCleanupSnapshotTable } from 'src/schema/tables/album-cleanup-snapshot.table.js';
import { AlbumClosureTable } from 'src/schema/tables/album-closure.table.js';
import { AlbumFolderVersionTable } from 'src/schema/tables/album-folder-version.table.js';
import { AlbumRecentUseTable } from 'src/schema/tables/album-recent-use.table.js';
import {
  AlbumSuggestionAutoAddTable,
  AlbumSuggestionDismissalTable,
  AssetFaceOutfitTable,
} from 'src/schema/tables/album-suggestion.table.js';
import { AlbumSummaryTable } from 'src/schema/tables/album-summary.table.js';
import { AlbumTextCardTable } from 'src/schema/tables/album-text-card.table.js';
import { AlbumUserAuditTable } from 'src/schema/tables/album-user-audit.table.js';
import { AlbumUserInheritedTable, AlbumUserSubtreeTable } from 'src/schema/tables/album-user-subtree.table.js';
import { AlbumUserTable } from 'src/schema/tables/album-user.table.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { ApiKeyTable } from 'src/schema/tables/api-key.table.js';
import { AssetAnnotationTable } from 'src/schema/tables/asset-annotation.table.js';
import { AssetAuditTable } from 'src/schema/tables/asset-audit.table.js';
import { AssetAudioTable, AssetKeyframeTable, AssetVideoTable } from 'src/schema/tables/asset-av.table.js';
import { AssetBackupDeletionTable } from 'src/schema/tables/asset-backup-deletion.table.js';
import { AssetBestPhotoScoreTable } from 'src/schema/tables/asset-best-photo-score.table.js';
import { AssetCommunityTable } from 'src/schema/tables/asset-community.table.js';
import { AssetCompanionFileTable } from 'src/schema/tables/asset-companion-file.table.js';
import { AssetContentCredentialTable } from 'src/schema/tables/asset-content-credential.table.js';
import { AssetDateFindingTable } from 'src/schema/tables/asset-date-finding.table.js';
import { AssetDepthMapTable } from 'src/schema/tables/asset-depth-map.table.js';
import { AssetDocumentEditTable } from 'src/schema/tables/asset-document-edit.table.js';
import { AssetEditAuditTable } from 'src/schema/tables/asset-edit-audit.table.js';
import { AssetEditTable } from 'src/schema/tables/asset-edit.table.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetFaceAuditTable } from 'src/schema/tables/asset-face-audit.table.js';
import { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import { AssetFavoriteTable } from 'src/schema/tables/asset-favorite.table.js';
import { AssetFileVariantTable } from 'src/schema/tables/asset-file-variant.table.js';
import { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import { AssetFontTable } from 'src/schema/tables/asset-font.table.js';
import { AssetGenerativeEditTable } from 'src/schema/tables/asset-generative-edit.table.js';
import { AssetGeonameTable } from 'src/schema/tables/asset-geoname.table.js';
import {
  AssetHealthCandidateTable,
  AssetHealthRunTable,
  AssetHealthStepTable,
  AssetHealthTable,
} from 'src/schema/tables/asset-health.table.js';
import { AssetJobStatusTable } from 'src/schema/tables/asset-job-status.table.js';
import { AssetLedgerTable } from 'src/schema/tables/asset-ledger.table.js';
import {
  AssetLocalEffectCursorTable,
  AssetLocalEffectStreamTable,
  AssetLocalEffectTable,
  AssetSourceEpochTable,
} from 'src/schema/tables/asset-local-effect.table.js';
import { AssetLockTable } from 'src/schema/tables/asset-lock.table.js';
import { AssetMetadataAuditTable } from 'src/schema/tables/asset-metadata-audit.table.js';
import { AssetMetadataTable } from 'src/schema/tables/asset-metadata.table.js';
import { AssetNoteTable } from 'src/schema/tables/asset-note.table.js';
import { AssetOcrAuditTable } from 'src/schema/tables/asset-ocr-audit.table.js';
import { AssetOcrTable } from 'src/schema/tables/asset-ocr.table.js';
import { AssetOriginalTable } from 'src/schema/tables/asset-original.table.js';
import { AssetPaletteSwatchTable, AssetPaletteTable } from 'src/schema/tables/asset-palette.table.js';
import { AssetPreviewViewTable } from 'src/schema/tables/asset-preview-view.table.js';
import { AssetPrintBackTable } from 'src/schema/tables/asset-print-back.table.js';
import { AssetProcessingFailureTable } from 'src/schema/tables/asset-processing-failure.table.js';
import { AssetReactionTable, FeedSeenTable } from 'src/schema/tables/asset-reaction.table.js';
import { AssetRestorationTable } from 'src/schema/tables/asset-restoration.table.js';
import { AssetRotationSuggestionTable } from 'src/schema/tables/asset-rotation-suggestion.table.js';
import { AssetScanCropTable } from 'src/schema/tables/asset-scan-crop.table.js';
import { AssetSourceListTable, AssetSourceTable } from 'src/schema/tables/asset-source.table.js';
import { AssetUploadPartTable, AssetUploadResourceTable } from 'src/schema/tables/asset-upload-resource.table.js';
import { AssetUploadSkipExceptionTable } from 'src/schema/tables/asset-upload-skip-exception.table.js';
import { AssetVideoFingerprintTable } from 'src/schema/tables/asset-video-fingerprint.table.js';
import { AssetViewTable } from 'src/schema/tables/asset-view.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { AssistantActionTable } from 'src/schema/tables/assistant-action.table.js';
import { AutoStackExclusionTable } from 'src/schema/tables/auto-stack-exclusion.table.js';
import { BackupDeviceTable, BackupReconciliationTable } from 'src/schema/tables/backup-device.table.js';
import { BackupRestoreReportTable } from 'src/schema/tables/backup-restore-report.table.js';
import { BookmarkTagTable } from 'src/schema/tables/bookmark-tag.table.js';
import { BookmarkTable } from 'src/schema/tables/bookmark.table.js';
import {
  BrowserExtensionAccessTable,
  BrowserExtensionSignInCodeTable,
} from 'src/schema/tables/browser-extension-sign-in.table.js';
import { CaptureReceiptTable } from 'src/schema/tables/capture-receipt.table.js';
import { ClassificationMatchTable } from 'src/schema/tables/classification-match.table.js';
import { ClassificationRuleTable } from 'src/schema/tables/classification-rule.table.js';
import {
  CloudBackupCoverageReportTable,
  CloudBackupDecisionAccountTable,
  CloudBackupDecisionAssetTable,
  CloudBackupDecisionRunTable,
  CloudBackupSelectionTable,
} from 'src/schema/tables/cloud-backup-selection.table.js';
import { CloudBackupManifestTable } from 'src/schema/tables/cloud-backup.table.js';
import { ClusterGroupRequestTable } from 'src/schema/tables/cluster-group-request.table.js';
import { ClusterGroupTable } from 'src/schema/tables/cluster-group.table.js';
import {
  ConnectAssetReadyTable,
  ConnectEventCursorTable,
  ConnectEventStreamTable,
  ConnectEventTable,
  connect_event_album_added,
  connect_event_append,
  connect_event_asset_ready,
  connect_event_studio_published,
} from 'src/schema/tables/connect-event.table.js';
import {
  ConnectProvenanceTable,
  ConnectReceiptTable,
  ConnectRenditionTicketTable,
} from 'src/schema/tables/connect-media.table.js';
import { DateFixBatchTable, DateFixItemTable } from 'src/schema/tables/date-fix.table.js';
import { DesktopClipIndexTable, DesktopClipProducerTable } from 'src/schema/tables/desktop-clip-index.table.js';
import { DesktopDeviceTable } from 'src/schema/tables/desktop-device.table.js';
import { DesktopMlAttemptTable, DesktopMlTaskTable } from 'src/schema/tables/desktop-ml-task.table.js';
import { DesktopWorkerChallengeTable } from 'src/schema/tables/desktop-worker-challenge.table.js';
import { DesktopWorkerQualificationTable } from 'src/schema/tables/desktop-worker-qualification.table.js';
import { DesktopWorkerSessionTable } from 'src/schema/tables/desktop-worker-session.table.js';
import {
  DevelopBatchItemTable,
  DevelopBatchReturnTable,
  DevelopBatchTable,
} from 'src/schema/tables/develop-batch.table.js';
import { DevelopStyleProfileTable } from 'src/schema/tables/develop-style-profile.table.js';
import { DuplicateDecisionTable } from 'src/schema/tables/duplicate-decision.table.js';
import { DuplicateReviewSummaryTable } from 'src/schema/tables/duplicate-review-summary.table.js';
import { EagleImportItemTable, EagleImportTable } from 'src/schema/tables/eagle-import.table.js';
import { FaceFolderExclusionTable } from 'src/schema/tables/face-folder-exclusion.table.js';
import { FaceSearchTable } from 'src/schema/tables/face-search.table.js';
import { FoundFileTable } from 'src/schema/tables/found-file.table.js';
import { FrameDeviceTable } from 'src/schema/tables/frame-device.table.js';
import { GeodataCommunityTable } from 'src/schema/tables/geodata-community.table.js';
import { GeodataPlaceNameTable } from 'src/schema/tables/geodata-place-name.table.js';
import { GeodataPlacesTable } from 'src/schema/tables/geodata-places.table.js';
import { HouseholdCommentTable, HouseholdRemoteAuthorTable } from 'src/schema/tables/household-comment.table.js';
import { HouseholdLinkTable, HouseholdPeerRequestTable } from 'src/schema/tables/household-link.table.js';
import {
  HouseholdInboundShareTable,
  HouseholdOriginTable,
  HouseholdPersonPendingTable,
  HouseholdReceivedFileTable,
} from 'src/schema/tables/household-receive.table.js';
import {
  HouseholdShareChangeTable,
  HouseholdShareMemberTable,
  HouseholdShareTable,
} from 'src/schema/tables/household-share.table.js';
import {
  ICloudEditAliasTable,
  ICloudEditAuthorityTable,
  ICloudEditDecisionTable,
  ICloudEditVersionTable,
} from 'src/schema/tables/icloud-edit-authority.table.js';
import { IdenticalFileChangeTable } from 'src/schema/tables/identical-file-change.table.js';
import { ImportConnectionItemTable, ImportConnectionTable } from 'src/schema/tables/import-connection.table.js';
import { IntegrityReportTable } from 'src/schema/tables/integrity-report.table.js';
import { AssetLandmarkTable, LandmarkAreaTable, LandmarkTable } from 'src/schema/tables/landmark.table.js';
import { LegacyClaimTable, LegacyContactTable } from 'src/schema/tables/legacy-contact.table.js';
import { LibraryFolderAlbumAssetTable } from 'src/schema/tables/library-folder-album-asset.table.js';
import { LibraryFolderAlbumTable } from 'src/schema/tables/library-folder-album.table.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';
import { LocationFillProposalTable, LocationFillRunTable } from 'src/schema/tables/location-fill.table.js';
import { LocationHistorySourceTable, LocationPointTable } from 'src/schema/tables/location-history.table.js';
import { LockedEncryptionTable } from 'src/schema/tables/locked-encryption.table.js';
import {
  MediaConnectionTable,
  MediaCreatorTable,
  MediaImportItemTable,
  MediaImportTable,
  MediaSubscriptionTable,
  MediaWatchTable,
} from 'src/schema/tables/media-import.table.js';
import { MediaOperationCheckpointTable, MediaOperationTable } from 'src/schema/tables/media-operation.table.js';
import { MemoryAssetAuditTable } from 'src/schema/tables/memory-asset-audit.table.js';
import { MemoryAssetTable } from 'src/schema/tables/memory-asset.table.js';
import { MemoryAuditTable } from 'src/schema/tables/memory-audit.table.js';
import { MemoryExportTable } from 'src/schema/tables/memory-export.table.js';
import { MemoryTable } from 'src/schema/tables/memory.table.js';
import {
  MlCloudModelChoiceTable,
  MlDestinationTable,
  MlWorkloadAccountingTable,
  MlWorkloadRouteTable,
} from 'src/schema/tables/ml-destination.table.js';
import { MlProcessingOrderTable } from 'src/schema/tables/ml-processing-order.table.js';
import { MlWorkloadRouteOriginTable } from 'src/schema/tables/ml-workload-route-origin.table.js';
import { MoveTable } from 'src/schema/tables/move.table.js';
import { NaturalEarthCountriesTable } from 'src/schema/tables/natural-earth-countries.table.js';
import { NotificationTable } from 'src/schema/tables/notification.table.js';
import {
  OAuthAuthorizationCodeTable,
  OAuthClientTable,
  OAuthGrantTable,
  OAuthSpentRefreshTokenTable,
} from 'src/schema/tables/oauth-app.table.js';
import { OcrSearchTable } from 'src/schema/tables/ocr-search.table.js';
import { OperationalMetricSampleTable } from 'src/schema/tables/operational-metric-sample.table.js';
import { PartnerAuditTable } from 'src/schema/tables/partner-audit.table.js';
import { PartnerCopyCleanupTable } from 'src/schema/tables/partner-copy-cleanup.table.js';
import { PartnerScopeTable } from 'src/schema/tables/partner-scope.table.js';
import { PartnerTable } from 'src/schema/tables/partner.table.js';
import { PersonAuditTable } from 'src/schema/tables/person-audit.table.js';
import {
  PersonCategoryMemberTable,
  PersonCategorySeedTable,
  PersonCategoryTable,
} from 'src/schema/tables/person-category.table.js';
import { PersonGroupAuditTable } from 'src/schema/tables/person-group-audit.table.js';
import { PersonGroupTable } from 'src/schema/tables/person-group.table.js';
import { PersonMergeCandidateTable } from 'src/schema/tables/person-merge-candidate.table.js';
import { PersonProfileTable } from 'src/schema/tables/person-profile.table.js';
import { PersonRelationshipTable } from 'src/schema/tables/person-relationship.table.js';
import { PersonResetTable } from 'src/schema/tables/person-reset.table.js';
import { PersonSplitCandidateTable } from 'src/schema/tables/person-split-candidate.table.js';
import { PersonSummaryStateTable } from 'src/schema/tables/person-summary-state.table.js';
import { PersonSummaryTable } from 'src/schema/tables/person-summary.table.js';
import { PersonTable } from 'src/schema/tables/person.table.js';
import { PetAuditTable } from 'src/schema/tables/pet-audit.table.js';
import { PetObservationAuditTable } from 'src/schema/tables/pet-observation-audit.table.js';
import {
  PetCandidateTable,
  PetDetectionEmbeddingTable,
  PetDetectionTable,
  PetObservationTable,
  PetTable,
} from 'src/schema/tables/pet.table.js';
import {
  AssetLocationInsightTable,
  PhotoLocationEstimateTable,
  PhotoLocationScanItemTable,
  PhotoLocationScanTable,
} from 'src/schema/tables/photo-locations.table.js';
import {
  PhotoSourceAlbumTable,
  PhotoSourceResourceTable,
  PhotoSourceRunTable,
  PhotoSourceTable,
} from 'src/schema/tables/photo-source.table.js';
import { DevelopExportTable, DevelopPresetTable } from 'src/schema/tables/photo-tools.table.js';
import { PhotographyBookingTable, PhotographyBookingTypeTable } from 'src/schema/tables/photography-booking.table.js';
import {
  PhotographyCampaignDeliveryTable,
  PhotographyCampaignTable,
  PhotographyContactTable,
} from 'src/schema/tables/photography-campaign.table.js';
import {
  PhotographyContractEventTable,
  PhotographyContractTable,
  PhotographyContractTemplateTable,
} from 'src/schema/tables/photography-contract.table.js';
import { PhotographyInvoiceTable } from 'src/schema/tables/photography-invoice.table.js';
import { PhotographyPaymentLinkTable, PhotographyPaymentTable } from 'src/schema/tables/photography-payment.table.js';
import { PhysicalFileTable } from 'src/schema/tables/physical-file.table.js';
import { PluginMethodTable } from 'src/schema/tables/plugin-method.table.js';
import { PluginTable } from 'src/schema/tables/plugin.table.js';
import {
  PreservationAlbumTable,
  PreservationItemTable,
  PreservationPackageTable,
  PreservationRestoreItemTable,
  PreservationRestoreTable,
} from 'src/schema/tables/preservation.table.js';
import { PhotographyPriceListTable, PrintOrderTable, PrintProjectTable } from 'src/schema/tables/print.table.js';
import { PushDeviceActivityTable, PushDeviceTable } from 'src/schema/tables/push-device.table.js';
import {
  RenderWorkerAuditTable,
  RenderWorkerLimitTable,
  RenderWorkerSessionTable,
  RenderWorkerTable,
} from 'src/schema/tables/render-worker.table.js';
import {
  AssetIntegrityVerificationTable,
  CloudBackupManifestOriginalTable,
} from 'src/schema/tables/safety-proof.table.js';
import { SamePhotoDecisionTable } from 'src/schema/tables/same-photo-decision.table.js';
import { SessionSignInTable } from 'src/schema/tables/session-sign-in.table.js';
import { SessionTable } from 'src/schema/tables/session.table.js';
import { SharedLinkActivityTable } from 'src/schema/tables/shared-link-activity.table.js';
import { SharedLinkAssetTable } from 'src/schema/tables/shared-link-asset.table.js';
import { SharedLinkOptionTable } from 'src/schema/tables/shared-link-option.table.js';
import { SharedLinkUploadTable } from 'src/schema/tables/shared-link-upload.table.js';
import { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';
import { SharedSpaceAlbumTable } from 'src/schema/tables/shared-space-album.table.js';
import { SharedSpaceChangeTable } from 'src/schema/tables/shared-space-change.table.js';
import { SharedSpaceCommentThreadTable } from 'src/schema/tables/shared-space-comment-thread.table.js';
import { SharedSpaceCopyCleanupTable } from 'src/schema/tables/shared-space-copy-cleanup.table.js';
import { SharedSpaceEventTable } from 'src/schema/tables/shared-space-event.table.js';
import { SharedSpaceInviteTable } from 'src/schema/tables/shared-space-invite.table.js';
import { SharedSpaceLockedSyncTable } from 'src/schema/tables/shared-space-locked-sync.table.js';
import { SharedSpaceMentionTable } from 'src/schema/tables/shared-space-mention.table.js';
import { SharedSpacePersonTable } from 'src/schema/tables/shared-space-person.table.js';
import { SharedSpaceSyncTable } from 'src/schema/tables/shared-space-sync.table.js';
import { SharedSpaceVisitTable } from 'src/schema/tables/shared-space-visit.table.js';
import { SmartAlbumAssetTable } from 'src/schema/tables/smart-album-asset.table.js';
import { SmartAlbumExclusionTable } from 'src/schema/tables/smart-album-exclusion.table.js';
import { SmartAlbumTable } from 'src/schema/tables/smart-album.table.js';
import { SmartSearchChangeTable } from 'src/schema/tables/smart-search-change.table.js';
import { SmartSearchDescriptionTable } from 'src/schema/tables/smart-search-description.table.js';
import { SmartSearchTextTable } from 'src/schema/tables/smart-search-text.table.js';
import { SmartSearchTable } from 'src/schema/tables/smart-search.table.js';
import { SourceOriginalTable, SourceResourceReadTable } from 'src/schema/tables/source-resource-read.table.js';
import { SourceResourceGrantNonceTable, SourceResourceGrantTable } from 'src/schema/tables/source-resource.table.js';
import {
  CaptionWindowTable,
  SpeechCheckpointTable,
  SpeechSettingsTable,
  SpeechTranscriptTable,
  SpeechWindowTable,
} from 'src/schema/tables/speech.table.js';
import { StackAuditTable } from 'src/schema/tables/stack-audit.table.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import {
  StudioExportRemoteReferenceTable,
  StudioExportVersionSourceTable,
  StudioExportVersionTable,
} from 'src/schema/tables/studio-export.table.js';
import { StudioPreviewFrameTable } from 'src/schema/tables/studio-preview.table.js';
import {
  StudioBundleUploadTable,
  StudioProjectCommentTable,
  StudioProjectRevisionTable,
  StudioProjectTable,
} from 'src/schema/tables/studio-project.table.js';
import { SessionSyncCheckpointTable } from 'src/schema/tables/sync-checkpoint.table.js';
import { SystemMetadataTable } from 'src/schema/tables/system-metadata.table.js';
import { TagAssetAuditTable } from 'src/schema/tables/tag-asset-audit.table.js';
import { TagAssetTable } from 'src/schema/tables/tag-asset.table.js';
import { TagAuditTable } from 'src/schema/tables/tag-audit.table.js';
import { TagClosureTable } from 'src/schema/tables/tag-closure.table.js';
import { TagSyncStateTable } from 'src/schema/tables/tag-sync-state.table.js';
import { TagTable } from 'src/schema/tables/tag.table.js';
import {
  TakeoutAlbumTable,
  TakeoutFileTable,
  TakeoutImportTable,
  TakeoutItemTable,
  TakeoutPairTable,
  TakeoutSourceTable,
} from 'src/schema/tables/takeout.table.js';
import { TimelineChangeTable } from 'src/schema/tables/timeline-change.table.js';
import { TimelineSummaryTable } from 'src/schema/tables/timeline-summary.table.js';
import { TreePersonTable } from 'src/schema/tables/tree-person.table.js';
import { UserAuditTable } from 'src/schema/tables/user-audit.table.js';
import {
  AlbumGroupGrantTable,
  AlbumUserSourceTable,
  UserGroupMemberTable,
  UserGroupTable,
} from 'src/schema/tables/user-group.table.js';
import { UserGuardianTable } from 'src/schema/tables/user-guardian.table.js';
import { UserKnownDeviceTable } from 'src/schema/tables/user-known-device.table.js';
import { UserMetadataAuditTable } from 'src/schema/tables/user-metadata-audit.table.js';
import { UserMetadataTable } from 'src/schema/tables/user-metadata.table.js';
import {
  AuthChallengeTable,
  SessionPasskeyTable,
  UserCredentialVersionTable,
  UserPasskeyTable,
} from 'src/schema/tables/user-passkey.table.js';
import { UserPlaceTable } from 'src/schema/tables/user-place.table.js';
import { UserRecoveryCodeTable, UserTwoFactorTable } from 'src/schema/tables/user-two-factor.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { VersionHistoryTable } from 'src/schema/tables/version-history.table.js';
import {
  VideoMomentFrameEmbeddingTable,
  VideoMomentFrameTable,
  VideoMomentIndexTable,
  VideoMomentTable,
} from 'src/schema/tables/video-moment.table.js';
import {
  VideoStreamSegmentTable,
  VideoStreamSessionTable,
  VideoStreamVariantTable,
} from 'src/schema/tables/video-stream.table.js';
import {
  VideoChapterTable,
  VideoFaceTable,
  VideoUnderstandingTable,
} from 'src/schema/tables/video-understanding.table.js';
import {
  WorkflowBatchItemTable,
  WorkflowBatchTable,
  WorkflowCausationTable,
  WorkflowScheduleTable,
} from 'src/schema/tables/workflow-batch.table.js';
import { WorkflowDefinitionTable } from 'src/schema/tables/workflow-definition.table.js';
import { WorkflowLogDetailTable } from 'src/schema/tables/workflow-log-detail.table.js';
import { WorkflowLogTable } from 'src/schema/tables/workflow-log.table.js';
import { WorkflowRunStepTable } from 'src/schema/tables/workflow-run-step.table.js';
import { WorkflowRunWaitTable } from 'src/schema/tables/workflow-run-wait.table.js';
import { WorkflowStepTable } from 'src/schema/tables/workflow-step.table.js';
import { WorkflowTable } from 'src/schema/tables/workflow.table.js';

@Extensions(['uuid-ossp', 'unaccent', 'cube', 'earthdistance', 'pg_trgm', 'plpgsql', 'vector'])
@Database({ name: 'frameleaf' })
export class ImmichDatabase {
  tables = [
    ConnectReceiptTable,
    ConnectRenditionTicketTable,
    ConnectProvenanceTable,
    ConnectEventStreamTable,
    ConnectEventTable,
    ConnectAssetReadyTable,
    ConnectEventCursorTable,
    PhotographyContactTable,
    PhotographyCampaignTable,
    PhotographyCampaignDeliveryTable,
    PhotographyPaymentLinkTable,
    PhotographyInvoiceTable,
    PhotographyPaymentTable,
    PhotographyBookingTypeTable,
    PhotographyBookingTable,
    PhotographyContractTemplateTable,
    PhotographyContractTable,
    PhotographyContractEventTable,
    PhotoLocationEstimateTable,
    PhotoLocationScanTable,
    PhotoLocationScanItemTable,
    AssetLocationInsightTable,
    DesktopClipIndexTable,
    DesktopClipProducerTable,
    MlWorkloadRouteOriginTable,
    MlProcessingOrderTable,
    DesktopDeviceTable,
    PhotoSourceTable,
    PhotoSourceRunTable,
    PhotoSourceAlbumTable,
    PhotoSourceResourceTable,
    SourceResourceGrantTable,
    SourceResourceGrantNonceTable,
    SourceOriginalTable,
    SourceResourceReadTable,
    DesktopWorkerSessionTable,
    DesktopWorkerChallengeTable,
    DesktopWorkerQualificationTable,
    DesktopMlTaskTable,
    DesktopMlAttemptTable,
    AssetLocalEffectStreamTable,
    AssetLocalEffectTable,
    AssetLocalEffectCursorTable,
    AssetSourceEpochTable,
    ICloudEditAuthorityTable,
    ICloudEditVersionTable,
    ICloudEditAliasTable,
    ICloudEditDecisionTable,
    AssetUploadResourceTable,
    AssetUploadPartTable,
    BackupDeviceTable,
    PushDeviceTable,
    PushDeviceActivityTable,
    AssetBackupDeletionTable,
    AssetUploadSkipExceptionTable,
    BackupReconciliationTable,
    AssetPaletteTable,
    AssetPaletteSwatchTable,
    AssetFontTable,
    AssetAnnotationTable,
    AssetDepthMapTable,
    AssetNoteTable,
    AssetRotationSuggestionTable,
    AssetPreviewViewTable,
    AssetFileVariantTable,
    CaptureReceiptTable,
    BrowserExtensionSignInCodeTable,
    BrowserExtensionAccessTable,
    OAuthClientTable,
    OAuthGrantTable,
    OAuthAuthorizationCodeTable,
    OAuthSpentRefreshTokenTable,
    BookmarkTable,
    AlbumBookmarkTable,
    AlbumRecentUseTable,
    AutoStackExclusionTable,
    AlbumChangeRunTable,
    AlbumChangeTable,
    AlbumCleanupApplyTable,
    AlbumCleanupSnapshotTable,
    AssetViewTable,
    AssetDateFindingTable,
    DateFixBatchTable,
    DateFixItemTable,
    LocationHistorySourceTable,
    LocationPointTable,
    LocationFillRunTable,
    LocationFillProposalTable,
    UserPlaceTable,
    AssetLedgerTable,
    FoundFileTable,
    SamePhotoDecisionTable,
    BookmarkTagTable,
    AssetSourceTable,
    AccountEventTable,
    AssistantActionTable,
    ActivityTable,
    AdminAuditEventTable,
    AlbumAssetTable,
    AlbumAssetAuditTable,
    AlbumSummaryTable,
    AlbumAuditTable,
    AlbumClosureTable,
    AlbumUserAuditTable,
    AlbumUserTable,
    AlbumTable,
    AlbumTextCardTable,
    ApiKeyTable,
    AssetAuditTable,
    AssetAudioTable,
    AssetBestPhotoScoreTable,
    AssetEditTable,
    AssetEditAuditTable,
    AssetFaceTable,
    AssetFaceAuditTable,
    AssetMetadataTable,
    AssetMetadataAuditTable,
    AssetJobStatusTable,
    AssetProcessingFailureTable,
    AssetKeyframeTable,
    AssetLockTable,
    LockedEncryptionTable,
    AssetDocumentEditTable,
    AssetOcrTable,
    AssetOcrAuditTable,
    AssetRestorationTable,
    AssetTable,
    AssetFavoriteTable,
    AssetFileTable,
    AssetOriginalTable,
    AssetHealthRunTable,
    AssetHealthTable,
    AssetHealthCandidateTable,
    AssetHealthStepTable,
    AssetExifTable,
    AssetVideoTable,
    AssetVideoFingerprintTable,
    ClassificationRuleTable,
    ClassificationMatchTable,
    CloudBackupManifestTable,
    CloudBackupManifestOriginalTable,
    CloudBackupSelectionTable,
    CloudBackupDecisionRunTable,
    CloudBackupDecisionAccountTable,
    CloudBackupDecisionAssetTable,
    CloudBackupCoverageReportTable,
    AssetIntegrityVerificationTable,
    ClusterGroupTable,
    ClusterGroupRequestTable,
    DuplicateDecisionTable,
    DuplicateReviewSummaryTable,
    FaceSearchTable,
    // FL-777: typed outside DB (TS2590), see UserGroupDB in album-user.repository.ts
    UserGroupTable,
    UserGroupMemberTable,
    AlbumGroupGrantTable,
    AlbumUserSourceTable,
    AlbumUserSubtreeTable,
    AlbumUserInheritedTable,
    FaceFolderExclusionTable,
    LegacyContactTable,
    LegacyClaimTable,
    // FL-858: typed outside DB (TS2590)
    FrameDeviceTable,
    // FL-1065, FL-1067, FL-1069: typed outside `DB` (TS2590), see `PrintTables`
    PrintOrderTable,
    PrintProjectTable,
    PhotographyPriceListTable,
    // FL-876: typed outside DB (TS2590), see `AccountRequestTables`
    AccountRequestTable,
    UserGuardianTable,
    AssetReactionTable,
    FeedSeenTable,
    // FL-1022 / FL-1044: typed outside DB (TS2590), see `VideoUnderstandingTables`
    VideoUnderstandingTable,
    VideoChapterTable,
    VideoFaceTable,
    GeodataPlacesTable,
    GeodataPlaceNameTable,
    AssetGeonameTable,
    // FL-2487: these three are typed outside DB (TS2590)
    GeodataCommunityTable,
    AssetCommunityTable,
    ActivityCommentLikeTable,
    TimelineSummaryTable,
    TimelineChangeTable,
    LandmarkTable,
    LandmarkAreaTable,
    AssetLandmarkTable,
    IntegrityReportTable,
    BackupRestoreReportTable,
    LibraryTable,
    LibraryFolderAlbumTable,
    LibraryFolderAlbumAssetTable,
    AlbumFolderVersionTable,
    AssetScanCropTable,
    AssetGenerativeEditTable,
    AssetPrintBackTable,
    HouseholdLinkTable,
    HouseholdPeerRequestTable,
    HouseholdShareTable,
    HouseholdShareMemberTable,
    HouseholdShareChangeTable,
    HouseholdInboundShareTable,
    HouseholdOriginTable,
    HouseholdReceivedFileTable,
    HouseholdPersonPendingTable,
    HouseholdRemoteAuthorTable,
    HouseholdCommentTable,
    MediaOperationTable,
    MediaOperationCheckpointTable,
    RenderWorkerTable,
    RenderWorkerSessionTable,
    RenderWorkerLimitTable,
    RenderWorkerAuditTable,
    MemoryTable,
    MemoryAuditTable,
    MemoryExportTable,
    MemoryAssetTable,
    MemoryAssetAuditTable,
    MlDestinationTable,
    MlWorkloadRouteTable,
    MlWorkloadAccountingTable,
    MlCloudModelChoiceTable,
    MoveTable,
    NaturalEarthCountriesTable,
    NotificationTable,
    OcrSearchTable,
    OperationalMetricSampleTable,
    PartnerAuditTable,
    PartnerCopyCleanupTable,
    PartnerScopeTable,
    PartnerTable,
    PersonTable,
    PersonAuditTable,
    IdenticalFileChangeTable,
    PhysicalFileTable,
    PersonGroupTable,
    PersonMergeCandidateTable,
    PersonCategoryTable,
    PersonCategoryMemberTable,
    PersonCategorySeedTable,
    PersonProfileTable,
    PersonResetTable,
    PersonSummaryTable,
    PersonSummaryStateTable,
    PersonRelationshipTable,
    TreePersonTable,
    PersonSplitCandidateTable,
    PersonGroupAuditTable,
    PetAuditTable,
    PetObservationAuditTable,
    PetTable,
    PetObservationTable,
    PetDetectionTable,
    PetCandidateTable,
    PetDetectionEmbeddingTable,
    PreservationPackageTable,
    PreservationItemTable,
    PreservationAlbumTable,
    PreservationRestoreTable,
    PreservationRestoreItemTable,
    SessionTable,
    SessionSignInTable,
    SharedLinkAssetTable,
    SharedLinkTable,
    SharedLinkOptionTable,
    SharedLinkUploadTable,
    SharedLinkActivityTable,
    SharedSpaceAlbumTable,
    SharedSpaceChangeTable,
    SharedSpaceCommentThreadTable,
    SharedSpaceEventTable,
    SharedSpaceInviteTable,
    SharedSpaceLockedSyncTable,
    SharedSpaceMentionTable,
    SharedSpacePersonTable,
    SharedSpaceCopyCleanupTable,
    SharedSpaceSyncTable,
    SharedSpaceVisitTable,
    AlbumSuggestionDismissalTable,
    AlbumSuggestionAutoAddTable,
    AssetFaceOutfitTable,
    SmartAlbumTable,
    SmartAlbumAssetTable,
    SmartAlbumExclusionTable,
    SmartSearchTable,
    // kept out of `DB` below, which sits at TypeScript's union limit
    SmartSearchChangeTable,
    SmartSearchDescriptionTable,
    SmartSearchTextTable,
    StackTable,
    StackAuditTable,
    StudioPreviewFrameTable,
    StudioProjectTable,
    StudioProjectRevisionTable,
    StudioProjectCommentTable,
    StudioBundleUploadTable,
    StudioExportVersionTable,
    StudioExportVersionSourceTable,
    StudioExportRemoteReferenceTable,
    MediaConnectionTable,
    MediaCreatorTable,
    MediaWatchTable,
    MediaSubscriptionTable,
    MediaImportTable,
    MediaImportItemTable,
    EagleImportTable,
    EagleImportItemTable,
    TakeoutImportTable,
    TakeoutSourceTable,
    TakeoutFileTable,
    TakeoutItemTable,
    TakeoutPairTable,
    TakeoutAlbumTable,
    ImportConnectionTable,
    ImportConnectionItemTable,
    DevelopPresetTable,
    DevelopExportTable,
    SessionSyncCheckpointTable,
    SystemMetadataTable,
    TagTable,
    TagAuditTable,
    TagAssetAuditTable,
    TagSyncStateTable,
    TagAssetTable,
    TagClosureTable,
    UserAuditTable,
    UserMetadataTable,
    UserMetadataAuditTable,
    UserTable,
    UserTwoFactorTable,
    UserKnownDeviceTable,
    UserRecoveryCodeTable,
    UserPasskeyTable,
    AuthChallengeTable,
    SessionPasskeyTable,
    UserCredentialVersionTable,
    VersionHistoryTable,
    VideoMomentIndexTable,
    VideoMomentFrameTable,
    VideoMomentFrameEmbeddingTable,
    VideoMomentTable,
    VideoStreamSessionTable,
    VideoStreamVariantTable,
    VideoStreamSegmentTable,
    PluginTable,
    PluginMethodTable,
    WorkflowTable,
    WorkflowStepTable,
    WorkflowDefinitionTable,
    WorkflowLogTable,
    WorkflowLogDetailTable,
    WorkflowRunStepTable,
    DevelopBatchTable,
    DevelopStyleProfileTable,
    SpeechSettingsTable,
    SpeechTranscriptTable,
    SpeechWindowTable,
    SpeechCheckpointTable,
    CaptionWindowTable,
    AssetSourceListTable,
    // FL-1036: typed outside DB (TS2590), read and written with raw SQL
    AssetCompanionFileTable,
    // FL-804: typed outside DB (TS2590), read and written with raw SQL
    AssetContentCredentialTable,
    DevelopBatchItemTable,
    DevelopBatchReturnTable,
    WorkflowBatchTable,
    WorkflowBatchItemTable,
    WorkflowScheduleTable,
    WorkflowCausationTable,
    // FL-1976: kept out of `DB` below, which sits at TypeScript's union limit
    WorkflowRunWaitTable,
  ];

  functions = [
    connect_event_append,
    connect_event_asset_ready,
    connect_event_album_added,
    connect_event_studio_published,
    photo_location_invalidate,
    desktop_clip_producer_guard,
    updated_at,
    session_updated_at,
    studio_project_updated_at,
    updated_at_if_changed,
    f_concat_ws,
    f_unaccent,
    ll_to_earth_public,
    community_at,
    asset_exif_community_match,
    asset_exif_landmark_match,
    user_delete_audit,
    partner_delete_audit,
    asset_delete_audit,
    asset_print_back_not_shared,
    asset_print_back_released,
    media_import_asset_removed,
    media_import_collection_removed,
    asset_library_scope_refresh,
    album_library_scope_refresh,
    album_user_after_insert,
    album_user_delete_audit,
    memory_delete_audit,
    memory_asset_delete_audit,
    stack_delete_audit,
    person_delete_audit,
    person_group_delete_audit,
    user_metadata_audit,
    asset_metadata_audit,
    asset_face_audit,
    asset_face_updated_at,
    asset_ocr_delete_audit,
    asset_lock_smart_search_change,
    smart_search_change_track,
    album_user_delete,
    timeline_change_log,
  ];

  enum = [album_user_role_enum, assets_status_enum, asset_face_source_type, asset_visibility_enum, library_scope_enum];
}

export interface Migrations {
  id: Generated<number>;
  name: string;
  timestamp: Int8;
}

export interface DB extends QueueDatabase {
  photography_campaign: PhotographyCampaignTable;
  photography_contact: PhotographyContactTable;
  photography_campaign_delivery: PhotographyCampaignDeliveryTable;
  photography_payment_link: PhotographyPaymentLinkTable;
  photography_payment: PhotographyPaymentTable;
  photography_booking_type: PhotographyBookingTypeTable;
  photography_booking: PhotographyBookingTable;
  photography_invoice: PhotographyInvoiceTable;
  photography_contract_template: PhotographyContractTemplateTable;
  photography_contract: PhotographyContractTable;
  photography_contract_event: PhotographyContractEventTable;
  desktop_clip_index: DesktopClipIndexTable;
  desktop_clip_producer: DesktopClipProducerTable;
  desktop_device: DesktopDeviceTable;
  photo_source: PhotoSourceTable;
  photo_source_run: PhotoSourceRunTable;
  photo_source_album: PhotoSourceAlbumTable;
  photo_source_resource: PhotoSourceResourceTable;
  source_resource_grant: SourceResourceGrantTable;
  source_resource_grant_nonce: SourceResourceGrantNonceTable;
  source_original: SourceOriginalTable;
  source_resource_read: SourceResourceReadTable;
  asset_local_effect_stream: AssetLocalEffectStreamTable;
  asset_local_effect: AssetLocalEffectTable;
  asset_local_effect_cursor: AssetLocalEffectCursorTable;
  asset_source_epoch: AssetSourceEpochTable;
  icloud_edit_authority: ICloudEditAuthorityTable;
  icloud_edit_version: ICloudEditVersionTable;
  icloud_edit_alias: ICloudEditAliasTable;
  icloud_edit_decision: ICloudEditDecisionTable;
  backup_device: BackupDeviceTable;
  asset_backup_deletion: AssetBackupDeletionTable;
  asset_upload_skip_exception: AssetUploadSkipExceptionTable;
  backup_reconciliation: BackupReconciliationTable;
  frameleaf_migrations: { timestamp: string; name: string };

  account_event: AccountEventTable;
  assistant_action: AssistantActionTable;
  activity: ActivityTable;
  admin_audit_event: AdminAuditEventTable;

  album: AlbumTable;
  album_audit: AlbumAuditTable;
  album_asset: AlbumAssetTable;
  album_text_card: AlbumTextCardTable;
  album_asset_audit: AlbumAssetAuditTable;
  album_summary: AlbumSummaryTable;
  album_closure: AlbumClosureTable;
  album_user: AlbumUserTable;
  album_user_audit: AlbumUserAuditTable;

  api_key: ApiKeyTable;

  asset: AssetTable;
  asset_audit: AssetAuditTable;
  asset_best_photo_score: AssetBestPhotoScoreTable;
  asset_edit: AssetEditTable;
  asset_edit_audit: AssetEditAuditTable;
  asset_exif: AssetExifTable;
  asset_face: AssetFaceTable;
  asset_face_audit: AssetFaceAuditTable;
  asset_favorite: AssetFavoriteTable;
  asset_file: AssetFileTable;
  asset_original: AssetOriginalTable;
  asset_health_run: AssetHealthRunTable;
  asset_health: AssetHealthTable;
  asset_health_candidate: AssetHealthCandidateTable;
  asset_health_step: AssetHealthStepTable;
  asset_metadata: AssetMetadataTable;
  asset_metadata_audit: AssetMetadataAuditTable;
  asset_job_status: AssetJobStatusTable;
  asset_processing_failure: AssetProcessingFailureTable;
  photo_location_scan: PhotoLocationScanTable;
  photo_location_estimate: PhotoLocationEstimateTable;
  photo_location_scan_item: PhotoLocationScanItemTable;
  asset_location_insight: AssetLocationInsightTable;
  asset_palette: AssetPaletteTable;
  asset_palette_swatch: AssetPaletteSwatchTable;
  asset_font: AssetFontTable;
  asset_annotation: AssetAnnotationTable;
  capture_receipt: CaptureReceiptTable;
  browser_extension_sign_in_code: BrowserExtensionSignInCodeTable;
  browser_extension_access: BrowserExtensionAccessTable;
  connect_receipt: ConnectReceiptTable;
  connect_rendition_ticket: ConnectRenditionTicketTable;
  connect_provenance: ConnectProvenanceTable;
  connect_event_stream: ConnectEventStreamTable;
  connect_event: ConnectEventTable;
  connect_asset_ready: ConnectAssetReadyTable;
  connect_event_cursor: ConnectEventCursorTable;
  oauth_client: OAuthClientTable;
  oauth_grant: OAuthGrantTable;
  oauth_authorization_code: OAuthAuthorizationCodeTable;
  oauth_spent_refresh_token: OAuthSpentRefreshTokenTable;
  bookmark: BookmarkTable;
  album_bookmark: AlbumBookmarkTable;
  album_recent_use: AlbumRecentUseTable;
  album_change_run: AlbumChangeRunTable;
  album_change: AlbumChangeTable;
  album_cleanup_apply: AlbumCleanupApplyTable;
  album_cleanup_snapshot: AlbumCleanupSnapshotTable;
  bookmark_tag: BookmarkTagTable;
  asset_source: AssetSourceTable;
  asset_lock: AssetLockTable;
  locked_encryption: LockedEncryptionTable;
  asset_document_edit: AssetDocumentEditTable;
  asset_ocr: AssetOcrTable;
  asset_ocr_audit: AssetOcrAuditTable;
  asset_restoration: AssetRestorationTable;
  asset_audio: AssetAudioTable;
  asset_video: AssetVideoTable;
  asset_keyframe: AssetKeyframeTable;
  asset_video_fingerprint: AssetVideoFingerprintTable;
  asset_view: AssetViewTable;
  asset_date_finding: AssetDateFindingTable;
  date_fix_batch: DateFixBatchTable;
  date_fix_item: DateFixItemTable;
  location_history_source: LocationHistorySourceTable;
  location_point: LocationPointTable;
  location_fill_run: LocationFillRunTable;
  location_fill_proposal: LocationFillProposalTable;
  user_place: UserPlaceTable;
  asset_ledger: AssetLedgerTable;
  found_file: FoundFileTable;
  import_connection: ImportConnectionTable;
  import_connection_item: ImportConnectionItemTable;
  ocr_search: OcrSearchTable;

  duplicate_decision: DuplicateDecisionTable;

  face_search: FaceSearchTable;

  geodata_places: GeodataPlacesTable;
  geodata_place_name: GeodataPlaceNameTable;
  asset_geoname: AssetGeonameTable;
  timeline_summary: TimelineSummaryTable;
  // ponytail: timeline_change (FL-1817) is left out of DB on purpose: only raw SQL touches it, and one more table
  // here tips Kysely's query types over TypeScript's union limit (TS2590). Add it back when a query needs typing.
  landmark: LandmarkTable;
  landmark_area: LandmarkAreaTable;
  asset_landmark: AssetLandmarkTable;

  integrity_report: IntegrityReportTable;
  backup_restore_report: BackupRestoreReportTable;
  asset_integrity_verification: AssetIntegrityVerificationTable;
  cloud_backup_manifest_original: CloudBackupManifestOriginalTable;

  library: LibraryTable;
  library_folder_album: LibraryFolderAlbumTable;
  library_folder_album_asset: LibraryFolderAlbumAssetTable;
  album_folder_version: AlbumFolderVersionTable;
  asset_scan_crop: AssetScanCropTable;
  asset_print_back: AssetPrintBackTable;

  household_comment: HouseholdCommentTable;
  household_inbound_share: HouseholdInboundShareTable;
  household_link: HouseholdLinkTable;
  household_origin: HouseholdOriginTable;
  household_peer_request: HouseholdPeerRequestTable;
  household_person_pending: HouseholdPersonPendingTable;
  household_received_file: HouseholdReceivedFileTable;
  household_remote_author: HouseholdRemoteAuthorTable;
  household_share: HouseholdShareTable;
  household_share_change: HouseholdShareChangeTable;
  household_share_member: HouseholdShareMemberTable;

  media_operation: MediaOperationTable;
  media_operation_checkpoint: MediaOperationCheckpointTable;

  memory: MemoryTable;
  memory_audit: MemoryAuditTable;
  memory_asset: MemoryAssetTable;
  memory_asset_audit: MemoryAssetAuditTable;
  memory_export: MemoryExportTable;

  migrations: Migrations;

  notification: NotificationTable;

  move_history: MoveTable;

  naturalearth_countries: NaturalEarthCountriesTable;

  ml_destination: MlDestinationTable;
  ml_workload_route: MlWorkloadRouteTable;
  ml_workload_route_origin: MlWorkloadRouteOriginTable;
  ml_processing_order: MlProcessingOrderTable;
  ml_workload_accounting: MlWorkloadAccountingTable;
  ml_cloud_model_choice: MlCloudModelChoiceTable;
  operational_metric_sample: OperationalMetricSampleTable;
  partner: PartnerTable;
  partner_audit: PartnerAuditTable;
  partner_scope: PartnerScopeTable;

  person: PersonTable;
  person_audit: PersonAuditTable;
  person_group: PersonGroupTable;
  person_merge_candidate: PersonMergeCandidateTable;
  person_category: PersonCategoryTable;
  person_category_member: PersonCategoryMemberTable;
  person_category_seed: PersonCategorySeedTable;
  person_profile: PersonProfileTable;
  person_summary: PersonSummaryTable;
  person_summary_state: PersonSummaryStateTable;
  person_relationship: PersonRelationshipTable;
  person_split_candidate: PersonSplitCandidateTable;
  person_group_audit: PersonGroupAuditTable;

  pet_audit: PetAuditTable;
  pet_observation_audit: PetObservationAuditTable;
  pet: PetTable;
  pet_observation: PetObservationTable;
  pet_detection: PetDetectionTable;
  pet_candidate: PetCandidateTable;

  classification_match: ClassificationMatchTable;
  classification_rule: ClassificationRuleTable;
  cloud_backup_manifest: CloudBackupManifestTable;
  cloud_backup_selection: CloudBackupSelectionTable;
  cloud_backup_decision_run: CloudBackupDecisionRunTable;
  cloud_backup_decision_account: CloudBackupDecisionAccountTable;
  cloud_backup_decision_asset: CloudBackupDecisionAssetTable;
  cloud_backup_coverage_report: CloudBackupCoverageReportTable;
  cluster_group: ClusterGroupTable;
  cluster_group_request: ClusterGroupRequestTable;

  identical_file_change: IdenticalFileChangeTable;
  physical_file: PhysicalFileTable;

  preservation_package: PreservationPackageTable;
  preservation_item: PreservationItemTable;
  preservation_album: PreservationAlbumTable;
  preservation_restore: PreservationRestoreTable;
  preservation_restore_item: PreservationRestoreItemTable;

  render_worker: RenderWorkerTable;
  render_worker_session: RenderWorkerSessionTable;
  render_worker_limit: RenderWorkerLimitTable;
  render_worker_audit: RenderWorkerAuditTable;

  session: SessionTable;
  session_sign_in: SessionSignInTable;
  session_sync_checkpoint: SessionSyncCheckpointTable;

  shared_link: SharedLinkTable;
  shared_link_asset: SharedLinkAssetTable;
  shared_link_option: SharedLinkOptionTable;
  shared_space_album: SharedSpaceAlbumTable;
  shared_space_comment_thread: SharedSpaceCommentThreadTable;
  shared_space_event: SharedSpaceEventTable;
  shared_space_invite: SharedSpaceInviteTable;
  shared_space_mention: SharedSpaceMentionTable;
  shared_space_person: SharedSpacePersonTable;
  shared_space_visit: SharedSpaceVisitTable;

  album_suggestion_dismissal: AlbumSuggestionDismissalTable;
  album_suggestion_auto_add: AlbumSuggestionAutoAddTable;
  asset_face_outfit: AssetFaceOutfitTable;

  smart_album: SmartAlbumTable;
  smart_album_asset: SmartAlbumAssetTable;
  smart_album_exclusion: SmartAlbumExclusionTable;

  smart_search: SmartSearchTable;
  smart_search_description: SmartSearchDescriptionTable;

  stack: StackTable;
  stack_audit: StackAuditTable;

  studio_preview_frame: StudioPreviewFrameTable;
  studio_project: StudioProjectTable;
  studio_project_revision: StudioProjectRevisionTable;
  studio_project_comment: StudioProjectCommentTable;
  studio_bundle_upload: StudioBundleUploadTable;
  studio_export_version: StudioExportVersionTable;
  studio_export_version_source: StudioExportVersionSourceTable;
  studio_export_remote_reference: StudioExportRemoteReferenceTable;

  system_metadata: SystemMetadataTable;

  takeout_album: TakeoutAlbumTable;
  takeout_file: TakeoutFileTable;
  media_connection: MediaConnectionTable;
  media_creator: MediaCreatorTable;
  media_watch: MediaWatchTable;
  media_subscription: MediaSubscriptionTable;
  media_import: MediaImportTable;
  media_import_item: MediaImportItemTable;
  eagle_import: EagleImportTable;
  eagle_import_item: EagleImportItemTable;
  takeout_import: TakeoutImportTable;
  takeout_item: TakeoutItemTable;
  takeout_pair: TakeoutPairTable;
  takeout_source: TakeoutSourceTable;

  develop_export: DevelopExportTable;
  develop_batch: DevelopBatchTable;
  develop_style_profile: DevelopStyleProfileTable;
  speech_settings: SpeechSettingsTable;
  speech_transcript: SpeechTranscriptTable;
  speech_window: SpeechWindowTable;
  speech_checkpoint: SpeechCheckpointTable;
  develop_batch_item: DevelopBatchItemTable;
  develop_batch_return: DevelopBatchReturnTable;
  develop_preset: DevelopPresetTable;

  tag: TagTable;
  tag_audit: TagAuditTable;
  tag_asset_audit: TagAssetAuditTable;
  session_tag_sync_state: TagSyncStateTable;
  asset_upload_resource: AssetUploadResourceTable;
  asset_upload_part: AssetUploadPartTable;
  push_device: PushDeviceTable;
  push_device_activity: PushDeviceActivityTable;
  tag_asset: TagAssetTable;
  tag_closure: TagClosureTable;

  user: UserTable;
  user_audit: UserAuditTable;
  user_metadata: UserMetadataTable;
  user_metadata_audit: UserMetadataAuditTable;
  user_recovery_code: UserRecoveryCodeTable;
  user_two_factor: UserTwoFactorTable;
  user_known_device: UserKnownDeviceTable;
  user_passkey: UserPasskeyTable;
  auth_challenge: AuthChallengeTable;
  session_passkey: SessionPasskeyTable;
  user_credential_version: UserCredentialVersionTable;

  version_history: VersionHistoryTable;

  video_moment_index: VideoMomentIndexTable;
  video_moment_frame: VideoMomentFrameTable;
  video_moment_frame_embedding: VideoMomentFrameEmbeddingTable;
  video_moment: VideoMomentTable;

  video_stream_session: VideoStreamSessionTable;
  video_stream_variant: VideoStreamVariantTable;
  video_stream_segment: VideoStreamSegmentTable;

  plugin: PluginTable;
  plugin_method: PluginMethodTable;

  workflow: WorkflowTable;
  workflow_step: WorkflowStepTable;
  workflow_log: WorkflowLogTable;
  workflow_definition: WorkflowDefinitionTable;
  workflow_log_detail: WorkflowLogDetailTable;
  workflow_run_step: WorkflowRunStepTable;
  workflow_batch: WorkflowBatchTable;
  workflow_batch_item: WorkflowBatchItemTable;
  workflow_schedule: WorkflowScheduleTable;
  workflow_causation: WorkflowCausationTable;
}
