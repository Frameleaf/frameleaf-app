import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumKind, Permission, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { BookmarkRepository } from 'src/repositories/bookmark.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AuthService } from 'src/services/auth.service.js';
import {
  DesktopOfflineGrantService,
  MAX_OFFLINE_GRANTS,
  MAX_OFFLINE_GRANTS_PER_USER,
} from 'src/services/desktop-offline-grant.service.js';
import { SearchService } from 'src/services/search.service.js';
import { searchAssetBuilder, searchAssetBuilderLegacy } from 'src/utils/database.js';
import { isDesktopOfflineGrantToken } from 'src/utils/desktop-offline-grant.js';
import { scriptedKysely } from 'test/scripted-kysely.js';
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

  it('caps active grants per user, evicts on UserTrash/UserDelete, and prevents cross-user saturation DoS', async () => {
    const otherUser = { ...owner, id: 'user-2', email: 'other@example.test' };
    sessionRepository.getOfflineGrantSession.mockImplementation((_sessionId: string, userId: string) =>
      Promise.resolve({
        user: userId === owner.id ? owner : otherUser,
        signIn,
      }),
    );

    const otherAuth = {
      user: otherUser,
      session: { id: 'other-session', hasElevatedPermission: false, signIn },
    } as unknown as AuthDto;
    const otherGrant = await service.issue(otherAuth, 1000);

    // Issuing more than MAX_OFFLINE_GRANTS_PER_USER across multiple sessions for user-1 evicts user-1's oldest only.
    const userTokens: string[] = [];
    for (let i = 0; i < MAX_OFFLINE_GRANTS_PER_USER + 2; i++) {
      const auth = {
        user: owner,
        session: { id: `session-${Math.floor(i / 4)}`, hasElevatedPermission: false, signIn },
      } as unknown as AuthDto;
      const issued = await service.issue(auth, 2000 + i);
      userTokens.push(issued.token);
    }
    await expect(service.validateGrantToken(userTokens[0]!, 3000)).rejects.toThrow(UnauthorizedException);
    await expect(service.validateGrantToken(userTokens.at(-1)!, 3000)).resolves.toMatchObject({
      user: { id: owner.id },
      desktopOfflineGrant: true,
    });
    await expect(service.validateGrantToken(otherGrant.token, 3000)).resolves.toMatchObject({
      user: { id: otherUser.id },
      desktopOfflineGrant: true,
    });

    // UserTrash and UserDelete immediately revoke all grants for that user without touching other users.
    service.onUserTrash({ id: owner.id } as never);
    await expect(service.validateGrantToken(userTokens.at(-1)!, 3000)).rejects.toThrow(UnauthorizedException);
    await expect(service.validateGrantToken(otherGrant.token, 3000)).resolves.toMatchObject({
      user: { id: otherUser.id },
    });

    const freshOwner = await service.issue(interactiveAuth, 4000);
    service.onUserDelete({ id: owner.id } as never);
    await expect(service.validateGrantToken(freshOwner.token, 5000)).rejects.toThrow(UnauthorizedException);
    await expect(service.validateGrantToken(otherGrant.token, 5000)).resolves.toMatchObject({
      user: { id: otherUser.id },
    });

    // Saturating the global table across many users never blocks a fresh user with 409 Conflict.
    sessionRepository.getOfflineGrantSession.mockImplementation((_sessionId: string, userId: string) =>
      Promise.resolve({
        user: { ...owner, id: userId },
        signIn,
      }),
    );
    for (let u = 0; u < Math.ceil(MAX_OFFLINE_GRANTS / 8) + 2; u++) {
      for (let s = 0; s < 8; s++) {
        await service.issue(
          {
            user: { ...owner, id: `bulk-user-${u}` },
            session: { id: `bulk-session-${u}-${s}`, hasElevatedPermission: false, signIn },
          } as unknown as AuthDto,
          10_000 + u * 10 + s,
        );
      }
    }
    const freshUserGrant = await service.issue(
      {
        user: { ...owner, id: 'fresh-user' },
        session: { id: 'fresh-session', hasElevatedPermission: false, signIn },
      } as unknown as AuthDto,
      50_000,
    );
    await expect(service.validateGrantToken(freshUserGrant.token, 51_000)).resolves.toMatchObject({
      user: { id: 'fresh-user' },
      desktopOfflineGrant: true,
    });
  });

  describe('Offline grant scope isolation (FL-2038)', () => {
    const grantAuth = {
      user: { ...owner, id: '00000000-0000-4000-8000-000000000001' },
      session: { id: 'session-1', hasElevatedPermission: false, signIn },
      desktopOfflineGrant: true as const,
    } as unknown as AuthDto;
    const albumId = '00000000-0000-4000-8000-0000000000a1';

    it('rejects ?assetId= and forces owned unlocked AlbumKind.Album on GET /api/albums and GET /api/albums/:id', async () => {
      const { sut: albumService, mocks } = newTestService(AlbumService);
      mocks.smartAlbum.getHiddenAlbumIds.mockResolvedValue(new Set());
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.album.getAll.mockResolvedValue([]);
      mocks.partnerOrigin.getOriginLabels.mockResolvedValue(new Map());
      mocks.partner.getAll.mockResolvedValue([]);

      await expect(albumService.getAll(grantAuth, { assetId: albumId })).rejects.toThrow(ForbiddenException);
      expect(mocks.album.getByAssetId).not.toHaveBeenCalled();

      await albumService.getAll(grantAuth, { shared: true, isOwned: false } as never);
      expect(mocks.album.getAll).toHaveBeenCalledWith(
        grantAuth.user.id,
        expect.objectContaining({
          isOwned: true,
          excludeLocked: true,
          kind: AlbumKind.Album,
          sharedOnly: false,
        }),
      );

      // GET /api/albums/:id refuses owned unlocked spaces for offline grants.
      mocks.access.album.checkUnlockedOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.updateThumbnails.mockResolvedValue(undefined);
      mocks.album.getById.mockResolvedValue({
        id: albumId,
        isLocked: false,
        kind: AlbumKind.Space,
        albumUsers: [],
        sharedLinks: [],
      } as never);
      await expect(albumService.get(grantAuth, albumId)).rejects.toThrow(BadRequestException);
    });

    it('forces owner-only scope, disables space content, and rejects albumSubtreeIds in search and album items', async () => {
      const { sut: searchService, mocks } = newTestService(SearchService);
      mocks.access.album.checkUnlockedOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });

      // Legacy search with albumIds forces owner-only userIds and disables space content expansion.
      await searchService.searchMetadata(grantAuth, { albumIds: [albumId] });
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          userIds: [grantAuth.user.id],
          lockedOwnerId: undefined,
          withSpaceContent: false,
        }),
      );

      // V3 search rejects albumSubtreeIds and sets ownerOnly + empty lockedOwnerId.
      await expect(
        searchService.resolveSearchScopeV3(grantAuth, { filter: { albumSubtreeIds: { any: [albumId] } } }),
      ).rejects.toThrow(BadRequestException);

      const resolved = await searchService.resolveSearchScopeV3(grantAuth, {
        filter: { albumIds: { any: [albumId] } },
      });
      expect(resolved.scope).toMatchObject({
        userIds: [grantAuth.user.id],
        lockedOwnerId: '',
        ownerOnly: true,
      });

      // Compiled SQL checks for search builders, access repository, and bookmark repository.
      const { db, queries } = scriptedKysely();
      try {
        const v3Confined = searchAssetBuilder(
          db,
          { filter: { albumIds: { any: [albumId] } } },
          { userIds: [grantAuth.user.id], lockedOwnerId: '', viewingUserId: grantAuth.user.id, ownerOnly: true },
        )
          .select('asset.id')
          .compile();
        expect(v3Confined.sql).toContain('"asset"."ownerId" = any(');

        const legacyNoSpace = searchAssetBuilderLegacy(db, {
          albumIds: [albumId],
          userIds: [grantAuth.user.id],
          withSpaceContent: false,
        })
          .select('asset.id')
          .compile();
        expect(legacyNoSpace.sql).toContain('"asset"."ownerId" = any(');
        expect(legacyNoSpace.sql).not.toContain('shared_space_album');

        const accessRepo = new AccessRepository(db);
        await accessRepo.album.checkUnlockedOwnerAccess(grantAuth.user.id, new Set([albumId]));
        const accessSql = queries.at(-1)?.sql ?? '';
        expect(accessSql).toContain('"album"."isLocked" = $');
        expect(accessSql).toContain('"album"."kind" = $');

        const bookmarkRepo = new BookmarkRepository(db);
        await bookmarkRepo.getAlbumAssets(grantAuth, albumId);
        const albumAssetsSql = queries.at(-1)?.sql ?? '';
        expect(albumAssetsSql).toContain('"asset"."ownerId" = $');
        expect(albumAssetsSql).toContain('album.kind = $');

        await bookmarkRepo.getForAlbum(grantAuth, albumId);
        const albumBookmarksSql = queries.at(-1)?.sql ?? '';
        expect(albumBookmarksSql).toContain('"bookmark"."ownerId" = $');
        expect(albumBookmarksSql).toContain('album.kind = $');
      } finally {
        await db.destroy();
      }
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
