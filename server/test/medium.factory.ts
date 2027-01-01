import { PROPERTY_DEPS_METADATA } from '@nestjs/common/constants.js';
import { Insertable, Kysely } from 'kysely';
import { DateTime } from 'luxon';
import { createHash, randomBytes } from 'node:crypto';
import { Stats } from 'node:fs';
import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Mocked, expect } from 'vitest';
import { AssetFace } from 'src/database.js';
import { AuthDto, LoginResponseDto } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetEditActionItem, AssetEditsCreateDto } from 'src/dtos/editing.dto.js';
import {
  AlbumUserRole,
  AssetLockReason,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  MemoryType,
  SourceType,
  SyncEntityType,
  SyncRequestType,
} from 'src/enum.js';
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
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetDevelopRepository } from 'src/repositories/asset-develop.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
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
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
import { FrameleafAccountRepository } from 'src/repositories/frameleaf-account.repository.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import { FrameleafUserLicenseRepository } from 'src/repositories/frameleaf-user-license.repository.js';
import { InstanceIdentityRepository } from 'src/repositories/instance-identity.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { ItemShareRepository } from 'src/repositories/item-share.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LegacyContactRepository } from 'src/repositories/legacy-contact.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';
import { LockedKeyRepository } from 'src/repositories/locked-key.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaHealthRepository } from 'src/repositories/media-health.repository.js';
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
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileTrashRepository } from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { VersionHistoryRepository } from 'src/repositories/version-history.repository.js';
import { VideoMomentRepository } from 'src/repositories/video-moment.repository.js';
import { ViewRepository } from 'src/repositories/view-repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import { AssetJobStatusTable } from 'src/schema/tables/asset-job-status.table.js';
import { AssetMetadataTable } from 'src/schema/tables/asset-metadata.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { FaceSearchTable } from 'src/schema/tables/face-search.table.js';
import { MemoryTable } from 'src/schema/tables/memory.table.js';
import { PersonTable } from 'src/schema/tables/person.table.js';
import { SessionTable } from 'src/schema/tables/session.table.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import { TagAssetTable } from 'src/schema/tables/tag-asset.table.js';
import { TagTable } from 'src/schema/tables/tag.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { BASE_SERVICE_DEPENDENCIES, BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { MetadataService } from 'src/services/metadata.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { SyncService } from 'src/services/sync.service.js';
import { ClassConstructor, ClassConstructorsToInstances, UploadFile } from 'src/types.js';
import { getConfig, updateConfig, withEffectiveConfigWrite } from 'src/utils/config.js';
import { mlDestinationStub, mlProbeStub } from 'test/fixtures/ml-destination.stub.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { factory, newDate, newEmbedding, newUuid } from 'test/small.factory.js';
import { automock, newSignInSecurityMock, wait } from 'test/utils.js';

export const testAssetsDir = resolve(fileURLToPath(new URL('../../e2e/test-assets', import.meta.url)));

type BaseServiceDeps = typeof BASE_SERVICE_DEPENDENCIES;

type MediumTestOptions = {
  mock: Array<BaseServiceDeps[number]>;
  real: Array<BaseServiceDeps[number]>;
  database: Kysely<DB>;
};

// Repositories directly injected by services outside BaseService that medium specs exercise against Postgres.
type MediumRepositoryKey =
  | BaseServiceDeps[number]
  | typeof FoundFileRepository
  | typeof LegacyContactRepository
  | typeof LockedEncryptionRepository
  | typeof MediaHealthRepository
  | typeof MediaOperationRepository
  | typeof StudioProjectRepository
  | typeof VideoMomentRepository;

type UserInsertLike = Partial<Omit<Insertable<UserTable>, 'email'>> & { email?: string };
type PropertyDepEntry = { key: string; type: unknown };

const NOOP_LOGGER_STUB = { setContext: () => {} };

const DB_ONLY_REAL_REPOSITORIES = new Set<MediumRepositoryKey>([
  AccessRepository,
  AccountEventRepository,
  ActivityRepository,
  AdminAuditRepository,
  AlbumChangeRunRepository,
  PersonResetRepository,
  AlbumCleanupRepository,
  AlbumRepository,
  AlbumSourceRepository,
  AlbumSummaryRepository,
  AlbumUserRepository,
  ApiKeyRepository,
  AssetChecksumRepository,
  AssetDevelopRepository,
  AssetEditRepository,
  AssetFileRepository,
  AssetJobRepository,
  AssetRepository,
  ClassificationRepository,
  ClusterGroupRepository,
  DownloadRepository,
  DuplicateRepository,
  FoundFileRepository,
  FrameleafAccountRepository,
  FrameleafUserLicenseRepository,
  IntegrityRepository,
  ItemShareRepository,
  LegacyContactRepository,
  LibraryRepository,
  LockedEncryptionRepository,
  MediaHealthRepository,
  MediaOperationRepository,
  MemoryRepository,
  MoveRepository,
  NotificationRepository,
  OcrRepository,
  PartnerOriginRepository,
  PartnerRepository,
  PersonRepository,
  PhysicalFileRepository,
  PhysicalFileTrashRepository,
  SearchRepository,
  SessionRepository,
  SharedLinkAssetRepository,
  SharedLinkRepository,
  SmartAlbumRepository,
  StackRepository,
  StudioProjectRepository,
  SyncCheckpointRepository,
  SyncRepository,
  SystemMetadataRepository,
  TrashRepository,
  UserRepository,
  VersionHistoryRepository,
  VideoMomentRepository,
  ViewRepository,
  WorkflowRepository,
  MlDestinationRepository,
]);

const CUSTOM_REAL_BUILDERS = new Map<MediumRepositoryKey, (db: Kysely<DB>) => unknown>([
  [ConfigRepository, () => new ConfigRepository()],
  [CryptoRepository, () => new CryptoRepository()],
  [DatabaseRepository, (db) => new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository())],
  [EmailRepository, () => new EmailRepository(LoggingRepository.create())],
  [
    MapRepository,
    (db) =>
      new MapRepository(
        new ConfigRepository(),
        new SystemMetadataRepository(db),
        LoggingRepository.create(),
        db as unknown as ConstructorParameters<typeof MapRepository>[3],
      ),
  ],
  [MediaRepository, () => new MediaRepository(LoggingRepository.create())],
  [MetadataRepository, () => new MetadataRepository(LoggingRepository.create())],
  [PluginRepository, (db) => new PluginRepository(db, LoggingRepository.create())],
  [StorageRepository, () => new StorageRepository(LoggingRepository.create())],
  [TagRepository, (db) => new TagRepository(db, LoggingRepository.create())],
  [LoggingRepository, () => new LoggingRepository(undefined, undefined)],
]);

const instantiateRealRepository = <T extends MediumRepositoryKey>(key: T, db: Kysely<DB>): InstanceType<T> => {
  if (DB_ONLY_REAL_REPOSITORIES.has(key)) {
    const Constructor = key as new (database: Kysely<DB>) => InstanceType<T>;
    return new Constructor(db);
  }

  const builder = CUSTOM_REAL_BUILDERS.get(key);
  if (builder) {
    return builder(db) as InstanceType<T>;
  }

  throw new Error(`Unable to create repository instance for key: ${key?.name || key}`);
};

const PLAIN_MOCK_REPOSITORIES = new Set<unknown>([
  AccountEventRepository,
  ActivityRepository,
  AdminAuditRepository,
  AlbumUserRepository,
  AssetChecksumRepository,
  ConfigRepository,
  CryptoRepository,
  FrameleafAccountRepository,
  InstanceIdentityRepository,
  IntegrityRepository,
  LibraryRepository,
  MemoryRepository,
  MlDestinationRepository,
  NotificationRepository,
  PartnerOriginRepository,
  PartnerRepository,
  SessionRepository,
  SyncCheckpointRepository,
  SyncRepository,
  VersionHistoryRepository,
  WorkflowRepository,
]);

const INERT_DB_MOCK_REPOSITORIES = new Set<unknown>([
  AlbumRepository,
  AssetJobRepository,
  AssetRepository,
  ClusterGroupRepository,
  OcrRepository,
  PersonRepository,
  SystemMetadataRepository,
  UserRepository,
]);

const LOGGER_ONLY_MOCK_REPOSITORIES = new Set<unknown>([
  EmailRepository,
  FrameleafCloudRepository,
  MediaRepository,
  MetadataRepository,
  OAuthRepository,
  StorageRepository,
]);

const createJobRepositoryMock = () => {
  const mock = automock(JobRepository, { args: [undefined, undefined, undefined, NOOP_LOGGER_STUB] });
  mock.collectFollowups.mockImplementation((action) => action());
  mock.isImportedMetadataJob.mockResolvedValue(false);
  mock.pinnedDestination.mockResolvedValue(null);
  mock.queueUpload.mockImplementation((item) => mock.queue(item));
  mock.queueOutsideRun.mockResolvedValue();
  return mock;
};

const createMachineLearningRepositoryMock = () => {
  const mock = automock(MachineLearningRepository, { args: [NOOP_LOGGER_STUB] });
  mock.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
  mock.selectV3DesktopPool.mockImplementation((selection) => Promise.resolve(selection));
  mock.captureClipRead.mockResolvedValue({
    assertCurrent: () => Promise.resolve(),
    publish: (write) => write(),
  });
  return mock;
};

const CUSTOM_MOCK_BUILDERS = new Map<unknown, () => unknown>([
  [TagRepository, () => automock(TagRepository, { args: [{}, NOOP_LOGGER_STUB] })],
  [MapRepository, () => automock(MapRepository, { args: [undefined, undefined, NOOP_LOGGER_STUB] })],
  [
    DatabaseRepository,
    () =>
      automock(DatabaseRepository, {
        args: [{}, NOOP_LOGGER_STUB, { getEnv: () => ({ database: { vectorExtension: '' } }) }],
      }),
  ],
  [CronRepository, () => automock(CronRepository, { args: [undefined, NOOP_LOGGER_STUB], strict: false })],
  [EventRepository, () => automock(EventRepository, { args: [undefined, undefined, NOOP_LOGGER_STUB] })],
  [WebsocketRepository, () => automock(WebsocketRepository, { args: [undefined, NOOP_LOGGER_STUB] })],
  [PluginRepository, () => automock(PluginRepository, { args: [undefined, NOOP_LOGGER_STUB] })],
  [
    LoggingRepository,
    () => automock(LoggingRepository, { args: [undefined, { getEnv: () => ({ noColor: false }) }], strict: false }),
  ],
  [JobRepository, createJobRepositoryMock],
  [MachineLearningRepository, createMachineLearningRepositoryMock],
]);

const instantiateMockRepository = <T>(key: ClassConstructor<T>) => {
  if (PLAIN_MOCK_REPOSITORIES.has(key)) {
    return automock(key);
  }

  if (INERT_DB_MOCK_REPOSITORIES.has(key)) {
    return automock(key, { args: [{}] });
  }

  if (LOGGER_ONLY_MOCK_REPOSITORIES.has(key)) {
    return automock(key, { args: [NOOP_LOGGER_STUB] });
  }

  const builder = CUSTOM_MOCK_BUILDERS.get(key);
  if (builder) {
    return builder();
  }

  throw new Error(`Invalid repository key: ${key}`);
};

export const newMediumService = <S extends ClassConstructor<typeof BaseService>>(
  Service: S,
  options: MediumTestOptions,
) => {
  const ctx = new MediumTestContext(Service, options);
  return { sut: ctx.sut, ctx };
};

export class MediumTestContext<S extends ClassConstructor<typeof BaseService> = ClassConstructor<typeof BaseService>> {
  private readonly repositoryCache = new Map<MediumRepositoryKey, unknown>();
  private readonly resolvedDeps: ClassConstructorsToInstances<BaseServiceDeps>;

  sut: InstanceType<S>;
  database: Kysely<DB>;

  constructor(
    Service: S,
    private readonly options: MediumTestOptions,
  ) {
    this.database = options.database;
    this.resolvedDeps = this.buildServiceDependencies(options);
    this.sut = new Service(...this.resolvedDeps) as InstanceType<S>;
    this.wirePropertyDependencies(Service);
    this.applyMockDefaults();
  }

  private buildServiceDependencies(options: MediumTestOptions): ClassConstructorsToInstances<BaseServiceDeps> {
    for (const dep of options.mock) {
      if (!BASE_SERVICE_DEPENDENCIES.includes(dep)) {
        throw new Error(`Mocked repository ${dep.name} is not a valid dependency`);
      }
    }

    for (const dep of options.real) {
      if (!BASE_SERVICE_DEPENDENCIES.includes(dep)) {
        throw new Error(`Real repository ${dep.name} is not a valid dependency`);
      }
    }

    return BASE_SERVICE_DEPENDENCIES.map((dep) => {
      if (options.real.includes(dep)) {
        return this.get(dep);
      }

      if (options.mock.includes(dep)) {
        return instantiateMockRepository(dep);
      }

      // Partner lineage tracking and user cloud-processing opt-outs stay backed by Postgres unless explicitly mocked.
      if (dep === PartnerOriginRepository || dep === UserRepository) {
        return this.get(dep);
      }
    }) as unknown as ClassConstructorsToInstances<BaseServiceDeps>;
  }

  private wirePropertyDependencies(Service: S): void {
    // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
    const properties: PropertyDepEntry[] = Reflect.getMetadata(PROPERTY_DEPS_METADATA, Service) ?? [];
    for (const { key, type } of properties) {
      switch (type) {
        case LockedEncryptionService: {
          Object.assign(this.sut, { [key]: this.createLockedEncryptionService() });
          break;
        }
        case SignInSecurityService: {
          Object.assign(this.sut, { [key]: newSignInSecurityMock() });
          break;
        }
        case FoundFileRepository: {
          Object.assign(this.sut, { [key]: this.get(FoundFileRepository) });
          break;
        }
        case MediaHealthRepository: {
          Object.assign(this.sut, { [key]: this.get(MediaHealthRepository) });
          break;
        }
        case PasskeyRepository: {
          Object.assign(this.sut, { [key]: new PasskeyRepository(this.database) });
          break;
        }
        case SpeechRepository: {
          Object.assign(this.sut, { [key]: new SpeechRepository(this.database) });
          break;
        }
      }
    }
  }

  private createLockedEncryptionService(): LockedEncryptionService {
    const pick = <T extends BaseServiceDeps[number]>(token: T): InstanceType<T> =>
      (this.resolvedDeps[BASE_SERVICE_DEPENDENCIES.indexOf(token)] ??
        instantiateMockRepository(token)) as InstanceType<T>;

    return new LockedEncryptionService(
      pick(LoggingRepository),
      automock(LockedKeyRepository, { strict: false }),
      this.get(LockedEncryptionRepository),
      pick(UserRepository),
      pick(SessionRepository),
      pick(JobRepository),
      pick(CryptoRepository),
      pick(WebsocketRepository),
      pick(DatabaseRepository),
      this.get(LegacyContactRepository),
    );
  }

  private applyMockDefaults(): void {
    if (this.options.mock.includes(SystemMetadataRepository)) {
      this.getMock(SystemMetadataRepository).getEffectiveConfigEpoch.mockResolvedValue(null);
    }

    if (this.options.mock.includes(MlDestinationRepository)) {
      const mlDestination = this.getMock(MlDestinationRepository);
      mlDestination.getRoute.mockImplementation((workload) =>
        Promise.resolve({ workload, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() }),
      );
      mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      mlDestination.resolveRoute.mockResolvedValue([]);
      mlDestination.assertRecoveryAuthority.mockResolvedValue();
      mlDestination.getRoutes.mockResolvedValue([]);
      mlDestination.getSpend.mockResolvedValue(0);
      mlDestination.recordProbe.mockResolvedValue();
      mlDestination.recordAccounting.mockResolvedValue();
    }

    if (this.options.mock.includes(UserRepository)) {
      this.getMock(UserRepository).getCloudProcessingOptOuts.mockResolvedValue(new Set());
    }

    if (this.options.mock.includes(AssetJobRepository)) {
      this.getMock(AssetJobRepository).getOwnerId.mockResolvedValue(undefined);
    }

    if (this.options.mock.includes(WebsocketRepository)) {
      const websocket = this.getMock(WebsocketRepository);
      websocket.clientSend.mockReturnValue();
      websocket.clientSendExcept.mockReturnValue();
      websocket.clientDisconnect.mockReturnValue();
    }

    if (this.options.mock.includes(MachineLearningRepository)) {
      const ml = this.getMock(MachineLearningRepository);
      ml.probe.mockResolvedValue(mlProbeStub.healthy);
      ml.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
      ml.selectV3DesktopPool.mockImplementation((selection) => Promise.resolve(selection));
    }
  }

  get<T extends MediumRepositoryKey>(key: T): InstanceType<T> {
    if (!this.repositoryCache.has(key)) {
      this.repositoryCache.set(key, instantiateRealRepository(key, this.options.database));
    }

    return this.repositoryCache.get(key) as InstanceType<T>;
  }

  getMock<T extends BaseServiceDeps[number], R = Mocked<InstanceType<T>>>(key: T): R {
    const depIndex = BASE_SERVICE_DEPENDENCIES.indexOf(key);
    if (depIndex === -1 || !this.options.mock.includes(key)) {
      throw new Error(`getMock called with a key that is not a mock: ${key.name}`);
    }

    return this.resolvedDeps[depIndex] as R;
  }

  private async ensureClusterGroupId(clusterGroupId?: string): Promise<string> {
    if (clusterGroupId) {
      return clusterGroupId;
    }
    const created = await this.get(ClusterGroupRepository).create();
    return created.id;
  }

  async newUser(dto: UserInsertLike = {}) {
    const clusterGroupId = await this.ensureClusterGroupId(dto.clusterGroupId);
    const user = mediumFactory.userInsert({ ...dto, clusterGroupId });
    const result = await this.get(UserRepository).create(user);
    return { user, result };
  }

  /** Inserts a user directly without reading the row back, useful for partial-migration specs. */
  async newUserRow(dto: UserInsertLike = {}) {
    const clusterGroupId = await this.ensureClusterGroupId(dto.clusterGroupId);
    const user = mediumFactory.userInsert({ ...dto, clusterGroupId });
    await this.database.insertInto('user').values(user).execute();
    return { user };
  }

  async newPartner(dto: { sharedById: string; sharedWithId: string; inTimeline?: boolean; shareLocation?: boolean }) {
    const partner = { inTimeline: true, shareLocation: true, ...dto };
    const result = await this.get(PartnerRepository).create(partner);
    return { partner, result };
  }

  async newStack(dto: Omit<Insertable<StackTable>, 'primaryAssetId'>, assetIds: string[]) {
    const timestamp = factory.date();
    const stack = {
      id: factory.uuid(),
      createdAt: timestamp,
      updatedAt: timestamp,
      ...dto,
    };

    const result = await this.get(StackRepository).create(stack, assetIds);
    return { stack: { ...stack, primaryAssetId: assetIds[0] }, result };
  }

  async newAsset(dto: Partial<Insertable<AssetTable>> = {}) {
    // Locked state is stored as a lock record rather than a column visibility value.
    if (dto.visibility === AssetVisibility.Locked) {
      const asset = mediumFactory.assetInsert({ ...dto, visibility: AssetVisibility.Timeline });
      const result = await this.get(AssetRepository).create(asset, { reason: AssetLockReason.Marked, lockedBy: null });
      return { asset: { ...asset, visibility: AssetVisibility.Locked }, result };
    }

    const asset = mediumFactory.assetInsert(dto);
    const result = await this.get(AssetRepository).create(asset);
    return { asset, result };
  }

  async newMetadata(dto: Insertable<AssetMetadataTable>) {
    const { assetId, ...entry } = dto;
    const result = await this.get(AssetRepository).upsertMetadata(assetId, [entry]);
    return { metadata: dto, result };
  }

  async newAssetFile(dto: Insertable<AssetFileTable>) {
    const result = await this.get(AssetRepository).upsertFile(dto);
    return { result };
  }

  async newAssetFace(dto: Partial<Insertable<AssetFace>> & { assetId: string }) {
    const assetFace = mediumFactory.assetFaceInsert(dto);
    const result = await this.get(PersonRepository).createAssetFace(assetFace);
    return { assetFace, result };
  }

  async newMemory(dto: Partial<Insertable<MemoryTable>> = {}) {
    const memory = mediumFactory.memoryInsert(dto);
    const result = await this.get(MemoryRepository).create(memory, new Set<string>());
    return { memory, result };
  }

  async newMemoryAsset(dto: { memoryId: string; assetId: string }) {
    const result = await this.get(MemoryRepository).addAssetIds(dto.memoryId, [dto.assetId]);
    return { memoryAsset: dto, result };
  }

  async newExif(dto: Insertable<AssetExifTable>) {
    const result = await this.get(AssetRepository).upsertExif({ exif: dto, lockedPropertiesBehavior: 'override' });
    return { result };
  }

  async newAlbum({ ownerId, ...dto }: Insertable<AlbumTable> & { ownerId: string }, assetIds?: string[]) {
    const album = mediumFactory.albumInsert(dto);
    const result = await this.get(AlbumRepository).create(
      album,
      assetIds ?? [],
      [{ userId: ownerId, role: AlbumUserRole.Owner }],
      ownerId,
    );
    return { album, result };
  }

  async newAlbumAsset(albumAsset: { albumId: string; assetId: string }) {
    const result = await this.get(AlbumRepository).addAssetIds(albumAsset.albumId, [albumAsset.assetId]);
    return { albumAsset, result };
  }

  async newAlbumUser(dto: { albumId: string; userId: string; role?: AlbumUserRole }) {
    const role = dto.role ?? AlbumUserRole.Editor;
    const albumUser = { albumId: dto.albumId, userId: dto.userId, role };
    const result = await this.get(AlbumUserRepository).create(albumUser);
    return { albumUser, result };
  }

  /** Seeds an album owned by one user, containing one asset, and shared with a second user. */
  async newSharedAlbum(dto: { role?: AlbumUserRole } = {}) {
    const { user: owner } = await this.newUser();
    const { user: sharedWith } = await this.newUser();
    const { asset } = await this.newAsset({ ownerId: owner.id });
    const { album } = await this.newAlbum({ ownerId: owner.id }, [asset.id]);
    await this.newAlbumUser({ albumId: album.id, userId: sharedWith.id, role: dto.role ?? AlbumUserRole.Editor });

    return { album, asset, owner, sharedWith };
  }

  async softDeleteAsset(assetId: string) {
    await this.database.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', assetId).execute();
  }

  async softDeleteAlbum(albumId: string) {
    await this.database.updateTable('album').set({ deletedAt: new Date() }).where('id', '=', albumId).execute();
  }

  async newJobStatus(dto: Partial<Insertable<AssetJobStatusTable>> & { assetId: string }) {
    const jobStatus = mediumFactory.assetJobStatusInsert(dto);
    const result = await this.get(AssetRepository).upsertJobStatus(jobStatus);
    return { jobStatus, result };
  }

  async newPerson(dto: Partial<Insertable<PersonTable>> & { ownerId: string }) {
    const personRepo = this.get(PersonRepository);
    const personGroupId = dto.personGroupId || (await personRepo.createGroup(dto.ownerId)).id;
    const person = mediumFactory.personInsert({ ...dto, personGroupId });
    const result = await personRepo.create(person);
    return { person, result };
  }

  async newSession(dto: Partial<Insertable<SessionTable>> & { userId: string }) {
    const session = mediumFactory.sessionInsert(dto);
    const result = await this.get(SessionRepository).create(session);
    return { session, result };
  }

  async newSyncAuthUser() {
    const { user } = await this.newUser();
    const { session } = await this.newSession({ userId: user.id });
    const auth = factory.auth({
      session,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
    });

    return { auth, session, user };
  }

  async newTag(dto: Insertable<TagTable>) {
    const tag = mediumFactory.tagInsert(dto);
    const result = await this.get(TagRepository).create(tag);
    return { tag, result };
  }

  async newTagAsset(tagBulkAssets: { tagIds: string[]; assetIds: string[] }) {
    const tagsAssets: Insertable<TagAssetTable>[] = tagBulkAssets.tagIds.flatMap((tagId) =>
      tagBulkAssets.assetIds.map((assetId) => ({ tagId, assetId })),
    );

    const result = await this.get(TagRepository).upsertAssetIds(tagsAssets);
    return { tagsAssets, result };
  }

  async newEdits(assetId: string, dto: AssetEditsCreateDto) {
    const edits = await this.get(AssetEditRepository).replaceAll(assetId, dto.edits as AssetEditActionItem[]);
    return { edits };
  }

  private getConfigDeps() {
    return {
      configRepo: this.get(ConfigRepository),
      metadataRepo: this.get(SystemMetadataRepository),
      logger: this.get(LoggingRepository),
    };
  }

  async getConfig({ withCache = true }: { withCache?: boolean } = {}) {
    return getConfig(this.getConfigDeps(), { withCache });
  }

  async updateConfig(config: SystemConfig) {
    return withEffectiveConfigWrite(this.getConfigDeps(), (repos) => updateConfig(repos, config));
  }
}

export class SyncTestContext extends MediumTestContext<typeof SyncService> {
  constructor(database: Kysely<DB>) {
    super(SyncService, {
      database,
      real: [SyncRepository, SyncCheckpointRepository, SessionRepository, PartnerRepository],
      mock: [LoggingRepository],
    });
  }

  async syncStream(auth: AuthDto, types: SyncRequestType[], shouldReset?: boolean) {
    const stream = mediumFactory.syncStream();
    await wait(2);
    await this.sut.stream(auth, stream, { types, reset: shouldReset });
    return stream.getResponse();
  }

  async assertSyncIsComplete(auth: AuthDto, types: SyncRequestType[]) {
    await expect(this.syncStream(auth, types)).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 }),
    ]);
  }

  async syncAckAll(auth: AuthDto, response: Array<{ type: string; ack: string }>) {
    const latestByType = new Map<string, string>();
    const standaloneAcks: string[] = [];

    for (const { type, ack } of response) {
      if (type === SyncEntityType.SyncAckV1) {
        standaloneAcks.push(ack);
      } else {
        latestByType.set(type, ack);
      }
    }

    await this.sut.setAcks(auth, { acks: [...latestByType.values(), ...standaloneAcks] });
  }
}

const FIXED_STAT_TIME = new Date('2024-06-01T12:00:00.000Z');
const SYNTHETIC_FILE_STATS = {
  mtime: FIXED_STAT_TIME,
  atime: FIXED_STAT_TIME,
  ctime: FIXED_STAT_TIME,
  birthtime: FIXED_STAT_TIME,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
};

export class ExifTestContext extends MediumTestContext<typeof MetadataService> {
  constructor(database: Kysely<DB>) {
    super(MetadataService, {
      database,
      real: [
        AssetRepository,
        AssetJobRepository,
        MediaRepository,
        MetadataRepository,
        SystemMetadataRepository,
        TagRepository,
      ],
      mock: [ConfigRepository, EventRepository, JobRepository, LoggingRepository, MapRepository, StorageRepository],
    });

    this.getMock(ConfigRepository).getEnv.mockReturnValue(mockEnvData({}));
    this.getMock(EventRepository).emit.mockResolvedValue();
    this.getMock(MapRepository).reverseGeocode.mockResolvedValue({ country: null, state: null, city: null });
    this.getMock(StorageRepository).stat.mockResolvedValue(SYNTHETIC_FILE_STATS as Stats);
  }

  getMockStats() {
    return SYNTHETIC_FILE_STATS;
  }

  getGps(assetId: string) {
    return this.database
      .selectFrom('asset_exif')
      .select(['latitude', 'longitude'])
      .where('assetId', '=', assetId)
      .executeTakeFirstOrThrow();
  }

  getTags(assetId: string) {
    return this.database
      .selectFrom('tag')
      .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
      .where('tag_asset.assetId', '=', assetId)
      .selectAll()
      .execute();
  }

  getDates(assetId: string) {
    return this.database
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .where('id', '=', assetId)
      .select(['asset.fileCreatedAt', 'asset.localDateTime', 'asset_exif.dateTimeOriginal', 'asset_exif.timeZone'])
      .executeTakeFirstOrThrow();
  }
}

class NdjsonBufferStream extends Writable {
  private readonly chunks: string[] = [];

  override _write(chunk: any, _encoding: string, callback: () => void) {
    this.chunks.push(String(chunk));
    callback();
  }

  getResponse() {
    return this.chunks
      .join('')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
  }
}

const hashTokenSha256 = (value: string) => createHash('sha256').update(value).digest();

const buildAssetInsert = (overrides: Partial<Insertable<AssetTable>> = {}) => {
  const id = overrides.id || newUuid();
  const now = newDate();
  const base: Insertable<AssetTable> = {
    originalFileName: '',
    checksum: randomBytes(32),
    checksumAlgorithm: ChecksumAlgorithm.sha1File,
    type: AssetType.Image,
    originalPath: '/path/to/something.jpg',
    ownerId: 'not-a-valid-uuid',
    isFavorite: false,
    fileCreatedAt: now,
    fileModifiedAt: now,
    localDateTime: now,
    visibility: AssetVisibility.Timeline,
    isEdited: false,
  };

  return { ...base, ...overrides, id };
};

const buildAlbumInsert = (overrides: Partial<Insertable<AlbumTable>>) => {
  const id = overrides.id || newUuid();
  const base: Insertable<AlbumTable> = {
    albumName: 'Album',
  };

  return { ...base, ...overrides, id };
};

const buildFaceSearchInsert = (overrides: Partial<Insertable<FaceSearchTable>> & { faceId: string }) => ({
  ...overrides,
  embedding: overrides.embedding || newEmbedding(),
  faceId: overrides.faceId,
});

const buildAssetFaceInsert = (overrides: Partial<AssetFace> & { assetId: string }) => ({
  ...overrides,
  assetId: overrides.assetId ?? newUuid(),
  boundingBoxX1: overrides.boundingBoxX1 ?? 0,
  boundingBoxX2: overrides.boundingBoxX2 ?? 1,
  boundingBoxY1: overrides.boundingBoxY1 ?? 0,
  boundingBoxY2: overrides.boundingBoxY2 ?? 1,
  deletedAt: overrides.deletedAt ?? null,
  id: overrides.id ?? newUuid(),
  imageHeight: overrides.imageHeight ?? 10,
  imageWidth: overrides.imageWidth ?? 10,
  personGroupId: overrides.personGroupId ?? null,
  sourceType: overrides.sourceType ?? SourceType.MachineLearning,
  isVisible: overrides.isVisible ?? true,
});

const buildAssetJobStatusInsert = (
  overrides: Partial<Insertable<AssetJobStatusTable>> & { assetId: string },
): Insertable<AssetJobStatusTable> => {
  const baseline = DateTime.now().minus({ days: 15 }).toISO();
  const base: Omit<Insertable<AssetJobStatusTable>, 'assetId'> = {
    duplicatesDetectedAt: baseline,
    facesRecognizedAt: baseline,
    metadataExtractedAt: baseline,
  };

  return { ...base, ...overrides };
};

const buildPersonInsert = (
  overrides: Partial<Insertable<PersonTable>> & { ownerId: string; personGroupId: string },
) => ({
  birthDate: null,
  color: null,
  createdAt: newDate(),
  faceAssetId: null,
  isFavorite: false,
  isHidden: false,
  // Distinct default names prevent unrelated test people from triggering duplicate-name merge suggestions.
  name: `Person ${overrides.personGroupId}`,
  thumbnailPath: '/path/to/thumbnail.jpg',
  ...overrides,
  ownerId: overrides.ownerId || newUuid(),
});

const buildSessionInsert = ({
  id = newUuid(),
  userId,
  ...rest
}: Partial<Insertable<SessionTable>> & { userId: string }) => {
  const base: Insertable<SessionTable> = {
    id,
    userId,
    isPendingSyncReset: false,
    token: hashTokenSha256(id),
  };

  return { ...base, ...rest, id };
};

const buildUserInsert = (overrides: UserInsertLike & { clusterGroupId: string }) => {
  const id = overrides.id || newUuid();
  const base = {
    email: `${id}@example.com`,
    name: `User ${id}`,
    deletedAt: null,
    isAdmin: false,
    profileImagePath: '',
    profileChangedAt: newDate(),
    shouldChangePassword: true,
    storageLabel: null,
    pinCode: null,
    oauthId: '',
    avatarColor: null,
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
  };

  return { ...base, ...overrides, id };
};

const buildUserWithClusterGroup = async (db: Kysely<DB>, overrides: UserInsertLike = {}) => {
  const clusterGroup = await db.insertInto('cluster_group').defaultValues().returningAll().executeTakeFirstOrThrow();
  return buildUserInsert({ ...overrides, clusterGroupId: overrides.clusterGroupId ?? clusterGroup.id });
};

const buildMemoryInsert = (overrides: Partial<Insertable<MemoryTable>> = {}) => {
  const id = overrides.id || newUuid();
  const now = newDate();
  const base: Insertable<MemoryTable> = {
    id,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    type: MemoryType.OnThisDay,
    data: { year: 2025 },
    showAt: null,
    hideAt: null,
    seenAt: null,
    isSaved: false,
    memoryAt: now,
    ownerId: overrides.ownerId || newUuid(),
  };

  return { ...base, ...overrides, id };
};

const buildTagInsert = (overrides: Partial<Insertable<TagTable>>) => {
  const id = overrides.id || newUuid();
  const base: Insertable<TagTable> = {
    id,
    userId: '',
    value: '',
    createdAt: newDate(),
    updatedAt: newDate(),
    color: '',
    parentId: null,
    updateId: newUuid(),
  };

  return { ...base, ...overrides, id };
};

const buildSyncStream = () => new NdjsonBufferStream();

const buildLoginDetails = () => ({
  isSecure: false,
  clientIp: '',
  deviceType: '',
  deviceOS: '',
  appVersion: null,
});

const buildLoginResponse = (): LoginResponseDto => {
  const user = buildUserInsert({ clusterGroupId: newUuid() });
  return {
    accessToken: 'access-token',
    userId: user.id,
    userEmail: user.email,
    name: user.name,
    profileImagePath: user.profileImagePath,
    isAdmin: user.isAdmin,
    shouldChangePassword: user.shouldChangePassword,
    isOnboarded: false,
  };
};

const buildUploadFile = (overrides: Partial<UploadFile> = {}) => ({
  uuid: newUuid(),
  checksum: randomBytes(32),
  originalPath: '/path/to/file.jpg',
  originalName: 'file.jpg',
  size: 123_456,
  ...overrides,
});

export const mediumFactory = {
  assetInsert: buildAssetInsert,
  assetFaceInsert: buildAssetFaceInsert,
  assetJobStatusInsert: buildAssetJobStatusInsert,
  albumInsert: buildAlbumInsert,
  faceInsert: buildFaceSearchInsert,
  personInsert: buildPersonInsert,
  sessionInsert: buildSessionInsert,
  syncStream: buildSyncStream,
  userInsert: buildUserInsert,
  userWithClusterGroup: buildUserWithClusterGroup,
  memoryInsert: buildMemoryInsert,
  loginDetails: buildLoginDetails,
  loginResponse: buildLoginResponse,
  tagInsert: buildTagInsert,
  uploadFile: buildUploadFile,
};
