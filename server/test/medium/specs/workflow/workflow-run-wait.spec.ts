import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { WorkflowRepository, type WorkflowRunWaitInsert } from 'src/repositories/workflow.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { toDefinition } from 'src/utils/workflow-definition.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});

const HOUR_MS = 60 * 60 * 1000;

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database, real: [WorkflowRepository], mock: [LoggingRepository] });
  const repository = ctx.get(WorkflowRepository);
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  const workflow = await repository.create(
    { ownerId: user.id, name: 'Ask me before sharing', trigger: WorkflowTrigger.AssetCreate, enabled: true },
    toDefinition({ trigger: 'AssetCreate', source: { filter: {} }, steps: [] }),
    [],
  );
  const row = (
    reason: WorkflowRunWaitInsert['reason'],
    resumeAt: Date | null,
    stepId = 'block',
  ): WorkflowRunWaitInsert => ({
    id: randomUUID(),
    workflowId: workflow.id,
    ownerId: user.id,
    assetId: asset.id,
    runId: randomUUID(),
    stepId,
    reason,
    resumeAt,
    state: { job: { workflowId: workflow.id, assetId: asset.id, values: { trip: 'Lisbon' } } },
  });
  const setEnabled = (enabled: boolean) =>
    sql`UPDATE workflow SET enabled=${enabled} WHERE id=${workflow.id}::uuid`.execute(database);
  return { repository, user, asset, workflow, row, setEnabled };
};

describe('runs stopped at a block (FL-1976)', () => {
  it('a wait is handed back once it is over, once, with what the run carries on as', async () => {
    const { repository, workflow, row } = await setup();
    const over = row('wait', new Date(Date.now() - 1000));
    const later = row('wait', new Date(Date.now() + HOUR_MS));

    await expect(repository.pauseRun(over)).resolves.toBe(true);
    // a replay of the job that stopped writes nothing new
    await expect(repository.pauseRun(over)).resolves.toBe(false);
    await repository.pauseRun(later);
    expect(await repository.countWaiting(workflow.id)).toBe(2);

    const due = (await repository.claimDueWaits()).filter(({ workflowId }) => workflowId === workflow.id);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ id: over.id, reason: 'wait', stepId: 'block', state: over.state });
    // handed back already: the next pass leaves it alone
    expect((await repository.claimDueWaits()).some(({ id }) => id === over.id)).toBe(false);
    expect(await repository.countWaiting(workflow.id)).toBe(1);

    await repository.finishWait(over.id);
    await expect(repository.deleteFinishedWaitsBefore(new Date(Date.now() + 1000))).resolves.toBeGreaterThanOrEqual(1);
  });

  it('a run handed back whose job was lost is handed back again; a finished one is not', async () => {
    const { repository, row } = await setup();
    const [lost, done] = [row('wait', new Date(Date.now() - 1000)), row('wait', new Date(Date.now() - 1000))];
    await repository.pauseRun(lost);
    await repository.pauseRun(done);
    await repository.claimDueWaits();
    await repository.finishWait(done.id);
    await sql`UPDATE workflow_run_wait SET "resumedAt"=now() - interval '20 minutes' WHERE id IN (${lost.id}::uuid,${done.id}::uuid)`.execute(
      database,
    );

    const again = (await repository.claimDueWaits()).map(({ id }) => id);
    expect(again).toContain(lost.id);
    expect(again).not.toContain(done.id);
  });

  it('a workflow that is off holds its photos until it is on again', async () => {
    const { repository, row, setEnabled } = await setup();
    const over = row('wait', new Date(Date.now() - 1000));
    await repository.pauseRun(over);
    await setEnabled(false);
    expect((await repository.claimDueWaits()).some(({ id }) => id === over.id)).toBe(false);

    await setEnabled(true);
    expect((await repository.claimDueWaits()).some(({ id }) => id === over.id)).toBe(true);
    // turned off as the job started: held again, then handed back when it is on
    await repository.holdWait(over.id);
    expect((await repository.claimDueWaits()).some(({ id }) => id === over.id)).toBe(true);
  });

  it('a request is listed until it is answered once by its owner, then handed back with the answer', async () => {
    const { repository, user, asset, workflow, row } = await setup();
    const { ctx } = newMediumService(BaseService, { database, real: [WorkflowRepository], mock: [LoggingRepository] });
    const { user: stranger } = await ctx.newUser();
    const ask = row('ask', new Date(Date.now() + 3 * 24 * HOUR_MS));
    await repository.pauseRun(ask);

    const [approval] = await repository.getApprovals(user.id);
    expect(approval).toMatchObject({
      id: ask.id,
      workflowId: workflow.id,
      workflowName: 'Ask me before sharing',
      assetId: asset.id,
    });
    expect(approval!.resumeAt).toBeInstanceOf(Date);
    expect(await repository.getApprovals(stranger.id)).toEqual([]);
    expect((await repository.claimDueWaits()).some(({ id }) => id === ask.id)).toBe(false);

    await expect(repository.answerApproval(stranger.id, ask.id, 'yes')).resolves.toBe(false);
    await expect(repository.answerApproval(user.id, ask.id, 'no')).resolves.toBe(true);
    await expect(repository.answerApproval(user.id, ask.id, 'yes')).resolves.toBe(false);
    expect(await repository.getApprovals(user.id)).toEqual([]);

    const due = await repository.claimDueWaits();
    expect(due.find(({ id }) => id === ask.id)).toMatchObject({ reason: 'ask', answer: 'no' });
  });

  it('At most lets the first photos straight on, makes the rest wait, and gives turns as the hour has room', async () => {
    const { repository, workflow, row } = await setup();
    const [first, second, third, fourth] = [1, 2, 3, 4].map(() => row('limit', null, 'cap'));

    await expect(repository.takeLimitTurn(first!, 2, HOUR_MS, { wait: true })).resolves.toBe('passed');
    // a replay of the same job is the same turn
    await expect(repository.takeLimitTurn(first!, 2, HOUR_MS, { wait: true })).resolves.toBe('passed');
    await expect(repository.takeLimitTurn(second!, 2, HOUR_MS, { wait: true })).resolves.toBe('passed');
    await expect(repository.takeLimitTurn(third!, 2, HOUR_MS, { wait: true })).resolves.toBe('waiting');
    await expect(repository.takeLimitTurn(third!, 2, HOUR_MS, { wait: true })).resolves.toBe('waiting');
    // a run on the library is paced instead: nothing is written for the photo
    await expect(repository.takeLimitTurn(fourth!, 2, HOUR_MS, { wait: false })).resolves.toBe('full');
    expect(await repository.countWaiting(workflow.id)).toBe(1);
    expect(await repository.getWaitingLimits()).toContainEqual({ workflowId: workflow.id, stepId: 'cap' });

    // the hour is full: nobody gets a turn, and the pass does not take a photo waiting its turn as due
    expect(await repository.releaseLimitTurns(workflow.id, 'cap', 2, HOUR_MS)).toEqual([]);
    expect((await repository.claimDueWaits()).some(({ id }) => id === third!.id)).toBe(false);

    // the two that went on did so over an hour ago: there is room again
    await sql`UPDATE workflow_run_wait SET "resumedAt"=now() - interval '2 hours' WHERE id IN (${first!.id}::uuid,${second!.id}::uuid)`.execute(
      database,
    );
    const released = await repository.releaseLimitTurns(workflow.id, 'cap', 2, HOUR_MS);
    expect(released.map(({ id }) => id)).toEqual([third!.id]);
    // a replay of the job that waited does not go straight on: its run already carried on
    await expect(repository.takeLimitTurn(third!, 2, HOUR_MS, { wait: true })).resolves.toBe('waiting');
  });

  it('cancelling forgets the photos still waiting; deleting the workflow forgets them all', async () => {
    const { repository, workflow, row } = await setup();
    await repository.pauseRun(row('wait', new Date(Date.now() + HOUR_MS)));
    await repository.pauseRun(row('ask', new Date(Date.now() + HOUR_MS)));
    await expect(repository.cancelWaiting(workflow.id)).resolves.toBe(2);
    expect(await repository.countWaiting(workflow.id)).toBe(0);

    await repository.pauseRun(row('wait', new Date(Date.now() + HOUR_MS)));
    await repository.delete(workflow.id);
    expect(await repository.countWaiting(workflow.id)).toBe(0);
  });
});
