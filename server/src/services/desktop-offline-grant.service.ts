import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { OnEvent } from 'src/decorators.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DESKTOP_OFFLINE_GRANT_PREFIX, isDesktopOfflineGrantToken } from 'src/utils/desktop-offline-grant.js';
import { stableServerId } from 'src/utils/frameleaf-server-identity.js';

const GRANT_LIFETIME_MS = 12 * 60 * 60 * 1000;
export const MAX_OFFLINE_GRANTS = 1024;
export const MAX_OFFLINE_GRANTS_PER_USER = 16;
export const MAX_OFFLINE_GRANTS_PER_SESSION = 8;

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

type OfflineGrant = {
  sessionId: string;
  ownerId: string;
  serverId: string;
  createdAt: number;
  expiresAt: number;
};

export type DesktopOfflineGrantResponse = {
  token: string;
  expiresAt: string;
  serverId: string;
  userId: string;
};

/**
 * FL-2038: Issues and validates non-elevatable grants for Desktop Keep offline and Offline albums.
 * Grants are tied to a live interactive session (and revoked immediately when that session ends),
 * but always authenticate with `hasElevatedPermission: false` so a PIN unlock in the Photos window
 * can never expose Locked or rule-hidden items to offline sync or caching.
 */
@Injectable()
export class DesktopOfflineGrantService {
  private readonly grants = new Map<string, OfflineGrant>();

  constructor(
    private sessionRepository: SessionRepository,
    private systemMetadataRepository: SystemMetadataRepository,
  ) {}

  async issue(auth: AuthDto, now = Date.now()): Promise<DesktopOfflineGrantResponse> {
    if (!auth.session || auth.apiKey || auth.oauthApp || auth.sharedLink || auth.system || auth.desktopOfflineGrant) {
      throw new ForbiddenException('This route requires an interactive session');
    }

    const sessionId = auth.session.id;
    const ownerId = auth.user.id;
    const [resolved, serverId] = await Promise.all([
      this.sessionRepository.getOfflineGrantSession(sessionId, ownerId),
      stableServerId({ systemMetadataRepository: this.systemMetadataRepository }),
    ]);
    if (!resolved) {
      throw new UnauthorizedException('Invalid user token');
    }

    this.prune(now, sessionId, ownerId);

    const token = `${DESKTOP_OFFLINE_GRANT_PREFIX}${randomBytes(32).toString('base64url')}`;
    const expiresAt = now + GRANT_LIFETIME_MS;
    this.grants.set(digest(token), {
      sessionId,
      ownerId,
      serverId,
      createdAt: now,
      expiresAt,
    });

    return {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      serverId,
      userId: ownerId,
    };
  }

  async validateGrantToken(token: string, now = Date.now()): Promise<AuthDto> {
    if (!isDesktopOfflineGrantToken(token)) {
      throw new UnauthorizedException('Invalid offline grant');
    }

    const key = digest(token);
    const grant = this.grants.get(key);
    if (!grant || grant.expiresAt <= now) {
      if (grant) {
        this.grants.delete(key);
      }
      throw new UnauthorizedException('Invalid offline grant');
    }

    const [resolved, serverId] = await Promise.all([
      this.sessionRepository.getOfflineGrantSession(grant.sessionId, grant.ownerId),
      stableServerId({ systemMetadataRepository: this.systemMetadataRepository }),
    ]);
    if (!resolved || serverId !== grant.serverId) {
      this.grants.delete(key);
      throw new UnauthorizedException('Invalid offline grant');
    }

    return {
      user: resolved.user,
      session: {
        id: grant.sessionId,
        hasElevatedPermission: false,
        signIn: resolved.signIn,
      },
      desktopOfflineGrant: true,
    };
  }

  @OnEvent({ name: 'SessionDelete' })
  onSessionDelete({ sessionId }: ArgOf<'SessionDelete'>): void {
    for (const [key, grant] of this.grants) {
      if (grant.sessionId === sessionId) {
        this.grants.delete(key);
      }
    }
  }

  @OnEvent({ name: 'UserTrash' })
  onUserTrash({ id }: ArgOf<'UserTrash'>): void {
    this.evictUser(id);
  }

  @OnEvent({ name: 'UserDelete' })
  onUserDelete({ id }: ArgOf<'UserDelete'>): void {
    this.evictUser(id);
  }

  private evictUser(ownerId: string): void {
    for (const [key, grant] of this.grants) {
      if (grant.ownerId === ownerId) {
        this.grants.delete(key);
      }
    }
  }

  private prune(now: number, sessionId: string, ownerId: string): void {
    const sessionKeys: string[] = [];
    const userKeys: string[] = [];
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.grants.delete(key);
        continue;
      }
      if (grant.sessionId === sessionId) {
        sessionKeys.push(key);
      }
      if (grant.ownerId === ownerId) {
        userKeys.push(key);
      }
    }
    while (sessionKeys.length >= MAX_OFFLINE_GRANTS_PER_SESSION) {
      const oldest = sessionKeys.shift();
      if (oldest) {
        this.grants.delete(oldest);
        const userIndex = userKeys.indexOf(oldest);
        if (userIndex !== -1) {
          userKeys.splice(userIndex, 1);
        }
      }
    }
    while (userKeys.length >= MAX_OFFLINE_GRANTS_PER_USER) {
      const oldest = userKeys.shift();
      if (oldest) {
        this.grants.delete(oldest);
      }
    }
    // Bound total memory without letting any user's grants block another user (evict oldest globally).
    while (this.grants.size >= MAX_OFFLINE_GRANTS) {
      const oldest = this.grants.keys().next().value;
      if (!oldest) {
        break;
      }
      this.grants.delete(oldest);
    }
  }
}
