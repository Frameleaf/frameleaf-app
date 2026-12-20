import request from 'supertest';
import { StackController } from 'src/controllers/stack.controller.js';
import { StackService } from 'src/services/stack.service.js';
import { errorDto } from 'test/medium/responses.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createStackHarness() {
  const stackService = mockBaseService(StackService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(StackController, [{ provide: StackService, useValue: stackService }]);
  };

  const dispose = () => context.close();
  const reset = () => {
    stackService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, reset, stackService };
}

describe('StackController', () => {
  const harness = createStackHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('POST /stacks', () => {
    it('rejects stack creation payloads with fewer than two asset IDs', async () => {
      const response = await harness
        .client()
        .post('/stacks')
        .send({ assetIds: [factory.uuid()] });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['assetIds'], message: 'Too small: expected array to have >=2 items' }]),
      );
    });

    it('rejects stack creation payloads with malformed asset UUIDs', async () => {
      const response = await harness
        .client()
        .post('/stacks')
        .send({ assetIds: ['invalid', 'invalid'] });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['assetIds', 0], message: 'Invalid UUID' },
          { path: ['assetIds', 1], message: 'Invalid UUID' },
        ]),
      );
    });
  });
});
