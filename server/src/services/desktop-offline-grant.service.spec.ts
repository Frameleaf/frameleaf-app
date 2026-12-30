import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Permission, UserMetadataKey } from 'src/enum.js';
import { AuthService } from 'src/services/auth.service.js';
import { DesktopOfflineGrantService } from 'src/services/desktop-offline-grant.service.js';
import { isDesktopOfflineGrantToken } from 'src/utils/desktop-offline-grant.js';
import { newTestService } from 'test/utils.js';

const owner = { id: 'user-1', email: 'owner@example.test', isAdmin: false, shouldChangePassword: false };
const signIn = { source: 'frameleaf', methods: ['frameleaf'], level: 'verified', legacy: false };
const interactiveAuth = {
  user: owner,
  session: { id: 'session-1', hasElevatedPermission: true, signIn },
} as unknown as AuthDto;

describe(DesktopOfflineGrantService.name, () => {
  const sessionRepository = { getOfflineGrantSession: vi.fn() };
  const systemMetadataRepository = { get: vi.fn() };
  let service: DesktopOfflineGrantService;

  beforeEach(() => {
    vi.resetAllMocks();
    sessionRepository.getOfflineGrantSession.mockResolvedValue({ user: owner, signIn });
    systemMetadataRepository.get.mockResolvedValue({ id: 'server-1' });
    service = new DesktopOfflineGrantService(sessionRepository as never, systemMetadataRepository as never);
  });

  it('issues a non-elevatable grant even from an elevated interactive session', async () => {
    const issued = await service.issue(interactiveAuth, 1000);
    expect(isDesktopOfflineGrantToken(issued.token)).toBe(true);
    expect(issued.serverId).toBe('server-1');
    expect(issued.userId).toBe(owner.id);
    expect(Date.parse(issued.expiresAt)).toBeGreaterThan(1000);

    const resolved = await service.validateGrantToken(issued.token, 2000);
    expect(resolved).toEqual({
      user: owner,
      session: {
        id: 'session-1',
        hasElevatedPermission: false,
        signIn,
      },
      desktopOfflineGrant: true,
    });
  });

  it('rejects non-interactive credentials and grant-to-grant re-issuance', async () => {
    await expect(service.issue({ ...interactiveAuth, apiKey: {} as never })).rejects.toThrow(ForbiddenException);
    await expect(service.issue({ ...interactiveAuth, oauthApp: {} as never })).rejects.toThrow(ForbiddenException);
    await expect(service.issue({ ...interactiveAuth, sharedLink: {} as never })).rejects.toThrow(ForbiddenException);
    await expect(service.issue({ ...interactiveAuth, desktopOfflineGrant: true })).rejects.toThrow(ForbiddenException);
    await expect(service.issue({ user: owner } as unknown as AuthDto)).rejects.toThrow(ForbiddenException);
  });

  it('immediately revokes grants on SessionDelete without touching other sessions', async () => {
    const first = await service.issue(interactiveAuth, 1000);
    const secondAuth = {
      user: owner,
      session: { id: 'session-2', hasElevatedPermission: false, signIn },
    } as unknown as AuthDto;
    const second = await service.issue(secondAuth, 1000);

    service.onSessionDelete({ sessionId: 'session-1' });

    await expect(service.validateGrantToken(first.token, 2000)).rejects.toThrow(UnauthorizedException);
    await expect(service.validateGrantToken(second.token, 2000)).resolves.toMatchObject({
      session: { id: 'session-2', hasElevatedPermission: false },
      desktopOfflineGrant: true,
    });
  });

  it('rejects expired grants, deleted sessions, and server identity mismatches', async () => {
    const issued = await service.issue(interactiveAuth, 1000);
    const expiryMs = Date.parse(issued.expiresAt);

    await expect(service.validateGrantToken(issued.token, expiryMs)).rejects.toThrow(UnauthorizedException);

    const active = await service.issue(interactiveAuth, 1000);
    sessionRepository.getOfflineGrantSession.mockResolvedValueOnce(undefined);
    await expect(service.validateGrantToken(active.token, 2000)).rejects.toThrow(UnauthorizedException);

    const bound = await service.issue(interactiveAuth, 1000);
    systemMetadataRepository.get.mockResolvedValueOnce({ id: 'different-server' });
    await expect(service.validateGrantToken(bound.token, 2000)).rejects.toThrow(UnauthorizedException);
  });

  it('caps active grants per session by evicting the oldest grant for that session', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 9; i++) {
      const issued = await service.issue(interactiveAuth, 1000 + i);
      tokens.push(issued.token);
    }

    await expect(service.validateGrantToken(tokens[0]!, 2000)).rejects.toThrow(UnauthorizedException);
    await expect(service.validateGrantToken(tokens[8]!, 2000)).resolves.toMatchObject({
      desktopOfflineGrant: true,
    });
  });

  describe('AuthService.authenticate integration', () => {
    it('authenticates allowlisted reads with non-elevated hidden-content filtering and rejects elevation or non-allowlisted routes', async () => {
      const { sut: authService, mocks } = newTestService(AuthService);
      const grants = new DesktopOfflineGrantService(mocks.session as never, mocks.systemMetadata as never);
      (authService as unknown as { desktopOfflineGrants: DesktopOfflineGrantService }).desktopOfflineGrants = grants;

      mocks.session.getOfflineGrantSession.mockResolvedValue({ user: owner, signIn } as never);
      mocks.systemMetadata.get.mockResolvedValue({ id: 'server-1' } as never);
      mocks.user.getMetadata.mockResolvedValue([
        {
          userId: owner.id,
          key: UserMetadataKey.Preferences,
          value: {
            privacy: {
              hideNsfw: true,
              suppression: { tagIds: ['tag-1'], personIds: ['person-1'], petIds: [], scope: 'owned' },
            },
          },
        },
      ] as never);

      const issued = await grants.issue(interactiveAuth);

      // Allowed read route receives non-elevated auth with full hidden-content filter applied.
      const resolved = await authService.authenticate({
        headers: { authorization: `Bearer ${issued.token}` },
        queryParams: {},
        metadata: {
          adminRoute: false,
          sharedLinkRoute: false,
          permission: Permission.AssetRead,
          uri: '/api/search/metadata',
          method: 'POST',
        },
      });
      expect(resolved.desktopOfflineGrant).toBe(true);
      expect(resolved.session?.hasElevatedPermission).toBe(false);
      expect(resolved.hideNsfwAssets).toBe(true);
      expect(resolved.hiddenContent).toMatchObject({
        userId: owner.id,
        includeNsfw: false,
        tagIds: ['tag-1'],
        personIds: ['person-1'],
      });

      // PIN unlock and grant re-issuance are strictly refused even with a valid grant token.
      for (const [method, uri] of [
        ['POST', '/api/auth/session/unlock'],
        ['POST', '/api/desktop/offline-grant'],
        ['DELETE', '/api/assets'],
        ['GET', '/api/auth/status'],
      ] as const) {
        await expect(
          authService.authenticate({
            headers: { authorization: `Bearer ${issued.token}` },
            queryParams: {},
            metadata: { adminRoute: false, sharedLinkRoute: false, uri, method },
          }),
        ).rejects.toThrow(ForbiddenException);
      }
    });
  });
});
