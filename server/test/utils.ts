/* eslint-disable unicorn/no-this-outside-of-class */
import { DatabaseConnectionParams, createPostgres } from '@frameleaf/sql-tools';
import { CallHandler, ExecutionContext, Provider } from '@nestjs/common';
import { PROPERTY_DEPS_METADATA } from '@nestjs/common/constants.js';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { transformException } from '@nestjs/platform-express/multer/multer/multer.utils';
import { Test } from '@nestjs/testing';
import { NextFunction, RequestHandler } from 'express';
import { Kysely, type KyselyConfig } from 'kysely';
import multer, { memoryStorage } from 'multer';
import { ClsService } from 'nestjs-cls';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Duplex, Readable, Writable } from 'node:stream';
import { PNG } from 'pngjs';
import { Mock, Mocked, assert, expect, vitest } from 'vitest';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AssetUploadInterceptor } from 'src/middleware/asset-upload.interceptor.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { FileUploadInterceptor } from 'src/middleware/file-upload.interceptor.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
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
import { FoundFileRepository } from 'src/repositories/found-file.repository.js';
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
import { LegacyContactRepository } from 'src/repositories/legacy-contact.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LockedEncryptionRepository } from 'src/repositories/locked-encryption.repository.js';
import { LockedFileRepository } from 'src/repositories/locked-file.repository.js';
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
import { OAuthAppRepository } from 'src/repositories/oauth-app.repository.js';
import { OAuthRepository } from 'src/repositories/oauth.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { PersonResetRepository } from 'src/repositories/person-reset.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhoneSignInCodeRepository } from 'src/repositories/phone-sign-in-code.repository.js';
import { PhysicalFileTrashRepository } from 'src/repositories/physical-file-trash.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { ServerInfoRepository } from 'src/repositories/server-info.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { SpeechRepository } from 'src/repositories/speech.repository.js';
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
import { DB } from 'src/schema/index.js';
import { AuthService } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { LockedSealService } from 'src/services/locked-seal.service.js';
import { SignInSecurityService } from 'src/services/sign-in-security.service.js';
import { RepositoryInterface } from 'src/types.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { renderSystemNotification } from 'src/utils/notification-locale.js';
import { ClusterGroupFactory } from 'test/factories/cluster-group.factory.js';
import { mlDestinationStub, mlProbeStub } from 'test/fixtures/ml-destination.stub.js';
import { IAccessRepositoryMock, newAccessRepositoryMock } from 'test/repositories/access.repository.mock.js';
import { newAssetRepositoryMock } from 'test/repositories/asset.repository.mock.js';
import { newConfigRepositoryMock } from 'test/repositories/config.repository.mock.js';
import { newCryptoRepositoryMock } from 'test/repositories/crypto.repository.mock.js';
import { newForkSchemaRepositoryMock } from 'test/repositories/fork-schema.repository.mock.js';
import { newJobRepositoryMock } from 'test/repositories/job.repository.mock.js';
import { newMediaRepositoryMock } from 'test/repositories/media.repository.mock.js';
import { newMetadataRepositoryMock } from 'test/repositories/metadata.repository.mock.js';
import { newStorageRepositoryMock } from 'test/repositories/storage.repository.mock.js';
import { newSystemMetadataRepositoryMock } from 'test/repositories/system-metadata.repository.mock.js';

export type ControllerContext = {
  authenticate: Mock;
  requireSetupAvailable: Mock;
  getAuthService: () => Mocked<AuthService>;
  getHttpServer: () => any;
  reset: () => void;
  close: () => Promise<void>;
};

export type AutoMocked<T> = Mocked<T> & { resetAllMocks: () => void };

export type ServiceOverrides = {
  access: AccessRepository;
  activity: ActivityRepository;
  adminAudit: AdminAuditRepository;
  accountEvent: AccountEventRepository;
  signInSecurity: Pick<SignInSecurityService, 'attempt' | 'failed' | 'succeeded' | 'signedIn'>;
  album: AlbumRepository;
  albumSummary: AlbumSummaryRepository;
  albumUser: AlbumUserRepository;
  apiKey: ApiKeyRepository;
  app: AppRepository;
  asset: AssetRepository;
  assetDevelop: AssetDevelopRepository;
  assetEdit: AssetEditRepository;
  assetFile: AssetFileRepository;
  assetJob: AssetJobRepository;
  assetRestoration: AssetRestorationRepository;
  classification: ClassificationRepository;
  clusterGroup: ClusterGroupRepository;
  config: ConfigRepository;
  cron: CronRepository;
  crypto: CryptoRepository;
  database: DatabaseRepository;
  downloadRepository: DownloadRepository;
  duplicateRepository: DuplicateRepository;
  email: EmailRepository;
  event: EventRepository;
  forkSchema: AssetChecksumRepository;
  integrityReport: IntegrityRepository;
  job: JobRepository;
  library: LibraryRepository;
  lockedKey: LockedKeyRepository;
  lockedEncryption: LockedEncryptionRepository;
  legacyContact: LegacyContactRepository;
  mediaHealth: MediaHealthRepository;
  foundFile: FoundFileRepository;
  passkey: PasskeyRepository;
  phoneSignInCode: PhoneSignInCodeRepository;
  speech: SpeechRepository;
  oauthApp: OAuthAppRepository;
  lockedFile: LockedFileRepository;
  logger: LoggingRepository;
  machineLearning: MachineLearningRepository;
  map: MapRepository;
  media: MediaRepository;
  mediaOperation: MediaOperationRepository;
  memory: MemoryRepository;
  metadata: MetadataRepository;
  mlDestination: MlDestinationRepository;
  move: MoveRepository;
  notification: NotificationRepository;
  ocr: OcrRepository;
  oauth: OAuthRepository;
  partner: PartnerRepository;
  partnerOrigin: PartnerOriginRepository;
  person: PersonRepository;
  physicalFile: PhysicalFileRepository;
  physicalFileTrash: PhysicalFileTrashRepository;
  plugin: PluginRepository;
  process: ProcessRepository;
  renderWorker: RenderWorkerRepository;
  frameleafCloud: FrameleafCloudRepository;
  frameleafCloudMl: FrameleafCloudMlRepository;
  frameleafConsent: FrameleafConsentRepository;
  frameleafUserLicense: FrameleafUserLicenseRepository;
  frameleafAccount: FrameleafAccountRepository;
  hardwareProbe: HardwareProbeRepository;
  instanceIdentity: InstanceIdentityRepository;
  search: SearchRepository;
  serverInfo: ServerInfoRepository;
  smartAlbum: SmartAlbumRepository;
  session: SessionRepository;
  sharedLink: SharedLinkRepository;
  sharedLinkAsset: SharedLinkAssetRepository;
  itemShare: ItemShareRepository;
  albumSource: AlbumSourceRepository;
  albumChangeRun: AlbumChangeRunRepository;
  personReset: PersonResetRepository;
  albumCleanup: AlbumCleanupRepository;
  stack: StackRepository;
  storage: StorageRepository;
  sync: SyncRepository;
  syncCheckpoint: SyncCheckpointRepository;
  systemMetadata: SystemMetadataRepository;
  tag: TagRepository;
  trash: TrashRepository;
  user: UserRepository;
  versionHistory: VersionHistoryRepository;
  videoStream: VideoStreamRepository;
  view: ViewRepository;
  websocket: WebsocketRepository;
  workflow: WorkflowRepository;
};

const asRepo = <T extends object>(mock: Mocked<RepositoryInterface<T>>): T => mock as unknown as T;
type IAccessRepository = { [K in keyof AccessRepository]: RepositoryInterface<AccessRepository[K]> };
type ControllerClass = new (...args: any[]) => unknown;
type BaseServiceArgs = ConstructorParameters<typeof BaseService>;
type Constructor<Type, Args extends Array<any>> = { new (...deps: Args): Type };
type PropertyDepEntry = { key: string; type: unknown };

export type ServiceMocks = {
  [K in keyof Omit<ServiceOverrides, 'access'>]: Mocked<RepositoryInterface<ServiceOverrides[K]>>;
} & { access: IAccessRepositoryMock };

const TEMPLATE_DATABASE = 'frameleaf';
const PATH_LIKE_PATTERN = /^\/|\\|\/upload\//;

const PASS_THROUGH_INTERCEPTOR = {
  intercept: (_ctx: never, next: CallHandler<unknown>) => next.handle(),
};

const createMemoryUploadInterceptor = () => {
  const uploader = multer({ storage: memoryStorage() });
  const fieldHandler = uploader.fields([
    { name: UploadFieldName.ASSET_DATA, maxCount: 1 },
    { name: UploadFieldName.SIDECAR_DATA, maxCount: 1 },
  ]);

  return {
    intercept: async (ctx: ExecutionContext, next: CallHandler<unknown>) => {
      const http = ctx.switchToHttp();
      await new Promise<void>((resolve, reject) => {
        const done: NextFunction = (err) => (err ? reject(transformException(err)) : resolve());
        Promise.resolve(fieldHandler(http.getRequest(), http.getResponse(), done)).catch(reject);
      });
      return next.handle();
    },
  };
};

export const controllerSetup = async (
  controller: ControllerClass | ControllerClass[],
  providers: Provider[],
  middleware: RequestHandler[] = [],
): Promise<ControllerContext> => {
  const controllers = Array.isArray(controller) ? controller : [controller];

  const moduleRef = await Test.createTestingModule({
    controllers,
    providers: [
      { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      { provide: APP_PIPE, useClass: ZodValidationPipe },
      { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: LoggingRepository, useValue: LoggingRepository.create() },
      { provide: ClsService, useValue: { getId: vitest.fn() } },
      {
        provide: AuthService,
        useValue: {
          authenticate: vitest.fn(),
          requireSetupAvailable: vitest.fn(),
          requireOriginalTransfer: vitest.fn(),
          requireConfirmedRecently: vitest.fn(),
        },
      },
      ...providers,
    ],
  })
    .overrideInterceptor(FileUploadInterceptor)
    .useValue(createMemoryUploadInterceptor())
    .overrideInterceptor(AssetUploadInterceptor)
    .useValue(PASS_THROUGH_INTERCEPTOR)
    .compile();

  const app = moduleRef.createNestApplication();
  for (const handler of middleware) {
    app.use(handler);
  }
  await app.init();

  // Resolve AuthService from the compiled module so AuthController specs can supply their own mock.
  const resolvedAuthService = app.get<Mocked<AuthService>>(AuthService);
  const authenticate = resolvedAuthService.authenticate as Mock;
  const requireSetupAvailable = resolvedAuthService.requireSetupAvailable as Mock;

  return {
    authenticate,
    requireSetupAvailable,
    getAuthService: () => resolvedAuthService,
    getHttpServer: () => app.getHttpServer(),
    reset: () => {
      authenticate.mockReset();
      requireSetupAvailable.mockReset();
    },
    close: async () => {
      await app.close();
    },
  };
};

const createStrictAwareMockFn = (label: string, strict: boolean) => {
  const failureMessage = `Called a mock function without a mock implementation (${label})`;
  return vitest.fn(() => {
    if (strict) {
      assert.fail(failureMessage);
    }
  });
};

const collectPrototypeKeys = (instance: object, rootPrototype: object | null): Set<string> => {
  const names = new Set(Object.getOwnPropertyNames(instance));
  let current = rootPrototype;
  while (current && current !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(current)) {
      names.add(key);
    }
    current = Object.getPrototypeOf(current);
  }
  names.delete('constructor');
  return names;
};

export const automock = <T>(
  Dependency: new (...args: any[]) => T,
  options?: {
    args?: ConstructorParameters<new (...args: any[]) => T>;
    strict?: boolean;
  },
): AutoMocked<T> => {
  const strict = options?.strict ?? true;
  const instance = new Dependency(...(options?.args ?? []));
  const stubbed: Record<string, unknown> = {};
  const registeredMocks: Mock[] = [];

  for (const property of collectPrototypeKeys(instance as object, Dependency.prototype)) {
    try {
      const value = instance[property as keyof T];
      if (typeof value === 'function') {
        const fn = createStrictAwareMockFn(`${Dependency.name}.${property}`, strict);
        stubbed[property] = fn;
        registeredMocks.push(fn);
      }
    } catch {
      // Ignore getters that depend on uninitialized runtime state during construction.
    }
  }

  const mocked = stubbed as AutoMocked<T>;
  mocked.resetAllMocks = () => {
    for (const fn of registeredMocks) {
      fn.mockReset();
    }
  };

  return mocked;
};

export const mockBaseService = <T extends BaseService>(service: new (...args: any[]) => T) =>
  automock(service, { args: [{ setContext: () => {} }], strict: false });

export const newSignInSecurityMock = () => ({
  attempt: vitest.fn<SignInSecurityService['attempt']>(async (_kind, _principal, _details, verify) =>
    verify(),
  ) as Mocked<Pick<SignInSecurityService, 'attempt'>>['attempt'],
  failed: vitest.fn<SignInSecurityService['failed']>(),
  succeeded: vitest.fn<SignInSecurityService['succeeded']>(),
  signedIn: vitest.fn<SignInSecurityService['signedIn']>(),
});

const createDatabaseRepositoryMock = (
  databaseStub: Record<string, never>,
  loggerStub: { setContext: () => void },
  configStub: { getEnv: () => Record<string, never> },
) => {
  const dbMock = automock(DatabaseRepository, {
    args: [databaseStub, loggerStub, configStub],
    strict: false,
  });

  dbMock.withLock.mockImplementation((_type, fn) => fn());
  dbMock.withSharedLock.mockImplementation((_type, fn) => fn());
  dbMock.isSchemaReady.mockResolvedValue(true);
  dbMock.withAssetMetadataLock.mockImplementation((_assetId, fn) => fn(undefined as never));
  dbMock.withAssetMetadataLocks.mockImplementation((_assetIds, fn) => fn(undefined as never));
  dbMock.withAssetSidecarLock.mockImplementation((_assetId, fn) => fn(undefined as never));
  dbMock.withAssetSidecarSessionLock.mockImplementation((_assetId, fn) => fn(undefined as never));
  dbMock.withLibraryFolderAlbumsLock.mockImplementation((_libraryId, fn) => fn());
  dbMock.withUserPreferencesLock.mockImplementation((_userId, fn) => fn(undefined as never));
  dbMock.withLockedKeyFileLock.mockImplementation((_userId, fn) => fn());
  dbMock.getPostgresVersion = vitest.fn().mockResolvedValue('19.0 (Debian 19.0-2.pgdg12+1)');
  dbMock.getPostgresVersionRange = vitest.fn().mockReturnValue('>=19.0.0 <20.0.0');
  dbMock.createExtension = vitest.fn().mockResolvedValue(void 0);

  return dbMock;
};

const configureUnitMockDefaults = (mocks: ServiceMocks): void => {
  mocks.map.getUserPlaces.mockResolvedValue([]);
  mocks.map.getAssetCommunities.mockResolvedValue([]);
  mocks.activity.getCommentLikes.mockResolvedValue([]);
  mocks.activity.getMentionedUsers.mockResolvedValue([]);
  mocks.albumUser.getCommentParents.mockResolvedValue([]);
  mocks.albumUser.createMentions.mockResolvedValue();
  mocks.foundFile.troubledAssetIds.mockResolvedValue(new Set());

  mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
  mocks.machineLearning.selectV3DesktopPool.mockImplementation((selection) => Promise.resolve(selection));
  mocks.machineLearning.cloudClipStorageKey.mockImplementation((modelKey) => Promise.resolve(modelKey));
  mocks.machineLearning.encodeTextBatch.mockImplementation(async (selection, texts, options) => {
    const encoded: string[] = [];
    for (const text of texts) {
      encoded.push(await mocks.machineLearning.encodeText(selection, text, options));
    }
    return encoded;
  });
  mocks.machineLearning.captureClipRead.mockResolvedValue({
    assertCurrent: () => Promise.resolve(),
    publish: (write) => write(),
  });
  mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.healthy);

  mocks.clusterGroup.create.mockResolvedValue(ClusterGroupFactory.create());
  mocks.integrityReport.getReportedWithoutFinding.mockResolvedValue([]);

  mocks.album.deleteCollection.mockResolvedValue({ access: [], childIds: [] });
  mocks.album.softDeleteAll.mockResolvedValue([]);
  mocks.album.getFolderAlbumSources.mockResolvedValue(new Map());
  mocks.album.getICloudSharedAlbums.mockResolvedValue(new Map());
  mocks.album.withMembershipWrite.mockImplementation(async (_ids, write) =>
    write(undefined as never, mocks.album as never),
  );
  mocks.albumSummary.getByIds.mockResolvedValue([]);
  mocks.album.getCovers.mockResolvedValue([]);
  mocks.albumSummary.getChangedAt.mockResolvedValue([]);

  mocks.legacyContact.getContact.mockResolvedValue(undefined);
  mocks.legacyContact.getReleasedWrapOwners.mockResolvedValue([]);
  mocks.legacyContact.getReleasedWrap.mockResolvedValue(undefined);
  mocks.legacyContact.getReleasedClaims.mockResolvedValue([]);
  mocks.legacyContact.withOwnerLock.mockImplementation((_ownerId, work) => work(mocks.legacyContact as never));
  mocks.legacyContact.revokeReleases.mockResolvedValue();
  mocks.legacyContact.removePartnership.mockResolvedValue();
  mocks.legacyContact.revokeUnfinishedReleases.mockResolvedValue([]);
  mocks.lockedEncryption.getOwnersSharingWith.mockResolvedValue([]);

  mocks.smartAlbum.getSmartBackedAlbumKinds.mockResolvedValue(new Map());
  mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set());

  mocks.user.getCloudProcessingOptOuts.mockResolvedValue(new Set());
  mocks.user.getLockedProfileImageSources.mockResolvedValue([]);
  mocks.assetJob.getOwnerId.mockResolvedValue(undefined);

  mocks.classification.getRuleAlbumIds.mockResolvedValue(new Set());
  mocks.classification.getRules.mockResolvedValue([]);
  mocks.classification.getEnabledRules.mockResolvedValue([]);
  mocks.classification.getRuleByAlbumId.mockResolvedValue(undefined);
  mocks.classification.recordAlbumRemovals.mockResolvedValue({
    added: 0,
    suggested: 0,
    removed: 0,
    unchanged: 0,
    tagged: [],
    untagged: [],
    placed: [],
    unplaced: [],
    locked: [],
    missing: [],
  });
  mocks.classification.recordAlbumAdditions.mockResolvedValue();

  mocks.partner.getAll.mockResolvedValue([]);
  mocks.personReset.getMergedCounts.mockResolvedValue(new Map());
  mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue([]);
  mocks.partnerOrigin.getPartnerCopyAssetIds.mockResolvedValue(new Set());
  mocks.partnerOrigin.getFollowers.mockResolvedValue([]);
  mocks.partnerOrigin.getLiveCopyIds.mockResolvedValue([]);
  mocks.partnerOrigin.getScopedRecipients.mockResolvedValue([]);
  mocks.partnerOrigin.getLivePartnerCopiesForBoardsSources.mockResolvedValue([]);
  mocks.partnerOrigin.isInPartnerScope.mockResolvedValue(true);
  mocks.partnerOrigin.shareGeneratedFiles.mockResolvedValue([]);
  mocks.partnerOrigin.shareSourceThumbnails.mockResolvedValue([]);
  mocks.partnerOrigin.getPeopleAwaitingSourceThumbnail.mockResolvedValue([]);
  mocks.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => write());
  mocks.partnerOrigin.withPersonOrigin.mockImplementation(async (_owner, _group, write) => write(undefined));
  mocks.partnerOrigin.getPersonCopies.mockResolvedValue([]);
  mocks.partnerOrigin.getPersonFollowers.mockResolvedValue([]);
  mocks.partnerOrigin.withOwnerTagEdit.mockImplementation(async (_owner, write) => write());
  mocks.partnerOrigin.getSyncedSpaceUserIds.mockResolvedValue([]);
  mocks.partnerOrigin.getSyncedSpaceIdsForAlbum.mockResolvedValue([]);
  mocks.partnerOrigin.getSpaceSyncsForAsset.mockResolvedValue([]);
  mocks.partnerOrigin.getSpaceLinkedAlbumIds.mockResolvedValue([]);
  mocks.partnerOrigin.getSpaceLinkedAlbumIdsHolding.mockResolvedValue([]);
  mocks.partnerOrigin.isSpaceLockedSyncEnabled.mockResolvedValue(false);
  mocks.partnerOrigin.getSpaceLockedSyncUserIds.mockResolvedValue([]);
  mocks.partnerOrigin.getSpaceUncopiedAssetIdsForOwner.mockResolvedValue([]);
  mocks.partnerOrigin.listFormerPartnersWithCopies.mockResolvedValue([]);

  mocks.asset.getSharedFavoriteIds.mockResolvedValue(new Set());
  mocks.asset.getICloudContributors.mockResolvedValue(void 0);
  mocks.asset.withMetadataUpdate.mockImplementation(async (_id, write) =>
    write(mocks.asset as never, mocks.access as never, undefined as never),
  );
  mocks.asset.withLivePhotoUpdate.mockImplementation(async (_id, _motion, write) =>
    write(mocks.asset as never, mocks.access as never),
  );

  mocks.person.getRelationships.mockResolvedValue([]);
  mocks.person.fillFamilyNames.mockResolvedValue([]);
  mocks.person.renameFamilyNames.mockResolvedValue([]);
  mocks.person.getOwnPeople.mockResolvedValue([]);
  mocks.person.getFamilyTreePeople.mockResolvedValue([]);
  mocks.person.withMergeWrite.mockImplementation(async (write) => write());
  mocks.person.getFaceFolderExcludedAssetIds.mockResolvedValue(new Set());
  mocks.person.markFaceFolderExcludedDetected.mockResolvedValue(0);
  mocks.person.getMissingThumbnailsForAssets.mockResolvedValue([]);

  mocks.itemShare.withTransaction.mockImplementation(async (callback) =>
    callback(mocks.itemShare as never, mocks.user as never, mocks.asset as never, mocks.access as never),
  );

  mocks.mlDestination.getRoute.mockImplementation((workload) =>
    Promise.resolve({ workload, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() }),
  );
  mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
  mocks.mlDestination.resolveRoute.mockResolvedValue([]);
  mocks.mlDestination.getRoutes.mockResolvedValue([]);
  mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 1, ready: 0 });
  mocks.mlDestination.getDesktopHelpers.mockResolvedValue([]);
  mocks.mlDestination.getDesktopChoices.mockResolvedValue({});
  mocks.mlDestination.getSpend.mockResolvedValue(0);
  mocks.mlDestination.recordProbe.mockResolvedValue();
  mocks.mlDestination.recordAccounting.mockResolvedValue();
  mocks.mlDestination.assertRecoveryAuthority.mockResolvedValue();
  mocks.mlDestination.assertEndpointAuthority.mockResolvedValue('test-authority');
  mocks.mlDestination.recoveryRegistry.mockResolvedValue(null);
};

export const getMocks = (): ServiceMocks => {
  const loggerStub = { setContext: () => {} };
  const configStub = { getEnv: () => ({}) };
  const databaseStub = {};
  const databaseMock = createDatabaseRepositoryMock(databaseStub, loggerStub, configStub);

  const mocks: ServiceMocks = {
    access: newAccessRepositoryMock(),
    logger: automock(LoggingRepository, { args: [undefined, configStub], strict: false }),
    cron: automock(CronRepository, { args: [undefined, loggerStub] }),
    crypto: newCryptoRepositoryMock(),
    activity: automock(ActivityRepository),
    adminAudit: automock(AdminAuditRepository, { strict: false }),
    accountEvent: automock(AccountEventRepository, { strict: false }),
    signInSecurity: newSignInSecurityMock(),
    album: automock(AlbumRepository, { args: [databaseStub], strict: false }),
    albumSummary: automock(AlbumSummaryRepository, { args: [databaseStub], strict: false }),
    albumUser: automock(AlbumUserRepository),
    asset: newAssetRepositoryMock(),
    assetDevelop: automock(AssetDevelopRepository, { args: [databaseStub], strict: false }),
    assetEdit: automock(AssetEditRepository, { args: [databaseStub] }),
    assetFile: automock(AssetFileRepository),
    assetJob: automock(AssetJobRepository, { args: [databaseStub] }),
    assetRestoration: automock(AssetRestorationRepository),
    classification: automock(ClassificationRepository, { args: [databaseStub], strict: false }),
    clusterGroup: automock(ClusterGroupRepository, { args: [databaseStub] }),
    app: automock(AppRepository, { strict: false }),
    config: newConfigRepositoryMock(),
    database: databaseMock,
    downloadRepository: automock(DownloadRepository, { strict: false }),
    duplicateRepository: automock(DuplicateRepository, { args: [databaseStub] }),
    email: automock(EmailRepository, { args: [loggerStub] }),
    event: automock(EventRepository, { args: [undefined, undefined, loggerStub], strict: false }),
    forkSchema: newForkSchemaRepositoryMock(),
    integrityReport: automock(IntegrityRepository, { strict: false }),
    job: newJobRepositoryMock(),
    apiKey: automock(ApiKeyRepository),
    library: automock(LibraryRepository, { strict: false }),
    lockedKey: automock(LockedKeyRepository),
    lockedEncryption: automock(LockedEncryptionRepository, { args: [databaseStub], strict: false }),
    legacyContact: automock(LegacyContactRepository, { args: [databaseStub], strict: false }),
    mediaHealth: automock(MediaHealthRepository, { args: [databaseStub], strict: false }),
    foundFile: automock(FoundFileRepository, { args: [databaseStub], strict: false }),
    passkey: automock(PasskeyRepository, { args: [databaseStub], strict: false }),
    phoneSignInCode: automock(PhoneSignInCodeRepository, { args: [databaseStub], strict: false }),
    speech: automock(SpeechRepository, { args: [databaseStub], strict: false }),
    oauthApp: automock(OAuthAppRepository, { args: [databaseStub], strict: false }),
    lockedFile: automock(LockedFileRepository, { args: [databaseStub], strict: false }),
    machineLearning: automock(MachineLearningRepository, { args: [loggerStub], strict: false }),
    map: automock(MapRepository, { args: [undefined, undefined, loggerStub] }),
    media: newMediaRepositoryMock(),
    mediaOperation: automock(MediaOperationRepository, { strict: false }),
    memory: automock(MemoryRepository),
    metadata: newMetadataRepositoryMock(),
    mlDestination: automock(MlDestinationRepository),
    move: automock(MoveRepository, { strict: false }),
    notification: automock(NotificationRepository),
    ocr: automock(OcrRepository, { args: [databaseStub], strict: false }),
    oauth: automock(OAuthRepository, { args: [loggerStub] }),
    partner: automock(PartnerRepository, { strict: false }),
    partnerOrigin: automock(PartnerOriginRepository, { args: [databaseStub], strict: false }),
    person: automock(PersonRepository, { args: [databaseStub], strict: false }),
    physicalFile: automock(PhysicalFileRepository, { strict: false }),
    physicalFileTrash: automock(PhysicalFileTrashRepository, { strict: false }),
    plugin: automock(PluginRepository, { strict: true, args: [databaseMock, loggerStub] }),
    process: automock(ProcessRepository),
    renderWorker: automock(RenderWorkerRepository, { strict: false }),
    frameleafCloud: automock(FrameleafCloudRepository, { args: [loggerStub], strict: false }),
    frameleafCloudMl: automock(FrameleafCloudMlRepository, { strict: false }),
    frameleafConsent: automock(FrameleafConsentRepository, { strict: false }),
    frameleafUserLicense: automock(FrameleafUserLicenseRepository, { strict: false }),
    frameleafAccount: automock(FrameleafAccountRepository, { strict: false }),
    hardwareProbe: automock(HardwareProbeRepository, { strict: false }),
    instanceIdentity: automock(InstanceIdentityRepository, { strict: false }),
    search: automock(SearchRepository, { args: [databaseStub], strict: false }),
    serverInfo: automock(ServerInfoRepository, { args: [undefined, loggerStub], strict: false }),
    smartAlbum: automock(SmartAlbumRepository, { args: [databaseStub], strict: false }),
    session: automock(SessionRepository),
    sharedLink: automock(SharedLinkRepository),
    sharedLinkAsset: automock(SharedLinkAssetRepository),
    itemShare: automock(ItemShareRepository, { strict: false }),
    albumSource: automock(AlbumSourceRepository, { strict: false }),
    albumChangeRun: automock(AlbumChangeRunRepository, { strict: false }),
    personReset: automock(PersonResetRepository, { args: [databaseStub], strict: false }),
    albumCleanup: automock(AlbumCleanupRepository, { strict: false }),
    stack: automock(StackRepository),
    storage: newStorageRepositoryMock(),
    sync: automock(SyncRepository),
    syncCheckpoint: automock(SyncCheckpointRepository),
    systemMetadata: newSystemMetadataRepositoryMock(),
    tag: automock(TagRepository, { args: [databaseStub, loggerStub], strict: false }),
    trash: automock(TrashRepository),
    user: automock(UserRepository, { args: [databaseStub], strict: false }),
    versionHistory: automock(VersionHistoryRepository),
    videoStream: automock(VideoStreamRepository, { strict: false }),
    view: automock(ViewRepository),
    websocket: automock(WebsocketRepository, { args: [undefined, loggerStub], strict: false }),
    workflow: automock(WorkflowRepository, { strict: true }),
  };

  configureUnitMockDefaults(mocks);
  return mocks;
};

const wirePropertyDependencies = (
  Service: object,
  sut: object,
  mocks: ServiceMocks,
  overrides: Partial<ServiceOverrides>,
): void => {
  // eslint-disable-next-line unicorn/no-nonstandard-builtin-properties
  const entries: PropertyDepEntry[] = Reflect.getMetadata(PROPERTY_DEPS_METADATA, Service) ?? [];
  for (const { key, type } of entries) {
    switch (type) {
      case LockedEncryptionService: {
        Object.assign(sut, { [key]: newLockedEncryptionService(mocks) });
        break;
      }
      case SignInSecurityService: {
        Object.assign(sut, { [key]: overrides.signInSecurity ?? mocks.signInSecurity });
        break;
      }
      case AuthService: {
        Object.assign(sut, { [key]: newTestService(AuthService, mocks as unknown as Partial<ServiceOverrides>).sut });
        break;
      }
      case MediaHealthRepository: {
        Object.assign(sut, { [key]: mocks.mediaHealth });
        break;
      }
      case FoundFileRepository: {
        Object.assign(sut, { [key]: overrides.foundFile ?? mocks.foundFile });
        break;
      }
      case PasskeyRepository: {
        Object.assign(sut, { [key]: mocks.passkey });
        break;
      }
      case PhoneSignInCodeRepository: {
        Object.assign(sut, { [key]: mocks.phoneSignInCode });
        break;
      }
      case SpeechRepository: {
        Object.assign(sut, { [key]: mocks.speech });
        break;
      }
      case OAuthAppRepository: {
        Object.assign(sut, { [key]: mocks.oauthApp });
        break;
      }
      case RateLimitRepository: {
        Object.assign(sut, { [key]: { hit: vitest.fn().mockResolvedValue({ count: 1, resetSeconds: 60 }) } });
        break;
      }
    }
  }
};

export const newTestService = <T extends BaseService>(
  Service: Constructor<T, BaseServiceArgs>,
  overrides: Partial<ServiceOverrides> = {},
) => {
  const mocks = getMocks();

  const sut = new Service(
    overrides.logger ?? asRepo<LoggingRepository>(mocks.logger),
    overrides.access ?? (mocks.access as IAccessRepository as AccessRepository),
    overrides.activity ?? asRepo<ActivityRepository>(mocks.activity),
    overrides.adminAudit ?? asRepo<AdminAuditRepository>(mocks.adminAudit),
    overrides.accountEvent ?? asRepo<AccountEventRepository>(mocks.accountEvent),
    overrides.album ?? asRepo<AlbumRepository>(mocks.album),
    overrides.albumSummary ?? asRepo<AlbumSummaryRepository>(mocks.albumSummary),
    overrides.albumUser ?? asRepo<AlbumUserRepository>(mocks.albumUser),
    overrides.apiKey ?? asRepo<ApiKeyRepository>(mocks.apiKey),
    overrides.app ?? asRepo<AppRepository>(mocks.app),
    overrides.asset ?? asRepo<AssetRepository>(mocks.asset),
    overrides.assetDevelop ?? asRepo<AssetDevelopRepository>(mocks.assetDevelop),
    overrides.assetEdit ?? asRepo<AssetEditRepository>(mocks.assetEdit),
    overrides.assetFile ?? asRepo<AssetFileRepository>(mocks.assetFile),
    overrides.assetJob ?? asRepo<AssetJobRepository>(mocks.assetJob),
    overrides.assetRestoration ?? asRepo<AssetRestorationRepository>(mocks.assetRestoration),
    overrides.classification ?? asRepo<ClassificationRepository>(mocks.classification),
    overrides.clusterGroup ?? asRepo<ClusterGroupRepository>(mocks.clusterGroup),
    overrides.config ?? asRepo<ConfigRepository>(mocks.config),
    overrides.cron ?? asRepo<CronRepository>(mocks.cron),
    overrides.crypto ?? asRepo<CryptoRepository>(mocks.crypto),
    overrides.database ?? asRepo<DatabaseRepository>(mocks.database),
    overrides.downloadRepository ?? asRepo<DownloadRepository>(mocks.downloadRepository),
    overrides.duplicateRepository ?? asRepo<DuplicateRepository>(mocks.duplicateRepository),
    overrides.email ?? asRepo<EmailRepository>(mocks.email),
    overrides.event ?? asRepo<EventRepository>(mocks.event),
    overrides.forkSchema ?? asRepo<AssetChecksumRepository>(mocks.forkSchema),
    overrides.integrityReport ?? asRepo<IntegrityRepository>(mocks.integrityReport),
    overrides.job ?? asRepo<JobRepository>(mocks.job),
    overrides.library ?? asRepo<LibraryRepository>(mocks.library),
    overrides.machineLearning ?? asRepo<MachineLearningRepository>(mocks.machineLearning),
    overrides.map ?? asRepo<MapRepository>(mocks.map),
    overrides.media ?? asRepo<MediaRepository>(mocks.media),
    overrides.mediaOperation ?? asRepo<MediaOperationRepository>(mocks.mediaOperation),
    overrides.memory ?? asRepo<MemoryRepository>(mocks.memory),
    overrides.metadata ?? asRepo<MetadataRepository>(mocks.metadata),
    overrides.mlDestination ?? asRepo<MlDestinationRepository>(mocks.mlDestination),
    overrides.move ?? asRepo<MoveRepository>(mocks.move),
    overrides.notification ?? asRepo<NotificationRepository>(mocks.notification),
    overrides.oauth ?? asRepo<OAuthRepository>(mocks.oauth),
    overrides.ocr ?? asRepo<OcrRepository>(mocks.ocr),
    overrides.partner ?? asRepo<PartnerRepository>(mocks.partner),
    overrides.partnerOrigin ?? asRepo<PartnerOriginRepository>(mocks.partnerOrigin),
    overrides.person ?? asRepo<PersonRepository>(mocks.person),
    overrides.physicalFile ?? asRepo<PhysicalFileRepository>(mocks.physicalFile),
    overrides.physicalFileTrash ?? asRepo<PhysicalFileTrashRepository>(mocks.physicalFileTrash),
    overrides.plugin ?? asRepo<PluginRepository>(mocks.plugin),
    overrides.process ?? asRepo<ProcessRepository>(mocks.process),
    overrides.renderWorker ?? asRepo<RenderWorkerRepository>(mocks.renderWorker),
    overrides.frameleafCloud ?? asRepo<FrameleafCloudRepository>(mocks.frameleafCloud),
    overrides.frameleafCloudMl ?? asRepo<FrameleafCloudMlRepository>(mocks.frameleafCloudMl),
    overrides.frameleafConsent ?? asRepo<FrameleafConsentRepository>(mocks.frameleafConsent),
    overrides.frameleafUserLicense ?? asRepo<FrameleafUserLicenseRepository>(mocks.frameleafUserLicense),
    overrides.frameleafAccount ?? asRepo<FrameleafAccountRepository>(mocks.frameleafAccount),
    overrides.hardwareProbe ?? asRepo<HardwareProbeRepository>(mocks.hardwareProbe),
    overrides.instanceIdentity ?? asRepo<InstanceIdentityRepository>(mocks.instanceIdentity),
    overrides.search ?? asRepo<SearchRepository>(mocks.search),
    overrides.serverInfo ?? asRepo<ServerInfoRepository>(mocks.serverInfo),
    overrides.smartAlbum ?? asRepo<SmartAlbumRepository>(mocks.smartAlbum),
    overrides.session ?? asRepo<SessionRepository>(mocks.session),
    overrides.sharedLink ?? asRepo<SharedLinkRepository>(mocks.sharedLink),
    overrides.sharedLinkAsset ?? asRepo<SharedLinkAssetRepository>(mocks.sharedLinkAsset),
    overrides.itemShare ?? asRepo<ItemShareRepository>(mocks.itemShare),
    overrides.albumSource ?? asRepo<AlbumSourceRepository>(mocks.albumSource),
    overrides.albumChangeRun ?? asRepo<AlbumChangeRunRepository>(mocks.albumChangeRun),
    overrides.personReset ?? asRepo<PersonResetRepository>(mocks.personReset),
    overrides.albumCleanup ?? asRepo<AlbumCleanupRepository>(mocks.albumCleanup),
    overrides.stack ?? asRepo<StackRepository>(mocks.stack),
    overrides.storage ?? asRepo<StorageRepository>(mocks.storage),
    overrides.sync ?? asRepo<SyncRepository>(mocks.sync),
    overrides.syncCheckpoint ?? asRepo<SyncCheckpointRepository>(mocks.syncCheckpoint),
    overrides.systemMetadata ?? asRepo<SystemMetadataRepository>(mocks.systemMetadata),
    overrides.tag ?? asRepo<TagRepository>(mocks.tag),
    overrides.trash ?? asRepo<TrashRepository>(mocks.trash),
    overrides.user ?? asRepo<UserRepository>(mocks.user),
    overrides.versionHistory ?? asRepo<VersionHistoryRepository>(mocks.versionHistory),
    overrides.videoStream ?? asRepo<VideoStreamRepository>(mocks.videoStream),
    overrides.view ?? asRepo<ViewRepository>(mocks.view),
    overrides.websocket ?? asRepo<WebsocketRepository>(mocks.websocket),
    overrides.workflow ?? asRepo<WorkflowRepository>(mocks.workflow),
  );

  wirePropertyDependencies(Service, sut, mocks, overrides);

  return { sut, mocks };
};

export const newLockedEncryptionService = (mocks: ServiceMocks) =>
  new LockedEncryptionService(
    asRepo<LoggingRepository>(mocks.logger),
    asRepo<LockedKeyRepository>(mocks.lockedKey),
    asRepo<LockedEncryptionRepository>(mocks.lockedEncryption),
    asRepo<UserRepository>(mocks.user),
    asRepo<SessionRepository>(mocks.session),
    asRepo<JobRepository>(mocks.job),
    asRepo<CryptoRepository>(mocks.crypto),
    asRepo<WebsocketRepository>(mocks.websocket),
    asRepo<DatabaseRepository>(mocks.database),
    asRepo<LegacyContactRepository>(mocks.legacyContact),
  );

export const newLockedSealService = (mocks: ServiceMocks) =>
  new LockedSealService(
    asRepo<LoggingRepository>(mocks.logger),
    asRepo<LockedFileRepository>(mocks.lockedFile),
    asRepo<LockedKeyRepository>(mocks.lockedKey),
    asRepo<LockedEncryptionRepository>(mocks.lockedEncryption),
    asRepo<JobRepository>(mocks.job),
    asRepo<DatabaseRepository>(mocks.database),
    asRepo<WebsocketRepository>(mocks.websocket),
    asRepo<CronRepository>(mocks.cron),
    asRepo<SystemMetadataRepository>(mocks.systemMetadata),
  );

const encodeSinglePixelPng = (red: number, green: number, blue: number): Buffer => {
  const png = new PNG({ width: 1, height: 1 });
  png.data[0] = red;
  png.data[1] = green;
  png.data[2] = blue;
  png.data[3] = 255;
  return PNG.sync.write(png);
};

function* uniquePixelPngSequence(): Generator<Buffer> {
  for (let r = 0; r < 255; r++) {
    for (let g = 0; g < 255; g++) {
      for (let b = 0; b < 255; b++) {
        yield encodeSinglePixelPng(r, g, b);
      }
    }
  }
}

const pixelPngIterator = uniquePixelPngSequence();

export const newRandomImage = (): Buffer => {
  const next = pixelPngIterator.next();
  if (next.done || !next.value) {
    throw new Error('Ran out of random asset data');
  }
  return next.value;
};

const replaceDatabaseInUrl = (rawUrl: string, databaseName: string): string => {
  const parsed = new URL(rawUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.href;
};

const resolveTestPostgresUrl = (): string => process.env.FRAMELEAF_TEST_POSTGRES_URL!;

export const getKyselyDB = async (suffix?: string, log?: KyselyConfig['log']): Promise<Kysely<DB>> => {
  const postgresUrl = resolveTestPostgresUrl();
  const adminConnection = {
    connectionType: 'url',
    url: replaceDatabaseInUrl(postgresUrl, 'postgres'),
  } as DatabaseConnectionParams;
  const adminClient = createPostgres({ maxConnections: 1, connection: adminConnection });

  // Full UUID hex suffix prevents collisions across large parallel medium suites.
  const dbSuffix = suffix ?? randomUUID().replaceAll('-', '');
  const databaseName = `frameleaf_${dbSuffix}`;

  try {
    await adminClient.unsafe(`CREATE DATABASE ${databaseName} WITH TEMPLATE ${TEMPLATE_DATABASE} OWNER postgres;`);
  } finally {
    await adminClient.end();
  }

  return new Kysely<DB>({
    ...getKyselyConfig({ connectionType: 'url', url: replaceDatabaseInUrl(postgresUrl, databaseName) }),
    ...(log !== undefined ? { log } : {}),
  });
};

export const getActiveForkKyselyDB = async (suffix?: string, log?: KyselyConfig['log']): Promise<Kysely<DB>> =>
  getKyselyDB(suffix, log);

const createOneShotReadable = (content: string) =>
  new Readable({
    read() {
      this.push(content);
      this.push(null);
    },
  });

export const mockSpawn = vitest.fn((exitCode: number, stdout: string, stderr: string, error?: unknown) => {
  const child = {
    stdout: createOneShotReadable(stdout),
    stderr: createOneShotReadable(stderr),
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    exitCode,
    on: vitest.fn((event: string, listener: (...args: any[]) => void) => {
      if (event === 'close') {
        listener(0);
      } else if (event === 'error' && error) {
        listener(error);
      } else if (event === 'exit') {
        listener(exitCode);
      }
    }),
    kill: vitest.fn(),
  };

  return child as unknown as ChildProcessWithoutNullStreams;
});

export const mockDuplex =
  (onChunk?: (chunk: Buffer) => void) =>
  (command: string, exitCode: number, stdout: string, stderr: string, error?: unknown) => {
    const stream = new Duplex({
      write(chunk, _encoding, callback) {
        onChunk?.(chunk);
        callback();
      },
      read() {},
      final(callback) {
        callback();
      },
    });

    setImmediate(() => {
      if (error) {
        stream.destroy(error as Error);
      } else if (exitCode === 0) {
        stream.push(stdout);
        stream.push(null);
      } else {
        stream.destroy(new Error(`${command} non-zero exit code (${exitCode})\n${stderr}`));
      }
    });

    return stream;
  };

export async function* makeStream<T>(items: T[] = []): AsyncGenerator<T> {
  for (const item of items) {
    await Promise.resolve();
    yield item;
  }
}

export const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const deadline = performance.now() + ms;
    const poll = () => {
      if (performance.now() >= deadline) {
        resolve();
      } else {
        setTimeout(poll, 1);
      }
    };
    setTimeout(poll, ms);
  });

export const expectLocalisedSystemNotices = (emit: { mock: { calls: unknown[][] } }) => {
  for (const [eventName, payload] of emit.mock.calls) {
    if (eventName !== 'AdminNotify' && eventName !== 'PushNotify') {
      continue;
    }

    const notice = payload as { title: string; description?: string; body?: string; systemTemplate?: unknown };
    const expectedText = {
      title: notice.title,
      body: eventName === 'AdminNotify' ? notice.description : notice.body,
    };

    expect(notice.systemTemplate, `${eventName}: ${notice.title}`).toBeDefined();
    expect(renderSystemNotification(notice.systemTemplate, 'en', { title: '', body: '' })).toEqual(expectedText);
  }
};

export const expectNoSecretsInAccountEvents = (mock: { mock: { calls: unknown[][] } }, secrets: string[]) => {
  expect(mock.mock.calls.length).toBeGreaterThan(0);

  for (const [recordedEvent] of mock.mock.calls) {
    for (const fieldValue of Object.values(recordedEvent as Record<string, unknown>)) {
      if (typeof fieldValue !== 'string') {
        continue;
      }

      for (const secret of secrets) {
        expect(fieldValue).not.toContain(secret);
      }
      expect(fieldValue).not.toMatch(PATH_LIKE_PATTERN);
    }
  }
};
