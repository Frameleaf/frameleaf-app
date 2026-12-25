import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { DateTime } from 'luxon';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  SessionCreateDto,
  SessionCreateResponseDto,
  SessionResponseDto,
  SessionUpdateDto,
  mapSession,
} from 'src/dtos/session.dto.js';
import {
  AccountEventAction,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  Permission,
  QueueName,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';

const SESSION_TOKEN_BYTES = 32;
const UNKNOWN_DEVICE_LABEL = 'Unknown device';

interface DeviceDescriptor {
  id: string;
  deviceOS: string;
  deviceType: string;
}

const formatDeviceSubject = (device: Pick<DeviceDescriptor, 'deviceOS' | 'deviceType'>): string =>
  [device.deviceOS, device.deviceType].filter(Boolean).join(' · ') || UNKNOWN_DEVICE_LABEL;

@Injectable()
export class SessionService extends BaseService {
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;

  /**
   * Drops persisted PIN elevation for accounts with Locked key files on API worker startup,
   * since in-memory encryption keys do not survive process restarts.
   */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Api] })
  async onBootstrap(): Promise<void> {
    const userIds = await this.lockedEncryption.usersWithKeyFiles();
    for (const userId of userIds) {
      await this.sessionRepository.lockAll(userId);
      this.websocketRepository.clientSend('on_session_lock', userId);
    }
  }

  @OnJob({ name: JobName.SessionCleanup, queue: QueueName.BackgroundTask })
  async handleCleanup(): Promise<JobStatus> {
    const expired = await this.sessionRepository.cleanup();
    for (const entry of expired) {
      this.logger.verbose(`Deleted expired session token: ${entry.deviceOS}/${entry.deviceType}`);
    }

    this.logger.log(`Deleted ${expired.length} expired session tokens`);
    return JobStatus.Success;
  }

  async create(auth: AuthDto, dto: SessionCreateDto): Promise<SessionCreateResponseDto> {
    if (!auth.session) {
      throw new BadRequestException('This endpoint can only be used with a session token');
    }

    const parentSessionId = auth.session.id;
    const rawToken = this.cryptoRepository.randomBytesAsText(SESSION_TOKEN_BYTES);
    const tokenDigest = this.cryptoRepository.hashSha256(rawToken);
    const parentSignIn = await this.sessionRepository.getSignIn(parentSessionId);

    const created = await this.sessionRepository.create(
      {
        parentId: parentSessionId,
        userId: auth.user.id,
        expiresAt: dto.duration ? DateTime.now().plus({ seconds: dto.duration }).toJSDate() : null,
        deviceType: dto.deviceType,
        deviceOS: dto.deviceOS,
        token: tokenDigest,
      },
      undefined,
      parentSignIn ?? undefined,
    );

    if (parentSignIn?.source === 'frameleaf') {
      await this.inheritFrameleafSessionTag(parentSessionId, created.id);
    }

    return { ...mapSession(created), token: rawToken };
  }

  async getAll(auth: AuthDto): Promise<SessionResponseDto[]> {
    const rows = await this.sessionRepository.getByUserId(auth.user.id);
    const activeSessionId = auth.session?.id;
    return rows.map((entry) => mapSession(entry, activeSessionId));
  }

  async update(auth: AuthDto, id: string, dto: SessionUpdateDto): Promise<SessionResponseDto> {
    await this.requireAccess({ auth, permission: Permission.SessionUpdate, ids: [id] });

    const hasUpdates = Object.values(dto).some((value) => value !== undefined);
    if (!hasUpdates) {
      throw new BadRequestException('No fields to update');
    }

    const updated = await this.sessionRepository.update(id, {
      isPendingSyncReset: dto.isPendingSyncReset,
    });
    return mapSession(updated);
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AuthDeviceDelete, ids: [id] });

    const devicesBefore = await this.snapshotUserDevices(auth.user.id);
    await this.sessionRepository.delete(id);
    await this.eventRepository.emit('SessionDelete', { sessionId: id });
    await this.lockedEncryption.onSessionsLocked(auth.user.id);
    await this.logRevokedDevices(auth, devicesBefore, [id]);
  }

  async deleteAll(auth: AuthDto): Promise<void> {
    const userId = auth.user.id;
    const devicesBefore = await this.snapshotUserDevices(userId);
    const revokedIds = await this.sessionRepository.invalidateAll({
      userId,
      excludeId: auth.session?.id,
    });

    await this.emitSessionDeletions(revokedIds);
    await this.lockedEncryption.onSessionsLocked(userId);
    await this.logRevokedDevices(auth, devicesBefore, revokedIds);
  }

  async lock(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.SessionLock, ids: [id] });

    await this.sessionRepository.update(id, { pinExpiresAt: null });
    this.websocketRepository.clientSend('on_session_lock', id);
    await this.lockedEncryption.onSessionsLocked(auth.user.id);
  }

  @OnEvent({ name: 'AuthChangePassword' })
  async onAuthChangePassword({
    userId,
    currentSessionId,
    invalidateSessions,
  }: ArgOf<'AuthChangePassword'>): Promise<void> {
    await this.sessionRepository.lockAll(userId);
    this.websocketRepository.clientSend('on_session_lock', userId);

    // only an explicit no keeps the other devices signed in
    if (invalidateSessions !== false) {
      const revokedIds = await this.sessionRepository.invalidateAll({
        userId,
        excludeId: currentSessionId,
      });
      await this.emitSessionDeletions(revokedIds);
    }
    await this.lockedEncryption.onSessionsLocked(userId);
  }

  private async inheritFrameleafSessionTag(parentSessionId: string, childSessionId: string): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.FrameleafLinkAuthority, async () => {
      const parentTag = await this.frameleafAccountRepository.getSession(parentSessionId);
      const accountLink = parentTag ? await this.frameleafAccountRepository.getLinkByUser(parentTag.userId) : undefined;

      if (parentTag && accountLink?.sub === parentTag.sub) {
        await this.frameleafAccountRepository.tagSession({
          sessionId: childSessionId,
          userId: parentTag.userId,
          sid: parentTag.sid,
          sub: parentTag.sub,
          authTime: parentTag.authTime,
        });
        return;
      }

      await this.sessionRepository.delete(childSessionId);
      throw new UnauthorizedException('This Frameleaf sign-in ended. Sign in again.');
    });
  }

  private async emitSessionDeletions(sessionIds: string[]): Promise<void> {
    for (const sessionId of sessionIds) {
      await this.eventRepository.emit('SessionDelete', { sessionId });
    }
  }

  private async snapshotUserDevices(userId: string): Promise<DeviceDescriptor[]> {
    try {
      return await this.sessionRepository.getByUserId(userId);
    } catch (error) {
      this.logger.warn(`Could not read devices for the activity log before signing out: ${error}`);
      return [];
    }
  }

  private async logRevokedDevices(auth: AuthDto, devices: DeviceDescriptor[], revokedIds: string[]): Promise<void> {
    const revokedSet = new Set(revokedIds);
    for (const device of devices) {
      if (!revokedSet.has(device.id)) {
        continue;
      }

      await this.recordAccountEvent({
        userId: auth.user.id,
        sessionId: auth.session?.id ?? null,
        action: AccountEventAction.SessionRevoked,
        subject: formatDeviceSubject(device),
      });
    }
  }
}
