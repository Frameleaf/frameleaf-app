import { randomUUID } from 'node:crypto';
import { AssetVisibility } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ICloudMetadataRepository } from 'src/repositories/icloud-metadata.repository.js';
import { tryPromise } from 'src/utils/promise.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('iCloud metadata lock effect transaction', () => {
  const fixture = (count = 1, failState = false) => {
    let pending = true;
    const ids = Array.from({ length: count }, () => randomUUID());
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('from "user"')) return { rows: [{ id: 'owner' }] };
      if (query.sql.includes('FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.startsWith('SELECT DISTINCT ON'))
        return { rows: pending ? [{ id: 'resource', assetId: ids[0], signature: 'new' }] : [] };
      if (query.sql.startsWith('SELECT a."isFavorite"'))
        return {
          rows: [
            {
              isFavorite: false,
              visibility: AssetVisibility.Timeline,
              fileCreatedAt: new Date(0),
              timeZone: null,
              lockedProperties: [],
            },
          ],
        };
      if (query.sql.startsWith('SELECT source FROM')) return { rows: [{ source: { isHidden: true } }] };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) {
        if (failState) throw new Error('metadata state failed');
        pending = false;
      }
      return { rows: [] };
    });
    vi.spyOn(AssetRepository.prototype, 'lock').mockResolvedValue(ids);
    vi.spyOn(AssetLocalEffectRepository, 'selectLockedAdmissions').mockImplementation((_tx, assetIds) =>
      tryPromise(() => ({
        assetIds,
        interactiveAdmissions: [],
      })),
    );
    const append = vi.spyOn(AssetLocalEffectRepository.prototype, 'append').mockImplementation((tx) =>
      tryPromise(() => {
        expect(tx.isTransaction).toBe(true);
        expect(queries.some((query) => query.sql === 'commit')).toBe(false);
        return {} as never;
      }),
    );
    return { db, queries, ids, append, sut: new ICloudMetadataRepository(db) };
  };
  afterEach(() => vi.restoreAllMocks());

  it('stages a lock effect before commit and exposes immediate-followup ids only after success', async () => {
    const f = fixture();
    const locked: string[] = [];
    try {
      await expect(f.sut.reconcile('connection', 'owner', undefined, locked)).resolves.toBe(true);
      expect(f.append).toHaveBeenCalledWith(expect.anything(), 'owner', expect.any(String), {
        origin: { kind: 'lock' },
        assets: [],
        stacks: [],
        lockedCascade: { assetIds: f.ids, interactiveAdmissions: [] },
      });
      expect(locked).toEqual(f.ids);
      expect(f.queries.at(-1)!.sql).toBe('commit');
    } finally {
      await f.db.destroy();
    }
  });

  it('does not expose rolled-back lock ids when metadata state fails after the lock', async () => {
    const f = fixture(1, true);
    const locked: string[] = [];
    try {
      await expect(f.sut.reconcile('connection', 'owner', undefined, locked)).rejects.toThrow('metadata state failed');
      expect(locked).toEqual([]);
      expect(f.queries.at(-1)!.sql).toBe('rollback');
    } finally {
      await f.db.destroy();
    }
  });

  it('rolls back the lock when durable effect insertion fails', async () => {
    const f = fixture();
    f.append.mockRejectedValueOnce(new Error('effect failed'));
    const locked: string[] = [];
    try {
      await expect(f.sut.reconcile('connection', 'owner', undefined, locked)).rejects.toThrow('effect failed');
      expect(locked).toEqual([]);
      expect(f.queries.at(-1)!.sql).toBe('rollback');
    } finally {
      await f.db.destroy();
    }
  });

  it('preserves large lock groups using complete bounded outbox bundles', async () => {
    const f = fixture(205);
    try {
      await f.sut.reconcile('connection', 'owner');
      expect(f.append.mock.calls.map((call) => call[3].lockedCascade!.assetIds.length)).toEqual([100, 100, 5]);
      expect(f.append.mock.calls.flatMap((call) => call[3].lockedCascade!.assetIds)).toEqual(f.ids);
    } finally {
      await f.db.destroy();
    }
  });

  it('locks unpaired hidden companion motion assets alongside their hidden still', async () => {
    let pending = true;
    const stillId = randomUUID();
    const editedMotionId = randomUUID();
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('from "user"')) return { rows: [{ id: 'owner' }] };
      if (query.sql.includes('FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.startsWith('SELECT DISTINCT ON'))
        return {
          rows: pending ? [{ id: 'resource', assetId: stillId, mappedAssetId: stillId, signature: 'new' }] : [],
        };
      if (query.sql.startsWith('SELECT source FROM')) return { rows: [{ source: { isHidden: true } }] };
      if (query.sql.includes("m.role IN ('motion','edited-motion')")) return { rows: [{ assetId: editedMotionId }] };
      if (query.sql.startsWith('SELECT a."isFavorite"'))
        return {
          rows: [
            {
              isFavorite: false,
              visibility: AssetVisibility.Timeline,
              fileCreatedAt: new Date(0),
              timeZone: null,
              lockedProperties: [],
            },
          ],
        };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) pending = false;
      return { rows: [] };
    });
    const lockGroupRows = vi.spyOn(AssetRepository.prototype, 'lockGroupRows').mockResolvedValue(undefined);
    const lock = vi.spyOn(AssetRepository.prototype, 'lock').mockResolvedValue([stillId, editedMotionId]);
    vi.spyOn(AssetLocalEffectRepository, 'selectLockedAdmissions').mockImplementation((_tx, assetIds) =>
      tryPromise(() => ({ assetIds, interactiveAdmissions: [] })),
    );
    vi.spyOn(AssetLocalEffectRepository.prototype, 'append').mockResolvedValue({} as never);
    try {
      await expect(new ICloudMetadataRepository(db).reconcile('connection', 'owner')).resolves.toBe(true);
      expect(lockGroupRows).toHaveBeenCalledWith([stillId, editedMotionId], expect.anything());
      expect(lock).toHaveBeenCalledWith([stillId, editedMotionId], expect.anything(), null);
    } finally {
      await db.destroy();
    }
  });
});

describe('iCloud smart album kinds (FL-1289)', () => {
  const run = async (current: string[] | null, sources: Array<Record<string, unknown>>) => {
    let pending = true;
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('from "user"')) return { rows: [{ id: 'owner' }] };
      if (query.sql.includes('FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.startsWith('SELECT DISTINCT ON'))
        return { rows: pending ? [{ id: 'resource', assetId: 'asset', signature: 'new' }] : [] };
      if (query.sql.startsWith('SELECT a."isFavorite"'))
        return {
          rows: [
            {
              isFavorite: false,
              visibility: AssetVisibility.Timeline,
              fileCreatedAt: new Date(0),
              timeZone: null,
              lockedProperties: [],
              mediaKinds: current,
            },
          ],
        };
      if (query.sql.startsWith('SELECT source FROM')) return { rows: sources.map((source) => ({ source })) };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) pending = false;
      return { rows: [] };
    });
    try {
      await new ICloudMetadataRepository(db).reconcile('connection', 'owner');
      return queries.filter((query) => query.sql.startsWith('update "asset_exif"'));
    } finally {
      await db.destroy();
    }
  };

  it("adds every resource's smart album kinds to the file's own, in kind order", async () => {
    const updates = await run(['slow-motion'], [{ mediaKinds: ['time-lapse'] }, { mediaKinds: ['portrait'] }, {}]);
    expect(updates).toHaveLength(1);
    expect(updates[0].sql).toContain('"mediaKinds"');
    expect(updates[0].parameters).toContainEqual(['slow-motion', 'time-lapse', 'portrait']);
  });

  it('writes nothing when the file already shows them or iCloud gives none', async () => {
    await expect(run(['panorama'], [{ mediaKinds: ['panorama'] }])).resolves.toEqual([]);
    await expect(run(null, [{ isFavorite: true }])).resolves.toEqual([]);
  });
});

describe('iCloud details settle on from the last photo (FL-2472)', () => {
  const fixture = (ids: string[], settledElsewhere: string[] = []) => {
    const settled = new Set<string>();
    const named = (query: { parameters: readonly unknown[] }) =>
      ids.find((id) => query.parameters.includes(id) || query.parameters.includes(`${id}-resource`));
    const row = (id: string) => ({ id: `${id}-resource`, assetId: id, mappedAssetId: id, signature: 'new' });
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('from "user"')) return { rows: [{ id: 'owner' }] };
      if (query.sql.includes('FROM public.icloud_connection')) return { rows: [{ id: 'connection' }] };
      if (query.sql.startsWith('SELECT DISTINCT ON')) {
        const id = named(query);
        if (query.sql.includes('AND a.id=')) {
          // read again once its lock is held: the photo's own job may have settled it meanwhile
          if (id && settledElsewhere.includes(id)) settled.add(id);
          return { rows: id && !settled.has(id) ? [row(id)] : [] };
        }
        const after = query.sql.includes('r."assetId">') ? id : undefined;
        const next = ids.find((candidate) => !settled.has(candidate) && (!after || candidate > after));
        return { rows: next ? [row(next)] : [] };
      }
      if (query.sql.startsWith('SELECT a."isFavorite"'))
        return {
          rows: [
            {
              isFavorite: false,
              visibility: AssetVisibility.Timeline,
              fileCreatedAt: new Date(0),
              timeZone: null,
              lockedProperties: [],
            },
          ],
        };
      if (query.sql.startsWith('SELECT source FROM')) return { rows: [{ source: {} }] };
      if (query.sql.startsWith('UPDATE public.icloud_resource SET source=')) settled.add(named(query)!);
      return { rows: [] };
    });
    // the looks through the whole account, and where each started
    const looks = () =>
      queries
        .filter((query) => query.sql.startsWith('SELECT DISTINCT ON') && !query.sql.includes('AND a.id='))
        .map((query) => (query.sql.includes('r."assetId">') ? named(query) : undefined));
    return { db, queries, looks, sut: new ICloudMetadataRepository(db) };
  };

  it('looks for the next photo after the one it last settled, and from the first only to say all is settled', async () => {
    const f = fixture(['a', 'b']);
    const cursor: { after?: string } = {};
    const settle = () => f.sut.reconcile('connection', 'owner', undefined, [], [], cursor);
    try {
      await expect(settle()).resolves.toBe(false);
      expect(cursor.after).toBe('a');
      // no second look past every settled photo to say whether more is left
      expect(f.looks()).toEqual([undefined]);

      f.queries.length = 0;
      await expect(settle()).resolves.toBe(false);
      expect(cursor.after).toBe('b');
      expect(f.looks()).toEqual(['a']);

      f.queries.length = 0;
      await expect(settle()).resolves.toBe(true);
      expect(cursor.after).toBeUndefined();
      expect(f.looks()).toEqual(['b', undefined]);
    } finally {
      await f.db.destroy();
    }
  });

  it("goes on to the next photo when the one it found was settled by that photo's own job meanwhile", async () => {
    const f = fixture(['a', 'b'], ['a']);
    const cursor: { after?: string } = {};
    const settle = () => f.sut.reconcile('connection', 'owner', undefined, [], [], cursor);
    try {
      // not "all settled": that ended the batch, and the run, with "b" still waiting
      await expect(settle()).resolves.toBe(false);
      expect(cursor.after).toBe('a');
      await expect(settle()).resolves.toBe(false);
      expect(cursor.after).toBe('b');
      await expect(settle()).resolves.toBe(true);
    } finally {
      await f.db.destroy();
    }
  });
});
