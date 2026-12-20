import { cloneDeep } from 'lodash-es';
import request from 'supertest';
import { SystemConfigController } from 'src/controllers/system-config.controller.js';
import { defaults } from 'src/dtos/config.dto.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { SystemConfigService } from 'src/services/system-config.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function buildValidSystemConfig() {
  const payload = cloneDeep(defaults) as typeof defaults & {
    oauth: { mobileRedirectUri: string };
    notifications: { smtp: { from: string; transport: { host: string } } };
    server: { externalDomain: string };
  };
  payload.oauth.mobileRedirectUri ||= 'https://example.com';
  payload.server.externalDomain ||= 'https://example.com';
  payload.notifications.smtp.from ||= 'noreply@example.com';
  payload.notifications.smtp.transport.host ||= 'localhost';
  return payload;
}

function createSystemConfigHarness() {
  const systemConfigService = mockBaseService(SystemConfigService);
  const storageTemplateService = mockBaseService(StorageTemplateService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(SystemConfigController, [
      { provide: SystemConfigService, useValue: systemConfigService },
      { provide: StorageTemplateService, useValue: storageTemplateService },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    systemConfigService.resetAllMocks();
    storageTemplateService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { authenticate, client, dispose, init, reset, storageTemplateService, systemConfigService };
}

describe('SystemConfigController', () => {
  const harness = createSystemConfigHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('authenticated endpoints', () => {
    it.each([
      ['get', '/system-config'],
      ['get', '/system-config/defaults'],
      ['get', '/system-config/machine-learning/hardware'],
      ['get', '/system-config/image-description/requeue-estimate'],
      ['post', '/system-config/image-description/requeue'],
      ['post', '/system-config/image-description/defer-requeue'],
      ['get', '/system-config/smart-albums/reevaluate-estimate'],
      ['post', '/system-config/smart-albums/reevaluate'],
    ] as const)('requires authentication for %s %s', async (method, routePath) => {
      await harness.client()[method](routePath);

      expect(harness.authenticate()).toHaveBeenCalled();
    });
  });

  describe('PUT /system-config', () => {
    describe('nightlyTasks validation', () => {
      it('rejects malformed nightlyTasks.startTime values', async () => {
        const payload = buildValidSystemConfig();
        payload.nightlyTasks.startTime = 'invalid';

        const response = await harness.client().put('/system-config').send(payload);

        expect(response.status).toBe(400);
        expect(response.body).toEqual(
          errorDto.validationError([
            {
              path: ['nightlyTasks', 'startTime'],
              message: 'Invalid input: expected string in HH:MM format, received string',
            },
          ]),
        );
      });

      it('accepts HH:MM formatted nightlyTasks.startTime values', async () => {
        const payload = buildValidSystemConfig();
        payload.nightlyTasks.startTime = '05:05';

        const response = await harness.client().put('/system-config').send(payload);

        expect(response.status).toBe(200);
      });

      it('rejects non-boolean nightlyTasks.databaseCleanup values', async () => {
        const payload = buildValidSystemConfig();
        (payload.nightlyTasks.databaseCleanup as unknown) = 'invalid';

        const response = await harness.client().put('/system-config').send(payload);

        expect(response.status).toBe(400);
        expect(response.body).toEqual(
          errorDto.validationError([
            { path: ['nightlyTasks', 'databaseCleanup'], message: 'Invalid input: expected boolean, received string' },
          ]),
        );
      });
    });

    it('accepts configuration payloads omitting optional image enrichment sections', async () => {
      const payload = buildValidSystemConfig() as Record<string, Record<string, unknown>>;
      delete payload.job.imageEnrichment;
      delete payload.job.imageDescription;
      delete payload.job.nsfwDetection;
      delete payload.machineLearning.imageDescription;
      delete payload.machineLearning.nsfwDetection;

      const response = await harness.client().put('/system-config').send(payload);

      expect(response.status).toBe(200);
    });

    describe('image progressive encoding settings', () => {
      it('accepts payloads omitting optional progressive flags', async () => {
        const payload = buildValidSystemConfig();
        delete payload.image.thumbnail.progressive;
        delete payload.image.preview.progressive;
        delete payload.image.fullsize.progressive;

        const response = await harness.client().put('/system-config').send(payload);

        expect(response.status).toBe(200);
      });

      it('accepts payloads with progressive enabled on all image derivatives', async () => {
        const payload = buildValidSystemConfig();
        payload.image.thumbnail.progressive = true;
        payload.image.preview.progressive = true;
        payload.image.fullsize.progressive = true;

        const response = await harness.client().put('/system-config').send(payload);

        expect(response.status).toBe(200);
      });

      it('rejects non-boolean progressive flags', async () => {
        const payload = buildValidSystemConfig();
        (payload.image.thumbnail.progressive as unknown) = 'invalid';

        const response = await harness.client().put('/system-config').send(payload);

        expect(response.status).toBe(400);
        expect(response.body).toEqual(
          errorDto.validationError([
            {
              path: ['image', 'thumbnail', 'progressive'],
              message: 'Invalid input: expected boolean, received string',
            },
          ]),
        );
      });
    });
  });
});
