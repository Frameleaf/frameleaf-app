import * as fs from 'node:fs/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  BUDDY_CAPTURE_LOCK,
  PhysicalFileRepository,
  countPathReferences,
  filePathLockKey,
  recoverFileTrashMoves,
  withFileTrashMove,
} from 'src/repositories/physical-file.repository.js';
import { tryPromise } from 'src/utils/promise.js';
import { ScriptedQuery, scriptedKysely } from 'test/scripted-kysely.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

const path = '/data/library/owner/2024/photo.jpg';
const referenceAnswer =
  (retained = 0) =>
  (query: ScriptedQuery) => {
    if (query.sql.includes('public.buddy_backup_reference')) {
      return { rows: [{ count: String(retained) }] };
    }
    if (query.sql.includes('count(')) {
      return { rows: [{ count: '0' }] };
    }
  };

describe(PhysicalFileRepository.name, () => {
  it('retains a path pinned by a saved output or Buddy capture', async () => {
    const { db } = scriptedKysely(referenceAnswer(1));
    const unlink = vi.fn().mockResolvedValue(undefined);
    await expect(new PhysicalFileRepository(db).deleteUnreferencedPath(path, unlink)).resolves.toEqual({
      deleted: false,
      references: 1,
    });
    expect(unlink).not.toHaveBeenCalled();
  });

  it('deletes an unreferenced path inside the Buddy and path locks', async () => {
    const { db, queries } = scriptedKysely(referenceAnswer());
    const unlink = vi.fn(() => {
      const statements = queries.map(({ sql }) => sql);
      expect(statements[0]).toBe('begin');
      expect(queries.find(({ sql }) => sql.includes('pg_advisory_xact_lock_shared'))?.parameters).toContain(
        BUDDY_CAPTURE_LOCK,
      );
      expect(statements.some((sql) => sql.includes('pg_advisory_xact_lock('))).toBe(true);
      expect(statements).not.toContain('commit');
      return Promise.resolve();
    });
    await expect(new PhysicalFileRepository(db).deleteUnreferencedPath(path, unlink)).resolves.toEqual({
      deleted: true,
      references: 0,
    });
    expect(unlink).toHaveBeenCalledTimes(1);
    expect(queries.at(-1)?.sql).toBe('commit');
  });

  it('keeps a queued deletion when the asset removal rolled back', async () => {
    const { db } = scriptedKysely((query) =>
      query.sql.startsWith('select "id" from "asset"') ? { rows: [{ id: 'asset-id' }] } : referenceAnswer()(query),
    );
    const unlink = vi.fn().mockResolvedValue(undefined);
    await expect(
      new PhysicalFileRepository(db).deleteUnreferencedPath(path, unlink, { removedAssetId: 'asset-id' }),
    ).resolves.toEqual({ deleted: false, references: 1 });
    expect(unlink).not.toHaveBeenCalled();
  });

  it('rolls back the physical row cleanup when unlink fails', async () => {
    const { db, queries } = scriptedKysely(referenceAnswer());
    await expect(
      new PhysicalFileRepository(db).deleteUnreferencedPath(path, () => Promise.reject(new Error('disk failure'))),
    ).rejects.toThrow('disk failure');
    expect(queries.at(-1)?.sql).toBe('rollback');
    expect(queries.some(({ sql }) => sql === 'commit')).toBe(false);
  });
  it('normalizes paths before deriving advisory lock keys (FL-2160)', () => {
    expect(filePathLockKey('/data//library/owner/./photo.jpg')).toBe(filePathLockKey('/data/library/owner/photo.jpg'));
  });

  it('counts active upload resources, parts and Library care kept paths in countPathReferences (FL-2160)', async () => {
    const { db, queries } = scriptedKysely(referenceAnswer());
    await new PhysicalFileRepository(db).deleteUnreferencedPath(path, vi.fn().mockResolvedValue(undefined));
    const retainedSql = queries.find(({ sql }) => sql.includes('public.buddy_backup_reference'))?.sql ?? '';
    expect(retainedSql).toContain('public.asset_upload_resource');
    expect(retainedSql).toContain('public.asset_upload_part');
    expect(retainedSql).toContain('public.asset_health');
    expect(retainedSql).toContain('public.asset_health_step');
    // FL-2458: creator pictures, and an imported video's cover and captions
    expect(retainedSql).toContain('public.media_creator');
    expect(retainedSql).toContain('public.asset_source');

    const { db: db2, queries: queries2 } = scriptedKysely(referenceAnswer());
    await db2
      .transaction()
      .execute((trx) => countPathReferences(trx, path, undefined, undefined, { excludeHealthAssetId: 'asset-self' }));
    const excludedQuery = queries2.find(({ sql }) => sql.includes('public.buddy_backup_reference'));
    expect(excludedQuery?.parameters).toContain('asset-self');
  });

  it('scopes updateOriginalPhysicalPathForAsset to the asset’s own physicalOriginalFileId and locks both paths (FL-2160)', async () => {
    const oldPath = '/data/upload/owner/old.jpg';
    const newPath = '/data/library/owner/new.jpg';
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('inner join "physical_file"')) {
        return { rows: [{ id: 'physical-id', path: oldPath }] };
      }
    });
    await new PhysicalFileRepository(db).updateOriginalPhysicalPathForAsset('asset-id', newPath);
    const lockKeys = queries
      .filter(({ sql }) => sql.includes('pg_advisory_xact_lock('))
      .map(({ parameters }) => parameters[0]);
    expect(lockKeys).toEqual([newPath, oldPath].toSorted().map((item) => filePathLockKey(item)));
    expect(queries.some(({ sql }) => sql.includes('inner join "physical_file"') && sql.includes('for update'))).toBe(
      true,
    );

    // If the locked row moved concurrently from `current.path` before locks were acquired, do not rewrite it.
    let calls = 0;
    const { db: db2, queries: queries2 } = scriptedKysely(({ sql }) => {
      if (sql.includes('inner join "physical_file"')) {
        calls++;
        return { rows: [{ id: 'physical-id', path: calls === 1 ? oldPath : '/data/library/owner/other.jpg' }] };
      }
    });
    await new PhysicalFileRepository(db2).updateOriginalPhysicalPathForAsset('asset-id', newPath);
    expect(queries2.some(({ sql }) => sql.startsWith('update "physical_file"'))).toBe(false);
  });

  it('refuses restoreOriginalPhysicalFile when the asset was deleted concurrently (FL-2160)', async () => {
    const { db } = scriptedKysely(() => ({ rows: [] }));
    await expect(
      new PhysicalFileRepository(db).restoreOriginalPhysicalFile('missing-asset-id', {
        path,
        checksum: Buffer.alloc(32, 1),
        sizeInBytes: 100,
      }),
    ).rejects.toThrow('photo no longer exists');
  });
});

describe('file trash recovery storage errors', () => {
  it.each(['EACCES', 'EIO'])('retains the journal when path inspection returns %s', async (code) => {
    const intent = { id: 'intent-id', oldPath: path, newPath: '/data/file-trash/intent/photo.jpg' };
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('SELECT id, "oldPath", "newPath"')) return { rows: [intent] };
      if (query.sql.includes('FOR UPDATE')) return { rows: [{ id: intent.id }] };
      return referenceAnswer(1)(query);
    });
    const inspection = vi.mocked(fs.lstat).mockRejectedValue(Object.assign(new Error(code), { code }));
    const move = vi.fn();
    try {
      await expect(recoverFileTrashMoves(db, move)).rejects.toThrow(code);
      expect(move).not.toHaveBeenCalled();
      expect(queries.some(({ sql }) => sql.includes('DELETE FROM public.move_history'))).toBe(false);
      expect(queries.at(-1)?.sql).toBe('rollback');
    } finally {
      inspection.mockReset();
    }
  });
});

it('reserves before a transaction and refuses a reservation that recovery already cleared', async () => {
  StorageCore.setMediaLocation('/data');
  const { db, queries } = scriptedKysely();
  const callback = vi.fn().mockResolvedValue(undefined);
  await expect(withFileTrashMove(db, path, 'photo.jpg', vi.fn(), callback)).rejects.toThrow('reservation changed');
  expect(callback).not.toHaveBeenCalled();
  const journal = queries.findIndex(({ sql }) => sql.includes('INSERT INTO public.move_history'));
  const transaction = queries.findIndex(({ sql }) => sql === 'begin');
  expect(journal).toBeGreaterThanOrEqual(0);
  expect(journal).toBeLessThan(transaction);
});

it('reserves again when another worker’s recovery cleared the reservation before it was locked (FL-1497)', async () => {
  StorageCore.setMediaLocation('/data');
  let checks = 0;
  const { db } = scriptedKysely(({ sql }) => {
    // the first reservation is gone by the time it is locked; the second is still there
    if (sql.includes('SELECT id FROM public.move_history') && sql.includes('FOR UPDATE') && ++checks > 1) {
      return { rows: [{ id: 'reserved' }] };
    }
  });
  const callback = vi.fn().mockResolvedValue('trashed');
  await expect(withFileTrashMove(db, path, 'photo.jpg', vi.fn(), callback)).resolves.toBe('trashed');
  expect(callback).toHaveBeenCalledTimes(1);
});

describe('universal storage upload linking from the file trash', () => {
  const checksum = Buffer.alloc(32, 9);
  const upload = '/data/upload/owner/aa/bb/upload.jpg';
  const target = '/data/upload/owner/aa/bb/upload-restored.jpg';
  const trashed = {
    id: '00000000-0000-4000-8000-000000000009',
    path: '/data/file-trash/trash-id/photo.jpg',
    originalFileName: 'photo.jpg',
  };
  const script = (failAt?: string) => {
    let intent: { id: string; oldPath: string; newPath: string } | undefined;
    return scriptedKysely(({ sql, parameters }) => {
      if (failAt && sql.includes(failAt)) {
        throw new Error('registration failed');
      }
      if (sql.includes('INSERT INTO public.move_history')) {
        intent = { id: String(parameters[0]), oldPath: String(parameters[2]), newPath: String(parameters[3]) };
      }
      if (sql.includes('SELECT id, "oldPath", "newPath"')) {
        return { rows: intent ? [intent] : [] };
      }
      if (sql.includes('FROM public.move_history') && sql.includes('FOR UPDATE')) {
        return { rows: intent ? [{ id: intent.id }] : [] };
      }
      if (sql.includes('DELETE FROM public.move_history')) {
        intent = undefined;
      }
      if (sql.includes('count(')) {
        return { rows: [{ count: sql.includes('public.physical_file_trash trashed') ? '1' : '0' }] };
      }
      if (sql.startsWith('select "asset"."id", "asset"."originalPath"') && !sql.includes('asset_exif')) {
        return { rows: [{ id: 'asset-id', originalPath: upload, physicalOriginalFileId: null, encrypted: false }] };
      }
      if (sql.includes('FROM public.physical_file_trash')) {
        return { rows: [trashed] };
      }
      if (sql.startsWith('insert into "physical_file"')) {
        return { rows: [{ id: 'physical-id', path: String(parameters[2]) }] };
      }
    });
  };
  const options = (
    untrash: (from: string, to: string) => Promise<void>,
    verifyResult: string | null = 'verified-id',
    identifyResult: string | null = verifyResult,
  ) => ({
    verify: vi.fn().mockResolvedValue(verifyResult),
    identify: vi.fn().mockResolvedValue(identifyResult),
    untrash,
  });

  it('takes a verified trashed copy back under a file-trash journal and links the upload to it', async () => {
    const { db, queries } = script();
    const untrash = vi.fn().mockResolvedValue(undefined);
    const opts = options(untrash);
    await expect(
      new PhysicalFileRepository(db).linkUploadedOriginal('asset-id', { checksum, sizeInBytes: 10 }, opts),
    ).resolves.toMatchObject({ linked: true });
    expect(opts.verify).toHaveBeenCalledWith(trashed.path);
    expect(opts.identify).toHaveBeenCalledWith(trashed.path);
    expect(untrash).toHaveBeenCalledExactlyOnceWith(trashed.path, target);
    expect(queries.some(({ sql }) => sql.includes('INSERT INTO public.move_history'))).toBe(true);
    expect(queries.at(-1)?.sql).toBe('commit');
  });

  it('keeps the healthy upload instead of untrashing an unverified/corrupt trashed copy (FL-2160)', async () => {
    const { db, queries } = script();
    const untrash = vi.fn().mockResolvedValue(undefined);
    const opts = options(untrash, null, null);
    await expect(
      new PhysicalFileRepository(db).linkUploadedOriginal('asset-id', { checksum, sizeInBytes: 10 }, opts),
    ).resolves.toMatchObject({ linked: false, physicalFile: { path: upload } });
    expect(opts.verify).toHaveBeenCalledWith(trashed.path);
    expect(untrash).not.toHaveBeenCalled();
    expect(queries.at(-1)?.sql).toBe('commit');
  });

  it('keeps the healthy upload when the trashed copy changes between verify and path lock (FL-2160)', async () => {
    const { db } = script();
    const untrash = vi.fn().mockResolvedValue(undefined);
    const opts = options(untrash, 'identity-before', 'identity-changed');
    await expect(
      new PhysicalFileRepository(db).linkUploadedOriginal('asset-id', { checksum, sizeInBytes: 10 }, opts),
    ).resolves.toMatchObject({ linked: false, physicalFile: { path: upload } });
    expect(untrash).not.toHaveBeenCalled();
  });

  it('puts the file back in the trash via journal recovery when the link cannot be recorded', async () => {
    const files = new Set([trashed.path]);
    const inspection = vi.mocked(fs.lstat).mockImplementation((filePath) =>
      tryPromise(() => {
        if (!files.has(String(filePath))) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return {} as never;
      }),
    );
    onTestFinished(() => {
      inspection.mockReset();
    });

    const { db, queries } = script('insert into "physical_file"');
    const untrash = vi.fn((from: string, to: string) =>
      tryPromise(() => {
        files.delete(from);
        files.add(to);
      }),
    );
    await expect(
      new PhysicalFileRepository(db).linkUploadedOriginal('asset-id', { checksum, sizeInBytes: 10 }, options(untrash)),
    ).rejects.toThrow('registration failed');
    expect(untrash.mock.calls).toEqual([
      [trashed.path, target],
      [target, trashed.path],
    ]);
    expect(files).toEqual(new Set([trashed.path]));
    expect(queries.some(({ sql }) => sql === 'rollback')).toBe(true);
  });

  it('falls back to keeping the healthy upload when the restored target already exists or adoption throws (FL-2160)', async () => {
    const inspection = vi.mocked(fs.lstat).mockImplementation((filePath) =>
      tryPromise(() => {
        if (String(filePath) === target) {
          return {} as never;
        }
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }),
    );
    onTestFinished(() => {
      inspection.mockReset();
    });

    const { db } = script();
    const untrash = vi.fn().mockResolvedValue(undefined);
    await expect(
      new PhysicalFileRepository(db).linkUploadedOriginal('asset-id', { checksum, sizeInBytes: 10 }, options(untrash)),
    ).resolves.toMatchObject({ linked: false, physicalFile: { path: upload } });
    expect(untrash).not.toHaveBeenCalled();

    inspection.mockReset();
    const { db: db2 } = script();
    const failingUntrash = vi.fn().mockRejectedValue(new Error('already holds a different file'));
    await expect(
      new PhysicalFileRepository(db2).linkUploadedOriginal(
        'asset-id',
        { checksum, sizeInBytes: 10 },
        options(failingUntrash),
      ),
    ).resolves.toMatchObject({ linked: false, physicalFile: { path: upload } });
  });
});
