import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { parseCookie } from 'cookie';
import { NextFunction, Request, Response } from 'express';
import { jwtVerify } from 'jose';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { IncomingHttpHeaders } from 'node:http';
import { dirname } from 'node:path';
import type { MaintenanceModeState } from 'src/types.js';
import { serverVersion } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  MaintenanceAuthDto,
  MaintenanceDetectInstallResponseDto,
  MaintenanceStatusResponseDto,
  SetMaintenanceModeDto,
} from 'src/dtos/maintenance.dto.js';
import { ServerConfigDto, ServerPingResponse, ServerVersionResponseDto } from 'src/dtos/server.dto.js';
import { AuthCookie, DatabaseLock, MaintenanceAction, SystemMetadataKey } from 'src/enum.js';
import { MaintenanceHealthRepository } from 'src/maintenance/maintenance-health.repository.js';
import { MaintenanceWebsocketRepository } from 'src/maintenance/maintenance-websocket.repository.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository, type HeldLock } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { BuddyBackupRecoveryService } from 'src/services/buddy-backup-recovery.service.js';
import { DatabaseBackupService, type DatabaseRestoreFence } from 'src/services/database-backup.service.js';
import { rebaseIndexHtml, requestBasePath } from 'src/utils/base-path.js';
import { buddyMaintenancePath, buddyMaintenanceState } from 'src/utils/buddy-backup-maintenance.js';
import { flushBuddyDirectory } from 'src/utils/buddy-backup-vault.js';
import { getConfig } from 'src/utils/config.js';
import { createMaintenanceLoginUrl, detectPriorInstall, maintenanceLoginHint } from 'src/utils/maintenance.js';
import { discoverMediaLocation } from 'src/utils/media-location.js';
import { resolvePublicUrl } from 'src/utils/public-url.js';

const MAINTENANCE_UI_PATH = '/maintenance';

@Injectable()
export class MaintenanceWorkerService {
  #secret: string | null = null;
  #reason: string | undefined;
  #restoreInProgress = false;
  #endInProgress = false;
  #status: MaintenanceStatusResponseDto = {
    active: true,
    action: MaintenanceAction.Start,
  };

  constructor(
    protected logger: LoggingRepository,
    private appRepository: AppRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private maintenanceWebsocketRepository: MaintenanceWebsocketRepository,
    private maintenanceHealthRepository: MaintenanceHealthRepository,
    private storageRepository: StorageRepository,
    private processRepository: ProcessRepository,
    private databaseRepository: DatabaseRepository,
    private databaseBackupService: DatabaseBackupService,
    private buddyRecovery: BuddyBackupRecoveryService,
  ) {
    this.logger.setContext(this.constructor.name);
  }

  mock(status: MaintenanceStatusResponseDto): void {
    this.#secret = 'secret';
    this.#status = status;
  }

  async init(): Promise<void> {
    const storedState = ((await buddyMaintenanceState(this.configRepository)) ??
      (await this.systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode))) as MaintenanceModeState & {
      isMaintenanceMode: true;
    };

    this.#secret = storedState.secret;
    this.#reason = storedState.action?.reason ?? undefined;
    this.#status = {
      active: true,
      action: storedState.action?.action ?? MaintenanceAction.Start,
    };

    StorageCore.setMediaLocation(this.detectMediaLocation());

    this.maintenanceWebsocketRepository.setAuthFn(async (client) => this.authenticate(client.request.headers));
    this.maintenanceWebsocketRepository.setStatusUpdateFn((status) => {
      this.#status = status;
      this.#reason = status.reason;
    });

    await this.logSecret();

    if (storedState.action) {
      void this.runAction(storedState.action);
    }
  }

  getSystemConfig(): ServerConfigDto {
    return { maintenanceMode: true } as ServerConfigDto;
  }

  getVersion(): ServerVersionResponseDto {
    return ServerVersionResponseDto.fromSemVer(serverVersion);
  }

  ping(): ServerPingResponse {
    return {
      res: 'pong',
      id: 'maintenance',
      linked: false,
      name: 'Frameleaf server (maintenance mode)',
      setup: 'complete',
      cloud: 'unavailable',
    };
  }

  ssr(excludePaths: string[]) {
    const { resourcePaths, basePath } = this.configRepository.getEnv();

    let rawHtml = '';
    try {
      rawHtml = readFileSync(resourcePaths.web.indexHtml).toString();
    } catch {
      this.logger.warn(`Unable to open ${resourcePaths.web.indexHtml}, skipping SSR.`);
    }
    const prefixedHtml = rebaseIndexHtml(rawHtml, basePath);

    return (request: Request, res: Response, next: NextFunction) => {
      const skip =
        request.url.startsWith('/api') ||
        request.method.toLowerCase() !== 'get' ||
        excludePaths.some((prefix) => request.url.startsWith(prefix));
      if (skip) {
        return next();
      }

      const mountPrefix = requestBasePath(request);
      if (!request.url.startsWith(MAINTENANCE_UI_PATH)) {
        const query = new URLSearchParams();
        const returnTarget = request.path.startsWith('/auth/') ? request.path : request.originalUrl;
        query.set('continue', `${mountPrefix}${returnTarget}`);
        return res.redirect(`${mountPrefix}${MAINTENANCE_UI_PATH}?${query}`);
      }

      res
        .status(200)
        .type('text/html')
        .header('Cache-Control', 'no-store')
        .send(mountPrefix ? prefixedHtml : rawHtml);
    };
  }

  detectMediaLocation(): string {
    return discoverMediaLocation(this.configRepository.getEnv().storage.mediaLocation, (candidate) =>
      this.storageRepository.existsSync(candidate),
    );
  }

  setStatus(status: MaintenanceStatusResponseDto): void {
    this.#status = status;
    const detailed = this.buildDetailedStatus();
    this.maintenanceWebsocketRepository.serverSend('MaintenanceStatus', detailed);
    this.maintenanceWebsocketRepository.clientSend('MaintenanceStatusV1', 'private', detailed);
    this.maintenanceWebsocketRepository.clientSend('MaintenanceStatusV1', 'public', this.buildPublicStatus());
  }

  async logSecret(): Promise<void> {
    const { server } = await this.loadConfig({ withCache: true });
    const publicBaseUrl = await resolvePublicUrl(server, {
      configRepository: this.configRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });

    const loginUrl = await createMaintenanceLoginUrl(
      publicBaseUrl,
      { username: 'frameleaf-admin' },
      this.requireSecret(),
    );
    this.logger.log(`\n\n🚧 Frameleaf is in maintenance mode. ${maintenanceLoginHint(loginUrl)}:\n${loginUrl}\n`);
  }

  async authenticate(headers: IncomingHttpHeaders): Promise<MaintenanceAuthDto> {
    const token = parseCookie(headers.cookie || '')[AuthCookie.MaintenanceToken];
    return this.login(token);
  }

  async status(potentiallyJwt?: string): Promise<MaintenanceStatusResponseDto> {
    try {
      await this.login(potentiallyJwt);
      return this.buildDetailedStatus();
    } catch {
      return this.buildPublicStatus();
    }
  }

  detectPriorInstall(): Promise<MaintenanceDetectInstallResponseDto> {
    return detectPriorInstall(this.storageRepository);
  }

  async login(jwt?: string): Promise<MaintenanceAuthDto> {
    if (!jwt) {
      throw new UnauthorizedException('Missing JWT Token');
    }

    try {
      const verified = await jwtVerify<MaintenanceAuthDto>(jwt, new TextEncoder().encode(this.requireSecret()));
      return verified.payload;
    } catch {
      throw new UnauthorizedException('Invalid JWT Token');
    }
  }

  claimAction(action: SetMaintenanceModeDto): void {
    const peerRestoreActive =
      this.#status.action === MaintenanceAction.RestoreDatabase && this.#status.task !== 'error';
    if (this.#restoreInProgress || peerRestoreActive) {
      throw new ConflictException('A database restore is running. Wait until it finishes or fails.');
    }

    if (action.action === MaintenanceAction.RestoreDatabase) {
      if (this.#endInProgress) {
        throw new ConflictException('This server is reopening. Wait until it restarts.');
      }
      this.#restoreInProgress = true;
    }

    if (action.action === MaintenanceAction.End) {
      if (this.#endInProgress) {
        throw new ConflictException('This server is reopening. Wait until it restarts.');
      }
      this.#endInProgress = true;
    }
  }

  releaseEnd(): void {
    this.#endInProgress = false;
  }

  async setAction(action: SetMaintenanceModeDto): Promise<void> {
    if (action.reason !== undefined) {
      this.#reason = action.reason ?? undefined;
      if (action.action === MaintenanceAction.Start || action.action === MaintenanceAction.SelectDatabaseRestore) {
        await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, {
          isMaintenanceMode: true,
          secret: this.requireSecret(),
          action: { action: action.action, reason: this.#reason },
        });
      }
    }

    this.setStatus({
      active: true,
      action: action.action,
    });

    await this.runAction(action);
  }

  async runAction(action: SetMaintenanceModeDto): Promise<void> {
    switch (action.action) {
      case MaintenanceAction.Start:
      case MaintenanceAction.SelectDatabaseRestore: {
        return;
      }
      case MaintenanceAction.End: {
        return this.endMaintenance();
      }
      case MaintenanceAction.RestoreDatabase: {
        return this.runRestoreDatabase(action);
      }
    }
  }

  async runRestoreDatabase(action: SetMaintenanceModeDto): Promise<void> {
    this.#restoreInProgress = true;
    let lock: HeldLock | null = null;
    let errorMessage: string | undefined;

    const verifyLock = async (): Promise<void> => {
      if (!lock || !(await lock.verify())) {
        throw new Error('Recovery lost its maintenance lock; retry in maintenance mode');
      }
    };

    try {
      lock = await this.databaseRepository.holdLock(DatabaseLock.MaintenanceOperation);
      if (!lock) {
        return;
      }

      this.logger.log(`Running maintenance action ${action.action}`);
      await verifyLock();

      await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, {
        isMaintenanceMode: true,
        secret: this.requireSecret(),
        action: {
          action: MaintenanceAction.Start,
          reason: this.#reason,
        },
      });

      if (action.buddyRecoveryId) {
        await this.executeBuddyRecovery(action, lock, verifyLock);
        return;
      }

      if (!action.restoreBackupFilename) {
        throw new Error("Expected restoreBackupFilename but it's missing!");
      }

      await this.restoreBackup(action.restoreBackupFilename, action.keepSafetyBackup !== false, {
        backendPid: lock.backendPid,
        assert: verifyLock,
      });
    } catch (error) {
      this.logger.error(`Encountered error running action: ${error}`);
      errorMessage = String(error);
    } finally {
      try {
        await lock?.release();
      } finally {
        this.#restoreInProgress = false;
        if (errorMessage !== undefined) {
          this.setStatus({
            active: true,
            action: action.action,
            task: 'error',
            error: errorMessage,
          });
        }
      }
    }
  }

  async assertCanEnd(): Promise<void> {
    if (await buddyMaintenanceState(this.configRepository)) {
      throw new ConflictException('Finish the staged Buddy recovery before reopening this server.');
    }
  }

  private requireSecret(): string {
    if (!this.#secret) {
      throw new Error('Secret is not initialised yet.');
    }
    return this.#secret;
  }

  private loadConfig(options: { withCache: boolean }) {
    return getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: this.systemMetadataRepository,
        logger: this.logger,
      },
      options,
    );
  }

  private buildDetailedStatus(): MaintenanceStatusResponseDto {
    return this.#reason === undefined ? this.#status : { ...this.#status, reason: this.#reason };
  }

  private buildPublicStatus(): MaintenanceStatusResponseDto {
    const copy = structuredClone(this.buildDetailedStatus());
    if (copy.error) {
      copy.error = 'Something went wrong, see logs!';
    }
    return copy;
  }

  private async executeBuddyRecovery(
    action: SetMaintenanceModeDto,
    lock: HeldLock,
    verifyLock: () => Promise<void>,
  ): Promise<void> {
    const maintenanceRecord = { isMaintenanceMode: true as const, secret: this.requireSecret(), action };

    if (action.restoreBackupFilename) {
      await this.buddyRecovery.restore(
        action.buddyRecoveryId!,
        () =>
          this.databaseBackupService.restoreDatabaseBackup(
            action.restoreBackupFilename!,
            (task, progress) => this.setStatus({ active: true, action: action.action, task, progress }),
            { keepSafetyBackup: true, fence: { backendPid: lock.backendPid, assert: verifyLock } },
          ),
        maintenanceRecord,
        verifyLock,
      );
    } else {
      await this.buddyRecovery.settings(action.buddyRecoveryId!, verifyLock);
    }

    await verifyLock();
    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, {
      isMaintenanceMode: true,
      secret: this.requireSecret(),
      action: { action: MaintenanceAction.Start },
    });

    await verifyLock();
    const stateFilePath = buddyMaintenancePath(this.configRepository);
    await rm(stateFilePath);
    await flushBuddyDirectory(dirname(stateFilePath));
    await this.setAction({ action: MaintenanceAction.End });
  }

  private async restoreBackup(filename: string, keepSafetyBackup: boolean, fence: DatabaseRestoreFence): Promise<void> {
    this.setStatus({
      active: true,
      action: MaintenanceAction.RestoreDatabase,
      task: 'ready',
      progress: 0,
    });

    await this.databaseBackupService.restoreDatabaseBackup(
      filename,
      (task, progress) =>
        this.setStatus({
          active: true,
          action: MaintenanceAction.RestoreDatabase,
          progress,
          task,
        }),
      { keepSafetyBackup, fence },
    );

    await fence.assert();
    await this.setAction({ action: MaintenanceAction.End });
  }

  private async endMaintenance(): Promise<void> {
    await this.assertCanEnd();
    const nextState: MaintenanceModeState = { isMaintenanceMode: false as const };
    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, nextState);

    this.maintenanceWebsocketRepository.clientBroadcast('AppRestartV1', nextState);
    this.maintenanceWebsocketRepository.serverSend('AppRestart', nextState);
    this.appRepository.exitApp();
  }
}
