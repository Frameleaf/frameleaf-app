import { CompiledQuery, Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { randomUUID } from 'node:crypto';
import { createQueueClient } from 'src/queue/connection.js';
import { QUEUE_PRUNE_BATCH, foldOpenRunsPage, pruneQueueHistory, pruneQueueHistoryPage } from 'src/queue/retention.js';
import { aggregateRun, listRuns, readFolded, readSurroundings } from 'src/queue/run-query.js';
import { finishRuns } from 'src/queue/run-summary.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { canonicalDatabaseUrl } from 'test/fixtures/canonical-database.js';
import { SCALE_ITEMS } from 'test/medium/scale.js';
import { getKyselyDB } from 'test/utils.js';

describe('bounded PostgreSQL queue history', () => {
  let db: Kysely<any>;
  let store: SqlQueueStore;
  let queue: string;
  let worker: string;
  beforeEach(async () => {
    db = await getKyselyDB();
    store = new SqlQueueStore(db);
    queue = `retention-${randomUUID()}`;
    worker = randomUUID();
    await store.initialize([queue], worker);
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('prunes at most one page of jobs per sweep and keeps the counts of a finished run after its jobs are gone', async () => {
    const runId = await store.createRun('retention-fixture', {});
    const total = QUEUE_PRUNE_BATCH * 2 + 3;
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", attempt,
      "runId", "itemKey", "rootItemKey", "finishedAt")
      select gen_random_uuid(), ${queue}, 'thumbnail', '{"source":"private-path"}'::jsonb, 'completed', true, 600000, 1,
        ${runId}::uuid, n::text, n::text, now() - interval '40 days' from generate_series(1,${total}) n`.execute(db);
    await sql`insert into job_attempt("jobId", attempt, token, "workerId", outcome, "finishedAt")
      select id, 1, gen_random_uuid(), ${worker}::uuid, 'completed', now() - interval '40 days' from job where queue = ${queue}`.execute(
      db,
    );
    await store.finishEnumeration(runId);
    // FL-1265: an open run's jobs are its counts, so nothing is pruned until the run is finished; the page is
    // still due, so the coordinator goes on to the history behind it
    expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: true, due: true });
    await sql`delete from system_metadata where key = 'frameleaf-queue-retention-cursor'`.execute(db);
    expect(await finishRuns(db, 10)).toBe(1);

    expect(await pruneQueueHistory(db)).toBe(QUEUE_PRUNE_BATCH);
    expect(await pruneQueueHistory(db)).toBe(QUEUE_PRUNE_BATCH);
    expect(await pruneQueueHistory(db)).toBe(3);
    expect(await pruneQueueHistory(db)).toBe(0);
    expect((await listRuns(db, 10, 0)).find((run) => run.id === runId)).toMatchObject({ total, completed: total });
    expect((await sql<{ count: number }>`select count(*)::int count from job_attempt`.execute(db)).rows[0].count).toBe(
      0,
    );
  });

  it('keeps a completed job for one hour and any other ended job for 30 days (FL-1485)', async () => {
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
      select gen_random_uuid(), ${queue}, name, '{}', state, true, 1, now() - age::interval from (values
        ('fresh', 'completed', '30 minutes'), ('due', 'completed', '2 hours'),
        ('failed-recent', 'failed', '2 hours'), ('failed-due', 'failed', '31 days')) v(name, state, age)`.execute(db);
    expect(await pruneQueueHistory(db)).toBe(2);
    expect(
      (await sql<{ name: string }>`select name from job where queue = ${queue} order by name`.execute(db)).rows,
    ).toEqual([{ name: 'failed-recent' }, { name: 'fresh' }]);
  });

  it('walks past retained failed history to prune due completed jobs and skips pages when all rows are under one hour old', async () => {
    // 300 failed jobs under 30 days old precede 5 completed jobs over 1 hour old in finishedAt order.
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
      select gen_random_uuid(), ${queue}, 'failed-kept', '{}', 'failed', true, 1,
        now() - interval '10 days' + (n * interval '1 second')
      from generate_series(1, ${QUEUE_PRUNE_BATCH + 50}) n`.execute(db);
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
      select gen_random_uuid(), ${queue}, 'completed-due', '{}', 'completed', true, 1,
        now() - interval '2 hours' + (n * interval '1 second')
      from generate_series(1, 5) n`.execute(db);

    // Page 1 holds retained < 30-day failed jobs and stays due so the coordinator continues in the same sweep.
    expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: true, due: true });
    // Page 2 walks past the remaining 50 failed jobs and prunes all 5 due completed jobs.
    expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 5, fullPage: false, due: true });

    // When only jobs under 1 hour old remain, `through` skips candidate scanning immediately.
    await sql`delete from job where queue = ${queue}`.execute(db);
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
      values (gen_random_uuid(), ${queue}, 'fresh', '{}', 'completed', true, 1, now() - interval '5 minutes')`.execute(
      db,
    );
    expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: false, due: false });
  });

  describe('an open run (FL-1826)', () => {
    /** One task of a photo; `age`: how long ago it ended (null: it has not). */
    const task = (runId: string, photo: string, name: string, state: string, age: string | null) =>
      sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "runId", "itemKey", "rootItemKey",
          "finishedAt")
        values (gen_random_uuid(), ${queue}, ${name}, '{}', ${state}, true, 600000, ${runId}::uuid, ${photo}, ${photo},
          now() - ${age}::interval)`.execute(db);
    const fold = async () => {
      await sql`delete from system_metadata where key = 'frameleaf-queue-fold-cursor'`.execute(db);
      while ((await foldOpenRunsPage(db)).more) {
        // every open run, to the end
      }
    };
    const left = async (runId: string) =>
      (
        await sql<{ photo: string; name: string }>`select "itemKey" photo, name from job where "runId" = ${runId}::uuid
          order by "itemKey", name`.execute(db)
      ).rows.map(({ photo, name }) => `${photo} ${name}`);
    const counted = async (runId: string) => {
      const { counts, stageTotals, unfinished } = await aggregateRun(
        db,
        { id: runId, holds: null },
        await readSurroundings(db),
        true,
      );
      return { counts, stageTotals, unfinished };
    };

    it('moves photos whose every task finished over an hour ago into its totals, and counts the same', async () => {
      const runId = await store.createRun('immich-import-derived', {});
      // finished long ago: goes
      await task(runId, 'a', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'a', 'faces', 'completed', '3 hours');
      // one task finished within the hour: stays whole
      await task(runId, 'b', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'b', 'faces', 'completed', '30 minutes');
      // a failure keeps every row: its report and Try again read them
      await task(runId, 'c', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'c', 'faces', 'failed', '2 hours');
      // still at work
      await task(runId, 'd', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'd', 'faces', 'pending', null);
      await store.finishEnumeration(runId);
      const before = await counted(runId);
      expect(before.counts).toMatchObject({ total: 4, completed: 2, failed: 1, waiting: 1 });

      await fold();
      expect(await left(runId)).toEqual(['b faces', 'b thumbnail', 'c faces', 'c thumbnail', 'd faces', 'd thumbnail']);
      expect(await readFolded(db, runId)).toEqual({
        roots: 1,
        tasks: {
          thumbnail: { n: 1, queue, since: expect.any(String) },
          faces: { n: 1, queue, since: expect.any(String) },
        },
      });
      expect(await counted(runId)).toEqual(before);
      expect(await store.runStageProgress(runId)).toEqual([
        { name: 'faces', total: 4, done: 3 },
        { name: 'thumbnail', total: 4, done: 4 },
      ]);

      // nothing is counted twice the next time round
      await fold();
      expect(await readFolded(db, runId)).toMatchObject({ roots: 1 });
      expect(await counted(runId)).toEqual(before);
    });

    it('keeps a stage whose every job is gone, and the totals once the run is finished', async () => {
      const runId = await store.createRun('immich-import-derived', {});
      await task(runId, 'a', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'b', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'c', 'thumbnail', 'pending', null);
      await store.finishEnumeration(runId);
      await fold();
      expect(await left(runId)).toEqual(['c thumbnail']);
      await sql`update job set state = 'completed', "finishedAt" = now() where "runId" = ${runId}::uuid`.execute(db);

      expect(await finishRuns(db, 100)).toBeGreaterThan(0);
      const run = (await listRuns(db, 100, 0)).find(({ id }) => id === runId);
      // a run's counts are spread onto its read: three photos, every one done
      expect(run).toMatchObject({ total: 3, completed: 3, failed: 0, waiting: 0 });
    });

    it('keeps its place while a worker holds the run, and folds once the run is free', async () => {
      const runId = await store.createRun('immich-import-derived', {});
      await task(runId, 'a', 'thumbnail', 'completed', '2 hours');
      await store.finishEnumeration(runId);
      // a worker queueing follow-up work holds the run row (for share) on another connection of the same database
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let holding!: () => void;
      const ready = new Promise<void>((resolve) => (holding = resolve));
      const hold = db.transaction().execute(async (tx) => {
        await sql`select 1 from job_run where id = ${runId}::uuid for share`.execute(tx);
        holding();
        await held;
      });
      await ready;
      await sql`delete from system_metadata where key = 'frameleaf-queue-fold-cursor'`.execute(db);
      expect(await foldOpenRunsPage(db)).toEqual({ folded: 0, more: false });
      expect(await left(runId)).toEqual(['a thumbnail']);
      release();
      await hold;
      expect((await foldOpenRunsPage(db)).folded).toBe(1);
      expect(await left(runId)).toEqual([]);
    });

    it('leaves an upload run, whose photos may come again', async () => {
      const runId = await store.createRun('upload', {});
      await task(runId, 'a', 'thumbnail', 'completed', '2 hours');
      await task(runId, 'b', 'thumbnail', 'pending', null);
      await store.finishEnumeration(runId);
      await fold();
      expect(await left(runId)).toEqual(['a thumbnail', 'b thumbnail']);
    });

    it('keeps the queue’s pace from the earliest of its tasks, folded or not', async () => {
      const runId = await store.createRun('immich-import-derived', {});
      await task(runId, 'a', 'thumbnail', 'completed', '2 hours');
      await sql`update job set "createdAt" = now() - interval '5 hours' where "runId" = ${runId}::uuid`.execute(db);
      await task(runId, 'b', 'thumbnail', 'pending', null);
      await store.finishEnumeration(runId);
      await fold();
      expect((await readFolded(db, runId)).tasks.thumbnail).toMatchObject({ n: 1, queue });
      const since = new Date((await readFolded(db, runId)).tasks.thumbnail.since!);
      expect(Date.now() - since.getTime()).toBeGreaterThan(4 * 3_600_000);
    });

    it('leaves a run that is still being enumerated or has a parked stage', async () => {
      const enumerating = await store.createRun('immich-import-derived', {});
      await task(enumerating, 'a', 'thumbnail', 'completed', '2 hours');
      const parked = await store.createRun('library-import-derived', {});
      await task(parked, 'a', 'thumbnail', 'completed', '2 hours');
      await task(parked, 'b', 'faces', 'pending', null);
      await store.finishEnumeration(parked);
      await sql`update job_run set selection = '{"holds":{"faces":"parked"}}' where id = ${parked}::uuid`.execute(db);

      await fold();
      expect(await left(enumerating)).toEqual(['a thumbnail']);
      expect(await left(parked)).toEqual(['a thumbnail', 'b faces']);
    });

    it('folds completed photos of open non-import runs once their producer job has finished', async () => {
      const runId = await store.createRun('faceDetection', {});
      const producerId = randomUUID();
      await sql`insert into job(id, queue, name, data, state, token, "safeToRetry", "deadlineMs", "runId", "itemKey", "rootItemKey")
        values (${producerId}::uuid, ${queue}, 'AssetDetectFacesQueueAll', '{}', 'active', gen_random_uuid(), true, 600000, ${runId}::uuid,
          ${`producer/${producerId}`}, null)`.execute(db);
      await task(runId, 'a', 'AssetDetectFaces', 'completed', '2 hours');
      await task(runId, 'b', 'AssetDetectFaces', 'pending', null);
      await store.finishEnumeration(runId);

      // While the producer job (rootItemKey is null) is still live, completed photos do not fold yet
      await fold();
      expect(await left(runId)).toEqual([
        'a AssetDetectFaces',
        'b AssetDetectFaces',
        `producer/${producerId} AssetDetectFacesQueueAll`,
      ]);

      // A failed producer can still be retried to admit more photos, so completed photos stay unfolded
      await sql`update job set state = 'failed', token = null, "finishedAt" = now() - interval '2 hours' where id = ${producerId}::uuid`.execute(
        db,
      );
      await fold();
      expect(await left(runId)).toEqual([
        'a AssetDetectFaces',
        'b AssetDetectFaces',
        `producer/${producerId} AssetDetectFacesQueueAll`,
      ]);

      // Once the producer finishes, completed photos (>1h old) fold into selection.folded while the run remains open
      await sql`update job set state = 'completed', token = null, "finishedAt" = now() - interval '2 hours' where id = ${producerId}::uuid`.execute(
        db,
      );
      const before = await counted(runId);
      await fold();
      expect(await left(runId)).toEqual(['b AssetDetectFaces', `producer/${producerId} AssetDetectFacesQueueAll`]);
      expect(await readFolded(db, runId)).toEqual({
        roots: 1,
        tasks: { AssetDetectFaces: { n: 1, queue, since: expect.any(String) } },
      });
      expect(await counted(runId)).toEqual(before);
    });
  });

  it('keeps the jobs of a finished run while one of its stages is parked', async () => {
    const runId = await store.createRun('retention-parked', {});
    await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "runId", "itemKey", "finishedAt")
      values (gen_random_uuid(), ${queue}, 'thumbnail', '{}', 'completed', true, 600000, ${runId}::uuid, 'a',
        now() - interval '40 days')`.execute(db);
    await sql`update job_run set "finishedAt" = now(), selection = '{"holds":{"SmartSearch":"parked"}}'
      where id = ${runId}::uuid`.execute(db);
    expect(await pruneQueueHistory(db)).toBe(0);
    await sql`update job_run set selection = '{"holds":{}}' where id = ${runId}::uuid`.execute(db);
    await sql`delete from system_metadata where key = 'frameleaf-queue-retention-cursor'`.execute(db);
    expect(await pruneQueueHistory(db)).toBe(1);
  });

  it('retains unfinished runs, active work, needs-attention work and parents of surviving children', async () => {
    const runId = await store.createRun('unfinished', {});
    await store.enqueue(
      ['parent', 'active', 'attention', 'unfinished', 'fresh'].map((name) => ({
        queue,
        name,
        data: {},
        safeToRetry: true,
        sensitive: false,
        deadlineMs: 600_000,
        ...(name === 'unfinished' && { runId, itemKey: name, rootItemKey: name }),
      })),
    );
    await sql`update job set state = case when name = 'attention' then 'needs_attention' else 'completed' end,
      "finishedAt" = now() - interval '40 days' where queue = ${queue} and name <> 'active'`.execute(db);
    await sql`update job set "finishedAt" = now() where queue = ${queue} and name = 'fresh'`.execute(db);
    const [active] = await store.claim(queue, worker);
    expect(active.name).toBe('active');
    const {
      rows: [parent],
    } = await sql<{ id: string }>`select id from job where queue = ${queue} and name = 'parent'`.execute(db);
    await store.enqueue([
      { queue, name: 'child', data: {}, safeToRetry: true, sensitive: false, deadlineMs: 600_000, parentId: parent.id },
    ]);

    expect(await pruneQueueHistory(db)).toBe(0);
    expect(
      (await sql<{ count: number }>`select count(*)::int count from job where queue = ${queue}`.execute(db)).rows[0]
        .count,
    ).toBe(6);
  });

  describe('a pass that read far more than it deleted (FL-2474)', () => {
    const cursor = sql`'frameleaf-queue-retention-cursor'`;
    const kept = (count: number) =>
      sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
        select gen_random_uuid(), ${queue}, 'kept', '{}', 'cancelled', true, 1,
          now() - interval '10 days' + (n * interval '1 second') from generate_series(1, ${count}) n`.execute(db);
    const due = () =>
      sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
        values (gen_random_uuid(), ${queue}, 'due', '{}', 'completed', true, 1, now() - interval '2 hours')`.execute(
        db,
      );
    const rest = async () => {
      const { rows } = await sql<{ minutes: number | null; walking: boolean }>`
        select round(extract(epoch from (value->>'restUntil')::timestamptz - now()) / 60)::int minutes,
          value ? 'throughAt' walking from system_metadata where key = ${cursor}`.execute(db);
      return rows[0];
    };

    it('rests for twenty times as long as the pass took, and reads nothing meanwhile', async () => {
      await kept(QUEUE_PRUNE_BATCH + 50);
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: true, due: true });
      // as if the pass had been reading for ten minutes
      await sql`update system_metadata set value = value || jsonb_build_object('startedAt', now() - interval '10 minutes')
        where key = ${cursor}`.execute(db);
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: false, due: true });
      expect(await rest()).toEqual({ minutes: 200, walking: false });

      await due();
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: false, due: false });
      expect((await sql`select 1 from job where queue = ${queue} and name = 'due'`.execute(db)).rows).toHaveLength(1);
    });

    it('rests for six hours at most', async () => {
      await kept(QUEUE_PRUNE_BATCH + 50);
      await pruneQueueHistoryPage(db);
      await sql`update system_metadata set value = value || jsonb_build_object('startedAt', now() - interval '2 days')
        where key = ${cursor}`.execute(db);
      await pruneQueueHistoryPage(db);
      expect(await rest()).toEqual({ minutes: 360, walking: false });
    });

    it('reads from the oldest job again once the rest is over', async () => {
      await kept(QUEUE_PRUNE_BATCH + 50);
      await pruneQueueHistoryPage(db);
      await pruneQueueHistoryPage(db);
      await sql`update system_metadata set value = jsonb_build_object('restUntil', now() - interval '1 second')
        where key = ${cursor}`.execute(db);
      await due();
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: true, due: true });
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 1, fullPage: false, due: true });
    });

    it('does not rest after a pass that deleted one job in twenty or more', async () => {
      await kept(QUEUE_PRUNE_BATCH);
      await sql`insert into job(id, queue, name, data, state, "safeToRetry", "deadlineMs", "finishedAt")
        select gen_random_uuid(), ${queue}, 'due', '{}', 'completed', true, 1, now() - interval '2 hours'
        from generate_series(1, 20) n`.execute(db);
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 0, fullPage: true, due: true });
      expect(await pruneQueueHistoryPage(db)).toEqual({ pruned: 20, fullPage: false, due: true });
      expect(await rest()).toEqual({ minutes: null, walking: false });
    });
  });

  it('advances past an ineligible prefix with microsecond timestamps and revisits it after children disappear', async () => {
    const parents = QUEUE_PRUNE_BATCH * 3;
    await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
      select md5('parent:' || n)::uuid,${queue},'parent','{}','completed',true,600000,
        '2026-01-01 00:00:00.123456+00'::timestamptz from generate_series(1,${parents}) n`.execute(db);
    await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","parentId")
      select md5('child:' || n)::uuid,${queue},'child','{}','pending',true,600000,
        md5('parent:' || n)::uuid from generate_series(1,${parents}) n`.execute(db);
    await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
      select md5('tail:' || n)::uuid,${queue},'tail','{}','completed',true,600000,
        '2026-01-02 00:00:00.123456+00'::timestamptz from generate_series(1,10) n`.execute(db);

    const positions = new Set<string>();
    for (let page = 0; page < 3; page++) {
      expect(await pruneQueueHistory(db)).toBe(0);
      const { rows } = await sql<{ id: string; precise: boolean }>`select value->>'id' as id,
        (value->>'finishedAt')::timestamptz='2026-01-01 00:00:00.123456+00'::timestamptz as precise
        from system_metadata where key='frameleaf-queue-retention-cursor'`.execute(db);
      expect(rows[0].precise).toBe(true);
      positions.add(rows[0].id);
    }
    expect(positions.size).toBe(3);
    expect(await pruneQueueHistory(db)).toBe(10);
    await sql`delete from job where queue=${queue} and name='child'`.execute(db);
    // FL-2474: 10 deleted of 760 read, so the next pass waits; here the wait is over
    await sql`update system_metadata set value = '{}' where key='frameleaf-queue-retention-cursor'`.execute(db);
    for (let page = 0; page < 3; page++) expect(await pruneQueueHistory(db)).toBe(QUEUE_PRUNE_BATCH);
    expect(await pruneQueueHistory(db)).toBe(0);
    expect((await sql`select id from job where queue=${queue}`.execute(db)).rows).toEqual([]);
  });

  it("moves past a page of jobs that share one microsecond on the coordinator's own connection", async () => {
    // A bare postgres() client sent `${text}::timestamptz` as a millisecond Date: the cursor fell behind these
    // 300 rows and the sweep read the same 250 forever, so the finished job after them was never deleted.
    const name = `frameleaf_${randomUUID().replaceAll('-', '')}`;
    const own = await getKyselyDB(name.slice('frameleaf_'.length));
    const url = new URL(process.env.FRAMELEAF_TEST_POSTGRES_URL!);
    url.pathname = `/${name}`;
    const coordinator = new Kysely<any>({
      dialect: new PostgresJSDialect({ postgres: createQueueClient({ connectionType: 'url', url: url.href }, 1) }),
    });
    try {
      await new SqlQueueStore(own).initialize([queue], worker);
      // held by children still pending, as the parents of an unfinished photo are
      const held = QUEUE_PRUNE_BATCH + 50;
      await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
        select md5('held:' || n)::uuid,${queue},'parent','{}','completed',true,600000,
          '2026-11-11 21:08:17.509899+00'::timestamptz from generate_series(1,${held}) n`.execute(own);
      await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","parentId")
        select gen_random_uuid(),${queue},'child','{}','pending',true,600000,md5('held:' || n)::uuid
        from generate_series(1,${held}) n`.execute(own);
      await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
        values (gen_random_uuid(),${queue},'due','{}','completed',true,600000,'2026-11-11 21:08:18+00')`.execute(own);

      expect(await pruneQueueHistoryPage(coordinator)).toMatchObject({ pruned: 0, fullPage: true });
      expect(await pruneQueueHistoryPage(coordinator)).toMatchObject({ pruned: 1, fullPage: false });
    } finally {
      await coordinator.destroy();
      await own.destroy();
    }
  });

  it('rolls the candidate cursor back when deletion fails and retries that same page', async () => {
    await store.enqueue([
      { queue, name: 'rollback', data: {}, safeToRetry: true, sensitive: false, deadlineMs: 600_000 },
    ]);
    await sql`update job set state='completed',"finishedAt"=now()-interval '40 days' where queue=${queue}`.execute(db);
    await sql`create function retention_failure() returns trigger language plpgsql as $$
      begin raise exception 'retention deletion failure'; end $$`.execute(db);
    await sql`create trigger retention_failure before delete on job for each row execute function retention_failure()`.execute(
      db,
    );
    await expect(pruneQueueHistory(db)).rejects.toThrow('retention deletion failure');
    expect(
      (await sql`select key from system_metadata where key='frameleaf-queue-retention-cursor'`.execute(db)).rows,
    ).toEqual([]);
    expect((await sql`select id from job where queue=${queue}`.execute(db)).rows).toHaveLength(1);
    await sql`drop trigger retention_failure on job`.execute(db);
    await sql`drop function retention_failure()`.execute(db);
    expect(await pruneQueueHistory(db)).toBe(1);
  });

  it('finishes a fixed traversal while new completed work arrives and revisits earlier blocked parents', async () => {
    await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
      select md5('parent:' || n)::uuid,${queue},'parent','{}','completed',true,600000,
        '2026-01-01'::timestamptz from generate_series(1,${QUEUE_PRUNE_BATCH}) n`.execute(db);
    await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","parentId")
      select md5('child:' || n)::uuid,${queue},'child','{}','pending',true,600000,
        md5('parent:' || n)::uuid from generate_series(1,${QUEUE_PRUNE_BATCH}) n`.execute(db);
    const arrive = async (page: number) => {
      await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
        select md5(${page}::text || ':' || n)::uuid,${queue},'arrival','{}','completed',true,600000,
          '2026-01-02'::timestamptz + ${page} * interval '1 day' from generate_series(1,${QUEUE_PRUNE_BATCH}) n`.execute(
        db,
      );
    };
    await arrive(0);
    expect(await pruneQueueHistory(db)).toBe(0);
    await arrive(1);
    expect(await pruneQueueHistory(db)).toBe(QUEUE_PRUNE_BATCH);
    await sql`delete from job where queue=${queue} and name='child'`.execute(db);
    await arrive(2);
    expect(await pruneQueueHistory(db)).toBe(0);
    expect(await pruneQueueHistory(db)).toBe(QUEUE_PRUNE_BATCH);
    expect((await sql`select id from job where queue=${queue} and name='parent'`.execute(db)).rows).toEqual([]);
    expect((await sql`select id from job where queue=${queue}`.execute(db)).rows).toHaveLength(QUEUE_PRUNE_BATCH * 2);
  });

  it.each([SCALE_ITEMS / 10, SCALE_ITEMS])(
    'bounds candidate work with %i ineligible retained parents',
    async (size) => {
      // Seed retained history, not executed media. Only two actual cleanup visits run here.
      await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","finishedAt")
        select md5('parent:' || n)::uuid,${queue},'parent','{}','completed',true,600000,
          '2026-01-01 00:00:00.123456+00'::timestamptz from generate_series(1,${size}) n`.execute(db);
      await sql`insert into job(id,queue,name,data,state,"safeToRetry","deadlineMs","parentId")
        select md5('child:' || n)::uuid,${queue},'child','{}','pending',true,600000,
          md5('parent:' || n)::uuid from generate_series(1,${size}) n`.execute(db);
      await sql`analyze job`.execute(db);
      const { rows: databases } = await sql<{ name: string }>`select current_database() name`.execute(db);
      const queries: CompiledQuery[] = [];
      const observed = new Kysely({
        ...getKyselyConfig({
          connectionType: 'url',
          url: canonicalDatabaseUrl(process.env.FRAMELEAF_TEST_POSTGRES_URL!, databases[0].name),
        }),
        log: (event) => {
          if (event.level === 'query') queries.push(event.query);
        },
      });
      type Plan = {
        'Relation Name'?: string;
        'Actual Rows': number;
        'Actual Loops': number;
        'Rows Removed by Filter'?: number;
        Plans?: Plan[];
      };
      const examined = (node: Plan): number =>
        (node['Relation Name']
          ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops']
          : 0) + (node.Plans ?? []).reduce((sum, child) => sum + examined(child), 0);
      const explain = async (query: CompiledQuery) => {
        const { rows } = await db.executeQuery<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
          CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, [...query.parameters]),
        );
        return examined(rows[0]['QUERY PLAN'][0].Plan);
      };
      try {
        await db.transaction().execute(async (locker) => {
          // SKIP LOCKED must not turn the page limit into a scan of every locked parent.
          await sql`select count(*) from (select id from job where queue=${queue} and name='parent' for update) locked`.execute(
            locker,
          );
          expect(await pruneQueueHistory(observed)).toBe(0);
          expect(await pruneQueueHistory(observed)).toBe(0);
          const firstPage = queries.find(({ sql }) => sql.includes('select id, "finishedAt"::text'))!;
          expect(await explain(firstPage)).toBeLessThanOrEqual(QUEUE_PRUNE_BATCH);
          const locks = queries.filter(
            ({ sql }) => sql.includes('select id from job') && sql.includes('for update skip locked'),
          );
          expect(locks).toHaveLength(2);
          for (const lock of locks) expect(await explain(lock)).toBeLessThanOrEqual(QUEUE_PRUNE_BATCH);
        });
        const pages = queries.filter(({ sql }) => sql.includes('select id, "finishedAt"::text'));
        expect(pages).toHaveLength(2);
        for (const page of pages) expect(await explain(page)).toBeLessThanOrEqual(QUEUE_PRUNE_BATCH);
        // The prior eligibility-first selector must exceed the same physical-work budget.
        const unbounded = sql`select j.id from job j
          where j.state in ('completed','failed','cancelled','blocked') and j."latestPending" is null
            and j."finishedAt" < now()-interval '30 days'
            and not exists(select 1 from job child where child."parentId"=j.id)
          order by j."finishedAt",j.id limit 250`.compile(db);
        expect(await explain(unbounded)).toBeGreaterThanOrEqual(size);
        const { rows } = await sql<{ count: number }>`select count(*)::int count from job where queue=${queue}`.execute(
          db,
        );
        expect(rows[0].count).toBe(size * 2);
      } finally {
        await observed.destroy();
      }
    },
    120_000,
  );

  it('installs vacuum settings on the frequently updated queue tables', async () => {
    const { rows } = await sql<{ relname: string; reloptions: string[] }>`select relname, reloptions from pg_class
      where oid in ('public.job'::regclass, 'public.job_attempt'::regclass, 'public.job_worker'::regclass)`.execute(db);
    expect(rows).toHaveLength(3);
    for (const row of rows)
      expect(row.reloptions).toEqual(
        expect.arrayContaining([
          'autovacuum_vacuum_scale_factor=0.02',
          'autovacuum_analyze_scale_factor=0.05',
          'autovacuum_vacuum_threshold=50',
          'autovacuum_analyze_threshold=50',
        ]),
      );
  });
});
