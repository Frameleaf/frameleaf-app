import { Kysely, sql } from 'kysely';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { DatabaseService } from 'src/services/database.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * FL-2475: a table that is mostly space left by deleted rows is rebuilt overnight with PostgreSQL 19's
 * `REPACK (CONCURRENTLY)`, against the real server: the file shrinks, the rows stay, and it holds off while
 * another session keeps an older view of the database (a backup), which would see the rebuilt table as empty.
 */
describe('unused table space (FL-2475)', () => {
  let db: Kysely<DB>;
  let sut: DatabaseService;
  let repository: DatabaseRepository;
  const limits = { minBytes: 1024 ** 2, emptyRatio: 10 };
  /** Starting a rebuild waits for every write in flight on the server, other specs' included: give it time. */
  const patient = 60_000;
  const idle = { active: 0, waiting: 0, paused: 0, completed: 0, failed: 0, delayed: 0 };

  const diskBytes = async () =>
    (await sql<{ bytes: number }>`SELECT pg_total_relation_size('system_metadata')::float8 AS bytes`.execute(db))
      .rows[0].bytes;
  const rows = async () =>
    (
      await sql<{ count: number; digest: string }>`
        SELECT count(*)::int AS count, md5(string_agg(key || value::text, ',' ORDER BY key)) AS digest
        FROM system_metadata`.execute(db)
    ).rows[0];
  /** 40,000 rows of about 1 kB, then all but every 400th deleted: what stays is spread over the whole file. */
  const bloat = async () => {
    await sql`INSERT INTO system_metadata (key, value)
      SELECT 'fl-2475-' || n, jsonb_build_object('n', n, 'pad', repeat(md5(n::text), 30))
      FROM generate_series(1, 40000) n`.execute(db);
    await sql`DELETE FROM system_metadata WHERE key LIKE 'fl-2475-%' AND substring(key from 9)::int % 400 <> 0`.execute(
      db,
    );
  };

  beforeEach(async () => {
    db = await getKyselyDB();
    const { ctx, sut: service } = newMediumService(DatabaseService, {
      database: db,
      real: [DatabaseRepository],
      mock: [LoggingRepository, JobRepository],
    });
    ctx.getMock(JobRepository).getJobCounts.mockResolvedValue(idle);
    sut = service;
    repository = ctx.get(DatabaseRepository);
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('gives the space of deleted rows back to the disk and keeps every row', async () => {
    await bloat();
    const before = { bytes: await diskBytes(), rows: await rows() };
    expect(before.bytes).toBeGreaterThan(20 * 1024 ** 2);

    await expect(sut.reclaimTableSpace(limits, patient)).resolves.toEqual(['system_metadata']);

    expect(await diskBytes()).toBeLessThan(before.bytes / 10);
    expect(await rows()).toEqual(before.rows);
    // nothing is left to do the next night
    await expect(sut.reclaimTableSpace(limits, patient)).resolves.toEqual([]);
  });

  it('does nothing on a database whose tables are not large', async () => {
    await bloat();
    const before = await diskBytes();
    await expect(sut.reclaimTableSpace()).resolves.toEqual([]);
    expect(await diskBytes()).toBe(before);
  });

  it('holds off while a backup, or any session keeping an older view of the database, is connected', async () => {
    await bloat();
    const before = await diskBytes();
    await expect(repository.getRepackState()).resolves.toMatchObject({ slots: expect.any(Number), snapshots: 0 });
    expect((await repository.getRepackState()).version).toBeGreaterThanOrEqual(190_000);

    await db.connection().execute(async (other) => {
      // a transaction that takes a new view with every statement is no risk, open or not
      await sql`BEGIN`.execute(other);
      await sql`SELECT count(*) FROM system_metadata`.execute(other);
      await expect(repository.getRepackState()).resolves.toMatchObject({ snapshots: 0 });
      await sql`ROLLBACK`.execute(other);

      // one that keeps its first view is: after the rebuild it would read an empty table
      await sql`BEGIN ISOLATION LEVEL REPEATABLE READ`.execute(other);
      await sql`SELECT 1`.execute(other);
      await expect(repository.getRepackState()).resolves.toMatchObject({ snapshots: 1 });
      await expect(sut.reclaimTableSpace(limits, patient)).resolves.toEqual([]);
      expect(await diskBytes()).toBe(before);
      await sql`ROLLBACK`.execute(other);

      // and so is pg_dump from its first moment, before it has read anything
      await sql`SET application_name = 'pg_dump'`.execute(other);
      await expect(repository.getRepackState()).resolves.toMatchObject({ snapshots: 1 });
      await sql`RESET application_name`.execute(other);
    });

    await expect(sut.reclaimTableSpace(limits, patient)).resolves.toEqual(['system_metadata']);
  });

  it('gives up when a reader that began during the rebuild still holds the table, and leaves it as it was', async () => {
    await bloat();
    const before = { bytes: await diskBytes(), rows: await rows() };
    await db.connection().execute(async (other) => {
      // what pg_dump and Buddy Backup hold from their start to their end: the rebuild cannot swap the table under it
      await sql`BEGIN`.execute(other);
      await sql`LOCK TABLE system_metadata IN ACCESS SHARE MODE`.execute(other);
      await expect(sut.reclaimTableSpace(limits, 200)).resolves.toEqual([]);
      await sql`ROLLBACK`.execute(other);
    });
    expect(await diskBytes()).toBe(before.bytes);
    expect(await rows()).toEqual(before.rows);
    await expect(sut.reclaimTableSpace(limits, patient)).resolves.toEqual(['system_metadata']);
  });
});
