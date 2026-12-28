import { pruneQueueHistoryPage } from 'src/queue/retention.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

// FL-2474. The same against a real database: test/medium/specs/database/queue-retention.spec.ts
describe('a pass over kept queue history', () => {
  const job = (n: number) => ({ id: `job-${n}`, finishedAt: `2026-12-01T00:00:${String(n % 60).padStart(2, '0')}Z` });
  const walking = {
    finishedAt: '2026-12-01T00:00:00Z',
    id: 'job-0',
    throughAt: '2026-12-27T00:00:00Z',
    throughId: 'z',
  };
  const page = async (cursor: Record<string, unknown> | undefined, candidates: number, deletable: number) => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] };
      if (sql.includes('as "throughAt"')) return { rows: cursor ? [cursor] : [] };
      if (sql.includes('order by job."finishedAt" desc')) return { rows: [{ throughAt: 'through', throughId: 'z' }] };
      if (sql.includes('order by job."finishedAt", id limit')) {
        return { rows: Array.from({ length: candidates }, (_, n) => job(n)) };
      }
      if (sql.includes('for update skip locked') && sql.includes('from job')) {
        return { rows: Array.from({ length: candidates }, (_, n) => ({ id: job(n).id })) };
      }
      if (sql.includes('select j.id from job j')) {
        return { rows: Array.from({ length: deletable }, (_, n) => ({ id: job(n).id })) };
      }
      return { rows: [] };
    });
    try {
      const result = await pruneQueueHistoryPage(db, { housekeeping: false });
      const saved = queries.find(({ sql }) => sql.includes('insert into system_metadata(key,value)'));
      const read = queries.some(({ sql }) => sql.includes('order by job."finishedAt"'));
      return { result, saved, read };
    } finally {
      await db.destroy();
    }
  };

  it('reads nothing while it rests', async () => {
    const { result, saved, read } = await page({ resting: true, read: 0, pruned: 0 }, 250, 250);
    expect(result).toEqual({ pruned: 0, fullPage: false, due: false });
    expect(read).toBe(false);
    expect(saved).toBeUndefined();
  });

  it('counts what it has read and deleted as it goes', async () => {
    const { saved } = await page({ ...walking, startedAt: 'started', read: 500, pruned: 7, resting: false }, 250, 3);
    expect(saved?.sql).toContain("'startedAt'");
    expect(saved?.parameters).toEqual(expect.arrayContaining(['started', 750, 10]));
  });

  it('rests when it ends having deleted fewer than one job in twenty of those it read', async () => {
    const { result, saved } = await page(
      { ...walking, startedAt: 'started', read: 750, pruned: 10, resting: false },
      49,
      29,
    );
    expect(result).toEqual({ pruned: 29, fullPage: false, due: true });
    // 39 of 799
    expect(saved?.sql).toContain("'restUntil'");
    expect(saved?.parameters).toContain('started');
  });

  it('starts again at once when it ends having deleted one job in twenty or more', async () => {
    const { saved } = await page({ ...walking, startedAt: 'started', read: 750, pruned: 10, resting: false }, 50, 30);
    // 40 of 800
    expect(saved?.sql).toContain("'{}'::jsonb");
    expect(saved?.sql).not.toContain('restUntil');
  });
});
