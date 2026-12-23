import request from 'supertest';
import { SystemMetadataController } from 'src/controllers/system-metadata.controller.js';
import { SystemMetadataService } from 'src/services/system-metadata.service.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createSystemMetadataHarness() {
  const metadataService = mockBaseService(SystemMetadataService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(SystemMetadataController, [
      { provide: SystemMetadataService, useValue: metadataService },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    metadataService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, metadataService, reset };
}

describe('SystemMetadataController', () => {
  const harness = createSystemMetadataHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('POST /system-metadata/admin-onboarding', () => {
    it('rejects payloads omitting isOnboarded without calling the service', async () => {
      const response = await harness.client().post('/system-metadata/admin-onboarding').send({});

      expect(response.status).toBe(400);
      expect(harness.metadataService.updateAdminOnboarding).not.toHaveBeenCalled();
    });
  });

  describe('PUT /system-metadata/frameleaf-setup', () => {
    const baseProgress = {
      version: 1,
      step: 'account',
      reached: 2,
      choices: { signIn: 'local', adminName: 'Ada' },
    };

    it('accepts password-free setup progress payloads', async () => {
      const response = await harness
        .client()
        .put('/system-metadata/frameleaf-setup')
        .send({ flow: 'new', progress: baseProgress });

      expect(response.status).toBe(200);
      expect(harness.metadataService.updateFrameleafSetup).toHaveBeenCalled();
    });

    it('accepts the Frameleaf Desktop step choices (FL-2378)', async () => {
      const response = await harness
        .client()
        .put('/system-metadata/frameleaf-setup')
        .send({
          progress: { ...baseProgress, step: 'desktop', choices: { desktop: 'connected', processing: 'desktop' } },
        });

      expect(response.status).toBe(200);
    });

    it('rejects a Frameleaf Desktop state it does not know', async () => {
      const response = await harness
        .client()
        .put('/system-metadata/frameleaf-setup')
        .send({ progress: { ...baseProgress, choices: { desktop: 'paired' } } });

      expect(response.status).toBe(400);
    });

    it.each([{}, { desktop: 'hold' }])('rejects "Your computer" without a connected Desktop (%o)', async (choices) => {
      const response = await harness
        .client()
        .put('/system-metadata/frameleaf-setup')
        .send({ progress: { ...baseProgress, choices: { ...choices, processing: 'desktop' } } });

      expect(response.status).toBe(400);
    });

    it('rejects setup choices containing a password field', async () => {
      const response = await harness
        .client()
        .put('/system-metadata/frameleaf-setup')
        .send({ progress: { ...baseProgress, choices: { ...baseProgress.choices, password: 'hunter22' } } });

      expect(response.status).toBe(400);
      expect(harness.metadataService.updateFrameleafSetup).not.toHaveBeenCalled();
    });

    it('rejects unrecognized top-level fields on progress objects', async () => {
      const response = await harness
        .client()
        .put('/system-metadata/frameleaf-setup')
        .send({ progress: { ...baseProgress, password: 'hunter22' } });

      expect(response.status).toBe(400);
    });
  });
});
