import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { PROPERTY_DEPS_METADATA } from '@nestjs/common/constants.js';
import { Insertable, Transaction } from 'kysely';
import { cloneDeep } from 'lodash-es';
import sanitize from 'sanitize-filename';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ModelPayload } from 'src/repositories/machine-learning.repository.js';
import type { DB } from 'src/schema/index.js';
import type { ClassConstructor, JobItem } from 'src/types.js';
import type { SubAlbumAccessChange } from 'src/utils/album-subtree.js';
import type { DesktopModelProfile } from 'src/utils/desktop-model-catalogue.js';
import type { SetupGateDeps } from 'src/utils/frameleaf-setup-gate.js';
import type { MailConnectionDeps } from 'src/utils/mail-connection.js';
import type { EnglishPlaceNames, PlaceNameLanguage, PlaceNamesLocalized } from 'src/utils/place-names.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { Place, UserAdmin } from 'src/database.js';
import { AssetResponseDto, mapAsset } from 'src/dtos/asset-response.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import {
  AssetLockReason,
  DatabaseLock,
  JobName,
  LibraryScope,
  MlProcessingSource,
  MlWorkload,
  NotificationLevel,
  NotificationType,
  SystemMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AccountEventInsert, AccountEventRepository } from 'src/repositories/account-event.repository.js';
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
import { AssetOriginField, PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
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
import { type ClientEventMap, WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { AdminAuditEventTable } from 'src/schema/tables/admin-audit-event.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { AccessRequest, checkAccess, requireAccess } from 'src/utils/access.js';
import { ConfigHistoryKind, ConfigHistorySource, recordConfigHistory } from 'src/utils/config-history.js';
import { getConfig, readConfig, updateConfig, withEffectiveConfigWrite } from 'src/utils/config.js';
import { queueReleasedPersonThumbnails } from 'src/utils/cover-references.js';
import {
  DEFAULT_DESKTOP_AFFINITY_CONFIG,
  DESKTOP_AFFINITY_METADATA_KEY,
  DesktopAffinityConfigSchema,
  normalizeDesktopWorkloadKey,
} from 'src/utils/desktop-gpu-policy.js';
import { hasHiddenContentFilter } from 'src/utils/hidden-content.js';
import { queueLockedSealFor } from 'src/utils/locked-seal-queue.js';
import { isLockedRow } from 'src/utils/locked.js';
import {
  MlDestinationNotFoundError,
  MlDestinationRefusedError,
  MlSelectionRequest,
  clipTextDestinationId,
  homeMlDestinationId,
  isCloudDestination,
  routedMlDestinationId,
  selectMlDestination,
} from 'src/utils/ml-destination.js';
import { namedPlaceAt } from 'src/utils/named-place.js';
import { notificationLocaleOf } from 'src/utils/notification-locale.js';
import { englishCountryName, localizePlaceNames, placeNameLanguageOf } from 'src/utils/place-names.js';
import { getPreferences } from 'src/utils/preferences.js';
import { replaceLockedProfileImages } from 'src/utils/profile-image.js';
import { resolvePublicUrl } from 'src/utils/public-url.js';
import { isServerOwner, requireServerOwner } from 'src/utils/server-owner.js';
import { type SharedLinkVisitor, sharedLinkVisits } from 'src/utils/shared-link-activity.js';
import { usernameProblem } from 'src/validation.js';

/**
 * FL-456: an admission that says this place cannot take the job now (refused, gone, or the Frameleaf
 * Desktop helpers cannot take it yet), so the next place in the processing order may.
 */
/** FL-1767: the websocket events that carry one of the account's own assets in full. */
type OwnAssetEvent =
  'on_asset_update' | 'LibraryAssetUpdateV1' | 'on_upload_success' | 'AssetUploadReadyV2' | 'AssetEditReadyV2';
/** FL-1767: which of an account's own assets only its unlocked sessions may see, and which sessions those are. */
export type OwnAssetAudience = { ownerId: string; withheld: Set<string>; elevatedSessionIds: string[] };

/** Tell administrators again about a computer that is still away after this long. */
const COMPUTER_AWAY_NOTICE_MS = 12 * 3_600_000;
const isPlaceUnavailable = (error: unknown) =>
  error instanceof MlDestinationRefusedError ||
  error instanceof MlDestinationNotFoundError ||
  error instanceof JobDependencyUnavailable;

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

/**
 * FL-1347: the property-injected dependencies a service built with `BaseService.create` takes from the service that
 * builds it. Only these are copied: an optional one left out of this list (the viewer's file problem flag) stays
 * absent on a hand-built service, whatever its builder holds.
 */
export const HAND_BUILT_DEPENDENCIES: readonly unknown[] = [LockedEncryptionService];

/** The dependencies Nest sets on a service's properties (`@Inject` on a property), with the token of each. */
const propertyDependencies = (Service: object): Array<{ key: string; type: unknown }> =>
  // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
  Reflect.getMetadata(PROPERTY_DEPS_METADATA, Service) ?? [];

/** FL-987: how many items one place-name lookup names at a time. */
const PLACE_NAME_LOOKUP_SLICE = 5000;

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

  static create<T extends ClassConstructor<typeof BaseService>>(Service: T, ctx: BaseService) {
    const service = new Service(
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

    service.logger.setContext(BaseService.name);

    // FL-1347: Nest also sets a service's property-injected dependencies (Locked encryption, FL-721). One built here
    // gets each named in HAND_BUILT_DEPENDENCIES from the service that builds it, which Nest gave the same instance.
    const held = propertyDependencies(ctx.constructor);
    for (const { key, type } of propertyDependencies(Service)) {
      if (!HAND_BUILT_DEPENDENCIES.includes(type)) {
        continue;
      }
      const from = held.find((dependency) => dependency.type === type);
      const value = from && (ctx as unknown as Record<string, unknown>)[from.key];
      if (value !== undefined) {
        Object.assign(service, { [key]: value });
      }
    }

    return service as InstanceType<T>;
  }

  /**
   * FL-304: recount storage usage (of one user, or of all). Develop artifacts are charged to their
   * owner, so the recount includes them wherever the fork schema can be used; elsewhere it is the
   * official recount of the photos alone.
   */
  protected async syncUsage(id?: string) {
    if (!(await this.assetDevelopRepository.syncUsage(id))) {
      await this.userRepository.syncUsage(id);
    }
  }

  /**
   * FL-987: the language place names are shown in for this request, or undefined for English. It is the
   * account's saved language (the one its emails and notifications use, with a device's own choice first);
   * a shared link has no account behind its viewer, so its place names stay in English.
   */
  protected async getPlaceNameLanguage(auth: AuthDto): Promise<PlaceNameLanguage | undefined> {
    if (auth.sharedLink || !auth.user?.id) {
      return;
    }
    const metadata = (await this.userRepository.getMetadata(auth.user.id)) ?? [];
    return placeNameLanguageOf(notificationLocaleOf(getPreferences(metadata), auth.session?.id));
  }

  /**
   * FL-987: the translated place names of items, by item id, for the items whose stored English names have a
   * translation in the viewer's language. `items` carry the English names exactly as the response shows
   * them, so a name the viewer may not see (or one edited since the item was linked) is never translated.
   * Any failure leaves the map empty: the English names in the response are always enough.
   */
  protected async getLocalizedPlaceNames(
    auth: AuthDto,
    items: Array<{ id: string } & EnglishPlaceNames>,
  ): Promise<Map<string, PlaceNamesLocalized>> {
    const localized = new Map<string, PlaceNamesLocalized>();
    try {
      const named = items.filter(({ city, state, country }) => city || state || country);
      const lang = named.length > 0 ? await this.getPlaceNameLanguage(auth) : undefined;
      if (!lang) {
        return localized;
      }
      const { countries } = await this.mapRepository.getGeonameIds();
      for (let index = 0; index < named.length; index += PLACE_NAME_LOOKUP_SLICE) {
        const slice = named.slice(index, index + PLACE_NAME_LOOKUP_SLICE);
        const links = await this.mapRepository.getAssetGeonames(slice.map(({ id }) => id));
        const geonameIds = new Set<number>();
        for (const { cityGeonameId, admin1GeonameId, countryCode } of links) {
          for (const id of [cityGeonameId, admin1GeonameId, countryCode && countries.get(countryCode)]) {
            if (id) {
              geonameIds.add(id);
            }
          }
        }
        if (geonameIds.size === 0) {
          continue;
        }
        const names = new Map(
          (await this.mapRepository.getPlaceNames(lang, [...geonameIds])).map(({ geonameId, name }) => [
            geonameId,
            name,
          ]),
        );
        const linkOf = new Map(links.map((link) => [link.assetId, link]));
        for (const item of slice) {
          const places = localizePlaceNames(lang, item, linkOf.get(item.id), names, countries);
          if (places) {
            localized.set(item.id, places);
          }
        }
      }
    } catch (error) {
      this.logger.warn(`Place names stay in English for this response: ${error}`);
      localized.clear();
    }
    return localized;
  }

  /** FL-987: fills `exifInfo.placeNamesLocalized` on asset responses, in place. Resolves to the same array. */
  protected async localizeAssetPlaces<T extends Pick<AssetResponseDto, 'id' | 'exifInfo'>>(
    auth: AuthDto,
    assets: T[],
  ): Promise<T[]> {
    const located = assets.filter(({ exifInfo }) => exifInfo?.city || exifInfo?.state || exifInfo?.country);
    if (located.length === 0) {
      return assets;
    }
    const localized = await this.getLocalizedPlaceNames(
      auth,
      located.map(({ id, exifInfo }) => ({
        id,
        city: exifInfo!.city,
        state: exifInfo!.state,
        country: exifInfo!.country,
      })),
    );
    for (const asset of located) {
      asset.exifInfo!.placeNamesLocalized = localized.get(asset.id) ?? null;
    }
    return assets;
  }

  /**
   * FL-987: sets `placeNamesLocalized` on the map markers and clusters that have translated names, in place.
   * The others are left as they were, so a map of many thousands of markers carries nothing extra.
   * Resolves to the same array.
   */
  protected async localizeMarkerPlaces<
    T extends { id: string; placeNamesLocalized?: PlaceNamesLocalized | null } & EnglishPlaceNames,
  >(auth: AuthDto, markers: T[]): Promise<T[]> {
    const localized = await this.getLocalizedPlaceNames(auth, markers);
    for (const marker of localized.size > 0 ? markers : []) {
      const places = localized.get(marker.id);
      if (places) {
        marker.placeNamesLocalized = places;
      }
    }
    return markers;
  }

  /**
   * FL-987: the translated names of places from `geodata_places` (the place search), by place id: the place
   * as `city`, with its region and its country.
   */
  protected async getLocalizedPlaces(
    auth: AuthDto,
    places: Array<Pick<Place, 'id' | 'name' | 'admin1Name' | 'admin1Code' | 'countryCode'>>,
  ): Promise<Map<number, PlaceNamesLocalized>> {
    const localized = new Map<number, PlaceNamesLocalized>();
    try {
      const lang = places.length > 0 ? await this.getPlaceNameLanguage(auth) : undefined;
      if (!lang) {
        return localized;
      }
      const { admin1, countries } = await this.mapRepository.getGeonameIds();
      const linked = places.map((place) => ({
        place,
        link: {
          cityGeonameId: place.id,
          admin1GeonameId: admin1.get(`${place.countryCode}.${place.admin1Code}`) ?? null,
          countryCode: place.countryCode,
          cityName: place.name,
          admin1Name: place.admin1Name,
        },
      }));
      const geonameIds = linked.flatMap(({ link }) =>
        [link.cityGeonameId, link.admin1GeonameId, countries.get(link.countryCode)].filter((id) => !!id),
      ) as number[];
      const names = new Map(
        (await this.mapRepository.getPlaceNames(lang, [...new Set(geonameIds)])).map(({ geonameId, name }) => [
          geonameId,
          name,
        ]),
      );
      for (const { place, link } of linked) {
        const stored = { city: place.name, state: place.admin1Name, country: englishCountryName(place.countryCode) };
        const translated = localizePlaceNames(lang, stored, link, names, countries);
        if (translated) {
          localized.set(place.id, translated);
        }
      }
    } catch (error) {
      this.logger.warn(`Place names stay in English for this response: ${error}`);
      localized.clear();
    }
    return localized;
  }

  /** FL-190: this server's public address for links it sends, or `undefined` (see `resolvePublicUrl`). */
  protected async getPublicUrl(server: SystemConfig['server']) {
    // FL-165: "Use my domain" publishes the verified custom hostname in links too
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    return resolvePublicUrl(
      server,
      { configRepository: this.configRepository, systemMetadataRepository: this.systemMetadataRepository },
      frameleafCloud.remoteAccess,
    );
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

  /** FL-379: what sending through a connected Gmail or Microsoft account needs (`utils/mail-connection.ts`). */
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

  getConfig(options: { withCache: boolean }) {
    return getConfig(this.configRepos, options);
  }

  updateConfig(newConfig: SystemConfig, repos = this.configRepos) {
    return updateConfig(repos, newConfig);
  }

  /** FL-66: the saved configuration straight from storage, for revision checks and updates. */
  readConfigForUpdate(repos = this.configRepos) {
    return readConfig(repos);
  }

  /** One AssetsChanged for a bulk change; nothing when no item changed, as when it was sent per item. */
  protected async emitAssetsChanged(assetIds: Iterable<string>) {
    const unique = [...new Set(assetIds)];
    if (unique.length > 0) {
      await this.eventRepository.emit('AssetsChanged', { assetIds: unique });
    }
  }

  /**
   * FL-66: change the saved system configuration as one step. It holds the settings lock that
   * every administrator save holds, and starts from the configuration read straight from storage
   * under it, so neither this change nor an administrator's save can overwrite the other.
   */
  updateConfigExclusively(
    change: (config: SystemConfig) => void,
    history?: { source: ConfigHistorySource; auth?: AuthDto; title?: string },
  ) {
    return this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
      const result = await withEffectiveConfigWrite(this.configRepos, async (repos) => {
        const oldConfig = await this.readConfigForUpdate(repos);
        const next = cloneDeep(oldConfig);
        change(next);
        const newConfig = await this.updateConfig(next, repos);
        return { oldConfig, newConfig };
      });
      // Best-effort history remains outside the config transaction, under existing outer serialization.
      if (history)
        await this.recordConfigChange(result.oldConfig, result.newConfig, history.auth, {
          kind: 'settings',
          source: history.source,
          title: history.title,
        });
      return result;
    });
  }

  /** FL-66: add a saved change to the settings change history (see `recordConfigHistory`). */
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

  /**
   * Admit one machine-learning request against the destination the caller names (FL-110).
   * Refuses when the destination is missing, disabled, unconsented, over budget, unhealthy or
   * does not serve the workload; never substitutes another destination.
   */
  protected async selectMlDestination(request: MlSelectionRequest) {
    const homeOnly = await this.isHomeOnly(request);
    let destinationId = await this.jobRepository.pinDestination(request.workload, request.destinationId);
    if (homeOnly && destinationId !== request.destinationId && (await this.isCloudDestinationId(destinationId))) {
      // FL-1484: a job pinned to Frameleaf Cloud before its owner kept their photos home runs at home instead
      destinationId = request.destinationId;
    }
    return this.admitMlDestination({ ...request, destinationId, homeOnly });
  }

  /**
   * FL-1484: whether a request must stay on this network: search text and other home-only work, or work on
   * the photo of someone who keeps their photos at home (Your preferences › Where your photos are processed).
   */
  protected async isHomeOnly(request: Pick<MlSelectionRequest, 'homeOnly' | 'ownerId'>): Promise<boolean> {
    if (request.homeOnly) {
      return true;
    }
    return !!request.ownerId && (await this.keepsPhotosHome(request.ownerId));
  }

  /** FL-1484: this person keeps AI work on their photos at home, never on Frameleaf Cloud. */
  protected async keepsPhotosHome(ownerId: string): Promise<boolean> {
    return (await this.userRepository.getCloudProcessingOptOuts([ownerId])).has(ownerId);
  }

  private admitMlDestination(request: MlSelectionRequest) {
    return selectMlDestination(
      {
        mlDestinationRepository: this.mlDestinationRepository,
        machineLearningRepository: this.machineLearningRepository,
        selectBackgroundPool: (selection, options) =>
          request.guestFace && request.ownerId
            ? this.machineLearningRepository.selectGuestFacePool(selection, request.ownerId, options?.requireReady)
            : this.machineLearningRepository.selectBackgroundPool(selection, request.jobId, options?.requireReady, {
                ownerId: request.ownerId,
                sourceAssetId: request.sourceAssetId,
              }),
      },
      request,
    );
  }

  /**
   * Admit a library workload where its processing order sends it (FL-456): each place in the order is
   * tried, live, until one admits the job. A job that already ran somewhere keeps that place. When no
   * place can take it, the job waits on the first one (its refusal, and the wait it implies, are the first
   * place's). Work never goes to a place outside the order; a workload whose order names nowhere is
   * refused, not sent anywhere.
   */
  protected async selectRoutedMlDestination(routed: Omit<MlSelectionRequest, 'destinationId'>) {
    // FL-1484: the photo's owner keeps their photos at home, so Frameleaf Cloud is skipped in the order
    const homeOnly = await this.isHomeOnly(routed);
    const request = { ...routed, homeOnly };
    const pinned = await this.jobRepository.pinnedDestination(request.workload);
    if (pinned && (await this.isCloudDestinationId(pinned)) && !homeOnly) {
      // Work already sent to Frameleaf Cloud goes back to the same place: its job there is the one to resume.
      return this.selectMlDestination({ ...request, destinationId: pinned });
    }
    const rawAffinity = await this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
    const affinityParsed = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
    const affinityKey = normalizeDesktopWorkloadKey(request.workload);
    const affinityMode =
      affinityKey && affinityParsed.success ? affinityParsed.data.workloads?.[affinityKey] : undefined;
    const ordered = ((await this.mlDestinationRepository.resolveRoute(request.workload)) ?? []).filter((candidate) => {
      if (homeOnly && candidate.source === MlProcessingSource.Cloud) return false;
      if (affinityMode === 'server-only' && candidate.source === MlProcessingSource.Desktops) return false;
      if (affinityMode === 'desktop-gpu-only-wait' && candidate.source !== MlProcessingSource.Desktops) return false;
      return true;
    });
    // A retry walks the order as it is now, like a first run, starting with the place it ran on before (that
    // destination itself and the desktops standing in for it, whichever of them the order still names). A
    // place that has left the order is not asked again. With nothing else in the order, the job waits.
    const candidates = pinned
      ? [
          ...ordered.filter((candidate) => candidate.destinationId === pinned),
          ...ordered.filter((candidate) => candidate.destinationId !== pinned),
        ]
      : ordered;
    // A job that already has a place recorded is admitted where the order says, not back at that record.
    const admit = (admission: MlSelectionRequest) =>
      pinned ? this.admitMlDestination(admission) : this.selectMlDestination(admission);
    const available = candidates.filter((candidate) => candidate.available);
    if (available.length === 0) {
      if (affinityMode !== 'desktop-gpu-only-wait' && candidates[0]?.source === MlProcessingSource.Desktops) {
        const storedUnavailable = await this.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
        if (
          storedUnavailable?.whenUnavailable === 'fallback' ||
          affinityMode === 'prefer-desktop-with-server-fallback'
        ) {
          try {
            const localId = await homeMlDestinationId(this.mlDestinationRepository, request.workload);
            return await admit({ ...request, destinationId: localId, desktopPool: 'skip' });
          } catch {
            // Fall through to normal unavailable wait/notification if local server also cannot take it.
          }
        }
      }
      const destinationId =
        candidates[0]?.destinationId ??
        (homeOnly
          ? await homeMlDestinationId(this.mlDestinationRepository, request.workload)
          : await routedMlDestinationId(this.mlDestinationRepository, request.workload));
      // The job waits on the first place in its order, and only there: when that place is the desktops, the
      // destination they stand in for is not asked to do the work itself.
      const [first] = candidates;
      const desktopPool = first ? (first.desktopPool ? ('only' as const) : ('skip' as const)) : undefined;
      try {
        return await admit({ ...request, destinationId, ...(desktopPool && { desktopPool }) });
      } catch (error) {
        throw await this.computerAway(error, candidates[0]?.source);
      }
    }

    // A refusal notes the wait it implies on the running job; only the one the job ends on may stay.
    const context = queueExecution.getStore();
    const before = context?.dependencyReason;
    let first: { error: unknown; reason: typeof before } | undefined;
    for (const candidate of available) {
      try {
        const selection = await this.admitMlDestination({
          ...request,
          destinationId: candidate.destinationId,
          desktopPool: candidate.desktopPool ? 'only' : 'skip',
        });
        if (context) {
          context.dependencyReason = before;
        }
        await this.jobRepository.pinDestination(request.workload, selection.destinationId);
        return selection;
      } catch (error) {
        if (!isPlaceUnavailable(error)) {
          throw error;
        }
        first ??= { error, reason: context?.dependencyReason };
        if (context) {
          context.dependencyReason = before;
        }
      }
    }
    if (context) {
      context.dependencyReason = first!.reason;
    }
    if (affinityMode !== 'desktop-gpu-only-wait' && available[0]?.source === MlProcessingSource.Desktops) {
      const storedUnavailable = await this.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
      if (storedUnavailable?.whenUnavailable === 'fallback' || affinityMode === 'prefer-desktop-with-server-fallback') {
        try {
          const localId = await homeMlDestinationId(this.mlDestinationRepository, request.workload);
          const fallbackSelection = await admit({ ...request, destinationId: localId, desktopPool: 'skip' });
          if (context) {
            context.dependencyReason = before;
          }
          return fallbackSelection;
        } catch {
          // Fall through to computerAway if local fallback also fails.
        }
      }
    }
    throw await this.computerAway(first!.error, available[0]?.source);
  }

  private async isCloudDestinationId(destinationId: string): Promise<boolean> {
    const destination = await this.mlDestinationRepository.getById(destinationId);
    return !!destination && isCloudDestination(destination.kind);
  }

  /**
   * No place could take routed work and the first one tried is a computer at home (approved design,
   * 2026-11-04): administrators are told, once per computer while it stays away, and with "Stop" the job
   * fails instead of waiting, so it can be retried elsewhere. Any other refusal comes back unchanged.
   */
  private async computerAway(error: unknown, source: MlProcessingSource | undefined) {
    if (
      source !== MlProcessingSource.Desktops ||
      !(error instanceof MlDestinationRefusedError) ||
      !error.destinationId
    ) {
      return error;
    }
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
    const whenUnavailable = stored?.whenUnavailable ?? 'wait';
    const destination = await this.mlDestinationRepository.getById(error.destinationId);
    const name = destination?.name ?? 'A computer at home';
    const destinationId = error.destinationId;
    const alreadyTold = (state: typeof stored) => {
      const told = state?.notified?.[destinationId];
      return !!told && Date.now() - Date.parse(told) <= COMPUTER_AWAY_NOTICE_MS;
    };
    try {
      // Once told, the rest of its jobs need no lock (FL-2202). Read, check and record under the settings lock, so jobs
      // failing together tell administrators once and a "when a computer is away" change saved meanwhile
      // (setProcessingOrder) is kept.
      const tell =
        !alreadyTold(stored) &&
        (await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
          const current = await this.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
          if (alreadyTold(current)) {
            return false;
          }
          await this.systemMetadataRepository.set(SystemMetadataKey.MlUnavailableBehaviour, {
            whenUnavailable: current?.whenUnavailable ?? 'wait',
            notified: { ...current?.notified, [destinationId]: new Date().toISOString() },
          });
          return true;
        }));
      if (tell) {
        const admins = (await this.userRepository.getList()).filter((user) => user.isAdmin && !user.deletedAt);
        for (const admin of admins) {
          await this.notificationRepository.create({
            userId: admin.id,
            type: NotificationType.Custom,
            level: NotificationLevel.Warning,
            title: `${name} isn’t answering`,
            description:
              whenUnavailable === 'stop'
                ? 'Work sent to it has stopped. Choose another place for it in Computers, then retry it.'
                : 'Work sent to it waits, and starts when it is back.',
            data: JSON.stringify({ link: '/user-settings?area=processing&section=computers' }),
          });
        }
      }
    } catch (notifyError) {
      this.logger.warn(`Could not tell administrators that ${name} isn't answering: ${notifyError}`);
    }
    if (whenUnavailable === 'stop') {
      const context = queueExecution.getStore();
      if (context) {
        context.dependencyReason = undefined;
      }
      return new Error(`${name} isn’t answering; its work stops until it is sent elsewhere`);
    }
    return error;
  }

  /**
   * FL-455 + Desktop GPU v3: admit a CLIP text query (search, smart albums, tags). Search text always stays
   * on this network, tries qualified Desktop helpers with tight SLA (`liveClipTextFallbackMs`), and falls
   * back immediately to this server's local CLIP endpoint when Desktop is asleep or slow.
   */
  protected async selectClipTextDestination(request: Omit<MlSelectionRequest, 'destinationId' | 'workload'> = {}) {
    const destinationId = await clipTextDestinationId(this.mlDestinationRepository);
    const selection = await this.selectMlDestination({
      ...request,
      workload: MlWorkload.Clip,
      destinationId,
      homeOnly: true,
    });
    if (!selection.desktopClip) {
      return selection;
    }
    const rawAffinity = await this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
    const affinity = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
    const affinityMode = affinity.success ? affinity.data.workloads?.clip : undefined;
    const slaMs = affinity.success ? affinity.data.liveClipTextFallbackMs : 2000;
    if (affinityMode === 'server-only') {
      return this.admitMlDestination({
        ...request,
        workload: MlWorkload.Clip,
        destinationId,
        homeOnly: true,
        desktopPool: 'skip',
      });
    }
    const localFallback = () =>
      this.admitMlDestination({
        ...request,
        workload: MlWorkload.Clip,
        destinationId,
        homeOnly: true,
        desktopPool: 'skip',
      });
    const desktopClip = selection.desktopClip;
    return Object.freeze({
      ...selection,
      desktopClip: async (payload: ModelPayload, profile: DesktopModelProfile) => {
        const timer = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('desktop_clip_text_sla_exceeded')), slaMs),
        );
        try {
          return await Promise.race([desktopClip(payload, profile), timer]);
        } catch {
          const fallbackSelection = await localFallback();
          if (fallbackSelection.desktopClip) {
            return fallbackSelection.desktopClip(payload, profile);
          }
          if ('text' in payload) {
            return this.machineLearningRepository.encodeText(fallbackSelection, payload.text, {
              modelName: profile.modelName,
            });
          }
          throw new Error('desktop_clip_text_sla_exceeded');
        }
      },
    });
  }

  /**
   * Lock (FL-34): `userId`'s own lock on `ids`, recorded as `marked`, with their stacks and live photos.
   * `recordEdit` gets the ids whose visibility changed, for the caller's `recordAssetEdit` (FL-326); it runs
   * right after the lock commits; it and the post-lock follow-up each run even if the other fails.
   * The caller has checked that `userId` may update `ids`; `withLock` writes in the lock's own transaction.
   */
  protected async lockAssetsAs(
    userId: string,
    ids: string[],
    recordEdit: (visibilityIds: string[]) => Promise<void>,
    withLock?: (tx: Transaction<DB>) => Promise<unknown>,
  ): Promise<void> {
    const originIds = await this.assetRepository.findLockGroupIds(ids);
    const admitted = new Set(originIds);
    const { locked, visibilityIds } = await this.partnerOriginRepository.withOriginEdit(
      'asset',
      originIds,
      [],
      async (tx) => {
        const locked = await this.assetRepository.lock(ids, AssetLockReason.Marked, userId);
        const visibilityIds = await this.assetRepository.findLockGroupIds(ids);
        if (visibilityIds.some((id) => !admitted.has(id)))
          throw new ConflictException('Lock group changed; retry the update');
        await this.partnerOriginRepository.markOverridden(
          'asset',
          visibilityIds,
          [AssetOriginField.Visibility],
          userId,
        );
        if (tx) await withLock?.(tx);
        return { locked, visibilityIds };
      },
    );
    // Both run whatever the other does: the lock is committed, and each has work nothing else retries.
    let failure: unknown;
    try {
      await recordEdit(visibilityIds);
    } catch (error) {
      failure = error;
    }
    if (locked.length > 0) {
      try {
        await this.afterAssetsLocked(locked);
        await this.notifyAssetsUpdated(locked, userId);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  /**
   * Once a move of `assetIds` into the Locked folder is committed (FL-53): the people whose featured
   * face was on them, or on another photo of their stacks, get a thumbnail from the face that replaced
   * it, and profile pictures copied from a photo now Locked are replaced.
   */
  protected async afterAssetsLocked(assetIds: string[], sequenced = false): Promise<void> {
    await queueReleasedPersonThumbnails({ person: this.personRepository, job: this.jobRepository }, assetIds);
    await this.replaceLockedProfileImages();
    // FL-721 (spec §7.2): an item that joined an encrypted set is sealed (public key only)
    const sealed = (await this.assetRepository.getLockedEncryptionItems(assetIds)).filter(({ pending }) => !pending);
    if (sealed.length > 0) {
      await this.jobRepository.queueAll(sealed.map(({ id }) => ({ name: JobName.LockedSeal, data: { id } })));
    }
    // FL-90: Studio previews of the newly Locked sources stop now rather than at their next read.
    if (!sequenced) await this.eventRepository.emit('AssetLocked', { assetIds });
  }

  /**
   * FL-721 (spec §7.2): a job wrote new or derived files (thumbnails, encodes, edits, sidecars, develop
   * or Studio results, restorations, moment frames) for `assetIds`; those in an encrypted set (the same
   * test as `LockedFileRepository.encryptedSetOwner`: Locked, not pending, encryptable) are sealed
   * again. A failure to queue never fails the job that wrote the files: the hourly sweep seals them.
   */
  protected async queueLockedSeal(assetIds: string[]): Promise<void> {
    await queueLockedSealFor({ asset: this.assetRepository, job: this.jobRepository, logger: this.logger }, assetIds);
  }

  /**
   * FL-721 (spec §7.3): once an unlock of `assetIds` committed. Items whose files are encrypted were
   * only marked `pendingUnlockAt` (as were Studio results they kept locked); a sweep of each owner
   * queues their unseals, which remove the locks once the files are plain.
   */
  protected async afterAssetsUnlocked(assetIds: string[], ownerId: string): Promise<void> {
    await this.eventRepository.emit('HouseholdFeedAssets', { assetIds });
    await this.queueGuardianCopies(assetIds, ownerId);
    const owners = new Set(
      (await this.assetRepository.getLockedEncryptionItems(assetIds))
        .filter(({ pending }) => pending)
        .map(({ ownerId }) => ownerId),
    );
    for (const userId of owners) {
      await this.jobRepository.queue({ name: JobName.LockedSweep, data: { userId } });
    }
  }

  /**
   * FL-2023: a child's guardians get no copy of a Locked item, so once the child unlocks it, send it to them now
   * (the copy's own guards still skip one they already have or deleted).
   * ponytail: an item unhidden by a change to the child's Locked rules is not re-sent; add it if that matters.
   */
  private async queueGuardianCopies(assetIds: string[], ownerId: string): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    // every unlock is of the person's own items
    const jobs: JobItem[] = ((await this.userRepository.getGuardianIds(ownerId)) ?? []).flatMap((targetOwnerId) =>
      assetIds.map((sourceAssetId) => ({
        name: JobName.PartnerCopyAsset as const,
        data: { sourceAssetId, targetOwnerId, partnerSharedById: ownerId },
      })),
    );
    if (jobs.length > 0) {
      await this.jobRepository.queueAll(jobs);
    }
  }

  /**
   * Pushes the current state of `assetIds` to `ownerId`'s other open sessions over the websocket
   * (`on_asset_update`). Used so a move into or out of the Locked folder — including the rest of a
   * stack a direct move carries along (FL-53, `locked-stacks.ts`) — is reflected in every open web
   * client at once, not only in the tab that made the change and not only for the asset named directly.
   */
  protected async notifyAssetsUpdated(assetIds: string[], ownerId: string): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }

    const assets = (await this.assetRepository.getByIdsWithAllRelationsButStacks(assetIds, ownerId)) ?? [];
    const audience = await this.getOwnAssetAudience(ownerId, assets);
    for (const asset of assets) {
      this.sendOwnAssetEvent(
        audience,
        asset.libraryScope === LibraryScope.Design ? 'LibraryAssetUpdateV1' : 'on_asset_update',
        asset.id,
        // ponytail: no landmarks here, a Locked move never changes where an item was taken and the
        // viewer closes on it anyway; add `withLandmarks` if an unlock ever keeps the viewer open
        mapAsset(asset, { auth: { user: { id: ownerId } } as AuthDto }),
      );
    }
  }

  /**
   * FL-1767: who among `ownerId`'s open sessions may see each of `assets` in full. A Locked item, or one
   * its owner's Locked rules (people, pets, tags) hide, is seen only by an unlocked (elevated) session,
   * as every read shows it (owner decision, September 27, 2026); the account's other sockets (its
   * ordinary sessions, API keys) learn its id only. Read once for a batch.
   */
  protected async getOwnAssetAudience(
    ownerId: string,
    assets: { id: string; isLocked?: boolean | null; visibility?: string | null }[],
  ): Promise<OwnAssetAudience> {
    const withheld = new Set(assets.filter((asset) => isLockedRow(asset)).map(({ id }) => id));
    const others = assets.filter(({ id }) => !withheld.has(id)).map(({ id }) => id);
    if (others.length > 0) {
      const { suppression } = getPreferences((await this.userRepository.getMetadata(ownerId)) ?? []).privacy;
      const hiddenContent = {
        userId: ownerId,
        includeNsfw: false,
        tagIds: suppression.tagIds,
        personIds: suppression.personIds,
        petIds: suppression.petIds,
        scope: suppression.scope,
      };
      if (hasHiddenContentFilter(hiddenContent)) {
        const hidden = await this.assetRepository.getHiddenContentAssetIds(others, { hiddenContent });
        for (const id of hidden ?? []) {
          withheld.add(id);
        }
      }
    }
    const elevatedSessionIds = withheld.size > 0 ? ((await this.sessionRepository.getElevatedIds(ownerId)) ?? []) : [];
    return { ownerId, withheld, elevatedSessionIds };
  }

  /**
   * FL-2068, FL-2070: somebody's access to these albums followed a share of an album above or a shared space. Tells
   * the open pages of that person and of whoever did it.
   */
  protected async announceSubAlbumAccess(auth: { user: { id: string } }, changes: SubAlbumAccessChange[]) {
    for (const { albumId, userId, role } of changes) {
      for (const recipient of new Set([userId, auth.user.id])) {
        this.websocketRepository.clientSend('AlbumUserUpdateV1', recipient, { albumId, userId, role });
      }
      if (role === null) {
        await this.eventRepository.emit('AlbumUserRemove', {
          albumId,
          userId,
          removedById: auth.user.id,
          viaParent: true,
        });
      }
    }
  }

  /**
   * FL-1767: sends an event that carries one of the owner's own assets. An asset `audience` withholds goes in
   * full to the owner's unlocked sessions only; every other socket of the account gets `on_asset_hidden`
   * with its id, so an open page drops it.
   */
  protected sendOwnAssetEvent<T extends OwnAssetEvent>(
    audience: OwnAssetAudience,
    event: T,
    assetId: string,
    ...data: ClientEventMap[T]
  ) {
    if (!audience.withheld.has(assetId)) {
      this.websocketRepository.clientSend(event, audience.ownerId, ...data);
      return;
    }
    this.websocketRepository.clientSend(event, audience.elevatedSessionIds, ...data);
    this.websocketRepository.clientSendExcept(
      'on_asset_hidden',
      audience.ownerId,
      audience.elevatedSessionIds,
      assetId,
    );
  }

  /**
   * FL-353: names the landmarks a located asset was taken at, when the place pack knows the spot. The
   * `on_asset_update` after a metadata re-read carries them too, or the info panel drops its "At …" line.
   */
  protected async withLandmarks(data: AssetResponseDto): Promise<AssetResponseDto> {
    const { reverseGeocoding } = await this.getConfig({ withCache: true });
    if (reverseGeocoding.enabled && data.exifInfo) {
      const landmarks = await this.searchRepository.getAssetLandmarks(data.id);
      if (landmarks.length > 0) {
        const icons = this.mapRepository.getLandmarkIcons();
        data.landmarks = landmarks.map((landmark) => ({ ...landmark, icon: icons.get(landmark.id) }));
      }
    }
    return data;
  }

  /**
   * FL-949: names the viewer's own place a located asset was taken in. `viewerId` is the signed-in person the response
   * is for, whoever owns the asset: a partner's photo taken at the viewer's "Home" says Home, and the owner's own name
   * for the spot is never read. Leave it out (a shared link) and nothing is named.
   */
  protected async withNamedPlace(data: AssetResponseDto, viewerId: string | undefined): Promise<AssetResponseDto> {
    if (viewerId && typeof data.exifInfo?.latitude === 'number' && typeof data.exifInfo.longitude === 'number') {
      const place = namedPlaceAt(await this.mapRepository.getUserPlaces(viewerId), data.exifInfo);
      data.namedPlace = place ? { id: place.id, name: place.name } : null;
    }
    return data;
  }

  /** Gives another profile picture to every user whose picture was copied from a now Locked photo. */
  protected async replaceLockedProfileImages(): Promise<void> {
    await replaceLockedProfileImages(
      {
        media: this.mediaRepository,
        crypto: this.cryptoRepository,
        storageCore: this.storageCore,
        user: this.userRepository,
        job: this.jobRepository,
        logger: this.logger,
      },
      () => this.getConfig({ withCache: true }),
    );
  }

  /**
   * FL-76: add to the administrator audit trail behind the account detail's Activity tab. Called by
   * the service that made the change, after it succeeded. Recording never undoes or fails the change
   * it records: if the insert fails, the change stands and the failure is logged.
   */
  /** FL-292: what the new-server claim gate needs (`src/utils/frameleaf-setup-gate.ts`). */
  protected get setupGate(): SetupGateDeps {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      logger: this.logger,
      userRepository: this.userRepository,
    };
  }

  protected async recordAdminEvents(events: Insertable<AdminAuditEventTable>[]): Promise<void> {
    if (events.length === 0) {
      return;
    }

    try {
      await this.adminAuditRepository.create(events);
    } catch (error) {
      const actions = events.map(({ action }) => action).join(', ');
      this.logger.error(`Unable to record administrator activity (${actions}): ${error}`);
    }
  }

  /**
   * FL-808: one row of the account's own activity log. Names only: never a password, PIN, token,
   * API key secret or file path. A failure to record never fails the change itself.
   */
  protected async recordAccountEvent(event: AccountEventInsert): Promise<void> {
    try {
      await this.accountEventRepository.create(event);
    } catch (error) {
      this.logger.error(`Unable to record account activity (${event.action}): ${error}`);
    }
  }

  /**
   * FL-915: counts a view of, or a download through, the shared link a request came by. A view counts
   * once per visitor for as long as they keep coming back within 30 minutes (`SharedLinkVisitTracker`);
   * a download counts the same way, so one save that the browser retries, a download split into several
   * archives, or a Live Photo's two files count once. A download with no known address always counts. The link's owner, recognised by the session cookie their browser sends along,
   * is never counted. The visitor's address is used only in memory, to tell a repeat visit: it is not
   * stored and not logged. This never throws, and callers do not wait for it, so counting can neither
   * fail nor hold up the request.
   */
  protected async recordSharedLinkActivity(
    auth: AuthDto,
    kind: 'view' | 'download',
    visitor: SharedLinkVisitor = {},
  ): Promise<void> {
    const link = auth.sharedLink;
    if (!link) {
      return;
    }
    try {
      if (visitor.sessionToken) {
        const session = await this.sessionRepository.getByToken(this.cryptoRepository.hashSha256(visitor.sessionToken));
        if (session?.user?.id === link.userId) {
          return;
        }
      }
      if (kind === 'download') {
        if (!visitor.address || sharedLinkVisits.isNewVisit(`download:${link.id}`, visitor.address)) {
          await this.sharedLinkRepository.recordDownload(link.id);
        }
      } else if (sharedLinkVisits.isNewVisit(link.id, visitor.address ?? '')) {
        await this.sharedLinkRepository.recordView(link.id);
      }
    } catch (error) {
      this.logger.warn(`Unable to count a shared link ${kind}: ${error}`);
    }
  }

  requireAccess(request: AccessRequest) {
    return requireAccess(this.accessRepository, request);
  }

  checkAccess(request: AccessRequest) {
    return checkAccess(this.accessRepository, request);
  }

  /** FL-416: whether the caller is the server owner, the first administrator (`utils/server-owner`). */
  isServerOwner(auth: AuthDto): Promise<boolean> {
    return isServerOwner(this.userRepository, auth);
  }

  /** FL-416: refuses (403) anyone but the server owner, the first administrator. */
  requireServerOwner(auth: AuthDto): Promise<void> {
    return requireServerOwner(this.userRepository, auth);
  }

  async isSetupAvailable(): Promise<boolean> {
    const { setup } = this.configRepository.getEnv();
    return setup.allow && !(await this.userRepository.hasAdmin());
  }

  async requireSetupAvailable(): Promise<void> {
    if (!(await this.isSetupAvailable())) {
      throw new BadRequestException('Admin setup is not available');
    }
  }

  async createUser(dto: Omit<Insertable<UserTable>, 'clusterGroupId'>): Promise<UserAdmin> {
    // FL-790: an account has an email address, a username or both
    const email = dto.email || null;
    const username = dto.username?.trim() || null;
    if (!email && !username) {
      throw new BadRequestException('Add an email address or a username');
    }
    if (email) {
      const exists = await this.userRepository.getByEmail(email, { withDeleted: true });
      if (exists) {
        this.logger.debug('User creation rejected: user already exists');
        throw new BadRequestException('Email is not available');
      }
    }
    if (username) {
      const problem = usernameProblem(username);
      if (problem) {
        throw new BadRequestException(problem);
      }
      if (await this.userRepository.getByUsername(username, { withDeleted: true })) {
        throw new BadRequestException('Username is not available');
      }
    }

    const payload: Omit<Insertable<UserTable>, 'clusterGroupId'> = { ...dto, email, username };
    if (payload.importClaimPending) {
      Object.assign(payload, {
        isAdmin: false,
        password: null,
        pinCode: null,
        oauthId: null,
        passwordLinkHash: null,
        passwordLinkExpiresAt: null,
        shouldChangePassword: false,
      });
    }
    if (!payload.isAdmin) {
      const localAdmin = await this.userRepository.getAdmin();
      if (!localAdmin) {
        throw new BadRequestException('The first registered account must be the administrator.');
      }
    }

    if (payload.password) {
      payload.password = await this.cryptoRepository.hashBcrypt(payload.password, SALT_ROUNDS);
    }
    /*
     * FL-76: `UserAdminCreateDto` accepts `pinCode`, so an administrator could supply one
     * at creation, and before this it reached `user.pinCode` verbatim while
     * `UserAdminService.update` hashed it. A clear-text PIN there never
     * verifies against `validateSecret`, which compares with bcrypt, so the account's
     * Locked content could not be unlocked with the PIN it was created with, and the
     * secret sat in the database and in every backup in the clear. Hash it on the same
     * path as the password so a stored PIN is always a bcrypt hash.
     */
    if (payload.pinCode) {
      payload.pinCode = await this.cryptoRepository.hashBcrypt(payload.pinCode, SALT_ROUNDS);
    }
    if (payload.storageLabel) {
      payload.storageLabel = sanitize(payload.storageLabel.replaceAll('.', ''));
      // FL-76: the label is unique, as on update; refuse a duplicate before the insert fails on it
      if (await this.userRepository.getByStorageLabel(payload.storageLabel, true)) {
        throw new BadRequestException('Storage label already in use by another account');
      }
    }

    const clusterGroup = await this.clusterGroupRepository.create();
    const user = await this.userRepository.create({ ...payload, clusterGroupId: clusterGroup.id });

    await this.eventRepository.emit('UserCreate', user);

    return user;
  }
}
