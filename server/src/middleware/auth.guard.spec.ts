import { Reflector as MetadataReflector } from '@nestjs/core';
import { beforeEach, expect, suite, test, vi } from 'vitest';
import type { ExecutionContext as NestExecContext } from '@nestjs/common';
import type { LoggingRepository as LoggerRepo } from 'src/repositories/logging.repository.js';
import { AssetMediaController } from 'src/controllers/asset-media.controller.js';
import { AuthController } from 'src/controllers/auth.controller.js';
import { SharedLinkController } from 'src/controllers/shared-link.controller.js';
import { UserController } from 'src/controllers/user.controller.js';
import { AuthCookie } from 'src/enum.js';
import {
  AuthGuard,
  Authenticated,
  HomeNetworkOnly,
  OriginalTransfer,
  PasswordChangeExempt,
  RemoteSignInExempt,
} from 'src/middleware/auth.guard.js';
import { RemoteMediaCeiling } from 'src/middleware/rate-limit.guard.js';
import { AuthService as AuthSvc } from 'src/services/auth.service.js';
import { sharedLinkStub } from 'test/fixtures/shared-link.stub.js';
import { mockEnvData as buildEnvMock } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks as SvcMocks, newTestService as createTestSvc } from 'test/utils.js';

const SETUP_PUBLIC_OPTS = { setup: true, public: true } as const;
const OPEN_PUBLIC_OPTS = { public: true } as const;

class FixtureController {
  @Authenticated(SETUP_PUBLIC_OPTS)
  initialSetup() {}

  @Authenticated(OPEN_PUBLIC_OPTS)
  openEndpoint() {}

  unmarkedEndpoint() {}

  @Authenticated()
  @OriginalTransfer()
  originalDownload() {}

  @Authenticated()
  previewImage() {}

  @Authenticated({ connect: true, permission: false })
  connectEndpoint() {}

  @Authenticated()
  @RemoteMediaCeiling()
  rateLimitedMedia() {}

  @Authenticated(OPEN_PUBLIC_OPTS)
  @HomeNetworkOnly()
  localOnlyEndpoint() {}

  @Authenticated()
  @RemoteSignInExempt()
  signOutEndpoint() {}

  @Authenticated()
  @PasswordChangeExempt()
  accountMaintenance() {}

  @Authenticated({ sessionOnly: true })
  sessionOnlyEndpoint() {}

  @Authenticated(OPEN_PUBLIC_OPTS)
  @OriginalTransfer()
  publicOriginalDownload() {}
}

const buildHttpContext = (
  routeFn: (...args: any[]) => unknown,
  reqOverrides: Record<string, unknown> = {},
): NestExecContext => {
  const req = { headers: {}, query: {}, path: '/', ...reqOverrides };
  return {
    getHandler: () => routeFn,
    getClass: () => FixtureController,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as NestExecContext;
};

suite('AuthGuard', () => {
  let guard: AuthGuard;
  let auth: AuthSvc;
  let serviceMocks: SvcMocks;

  const initGuard = () => {
    const created = createTestSvc(AuthSvc);
    auth = created.sut;
    serviceMocks = created.mocks;
    guard = new AuthGuard(serviceMocks.logger as unknown as LoggerRepo, new MetadataReflector(), auth);
  };

  beforeEach(initGuard);

  test('computes the Connect resource audience from the request host authority', async () => {
    const authSpy = vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);

    await guard.canActivate(
      buildHttpContext(FixtureController.prototype.connectEndpoint, {
        path: '/api/connect/assets',
        secure: true,
        headers: { host: 'library.example:443' },
        query: { resource: 'https://other.example/api/connect' },
      }),
    );

    expect(authSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ connect: true, connectResource: 'https://library.example/api/connect' }),
      }),
    );
  });

  test('marks only password-change-exempt routes accordingly while a password change is due (FL-2100)', async () => {
    const authSpy = vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);
    const readExemptFlag = async (handler: (...args: any[]) => unknown) => {
      authSpy.mockClear();
      await guard.canActivate(buildHttpContext(handler));
      return authSpy.mock.calls[0][0].metadata.passwordChangeExempt;
    };

    await expect(readExemptFlag(FixtureController.prototype.accountMaintenance)).resolves.toBe(true);
    await expect(readExemptFlag(FixtureController.prototype.previewImage)).resolves.toBe(false);

    const exemptControllerHandlers = [
      AuthController.prototype.logout,
      AuthController.prototype.changePassword,
      UserController.prototype.getMyUser,
      UserController.prototype.updateMyUser,
      UserController.prototype.getMyPreferences,
    ];
    for (const handler of exemptControllerHandlers) {
      await expect(readExemptFlag(handler)).resolves.toBe(true);
    }
  });

  suite('password-protected shared links', () => {
    const setupProtectedLink = () => {
      serviceMocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.valid, password: 'password-hash' });
      serviceMocks.crypto.serverKeyedHash.mockResolvedValue('current-unlock-token');
    };
    beforeEach(setupProtectedLink);

    test('blocks media viewing before the protected link is unlocked', async () => {
      await expect(
        guard.canActivate(
          buildHttpContext(AssetMediaController.prototype.viewAsset, {
            query: { key: 'protected-link' },
          }),
        ),
      ).rejects.toThrow('Password required');
    });

    test('permits media viewing once the unlock cookie matches', async () => {
      await expect(
        guard.canActivate(
          buildHttpContext(AssetMediaController.prototype.viewAsset, {
            query: { key: 'protected-link' },
            headers: { cookie: `${AuthCookie.SharedLinkToken}=current-unlock-token` },
          }),
        ),
      ).resolves.toBe(true);
    });

    test.each([SharedLinkController.prototype.getMySharedLink, SharedLinkController.prototype.sharedLinkLogin])(
      'permits protected-link metadata and login challenge routes (%s)',
      async (handler) => {
        await expect(guard.canActivate(buildHttpContext(handler, { query: { key: 'protected-link' } }))).resolves.toBe(
          true,
        );
      },
    );
  });

  suite('first-admin setup routes', () => {
    const setupDeniedMsg = 'Admin setup is not available';

    test('allows access when no admin exists and setup is enabled', async () => {
      serviceMocks.user.hasAdmin.mockResolvedValue(false);
      const authSpy = vi.spyOn(auth, 'authenticate');

      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.initialSetup))).resolves.toBe(true);
      expect(authSpy).not.toHaveBeenCalled();
    });

    test('denies access when setup is disabled in environment config', async () => {
      serviceMocks.config.getEnv.mockReturnValue(buildEnvMock({ setup: { allow: false } }));
      serviceMocks.user.hasAdmin.mockResolvedValue(false);

      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.initialSetup))).rejects.toThrowError(
        setupDeniedMsg,
      );
    });

    test('denies access once an administrator account already exists', async () => {
      serviceMocks.user.hasAdmin.mockResolvedValue(true);

      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.initialSetup))).rejects.toThrowError(
        setupDeniedMsg,
      );
    });
  });

  suite('public and undecorated routes', () => {
    test('allows public routes even after admin setup is complete', async () => {
      serviceMocks.user.hasAdmin.mockResolvedValue(true);
      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.openEndpoint))).resolves.toBe(true);
    });

    test('rejects handlers missing @Authenticated() without invoking authentication', async () => {
      const authSpy = vi.spyOn(auth, 'authenticate');
      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.unmarkedEndpoint)),
      ).rejects.toThrowError('does not declare @Authenticated()');
      expect(authSpy).not.toHaveBeenCalled();
    });
  });

  suite('remote access enforcement (FL-161)', () => {
    test('forwards request arrival channel metadata to authenticate', async () => {
      const authSpy = vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);

      await guard.canActivate(buildHttpContext(FixtureController.prototype.previewImage, { frameleafVia: 'relay' }));

      expect(authSpy).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: 'relay' }) }),
      );
    });

    test('invokes requireOriginalTransfer exclusively on @OriginalTransfer routes', async () => {
      vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);
      const transferSpy = vi.spyOn(auth, 'requireOriginalTransfer').mockResolvedValue();

      await guard.canActivate(buildHttpContext(FixtureController.prototype.previewImage, { frameleafVia: 'relay' }));
      expect(transferSpy).not.toHaveBeenCalled();

      await guard.canActivate(
        buildHttpContext(FixtureController.prototype.originalDownload, {
          frameleafVia: 'relay',
          path: '/api/assets/1/original',
        }),
      );
      expect(transferSpy).toHaveBeenCalledWith('relay', '/api/assets/1/original');
    });

    test('blocks original transfers over the relay by default while permitting WAN and direct requests', async () => {
      vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);
      serviceMocks.systemMetadata.get.mockResolvedValue(null as never);

      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.originalDownload, { frameleafVia: 'relay' })),
      ).rejects.toThrow('not available through the Frameleaf relay');
      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.originalDownload, { frameleafVia: 'wan' })),
      ).resolves.toBe(true);
      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.originalDownload))).resolves.toBe(
        true,
      );
    });

    test('blocks original transfers over the relay on public routes too (FL-1767)', async () => {
      const authSpy = vi.spyOn(auth, 'authenticate');
      serviceMocks.systemMetadata.get.mockResolvedValue(null as never);

      await expect(
        guard.canActivate(
          buildHttpContext(FixtureController.prototype.publicOriginalDownload, { frameleafVia: 'relay' }),
        ),
      ).rejects.toThrow('not available through the Frameleaf relay');
      await expect(
        guard.canActivate(
          buildHttpContext(FixtureController.prototype.publicOriginalDownload, { frameleafVia: 'lan' }),
        ),
      ).resolves.toBe(true);
      expect(authSpy).not.toHaveBeenCalled();
    });

    test('sets remoteSignInExempt metadata only for @RemoteSignInExempt handlers', async () => {
      const authSpy = vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);

      await guard.canActivate(buildHttpContext(FixtureController.prototype.signOutEndpoint, { frameleafVia: 'relay' }));
      expect(authSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: 'relay', remoteSignInExempt: true }) }),
      );

      await guard.canActivate(buildHttpContext(FixtureController.prototype.previewImage, { frameleafVia: 'relay' }));
      expect(authSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ remoteSignInExempt: false }) }),
      );
    });

    test('sets media metadata flag only for @RemoteMediaCeiling handlers (FL-1421)', async () => {
      const authSpy = vi.spyOn(auth, 'authenticate').mockResolvedValue({} as never);

      await guard.canActivate(buildHttpContext(FixtureController.prototype.rateLimitedMedia));
      expect(authSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ media: true }) }),
      );

      await guard.canActivate(buildHttpContext(FixtureController.prototype.previewImage));
      expect(authSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ media: false }) }),
      );
    });

    test('blocks @HomeNetworkOnly routes over relay and WAN while allowing LAN and direct access (FL-161)', async () => {
      const authSpy = vi.spyOn(auth, 'authenticate');

      for (const via of ['relay', 'wan'] as const) {
        await expect(
          guard.canActivate(buildHttpContext(FixtureController.prototype.localOnlyEndpoint, { frameleafVia: via })),
        ).rejects.toThrow('only available on the home network');
      }
      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.localOnlyEndpoint, { frameleafVia: 'lan' })),
      ).resolves.toBe(true);
      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.localOnlyEndpoint))).resolves.toBe(
        true,
      );
      expect(authSpy).not.toHaveBeenCalled();
    });

    test('enforces @Authenticated({ sessionOnly: true }) by rejecting API keys and OAuth apps', async () => {
      vi.spyOn(auth, 'authenticate').mockResolvedValueOnce({
        user: { id: 'u1' },
        session: { id: 's1', hasElevatedPermission: false },
      } as never);
      await expect(guard.canActivate(buildHttpContext(FixtureController.prototype.sessionOnlyEndpoint))).resolves.toBe(
        true,
      );

      vi.spyOn(auth, 'authenticate').mockResolvedValueOnce({
        user: { id: 'u1' },
        apiKey: { id: 'k1', permissions: [] },
      } as never);
      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.sessionOnlyEndpoint)),
      ).rejects.toThrow('interactive session');

      vi.spyOn(auth, 'authenticate').mockResolvedValueOnce({
        user: { id: 'u1' },
        session: { id: 's1', hasElevatedPermission: false },
        oauthApp: { grantId: 'g1', clientId: 'c1', scopes: [] },
      } as never);
      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.sessionOnlyEndpoint)),
      ).rejects.toThrow('interactive session');

      vi.spyOn(auth, 'authenticate').mockResolvedValueOnce({
        user: { id: 'u1' },
        session: { id: 's1', hasElevatedPermission: false },
        desktopOfflineGrant: true,
      } as never);
      await expect(
        guard.canActivate(buildHttpContext(FixtureController.prototype.sessionOnlyEndpoint)),
      ).rejects.toThrow('interactive session');
    });
  });
});
