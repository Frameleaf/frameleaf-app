import { inferLandmarks } from 'src/repositories/landmark-inference.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('inferLandmarks efficiency guards', () => {
  const ownerId = '00000000-0000-4000-8000-000000000001';
  const donorId = '00000000-0000-4000-8000-000000000010';
  const targetId = '00000000-0000-4000-8000-000000000020';

  it('skips per-asset transactions when an owner has neither recorded donors nor stale inferred rows', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('select "asset"."id", "asset"."ownerId" from "asset"')) {
        return { rows: [{ id: targetId, ownerId }] };
      }
      return { rows: [] };
    });
    try {
      await inferLandmarks(db);
      expect(queries).toHaveLength(3);
      expect(queries[0].sql).toContain('inner join "asset_landmark" as "recorded"');
      expect(queries[1].sql).toContain('from "asset_landmark" as "inferred"');
      expect(queries.some(({ sql }) => sql.includes('for update'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('skips DELETE and INSERT when inferred landmarks are unchanged', async () => {
    const takenAt = new Date('2026-01-01T12:00:00Z');
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('inner join "asset_landmark" as "recorded"')) {
        return { rows: [{ ownerId }] };
      }
      if (sql.includes('select "asset"."id", "asset"."ownerId" from "asset"')) {
        return { rows: [{ id: targetId, ownerId }] };
      }
      if (sql.includes('for update of "asset"')) {
        return {
          rows: [
            {
              id: targetId,
              ownerId,
              libraryId: null,
              fileCreatedAt: new Date('2026-01-01T12:02:00Z'),
              dateAccuracy: null,
              checksum: Buffer.from('target'),
              make: 'Canon',
              model: 'EOS R5',
              latitude: null,
              longitude: null,
            },
          ],
        };
      }
      if (sql.includes('select "landmarkId", "sourceAssetIds", "inference" from "asset_landmark"')) {
        return { rows: [{ landmarkId: 'Q243', sourceAssetIds: [donorId], inference: 'temporal' }] };
      }
      if (sql.includes('order by "donor"."fileCreatedAt" desc')) {
        return { rows: [{ id: donorId, takenAt, latitude: 48.8584, longitude: 2.2945 }] };
      }
      if (sql.includes('order by "donor"."fileCreatedAt" asc')) {
        return { rows: [] };
      }
      if (sql.includes('earth_distance')) {
        return { rows: [] };
      }
      if (sql.includes('select "landmarkId" from "asset_landmark"')) {
        return { rows: [{ landmarkId: 'Q243' }] };
      }
      return { rows: [] };
    });

    try {
      await inferLandmarks(db);
      expect(queries.some(({ sql }) => sql.includes('delete from "asset_landmark"'))).toBe(false);
      expect(queries.some(({ sql }) => sql.includes('insert into "asset_landmark"'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('re-evaluates live donors inside the transaction for stale-owner targets instead of blindly deleting', async () => {
    const takenAt = new Date('2026-01-01T12:00:00Z');
    const { db, queries } = scriptedKysely(({ sql }) => {
      // Initial donor lookup finds no donors, while stale-inferred lookup includes this owner.
      if (sql.includes('inner join "asset_landmark" as "recorded"')) {
        return { rows: [] };
      }
      if (sql.includes('from "asset_landmark" as "inferred"')) {
        return { rows: [{ ownerId }] };
      }
      if (sql.includes('select "asset"."id", "asset"."ownerId" from "asset"')) {
        return { rows: [{ id: targetId, ownerId }] };
      }
      if (sql.includes('for update of "asset"')) {
        return {
          rows: [
            {
              id: targetId,
              ownerId,
              libraryId: null,
              fileCreatedAt: new Date('2026-01-01T12:02:00Z'),
              dateAccuracy: null,
              checksum: Buffer.from('target'),
              make: 'Canon',
              model: 'EOS R5',
              latitude: null,
              longitude: null,
            },
          ],
        };
      }
      if (sql.includes('select "landmarkId", "sourceAssetIds", "inference" from "asset_landmark"')) {
        return { rows: [{ landmarkId: 'Q243', sourceAssetIds: [donorId], inference: 'temporal' }] };
      }
      // Donor was concurrently restored before this transaction ran.
      if (sql.includes('order by "donor"."fileCreatedAt" desc')) {
        return { rows: [{ id: donorId, takenAt, latitude: 48.8584, longitude: 2.2945 }] };
      }
      if (sql.includes('order by "donor"."fileCreatedAt" asc')) {
        return { rows: [] };
      }
      if (sql.includes('earth_distance')) {
        return { rows: [] };
      }
      if (sql.includes('select "landmarkId" from "asset_landmark"')) {
        return { rows: [{ landmarkId: 'Q243' }] };
      }
      return { rows: [] };
    });

    try {
      await inferLandmarks(db);
      expect(queries.some(({ sql }) => sql.includes('order by "donor"."fileCreatedAt" desc'))).toBe(true);
      expect(queries.some(({ sql }) => sql.includes('delete from "asset_landmark"'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });
});
