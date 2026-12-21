import request from 'supertest';
import { PluginController } from 'src/controllers/plugin.controller.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PluginService } from 'src/services/plugin.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

function createPluginHarness() {
  const pluginService = mockBaseService(PluginService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(PluginController, [
      { provide: PluginService, useValue: pluginService },
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    pluginService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, pluginService, reset };
}

describe('PluginController', () => {
  const harness = createPluginHarness();
  const authHeader = 'Bearer token';

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  it('rejects non-UUID id query parameter on GET /plugins', async () => {
    const response = await harness.client().get('/plugins').query({ id: 'invalid' }).set('Authorization', authHeader);

    expect(response.status).toBe(400);
    expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
  });

  it('rejects non-UUID id path parameter on GET /plugins/:id', async () => {
    const response = await harness.client().get('/plugins/invalid').set('Authorization', authHeader);

    expect(response.status).toBe(400);
    expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
  });
});
