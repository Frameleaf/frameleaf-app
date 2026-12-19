import { ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { createPublicKey, verify } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import {
  DesktopAffinityConfigDto,
  DesktopAffinityUpdateDto,
  DesktopCapabilitiesDto,
  DesktopCategorySwitchesDto,
  DesktopDeviceDto,
  DesktopEnrollmentDto,
  DesktopEnrollmentSchema,
  enrollmentMessage,
} from 'src/dtos/desktop.dto.js';
import { SystemMetadataKey } from 'src/enum.js';
import { DesktopDeviceRepository, DesktopDeviceRow } from 'src/repositories/desktop-device.repository.js';
import { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import {
  DEFAULT_DESKTOP_AFFINITY_CONFIG,
  DEFAULT_DESKTOP_CATEGORY_SWITCHES,
  DESKTOP_AFFINITY_METADATA_KEY,
  DESKTOP_CATEGORIES_METADATA_KEY,
  DESKTOP_RENDER_LINK_METADATA_KEY,
  DESKTOP_TELEMETRY_METADATA_KEY,
  DESKTOP_V3_WORKLOAD_KEYS,
  DesktopAffinityConfigSchema,
  DesktopCategorySwitchesSchema,
} from 'src/utils/desktop-gpu-policy.js';
import { stableServerId } from 'src/utils/frameleaf-server-identity.js';
import { hasGpuWorkingBudgetApproval } from 'src/utils/gpu-working-budget-policy.js';

@Injectable()
export class DesktopDeviceService {
  constructor(
    private repository: DesktopDeviceRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private policy: DesktopAssistancePolicyService,
    @Optional() private renderWorkers?: RenderWorkerRepository,
  ) {}

  async capabilities(auth: AuthDto): Promise<DesktopCapabilitiesDto> {
    this.requirePhotoSession(auth);
    return {
      protocolVersion: 1,
      serverId: await stableServerId({ systemMetadataRepository: this.systemMetadataRepository }),
      enrollmentPolicy:
        !auth.user.isAdmin && (await this.policy.read(auth.user.id))?.memberApproved === true
          ? 'account-approved'
          : 'administrators',
      // workerAutoSetup: desktops set themselves up from the machine-learning settings alone
      // (docs/desktop-worker-setup-protocol.md in frameleaf-desktop).
      features: {
        enrollment: true,
        worker: false,
        workerSession: true,
        workerAutoSetup: true,
        // A claim may carry `reportWithdrawn: true` and is then told when a model was taken away from it.
        workerWithdrawalNotice: true,
        // A claim may carry `slots`, and a desktop may then hold several leases at once.
        workerConcurrentLeases: true,
        sources: false,
        nativeHost: false,
        workerProtocolV3: true,
        renderAdmission: await this.offersRenderAdmission(auth.user.id),
        hardwareTranscode: true,
        supportedWorkloads: [...DESKTOP_V3_WORKLOAD_KEYS],
      },
    };
  }

  /**
   * FL-2196: a desktop asks to render for as long as this says so. It is worth asking once, to have a worker an
   * administrator can approve, and again once one is approved.
   */
  private async offersRenderAdmission(userId: string): Promise<boolean> {
    if (!this.renderWorkers) return true;
    const links = (
      (await this.systemMetadataRepository.get(DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey)) as {
        devices?: Record<string, { renderWorkerId?: string }>;
      } | null
    )?.devices;
    const devices = (await this.repository.list(userId)).filter(({ revokedAt }) => !revokedAt);
    if (devices.length === 0) return true;
    for (const { id } of devices) {
      const workerId = links?.[id]?.renderWorkerId;
      const worker = workerId ? await this.renderWorkers.getWorker(workerId) : undefined;
      if (!worker || hasGpuWorkingBudgetApproval(worker)) return true;
    }
    return false;
  }

  async enroll(auth: AuthDto, input: DesktopEnrollmentDto): Promise<DesktopDeviceDto> {
    this.requirePhotoSession(auth);
    const dto = DesktopEnrollmentSchema.parse(input);
    if (Math.abs(Date.now() - dto.timestamp) > 120_000) throw new ForbiddenException('device_proof_expired');
    const serverId = await stableServerId({ systemMetadataRepository: this.systemMetadataRepository });
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(dto.publicKey, 'base64')]),
      format: 'der',
      type: 'spki',
    });
    if (
      !verify(
        null,
        Buffer.from(enrollmentMessage(serverId, auth.user.id, dto)),
        key,
        Buffer.from(dto.signature, 'base64'),
      )
    ) {
      throw new ForbiddenException('device_proof_invalid');
    }
    const permitted = auth.user.isAdmin || (await this.policy.read(auth.user.id))?.memberApproved === true;
    const row = await this.repository.enroll(
      {
        userId: auth.user.id,
        installationId: dto.installationId,
        publicKey: dto.publicKey,
        name: dto.name,
        platform: dto.platform,
        architecture: dto.architecture,
        mode: dto.mode,
        state: permitted ? 'preparing' : 'awaiting-approval',
      },
      auth.session!.id,
    );
    if (!row) throw new ConflictException('desktop_identity_revoked_or_changed');
    if (auth.user.isAdmin && dto.mode === 'client-worker') await this.policy.enable(auth.user.id);
    if ((dto.hardwareProfile || dto.protocolVersion > 1) && this.systemMetadataRepository?.setEntry) {
      await this.systemMetadataRepository.setEntry(
        DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey,
        'devices',
        row.id,
        {
          protocolVersion: dto.protocolVersion,
          sleepState: dto.hardwareProfile?.sleepState ?? 'awake',
          sleepingSince: null,
          updatedAt: new Date().toISOString(),
          ...(dto.hardwareProfile ? { hardwareProfile: dto.hardwareProfile } : {}),
        },
      );
    }
    if (
      (dto.capabilities?.includes('render') || dto.hardwareProfile?.proGpuPack.installed) &&
      this.systemMetadataRepository?.setEntry
    ) {
      const key = DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey;
      const request = { requestedAt: new Date().toISOString(), capabilities: dto.capabilities ?? ['render'] };
      // Pairing again keeps the render worker it already has, instead of adding one every time
      if (!(await this.systemMetadataRepository.mergeEntry(key, 'devices', row.id, request))) {
        await this.systemMetadataRepository.setEntry(key, 'devices', row.id, request);
      }
    }
    return this.map(row);
  }

  async getCategorySwitches(auth: AuthDto, deviceId: string): Promise<DesktopCategorySwitchesDto> {
    this.requirePhotoSession(auth);
    const devices = await this.repository.list(auth.user.id);
    if (!auth.user.isAdmin && devices.every((device) => device.id !== deviceId)) {
      throw new NotFoundException('Desktop device not found');
    }
    const stored = (await this.systemMetadataRepository.get(DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey)) as {
      devices?: Record<string, unknown>;
    } | null;
    const parsed = DesktopCategorySwitchesSchema.safeParse(
      stored?.devices?.[deviceId] ?? DEFAULT_DESKTOP_CATEGORY_SWITCHES,
    );
    return parsed.success ? parsed.data : DEFAULT_DESKTOP_CATEGORY_SWITCHES;
  }

  async setCategorySwitches(
    auth: AuthDto,
    deviceId: string,
    dto: DesktopCategorySwitchesDto,
  ): Promise<DesktopCategorySwitchesDto> {
    this.requirePhotoSession(auth);
    const devices = await this.repository.list(auth.user.id);
    if (!auth.user.isAdmin && devices.every((device) => device.id !== deviceId)) {
      throw new NotFoundException('Desktop device not found');
    }
    const parsed = DesktopCategorySwitchesSchema.parse(dto);
    await this.systemMetadataRepository.setEntry(
      DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey,
      'devices',
      deviceId,
      parsed,
    );
    return parsed;
  }

  async getAffinity(auth: AuthDto): Promise<DesktopAffinityConfigDto> {
    this.requirePhotoSession(auth);
    const stored = await this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
    const parsed = DesktopAffinityConfigSchema.safeParse(stored ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
    return parsed.success ? parsed.data : DEFAULT_DESKTOP_AFFINITY_CONFIG;
  }

  async setAffinity(auth: AuthDto, dto: DesktopAffinityUpdateDto): Promise<DesktopAffinityConfigDto> {
    this.requirePhotoSession(auth);
    if (!auth.user.isAdmin) {
      throw new ForbiddenException('desktop_admin_required');
    }
    const current = await this.getAffinity(auth);
    const next = DesktopAffinityConfigSchema.parse({
      ...current,
      ...dto,
      workloads: {
        ...current.workloads,
        ...dto.workloads,
      },
    });
    await this.systemMetadataRepository.set(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey, next as never);
    return next;
  }

  async list(auth: AuthDto): Promise<DesktopDeviceDto[]> {
    this.requirePhotoSession(auth);
    return (await this.repository.list(auth.user.id)).map((row) => this.map(row));
  }

  async endSession(auth: AuthDto, id: string): Promise<void> {
    this.requirePhotoSession(auth);
    if (!(await this.repository.endSession(auth.user.id, id))) throw new NotFoundException('Desktop device not found');
  }

  async revoke(auth: AuthDto, id: string): Promise<void> {
    this.requirePhotoSession(auth);
    if (!(await this.repository.revoke(auth.user.id, id))) throw new NotFoundException('Desktop device not found');
  }

  private requirePhotoSession(auth: AuthDto): void {
    if (!auth.session || auth.apiKey || auth.sharedLink || auth.system)
      throw new ForbiddenException('desktop_photo_session_required');
  }

  private map(row: DesktopDeviceRow): DesktopDeviceDto {
    return {
      id: row.id,
      installationId: row.installationId,
      name: row.name,
      platform: row.platform,
      architecture: row.architecture,
      mode: row.mode,
      state: row.state,
      createdAt: new Date(row.createdAt).toISOString(),
      revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
      routeEffects: { changed: [], preserved: 'all' },
    };
  }
}
