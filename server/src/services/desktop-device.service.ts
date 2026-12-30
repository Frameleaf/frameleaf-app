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
  mergeDesktopWorkloadRates,
} from 'src/utils/desktop-gpu-policy.js';
import { stableServerId } from 'src/utils/frameleaf-server-identity.js';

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
      // FL-2198: every account may link a computer. Both names stay for apps that read them.
      enrollmentPolicy: auth.user.isAdmin ? 'administrators' : 'account-approved',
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
        renderAdmission: true,
        hardwareTranscode: true,
        supportedWorkloads: DESKTOP_V3_WORKLOAD_KEYS.filter((key) => key !== 'object-removal'),
      },
    };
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
    // First, so a server that cannot take the account does not keep a computer that can never work
    if (dto.mode === 'client-worker') await this.policy.enable(auth.user.id);
    // FL-2214: a computer removed by a release that left it on the household lists comes back without them
    const removed = (await this.repository.list(auth.user.id)).find(
      (device) => device.installationId === dto.installationId && device.revokedAt,
    );
    if (removed) await this.policy.removeOwn(auth.user.id, removed.id);
    const row = await this.repository.enroll(
      {
        userId: auth.user.id,
        installationId: dto.installationId,
        publicKey: dto.publicKey,
        name: dto.name,
        platform: dto.platform,
        architecture: dto.architecture,
        mode: dto.mode,
        state: 'preparing',
      },
      auth.session!.id,
    );
    if (!row) throw new ConflictException('desktop_identity_revoked_or_changed');
    if ((dto.hardwareProfile || dto.protocolVersion > 1) && this.systemMetadataRepository?.setEntry) {
      const workloadRates = mergeDesktopWorkloadRates(dto.hardwareProfile?.workloadRates);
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
          ...(Object.keys(workloadRates).length > 0 ? { workloadRates } : {}),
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
    const renderWorkerId = await this.renderWorkerIdOf(id);
    if (renderWorkerId) await this.renderWorkers?.revokeSessions(renderWorkerId);
  }

  async revoke(auth: AuthDto, id: string): Promise<void> {
    this.requirePhotoSession(auth);
    // Not found for another account's computer; also takes it off the household and video lists (FL-2214)
    await this.policy.removeOwn(auth.user.id, id);
    const renderWorkerId = await this.renderWorkerIdOf(id);
    if (renderWorkerId) {
      await this.renderWorkers?.revokeWorker(renderWorkerId);
      // The revoked worker stays revoked. Kept as this computer's link, it was found again when the computer was
      // paired again and refused every render admission; without it the next pairing enrols a new worker (FL-2214).
      await this.systemMetadataRepository.deleteEntry(
        DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey,
        'devices',
        id,
      );
    }
  }

  private async renderWorkerIdOf(deviceId: string): Promise<string | undefined> {
    const links = (await this.systemMetadataRepository.get(DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey)) as {
      devices?: Record<string, { renderWorkerId?: string }>;
    } | null;
    return links?.devices?.[deviceId]?.renderWorkerId;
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
