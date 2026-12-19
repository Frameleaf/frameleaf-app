import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('IntegrityRepository efficiency guards (FL-2205)', () => {
  it('short-circuits getTrackedPaths before running develop/workflow JSONB unions when core tables match all paths', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from "asset"')) {
        return { rows: [{ path: '/data/library/a.jpg' }, { path: '/data/thumbs/b.webp' }] };
      }
      return { rows: [] };
    });

    try {
      const result = await new IntegrityRepository(db).getTrackedPaths(['/data/library/a.jpg', '/data/thumbs/b.webp']);
      expect(result).toEqual([{ path: '/data/library/a.jpg' }, { path: '/data/thumbs/b.webp' }]);
      expect(queries).toHaveLength(1);
      expect(queries.some(({ sql }) => sql.includes('photography_workflow'))).toBe(false);
      expect(queries.some(({ sql }) => sql.includes('physical_file'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('checks develop/workflow and in-flight tables only for paths still unmatched after core and physical_file lookups', async () => {
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('from "asset"')) {
        return { rows: [{ path: '/data/library/a.jpg' }] };
      }
      if (sql.includes('from "physical_file"')) {
        return { rows: [{ path: '/data/library/registered.jpg' }] };
      }
      if (sql.includes('asset_develop_revision')) {
        return { rows: [{ path: '/data/thumbs/dev-preview.jpg' }] };
      }
      return { rows: [] };
    });

    try {
      const result = await new IntegrityRepository(db).getTrackedPaths([
        '/data/library/a.jpg',
        '/data/library/registered.jpg',
        '/data/thumbs/dev-preview.jpg',
      ]);
      expect(result.map(({ path }) => path).toSorted()).toEqual([
        '/data/library/a.jpg',
        '/data/library/registered.jpg',
        '/data/thumbs/dev-preview.jpg',
      ]);
      const developQuery = queries.find(({ sql }) => sql.includes('asset_develop_revision'))!;
      // Only the single remaining unmatched path is passed into the wide develop/workflow UNION.
      expect(developQuery.parameters[0]).toEqual(['/data/thumbs/dev-preview.jpg']);
    } finally {
      await db.destroy();
    }
  });

  it('returns distinct completed external library IDs scanned at or after since', async () => {
    const since = new Date('2026-10-18T00:00:00.000Z');
    const { db, queries } = scriptedKysely(() => ({
      rows: [{ libraryId: 'lib-1' }, { libraryId: 'lib-2' }],
    }));

    try {
      const ids = await new IntegrityRepository(db).getRecentlyScannedLibraryIds(since);
      expect([...ids].toSorted()).toEqual(['lib-1', 'lib-2']);
      expect(queries[0].sql).toContain("kind = 'library_scan'");
      expect(queries[0].parameters).toEqual([since]);
    } finally {
      await db.destroy();
    }
  });
});
