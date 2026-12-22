import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DateDoctorRepository } from 'src/repositories/date-doctor.repository.js';
import {
  executeSetDateTimeOriginal,
  executeSetDateTimeOriginals,
  executeUnlockProperties,
  executeUpdateAllExif,
  executeUpdateDateTimeOriginal,
  executeUpsertExif,
} from 'src/repositories/internal/asset-exif.js';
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

  it('does not treat whole-row asset_exif.updatedAt changes as date re-locks in lockedByHand', async () => {
    const { db, queries } = scriptedKysely();
    try {
      const repository = new DateDoctorRepository(db);
      await repository.getScanRows(ownerId);
      const scanQuery = queries[0]?.sql ?? '';
      expect(scanQuery).not.toContain('asset_exif."updatedAt"');
      const undoneMatches = scanQuery.match(/undone_item\."previousLocks"/g) ?? [];
      expect(undoneMatches).toHaveLength(2);
    } finally {
      await db.destroy();
    }
  });

  it('settles undone date_fix_item.previousLocks only on date lock changes and unlocks, never on unrelated EXIF writes', async () => {
    const { db, queries } = scriptedKysely(({ sql }) =>
      sql.includes('returning')
        ? { rows: [{ assetId: assetA, dateTimeOriginal: new Date('2026-01-01T00:00:00Z'), timeZone: 'UTC' }] }
        : { rows: [] },
    );
    try {
      // Unrelated description edit preserves pending-undo eligibility (does not touch date_fix_item).
      await executeUpsertExif(db, {
        exif: { assetId: assetA, description: 'sunset', lockedProperties: ['description'] },
        lockedPropertiesBehavior: 'append',
      });
      await executeUnlockProperties(db, assetA, ['description']);
      await executeUpdateAllExif(db, [assetA], { description: 'sunrise' });
      expect(queries.some(({ sql }) => sql.includes('update date_fix_item'))).toBe(false);

      // Unlocking dateTimeOriginal/timeZone (sidecar completion) settles those locks on undone items.
      await executeUnlockProperties(db, assetA, ['dateTimeOriginal', 'timeZone']);
      const unlockSettle = queries.findLast(({ sql }) => sql.includes('update date_fix_item'));
      expect(unlockSettle).toBeDefined();
      expect(unlockSettle!.parameters).toContainEqual(['dateTimeOriginal', 'timeZone']);
      expect(unlockSettle!.parameters).toContainEqual([assetA]);

      // Manual date re-lock via upsertExif settles only the locked date property.
      const beforeUpsertDate = queries.length;
      await executeUpsertExif(db, {
        exif: {
          assetId: assetA,
          dateTimeOriginal: new Date('2026-01-01T00:00:00Z'),
          lockedProperties: ['dateTimeOriginal'],
        },
        lockedPropertiesBehavior: 'append',
      });
      const upsertSettle = queries.slice(beforeUpsertDate).find(({ sql }) => sql.includes('update date_fix_item'));
      expect(upsertSettle).toBeDefined();
      expect(upsertSettle!.parameters).toContainEqual(['dateTimeOriginal']);

      // Direct date setters and bulk date updates also settle undone date locks.
      for (const run of [
        () => executeUpdateDateTimeOriginal(db, [assetA], 60, 'UTC'),
        () => executeSetDateTimeOriginal(db, assetA, new Date('2026-01-01T00:00:00Z')),
        () =>
          executeSetDateTimeOriginals(db, [{ assetId: assetA, dateTimeOriginal: new Date('2026-01-01T00:00:00Z') }]),
        () => executeUpdateAllExif(db, [assetA], { dateTimeOriginal: new Date('2026-01-01T00:00:00Z') }),
      ]) {
        const before = queries.length;
        await run();
        expect(queries.slice(before).some(({ sql }) => sql.includes('update date_fix_item'))).toBe(true);
      }
    } finally {
      await db.destroy();
    }
  });

  it('uses microsecond text cursor for AssetRepository.getEventStoryCandidates keyset pagination', async () => {
    const { db, queries } = scriptedKysely();
    try {
      const assets = new AssetRepository(db);
      await assets.getEventStoryCandidates(
        ownerId,
        new Date('2024-01-01T00:00:00Z'),
        new Date('2025-01-01T00:00:00Z'),
        {
          includeLandmarks: false,
          limit: 5000,
          after: { localDateTime: '2024-06-01T10:00:00.123456Z', id: assetA },
        },
      );
      expect(queries[0]?.sql).toContain('YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
      expect(queries[0]?.sql).toContain('::timestamptz');
      expect(queries[0]?.parameters).toContain('2024-06-01T10:00:00.123456Z');
    } finally {
      await db.destroy();
    }
  });
});
