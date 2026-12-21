import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { JobName, QueueCommand, QueueName } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { finishRuns } from 'src/queue/run-summary.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { QueueExecution } from 'src/queue/types.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { QueueService } from 'src/services/queue.service.js';
import { nightWork } from 'src/utils/night-work.js';
import { getKyselyDB, newTestService } from 'test/utils.js';

describe('atomic initial run admission', () => {
  let db: Kysely<any>;
  let jobs: JobRepository;
  let store: SqlQueueStore;
  let queue: string;
  let workerId: string;
  const item = () => ({ name: JobName.ImageDescriptionQueueAll, data: { force: true } }) as const;
  const submit = () => jobs.createRun(queue, {}, () => jobs.queue(item()));
  const runs = () => db.selectFrom('job_run').selectAll().where('kind', '=', queue).execute();
  const assertNoAdmission = async () => {
    expect(await runs()).toEqual([]);
    expect(await db.selectFrom('job').select('id').where('queue', '=', queue).execute()).toEqual([]);
  };
  /** The coordinator sweep finishes runs (FL-1265); run it, then every run in `ids` must be finished. */
  const assertFinished = async (ids: string[]) => {
    await finishRuns(db, 1000);
    const rows = await db.selectFrom('job_run').selectAll().where('id', 'in', ids).execute();
    // A start that coalesced into live work returned that work's run, so an id can repeat.
    expect(rows).toHaveLength(new Set(ids).size);
    for (const row of rows) {
      expect(row.enumerationDone).toBe(true);
      expect(row.finishedAt).not.toBeNull();
    }
  };

  beforeAll(async () => {
    db = await getKyselyDB();
    store = new SqlQueueStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });
  beforeEach(async () => {
    queue = `run-admission-${randomUUID()}`;
    workerId = randomUUID();
    await store.initialize([queue], workerId);
    jobs = new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
    for (const name of [
      JobName.ImageDescriptionQueueAll,
      JobName.LibraryScanRun,
      JobName.AssetEncodeVideoQueueAll,
      JobName.WorkflowAssetTrigger,
      JobName.NotifyAlbumUpdate,
    ]) {
      jobs['handlers'][name] = { queueName: queue as QueueName } as never;
    }
  });

  it('keeps same-subject jobs with their own identity in one run, including a debounced re-queue', async () => {
    const asset = randomUUID();
    const album = randomUUID();
    const notify = (recipientId: string) =>
      jobs.queue({ name: JobName.NotifyAlbumUpdate, data: { id: album, recipientId, delay: 60_000 } });
    const runId = await jobs.createRun(queue, {}, async () => {
      for (const workflowId of [randomUUID(), randomUUID()]) {
        await jobs.queue({
          name: JobName.WorkflowAssetTrigger,
          data: { workflowId, assetId: asset, runId: randomUUID(), executionId: randomUUID() },
        });
      }
      await notify('u1');
      await notify('u2');
    });
    // a later job of the same run postpones the same album email: cancel the waiting one, queue it again
    const execution = { claim: { runId, rootItemKey: null }, buffering: false } as unknown as QueueExecution;
    const again = queueExecution.run(execution, () =>
      jobs['intent']({ name: JobName.NotifyAlbumUpdate, data: { id: album, recipientId: 'u1', delay: 60_000 } }),
    );
    await jobs.removeJob(JobName.NotifyAlbumUpdate, `${album}/u1`);
    await store.enqueue([again]);
    const rows = await db
      .selectFrom('job')
      .select(['name', 'state', 'runId', 'externalId'])
      .where('queue', '=', queue)
      .where('state', '!=', 'cancelled')
      .orderBy('externalId')
      .execute();
    expect(rows.filter((row) => row.name === JobName.WorkflowAssetTrigger)).toHaveLength(2);
    expect(
      rows.filter((row) => row.name === JobName.NotifyAlbumUpdate).map((row) => [row.externalId, row.runId]),
    ).toEqual([
      [`${album}/u1`, runId],
      [`${album}/u2`, runId],
    ]);
  });

  it('keeps every later shared search a job of one run asks for, which the run itself would drop (FL-1337 F8)', async () => {
    jobs['handlers'][JobName.MediaHealthLocateMissing] = { queueName: queue as QueueName } as never;
    const runId = await store.createRun(queue, {});
    // a fix running as a job of an administrator's queue run (Generate thumbnails, say)
    const execution = { claim: { runId, rootItemKey: null }, buffering: false } as unknown as QueueExecution;
    const request = { name: JobName.MediaHealthLocateMissing, data: { userId: randomUUID(), pending: true } } as const;
    const live = () =>
      db
        .selectFrom('job')
        .select(['runId', 'itemKey'])
        .where('queue', '=', queue)
        .where('state', 'in', ['pending', 'waiting', 'active'])
        .execute();
    const searchRuns = () =>
      db
        .updateTable('job')
        .set({ state: 'completed', finishedAt: new Date() })
        .where('queue', '=', queue)
        .where('state', 'in', ['pending', 'waiting'])
        .execute();

    // as a job of the run, the owner's search runs once; the run then drops the next request for good
    await store.enqueue([queueExecution.run(execution, () => jobs['intent'](request))]);
    await expect(live()).resolves.toHaveLength(1);
    await searchRuns();
    await store.enqueue([queueExecution.run(execution, () => jobs['intent'](request))]);
    await expect(live()).resolves.toEqual([]);

    // outside the run, each request after a search has run is a search of its own
    for (let request_ = 0; request_ < 2; request_++) {
      await queueExecution.run(execution, () => jobs.queueOutsideRun([request]));
      await expect(live()).resolves.toEqual([{ runId: null, itemKey: null }]);
      // and a burst still collapses into the one waiting search
      await queueExecution.run(execution, () => jobs.queueOutsideRun([request]));
      await expect(live()).resolves.toHaveLength(1);
      await searchRuns();
    }
  });

  it('discards prepared intents when later validation fails and exposes nothing during preparation', async () => {
    await expect(
      jobs.createRun(queue, {}, async () => {
        await jobs.queue(item());
        await assertNoAdmission();
        throw new Error('validation rejected');
      }),
    ).rejects.toThrow('validation rejected');
    await assertNoAdmission();
  });

  it('rolls back the run, intents and item ledger after an actual SQL admission failure', async () => {
    const admissionStore = jobs['store'];
    const enqueue = admissionStore.enqueue.bind(admissionStore);
    const injected = vi.spyOn(admissionStore, 'enqueue').mockImplementationOnce(async (intents, tx, liveRunId) => {
      await enqueue(intents, tx, liveRunId);
      await sql`select 1 / 0`.execute(tx!);
      return 0;
    });
    try {
      await expect(submit()).rejects.toThrow(/division by zero/);
      await assertNoAdmission();
    } finally {
      injected.mockRestore();
    }
    const accepted = await submit();
    const [claim] = await store.claim(queue, workerId);
    expect(claim.runId).toBe(accepted);
    expect(await store.complete(claim, [])).toBe(true);
    await assertFinished([accepted]);
  });

  it('settles an accepted empty selection immediately', async () => {
    const id = await jobs.createRun(queue, {}, async () => {});
    await assertFinished([id]);
    expect(await store.claim(queue, workerId)).toEqual([]);
  });

  it('rejects oversized initial submissions before admission', async () => {
    await expect(jobs.createRun(queue, {}, () => jobs.queueAll(Array.from({ length: 251 }, item)))).rejects.toThrow(
      'limited to 250 initial intents',
    );
    await assertNoAdmission();
  });

  it('rejects nested admissions and independent transactional admission before either can write', async () => {
    await expect(jobs.createRun(queue, {}, () => submit().then(() => {}))).rejects.toThrow('cannot be nested');
    await expect(
      jobs.createRun(queue, {}, () => db.transaction().execute((tx) => jobs.queueInTransaction(tx, item()))),
    ).rejects.toThrow('independent transaction');
    await assertNoAdmission();
  });

  it('rejects manifest admission inside the callback before materializing a selection', async () => {
    await expect(
      jobs.createRun(queue, {}, () =>
        jobs.queueSelection(JobName.ImageDescription, db.selectFrom('asset').select('id')).then(() => {}),
      ),
    ).rejects.toThrow('not queueSelection');
    await assertNoAdmission();
  });

  it('returns the run already doing the work when the same start is asked for again (FL-1265)', async () => {
    const ids = await Promise.all([submit(), submit()]);
    expect(new Set(ids).size).toBe(1);
    expect(await runs()).toHaveLength(1);
    const claims = await store.claim(queue, workerId);
    expect(claims).toHaveLength(1);
    expect(claims[0].runId).toBe(ids[0]);
    expect(await submit()).toBe(ids[0]);
    expect(await store.complete(claims[0], [])).toBe(true);
    await assertFinished(ids);
    expect(await store.getRun(ids[0])).toMatchObject({ state: 'completed', countsPhotos: false, total: 1 });
  });

  it('retains latest-active replacement accounting until that replacement actually completes', async () => {
    const start = () => jobs.createRun(queue, {}, () => jobs.queue({ name: JobName.LibraryScanRun }));
    const firstId = await start();
    const [first] = await store.claim(queue, workerId);
    const latestId = await start();
    expect(await store.complete(first, [])).toBe(true);
    await assertFinished([firstId]);
    expect((await runs()).find((run) => run.id === latestId)).toMatchObject({ finishedAt: null });
    const [latest] = await store.claim(queue, workerId);
    expect(latest.runId).toBe(latestId);
    expect(await store.complete(latest, [])).toBe(true);
    await assertFinished([latestId]);
  });

  it.each(['pending', 'active'] as const)(
    'settles four %s producer replacements without closing an independent active run',
    async (state) => {
      await store.setConcurrency(queue, 2);
      const independentId = await submit();
      const [independent] = await store.claim(queue, workerId);
      const start = (force = false) =>
        jobs.createRun(queue, {}, () => jobs.queue({ name: JobName.LibraryScanRun, data: { force } }));
      const ids = [await start()];
      const predecessor = state === 'active' ? (await store.claim(queue, workerId))[0] : undefined;
      for (let replacement = 0; replacement < 4; replacement++) ids.push(await start(replacement === 3));
      // FL-1265: a replaced start counts only its own jobs; once replaced it has nothing live and finishes.
      await assertFinished(ids.slice(state === 'active' ? 1 : 0, -1).filter((id) => id !== ids.at(-1)));
      expect((await store.listRuns(100, 0)).find((run) => run.id === independentId)).toMatchObject({
        enumerationDone: true,
        finishedAt: null,
        state: 'running',
        stageTotals: { active: 1 },
      });
      if (predecessor) expect(await store.complete(predecessor, [])).toBe(true);
      const claims = await store.claim(queue, workerId);
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ runId: ids.at(-1), data: { force: true }, attempt: 1 });
      expect(await store.complete(claims[0], [])).toBe(true);
      await assertFinished(ids);
      expect(await store.claim(queue, workerId)).toEqual([]);
      expect(await db.selectFrom('job_attempt').select('attempt').where('jobId', '=', claims[0].id).execute()).toEqual([
        { attempt: 1 },
      ]);
      expect((await runs()).find((run) => run.id === independentId)).toMatchObject({ finishedAt: null });
      expect(await store.complete(independent, [])).toBe(true);
      await assertFinished([independentId]);
    },
  );

  it('preserves a stopped checkpoint owner even before it has materialized a selection', async () => {
    const start = () => jobs.createRun(queue, {}, () => jobs.queue({ name: JobName.LibraryScanRun }));
    const originalId = await start();
    const [producer] = await store.claim(queue, workerId);
    const checkpoint = { domainRunId: randomUUID() };
    await queueExecution.run(
      {
        claim: producer,
        signal: new AbortController().signal,
        progress: () => {},
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      },
      () => jobs.prepareCheckpoint('setup', () => Promise.resolve(checkpoint)),
    );
    await store.defer(producer, 'source-unavailable');
    const latestId = await start();
    expect(
      await db.selectFrom('job').select(['runId', 'data']).where('id', '=', producer.id).executeTakeFirstOrThrow(),
    ).toMatchObject({ runId: originalId, data: { _producerCheckpoints: { setup: checkpoint } } });
    await sql`update job set "availableAt" = now() where id = ${producer.id}::uuid`.execute(db);
    const [resumed] = await store.claim(queue, workerId);
    expect(resumed.runId).toBe(originalId);
    expect(await store.complete(resumed, [])).toBe(true);
    const [latest] = await store.claim(queue, workerId);
    expect(latest.runId).toBe(latestId);
    expect(await store.complete(latest, [])).toBe(true);
    await assertFinished([originalId, latestId]);
    expect(await store.claim(queue, workerId)).toEqual([]);
  });

  it('rolls back deferred child run admission with parent publication, then admits it once on acceptance', async () => {
    await jobs.queue(item());
    const [parent] = await store.claim(queue, workerId);
    const context: QueueExecution = {
      claim: parent,
      signal: new AbortController().signal,
      progress: () => {},
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: true,
    };
    const childId = await queueExecution.run(context, () =>
      jobs.createRun(queue, {}, () => jobs.queue({ name: JobName.AssetEncodeVideoQueueAll, data: {} })),
    );
    expect(await runs()).toEqual([]);
    await expect(
      store.complete(parent, [], async (tx) => {
        for (const adopt of context.adoptions) await adopt(tx);
        throw new Error('parent publication rolled back');
      }),
    ).rejects.toThrow('parent publication rolled back');
    expect(await runs()).toEqual([]);
    expect(await db.selectFrom('job').select('id').where('parentId', '=', parent.id).execute()).toEqual([]);
    expect(
      await store.complete(parent, [], async (tx) => {
        for (const adopt of context.adoptions) await adopt(tx);
      }),
    ).toBe(true);
    const [child] = await store.claim(queue, workerId);
    expect(child.runId).toBe(childId);
    expect(await store.complete(child, [])).toBe(true);
    await assertFinished([childId]);
  });

  it('rejects immediate admission from an expired parent claim without creating a child run', async () => {
    await jobs.queue(item());
    const [claim] = await store.claim(queue, workerId);
    await sql`update job set "leaseExpiresAt" = now() - interval '1 second' where id = ${claim.id}::uuid`.execute(db);
    const context: QueueExecution = {
      claim,
      signal: new AbortController().signal,
      progress: () => {},
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: false,
    };
    await expect(queueExecution.run(context, submit)).rejects.toThrow('Producer lost its claim');
    expect(await runs()).toEqual([]);
  });

  it.each(['expired', 'cancelled', 'token-replaced', 'aborted'] as const)(
    'rolls back initial intents when the parent becomes %s during admission',
    async (reason) => {
      await jobs.queue(item());
      const [parent] = await store.claim(queue, workerId);
      const abort = new AbortController();
      const context: QueueExecution = {
        claim: parent,
        signal: abort.signal,
        progress: () => {},
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };
      const admissionStore = jobs['store'];
      const admit = admissionStore.admitRun.bind(admissionStore);
      const fault = vi.spyOn(admissionStore, 'admitRun').mockImplementationOnce(async (...args) => {
        const admitted = await admit(...args); // Real run and job rows exist inside the transaction before authority changes.
        const tx = args[4];
        switch (reason) {
          case 'expired': {
            await sql`update job set "leaseExpiresAt" = clock_timestamp() - interval '1 second'
            where id = ${parent.id}::uuid`.execute(tx);
            break;
          }
          case 'cancelled': {
            await sql`update job set "cancelRequestedAt" = clock_timestamp() where id = ${parent.id}::uuid`.execute(tx);
            break;
          }
          case 'token-replaced': {
            await sql`update job set token = gen_random_uuid() where id = ${parent.id}::uuid`.execute(tx);
            break;
          }
          case 'aborted': {
            abort.abort(new Error('parent stopped during admission'));
            // No default
            break;
          }
        }
        return admitted;
      });
      try {
        await expect(
          queueExecution.run(context, () =>
            jobs.createRun(queue, {}, () => jobs.queue({ name: JobName.AssetEncodeVideoQueueAll, data: {} })),
          ),
        ).rejects.toThrow(reason === 'aborted' ? 'parent stopped during admission' : 'Producer lost its claim');
      } finally {
        fault.mockRestore();
      }
      expect(await runs()).toEqual([]);
      expect(await db.selectFrom('job').select(['id', 'runId', 'token']).where('queue', '=', queue).execute()).toEqual([
        { id: parent.id, runId: null, token: parent.token },
      ]);
    },
  );

  it('empty settles a waiting checkpoint owner and its never-started latest run', async () => {
    const start = () => jobs.createRun(queue, {}, () => jobs.queue({ name: JobName.LibraryScanRun }));
    const originalId = await start();
    const [owner] = await store.claim(queue, workerId);
    const context: QueueExecution = {
      claim: owner,
      signal: new AbortController().signal,
      progress: () => {},
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: false,
    };
    await queueExecution.run(context, () => jobs.prepareCheckpoint('setup', () => Promise.resolve({ accepted: true })));
    await store.defer(owner, 'source-unavailable');
    const latestId = await start();
    await sql`update job set state = 'waiting' where id = ${owner.id}::uuid`.execute(db);
    await jobs.empty(queue as QueueName);
    await assertFinished([originalId, latestId]);
    const reads = await store.listRuns(100, 0);
    expect(reads.find((run) => run.id === originalId)).toMatchObject({ state: 'cancelled' });
    // The never-started latest request had no job of its own: its run finishes empty.
    expect(reads.find((run) => run.id === latestId)).toMatchObject({ total: 0, finishedAt: expect.any(Date) });
    expect(await store.claim(queue, workerId)).toEqual([]);
    expect(await db.selectFrom('job').select(['state', 'latestPending']).where('id', '=', owner.id).execute()).toEqual([
      { state: 'cancelled', latestPending: null },
    ]);
  });

  it('does not create a run after the real QueueService rejects an already-active start', async () => {
    await jobs.queue(item());
    expect(await store.claim(queue, workerId)).toHaveLength(1);
    const { sut } = newTestService(QueueService);
    Object.assign(sut, { jobRepository: jobs });
    await expect(sut.runCommandLegacy(queue as QueueName, { command: QueueCommand.Start })).rejects.toThrow(
      'Job is already running',
    );
    expect(await runs()).toEqual([]);
  });

  it('marks the runs a scheduled night opens with that night, and only those (FL-1430)', async () => {
    const night = { startedAt: '2026-11-11T02:33:00.226Z', manual: false };
    jobs['handlers'][JobName.ImageDescription] = { queueName: queue as QueueName } as never;
    const selectionOf = async (id: string) =>
      (await db.selectFrom('job_run').select('selection').where('id', '=', id).executeTakeFirstOrThrow()).selection;

    // the night queues a producer outside any run: the job carries its night ...
    await nightWork.run(night, () => jobs.queue(item()));
    const [producer] = await store.claim(queue, workerId);
    expect(producer.data._night).toEqual(night);
    // ... and the run it opens when it runs is the night's
    const context: QueueExecution = {
      claim: producer,
      signal: new AbortController().signal,
      progress: () => {},
      progressUnits: 0,
      adoptions: [],
      followups: [],
      buffering: false,
    };
    const producerRun = await queueExecution.run(context, () => jobs.ensureProducerRun());
    expect(await selectionOf(producerRun!)).toEqual({ night });
    // a folder scan the night's scan-all task queues opens its run marked too
    const scan = randomUUID();
    const libraryId = randomUUID();
    await db
      .transaction()
      .execute((tx) =>
        queueExecution.run(context, () => jobs['ensureLibraryScanRunRow'](tx, { operationId: scan, libraryId })),
      );
    expect(await selectionOf(scan)).toEqual({ libraryId, night });

    // a selection the night queues outside a job, and a run it admits, are the night's too
    const { runId: selected } = await nightWork.run(night, () =>
      jobs.queueSelection(
        JobName.ImageDescription,
        db
          .selectFrom('asset')
          .select('id')
          .where(sql<boolean>`false`),
      ),
    );
    expect(await selectionOf(selected)).toEqual({ night });
    const admitted = await nightWork.run(night, () => jobs.createRun(queue, { holds: {} }, async () => {}));
    expect(await selectionOf(admitted)).toEqual({ holds: {}, night });

    // the same work started by a person carries no night
    const { runId: manual } = await jobs.queueSelection(
      JobName.ImageDescription,
      db
        .selectFrom('asset')
        .select('id')
        .where(sql<boolean>`false`),
    );
    expect(await selectionOf(manual)).toEqual({});
    await jobs.queue({ name: JobName.AssetEncodeVideoQueueAll, data: { force: false } });
    const { rows } = await sql<{ data: Record<string, unknown> }>`select data from job
      where queue = ${queue} and name = ${JobName.AssetEncodeVideoQueueAll}`.execute(db);
    expect(rows.map(({ data }) => data._night)).toEqual([undefined]);
    // a job queued again outside the night with the old data (a copy of the night's) carries no night
    await jobs.queue({ name: JobName.LibraryScanRun, data: { _night: night } } as never);
    const { rows: copied } = await sql<{ data: Record<string, unknown> }>`select data from job
      where queue = ${queue} and name = ${JobName.LibraryScanRun}`.execute(db);
    expect(copied.map(({ data }) => data._night)).toEqual([undefined]);
  });

  it('preserves caller-owned explicit run IDs outside createRun admission', async () => {
    const id = randomUUID();
    await sql`insert into job_run(id, kind, selection, "enumerationDone") values (${id}::uuid, ${queue}, '{}', true)`.execute(
      db,
    );
    await db.transaction().execute((tx) => jobs.queueInTransaction(tx, item(), id));
    const [claim] = await store.claim(queue, workerId);
    expect(claim.runId).toBe(id);
    expect(await store.complete(claim, [])).toBe(true);
    await assertFinished([id]);
  });
});
