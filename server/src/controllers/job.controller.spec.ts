import request from 'supertest';
import { JobController } from 'src/controllers/job.controller.js';
import { JobService } from 'src/services/job.service.js';
import { QueueService } from 'src/services/queue.service.js';
import { RunningJobService } from 'src/services/running-job.service.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(JobController.name, () => {
  let ctx: ControllerContext;
  const jobService = mockBaseService(JobService);
  const queueService = mockBaseService(QueueService);
  const runningJobService = { getRunning: vi.fn() };

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(JobController, [
      { provide: JobService, useValue: jobService },
      { provide: QueueService, useValue: queueService },
      { provide: RunningJobService, useValue: runningJobService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    jobService.resetAllMocks();
    queueService.resetAllMocks();
    runningJobService.getRunning.mockReset();
    ctx.reset();
  });

  describe('GET /jobs/running', () => {
    it('authenticates and delegates to RunningJobService instead of matching :name', async () => {
      runningJobService.getRunning.mockResolvedValue({
        operations: [],
        memoryExports: [],
        queues: [],
        canManageQueues: false,
      });

      const res = await client().get('/jobs/running');

      expect(res.status).toBe(200);
      expect(ctx.authenticate).toHaveBeenCalled();
      expect(runningJobService.getRunning).toHaveBeenCalled();
    });
  });

  describe('PUT /jobs/:name', () => {
    it.each([
      {
        label: 'unknown queue name',
        path: '/jobs/invalid',
        payload: { command: 'start', force: false },
      },
      {
        label: 'unknown command',
        path: '/jobs/metadataExtraction',
        payload: { command: 'invalid', force: false },
      },
    ])('rejects request with $label', async ({ path, payload }) => {
      const res = await client().put(path).send(payload);

      expect(res.status).toBe(400);
      expect(queueService.runCommandLegacy).not.toHaveBeenCalled();
    });
  });
});
