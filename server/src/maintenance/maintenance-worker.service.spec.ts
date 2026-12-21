import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { SignJWT as JwtSigner } from 'jose';
import { beforeEach, expect, suite, test, vi } from 'vitest';
import { DatabaseLock, MaintenanceAction, SystemMetadataKey } from 'src/enum.js';
import { MaintenanceHealthRepository as HealthRepo } from 'src/maintenance/maintenance-health.repository.js';
import { MaintenanceWebsocketRepository as WsRepo } from 'src/maintenance/maintenance-websocket.repository.js';
import { MaintenanceWorkerService as WorkerSvc } from 'src/maintenance/maintenance-worker.service.js';
import { DatabaseBackupService as BackupSvc } from 'src/services/database-backup.service.js';
import { AutoMocked, ServiceMocks, automock as buildAutoMock, getMocks as createServiceMocks } from 'test/utils.js';

const MAINTENANCE_SECRET = 'secret';

const buildMaintenanceState = (reason?: string) => ({
  isMaintenanceMode: true,
  secret: MAINTENANCE_SECRET,
  action: {
    action: MaintenanceAction.Start,
    ...(reason !== undefined ? { reason } : {}),
  },
});

const signMaintenanceToken = (claims: Record<string, unknown>, expiration = '4h') =>
  new JwtSigner(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiration)
    .sign(new TextEncoder().encode(MAINTENANCE_SECRET));

suite('MaintenanceWorkerService', () => {
  let service: WorkerSvc;
  let deps: ServiceMocks;
  let lockLease: {
    backendPid: number;
    verify: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
    release: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  let wsRepo: AutoMocked<WsRepo>;
  let healthRepo: AutoMocked<HealthRepo>;
  let backupService: AutoMocked<BackupSvc>;

  const initWorker = () => {
    deps = createServiceMocks();
    lockLease = {
      backendPid: 7123,
      verify: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
      release: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    deps.database.holdLock.mockResolvedValue(lockLease);

    wsRepo = buildAutoMock(WsRepo, { args: [deps.logger], strict: false });
    healthRepo = buildAutoMock(HealthRepo, { args: [deps.logger], strict: false });
    const backupArgs = [
      deps.logger,
      deps.storage,
      deps.config,
      deps.systemMetadata,
      deps.process,
      deps.database,
      deps.cron,
      deps.job,
      healthRepo,
    ] as const;
    backupService = buildAutoMock(BackupSvc, { args: [...backupArgs], strict: false });

    service = new WorkerSvc(
      deps.logger as never,
      deps.app as never,
      deps.config,
      deps.systemMetadata as never,
      wsRepo,
      healthRepo,
      deps.storage as never,
      deps.process,
      deps.database as never,
      backupService,
      { restore: vi.fn(), settings: vi.fn() } as never,
    );

    service.mock({ active: true, action: MaintenanceAction.Start });
  };

  beforeEach(initWorker);

  test('constructs the maintenance worker service instance', () => expect(service).toBeDefined());

  suite('system config reporting', () => {
    test('reports maintenanceMode as true without querying systemMetadata', () => {
      expect(service.getSystemConfig()).toMatchObject({ maintenanceMode: true });
      expect(deps.systemMetadata.get).not.toHaveBeenCalled();
    });
  });

  suite('ssr middleware', () => {
    test('redirects normal page requests to /maintenance while preserving the return query string', () => {
      const redirect = vi.fn();
      const targetUrl = '/user-settings?area=maintenance&section=backups';

      service.ssr([])(
        { url: targetUrl, originalUrl: targetUrl, path: '/user-settings', method: 'GET' } as never,
        { redirect } as never,
        vi.fn(),
      );

      expect(redirect).toHaveBeenCalledWith(
        `/maintenance?${new URLSearchParams({ continue: '/user-settings?area=maintenance&section=backups' })}`,
      );
    });

    test('strips callback query parameters from auth page redirects', () => {
      const redirect = vi.fn();
      const authUrl = '/auth/login?code=secret&state=abc';

      service.ssr([])(
        { url: authUrl, originalUrl: authUrl, path: '/auth/login', method: 'GET' } as never,
        { redirect } as never,
        vi.fn(),
      );

      expect(redirect).toHaveBeenCalledWith(`/maintenance?${new URLSearchParams({ continue: '/auth/login' })}`);
    });

    test('keeps protocol-relative URLs safely encoded inside the continue query parameter', () => {
      const redirect = vi.fn();
      const hostileUrl = '//evil.example/x?a=%0d%0a';

      service.ssr([])(
        { url: hostileUrl, originalUrl: hostileUrl, path: '//evil.example/x', method: 'GET' } as never,
        { redirect } as never,
        vi.fn(),
      );

      const [location] = redirect.mock.calls[0];
      expect(location).toMatch(/^\/maintenance\?continue=/);
      expect(new URLSearchParams(location.split('?', 2)[1]).get('continue')).toBe(hostileUrl);
    });

    test('renders the maintenance shell directly and passes API and non-GET requests to next()', () => {
      const send = vi.fn();
      const response = {
        redirect: vi.fn(),
        status: () => response,
        type: () => response,
        header: () => response,
        send,
      };
      const next = vi.fn();
      const middleware = service.ssr([]);

      middleware(
        {
          url: '/maintenance?token=x',
          originalUrl: '/maintenance?token=x',
          path: '/maintenance',
          method: 'GET',
        } as never,
        response as never,
        next,
      );
      middleware(
        {
          url: '/api/server/config',
          originalUrl: '/api/server/config',
          path: '/api/server/config',
          method: 'GET',
        } as never,
        response as never,
        next,
      );
      middleware(
        { url: '/photos', originalUrl: '/photos', path: '/photos', method: 'POST' } as never,
        response as never,
        next,
      );

      expect(send).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(2);
      expect(response.redirect).not.toHaveBeenCalled();
    });
  });

  suite('status broadcasting', () => {
    test('broadcasts full error details privately and redacted errors publicly', () => {
      const statusUpdate = { active: true, action: MaintenanceAction.Start, task: 'step-1', error: 'internal-detail' };
      service.setStatus(statusUpdate);

      expect(wsRepo.serverSend).toHaveBeenCalled();
      expect(wsRepo.clientSend).toHaveBeenCalledTimes(2);
      const base = { active: true, action: 'start', task: 'step-1' };
      const publicError = 'Something went wrong, see logs!';
      expect(wsRepo.clientSend).toHaveBeenCalledWith('MaintenanceStatusV1', 'private', {
        ...base,
        error: 'internal-detail',
      });
      expect(wsRepo.clientSend).toHaveBeenCalledWith('MaintenanceStatusV1', 'public', { ...base, error: publicError });
    });
  });

  suite('maintenance reason persistence (FL-81)', () => {
    test('includes the reason from setAction in both status responses and public broadcasts', async () => {
      await service.setAction({ action: MaintenanceAction.Start, reason: 'Upgrading storage' });

      await expect(service.status()).resolves.toEqual(expect.objectContaining({ reason: 'Upgrading storage' }));
      expect(wsRepo.clientSend).toHaveBeenCalledWith(
        'MaintenanceStatusV1',
        'public',
        expect.objectContaining({ reason: 'Upgrading storage' }),
      );
    });

    test('retains an active reason across subsequent status updates that omit one', async () => {
      await service.setAction({ action: MaintenanceAction.Start, reason: 'Upgrading storage' });
      service.setStatus({ active: true, action: MaintenanceAction.Start, task: 'abc' });

      await expect(service.status()).resolves.toEqual(
        expect.objectContaining({ task: 'abc', reason: 'Upgrading storage' }),
      );
    });

    test('clears the reason when passed null and persists the updated metadata', async () => {
      await service.setAction({ action: MaintenanceAction.Start, reason: 'Upgrading storage' });
      expect(deps.systemMetadata.set).toHaveBeenLastCalledWith(
        SystemMetadataKey.MaintenanceMode,
        buildMaintenanceState('Upgrading storage'),
      );

      await service.setAction({ action: MaintenanceAction.Start, reason: null });

      await expect(service.status()).resolves.not.toHaveProperty('reason');
      expect(deps.systemMetadata.set).toHaveBeenLastCalledWith(SystemMetadataKey.MaintenanceMode, {
        isMaintenanceMode: true,
        secret: MAINTENANCE_SECRET,
        action: { action: MaintenanceAction.Start, reason: undefined },
      });
    });

    test('rehydrates a stored maintenance reason during init()', async () => {
      deps.systemMetadata.get.mockResolvedValue(buildMaintenanceState('Moving house'));
      await service.init();

      await expect(service.status()).resolves.toEqual(expect.objectContaining({ reason: 'Moving house' }));
    });
  });

  suite('maintenance login secret logging', () => {
    const tokenPathPattern = /(?:^|\s)\/maintenance\?token=([A-Za-z0-9-_]*\.[A-Za-z0-9-_]*\.[A-Za-z0-9-_]*)/;

    test('logs a host-independent maintenance login path carrying a valid JWT', async () => {
      deps.systemMetadata.get.mockResolvedValue(buildMaintenanceState());

      await expect(service.logSecret()).resolves.toBeUndefined();
      expect(deps.logger.log).toHaveBeenCalledWith(expect.stringMatching(tokenPathPattern));

      const [loggedLine] = deps.logger.log.mock.lastCall!;
      expect(loggedLine).toContain('Log in by opening this path on your server');
      expect(loggedLine).not.toMatch(/https?:\/\//);

      const extractedToken = tokenPathPattern.exec(loggedLine)![1];
      await expect(service.login(extractedToken)).resolves.toEqual(
        expect.objectContaining({ username: 'frameleaf-admin' }),
      );
    });
  });

  suite('cookie authentication', () => {
    test('throws UnauthorizedException when no cookie header is provided', async () => {
      await expect(service.authenticate({})).rejects.toThrowError(new UnauthorizedException('Missing JWT Token'));
    });

    test('parses the frameleaf_maintenance_token cookie and rejects invalid JWTs', async () => {
      deps.systemMetadata.get.mockResolvedValue(buildMaintenanceState());

      await expect(service.authenticate({ cookie: 'frameleaf_maintenance_token=invalid-jwt' })).rejects.toThrowError(
        new UnauthorizedException('Invalid JWT Token'),
      );
    });
  });

  suite('status visibility', () => {
    beforeEach(() => service.mock({ active: true, action: MaintenanceAction.Start, error: 'secret value!' }));

    test('returns the raw error message when called with a valid maintenance JWT', async () => {
      const token = await signMaintenanceToken({ _mockValue: true });
      await expect(service.status(token)).resolves.toEqual(expect.objectContaining({ error: 'secret value!' }));
    });

    test('redacts the error message when called without authentication', async () => {
      await expect(service.status()).resolves.toEqual(
        expect.objectContaining({ error: 'Something went wrong, see logs!' }),
      );
    });
  });

  suite('prior install detection', () => {
    test('reports file counts and read/write capabilities across all managed folders', async () => {
      deps.storage.readdir.mockResolvedValue(['.frameleaf', 'file1', 'file2']);
      deps.storage.readFile.mockResolvedValue(undefined as never);
      deps.storage.overwriteFile.mockRejectedValue(undefined as never);

      const expectedFolders = ['encoded-video', 'library', 'upload', 'profile', 'thumbs', 'backups', 'exports'];
      await expect(service.detectPriorInstall()).resolves.toEqual({
        storage: expectedFolders.map((folder) => ({ files: 2, folder, readable: true, writable: false })),
      });
    });
  });

  suite('JWT token login', () => {
    test('rejects missing tokens', async () => {
      await expect(service.login()).rejects.toThrowError(new UnauthorizedException('Missing JWT Token'));
    });

    test('rejects expired JWTs', async () => {
      deps.systemMetadata.get.mockResolvedValue(buildMaintenanceState());
      const expiredToken = await signMaintenanceToken({}, '0s');
      await expect(service.login(expiredToken)).rejects.toThrowError(new UnauthorizedException('Invalid JWT Token'));
    });

    test('returns decoded claims for a valid JWT', async () => {
      deps.systemMetadata.get.mockResolvedValue(buildMaintenanceState());
      const validToken = await signMaintenanceToken({ _mockValue: true });
      await expect(service.login(validToken)).resolves.toEqual(expect.objectContaining({ _mockValue: true }));
    });
  });

  suite('claimAction concurrency guard (FL-81)', () => {
    const restoreRequest = {
      action: MaintenanceAction.RestoreDatabase,
      restoreBackupFilename: 'development-filename.sql',
    } as const;

    test('rejects conflicting actions while a database restore is active', async () => {
      const restoreGate = Promise.withResolvers<void>();
      backupService.restoreDatabaseBackup.mockReturnValue(restoreGate.promise);
      deps.database.holdLock.mockResolvedValueOnce(lockLease);

      service.claimAction(restoreRequest);
      const inFlight = service.setAction(restoreRequest);

      for (const candidate of [
        restoreRequest,
        { action: MaintenanceAction.End },
        { action: MaintenanceAction.Start },
        { action: MaintenanceAction.SelectDatabaseRestore },
      ]) {
        expect(() => service.claimAction(candidate)).toThrowError(ConflictException);
      }

      restoreGate.resolve();
      await inFlight;
    });

    test('permits End or another restore once a restore fails', async () => {
      backupService.restoreDatabaseBackup.mockRejectedValue(new Error('Migration failed'));
      deps.database.holdLock.mockResolvedValueOnce(lockLease);

      service.claimAction(restoreRequest);
      await service.setAction(restoreRequest);

      expect(() => service.claimAction({ action: MaintenanceAction.End })).not.toThrow();
      service.releaseEnd();
      expect(() => service.claimAction(restoreRequest)).not.toThrow();
    });

    test('blocks restore claims while an End transition is pending until releaseEnd()', () => {
      service.claimAction({ action: MaintenanceAction.End });
      expect(() => service.claimAction(restoreRequest)).toThrowError(ConflictException);
      service.releaseEnd();
      expect(() => service.claimAction(restoreRequest)).not.toThrow();
    });

    test('rejects overlapping End claims so cleanup cannot prematurely clear the first reservation', () => {
      service.claimAction({ action: MaintenanceAction.End });
      expect(() => service.claimAction({ action: MaintenanceAction.End })).toThrowError(ConflictException);
      expect(() => service.claimAction(restoreRequest)).toThrowError(ConflictException);
      service.releaseEnd();
      expect(() => service.claimAction({ action: MaintenanceAction.End })).not.toThrow();
    });

    test('emits terminal error status only after the lock lease finishes releasing', async () => {
      const releaseStarted = Promise.withResolvers<void>();
      const allowReleaseFinish = Promise.withResolvers<void>();
      lockLease.release.mockImplementation(() => {
        releaseStarted.resolve();
        return allowReleaseFinish.promise;
      });
      backupService.restoreDatabaseBackup.mockRejectedValue(new Error('Migration failed'));

      service.claimAction(restoreRequest);
      const inFlight = service.setAction(restoreRequest);

      try {
        await releaseStarted.promise;
        expect(await service.status()).toEqual(expect.objectContaining({ task: 'ready' }));
        expect(() => service.claimAction({ action: MaintenanceAction.End })).toThrowError(ConflictException);
      } finally {
        allowReleaseFinish.resolve();
        await inFlight;
      }

      expect(await service.status()).toEqual(
        expect.objectContaining({ task: 'error', error: 'Something went wrong, see logs!' }),
      );
      expect(() => service.claimAction({ action: MaintenanceAction.End })).not.toThrow();
      expect(lockLease.release).toHaveBeenCalledOnce();
    });

    test('skips restore and keeps rejecting actions when another process holds the maintenance lock', async () => {
      deps.database.holdLock.mockResolvedValueOnce(null);

      service.claimAction(restoreRequest);
      await service.setAction(restoreRequest);

      expect(backupService.restoreDatabaseBackup).not.toHaveBeenCalled();
      expect(() => service.claimAction({ action: MaintenanceAction.End })).toThrowError(ConflictException);
    });

    test('blocks actions while a restore resumed on startup is running', async () => {
      const restoreGate = Promise.withResolvers<void>();
      backupService.restoreDatabaseBackup.mockReturnValue(restoreGate.promise);
      deps.database.holdLock.mockResolvedValueOnce(lockLease);

      const running = service.runAction(restoreRequest);
      expect(() => service.claimAction({ action: MaintenanceAction.End })).toThrowError(ConflictException);

      restoreGate.resolve();
      await running;
    });

    test('blocks actions while another node reports an active restore, and unblocks on error', () => {
      service.mock({ active: true, action: MaintenanceAction.RestoreDatabase, task: 'restore', progress: 0.4 });
      expect(() => service.claimAction({ action: MaintenanceAction.End })).toThrowError(ConflictException);

      service.mock({ active: true, action: MaintenanceAction.RestoreDatabase, task: 'error', error: 'failed' });
      expect(() => service.claimAction({ action: MaintenanceAction.End })).not.toThrow();
    });

    test('accepts actions when idle', () => {
      expect(() => service.claimAction({ action: MaintenanceAction.Start })).not.toThrow();
      expect(() => service.claimAction({ action: MaintenanceAction.End })).not.toThrow();
    });
  });

  suite('runAction handlers', () => {
    suite('MaintenanceAction.Start', () => {
      test('is a no-op and produces no log entries', async () => {
        await service.runAction({ action: MaintenanceAction.Start });
        expect(deps.logger.log).not.toHaveBeenCalled();
      });
    });

    suite('MaintenanceAction.End', () => {
      test('clears maintenance mode metadata and signals clients and server to restart', async () => {
        deps.systemMetadata.get.mockResolvedValue({ isMaintenanceMode: false });

        await service.runAction({ action: MaintenanceAction.End });

        expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MaintenanceMode, {
          isMaintenanceMode: false,
        });
        expect(wsRepo.clientBroadcast).toHaveBeenCalledWith('AppRestartV1', { isMaintenanceMode: false });
        expect(wsRepo.serverSend).toHaveBeenCalledWith('AppRestart', { isMaintenanceMode: false });
      });
    });

    suite('MaintenanceAction.RestoreDatabase', () => {
      const restoreAction = MaintenanceAction.RestoreDatabase;
      beforeEach(() => void deps.database.holdLock.mockResolvedValueOnce(lockLease));

      test('acquires the maintenance lock, logs execution, and resets stored action to start', async () => {
        await service.runAction({ action: restoreAction, restoreBackupFilename: 'filename' });

        expect(deps.database.holdLock).toHaveBeenCalledWith(DatabaseLock.MaintenanceOperation);
        expect(deps.logger.log).toHaveBeenCalledWith('Running maintenance action restore_database');
        expect(deps.systemMetadata.set).toHaveBeenCalledWith(
          SystemMetadataKey.MaintenanceMode,
          buildMaintenanceState(),
        );
      });

      test('broadcasts ready progress and transitions to end after backup service completes', async () => {
        await service.runAction({ action: restoreAction, restoreBackupFilename: 'development-filename.sql' });

        const readyPayload = { active: true, action: restoreAction, task: 'ready', progress: expect.any(Number) };
        const endPayload = { active: true, action: 'end' };
        expect(wsRepo.clientSend).toHaveBeenCalledWith('MaintenanceStatusV1', expect.any(String), readyPayload);
        expect(wsRepo.clientSend).toHaveBeenLastCalledWith('MaintenanceStatusV1', expect.any(String), endPayload);
      });

      test('defaults keepSafetyBackup to true and respects explicit false override', async () => {
        const baseRestore = { restoreBackupFilename: 'development-filename.sql', action: restoreAction } as const;
        await service.runAction(baseRestore);
        expect(backupService.restoreDatabaseBackup).toHaveBeenLastCalledWith(
          'development-filename.sql',
          expect.any(Function),
          { keepSafetyBackup: true, fence: { backendPid: lockLease.backendPid, assert: expect.any(Function) } },
        );

        deps.database.holdLock.mockResolvedValueOnce(lockLease);
        await service.runAction({ ...baseRestore, keepSafetyBackup: false });
        expect(backupService.restoreDatabaseBackup).toHaveBeenLastCalledWith(
          'development-filename.sql',
          expect.any(Function),
          { keepSafetyBackup: false, fence: { backendPid: lockLease.backendPid, assert: expect.any(Function) } },
        );
      });

      test('broadcasts raw restore errors privately and sanitized errors publicly', async () => {
        backupService.restoreDatabaseBackup.mockRejectedValue('Sample error');

        await service.runAction({ action: restoreAction, restoreBackupFilename: 'development-filename.sql' });

        const errorBase = { active: true, action: restoreAction, task: 'error' };
        expect(wsRepo.clientSend).toHaveBeenCalledWith('MaintenanceStatusV1', 'private', {
          ...errorBase,
          error: 'Sample error',
        });
        expect(wsRepo.clientSend).toHaveBeenCalledWith('MaintenanceStatusV1', 'public', {
          ...errorBase,
          error: 'Something went wrong, see logs!',
        });
      });

      test('holds, verifies, and releases the maintenance lock lease around a normal restore', async () => {
        let observedPid: number | undefined;
        let releaseCountDuringRestore: number | undefined;

        backupService.restoreDatabaseBackup.mockImplementation(async (_filename, _progress, options) => {
          observedPid = options?.fence?.backendPid;
          await options?.fence?.assert();
          releaseCountDuringRestore = lockLease.release.mock.calls.length;
        });

        await service.runAction({
          action: MaintenanceAction.RestoreDatabase,
          restoreBackupFilename: 'frameleaf.sql',
        });

        expect(observedPid).toBe(lockLease.backendPid);
        expect(releaseCountDuringRestore).toBe(0);
        expect(wsRepo.clientSend).not.toHaveBeenCalledWith(
          'MaintenanceStatusV1',
          'private',
          expect.objectContaining({ task: 'error' }),
        );
        expect(lockLease.verify).toHaveBeenCalled();
        expect(lockLease.release).toHaveBeenCalledOnce();
        expect(deps.database.tryLock).not.toHaveBeenCalled();
      });

      test('aborts reopening the app and emits a lock error when lock verification fails mid-restore', async () => {
        backupService.restoreDatabaseBackup.mockImplementation(async (_filename, _progress, options) => {
          lockLease.verify.mockResolvedValue(false);
          await options?.fence?.assert();
        });

        await service.runAction({
          action: MaintenanceAction.RestoreDatabase,
          restoreBackupFilename: 'frameleaf.sql',
        });

        expect(deps.app.exitApp).not.toHaveBeenCalled();
        expect(lockLease.release).toHaveBeenCalledOnce();
        expect(wsRepo.clientSend).toHaveBeenCalledWith(
          'MaintenanceStatusV1',
          'private',
          expect.objectContaining({ task: 'error', error: expect.stringContaining('maintenance lock') }),
        );
      });
    });
  });
});
