import { MaintenanceAction as Action, SystemMetadataKey as MetaKey } from 'src/enum.js';
import { MaintenanceService as Subject } from 'src/services/maintenance.service.js';
import { newTestService } from 'test/utils.js';

type MaintenanceEnv = ReturnType<typeof newTestService<Subject>>;

const JWT_REGEX = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+$/;
const EXPECTED_FOLDERS = ['encoded-video', 'library', 'upload', 'profile', 'thumbs', 'backups', 'exports'];

const activeModeRecord = (extra: Record<string, unknown> = {}) => ({
  ...extra,
  action: { action: Action.Start },
  secret: 'secret',
  isMaintenanceMode: true,
});

const stubMaintenanceRecord = (env: MaintenanceEnv, value: unknown) => {
  env.mocks.systemMetadata.get.mockResolvedValue(value as never);
};

const assertMaintenancePersisted = (env: MaintenanceEnv, action: string) => {
  expect(env.mocks.systemMetadata.set).toHaveBeenCalledWith(MetaKey.MaintenanceMode, {
    isMaintenanceMode: true,
    secret: expect.stringMatching(/^\w{128}$/),
    action: { action },
  });
};

describe('MaintenanceService', () => {
  let env: MaintenanceEnv;

  const initHarness = () => {
    env = newTestService(Subject);
  };
  beforeEach(initHarness);

  it('instantiates cleanly', () => {
    expect(env.sut).toBeDefined();
  });

  describe('restart lifecycle', () => {
    it('waits for restart acknowledgement commit before exiting', async () => {
      const { promise: ackPromise, resolve: resolveAck } = Promise.withResolvers<void>();
      env.mocks.websocket.acknowledgeRestart.mockImplementation(() => ackPromise);
      const ackCallback = vi.fn();
      const pendingRestart = env.sut.onRestart({ isMaintenanceMode: true }, ackCallback);
      expect(env.mocks.websocket.acknowledgeRestart).toHaveBeenCalledWith(ackCallback);
      expect(env.mocks.app.exitApp).not.toHaveBeenCalled();
      resolveAck();
      await pendingRestart;
      expect(env.mocks.app.exitApp).toHaveBeenCalledTimes(1);
    });

    it('propagates acknowledgement failure without terminating the process', async () => {
      const ackFailure = new Error('ack failed');
      env.mocks.websocket.acknowledgeRestart.mockRejectedValueOnce(ackFailure);
      await expect(env.sut.onRestart({ isMaintenanceMode: false }, vi.fn())).rejects.toBe(ackFailure);
      expect(env.mocks.app.exitApp).not.toHaveBeenCalled();
    });
  });

  describe('reading maintenance state', () => {
    it.each([
      {
        label: 'defaults to disabled when metadata is absent',
        stored: null,
        expected: { isMaintenanceMode: false },
      },
      {
        label: 'reports disabled when stored flag is false',
        stored: { isMaintenanceMode: false },
        expected: { isMaintenanceMode: false },
      },
      {
        label: 'returns active configuration when maintenance mode is enabled',
        stored: {
          isMaintenanceMode: true,
          secret: '',
          action: { action: Action.Start },
        },
        expected: {
          isMaintenanceMode: true,
          secret: '',
          action: { action: 'start' },
        },
      },
    ])('$label', async ({ stored, expected }) => {
      stubMaintenanceRecord(env, stored);
      const mode = await env.sut.getMaintenanceMode();
      expect(mode).toEqual(expected);
      expect(env.mocks.systemMetadata.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('prior installation detection', () => {
    it('reports readable non-writable storage folders excluding marker files', async () => {
      env.mocks.storage.readdir.mockResolvedValue(['.frameleaf', 'file1', 'file2']);
      env.mocks.storage.readFile.mockResolvedValue(undefined as never);
      env.mocks.storage.overwriteFile.mockRejectedValue(undefined as never);
      const report = await env.sut.detectPriorInstall();
      expect(report).toEqual({
        storage: EXPECTED_FOLDERS.map((folder) => ({
          files: 2,
          folder,
          readable: true,
          writable: false,
        })),
      });
    });
  });

  describe('entering maintenance mode', () => {
    it('persists generated secret, emits restart event, and returns a token', async () => {
      stubMaintenanceRecord(env, { isMaintenanceMode: false });
      const result = await env.sut.startMaintenance({ action: Action.Start }, 'admin');
      expect(result).toMatchObject({ jwt: expect.any(String) });
      assertMaintenancePersisted(env, 'start');
      expect(env.mocks.event.emit).toHaveBeenCalledWith('AppRestart', { isMaintenanceMode: true });
    });
  });

  describe('database restore flow', () => {
    beforeEach(() => {
      env.mocks.database.withLock.mockImplementation((_lock, run) => run() as never);
      env.mocks.user.getAdmin.mockResolvedValue(undefined);
    });

    it('blocks restore initiation from non-LAN clients before enabling maintenance', async () => {
      await expect(env.sut.startRestoreFlow({ ip: '203.0.113.9', via: null })).rejects.toMatchObject({
        response: { code: 'setup_lan_only' },
      });
      expect(env.mocks.systemMetadata.set).not.toHaveBeenCalled();
      expect(env.mocks.app.exitApp).not.toHaveBeenCalled();
    });

    it('activates restore maintenance mode and issues a token for LAN clients', async () => {
      stubMaintenanceRecord(env, { isMaintenanceMode: false });
      const result = await env.sut.startRestoreFlow({ ip: '192.168.1.2', via: null });
      expect(result).toMatchObject({ jwt: expect.any(String) });
      assertMaintenancePersisted(env, Action.SelectDatabaseRestore);
    });
  });

  describe('maintenance login URL generation', () => {
    it('rejects when maintenance mode is inactive and no secret is supplied', async () => {
      stubMaintenanceRecord(env, { isMaintenanceMode: false });
      await expect(env.sut.createLoginUrl({ username: '' })).rejects.toThrowError('Not in maintenance mode');
    });

    it('builds a relative path with signed JWT when external domain is unset (FL-190)', async () => {
      stubMaintenanceRecord(env, activeModeRecord());
      const loginUrl = await env.sut.createLoginUrl({ username: '' });
      expect(loginUrl.startsWith('/maintenance?token=')).toBe(true);
      expect(loginUrl.slice('/maintenance?token='.length)).toMatch(JWT_REGEX);
      expect(env.mocks.systemMetadata.get).toHaveBeenCalledTimes(2);
    });

    it('prefixes the login URL with the configured external domain', async () => {
      stubMaintenanceRecord(env, activeModeRecord({ server: { externalDomain: 'https://photos.example.com' } }));
      const loginUrl = await env.sut.createLoginUrl({ username: '' });
      const prefix = 'https://photos.example.com/maintenance?token=';
      expect(loginUrl.startsWith(prefix)).toBe(true);
      expect(loginUrl.slice(prefix.length)).toMatch(JWT_REGEX);
    });

    it('signs directly with an explicit secret without fetching maintenance metadata', async () => {
      const loginUrl = await env.sut.createLoginUrl({ username: '' }, 'secret');
      expect(loginUrl.length).toBeGreaterThan(0);
      expect(env.mocks.systemMetadata.get).toHaveBeenCalledTimes(1);
    });
  });
});
