import { Inject, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { ClsModule } from 'nestjs-cls';
import { KyselyModule } from 'nestjs-kysely';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { commandsAndQuestions } from 'src/commands/index.js';
import { IWorker } from 'src/constants.js';
import { controllers } from 'src/controllers/index.js';
import { FrameleafWorker } from 'src/enum.js';
import { MaintenanceAuthGuard } from 'src/maintenance/maintenance-auth.guard.js';
import { MaintenanceHealthRepository } from 'src/maintenance/maintenance-health.repository.js';
import { MaintenanceWebsocketRepository } from 'src/maintenance/maintenance-websocket.repository.js';
import { MaintenanceWorkerController } from 'src/maintenance/maintenance-worker.controller.js';
import { MaintenanceWorkerService } from 'src/maintenance/maintenance-worker.service.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { ErrorInterceptor } from 'src/middleware/error.interceptor.js';
import { FileUploadInterceptor } from 'src/middleware/file-upload.interceptor.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { LibraryMoveFenceGuard } from 'src/middleware/library-move-fence.guard.js';
import { LoggingInterceptor } from 'src/middleware/logging.interceptor.js';
import { PrivateJsonCacheInterceptor } from 'src/middleware/private-json-cache.interceptor.js';
import { RateLimitFailureInterceptor, RateLimitGuard } from 'src/middleware/rate-limit.guard.js';
import { ServedMarkerInterceptor } from 'src/middleware/served-marker.interceptor.js';
import { type DatabasePoolRole, automaticDatabasePoolSize, readDatabasePoolSize } from 'src/queue/configuration.js';
import { QUEUE_EXECUTION_CAPACITY } from 'src/queue/types.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { BuddyBackupRepository } from 'src/repositories/buddy-backup.repository.js';
import { CloudBackupKeyRepository } from 'src/repositories/cloud-backup-key.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { repositories } from 'src/repositories/index.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { AuthService } from 'src/services/auth.service.js';
import { BuddyBackupRecoveryService } from 'src/services/buddy-backup-recovery.service.js';
import { CliService } from 'src/services/cli.service.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { DatabaseService } from 'src/services/database.service.js';
import { services } from 'src/services/index.js';
import { QueueService } from 'src/services/queue.service.js';
import { StorageService } from 'src/services/storage.service.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { configureUserAgent } from 'src/utils/fetch.js';

const common = [...repositories, ...services, GlobalExceptionFilter];

const commonMiddleware = [
  { provide: APP_FILTER, useClass: GlobalExceptionFilter },
  { provide: APP_PIPE, useClass: ZodValidationPipe },
  { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
  { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
  { provide: APP_INTERCEPTOR, useClass: ErrorInterceptor },
];

// FL-161: the rate limits run before authentication, so failed sign-ins and bad credentials count too.
const apiMiddleware = [
  FileUploadInterceptor,
  ...commonMiddleware,
  { provide: APP_GUARD, useClass: RateLimitGuard },
  { provide: APP_GUARD, useClass: AuthGuard },
  // FL-360: refuses library writes while a Frameleaf Manager library move holds the pause
  { provide: APP_GUARD, useClass: LibraryMoveFenceGuard },
  { provide: APP_INTERCEPTOR, useClass: LibraryMoveFenceGuard },
  // FL-161: counts a failed password (401) against the email or shared link it was tried for
  { provide: APP_INTERCEPTOR, useClass: RateLimitFailureInterceptor },
  // FL-1210: records that this release served a request, for Frameleaf Manager's update rollback
  { provide: APP_INTERCEPTOR, useClass: ServedMarkerInterceptor },
  { provide: APP_INTERCEPTOR, useClass: PrivateJsonCacheInterceptor },
];

const configRepository = new ConfigRepository();
const { cls, database, metrics } = configRepository.getEnv();

const moduleImports = (role: DatabasePoolRole) => [
  ClsModule.forRoot(cls.config),
  KyselyModule.forRootAsync({
    useFactory: () =>
      getKyselyConfig(
        database.config,
        metrics?.enabled,
        readDatabasePoolSize() ?? automaticDatabasePoolSize(role, QUEUE_EXECUTION_CAPACITY),
      ),
  }),
];

// eslint-disable-next-line unicorn/no-top-level-side-effects
configureUserAgent();

export class BaseModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(IWorker) private worker: FrameleafWorker,
    logger: LoggingRepository,
    private authService: AuthService,
    private eventRepository: EventRepository,
    private queueService: QueueService,
    private websocketRepository: WebsocketRepository,
  ) {
    logger.setAppName(this.worker);
  }

  async onModuleInit() {
    this.queueService.setServices(services);

    // FL-161: the handshake's origin is checked and its arrival (`frameleafVia`) read before the
    // session is, so remote access follows the same sign-in rule as every other request.
    this.websocketRepository.setAuthFn(async (client) => {
      const { auth, via } = await this.authService.authenticateWebsocket(client.request.headers);
      client.data.frameleafVia = via;
      return auth;
    });

    this.eventRepository.setup({ services });
    await this.eventRepository.emit('AppBootstrap');
  }

  async onModuleDestroy() {
    await this.eventRepository.emit('AppShutdown');
  }
}

@Module({
  imports: [...moduleImports('api'), ScheduleModule.forRoot()],
  controllers: [...controllers],
  providers: [...common, ...apiMiddleware, { provide: IWorker, useValue: FrameleafWorker.Api }],
})
export class ApiModule extends BaseModule {}

@Module({
  imports: [...moduleImports('maintenance')],
  controllers: [MaintenanceWorkerController],
  providers: [
    ConfigRepository,
    LoggingRepository,
    StorageRepository,
    ProcessRepository,
    DatabaseRepository,
    UserRepository,
    SystemMetadataRepository,
    AppRepository,
    MaintenanceHealthRepository,
    MaintenanceWebsocketRepository,
    DatabaseBackupService,
    MaintenanceWorkerService,
    BuddyBackupRepository,
    CloudBackupKeyRepository,
    BuddyBackupRecoveryService,
    ...commonMiddleware,
    { provide: APP_GUARD, useClass: MaintenanceAuthGuard },
    { provide: IWorker, useValue: FrameleafWorker.Maintenance },
  ],
})
export class MaintenanceModule {
  constructor(
    @Inject(IWorker) private worker: FrameleafWorker,
    logger: LoggingRepository,
    private maintenanceWorkerService: MaintenanceWorkerService,
  ) {
    logger.setAppName(this.worker);
  }

  async onModuleInit() {
    await this.maintenanceWorkerService.init();
  }
}

@Module({
  imports: [...moduleImports('microservices')],
  providers: [...common, { provide: IWorker, useValue: FrameleafWorker.Microservices }, SchedulerRegistry],
})
export class MicroservicesModule extends BaseModule {}

@Module({
  imports: [...moduleImports('admin')],
  providers: [...common, ...commandsAndQuestions, MaintenanceHealthRepository, SchedulerRegistry],
})
export class ImmichAdminModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    private service: CliService,
    private databaseService: DatabaseService,
    private jobRepository: JobRepository,
    private storageService: StorageService,
  ) {}

  async onModuleInit() {
    if (process.argv.includes('import-immich') || process.argv.includes('import-library')) {
      await this.databaseService.initialize({ allowInactiveImport: true });
    }
    this.storageService.initializeMediaLocation();
    this.jobRepository.setup(services);
  }

  async onModuleDestroy() {
    await this.service.cleanup();
  }
}
