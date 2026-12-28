import { adoptMigrationRenames } from '@frameleaf/sql-tools';
import { Migrator } from 'kysely/migration';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

vi.mock('@frameleaf/sql-tools', async (original) => ({
  ...(await original<typeof import('@frameleaf/sql-tools')>()),
  adoptMigrationRenames: vi.fn(),
}));

vi.mock('src/schema/legacy-ledger.js', () => ({ adoptLegacyLedger: vi.fn().mockResolvedValue([]) }));

const missingTable = () =>
  Object.assign(new Error('relation "public.geodata_places_tmp" does not exist'), { code: '42P01' });

const migrate = async () => {
  const { db } = scriptedKysely();
  try {
    await new DatabaseRepository(db, { setContext: vi.fn(), log: vi.fn() } as never, {} as never).runMigrations();
  } finally {
    await db.destroy();
  }
};

describe('starting while an interrupted places import is cleaned up (FL-2505)', () => {
  const migrateToLatest = vi.spyOn(Migrator.prototype, 'migrateToLatest');

  beforeEach(() => {
    migrateToLatest.mockReset();
    vi.mocked(adoptMigrationRenames).mockResolvedValue([] as never);
  });

  afterAll(() => migrateToLatest.mockRestore());

  it('lists the tables again when one of them went away', async () => {
    migrateToLatest.mockResolvedValueOnce({ error: missingTable() }).mockResolvedValueOnce({ results: [] });

    await expect(migrate()).resolves.toBeUndefined();
    expect(migrateToLatest).toHaveBeenCalledTimes(2);
  });

  it('gives up when the table stays missing', async () => {
    migrateToLatest.mockResolvedValue({ error: missingTable() });

    await expect(migrate()).rejects.toThrow('geodata_places_tmp');
    expect(migrateToLatest).toHaveBeenCalledTimes(6);
  });

  it('never repeats a migration that failed', async () => {
    migrateToLatest.mockResolvedValue({
      error: missingTable(),
      results: [{ migrationName: '1', direction: 'Up', status: 'Error' }],
    });

    await expect(migrate()).rejects.toThrow('geodata_places_tmp');
    expect(migrateToLatest).toHaveBeenCalledOnce();
  });

  it('stops at once on any other error', async () => {
    migrateToLatest.mockResolvedValue({ error: new Error('connection refused') });

    await expect(migrate()).rejects.toThrow('connection refused');
    expect(migrateToLatest).toHaveBeenCalledOnce();
  });
});
