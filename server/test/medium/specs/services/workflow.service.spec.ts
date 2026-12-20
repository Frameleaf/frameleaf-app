import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { Kysely, sql } from 'kysely';
import { WorkflowResult, WorkflowRunErrorCode, WorkflowType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createWorkflowHarness = (db: Kysely<DB> = sharedDb) =>
  newMediumService(WorkflowService, {
    database: db,
    real: [WorkflowRepository, PluginRepository, AccessRepository],
    mock: [LoggingRepository],
  });

const createAuthenticatedUser = async (ctx: ReturnType<typeof createWorkflowHarness>['ctx']) => {
  const { user } = await ctx.newUser();
  return { user, auth: factory.auth({ user }) };
};

const sampleWasmPayload = Buffer.from('random-wasm-bytes');
const sampleManifestDigest = Buffer.from('some-manifest-hash');

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(WorkflowService.name, () => {
  let installedPluginId: string;

  beforeAll(async () => {
    const { ctx } = createWorkflowHarness();
    const savedPlugin = await ctx.get(PluginRepository).upsert(
      {
        enabled: true,
        name: 'test-core-plugin',
        title: 'Test Core Plugin',
        description: 'A test core plugin for workflow tests',
        author: 'Test Author',
        version: '1.0.0',
        templates: [],
        wasmBytes: sampleWasmPayload,
        sha256hash: sampleManifestDigest,
      },
      [
        {
          name: 'test-filter',
          title: 'Test Filter',
          description: 'A test filter',
          types: [WorkflowType.AssetV1],
          schema: undefined,
        },
        {
          name: 'test-action',
          title: 'Test Action',
          description: 'A test action',
          types: [WorkflowType.AssetV1],
          schema: undefined,
        },
      ],
    );

    installedPluginId = savedPlugin.id;
  });

  afterAll(async () => {
    await sharedDb.deleteFrom('plugin').where('id', '=', installedPluginId).execute();
  });

  describe('create', () => {
    it('creates a new workflow with trigger and metadata', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);

      const created = await sut.create(auth, {
        trigger: WorkflowTrigger.AssetCreate,
        name: 'test-workflow',
        description: 'A test workflow',
        enabled: true,
      });

      expect(created).toMatchObject({
        id: expect.any(String),
        trigger: WorkflowTrigger.AssetCreate,
        name: 'test-workflow',
        description: 'A test workflow',
        enabled: true,
      });
    });
  });

  describe('definitions and execution accounting (FL-82, FL-179)', () => {
    it('preserves imported definitions with missing methods while keeping them paused', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);

      const imported = await sut.create(auth, {
        trigger: WorkflowTrigger.AssetCreate,
        name: 'imported',
        enabled: false,
        extra: { source: 'elsewhere' },
        steps: [
          { method: 'test-core-plugin#test-filter', config: { keep: ['a'] } },
          { method: 'missing-plugin#gone', config: { threshold: 3 }, enabled: false, extra: { note: 'kept' } },
          { method: 'test-core-plugin#test-action', config: null },
        ],
      });

      const fetched = await sut.get(auth, imported.id);
      expect(fetched.extra).toEqual({ source: 'elsewhere' });
      expect(fetched.steps.map(({ method, config, enabled, extra }) => ({ method, config, enabled, extra }))).toEqual([
        { method: 'test-core-plugin#test-filter', config: { keep: ['a'] }, enabled: true, extra: {} },
        { method: 'missing-plugin#gone', config: { threshold: 3 }, enabled: false, extra: { note: 'kept' } },
        { method: 'test-core-plugin#test-action', config: null, enabled: true, extra: {} },
      ]);
      expect(fetched.issues).toEqual([expect.objectContaining({ step: 1, code: 'method_unavailable' })]);

      // Runnable rows exist only for installed plugin methods, preserving their original step indices
      const runnableSteps = await sharedDb
        .selectFrom('workflow_step')
        .select(['id', 'order'])
        .where('workflowId', '=', imported.id)
        .orderBy('order')
        .execute();
      expect(runnableSteps).toEqual([
        { id: fetched.steps[0].id, order: 0 },
        { id: fetched.steps[2].id, order: 2 },
      ]);

      await expect(sut.update(auth, imported.id, { enabled: true })).rejects.toThrow(/unavailable/);
      expect((await sut.get(auth, imported.id)).enabled).toBe(false);
    });

    it('retains canonical definition steps after runnable rows are pruned by plugin updates', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);

      const workflow = await sut.create(auth, {
        trigger: WorkflowTrigger.AssetCreate,
        enabled: true,
        steps: [{ method: 'test-core-plugin#test-filter', config: null }],
      });

      await sharedDb.deleteFrom('workflow_step').where('workflowId', '=', workflow.id).execute();

      const fetched = await sut.get(auth, workflow.id);
      expect(fetched.steps).toHaveLength(1);

      const runSpec = await ctx.get(WorkflowRepository).getForWorkflowRun(workflow.id);
      expect(runSpec?.steps).toEqual([]);
      expect(runSpec?.definition?.steps).toHaveLength(1);
    });

    it('stores run error logs and clears log details once logging is turned off', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);
      const workflow = await sut.create(auth, {
        trigger: WorkflowTrigger.AssetCreate,
        enabled: false,
        logging: true,
      });
      const runId = '00000000-0000-4000-8000-000000000123';
      const repo = ctx.get(WorkflowRepository);

      await repo.log({
        workflowId: workflow.id,
        runId,
        result: WorkflowResult.Error,
        attempt: 1,
        errorCode: WorkflowRunErrorCode.StepFailed,
        error: 'plugin failed',
      });

      const [latestLog] = await sut.getLogs(auth, workflow.id, { limit: 10 });
      expect(latestLog).toMatchObject({ runId, attempt: 1, errorCode: 'step_failed', error: 'plugin failed' });
      expect(await repo.getLatestRunAttempt(workflow.id, runId)).toMatchObject({ attempt: 1 });

      await sut.update(auth, workflow.id, { logging: false });
      const remainingDetails = await sharedDb
        .selectFrom('workflow_log_detail')
        .selectAll()
        .where('workflowId', '=', workflow.id)
        .execute();
      expect(remainingDetails).toEqual([]);
    });

    it('tracks completed run steps idempotently per execution and clears them on retention or delete (FL-179)', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);
      const workflow = await sut.create(auth, { trigger: WorkflowTrigger.AssetCreate, enabled: false });
      const repo = ctx.get(WorkflowRepository);

      const firstExecution = '00000000-0000-4000-8000-000000000179';
      const retryExecution = '00000000-0000-4000-8000-000000000180';
      const filterStepId = '00000000-0000-4000-8000-000000000001';
      const actionStepId = '00000000-0000-4000-8000-000000000002';

      await repo.completeStep({
        executionId: firstExecution,
        workflowId: workflow.id,
        stepId: filterStepId,
        halted: false,
      });
      // Recording the same completed step a second time is a no-op
      await repo.completeStep({
        executionId: firstExecution,
        workflowId: workflow.id,
        stepId: filterStepId,
        halted: false,
      });
      await repo.completeStep({
        executionId: firstExecution,
        workflowId: workflow.id,
        stepId: actionStepId,
        halted: true,
      });

      await expect(repo.getCompletedSteps(firstExecution)).resolves.toEqual(
        new Map([
          [filterStepId, { halted: false }],
          [actionStepId, { halted: true }],
        ]),
      );
      // Separate execution ids begin with an empty completion ledger
      await expect(repo.getCompletedSteps(retryExecution)).resolves.toEqual(new Map());

      await expect(repo.deleteCompletedStepsBefore(new Date(Date.now() - 60_000))).resolves.toBe(0);
      await expect(repo.getCompletedSteps(firstExecution)).resolves.toHaveProperty('size', 2);

      await repo.completeStep({
        executionId: retryExecution,
        workflowId: workflow.id,
        stepId: filterStepId,
        halted: false,
      });
      await expect(repo.deleteCompletedStepsBefore(new Date(Date.now() + 60_000))).resolves.toBe(3);
      await expect(repo.getCompletedSteps(firstExecution)).resolves.toEqual(new Map());

      await repo.completeStep({
        executionId: firstExecution,
        workflowId: workflow.id,
        stepId: filterStepId,
        halted: false,
      });
      await sut.delete(auth, workflow.id);
      await expect(repo.getCompletedSteps(firstExecution)).resolves.toEqual(new Map());
    });

    it('rejects replay accounting queries when the workflow_run_step table is absent', async () => {
      const isolatedDb = await getKyselyDB();
      try {
        await sql`DROP TABLE workflow_run_step`.execute(isolatedDb);
        const repo = createWorkflowHarness(isolatedDb).ctx.get(WorkflowRepository);
        const executionId = '00000000-0000-4000-8000-000000000181';

        await expect(repo.getCompletedSteps(executionId)).rejects.toThrow('workflow_run_step');
        await expect(
          repo.completeStep({ executionId, workflowId: executionId, stepId: executionId, halted: false }),
        ).rejects.toThrow('workflow_run_step');
        await expect(repo.deleteCompletedStepsBefore(new Date())).rejects.toThrow('workflow_run_step');
      } finally {
        await isolatedDb.destroy();
      }
    });
  });

  describe('search', () => {
    it('returns all workflows owned by the requesting user', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);

      const first = await sut.create(auth, {
        trigger: WorkflowTrigger.AssetCreate,
        name: 'workflow-1',
        description: 'First workflow',
        enabled: true,
      });
      const second = await sut.create(auth, {
        trigger: WorkflowTrigger.AssetCreate,
        name: 'workflow-2',
        description: 'Second workflow',
        enabled: false,
      });

      const found = await sut.search(auth, {});
      expect(found).toHaveLength(2);
      expect(found).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: first.id, name: 'workflow-1' }),
          expect.objectContaining({ id: second.id, name: 'workflow-2' }),
        ]),
      );
    });

    it('returns an empty list when the user owns no workflows', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth } = await createAuthenticatedUser(ctx);

      await expect(sut.search(auth, {})).resolves.toEqual([]);
    });

    it('isolates workflows belonging to other users', async () => {
      const { sut, ctx } = createWorkflowHarness();
      const { auth: firstAuth } = await createAuthenticatedUser(ctx);
      const { auth: secondAuth } = await createAuthenticatedUser(ctx);

      await sut.create(firstAuth, {
        trigger: WorkflowTrigger.AssetCreate,
        name: 'user1-workflow',
        description: 'User 1 workflow',
        enabled: true,
      });

      await expect(sut.search(secondAuth, {})).resolves.toEqual([]);
    });
  });
});
