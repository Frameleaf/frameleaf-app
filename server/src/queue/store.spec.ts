import { SqlQueueStore } from 'src/queue/store.js';
import { QUEUE_TIMING } from 'src/queue/types.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('SqlQueueStore startedByHand priority & concurrency bounds', () => {
  const queue = 'videoConversion';
  const workerId = '00000000-0000-4000-8000-000000000001';

  it('queues startedByHand intents at PRIORITY_BY_HAND rather than startNow epoch', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ id: '00000000-0000-4000-8000-000000000010' }] }));
    try {
      const store = new SqlQueueStore(db);
      await store.enqueue([
        {
          queue,
          name: 'AssetVideoEditGeneration',
          data: { id: 'asset-1', operationId: 'op-1' },
          options: { startedByHand: true },
          safeToRetry: false,
          sensitive: false,
          deadlineMs: QUEUE_TIMING.opaqueDeadline,
        },
      ]);
      const insertSql = queries.find(({ sql }) => /insert into job\(/i.test(sql))?.sql ?? '';
      expect(insertSql).toContain("'epoch'::timestamptz + interval '1 hour'");
    } finally {
      await db.destroy();
    }
  });

  it('respects queue pause for queued startedByHand jobs while still claiming explicit startNow jobs', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from job_queue')) {
        return { rows: [{ paused: true, concurrency: 2, closed: false }] };
      }
      return { rows: [] };
    });
    try {
      const store = new SqlQueueStore(db);
      await store.claim(queue, workerId, 16);

      const claimQueries = queries.filter(({ sql }) => sql.includes('with candidates as materialized'));
      expect(claimQueries).toHaveLength(1);
      expect(claimQueries[0].sql).toContain(`"availableAt" = 'epoch'::timestamptz`);
      expect(claimQueries[0].sql).not.toContain(`interval '1 hour'`);
      // Never counts active or claims priorityByHand/ready while paused.
      expect(queries.some(({ sql }) => sql.includes("state = 'active'"))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('caps quiet-hours startedByHand claims to remaining queue concurrency instead of maxClaims', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from job_queue')) {
        return { rows: [{ paused: false, concurrency: 2, closed: true }] };
      }
      if (sql.includes("state = 'active'")) {
        return { rows: [{ active: 1 }] };
      }
      return { rows: [] };
    });
    try {
      const store = new SqlQueueStore(db);
      await store.claim(queue, workerId, 16);

      const claimQueries = queries.filter(({ sql }) => sql.includes('with candidates as materialized'));
      expect(claimQueries).toHaveLength(2);
      // 1st claim: explicit startNow overrides (`epoch`)
      expect(claimQueries[0].sql).toContain(`"availableAt" = 'epoch'::timestamptz`);
      // 2nd claim: quiet-hours priorityByHand (`epoch + 1 hour`), capped at concurrency - active = 1
      expect(claimQueries[1].sql).toContain(`"availableAt" = 'epoch'::timestamptz + interval '1 hour'`);
      expect(claimQueries[1].parameters).toContain(1);
      expect(claimQueries[1].parameters).not.toContain(16);
    } finally {
      await db.destroy();
    }
  });

  it('claims nothing during quiet hours when queue concurrency is already full', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from job_queue')) {
        return { rows: [{ paused: false, concurrency: 2, closed: true }] };
      }
      if (sql.includes("state = 'active'")) {
        return { rows: [{ active: 2 }] };
      }
      return { rows: [] };
    });
    try {
      const store = new SqlQueueStore(db);
      await store.claim(queue, workerId, 16);

      const claimQueries = queries.filter(({ sql }) => sql.includes('with candidates as materialized'));
      expect(claimQueries).toHaveLength(1);
      expect(claimQueries[0].sql).toContain(`"availableAt" = 'epoch'::timestamptz`);
    } finally {
      await db.destroy();
    }
  });
});
