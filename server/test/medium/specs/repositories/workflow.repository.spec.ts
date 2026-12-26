import { Kysely, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { AssetMetadataKey, AssetType, AssetVisibility, WorkflowResult, WorkflowType } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(WorkflowRepository) };
};

const pluginDto = (id: string) => ({
  enabled: true,
  name: `schema-stage-${id}`,
  title: 'Schema stage plugin',
  description: 'Schema stage fixture',
  author: 'Immich',
  version: '1.0.0',
  wasmBytes: Buffer.from('fixture'),
  sha256hash: createHash('sha256').update('fixture').digest(),
  templates: [],
});
const methodDto = (allowedHosts: string[]) => ({
  name: 'webhook',
  title: 'Webhook',
  description: 'Webhook fixture',
  types: [WorkflowType.AssetV1],
  allowedHosts,
});

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(WorkflowRepository.name, () => {
  it('replaces a definition only while it is still the one that was read (FL-1631)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const workflowId = randomUUID();
    await sql`
      INSERT INTO public.workflow (id, "ownerId", trigger, name, "updateId")
      VALUES (${workflowId}::uuid, ${user.id}::uuid, 'asset.uploaded', 'Guarded write', ${randomUUID()}::uuid)
    `.execute(ctx.database);
    const definition = (url: string) =>
      ({ version: 1, trigger: 'asset.uploaded', extra: {}, steps: [], marker: url }) as never;

    // nothing stored yet, and that is what was read: the write goes in
    await sut.update(workflowId, {}, { definition: definition('first'), steps: [] }, { unlessChangedFrom: null });
    expect((await sut.get(workflowId))?.definition).toMatchObject({ marker: 'first' });

    // someone saved 'second' after 'first' was read: a write based on 'first' still applies, one based on older state does not
    await sut.update(workflowId, {}, { definition: definition('second'), steps: [] });
    await sut.update(
      workflowId,
      {},
      { definition: definition('stale') as never, steps: [] },
      { unlessChangedFrom: definition('first') },
    );
    expect((await sut.get(workflowId))?.definition).toMatchObject({ marker: 'second' });

    await sut.update(
      workflowId,
      {},
      { definition: definition('third'), steps: [] },
      { unlessChangedFrom: definition('second') },
    );
    expect((await sut.get(workflowId))?.definition).toMatchObject({ marker: 'third' });
    await ctx.database.deleteFrom('workflow').where('id', '=', workflowId).execute();
  });

  it('persists and reads workflow logs with generated defaults and ownership constraints after fresh migrations', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const workflowId = randomUUID();
    await sql`
      INSERT INTO public.workflow (id, "ownerId", trigger, name, "updateId")
      VALUES (${workflowId}::uuid, ${user.id}::uuid, 'asset.uploaded', 'Log preservation', ${randomUUID()}::uuid)
    `.execute(ctx.database);
    const entry = {
      workflowId,
      workflowStepId: null,
      triggerDataId: randomUUID(),
      runId: randomUUID(),
      result: WorkflowResult.Completed,
      attempt: 0,
    };
    const id = await sut.log(entry);
    expect(id).toMatch(/^[a-f\d-]{36}$/u);
    const logs = await sut.getLogs(workflowId, { limit: 10 });
    expect(logs).toEqual([
      { ...entry, id, createdAt: expect.any(Date), errorCode: null, error: null, step: null, path: null },
    ]);
    await expect(sut.log({ ...entry, workflowStepId: randomUUID() })).rejects.toThrow();
    expect(await sut.getLogs(workflowId, { limit: 10 })).toHaveLength(1);
    // FL-2008: the path reads back as it was given, and so does one stored as a JSON string (up to 1.3.12)
    const path = [{ blockId: 'if', pathId: 'yes' }];
    const runId = randomUUID();
    const logged = await sut.log({ ...entry, runId, path });
    await expect(sut.getLatestRunAttempt(workflowId, runId)).resolves.toMatchObject({ path });
    await sql`UPDATE workflow_log_detail SET path=to_jsonb(path::text) WHERE "logId"=${logged}::uuid`.execute(
      ctx.database,
    );
    await expect(sut.getLatestRunAttempt(workflowId, runId)).resolves.toMatchObject({ path });
    expect((await sut.getLogs(workflowId, { limit: 10 })).map((log) => log.path)).toContainEqual(path);
    await ctx.database.deleteFrom('workflow').where('id', '=', workflowId).execute();
    expect(await sut.getLogs(workflowId, { limit: 10 })).toEqual([]);
    expect(await ctx.database.selectFrom('workflow_log_detail').selectAll().where('logId', '=', id).execute()).toEqual(
      [],
    );
  });

  it('upserts plugin methods with canonical allowed hosts', async () => {
    const database = await getKyselyDB();
    const sut = new PluginRepository(database, { setContext: vi.fn() } as never);

    await expect(sut.upsert(pluginDto(randomUUID()), [methodDto(['hooks.example.test'])])).resolves.toEqual(
      expect.objectContaining({
        methods: [expect.objectContaining({ name: 'webhook', allowedHosts: ['hooks.example.test'] })],
      }),
    );
  });

  it('updates canonical allowedHosts while preserving plugin identity', async () => {
    const database = await getKyselyDB();
    const sut = new PluginRepository(database, { setContext: vi.fn() } as never);
    const dto = pluginDto(randomUUID());
    await sut.upsert(dto, [methodDto(['first.example.test'])]);

    await sut.upsert(dto, [methodDto(['second.example.test'])]);

    const method = await database.selectFrom('plugin_method').select('allowedHosts').executeTakeFirstOrThrow();
    expect(method.allowedHosts).toEqual(['second.example.test']);
  });

  it('returns default and updated allowedHosts from the canonical workflow', async () => {
    const database = await getKyselyDB();
    const { ctx, sut } = setup(database);
    const { user } = await ctx.newUser();
    const pluginId = randomUUID();
    const methodId = randomUUID();
    const workflowId = randomUUID();
    await sql`
      INSERT INTO public.plugin
        (id, enabled, name, version, title, description, author, "wasmBytes", templates, "sha256hash")
      VALUES (${pluginId}::uuid, true, ${`allowed-hosts-${pluginId}`}, '1.0.0', 'Allowed hosts',
        'Allowed hosts fixture', 'Immich', decode('00', 'hex'), '[]'::jsonb, sha256(decode('00', 'hex')))
    `.execute(database);
    await sql`
      INSERT INTO public.plugin_method
        (id, "pluginId", name, title, description, types, "hostFunctions", "uiHints", schema)
      VALUES (${methodId}::uuid, ${pluginId}::uuid, 'webhook', 'Webhook', 'Webhook fixture',
        ARRAY['asset']::varchar[], true, ARRAY[]::varchar[], NULL)
    `.execute(database);
    await sql`
      INSERT INTO public.workflow (id, "ownerId", trigger, name, description, "updateId", enabled)
      VALUES (${workflowId}::uuid, ${user.id}::uuid, 'asset.uploaded', 'Allowed hosts workflow', NULL,
        ${randomUUID()}::uuid, true)
    `.execute(database);
    await sql`
      INSERT INTO public.workflow_step (id, enabled, "workflowId", "pluginMethodId", config, "order")
      VALUES (${randomUUID()}::uuid, true, ${workflowId}::uuid, ${methodId}::uuid, '{}'::jsonb, 0)
    `.execute(database);

    const legacyWorkflow = await sut.getForWorkflowRun(workflowId);
    expect(legacyWorkflow?.steps[0]).toEqual(expect.objectContaining({ allowedHosts: [] }));

    await sql`
      UPDATE public.plugin_method
      SET "allowedHosts" = ARRAY['hooks.example.test', '*.trusted.example']::varchar[]
      WHERE id = ${methodId}::uuid
    `.execute(database);
    const officialWorkflow = await setup(database).sut.getForWorkflowRun(workflowId);

    expect(officialWorkflow?.steps[0]).toEqual(
      expect.objectContaining({ allowedHosts: ['hooks.example.test', '*.trusted.example'] }),
    );
  });

  it('lets nothing of a stopped run go on: no approval to answer, no turn to release', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const workflowId = randomUUID();
    await sql`
      INSERT INTO public.workflow (id, "ownerId", trigger, name, "updateId", enabled)
      VALUES (${workflowId}::uuid, ${user.id}::uuid, 'asset.uploaded', 'Stopped', ${randomUUID()}::uuid, true)
    `.execute(ctx.database);
    const park = async (reason: 'ask' | 'limit') => {
      const row = {
        id: randomUUID(),
        workflowId,
        ownerId: user.id,
        assetId: asset.id,
        runId: randomUUID(),
        stepId: `step-${reason}`,
        reason,
        resumeAt: new Date(Date.now() + 60_000),
        state: {} as never,
      };
      await sut.pauseRun(row as never);
      return row.id;
    };
    const ask = await park('ask');
    const limit = await park('limit');
    expect(await sut.countWaiting(workflowId)).toBe(2);
    expect((await sut.getApprovals(user.id)).map(({ id }) => id)).toEqual([ask]);
    expect(await sut.getWaitingLimits()).toContainEqual({ workflowId, stepId: 'step-limit' });

    // what cancelBatches does to the runs it stops
    await sut.finishWait(ask);
    await sut.finishWait(limit);

    expect(await sut.countWaiting(workflowId)).toBe(0);
    expect(await sut.getApprovals(user.id)).toEqual([]);
    expect(await sut.answerApproval(user.id, ask, 'yes')).toBe(false);
    expect(await sut.getWaitingLimits()).not.toContainEqual({ workflowId, stepId: 'step-limit' });
    expect(await sut.releaseLimitTurns(workflowId, 'step-limit', 5, 60_000)).toEqual([]);
    expect(await sut.cancelWaiting(workflowId)).toBe(0);
  });

  describe('isWorkflowEligible', () => {
    /**
     * Regression test for R1: the NSFW EXISTS subquery in `utils/database.ts`
     * was self-shadowed because the inner `FROM asset` reused the outer alias.
     * Both `asset.id` references resolved to the inner table → the EXISTS
     * effectively asked "is ANY asset NSFW in the DB" instead of "is THIS
     * asset NSFW." Effect: any deployment with ≥1 NSFW asset reported
     * isNsfw=true for every isWorkflowEligible call and ALL workflows were
     * blocked for ALL assets.
     *
     * This test creates two assets, marks one NSFW, and asserts that the
     * other one is still reported as eligible. Without the alias fix, the
     * second assertion would (incorrectly) return false.
     */
    it('reports only the NSFW asset as ineligible when the DB contains a mix', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      const { user } = await ctx.newUser();

      const { asset: nsfwAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: safeAsset } = await ctx.newAsset({ ownerId: user.id });

      // Mark only nsfwAsset as NSFW. This row triggers the inner-table
      // shadowing bug because the broken EXISTS would match for ANY asset
      // having is_nsfw=true.
      await defaultDatabase.updateTable('asset').set({ is_nsfw: true }).where('id', '=', nsfwAsset.id).execute();

      await ctx.newMetadata({
        assetId: nsfwAsset.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { nsfwDetection: { status: 'success', result: { isNsfw: true } } },
      });
      await ctx.newMetadata({
        assetId: safeAsset.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { nsfwDetection: { status: 'success', result: { isNsfw: false } } },
      });

      await expect(sut.isWorkflowEligible(nsfwAsset.id, { requireEnrichment: false })).resolves.toBe(false);
      await expect(sut.isWorkflowEligible(safeAsset.id, { requireEnrichment: false })).resolves.toBe(true);
    });

    it('returns false when the asset does not exist', async () => {
      const { sut } = setup(await getKyselyDB());
      await expect(
        sut.isWorkflowEligible('00000000-0000-4000-a000-000000000000', { requireEnrichment: false }),
      ).resolves.toBe(false);
    });

    it('returns false for Hidden and Locked assets', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      const { user } = await ctx.newUser();
      const { asset: hidden } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Hidden });
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

      await expect(sut.isWorkflowEligible(hidden.id, { requireEnrichment: false })).resolves.toBe(false);
      await expect(sut.isWorkflowEligible(locked.id, { requireEnrichment: false })).resolves.toBe(false);
    });

    it('returns false for a trashed asset (deletedAt != null)', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });

      await expect(sut.isWorkflowEligible(asset.id, { requireEnrichment: false })).resolves.toBe(false);
    });

    it('respects requireEnrichment when ml-enrichment metadata is absent', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await expect(sut.isWorkflowEligible(asset.id, { requireEnrichment: true })).resolves.toBe(false);
      await expect(sut.isWorkflowEligible(asset.id, { requireEnrichment: false })).resolves.toBe(true);
    });

    it('does not ask a video for the check only photos get, in a preview either', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      const { user } = await ctx.newUser();
      await ctx.newAsset({ ownerId: user.id });
      const { asset: video } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });

      await expect(sut.isWorkflowEligible(video.id, { requireEnrichment: true })).resolves.toBe(true);
      await expect(sut.previewSource(user.id, { filter: {} }, null, true)).resolves.toEqual({
        count: 1,
        exampleAssetIds: [video.id],
      });
    });

    it('returns true when requireEnrichment is set and ml-enrichment metadata is present', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({
        assetId: asset.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { nsfwDetection: { status: 'success', result: { isNsfw: false } } },
      });

      await expect(sut.isWorkflowEligible(asset.id, { requireEnrichment: true })).resolves.toBe(true);
    });
  });
});
