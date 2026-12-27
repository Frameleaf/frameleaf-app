import { IdenticalFilesRepository } from 'src/repositories/identical-files.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe(IdenticalFilesRepository.name, () => {
  it('never counts a file an encrypted Locked item reads as an extra copy (FL-721)', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ files: 0, contents: 0, bytes: '0' }] }));
    try {
      await new IdenticalFilesRepository(db).countExtraCopies();
      expect(queries).toHaveLength(1);
      // the same rule as `getMembers`: such a file is never merged, so it frees no space
      expect(queries[0].sql).toContain('sealed_lock');
    } finally {
      await db.destroy();
    }
  });

  it('re-elects canonicalAssetId on the old physical_file when linkToKept moves a canonical asset (FL-2160)', async () => {
    const oldPhysicalId = '00000000-0000-4000-8000-000000000001';
    const keptPhysicalId = '00000000-0000-4000-8000-000000000002';
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('FOR UPDATE OF a')) {
        return { rows: [{ id: 'asset-b', physicalOriginalFileId: oldPhysicalId }] };
      }
      if (sql.includes('FROM public.physical_file')) {
        return { rows: [{ '?column?': 1 }] };
      }
      if (sql.includes('INSERT INTO public.identical_file_change')) {
        return { rows: [{ id: 'change-id' }] };
      }
    });
    try {
      await new IdenticalFilesRepository(db).linkToKept({
        runId: 'run-id',
        assetId: 'asset-b',
        ownPath: '/data/library/bob/photo.jpg',
        keptAssetId: 'asset-a',
        kept: { id: keptPhysicalId, path: '/data/library/alice/photo.jpg' },
        content: { sha256: Buffer.alloc(32, 1), sizeInBytes: 100 },
        unchanged: () => Promise.resolve(true),
      });
      expect(
        queries.some(({ sql }) => sql.includes('UPDATE public.physical_file') && sql.includes('"canonicalAssetId"')),
      ).toBe(true);
    } finally {
      await db.destroy();
    }
  });

  it('takes lockDuplicateOwner inside groupPhotos (FL-2160)', async () => {
    const { db, queries } = scriptedKysely();
    try {
      await new IdenticalFilesRepository(db).groupPhotos('owner-id', ['a1', 'a2'], 'dup-id');
      expect(queries[0].sql).toBe('begin');
      expect(queries.some(({ sql }) => sql.includes('pg_advisory_xact_lock'))).toBe(true);
      expect(queries.at(-1)?.sql).toBe('commit');
    } finally {
      await db.destroy();
    }
  });
});
