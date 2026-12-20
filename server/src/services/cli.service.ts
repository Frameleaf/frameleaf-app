import { Injectable } from '@nestjs/common';
import { isAbsolute, join } from 'node:path';
import type { schemaDiff } from '@frameleaf/sql-tools';
import type { MaintenanceAuthDto } from 'src/dtos/maintenance.dto.js';
import type { UserAdminResponseDto } from 'src/dtos/user.dto.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { mapUserAdmin } from 'src/dtos/user.dto.js';
import { MaintenanceAction, SystemMetadataKey } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { compareCodeUnits } from 'src/utils/compare.js';
import { loadInstanceIdentity, readCloudLink } from 'src/utils/frameleaf-cloud-gateway.js';
import { createMaintenanceLoginUrl, generateMaintenanceSecret } from 'src/utils/maintenance.js';
import { DEFAULT_SIGN_IN_REQUIREMENT } from 'src/utils/sign-in-policy.js';

type MigrationStatus = {
  name: string;
  status: 'applied' | 'missing' | 'deleted';
};

export type SchemaReport = {
  migrations: MigrationStatus[];
  drift: ReturnType<typeof schemaDiff>;
};

const LOWERCASE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BACKUP_VOUCH_DOMAIN = 'frameleaf-backup-machine-attach-v1';
const CLI_MAINTENANCE_ACTOR: MaintenanceAuthDto = { username: 'cli-admin' };
const SERVER_CLI_SOURCE = { source: 'server-cli' } as const;

const stripRelativePrefix = (folderPath: string): string =>
  folderPath.startsWith('./') ? folderPath.slice(2) : folderPath;

const buildMigrationStatuses = (diskEntries: string[], appliedEntries: { name: string }[]): MigrationStatus[] => {
  const presentOnDisk = new Set<string>();
  const statusByName = new Map<string, MigrationStatus['status']>();

  for (const entry of diskEntries) {
    if (!entry.endsWith('.js')) {
      continue;
    }
    const migrationName = entry.slice(0, -3);
    presentOnDisk.add(migrationName);
    statusByName.set(migrationName, 'missing');
  }

  for (const record of appliedEntries) {
    statusByName.set(record.name, presentOnDisk.has(record.name) ? 'applied' : 'deleted');
  }

  return Array.from(statusByName, ([name, status]) => ({ name, status })).sort((left, right) =>
    compareCodeUnits(left.name, right.name),
  );
};

@Injectable()
export class CliService extends BaseService {
  async schemaReport(): Promise<SchemaReport> {
    const migrationsDir = join(import.meta.dirname, '../schema/migrations');
    const diskEntries = await this.storageRepository.readdir(migrationsDir);
    const appliedEntries = await this.databaseRepository.getMigrations();
    const drift = await this.databaseRepository.getSchemaDrift();

    return {
      migrations: buildMigrationStatuses(diskEntries, appliedEntries),
      drift,
    };
  }

  async listUsers(): Promise<UserAdminResponseDto[]> {
    const accounts = await this.userRepository.getList({ withDeleted: true });
    return accounts.map((account) => mapUserAdmin(account));
  }

  async resetAdminPassword(
    promptUser: (admin: UserAdminResponseDto) => Promise<{
      newPassword: string | undefined;
      invalidateSessions: boolean;
    }>,
  ) {
    const adminAccount = await this.userRepository.getAdmin();
    if (!adminAccount) {
      throw new Error('Admin account does not exist');
    }

    const answer = await promptUser(mapUserAdmin(adminAccount));
    const plainPassword = answer.newPassword || this.cryptoRepository.randomBytesAsText(24);
    const passwordHash = await this.cryptoRepository.hashBcrypt(plainPassword, SALT_ROUNDS);

    await this.userRepository.update(adminAccount.id, { password: passwordHash });

    if (answer.invalidateSessions) {
      // CLI runs without websocket push; deleting sessions signs out open clients on their next request.
      await this.sessionRepository.invalidateAll({ userId: adminAccount.id });
    }

    return {
      admin: adminAccount,
      password: plainPassword,
      provided: Boolean(answer.newPassword),
    };
  }

  async disablePasswordLogin(): Promise<void> {
    await this.setPasswordLoginEnabled(false);
  }

  async enablePasswordLogin(): Promise<void> {
    await this.setPasswordLoginEnabled(true);
  }

  async disableOAuthLogin(): Promise<void> {
    await this.setOAuthLoginEnabled(false);
  }

  async enableOAuthLogin(): Promise<void> {
    await this.setOAuthLoginEnabled(true);
  }

  /** Restores the default sign-in policy to recover from owner lockouts. */
  async resetSignInPolicy(): Promise<void> {
    await this.updateConfigExclusively((draft) => {
      draft.signInPolicy.require = DEFAULT_SIGN_IN_REQUIREMENT;
    }, SERVER_CLI_SOURCE);
  }

  /**
   * FL-1673: signs a short-lived statement vouching for the co-located Manager backup machine
   * under the `frameleaf-backup-machine-attach-v1` contract.
   */
  async vouchForBackupMachine(machineInstanceId: string, issuedAtDate = new Date()) {
    if (!LOWERCASE_UUID_PATTERN.test(machineInstanceId)) {
      throw new Error('That is not a backup machine id');
    }

    const cloudDeps = {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
    };

    const { link, linked } = await readCloudLink(cloudDeps);
    if (!linked || !link?.instanceId) {
      throw new Error('This server is not linked to Frameleaf Cloud');
    }

    await loadInstanceIdentity(cloudDeps);
    const signer = this.instanceIdentityRepository.currentSigner();
    if (!signer.signBytes) {
      throw new Error('The identity key cannot sign raw bytes');
    }

    const statement = {
      version: 1 as const,
      parentInstanceId: link.instanceId,
      machineInstanceId,
      issuedAt: issuedAtDate.toISOString(),
      signerKid: signer.kid,
    };
    const payload = `${BACKUP_VOUCH_DOMAIN}\n${JSON.stringify(statement)}`;
    const signature = Buffer.from(signer.signBytes(Buffer.from(payload, 'utf8'))).toString('base64url');
    return { statement, signature };
  }

  async disableMaintenanceMode(): Promise<{ alreadyDisabled: boolean }> {
    const existing = await this.systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode);
    if (!existing?.isMaintenanceMode) {
      return { alreadyDisabled: true };
    }

    const disabledState = { isMaintenanceMode: false as const };
    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, disabledState);
    await this.appRepository.sendOneShotAppRestart(disabledState);

    return { alreadyDisabled: false };
  }

  async enableMaintenanceMode(): Promise<{ authUrl: string; alreadyEnabled: boolean }> {
    const { server } = await this.getConfig({ withCache: true });
    const publicUrl = await this.getPublicUrl(server);
    const existing = await this.systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode);

    if (existing?.isMaintenanceMode) {
      const authUrl = await createMaintenanceLoginUrl(publicUrl, CLI_MAINTENANCE_ACTOR, existing.secret);
      return { authUrl, alreadyEnabled: true };
    }

    const secret = generateMaintenanceSecret();
    await this.systemMetadataRepository.set(SystemMetadataKey.MaintenanceMode, {
      isMaintenanceMode: true,
      secret,
      action: { action: MaintenanceAction.Start },
    });
    await this.appRepository.sendOneShotAppRestart({ isMaintenanceMode: true });

    const authUrl = await createMaintenanceLoginUrl(publicUrl, CLI_MAINTENANCE_ACTOR, secret);
    return { authUrl, alreadyEnabled: false };
  }

  async grantAdminAccess(email: string): Promise<void> {
    await this.setUserAdminRole(email, true);
  }

  async revokeAdminAccess(email: string): Promise<void> {
    await this.setUserAdminRole(email, false);
  }

  async getSampleFilePaths(): Promise<string[]> {
    const [assetSamples, personSamples, userSamples] = await Promise.all([
      this.assetRepository.getFileSamples(),
      this.personRepository.getFileSamples(),
      this.userRepository.getFileSamples(),
    ]);

    const collected = [
      ...personSamples.map((entry) => entry.thumbnailPath),
      ...userSamples.map((entry) => entry.profileImagePath),
      ...assetSamples.map((entry) => entry.path),
    ];

    return collected.filter((value): value is string => Boolean(value));
  }

  async migrateFilePaths(params: {
    oldValue: string;
    newValue: string;
    confirm: (data: { sourceFolder: string; targetFolder: string }) => Promise<boolean>;
  }): Promise<boolean> {
    const sourceFolder = stripRelativePrefix(params.oldValue);
    const targetFolder = params.newValue;

    if (!isAbsolute(targetFolder)) {
      throw new Error('Target media location must be an absolute path');
    }

    const confirmed = await params.confirm({ sourceFolder, targetFolder });
    if (!confirmed) {
      return false;
    }

    await this.databaseRepository.migrateFilePaths(sourceFolder, targetFolder);
    return true;
  }

  cleanup() {
    return this.databaseRepository.shutdown();
  }

  private async setPasswordLoginEnabled(enabled: boolean): Promise<void> {
    await this.updateConfigExclusively((draft) => {
      draft.passwordLogin.enabled = enabled;
    }, SERVER_CLI_SOURCE);
  }

  private async setOAuthLoginEnabled(enabled: boolean): Promise<void> {
    await this.updateConfigExclusively((draft) => {
      draft.oauth.enabled = enabled;
    }, SERVER_CLI_SOURCE);
  }

  private async setUserAdminRole(email: string, isAdmin: boolean): Promise<void> {
    const account = await this.userRepository.getByEmail(email);
    if (!account) {
      throw new Error('User does not exist');
    }

    await this.userRepository.update(account.id, { isAdmin });
  }
}
