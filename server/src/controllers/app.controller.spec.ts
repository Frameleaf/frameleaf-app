import request from 'supertest';
import { AppController } from 'src/controllers/app.controller.js';
import { SystemConfigService } from 'src/services/system-config.service.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(AppController.name, () => {
  let ctx: ControllerContext;
  const configService = mockBaseService(SystemConfigService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(AppController, [{ provide: SystemConfigService, useValue: configService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    ctx.reset();
  });

  describe('well-known discovery routes', () => {
    it('serves the legacy discovery alias publicly without authentication', async () => {
      const discoveryPayload = {
        api: { endpoint: '/api' },
        frameleaf: { instanceId: null, publicUrl: null, signIn: false },
      };
      configService.getWellKnown.mockResolvedValue(discoveryPayload);

      const res = await client().get('/.well-known/immich');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(discoveryPayload);
      expect(ctx.authenticate).not.toHaveBeenCalled();
    });

    it('keeps /.well-known/frameleaf publicly accessible', async () => {
      await client().get('/.well-known/frameleaf').expect(200);

      expect(ctx.authenticate).not.toHaveBeenCalled();
    });

    it('returns Frameleaf instance metadata on /.well-known/frameleaf', async () => {
      const discoveryPayload = {
        api: { endpoint: '/api' },
        frameleaf: { instanceId: 'instance-1', publicUrl: 'https://r.k3v9.frameleaf.net', signIn: true },
      };
      configService.getWellKnown.mockResolvedValue(discoveryPayload);

      const res = await client().get('/.well-known/frameleaf');

      expect(res.status).toBe(200);
      expect(res.body).toEqual(discoveryPayload);
    });
  });

  describe('GET /custom.css', () => {
    it('serves custom CSS without authentication using text/css content type', async () => {
      const res = await client().get('/custom.css');

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/css; charset=utf-8');
      expect(ctx.authenticate).not.toHaveBeenCalled();
    });
  });
});
