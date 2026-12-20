import { Writable } from 'node:stream';
import request from 'supertest';
import { SyncController } from 'src/controllers/sync.controller.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { SyncService } from 'src/services/sync.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createSyncHarness() {
  const syncService = mockBaseService(SyncService);
  const exceptionFilter = { handleError: vi.fn() };
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(SyncController, [
      { provide: SyncService, useValue: syncService },
      { provide: GlobalExceptionFilter, useValue: exceptionFilter },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    syncService.resetAllMocks();
    exceptionFilter.handleError.mockReset();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { authenticate, client, dispose, exceptionFilter, init, reset, syncService };
}

describe('SyncController', () => {
  const harness = createSyncHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('POST /sync/stream', () => {
    it('rejects invalid sync request type values after authentication', async () => {
      const response = await harness
        .client()
        .post('/sync/stream')
        .send({ types: ['invalid'] });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['types', 0], message: expect.stringContaining('Invalid option: expected one of') },
        ]),
      );
      expect(harness.authenticate()).toHaveBeenCalled();
    });

    it('terminates the HTTP stream promptly if an error occurs after writing initial data', async () => {
      harness.syncService.stream.mockImplementation((_auth, responseStream) => {
        (responseStream as Writable).write('{"type":"AssetV2"}\n');
        return Promise.reject(new Error('lock timeout'));
      });

      const streamFailure = await harness
        .client()
        .post('/sync/stream')
        .send({ types: ['AssetsV2'] })
        .timeout(5000)
        .then(
          () => {},
          (error: { code?: string; timeout?: number }) => error,
        );

      expect(streamFailure).toBeDefined();
      expect(streamFailure?.timeout).toBeUndefined();
      expect(harness.exceptionFilter.handleError).toHaveBeenCalled();
    });
  });

  describe('POST /sync/ack', () => {
    it('rejects acknowledgement batches exceeding 1,000 entries', async () => {
      const acks = Array.from({ length: 1001 }, (_, idx) => `ack-${idx}`);
      const response = await harness.client().post('/sync/ack').send({ acks });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['acks'], message: 'Too big: expected array to have <=1000 items' }]),
      );
      expect(harness.authenticate()).toHaveBeenCalled();
    });
  });

  describe('DELETE /sync/ack', () => {
    it('rejects invalid sync response type enums', async () => {
      const response = await harness
        .client()
        .delete('/sync/ack')
        .send({ types: ['invalid'] });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['types', 0], message: expect.stringContaining('Invalid option: expected one of') },
        ]),
      );
      expect(harness.authenticate()).toHaveBeenCalled();
    });
  });
});
