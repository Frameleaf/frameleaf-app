import { cloneDeep } from 'lodash-es';
import request from 'supertest';
import { ConfigAdminController } from 'src/controllers/config-admin.controller.js';
import { ConfigPublicController } from 'src/controllers/config-public.controller.js';
import { ConfigUserController } from 'src/controllers/config-user.controller.js';
import { defaults, mapPublicConfig, mapUserConfig } from 'src/dtos/config.dto.js';
import { ConfigCredential } from 'src/enum.js';
import { SystemConfigService } from 'src/services/system-config.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

const buildValidConfig = () => {
  const cfg = cloneDeep(defaults) as typeof defaults & {
    oauth: { mobileRedirectUri: string };
    notifications: { smtp: { from: string; transport: { host: string } } };
    server: { externalDomain: string };
  };
  cfg.oauth.mobileRedirectUri ||= 'https://example.com';
  cfg.server.externalDomain ||= 'https://example.com';
  cfg.notifications.smtp.from ||= 'noreply@example.com';
  cfg.notifications.smtp.transport.host ||= 'localhost';
  return cfg;
};

describe('Config controllers', () => {
  let ctx: ControllerContext;
  const configService = mockBaseService(SystemConfigService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(
      [ConfigAdminController, ConfigUserController, ConfigPublicController],
      [{ provide: SystemConfigService, useValue: configService }],
    );
    return () => ctx.close();
  });

  beforeEach(() => {
    configService.resetAllMocks();
    ctx.reset();
  });

  describe('admin config read and write', () => {
    it('returns full configuration on GET /admin/config', async () => {
      configService.getAdminConfig.mockResolvedValue(buildValidConfig());

      const res = await client().get('/admin/config');

      expect(res.status).toBe(200);
      expect(res.body.oauth.clientSecret).toBeDefined();
      expect(res.body.job.thumbnailGeneration).toBeDefined();
    });

    it('accepts a valid configuration payload on PUT /admin/config', async () => {
      configService.updateAdminConfig.mockImplementation((dto) => Promise.resolve(dto));

      const res = await client().put('/admin/config').send(buildValidConfig());

      expect(res.status).toBe(200);
    });

    it('rejects invalid nightlyTasks.startTime on PUT /admin/config', async () => {
      const cfg = buildValidConfig();
      cfg.nightlyTasks.startTime = 'invalid';

      const res = await client().put('/admin/config').send(cfg);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorDto.validationError([
          {
            path: ['nightlyTasks', 'startTime'],
            message: 'Invalid input: expected string in HH:MM format, received string',
          },
        ]),
      );
      expect(configService.updateAdminConfig).not.toHaveBeenCalled();
    });
  });

  describe('admin credentials endpoints', () => {
    it('lists stored credential status flags', async () => {
      configService.getCredentials.mockResolvedValue([{ name: ConfigCredential.SmtpPassword, configured: true }]);

      const res = await client().get('/admin/config/credentials');

      expect(res.status).toBe(200);
      expect(res.body).toEqual([{ name: 'smtp-password', configured: true }]);
    });

    it('updates a named credential', async () => {
      configService.setCredential.mockResolvedValue({ name: ConfigCredential.OAuthClientSecret, configured: true });

      const res = await client().put('/admin/config/credentials/oauth-client-secret').send({ value: 'new-secret' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ name: 'oauth-client-secret', configured: true });
      expect(configService.setCredential).toHaveBeenCalledWith(undefined, ConfigCredential.OAuthClientSecret, {
        value: 'new-secret',
      });
    });

    it.each([
      {
        label: 'whitespace-only secret',
        path: '/admin/config/credentials/smtp-password',
        payload: { value: ' '.repeat(3) },
      },
      {
        label: 'unrecognized credential key',
        path: '/admin/config/credentials/database-password',
        payload: { value: 'secret' },
      },
    ])('rejects credential update with $label', async ({ path, payload }) => {
      const res = await client().put(path).send(payload);

      expect(res.status).toBe(400);
      expect(configService.setCredential).not.toHaveBeenCalled();
    });

    it('clears a stored credential on DELETE', async () => {
      configService.clearCredential.mockResolvedValue({ name: ConfigCredential.OAuthClientSecret, configured: false });

      const res = await client().delete('/admin/config/credentials/oauth-client-secret');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ name: 'oauth-client-secret', configured: false });
      expect(configService.clearCredential).toHaveBeenCalledWith(undefined, ConfigCredential.OAuthClientSecret);
    });
  });

  describe('admin config history and optimistic revisioning', () => {
    it('returns recorded configuration history entries', async () => {
      const historyPayload = {
        entries: [
          {
            id: 'entry-1',
            createdAt: '2026-09-23T10:00:00.000Z',
            actorId: 'admin',
            actorName: 'Admin',
            changes: [
              { path: 'trash.days', before: '30', after: '12' },
              { path: 'oauth.clientSecret', before: null, after: null, credential: 'replaced' as const },
            ],
            omittedChanges: 0,
          },
        ],
      };
      configService.getConfigHistory.mockResolvedValue(historyPayload);

      const res = await client().get('/admin/config/history');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(historyPayload);
    });

    it('returns current configuration along with its revision token', async () => {
      configService.getAdminConfigWithRevision.mockResolvedValue({ config: buildValidConfig(), revision: 'abc123' });

      const res = await client().get('/admin/config/revision');

      expect(res.status).toBe(200);
      expect(res.body.revision).toBe('abc123');
      expect(res.body.config.trash).toEqual(defaults.trash);
    });

    it('forwards config and expectedRevision on PUT /admin/config/revision', async () => {
      configService.updateAdminConfigWithRevision.mockImplementation(({ config }) =>
        Promise.resolve({ config, revision: 'next' }),
      );

      const res = await client()
        .put('/admin/config/revision')
        .send({ config: buildValidConfig(), expectedRevision: 'abc123' });

      expect(res.status).toBe(200);
      expect(res.body.revision).toBe('next');
      expect(configService.updateAdminConfigWithRevision).toHaveBeenCalledWith(
        expect.objectContaining({ expectedRevision: 'abc123' }),
        undefined,
      );
    });

    it('rejects PUT /admin/config/revision when expectedRevision is omitted', async () => {
      const res = await client().put('/admin/config/revision').send({ config: buildValidConfig() });

      expect(res.status).toBe(400);
      expect(configService.updateAdminConfigWithRevision).not.toHaveBeenCalled();
    });

    it('applies full schema validation to config on PUT /admin/config/revision', async () => {
      const cfg = buildValidConfig();
      cfg.nightlyTasks.startTime = 'invalid';

      const res = await client().put('/admin/config/revision').send({ config: cfg, expectedRevision: 'abc123' });

      expect(res.status).toBe(400);
      expect(configService.updateAdminConfigWithRevision).not.toHaveBeenCalled();
    });
  });

  describe('user and public config projections', () => {
    it('exposes only authenticated-user fields on GET /config', async () => {
      configService.getUserConfig.mockResolvedValue(mapUserConfig(buildValidConfig()));

      const res = await client().get('/config');

      expect(res.status).toBe(200);
      expect(res.body.image).toEqual({
        thumbnail: { size: defaults.image.thumbnail.size },
        preview: { size: defaults.image.preview.size },
        fullsize: { enabled: defaults.image.fullsize.enabled },
      });
      expect(res.body.oauth.clientSecret).toBeUndefined();
      expect(res.body.job).toBeUndefined();
    });

    it('exposes only public server and OAuth fields on GET /public/config', async () => {
      configService.getPublicConfig.mockResolvedValue(mapPublicConfig(buildValidConfig()));

      const res = await client().get('/public/config');

      expect(res.status).toBe(200);
      expect(res.body.server).toEqual({
        name: defaults.server.name,
        logo: defaults.server.logo,
        loginPageMessage: defaults.server.loginPageMessage,
        loginPageMessageFormat: defaults.server.loginPageMessageFormat,
      });
      expect(res.body.oauth).toEqual({
        autoLaunch: defaults.oauth.autoLaunch,
        buttonText: defaults.oauth.buttonText,
        enabled: defaults.oauth.enabled,
      });
      expect(res.body.image).toBeUndefined();
      expect(res.body.trash).toBeUndefined();
    });
  });
});
