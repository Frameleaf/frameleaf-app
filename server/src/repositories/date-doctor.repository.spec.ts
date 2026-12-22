import { DateDoctorRepository } from 'src/repositories/date-doctor.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('DateDoctorRepository locking and manual re-lock detection', () => {
  const ownerId = '00000000-0000-4000-8000-000000000001';
  const batchId = '00000000-0000-4000-8000-000000000002';
  const assetA = '00000000-0000-4000-8000-000000000010';
  const assetB = '00000000-0000-4000-8000-000000000020';

  it('locks asset rows then asset_exif rows in deterministic sorted order before updating in undoBatch', async () => {
    const batchRow = {
      id: batchId,
      userId: ownerId,
      count: 2,
      undoneAt: null,
      createdAt: new Date(),
    };
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from "date_fix_batch"')) {
        return { rows: [batchRow] };
      }
      if (sql.includes('from "date_fix_item"')) {
        return { rows: [{ assetId: assetB }, { assetId: assetA }] };
      }
      if (sql.startsWith('update asset\n')) {
        return {
          rows: [
            { assetId: assetA, previousLocks: [] },
            { assetId: assetB, previousLocks: ['timeZone'] },
          ],
        };
      }
      if (sql.includes('update "date_fix_batch"')) {
        return { rows: [{ ...batchRow, undoneAt: new Date() }] };
      }
      return { rows: [] };
    });

    try {
      const repository = new DateDoctorRepository(db);
      const effects = vi.fn().mockResolvedValue(undefined);
      const result = await repository.undoBatch(ownerId, batchId, new Date('2026-01-01T00:00:00Z'), effects);
      expect(result?.alreadyUndone).toBe(false);
      expect(result?.restored).toHaveLength(2);
      expect(effects).toHaveBeenCalledTimes(1);

      const statements = queries.map(({ sql }) => sql);
      const lockAssetIndex = statements.findIndex(
        (statement) => /from asset\b/i.test(statement) && /order by id for no key update/i.test(statement),
      );
      const lockExifIndex = statements.findIndex(
        (statement) => statement.includes('from asset_exif') && /order by "assetId" for update/i.test(statement),
      );
      const updateAssetIndex = statements.findIndex((statement) => statement.startsWith('update asset\n'));
      const updateExifIndex = statements.findIndex((statement) => statement.startsWith('update asset_exif'));
      const markUndoneIndex = statements.findIndex((statement) => statement.includes('update "date_fix_batch"'));

      expect(lockAssetIndex).toBeGreaterThan(0);
      expect(lockExifIndex).toBeGreaterThan(lockAssetIndex);
      expect(updateAssetIndex).toBeGreaterThan(lockExifIndex);
      expect(updateExifIndex).toBeGreaterThan(updateAssetIndex);
      expect(markUndoneIndex).toBeGreaterThan(updateExifIndex);
      expect(statements[markUndoneIndex]).toContain('clock_timestamp()');
    } finally {
      await db.destroy();
    }
  });

  it('skips asset_exif update in undoBatch when no rows were restored', async () => {
    const batchRow = { id: batchId, userId: ownerId, count: 1, undoneAt: null, createdAt: new Date() };
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from "date_fix_batch"')) {
        return { rows: [batchRow] };
      }
      if (sql.includes('from "date_fix_item"')) {
        return { rows: [{ assetId: assetA }] };
      }
      if (sql.includes('update "date_fix_batch"')) {
        return { rows: [{ ...batchRow, undoneAt: new Date() }] };
      }
      return { rows: [] };
    });

    try {
      const repository = new DateDoctorRepository(db);
      const result = await repository.undoBatch(ownerId, batchId, new Date('2026-01-01T00:00:00Z'), async () => {});
      expect(result?.restored).toEqual([]);
      expect(queries.some(({ sql }) => sql.startsWith('update asset_exif'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('compares asset_exif.updatedAt against undone_batch.undoneAt in lockedByHand so manual re-locks take effect immediately', async () => {
    const { db, queries } = scriptedKysely();
    try {
      const repository = new DateDoctorRepository(db);
      await repository.getScanRows(ownerId);
      const scanQuery = queries[0]?.sql ?? '';
      const matches = scanQuery.match(/asset_exif\."updatedAt"\s*<=\s*undone_batch\."undoneAt"/g) ?? [];
      expect(matches).toHaveLength(2);
    } finally {
      await db.destroy();
    }
  });
});
