import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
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
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService } from 'src/services/auth.service.js';
import { sharedLinkStub } from 'test/fixtures/shared-link.stub.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

class TestController {
  @Authenticated({ public: true, setup: true })
  setupRoute() {}

  @Authenticated({ public: true })
  publicRoute() {}

  undecoratedRoute() {}

  @Authenticated()
  @OriginalTransfer()
  originalRoute() {}

  @Authenticated()
  thumbnailRoute() {}

  @Authenticated({ connect: true, permission: false })
  connectRoute() {}

  @Authenticated()
  @RemoteMediaCeiling()
  mediaRoute() {}

  @Authenticated({ public: true })
  @HomeNetworkOnly()
  workerInputRoute() {}

  @Authenticated()
  @RemoteSignInExempt()
  logoutRoute() {}

  @Authenticated()
  @PasswordChangeExempt()
  ownAccountRoute() {}

  @Authenticated({ public: true })
  @OriginalTransfer()
  publicOriginalRoute() {}
}

const contextFor = (handler: (...args: any[]) => unknown, request: Record<string, unknown> = {}) =>
  ({
    getHandler: () => handler,
    getClass: () => TestController,
    switchToHttp: () => ({ getRequest: () => ({ headers: {}, query: {}, path: '/', ...request }) }),
  }) as unknown as ExecutionContext;

describe(AuthGuard.name, () => {
  let sut: AuthGuard;
  let authService: AuthService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut: authService, mocks } = newTestService(AuthService));
    sut = new AuthGuard(mocks.logger as unknown as LoggingRepository, new Reflector(), authService);
  });

  it('derives the exact Connect audience from the request authority', async () => {
    const authenticate = vi.spyOn(authService, 'authenticate').mockResolvedValue({} as never);
    await sut.canActivate(
      contextFor(TestController.prototype.connectRoute, {
        path: '/api/connect/assets',
        secure: true,
        headers: { host: 'library.example:443' },
        query: { resource: 'https://other.example/api/connect' },
      }),
    );
    expect(authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ connect: true, connectResource: 'https://library.example/api/connect' }),
      }),
    );
  });

  it('opens only what choosing a new password takes while one is due (FL-2100)', async () => {
    const authenticate = vi.spyOn(authService, 'authenticate').mockResolvedValue({} as never);
    const exempt = async (handler: (...args: any[]) => unknown) => {
      authenticate.mockClear();
      await sut.canActivate(contextFor(handler));
      return authenticate.mock.calls[0][0].metadata.passwordChangeExempt;
    };
    await expect(exempt(TestController.prototype.ownAccountRoute)).resolves.toBe(true);
    await expect(exempt(TestController.prototype.thumbnailRoute)).resolves.toBe(false);
    for (const handler of [
      AuthController.prototype.logout,
      AuthController.prototype.changePassword,
      UserController.prototype.getMyUser,
      UserController.prototype.updateMyUser,
      UserController.prototype.getMyPreferences,
    ]) {
      await expect(exempt(handler)).resolves.toBe(true);
    }
  });

  describe('protected shared links', () => {
    beforeEach(() => {
      mocks.sharedLink.getByKey.mockResolvedValue({ ...sharedLinkStub.valid, password: 'password-hash' });
      mocks.crypto.serverKeyedHash.mockResolvedValue('current-unlock-token');
    });

    it('refuses a thumbnail before its protected link is unlocked', async () => {
      await expect(
        sut.canActivate(
          contextFor(AssetMediaController.prototype.viewAsset, {
            query: { key: 'protected-link' },
          }),
        ),
      ).rejects.toThrow('Password required');
    });

    it('allows media after its protected link is unlocked', async () => {
      await expect(
        sut.canActivate(
          contextFor(AssetMediaController.prototype.viewAsset, {
            query: { key: 'protected-link' },
            headers: { cookie: `${AuthCookie.SharedLinkToken}=current-unlock-token` },
          }),
        ),
      ).resolves.toBe(true);
    });

    it.each([SharedLinkController.prototype.getMySharedLink, SharedLinkController.prototype.sharedLinkLogin])(
      'allows the protected-link landing and login challenge: %s',
      async (handler) => {
        await expect(sut.canActivate(contextFor(handler, { query: { key: 'protected-link' } }))).resolves.toBe(true);
      },
    );
  });

  describe('setup routes', () => {
    it('should allow access while the server is awaiting its first admin', async () => {
      mocks.user.hasAdmin.mockResolvedValue(false);
      const authenticate = vitest.spyOn(authService, 'authenticate');

      await expect(sut.canActivate(contextFor(TestController.prototype.setupRoute))).resolves.toBe(true);

      expect(authenticate).not.toHaveBeenCalled();
    });

    it('should reject when setup is disabled', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ setup: { allow: false } }));
      mocks.user.hasAdmin.mockResolvedValue(false);

      await expect(sut.canActivate(contextFor(TestController.prototype.setupRoute))).rejects.toThrowError(
        'Admin setup is not available',
      );
    });

    it('should reject when the server already has an admin', async () => {
      mocks.user.hasAdmin.mockResolvedValue(true);

      await expect(sut.canActivate(contextFor(TestController.prototype.setupRoute))).rejects.toThrowError(
        'Admin setup is not available',
      );
    });
  });

  describe('public routes', () => {
    it('should not require setup availability', async () => {
      mocks.user.hasAdmin.mockResolvedValue(true);

      await expect(sut.canActivate(contextFor(TestController.prototype.publicRoute))).resolves.toBe(true);
    });
  });

  describe('undecorated routes', () => {
    it('should be rejected', async () => {
      const authenticate = vitest.spyOn(authService, 'authenticate');

      await expect(sut.canActivate(contextFor(TestController.prototype.undecoratedRoute))).rejects.toThrowError(
        'does not declare @Authenticated()',
      );

      expect(authenticate).not.toHaveBeenCalled();
    });
  });

  describe('remote access (FL-161)', () => {
    it('passes how the request arrived to authentication', async () => {
      const authenticate = vitest.spyOn(authService, 'authenticate').mockResolvedValue({} as never);

      await sut.canActivate(contextFor(TestController.prototype.thumbnailRoute, { frameleafVia: 'relay' }));

      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: 'relay' }) }),
      );
    });

    it('checks an original transfer against the relay rule, and nothing else', async () => {
      vitest.spyOn(authService, 'authenticate').mockResolvedValue({} as never);
      const requireOriginalTransfer = vitest.spyOn(authService, 'requireOriginalTransfer').mockResolvedValue();

      await sut.canActivate(contextFor(TestController.prototype.thumbnailRoute, { frameleafVia: 'relay' }));
      expect(requireOriginalTransfer).not.toHaveBeenCalled();

      await sut.canActivate(
        contextFor(TestController.prototype.originalRoute, { frameleafVia: 'relay', path: '/api/assets/1/original' }),
      );
      expect(requireOriginalTransfer).toHaveBeenCalledWith('relay', '/api/assets/1/original');
    });

    it('refuses an original over the relay by default', async () => {
      vitest.spyOn(authService, 'authenticate').mockResolvedValue({} as never);
      mocks.systemMetadata.get.mockResolvedValue(null as never);

      await expect(
        sut.canActivate(contextFor(TestController.prototype.originalRoute, { frameleafVia: 'relay' })),
      ).rejects.toThrow('not available through the Frameleaf relay');
      await expect(
        sut.canActivate(contextFor(TestController.prototype.originalRoute, { frameleafVia: 'wan' })),
      ).resolves.toBe(true);
      await expect(sut.canActivate(contextFor(TestController.prototype.originalRoute))).resolves.toBe(true);
    });

    it('keeps originals off the relay on a public route too (FL-1767)', async () => {
      const authenticate = vitest.spyOn(authService, 'authenticate');
      mocks.systemMetadata.get.mockResolvedValue(null as never);

      await expect(
        sut.canActivate(contextFor(TestController.prototype.publicOriginalRoute, { frameleafVia: 'relay' })),
      ).rejects.toThrow('not available through the Frameleaf relay');
      await expect(
        sut.canActivate(contextFor(TestController.prototype.publicOriginalRoute, { frameleafVia: 'lan' })),
      ).resolves.toBe(true);
      expect(authenticate).not.toHaveBeenCalled();
    });

    it('tells authentication that signing out is exempt from the remote sign-in rule, and nothing else', async () => {
      const authenticate = vitest.spyOn(authService, 'authenticate').mockResolvedValue({} as never);

      await sut.canActivate(contextFor(TestController.prototype.logoutRoute, { frameleafVia: 'relay' }));
      expect(authenticate).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: 'relay', remoteSignInExempt: true }) }),
      );

      await sut.canActivate(contextFor(TestController.prototype.thumbnailRoute, { frameleafVia: 'relay' }));
      expect(authenticate).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ remoteSignInExempt: false }) }),
      );
    });

    it('tells authentication which routes are thumbnails and previews (FL-1421)', async () => {
      const authenticate = vitest.spyOn(authService, 'authenticate').mockResolvedValue({} as never);

      await sut.canActivate(contextFor(TestController.prototype.mediaRoute));
      expect(authenticate).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ media: true }) }),
      );

      await sut.canActivate(contextFor(TestController.prototype.thumbnailRoute));
      expect(authenticate).toHaveBeenLastCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ media: false }) }),
      );
    });

    it('refuses a home-network route over remote access, public or not, whatever the settings (FL-161)', async () => {
      const authenticate = vitest.spyOn(authService, 'authenticate');

      for (const via of ['relay', 'wan'] as const) {
        await expect(
          sut.canActivate(contextFor(TestController.prototype.workerInputRoute, { frameleafVia: via })),
        ).rejects.toThrow('only available on the home network');
      }
      await expect(
        sut.canActivate(contextFor(TestController.prototype.workerInputRoute, { frameleafVia: 'lan' })),
      ).resolves.toBe(true);
      await expect(sut.canActivate(contextFor(TestController.prototype.workerInputRoute))).resolves.toBe(true);
      expect(authenticate).not.toHaveBeenCalled();
    });
  });
});
