import { Injectable } from '@nestjs/common';
import { PROPERTY_DEPS_METADATA } from '@nestjs/common/constants.js';
import { cloneDeep } from 'lodash-es';
import type { Insertable, Transaction } from 'kysely';
import type { Place, UserAdmin } from 'src/database.js';
import type { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { AccountEventInsert } from 'src/repositories/account-event.repository.js';
import type { ClientEventMap } from 'src/repositories/websocket.repository.js';
import type { DB } from 'src/schema/index.js';
import type { AdminAuditEventTable } from 'src/schema/tables/admin-audit-event.table.js';
import type { UserTable } from 'src/schema/tables/user.table.js';
import type { ClassConstructor } from 'src/types.js';
import type { AccessRequest } from 'src/utils/access.js';
import type { SubAlbumAccessChange } from 'src/utils/album-subtree.js';
import type { ConfigHistoryKind, ConfigHistorySource } from 'src/utils/config-history.js';
import type { SetupGateDeps } from 'src/utils/frameleaf-setup-gate.js';
import type { MailConnectionDeps } from 'src/utils/mail-connection.js';
import type { MlSelectionRequest } from 'src/utils/ml-destination.js';
import type { EnglishPlaceNames, PlaceNameLanguage, PlaceNamesLocalized } from 'src/utils/place-names.js';
import type { SharedLinkVisitor } from 'src/utils/shared-link-activity.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { DatabaseLock } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AccountEventRepository } from 'src/repositories/account-event.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AdminAuditRepository } from 'src/repositories/admin-audit.repository.js';
import { AlbumChangeRunRepository } from 'src/repositories/album-change-run.repository.js';
import { AlbumCleanupRepository } from 'src/repositories/album-cleanup.repository.js';
import { AlbumSourceRepository } from 'src/repositories/album-source.repository.js';
import { AlbumSummaryRepository } from 'src/repositories/album-summary.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRestorationRepository } from 'src/repositories/asset-restoration.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EmailRepository } from 'src/repositories/email.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FrameleafAccountRepository } from 'src/repositories/frameleaf-account.repository.js';
import { FrameleafCloudMlRepository } from 'src/repositories/frameleaf-cloud-ml.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { FrameleafConsentRepository } from 'src/repositories/frameleaf-consent.repository.js';
import { FrameleafUserLicenseRepository } from 'src/repositories/frameleaf-user-license.repository.js';
import { HardwareProbeRepository } from 'src/repositories/hardware-probe.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { ItemShareRepository } from 'src/repositories/item-share.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { MoveRepository } from 'src/repositories/move.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { OAuthRepository } from 'src/repositories/oauth.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileTrashRepository } from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { ServerInfoRepository } from 'src/repositories/server-info.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { VersionHistoryRepository } from 'src/repositories/version-history.repository.js';
import { VideoStreamRepository } from 'src/repositories/video-stream.repository.js';
import { ViewRepository } from 'src/repositories/view-repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import {
  trackSharedLinkActivity,
  writeAccountActivityEvent,
  writeAdminAuditEvents,
} from 'src/services/base/audit-activity.helper.js';
import {
  type LockedAssetsDeps,
  type OwnAssetAudience,
  type OwnAssetEvent,
  broadcastAssetsUpdated,
  broadcastSubAlbumAccess,
  computeOwnAssetAudience,
  dispatchOwnAssetEvent,
  enqueueLockedSeal,
  handleAssetsLocked,
  handleAssetsUnlocked,
  lockOwnerAssets,
  refreshLockedProfileImages,
} from 'src/services/base/locked-assets.helper.js';
import { type MlPreviewResult, withMlPreview } from 'src/services/base/ml-preview.helper.js';
import {
  type MlRoutingDeps,
  keepsOwnerPhotosHome,
  resolveClipTextDestination,
  resolveMlDestination,
  resolveRoutedMlDestination,
  shouldKeepMlHomeOnly,
} from 'src/services/base/ml-routing.helper.js';
import {
  type PlaceLocalizationDeps,
  applyLocalizedAssetPlaces,
  applyLocalizedMarkerPlaces,
  enrichAssetLandmarks,
  enrichAssetNamedPlace,
  resolveLocalizedPlaceNames,
  resolveLocalizedPlaces,
  resolvePlaceNameLanguage,
} from 'src/services/base/place-localization.helper.js';
import {
  assertSetupAvailable,
  checkSetupAvailable,
  provisionUserAccount,
} from 'src/services/base/user-provisioning.helper.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { checkAccess, requireAccess } from 'src/utils/access.js';
import { recordConfigHistory } from 'src/utils/config-history.js';
import { getConfig, readConfig, updateConfig, withEffectiveConfigWrite } from 'src/utils/config.js';
import { getPreferences } from 'src/utils/preferences.js';
import { resolvePublicUrl } from 'src/utils/public-url.js';
import { isServerOwner, requireServerOwner } from 'src/utils/server-owner.js';

export type { OwnAssetAudience } from 'src/services/base/locked-assets.helper.js';

/** Ordered NestJS injection tokens matching the `BaseService` constructor parameter list. */
export const BASE_SERVICE_DEPENDENCIES = [
  LoggingRepository,
  AccessRepository,
  ActivityRepository,
  AdminAuditRepository,
  AccountEventRepository,
  AlbumRepository,
  AlbumSummaryRepository,
  AlbumUserRepository,
  ApiKeyRepository,
  AppRepository,
  AssetRepository,
  AssetDevelopRepository,
  AssetEditRepository,
  AssetFileRepository,
  AssetJobRepository,
  AssetRestorationRepository,
  ClassificationRepository,
  ClusterGroupRepository,
  ConfigRepository,
  CronRepository,
  CryptoRepository,
  DatabaseRepository,
  DownloadRepository,
  DuplicateRepository,
  EmailRepository,
  EventRepository,
  AssetChecksumRepository,
  IntegrityRepository,
  JobRepository,
  LibraryRepository,
  MachineLearningRepository,
  MapRepository,
  MediaRepository,
  MediaOperationRepository,
  MemoryRepository,
  MetadataRepository,
  MlDestinationRepository,
  MoveRepository,
  NotificationRepository,
  OAuthRepository,
  OcrRepository,
  PartnerRepository,
  PartnerOriginRepository,
  PersonRepository,
  PhysicalFileRepository,
  PhysicalFileTrashRepository,
  PluginRepository,
  ProcessRepository,
  RenderWorkerRepository,
  FrameleafCloudRepository,
  FrameleafCloudMlRepository,
  FrameleafConsentRepository,
  FrameleafUserLicenseRepository,
  FrameleafAccountRepository,
  HardwareProbeRepository,
  InstanceIdentityRepository,
  SearchRepository,
  ServerInfoRepository,
  SmartAlbumRepository,
  SessionRepository,
  SharedLinkRepository,
  SharedLinkAssetRepository,
  ItemShareRepository,
  AlbumSourceRepository,
  AlbumChangeRunRepository,
  PersonResetRepository,
  AlbumCleanupRepository,
  StackRepository,
  StorageRepository,
  SyncRepository,
  SyncCheckpointRepository,
  SystemMetadataRepository,
  TagRepository,
  TrashRepository,
  UserRepository,
  VersionHistoryRepository,
  VideoStreamRepository,
  ViewRepository,
  WebsocketRepository,
  WorkflowRepository,
] as const;

/** Property-injected tokens propagated from caller to target inside `BaseService.create`. */
export const HAND_BUILT_DEPENDENCIES: readonly unknown[] = [LockedEncryptionService];

type PropertyDepEntry = { key: string; type: unknown };

const readPropertyDeps = (target: object): PropertyDepEntry[] =>
  // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
  Reflect.getMetadata(PROPERTY_DEPS_METADATA, target) ?? [];

function forwardHandBuiltDependencies(targetService: object, sourceContext: BaseService): void {
  const sourceDeps = readPropertyDeps(sourceContext.constructor);
  const sourceRecord = sourceContext as unknown as Record<string, unknown>;

  for (const { key, type } of readPropertyDeps(targetService.constructor)) {
    if (!HAND_BUILT_DEPENDENCIES.includes(type)) {
      continue;
    }
    const matching = sourceDeps.find((entry) => entry.type === type);
    const instance = matching ? sourceRecord[matching.key] : undefined;
    if (instance !== undefined) {
      Object.assign(targetService, { [key]: instance });
    }
  }
}

/**
 * Shared service foundation providing repository wiring, configuration transactions,
 * access guards, and delegation to modular Frameleaf 1.4.0 domain collaborators.
 */
@Injectable()
export class BaseService {
  protected storageCore: StorageCore;

  constructor(
    protected logger: LoggingRepository,
    protected accessRepository: AccessRepository,
    protected activityRepository: ActivityRepository,
    protected adminAuditRepository: AdminAuditRepository,
    protected accountEventRepository: AccountEventRepository,
    protected albumRepository: AlbumRepository,
    protected albumSummaryRepository: AlbumSummaryRepository,
    protected albumUserRepository: AlbumUserRepository,
    protected apiKeyRepository: ApiKeyRepository,
    protected appRepository: AppRepository,
    protected assetRepository: AssetRepository,
    protected assetDevelopRepository: AssetDevelopRepository,
    protected assetEditRepository: AssetEditRepository,
    protected assetFileRepository: AssetFileRepository,
    protected assetJobRepository: AssetJobRepository,
    protected assetRestorationRepository: AssetRestorationRepository,
    protected classificationRepository: ClassificationRepository,
    protected clusterGroupRepository: ClusterGroupRepository,
    protected configRepository: ConfigRepository,
    protected cronRepository: CronRepository,
    protected cryptoRepository: CryptoRepository,
    protected databaseRepository: DatabaseRepository,
    protected downloadRepository: DownloadRepository,
    protected duplicateRepository: DuplicateRepository,
    protected emailRepository: EmailRepository,
    protected eventRepository: EventRepository,
    protected forkSchemaRepository: AssetChecksumRepository,
    protected integrityRepository: IntegrityRepository,
    protected jobRepository: JobRepository,
    protected libraryRepository: LibraryRepository,
    protected machineLearningRepository: MachineLearningRepository,
    protected mapRepository: MapRepository,
    protected mediaRepository: MediaRepository,
    protected mediaOperationRepository: MediaOperationRepository,
    protected memoryRepository: MemoryRepository,
    protected metadataRepository: MetadataRepository,
    protected mlDestinationRepository: MlDestinationRepository,
    protected moveRepository: MoveRepository,
    protected notificationRepository: NotificationRepository,
    protected oauthRepository: OAuthRepository,
    protected ocrRepository: OcrRepository,
    protected partnerRepository: PartnerRepository,
    protected partnerOriginRepository: PartnerOriginRepository,
    protected personRepository: PersonRepository,
    protected physicalFileRepository: PhysicalFileRepository,
    protected physicalFileTrashRepository: PhysicalFileTrashRepository,
    protected pluginRepository: PluginRepository,
    protected processRepository: ProcessRepository,
    protected renderWorkerRepository: RenderWorkerRepository,
    protected frameleafCloudRepository: FrameleafCloudRepository,
    protected frameleafCloudMlRepository: FrameleafCloudMlRepository,
    protected frameleafConsentRepository: FrameleafConsentRepository,
    protected frameleafUserLicenseRepository: FrameleafUserLicenseRepository,
    protected frameleafAccountRepository: FrameleafAccountRepository,
    protected hardwareProbeRepository: HardwareProbeRepository,
    protected instanceIdentityRepository: InstanceIdentityRepository,
    protected searchRepository: SearchRepository,
    protected serverInfoRepository: ServerInfoRepository,
    protected smartAlbumRepository: SmartAlbumRepository,
    protected sessionRepository: SessionRepository,
    protected sharedLinkRepository: SharedLinkRepository,
    protected sharedLinkAssetRepository: SharedLinkAssetRepository,
    protected itemShareRepository: ItemShareRepository,
    protected albumSourceRepository: AlbumSourceRepository,
    protected albumChangeRunRepository: AlbumChangeRunRepository,
    protected personResetRepository: PersonResetRepository,
    protected albumCleanupRepository: AlbumCleanupRepository,
    protected stackRepository: StackRepository,
    protected storageRepository: StorageRepository,
    protected syncRepository: SyncRepository,
    protected syncCheckpointRepository: SyncCheckpointRepository,
    protected systemMetadataRepository: SystemMetadataRepository,
    protected tagRepository: TagRepository,
    protected trashRepository: TrashRepository,
    protected userRepository: UserRepository,
    protected versionRepository: VersionHistoryRepository,
    protected videoStreamRepository: VideoStreamRepository,
    protected viewRepository: ViewRepository,
    protected websocketRepository: WebsocketRepository,
    protected workflowRepository: WorkflowRepository,
  ) {
    this.logger.setContext(this.constructor.name);
    this.storageCore = StorageCore.create(
      assetRepository,
      configRepository,
      cryptoRepository,
      moveRepository,
      personRepository,
      storageRepository,
      systemMetadataRepository,
      this.logger,
    );
  }

  static create<T extends ClassConstructor<typeof BaseService>>(Service: T, ctx: BaseService): InstanceType<T> {
    const instance = new Service(
      LoggingRepository.create(),
      ctx.accessRepository,
      ctx.activityRepository,
      ctx.adminAuditRepository,
      ctx.accountEventRepository,
      ctx.albumRepository,
      ctx.albumSummaryRepository,
      ctx.albumUserRepository,
      ctx.apiKeyRepository,
      ctx.appRepository,
      ctx.assetRepository,
      ctx.assetDevelopRepository,
      ctx.assetEditRepository,
      ctx.assetFileRepository,
      ctx.assetJobRepository,
      ctx.assetRestorationRepository,
      ctx.classificationRepository,
      ctx.clusterGroupRepository,
      ctx.configRepository,
      ctx.cronRepository,
      ctx.cryptoRepository,
      ctx.databaseRepository,
      ctx.downloadRepository,
      ctx.duplicateRepository,
      ctx.emailRepository,
      ctx.eventRepository,
      ctx.forkSchemaRepository,
      ctx.integrityRepository,
      ctx.jobRepository,
      ctx.libraryRepository,
      ctx.machineLearningRepository,
      ctx.mapRepository,
      ctx.mediaRepository,
      ctx.mediaOperationRepository,
      ctx.memoryRepository,
      ctx.metadataRepository,
      ctx.mlDestinationRepository,
      ctx.moveRepository,
      ctx.notificationRepository,
      ctx.oauthRepository,
      ctx.ocrRepository,
      ctx.partnerRepository,
      ctx.partnerOriginRepository,
      ctx.personRepository,
      ctx.physicalFileRepository,
      ctx.physicalFileTrashRepository,
      ctx.pluginRepository,
      ctx.processRepository,
      ctx.renderWorkerRepository,
      ctx.frameleafCloudRepository,
      ctx.frameleafCloudMlRepository,
      ctx.frameleafConsentRepository,
      ctx.frameleafUserLicenseRepository,
      ctx.frameleafAccountRepository,
      ctx.hardwareProbeRepository,
      ctx.instanceIdentityRepository,
      ctx.searchRepository,
      ctx.serverInfoRepository,
      ctx.smartAlbumRepository,
      ctx.sessionRepository,
      ctx.sharedLinkRepository,
      ctx.sharedLinkAssetRepository,
      ctx.itemShareRepository,
      ctx.albumSourceRepository,
      ctx.albumChangeRunRepository,
      ctx.personResetRepository,
      ctx.albumCleanupRepository,
      ctx.stackRepository,
      ctx.storageRepository,
      ctx.syncRepository,
      ctx.syncCheckpointRepository,
      ctx.systemMetadataRepository,
      ctx.tagRepository,
      ctx.trashRepository,
      ctx.userRepository,
      ctx.versionRepository,
      ctx.videoStreamRepository,
      ctx.viewRepository,
      ctx.websocketRepository,
      ctx.workflowRepository,
    );

    instance.logger.setContext(BaseService.name);
    forwardHandBuiltDependencies(instance, ctx);

    return instance as InstanceType<T>;
  }

  private get placeLocalizationDeps(): PlaceLocalizationDeps {
    return {
      userRepository: this.userRepository,
      mapRepository: this.mapRepository,
      searchRepository: this.searchRepository,
      logger: this.logger,
      getConfig: (options) => this.getConfig(options),
      getPlaceNameLanguage: (auth) => this.getPlaceNameLanguage(auth),
      getLocalizedPlaceNames: (auth, items) => this.getLocalizedPlaceNames(auth, items),
    };
  }

  private get mlRoutingDeps(): MlRoutingDeps {
    return {
      jobRepository: this.jobRepository,
      userRepository: this.userRepository,
      mlDestinationRepository: this.mlDestinationRepository,
      machineLearningRepository: this.machineLearningRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      databaseRepository: this.databaseRepository,
      notificationRepository: this.notificationRepository,
      logger: this.logger,
      keepsPhotosHome: (ownerId) => this.keepsPhotosHome(ownerId),
      isHomeOnly: (request) => this.isHomeOnly(request),
      selectMlDestination: (request) => this.selectMlDestination(request),
    };
  }

  private get lockedAssetsDeps(): LockedAssetsDeps {
    return {
      assetRepository: this.assetRepository,
      partnerOriginRepository: this.partnerOriginRepository,
      personRepository: this.personRepository,
      jobRepository: this.jobRepository,
      eventRepository: this.eventRepository,
      userRepository: this.userRepository,
      sessionRepository: this.sessionRepository,
      websocketRepository: this.websocketRepository,
      mediaRepository: this.mediaRepository,
      cryptoRepository: this.cryptoRepository,
      storageCore: this.storageCore,
      logger: this.logger,
      getConfig: (options) => this.getConfig(options),
      afterAssetsLocked: (assetIds, sequenced) => this.afterAssetsLocked(assetIds, sequenced),
      notifyAssetsUpdated: (assetIds, ownerId) => this.notifyAssetsUpdated(assetIds, ownerId),
      replaceLockedProfileImages: () => this.replaceLockedProfileImages(),
      getOwnAssetAudience: (ownerId, assets) => this.getOwnAssetAudience(ownerId, assets),
      sendOwnAssetEvent: (audience, event, assetId, ...data) =>
        this.sendOwnAssetEvent(audience, event, assetId, ...data),
    };
  }

  get worker() {
    return this.configRepository.getWorker();
  }

  protected get configRepos() {
    return {
      configRepo: this.configRepository,
      metadataRepo: this.systemMetadataRepository,
      logger: this.logger,
    };
  }

  protected get mailDeps(): MailConnectionDeps {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
      cryptoRepository: this.cryptoRepository,
      emailRepository: this.emailRepository,
      eventRepository: this.eventRepository,
      logger: this.logger,
    };
  }

  protected get setupGate(): SetupGateDeps {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      logger: this.logger,
      userRepository: this.userRepository,
    };
  }

  /** Recounts storage usage for one account or all accounts, including develop artifacts when enabled. */
  protected async syncUsage(id?: string): Promise<void> {
    if (!(await this.assetDevelopRepository.syncUsage(id))) {
      await this.userRepository.syncUsage(id);
    }
  }

  protected async getPublicUrl(server: SystemConfig['server']) {
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    return resolvePublicUrl(
      server,
      { configRepository: this.configRepository, systemMetadataRepository: this.systemMetadataRepository },
      frameleafCloud.remoteAccess,
    );
  }

  getConfig(options: { withCache: boolean }) {
    return getConfig(this.configRepos, options);
  }

  updateConfig(newConfig: SystemConfig, repos = this.configRepos) {
    return updateConfig(repos, newConfig);
  }

  readConfigForUpdate(repos = this.configRepos) {
    return readConfig(repos);
  }

  protected async emitAssetsChanged(assetIds: Iterable<string>): Promise<void> {
    const uniqueIds = [...new Set(assetIds)];
    if (uniqueIds.length > 0) {
      await this.eventRepository.emit('AssetsChanged', { assetIds: uniqueIds });
    }
  }

  /** Applies an atomic configuration mutation under the global settings lock with optional history tracking. */
  updateConfigExclusively(
    /** `tx` is the transaction the settings are saved in; throwing undoes everything written through it. */
    change: (config: SystemConfig, tx?: Transaction<DB>) => void | Promise<void>,
    history?: { source: ConfigHistorySource; auth?: AuthDto; title?: string },
  ) {
    return this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
      const outcome = await withEffectiveConfigWrite(this.configRepos, async (repos, tx) => {
        const oldConfig = await this.readConfigForUpdate(repos);
        const draft = cloneDeep(oldConfig);
        await change(draft, tx);
        const newConfig = await this.updateConfig(draft, repos);
        return { oldConfig, newConfig };
      });

      if (history) {
        await this.recordConfigChange(outcome.oldConfig, outcome.newConfig, history.auth, {
          kind: 'settings',
          source: history.source,
          title: history.title,
        });
      }

      return outcome;
    });
  }

  protected recordConfigChange(
    oldConfig: SystemConfig,
    newConfig: SystemConfig,
    auth: AuthDto | undefined,
    options: { kind: ConfigHistoryKind; title?: string; source?: ConfigHistorySource },
  ) {
    return recordConfigHistory(
      {
        systemMetadataRepository: this.systemMetadataRepository,
        cryptoRepository: this.cryptoRepository,
        logger: this.logger,
      },
      oldConfig,
      newConfig,
      auth?.user,
      options,
    );
  }

  // Place-name localization & location enrichment

  protected getPlaceNameLanguage(auth: AuthDto): Promise<PlaceNameLanguage | undefined> {
    return resolvePlaceNameLanguage({ userRepository: this.userRepository }, auth);
  }

  protected getLocalizedPlaceNames(
    auth: AuthDto,
    items: Array<{ id: string } & EnglishPlaceNames>,
  ): Promise<Map<string, PlaceNamesLocalized>> {
    return resolveLocalizedPlaceNames(this.placeLocalizationDeps, auth, items);
  }

  protected localizeAssetPlaces<T extends Pick<AssetResponseDto, 'id' | 'exifInfo'>>(
    auth: AuthDto,
    assets: T[],
  ): Promise<T[]> {
    return applyLocalizedAssetPlaces(this.placeLocalizationDeps, auth, assets);
  }

  protected localizeMarkerPlaces<
    T extends { id: string; placeNamesLocalized?: PlaceNamesLocalized | null } & EnglishPlaceNames,
  >(auth: AuthDto, markers: T[]): Promise<T[]> {
    return applyLocalizedMarkerPlaces(this.placeLocalizationDeps, auth, markers);
  }

  protected getLocalizedPlaces(
    auth: AuthDto,
    places: Array<Pick<Place, 'id' | 'name' | 'admin1Name' | 'admin1Code' | 'countryCode'>>,
  ): Promise<Map<number, PlaceNamesLocalized>> {
    return resolveLocalizedPlaces(this.placeLocalizationDeps, auth, places);
  }

  protected withLandmarks(data: AssetResponseDto): Promise<AssetResponseDto> {
    return enrichAssetLandmarks(this.placeLocalizationDeps, data);
  }

  protected withNamedPlace(data: AssetResponseDto, viewerId: string | undefined): Promise<AssetResponseDto> {
    return enrichAssetNamedPlace({ mapRepository: this.mapRepository }, data, viewerId);
  }

  // Machine-learning destination routing

  protected selectMlDestination(request: MlSelectionRequest) {
    return resolveMlDestination(this.mlRoutingDeps, request);
  }

  protected isHomeOnly(request: Pick<MlSelectionRequest, 'homeOnly' | 'ownerId'>): Promise<boolean> {
    return shouldKeepMlHomeOnly(this.mlRoutingDeps, request);
  }

  protected keepsPhotosHome(ownerId: string): Promise<boolean> {
    return keepsOwnerPhotosHome({ userRepository: this.userRepository }, ownerId);
  }

  protected selectRoutedMlDestination(routed: Omit<MlSelectionRequest, 'destinationId'>) {
    return resolveRoutedMlDestination(this.mlRoutingDeps, routed);
  }

  protected selectClipTextDestination(request: Omit<MlSelectionRequest, 'destinationId' | 'workload'> = {}) {
    return resolveClipTextDestination(this.mlRoutingDeps, request);
  }

  // Locked asset lifecycle & realtime visibility broadcasts

  protected lockAssetsAs(
    userId: string,
    ids: string[],
    recordEdit: (visibilityIds: string[]) => Promise<void>,
    withLock?: (tx: Transaction<DB>) => Promise<unknown>,
  ): Promise<void> {
    return lockOwnerAssets(this.lockedAssetsDeps, userId, ids, recordEdit, withLock);
  }

  protected afterAssetsLocked(assetIds: string[], sequenced = false): Promise<void> {
    return handleAssetsLocked(this.lockedAssetsDeps, assetIds, sequenced);
  }

  protected queueLockedSeal(assetIds: string[]): Promise<void> {
    return enqueueLockedSeal(
      { assetRepository: this.assetRepository, jobRepository: this.jobRepository, logger: this.logger },
      assetIds,
    );
  }

  protected afterAssetsUnlocked(assetIds: string[], ownerId: string): Promise<void> {
    return handleAssetsUnlocked(
      {
        eventRepository: this.eventRepository,
        userRepository: this.userRepository,
        assetRepository: this.assetRepository,
        jobRepository: this.jobRepository,
      },
      assetIds,
      ownerId,
    );
  }

  protected notifyAssetsUpdated(assetIds: string[], ownerId: string): Promise<void> {
    return broadcastAssetsUpdated(this.lockedAssetsDeps, assetIds, ownerId);
  }

  protected getOwnAssetAudience(
    ownerId: string,
    assets: { id: string; isLocked?: boolean | null; visibility?: string | null }[],
  ): Promise<OwnAssetAudience> {
    return computeOwnAssetAudience(
      {
        userRepository: this.userRepository,
        assetRepository: this.assetRepository,
        sessionRepository: this.sessionRepository,
      },
      ownerId,
      assets,
    );
  }

  protected announceSubAlbumAccess(auth: { user: { id: string } }, changes: SubAlbumAccessChange[]): Promise<void> {
    return broadcastSubAlbumAccess(
      { websocketRepository: this.websocketRepository, eventRepository: this.eventRepository },
      auth,
      changes,
    );
  }

  protected sendOwnAssetEvent<T extends OwnAssetEvent>(
    audience: OwnAssetAudience,
    event: T,
    assetId: string,
    ...data: ClientEventMap[T]
  ): void {
    dispatchOwnAssetEvent({ websocketRepository: this.websocketRepository }, audience, event, assetId, ...data);
  }

  protected replaceLockedProfileImages(): Promise<void> {
    return refreshLockedProfileImages(this.lockedAssetsDeps);
  }

  // Audit, account activity, and shared-link tracking

  protected recordAdminEvents(events: Insertable<AdminAuditEventTable>[]): Promise<void> {
    return writeAdminAuditEvents({ adminAuditRepository: this.adminAuditRepository, logger: this.logger }, events);
  }

  protected recordAccountEvent(event: AccountEventInsert): Promise<void> {
    return writeAccountActivityEvent(
      { accountEventRepository: this.accountEventRepository, logger: this.logger },
      event,
    );
  }

  /** The partner albums this account turned off (`albums.showPartnerAlbums`): in no list of its albums. */
  protected async hiddenPartnerAlbumIds(ownerId: string): Promise<string[]> {
    return getPreferences(await this.userRepository.getMetadata(ownerId)).albums.showPartnerAlbums
      ? []
      : this.partnerOriginRepository.getPartnerAlbumIds(ownerId);
  }

  protected recordSharedLinkActivity(
    auth: AuthDto,
    kind: 'view' | 'download',
    visitor: SharedLinkVisitor = {},
  ): Promise<void> {
    return trackSharedLinkActivity(
      {
        sessionRepository: this.sessionRepository,
        cryptoRepository: this.cryptoRepository,
        sharedLinkRepository: this.sharedLinkRepository,
        logger: this.logger,
      },
      auth,
      kind,
      visitor,
    );
  }

  protected withMlPreview<T>(
    assetId: string,
    storedPreviewPath: string | null | undefined,
    fn: (previewPath: string, ephemeral: boolean) => Promise<T>,
  ): Promise<MlPreviewResult<T>> {
    return withMlPreview(
      {
        assetRepository: this.assetRepository,
        mediaRepository: this.mediaRepository,
        getConfig: (options) => this.getConfig(options),
        logger: this.logger,
      },
      assetId,
      storedPreviewPath,
      fn,
    );
  }

  // Access control & account provisioning

  requireAccess(request: AccessRequest) {
    return requireAccess(this.accessRepository, request);
  }

  checkAccess(request: AccessRequest) {
    return checkAccess(this.accessRepository, request);
  }

  isServerOwner(auth: AuthDto): Promise<boolean> {
    return isServerOwner(this.userRepository, auth);
  }

  requireServerOwner(auth: AuthDto): Promise<void> {
    return requireServerOwner(this.userRepository, auth);
  }

  isSetupAvailable(): Promise<boolean> {
    return checkSetupAvailable({ configRepository: this.configRepository, userRepository: this.userRepository });
  }

  requireSetupAvailable(): Promise<void> {
    return assertSetupAvailable(() => this.isSetupAvailable());
  }

  createUser(dto: Omit<Insertable<UserTable>, 'clusterGroupId'>): Promise<UserAdmin> {
    return provisionUserAccount(
      {
        userRepository: this.userRepository,
        cryptoRepository: this.cryptoRepository,
        clusterGroupRepository: this.clusterGroupRepository,
        eventRepository: this.eventRepository,
        logger: this.logger,
      },
      dto,
    );
  }
}
