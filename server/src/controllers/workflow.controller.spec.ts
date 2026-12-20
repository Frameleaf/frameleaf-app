import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { Controller, Get, Param } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import request from 'supertest';
import { WorkflowController } from 'src/controllers/workflow.controller.js';
import { LegacyPluginTemplateResponseDto } from 'src/dtos/plugin.dto.js';
import { LegacyWorkflowTriggerResponseDto } from 'src/dtos/workflow.dto.js';
import { Permission } from 'src/enum.js';
import { Authenticated, getAuthenticatedOptions } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { UUIDParamDto } from 'src/validation.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

function createWorkflowHarness() {
  const workflowService = mockBaseService(WorkflowService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(WorkflowController, [
      { provide: WorkflowService, useValue: workflowService },
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    workflowService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, reset, workflowService };
}

@Controller('workflows')
class SingleSegmentWorkflowController {
  @Get(':id')
  @Authenticated({ permission: false })
  getById(@Param() params: UUIDParamDto) {
    return params.id;
  }
}

describe('WorkflowController', () => {
  const harness = createWorkflowHarness();
  const authHeader = 'Bearer token';

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('automation discovery routes', () => {
    it.each([
      ['/workflows/automation/discovery', 'discovery'],
      ['/workflows/automation/capabilities', 'capabilities'],
    ] as const)('routes GET %s directly without colliding with :id', async (routePath, method) => {
      harness.workflowService[method].mockResolvedValue({} as never);

      const response = await harness.client().get(routePath).set('Authorization', authHeader);

      expect(response.status).toBe(200);
      expect(harness.workflowService[method]).toHaveBeenCalledOnce();
    });

    it('enforces PluginRead permission on getWorkflowDiscovery', () => {
      const metadata = getAuthenticatedOptions(new Reflector(), WorkflowController.prototype.getWorkflowDiscovery);

      expect(metadata).toMatchObject({ permission: Permission.PluginRead });
    });

    it('returns 404 on two-segment automation routes when hosted by an older single-segment controller', async () => {
      const fallbackContext = await controllerSetup(SingleSegmentWorkflowController, [
        { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
      ]);
      try {
        const legacyClient = request(fallbackContext.getHttpServer());
        expect((await legacyClient.get('/workflows/discovery')).status).toBe(400);
        expect((await legacyClient.get('/workflows/automation/discovery')).status).toBe(404);
        expect((await legacyClient.get('/workflows/automation/capabilities')).status).toBe(404);
      } finally {
        await fallbackContext.close();
      }
    });
  });

  describe('POST /workflows', () => {
    it('requires a trigger field', async () => {
      const response = await harness.client().post('/workflows').send({}).set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['trigger'], message: expect.stringContaining('expected string') }]),
      );
    });

    it('forwards unavailable triggers so the service can persist them paused', async () => {
      const response = await harness
        .client()
        .post('/workflows')
        .send({ trigger: 'Schedule', enabled: false })
        .set('Authorization', authHeader);

      expect(response.status).toBe(201);
      expect(harness.workflowService.create).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ trigger: 'Schedule' }),
      );
    });

    it('rejects workflows with more than 100 steps', async () => {
      const steps = Array.from({ length: 101 }, () => ({ method: 'plugin#method', config: null }));
      const response = await harness
        .client()
        .post('/workflows')
        .send({ trigger: WorkflowTrigger.AssetCreate, steps })
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(harness.workflowService.create).not.toHaveBeenCalled();
    });

    it('rejects non-boolean enabled flag', async () => {
      const response = await harness
        .client()
        .post('/workflows')
        .send({ enabled: 'invalid' })
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['enabled'], message: 'Invalid input: expected boolean, received string' }]),
      );
    });

    it('creates a workflow without requiring a name', async () => {
      const response = await harness
        .client()
        .post('/workflows')
        .send({ trigger: WorkflowTrigger.AssetCreate })
        .set('Authorization', authHeader);

      expect(response.status).toBe(201);
      expect(harness.workflowService.create).toHaveBeenCalled();
    });
  });

  describe('POST /workflows/:id/runs/:runId/retry', () => {
    it('rejects malformed runId UUID without invoking retryRun', async () => {
      const response = await harness
        .client()
        .post('/workflows/00000000-0000-4000-8000-000000000000/runs/invalid/retry')
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(harness.workflowService.retryRun).not.toHaveBeenCalled();
    });

    it('forwards workflowId and runId to retryRun and responds with 204', async () => {
      const workflowId = '00000000-0000-4000-8000-000000000001';
      const runId = '00000000-0000-4000-8000-000000000002';

      const response = await harness
        .client()
        .post(`/workflows/${workflowId}/runs/${runId}/retry`)
        .set('Authorization', authHeader);

      expect(response.status).toBe(204);
      expect(harness.workflowService.retryRun).toHaveBeenCalledWith(undefined, workflowId, runId);
    });
  });

  describe('workflow UUID validation', () => {
    it('rejects non-UUID id query on GET /workflows', async () => {
      const response = await harness
        .client()
        .get('/workflows')
        .query({ id: 'invalid' })
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('rejects non-UUID id path on GET /workflows/:id', async () => {
      const response = await harness.client().get('/workflows/invalid').set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('rejects non-UUID id path on PATCH /workflows/:id', async () => {
      const response = await harness.client().patch('/workflows/invalid').set('Authorization', authHeader).send({});

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('legacy trigger response schemas', () => {
    it.each(['AssetChanged', 'Schedule'])('rejects extended trigger "%s" in closed legacy schemas', (trigger) => {
      const triggerParse = LegacyWorkflowTriggerResponseDto.schema.safeParse({ trigger, types: ['AssetV1'] });
      const templateParse = LegacyPluginTemplateResponseDto.schema.safeParse({
        key: 'sample#rule',
        title: 'Rule',
        description: '',
        trigger,
        steps: [],
        uiHints: [],
      });

      expect(triggerParse.success).toBe(false);
      expect(templateParse.success).toBe(false);
    });
  });
});
