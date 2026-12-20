import { Injectable } from '@nestjs/common';
import type {
  MaintenanceAuthDto,
  MaintenanceDetectInstallResponseDto,
  MaintenanceStatusResponseDto,
  SetMaintenanceModeDto,
} from 'src/dtos/maintenance.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { MaintenanceModeState } from 'src/types.js';
import type { SetupClient } from 'src/utils/frameleaf-setup-gate.js';
import { OnEvent } from 'src/decorators.js';
import { MaintenanceAction, SystemMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { buddyMaintenancePath } from 'src/utils/buddy-backup-maintenance.js';
import { writeBuddyFile } from 'src/utils/buddy-backup-vault.js';
import { whileClaimable } from 'src/utils/frameleaf-setup-gate.js';
import {
  createMaintenanceLoginUrl,
  detectPriorInstall,
  generateMaintenanceSecret,
  signMaintenanceJwt,
} from 'src/utils/maintenance.js';

const INACTIVE_MAINTENANCE_STATE: MaintenanceModeState = { isMaintenanceMode: false };

/**
 * Manages maintenance mode transitions outside of maintenance mode.
 */
@Injectable()
export class MaintenanceService extends BaseService {
  async getMaintenanceMode(): Promise<MaintenanceModeState> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode);
    return stored ?? INACTIVE_MAINTENANCE_STATE;
  }

  getMaintenanceStatus(): MaintenanceStatusResponseDto {
    return { active: false, action: MaintenanceAction.End };
  }

  detectPriorInstall(): Promise<MaintenanceDetectInstallResponseDto> {
    return detectPriorInstall(this.storageRepository);
  }

  async startMaintenance(action: SetMaintenanceModeDto, username: string): Promise<{ jwt: string }> {
    const secret = generateMaintenanceSecret();
    const nextState: MaintenanceModeState = { isMaintenanceMode: true, secret, action };

    if (action.buddyRecoveryId) {
      const recoveryFile = buddyMaintenancePath(this.configRepository);
      await writeBuddyFile(recoveryFile, JSON.stringify(nextState));
    }

    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, nextState);
    await this.eventRepository.emit('AppRestart', { isMaintenanceMode: true });

    const jwt = await signMaintenanceJwt(secret, { username });
    return { jwt };
  }

  async startRestoreFlow(client: SetupClient): Promise<{ jwt: string }> {
    return whileClaimable(this.setupGate, client, () =>
      this.startMaintenance({ action: MaintenanceAction.SelectDatabaseRestore }, 'admin'),
    );
  }

  @OnEvent({ name: 'AppRestart', server: true, priority: 100 })
  async onRestart(payload: ArgOf<'AppRestart'>, acknowledge?: (ok: 'ok') => void): Promise<void> {
    this.logger.log(`Restarting due to event... ${JSON.stringify(payload)}`);
    await this.websocketRepository.acknowledgeRestart(acknowledge);
    this.appRepository.exitApp();
  }

  async createLoginUrl(credentials: MaintenanceAuthDto, explicitSecret?: string): Promise<string> {
    const { server } = await this.getConfig({ withCache: true });
    const publicBaseUrl = await this.getPublicUrl(server);
    const signingSecret = explicitSecret ?? (await this.resolveActiveSecret());

    return createMaintenanceLoginUrl(publicBaseUrl, credentials, signingSecret);
  }

  private async resolveActiveSecret(): Promise<string> {
    const currentState = await this.getMaintenanceMode();
    if (!currentState.isMaintenanceMode) {
      throw new Error('Not in maintenance mode');
    }

    return currentState.secret;
  }
}
