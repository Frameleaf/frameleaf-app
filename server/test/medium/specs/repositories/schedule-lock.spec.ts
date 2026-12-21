import { Kysely, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { DatabaseLock } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { getKyselyConfig } from 'src/utils/database.js';
import { canonicalDatabaseUrl } from 'test/fixtures/canonical-database.js';
import { getKyselyDB } from 'test/utils.js';

it('knows whether the session a schedule lock was taken on still holds it', async () => {
  const admin = await getKyselyDB('fl1850_schedule_lock');
  const database = await sql<{ name: string }>`SELECT current_database() AS name`.execute(admin);
  const url = canonicalDatabaseUrl(process.env.FRAMELEAF_TEST_POSTGRES_URL!, database.rows[0].name);
  const pools = [0, 1].map(() => new Kysely<DB>(getKyselyConfig({ connectionType: 'url', url })));
  const [first, second] = pools.map(
    (db) => new DatabaseRepository(db, LoggingRepository.create(), new ConfigRepository()),
  );
  const lock = DatabaseLock.BackupSequence;
  try {
    expect(await first.holdsLock(lock)).toBe(false);
    expect(await first.tryLock(lock)).toBe(true);
    expect(await first.holdsLock(lock)).toBe(true);
    expect(await second.tryLock(lock)).toBe(false);
    expect(await second.holdsLock(lock)).toBe(false);

    // the connection it was taken on is closed, and another server takes it
    await sql`
      SELECT pg_terminate_backend(pid) FROM pg_locks
      WHERE locktype = 'advisory' AND objid = ${lock} AND granted
    `.execute(admin);
    await vi.waitFor(async () => expect(await second.tryLock(lock)).toBe(true));
    expect(await second.holdsLock(lock)).toBe(true);
    await vi.waitFor(async () => expect(await first.holdsLock(lock)).toBe(false));
    expect(await first.tryLock(lock)).toBe(false);
  } finally {
    for (const db of pools) {
      await db.destroy();
    }
    await admin.destroy();
  }
});
