import * as jose from 'jose';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import * as enumMod from 'src/enum.js';
import * as cliServiceMod from 'src/services/cli.service.js';
import * as frameleafCloudGateway from 'src/utils/frameleaf-cloud-gateway.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const { jwtVerify } = jose;
const { MaintenanceAction, SystemMetadataKey } = enumMod;
const { CliService } = cliServiceMod;
const { UserFactory } = userFactoryMod;
const MAINTENANCE_URL_PATTERN = /(?:^|\s)\/maintenance\?token=([A-Za-z0-9-_]*\.[A-Za-z0-9-_]*\.[A-Za-z0-9-_]*)/;
describe('CliService', runCliServiceSpecs);
function runCliServiceSpecs() {
  let sut!: InstanceType<typeof CliService>;
  let mocks!: ServiceMocks;
  beforeEach(resetCliMocks);
  function resetCliMocks() {
    const harness = newTestService(CliService);
    sut = harness.sut;
    mocks = harness.mocks;
    const metadata = new Map<enumMod.SystemMetadataKey, unknown>();
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve(metadata.get(key) as never));
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, value);
      return Promise.resolve();
    });
  }
  describe('vouchForBackupMachine (FL-1673)', () => {
    const CLOUD = 'https://api.frameleaf.cloud';
    const machine = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e53';
    const parent = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e99';
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const linked = (status = 'linked') => {
      mocks.config.getEnv.mockReturnValue({ ...mocks.config.getEnv(), frameleafCloud: { url: CLOUD } } as never);
      return mocks.systemMetadata.set(SystemMetadataKey.FrameleafCloudLink, {
        status,
        instanceId: parent,
        cloudUrl: CLOUD,
      } as never);
    };

    beforeEach(() => {
      vi.spyOn(frameleafCloudGateway, 'loadInstanceIdentity').mockResolvedValue(undefined as never);
      mocks.instanceIdentity.currentSigner.mockReturnValue({
        kid: 'k'.repeat(43),
        publicJwk: {} as never,
        sign: () => '',
        signBytes: (data) => sign(null, data, privateKey),
      });
    });
    afterEach(() => vi.restoreAllMocks());

    it('signs exactly what Frameleaf Cloud checks, with this server’s identity key', async () => {
      await linked();
      const now = new Date('2026-11-17T12:00:00.000Z');
      const { statement, signature } = await sut.vouchForBackupMachine(machine, now);
      expect(statement).toEqual({
        version: 1,
        parentInstanceId: parent,
        machineInstanceId: machine,
        issuedAt: '2026-11-17T12:00:00.000Z',
        signerKid: 'k'.repeat(43),
      });
      // The domain line, then compact JSON in this field order, with no final newline.
      const signed =
        'frameleaf-backup-machine-attach-v1\n' +
        `{"version":1,"parentInstanceId":"${parent}","machineInstanceId":"${machine}","issuedAt":"2026-11-17T12:00:00.000Z","signerKid":"${'k'.repeat(43)}"}`;
      expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(verify(null, Buffer.from(signed), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    });

    it('vouches for nothing while this server is not linked', async () => {
      await linked('unlinked');
      await expect(sut.vouchForBackupMachine(machine)).rejects.toThrow('not linked');
      expect(mocks.instanceIdentity.currentSigner).not.toHaveBeenCalled();
    });

    it('refuses anything that is not a backup machine id', async () => {
      await linked();
      await expect(sut.vouchForBackupMachine('../etc')).rejects.toThrow('not a backup machine id');
    });
  });

  describe('user, login, and maintenance CLI actions', () => {
    registerCliAdminSpecs(() => ({ service: sut, deps: mocks }));
  });
  function registerCliAdminSpecs(getCtx: () => { service: InstanceType<typeof CliService>; deps: ServiceMocks }) {
    const activeMaintenance = {
      isMaintenanceMode: true,
      secret: 'maint-secret',
      action: { action: MaintenanceAction.Start },
    };
    const expectConfigToggle = async (
      initial: Record<string, unknown> | null,
      run: (svc: InstanceType<typeof CliService>) => Promise<void>,
      expectedSet: Record<string, unknown>,
      check: (cfg: Awaited<ReturnType<InstanceType<typeof CliService>['getConfig']>>) => boolean,
      expectedValue: boolean,
    ) => {
      const { service, deps } = getCtx();
      if (initial) {
        deps.systemMetadata.get.mockResolvedValueOnce(initial);
      }
      await run(service);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.SystemConfig,
        expect.objectContaining(expectedSet),
      );
      const savedConfig = deps.systemMetadata.set.mock.calls.find(
        ([key]) => key === SystemMetadataKey.SystemConfig,
      )?.[1] as Record<string, unknown>;
      expect(
        Object.keys(savedConfig)
          .filter((key) => key !== 'machineLearning')
          .sort(),
      ).toEqual(Object.keys(expectedSet).sort());
      expect(check(await service.getConfig({ withCache: false }))).toBe(expectedValue);
    };
    it('returns all accounts including soft-deleted users', async () => {
      const { service, deps } = getCtx();
      deps.user.getList.mockResolvedValue([UserFactory.create({ isAdmin: true })]);
      await expect(service.listUsers()).resolves.toEqual([expect.objectContaining({ isAdmin: true })]);
      expect(deps.user.getList).toHaveBeenCalledWith({ withDeleted: true });
    });
    it('throws before prompting when no admin user exists', async () => {
      const { service, deps } = getCtx();
      deps.user.getAdmin.mockResolvedValue(undefined);
      const prompt = vi.fn().mockResolvedValue('supplied-secret');
      await expect(service.resetAdminPassword(prompt)).rejects.toThrow('Admin account does not exist');
      expect(prompt).not.toHaveBeenCalled();
    });
    it.each([
      { label: 'generates a random password when prompt omits one', newPassword: undefined, expectedProvided: false },
      { label: 'applies an explicitly entered password', newPassword: 'custom-password', expectedProvided: true },
    ])('$label', async ({ newPassword, expectedProvided }) => {
      const { service, deps } = getCtx();
      const adminUser = UserFactory.create({ isAdmin: true });
      deps.user.getAdmin.mockResolvedValue(adminUser);
      deps.user.update.mockResolvedValue(adminUser);
      const prompt = vi.fn().mockResolvedValue({ newPassword, invalidateSessions: false });
      const outcome = await service.resetAdminPassword(prompt);
      const [updatedId, payload] = deps.user.update.mock.calls[0];
      expect(outcome.provided).toBe(expectedProvided);
      expect(prompt).toHaveBeenCalled();
      expect(updatedId).toBe(adminUser.id);
      expect(payload.password).toBeDefined();
      expect(deps.session.invalidateAll).not.toHaveBeenCalled();
    });
    it('revokes all admin sessions when invalidation is requested', async () => {
      const { service, deps } = getCtx();
      const adminUser = UserFactory.create({ isAdmin: true });
      deps.user.getAdmin.mockResolvedValue(adminUser);
      deps.user.update.mockResolvedValue(adminUser);
      deps.session.invalidateAll.mockResolvedValue(['session-id']);
      const prompt = vi.fn().mockResolvedValue({ newPassword: 'custom-password', invalidateSessions: true });
      await service.resetAdminPassword(prompt);
      expect(deps.session.invalidateAll).toHaveBeenCalledWith({ userId: adminUser.id });
    });
    it('disables password login in system config', () =>
      expectConfigToggle(
        null,
        (s) => s.disablePasswordLogin(),
        { passwordLogin: { enabled: false } },
        (c) => c.passwordLogin.enabled,
        false,
      ));
    it('re-enables password login in system config', () =>
      expectConfigToggle(
        { passwordLogin: { enabled: false } },
        (s) => s.enablePasswordLogin(),
        {},
        (c) => c.passwordLogin.enabled,
        true,
      ));
    it('disables OAuth login in system config', () =>
      expectConfigToggle(
        { oauth: { enabled: true } },
        (s) => s.disableOAuthLogin(),
        {},
        (c) => c.oauth.enabled,
        false,
      ));
    it('enables OAuth login in system config', () =>
      expectConfigToggle(
        null,
        (s) => s.enableOAuthLogin(),
        { oauth: { enabled: true } },
        (c) => c.oauth.enabled,
        true,
      ));
    it('does nothing when disabling maintenance mode while already off', async () => {
      const { service, deps } = getCtx();
      deps.systemMetadata.get.mockResolvedValue({ isMaintenanceMode: false });
      await expect(service.disableMaintenanceMode()).resolves.toEqual({ alreadyDisabled: true });
      expect(deps.app.sendOneShotAppRestart).not.toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    });
    it('clears maintenance mode and triggers a one-shot restart', async () => {
      const { service, deps } = getCtx();
      deps.systemMetadata.get.mockResolvedValue(activeMaintenance);
      await expect(service.disableMaintenanceMode()).resolves.toEqual({ alreadyDisabled: false });
      expect(deps.app.sendOneShotAppRestart).toHaveBeenCalled();
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MaintenanceMode, {
        isMaintenanceMode: false,
      });
    });
    it('does nothing when enabling maintenance mode while already active', async () => {
      const { service, deps } = getCtx();
      deps.systemMetadata.get.mockResolvedValue(activeMaintenance);
      await expect(service.enableMaintenanceMode()).resolves.toEqual(expect.objectContaining({ alreadyEnabled: true }));
      expect(deps.app.sendOneShotAppRestart).not.toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    });
    it('persists a fresh 128-character secret and restarts when enabling maintenance mode', async () => {
      const { service, deps } = getCtx();
      deps.systemMetadata.get.mockResolvedValue({ isMaintenanceMode: false });
      await expect(service.enableMaintenanceMode()).resolves.toEqual(
        expect.objectContaining({ alreadyEnabled: false }),
      );
      expect(deps.app.sendOneShotAppRestart).toHaveBeenCalled();
      const expectedState = {
        isMaintenanceMode: true,
        secret: expect.stringMatching(/^\w{128}$/),
        action: { action: 'start' },
      };
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MaintenanceMode, expectedState);
    });
    it('returns a signed maintenance login URL for cli-admin', async () => {
      const { service, deps } = getCtx();
      deps.systemMetadata.get.mockResolvedValue(activeMaintenance);
      const response = await service.enableMaintenanceMode();
      expect(response).toMatchObject({ authUrl: expect.stringMatching(MAINTENANCE_URL_PATTERN), alreadyEnabled: true });
      const token = MAINTENANCE_URL_PATTERN.exec(response.authUrl)![1];
      const verified = await jwtVerify(token, new TextEncoder().encode(activeMaintenance.secret));
      expect(verified.payload).toMatchObject({ username: 'cli-admin' });
    });
  }

  describe('schemaReport', runSchemaReportSpecs);
  function runSchemaReportSpecs() {
    it.each([
      {
        files: ['002.js', '001.js', '002.js', 'README.md'],
        rows: ['002', '003', '003'],
        expected: [
          { name: '001', status: 'missing' },
          { name: '002', status: 'applied' },
          { name: '003', status: 'deleted' },
        ],
      },
      { files: [], rows: [], expected: [] },
      {
        files: ['\u{FFFF}.js', '😀.js', 'A.js'],
        rows: [],
        expected: [
          { name: 'A', status: 'missing' },
          { name: '😀', status: 'missing' },
          { name: '\u{FFFF}', status: 'missing' },
        ],
      },
      { files: [], rows: ['003', '003'], expected: [{ name: '003', status: 'deleted' }] },
    ])(
      'reports each migration once with original code-unit ordering: $files / $rows',
      async ({ files, rows, expected }) => {
        const drift = {} as Awaited<ReturnType<typeof mocks.database.getSchemaDrift>>;
        mocks.storage.readdir.mockResolvedValueOnce(files);
        mocks.database.getMigrations.mockResolvedValueOnce(rows.map((name) => ({ name, timestamp: 'fixture' })));
        mocks.database.getSchemaDrift.mockResolvedValueOnce(drift);
        const report = await sut.schemaReport();
        expect(report.migrations).toEqual(expected);
        expect(report.drift).toBe(drift);
      },
    );
  }
}
