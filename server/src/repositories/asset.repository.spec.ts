import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DB } from 'src/schema/index.js';
import { AssetLockReason, AssetOrderBy, AssetType, AssetVisibility, TimeBucketDateType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { TimelineDatesToCheck } from 'src/utils/date-sanity.js';
import { tryPromise } from 'src/utils/promise.js';
import { mediumFactory } from 'test/medium.factory.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('Live Photo asset-edit transaction', () => {
  let db: Kysely<DB>;
  let sut: AssetRepository;
  let queries: { sql: string; parameters: readonly unknown[]; connection: number }[];
  let groups: string[][];
  let reads: number;
  let changed: boolean;
  let missing: boolean;
  let contended: boolean;
  let rolledBack: boolean;
  let committed: boolean;
  beforeEach(() => {
    queries = [];
    groups = [
      ['photo', 'old', 'sibling'],
      ['photo', 'old', 'sibling'],
    ];
    reads = 0;
    changed = missing = contended = rolledBack = committed = false;
    let connections = 0;
    class Driver extends DummyDriver {
      override commitTransaction() {
        committed = true;
        return Promise.resolve();
      }
      override rollbackTransaction() {
        rolledBack = true;
        return Promise.resolve();
      }
      override acquireConnection() {
        const connection = ++connections;
        return Promise.resolve({
          executeQuery: (query: { sql: string; parameters: readonly unknown[] }) =>
            tryPromise(() => {
              queries.push({ ...query, connection });
              if (query.sql.includes('for update nowait') && contended)
                throw Object.assign(new Error('busy'), { code: '55P03' });
              if (query.sql.includes('with direct as'))
                return { rows: (groups.shift() ?? []).map((id) => ({ id })) } as never;
              if (query.sql.includes('from "asset"') && !query.sql.includes('for update')) {
                reads++;
                return {
                  rows: missing ? [] : [{ id: 'photo', livePhotoVideoId: changed && reads > 1 ? 'other' : 'old' }],
                } as never;
              }
              return { rows: [] } as never;
            }),
          async *streamQuery(): AsyncGenerator<never> {},
        });
      }
    }
    const dialect = new PostgresDialect({ pool: {} as never });
    dialect.createDriver = () => new Driver();
    db = new Kysely<DB>({ dialect });
    sut = new AssetRepository(db);
  });
  afterEach(() => db.destroy());

  it('locks all old/new parts and stack members in canonical order, then binds both repositories to the transaction', async () => {
    await sut.withLivePhotoUpdate('PHOTO', 'VIDEO', async (assets, access) => {
      expect(assets).toBeInstanceOf(AssetRepository);
      expect(access).toBeInstanceOf(AccessRepository);
      await assets.update({ id: 'photo', livePhotoVideoId: 'video' });
      await access.asset.checkOwnerAccess('owner', new Set(['photo']), false);
    });
    const metadata = queries.filter((q) => q.sql.includes('pg_advisory_xact_lock'));
    expect(metadata.map((q) => q.parameters)).toEqual([['old'], ['photo'], ['sibling'], ['video']]);
    const rowLock = queries.find((q) => q.sql.includes('for update nowait'))!;
    expect(rowLock.sql).toContain('order by "id" for update nowait');
    expect(rowLock.parameters).toEqual(['old', 'photo', 'sibling', 'video']);
    expect(queries.slice(2).every((q) => q.connection === rowLock.connection)).toBe(true);
    expect(queries.filter((q) => q.sql.includes('with direct as'))).toHaveLength(2);
    expect(committed).toBe(true);
    expect(rolledBack).toBe(false);
  });

  it.each(['relationship', 'group', 'row contention'])(
    'refuses a changed %s before invoking the writer',
    async (stage) => {
      changed = stage === 'relationship';
      if (stage === 'group') groups[1].push('new-member');
      contended = stage === 'row contention';
      const write = vi.fn();
      await expect(sut.withLivePhotoUpdate('photo', 'video', write)).rejects.toThrow('retry the update');
      expect(write).not.toHaveBeenCalled();
      expect(rolledBack).toBe(true);
      expect(committed).toBe(false);
    },
  );

  it.each([undefined, '40P01'])(
    'rolls back writer failure %s and translates a deadlock into a retryable conflict',
    async (code) => {
      const error = Object.assign(new Error('write failed'), { code });
      await expect(
        sut.withLivePhotoUpdate('photo', null, () =>
          tryPromise(() => {
            throw error;
          }),
        ),
      ).rejects.toThrow(code ? 'retry the update' : 'write failed');
      expect(rolledBack).toBe(true);
      expect(committed).toBe(false);
    },
  );

  it('refuses a missing photo before starting the transaction', async () => {
    missing = true;
    const write = vi.fn();
    await expect(sut.withLivePhotoUpdate('photo', null, write)).rejects.toThrow('Asset not found');
    expect(write).not.toHaveBeenCalled();
    expect(queries).toHaveLength(1);
    expect(committed).toBe(false);
  });
});

describe('Live Photo upload publication', () => {
  const fixture = (options: { fail?: string; locked?: boolean; hidden?: boolean; invalid?: string } = {}) => {
    const upload = mediumFactory.assetInsert({
      id: 'new',
      ownerId: 'owner',
      type: AssetType.Image,
      livePhotoVideoId: 'motion',
    });
    const motion = {
      id: 'motion',
      ownerId: options.invalid === 'owner' ? 'other' : 'owner',
      type: options.invalid === 'type' ? AssetType.Image : AssetType.Video,
      deletedAt: options.invalid === 'deleted' ? new Date() : null,
      isLocked: !!options.locked,
      visibility: options.hidden ? AssetVisibility.Hidden : AssetVisibility.Timeline,
    };
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('with direct as')) return { rows: [{ id: 'motion' }] };
      if (query.sql.startsWith('insert into "asset"')) {
        if (options.fail === 'insert') throw new Error('publication failed');
        return { rows: [upload] };
      }
      if (query.sql.startsWith('with "asset"')) {
        if (options.fail === 'hide') throw new Error('publication failed');
        return { rows: [] };
      }
      if (query.sql.includes('from "asset"') && !query.sql.includes('for update'))
        return { rows: options.invalid === 'missing' ? [] : [motion] };
      return { rows: [] };
    });
    return { db, queries, upload, sut: new AssetRepository(db) };
  };
  afterEach(() => vi.restoreAllMocks());

  it('locks both identities before insertion and hides the motion in the same transaction', async () => {
    const f = fixture();
    try {
      await expect(f.sut.createLivePhotoUpload(f.upload)).resolves.toEqual({
        asset: f.upload,
        hiddenId: 'motion',
        lockedIds: [],
      });
      const keys = f.queries.filter((query) => query.sql.includes('pg_advisory_xact_lock'));
      expect(keys.map((query) => query.parameters)).toEqual([['motion'], ['new']]);
      const insert = f.queries.findIndex((query) => query.sql.startsWith('insert into "asset"'));
      expect(f.queries.findIndex((query) => query.sql.includes('for update nowait'))).toBeLessThan(insert);
      // the paired video's scope is read first, so the hide is the first update after the insert
      expect(f.queries.slice(insert + 1).some((query) => query.sql.includes('update "asset"'))).toBe(true);
      expect(f.queries.at(-1)!.sql).toBe('commit');
    } finally {
      await f.db.destroy();
    }
  });

  it.each(['insert', 'hide'])('rolls back a failed %s without committing either part', async (fail) => {
    const f = fixture({ fail });
    try {
      await expect(f.sut.createLivePhotoUpload(f.upload)).rejects.toThrow('publication failed');
      expect(f.queries.at(-1)!.sql).toBe('rollback');
      expect(f.queries.some((query) => query.sql === 'commit')).toBe(false);
    } finally {
      await f.db.destroy();
    }
  });

  it.each(['missing', 'type', 'owner', 'deleted'])(
    'refuses a motion with invalid %s before inserting the still',
    async (invalid) => {
      const f = fixture({ invalid });
      try {
        await expect(f.sut.createLivePhotoUpload(f.upload)).rejects.toThrow();
        expect(f.queries.some((query) => query.sql.startsWith('insert'))).toBe(false);
        expect(f.queries.at(-1)!.sql).toBe('rollback');
      } finally {
        await f.db.destroy();
      }
    },
  );

  it('refuses an unlocked upload linked to a Locked motion', async () => {
    const f = fixture({ locked: true });
    try {
      await expect(f.sut.createLivePhotoUpload(f.upload)).rejects.toThrow('Live photo video not found');
      expect(f.queries.some((query) => query.sql.startsWith('insert'))).toBe(false);
    } finally {
      await f.db.destroy();
    }
  });

  it('allows a Locked upload without a session and locks the new group before commit', async () => {
    const f = fixture({ locked: true });
    const lock = { reason: AssetLockReason.Marked, lockedBy: 'owner' };
    const locked = vi.spyOn(AssetRepository.prototype, 'lock').mockResolvedValue(['new']);
    try {
      await expect(f.sut.createLivePhotoUpload(f.upload, lock)).resolves.toEqual({
        asset: f.upload,
        hiddenId: 'motion',
        lockedIds: ['new'],
      });
      expect(locked).toHaveBeenCalledWith(['new'], lock.reason, lock.lockedBy);
      expect(f.queries.at(-1)!.sql).toBe('commit');
    } finally {
      await f.db.destroy();
    }
  });

  it('preserves an already-hidden motion without a duplicate hide event', async () => {
    const f = fixture({ hidden: true });
    try {
      await expect(f.sut.createLivePhotoUpload(f.upload)).resolves.toEqual({
        asset: f.upload,
        hiddenId: undefined,
        lockedIds: [],
      });
      expect(f.queries.some((query) => query.sql.startsWith('with "asset"'))).toBe(false);
    } finally {
      await f.db.destroy();
    }
  });
});

describe('calendar page SQL bounds', () => {
  it('limits the SQL selection before aggregating the calendar response', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ assets: '{"id":[]}' }] }));
    try {
      const auth = { user: { id: '00000000-0000-4000-8000-000000000001' } } as import('src/dtos/auth.dto.js').AuthDto;
      await new AssetRepository(db).getTimeBucket('2024-01-01', { userIds: [auth.user.id] }, auth, { take: 2 });
      const query = queries.at(-1)!;
      const limit = /limit \$(\d+)/.exec(query.sql);
      expect(limit, 'the database must bound the selection, not slice a full response').not.toBeNull();
      expect(query.parameters[Number(limit![1]) - 1]).toBe(2);
      expect(query.sql.indexOf('limit ')).toBeLessThan(query.sql.indexOf('"agg" as'));
    } finally {
      await db.destroy();
    }
  });

  it('groups added-date buckets and days in the requested IANA time zone (FL-2514)', async () => {
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('to_json(agg)')) {
        return { rows: [{ assets: '{"id":[]}' }] };
      }
      if (query.sql.includes('timeline_summary')) {
        return { rows: [] };
      }
      if (query.sql.includes('with ranked')) {
        return {
          rows: [
            {
              timeBucket: '2026-12-01',
              count: 1,
              page: 0,
              after: null,
              firstAssetId: '00000000-0000-4000-8000-000000000010',
              lastAssetId: '00000000-0000-4000-8000-000000000010',
              days: [{ day: 29, count: 1 }],
              fingerprint: '1:0:u1',
            },
          ],
        };
      }
      if (query.sql.includes('fingerprint')) {
        return { rows: [{ timeBucket: '2026-12-01', fingerprint: '1:0:u1' }] };
      }
      return { rows: [] };
    });
    try {
      const auth = { user: { id: '00000000-0000-4000-8000-000000000001' } } as import('src/dtos/auth.dto.js').AuthDto;
      const repo = new AssetRepository(db);

      await repo.getTimeBuckets(
        { userIds: [auth.user.id], dateType: TimeBucketDateType.Added, timeZone: 'America/Edmonton' },
        auth,
      );
      const unpaged = queries.at(-1)!;
      expect(unpaged.parameters).toContain('America/Edmonton');
      expect(unpaged.sql).toContain('asset."createdAt" AT TIME ZONE $');

      await repo.getTimeBuckets(
        { userIds: [auth.user.id], dateType: TimeBucketDateType.Added, timeZone: 'America/Edmonton' },
        auth,
        { pageSize: 100 },
      );
      const paged = queries.findLast((query) => query.sql.includes('with ranked'))!;
      expect(paged.parameters.filter((value) => value === 'America/Edmonton').length).toBeGreaterThanOrEqual(2);

      await repo.getTimeBucket(
        '2026-12-01T00:00:00.000Z',
        { userIds: [auth.user.id], orderBy: AssetOrderBy.CreatedAt, timeZone: 'America/Edmonton' },
        auth,
        { take: 10 },
      );
      const bucket = queries.at(-1)!;
      expect(bucket.parameters).toContain('America/Edmonton');

      // Omitting timeZone keeps UTC for older clients; capture-date views ignore timeZone.
      await repo.getTimeBuckets({ userIds: [auth.user.id], dateType: TimeBucketDateType.Added }, auth);
      expect(queries.at(-1)!.parameters).not.toContain('America/Edmonton');
      expect(queries.at(-1)!.sql).toContain('asset."createdAt" AT TIME ZONE \'UTC\'');

      await repo.getTimeBuckets(
        { userIds: [auth.user.id], dateType: TimeBucketDateType.Taken, timeZone: 'America/Edmonton' },
        auth,
      );
      expect(queries.at(-1)!.parameters).not.toContain('America/Edmonton');
    } finally {
      await db.destroy();
    }
  });
});

describe('large-library query paths', () => {
  it('locates a sorted asset with a single-pass count filter instead of sorting with row_number()', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [{ timeBucket: '1970-01-01', page: 2, count: 50 }] }));
    try {
      const auth = { user: { id: '00000000-0000-4000-8000-000000000001' } } as import('src/dtos/auth.dto.js').AuthDto;
      await new AssetRepository(db).getTimeBuckets({ userIds: [auth.user.id] }, auth, {
        pageSize: 50,
        locateAssetId: '00000000-0000-4000-8000-000000000002',
        sort: 'filename',
      });
      const query = queries.at(-1)!;
      expect(query.sql).toContain('with target as materialized');
      expect(query.sql).toContain('count(*) filter (where');
      expect(query.sql).not.toContain('row_number()');
    } finally {
      await db.destroy();
    }
  });

  it('uses index-friendly year boundaries for getYearInReviewCandidates', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    try {
      await new AssetRepository(db).getYearInReviewCandidates('00000000-0000-4000-8000-000000000001', 2025);
      const query = queries.at(-1)!;
      expect(query.sql).toContain("date_trunc('MONTH'");
      expect(query.sql).toContain('make_timestamptz(');
      expect(query.sql).not.toContain("date_part('year'");
      expect(query.parameters).toContain(2025);
      expect(query.parameters).toContain(2026);
    } finally {
      await db.destroy();
    }
  });

  it('deletes account assets in bounded batched transactions before final cleanup', async () => {
    let candidatePass = 0;
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('SELECT asset.id') && query.sql.includes('LIMIT')) {
        candidatePass++;
        return {
          rows:
            candidatePass === 1
              ? [{ id: '00000000-0000-4000-8000-000000000010' }, { id: '00000000-0000-4000-8000-000000000011' }]
              : [],
        };
      }
      if (query.sql.includes('FOR UPDATE OF asset')) {
        return {
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000010',
              originalPath: '/a.jpg',
              originalFileName: 'a.jpg',
              checksum: Buffer.from('aa', 'hex'),
              sizeInBytes: 100,
              reservationTemporaryPath: null,
              libraryId: null,
              isOffline: false,
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      const removed = await new AssetRepository(db).deleteAll('00000000-0000-4000-8000-000000000001');
      expect(removed).toHaveLength(1);
      expect(queries.filter(({ sql }) => sql === 'begin').length).toBeGreaterThanOrEqual(2);
      expect(queries.some(({ sql }) => sql.includes('LIMIT') && sql.includes('SELECT asset.id'))).toBe(true);
      expect(queries.some(({ sql }) => sql.includes('update asset_ledger'))).toBe(true);
    } finally {
      await db.destroy();
    }
  });
});

describe('timeline highlights caching and privacy invalidation', () => {
  const userId = '00000000-0000-4000-8000-000000000001';
  const authOf = (extra: Partial<AuthDto> = {}) => ({ user: { id: userId }, ...extra }) as AuthDto;
  const highlightOptions = { grouping: 'month' as const, highlightCount: 4, withPlaces: true };

  afterEach(() => vi.useRealTimers());

  it('caches highlights when timeline_change reports no writes and invalidates immediately when a write lands', async () => {
    let changed = false;
    let highlightQueries = 0;
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('from timeline_change')) {
        return { rows: [{ snapshot: '20:20:', changed }] };
      }
      if (query.sql.includes('pg_current_snapshot')) {
        return { rows: [{ snapshot: '10:10:' }] };
      }
      if (query.sql.includes('places as materialized')) {
        highlightQueries++;
        return {
          rows: [
            {
              timeBucket: '2024-03-01',
              count: String(highlightQueries),
              keyAssetId: `asset-${highlightQueries}`,
              highlightAssetIds: ['hl-1'],
              places: ['Banff'],
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      const repo = new AssetRepository(db);
      const auth = authOf();
      const first = await repo.getTimelineHighlights({ userIds: [userId] }, auth, highlightOptions);
      expect(highlightQueries).toBe(1);
      // Mutating caller arrays must not corrupt the cached entry.
      first[0].places.push('Mutated');
      first[0].highlightAssetIds.push('mutated');

      const second = await repo.getTimelineHighlights({ userIds: [userId] }, auth, highlightOptions);
      expect(highlightQueries).toBe(1);
      expect(second).toEqual([
        {
          timeBucket: '2024-03-01',
          count: 1,
          keyAssetId: 'asset-1',
          highlightAssetIds: ['hl-1'],
          places: ['Banff'],
        },
      ]);

      // Any write to a timeline-watched table (e.g. asset_lock, asset, asset_exif) invalidates immediately.
      changed = true;
      const third = await repo.getTimelineHighlights({ userIds: [userId] }, auth, highlightOptions);
      expect(highlightQueries).toBe(2);
      expect(third[0].keyAssetId).toBe('asset-2');
    } finally {
      await db.destroy();
    }
  });

  it('never leaks Locked or elevated-session highlights to non-elevated sessions', async () => {
    let highlightQueries = 0;
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('from timeline_change')) {
        return { rows: [{ snapshot: '20:20:', changed: false }] };
      }
      if (query.sql.includes('pg_current_snapshot')) {
        return { rows: [{ snapshot: '10:10:' }] };
      }
      if (query.sql.includes('places as materialized')) {
        highlightQueries++;
        return {
          rows: [
            {
              timeBucket: '2024-05-01',
              count: '1',
              keyAssetId: highlightQueries === 1 ? 'locked-secret' : 'public-visible',
              highlightAssetIds: [],
              places: [],
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      const repo = new AssetRepository(db);
      const elevated = authOf({ session: { id: 's1', hasElevatedPermission: true } as AuthDto['session'] });
      const regular = authOf({ session: { id: 's2', hasElevatedPermission: false } as AuthDto['session'] });

      const fromElevated = await repo.getTimelineHighlights({ userIds: [userId] }, elevated, highlightOptions);
      const fromRegular = await repo.getTimelineHighlights({ userIds: [userId] }, regular, highlightOptions);

      expect(highlightQueries).toBe(2);
      expect(fromElevated[0].keyAssetId).toBe('locked-secret');
      expect(fromRegular[0].keyAssetId).toBe('public-visible');

      // Different hideNsfwAssets or shared-link withPlaces settings also stay isolated.
      await repo.getTimelineHighlights({ userIds: [userId] }, authOf({ hideNsfwAssets: true }), highlightOptions);
      await repo.getTimelineHighlights(
        { userIds: [userId] },
        authOf({ sharedLink: { id: 'link-1' } as AuthDto['sharedLink'] }),
        { ...highlightOptions, withPlaces: false },
      );
      expect(highlightQueries).toBe(4);
    } finally {
      await db.destroy();
    }
  });

  it('expires cached highlights after TTL and caches datesToCheck within bounded TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    let highlightQueries = 0;
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('from timeline_change')) {
        return { rows: [{ snapshot: '20:20:', changed: false }] };
      }
      if (query.sql.includes('pg_current_snapshot')) {
        return { rows: [{ snapshot: '10:10:' }] };
      }
      if (query.sql.includes('places as materialized')) {
        highlightQueries++;
        return { rows: [] };
      }
      return { rows: [] };
    });
    try {
      const repo = new AssetRepository(db);
      const auth = authOf();

      await repo.getTimelineHighlights({ userIds: [userId] }, auth, highlightOptions);
      await repo.getTimelineHighlights({ userIds: [userId] }, auth, highlightOptions);
      expect(highlightQueries).toBe(1);

      vi.advanceTimersByTime(61_000);
      await repo.getTimelineHighlights({ userIds: [userId] }, auth, highlightOptions);
      expect(highlightQueries).toBe(2);

      // `datesToCheck` is cached within the bounded TTL and expires once the TTL elapses.
      await repo.getTimelineHighlights(
        { userIds: [userId], datesToCheck: TimelineDatesToCheck.Only },
        auth,
        highlightOptions,
      );
      await repo.getTimelineHighlights(
        { userIds: [userId], datesToCheck: TimelineDatesToCheck.Only },
        auth,
        highlightOptions,
      );
      expect(highlightQueries).toBe(3);

      vi.advanceTimersByTime(61_000);
      await repo.getTimelineHighlights(
        { userIds: [userId], datesToCheck: TimelineDatesToCheck.Only },
        auth,
        highlightOptions,
      );
      expect(highlightQueries).toBe(4);
    } finally {
      await db.destroy();
    }
  });
});

describe('EXPLAIN plan-table caching in timelineSnapshot', () => {
  const userId = '00000000-0000-4000-8000-000000000001';
  const auth = { user: { id: userId } } as AuthDto;

  it('caches watched-table EXPLAIN results per compiled query shape across continuous writes', async () => {
    let explainCalls = 0;
    let snapshotCounter = 0;
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('from pg_trigger')) {
        return { rows: [{ relname: 'asset' }, { relname: 'asset_exif' }, { relname: 'asset_lock' }] };
      }
      if (query.sql.startsWith('explain (format json)')) {
        explainCalls++;
        return {
          rows: [
            {
              'QUERY PLAN': [
                {
                  Plan: {
                    'Relation Name': 'asset',
                    Plans: [{ 'Relation Name': 'asset_exif' }],
                  },
                },
              ],
            },
          ],
        };
      }
      if (query.sql.includes('from timeline_change')) {
        // Simulate continuous writes invalidating the timeline snapshot on every request.
        return { rows: [{ snapshot: `${++snapshotCounter}:${snapshotCounter}:`, changed: true }] };
      }
      if (query.sql.includes('pg_current_snapshot')) {
        return { rows: [{ snapshot: `${++snapshotCounter}:${snapshotCounter}:` }] };
      }
      if (query.sql.includes('as fingerprint')) {
        return { rows: [{ timeBucket: '2024-01-01', fingerprint: `fp-${snapshotCounter}` }] };
      }
      if (query.sql.includes('with ranked as')) {
        return {
          rows: [{ timeBucket: '2024-01-01', count: 1, page: 0, fingerprint: `fp-${snapshotCounter}` }],
        };
      }
      return { rows: [] };
    });
    try {
      const repo = new AssetRepository(db);
      const baseOptions = { userIds: [userId], visibility: AssetVisibility.Timeline };

      await repo.getTimeBuckets(baseOptions, auth, { pageSize: 100 });
      await repo.getTimeBuckets(baseOptions, auth, { pageSize: 100 });
      await repo.getTimeBuckets(baseOptions, auth, { pageSize: 100 });
      expect(explainCalls).toBe(1);

      // A different user with the exact same query shape reuses the cached EXPLAIN plan check.
      const otherUser = '00000000-0000-4000-8000-000000000002';
      await repo.getTimeBuckets(
        { userIds: [otherUser], visibility: AssetVisibility.Timeline },
        { user: { id: otherUser } } as AuthDto,
        { pageSize: 100 },
      );
      expect(explainCalls).toBe(1);

      // Adding a new filter that changes the compiled SQL shape triggers one fresh EXPLAIN.
      await repo.getTimeBuckets({ ...baseOptions, isFavorite: true }, auth, { pageSize: 100 });
      await repo.getTimeBuckets({ ...baseOptions, isFavorite: true }, auth, { pageSize: 100 });
      expect(explainCalls).toBe(2);
    } finally {
      await db.destroy();
    }
  });
});

describe('batched date-time writes', () => {
  it('batches setDateTimeOriginals and updateDateTimes into one unnest statement each', async () => {
    const { db, queries } = scriptedKysely((query) => {
      if (query.sql.includes('update asset_exif')) {
        return {
          rows: [
            {
              assetId: '00000000-0000-4000-8000-000000000001',
              dateTimeOriginal: new Date('2024-01-01T10:00:00Z'),
              timeZone: 'UTC',
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      const repo = new AssetRepository(db);
      await expect(repo.setDateTimeOriginals([])).resolves.toEqual([]);
      await repo.updateDateTimes([]);
      expect(queries).toHaveLength(0);

      const shifted = await repo.setDateTimeOriginals([
        { assetId: '00000000-0000-4000-8000-000000000001', dateTimeOriginal: new Date('2024-01-01T10:00:00Z') },
        { assetId: '00000000-0000-4000-8000-000000000002', dateTimeOriginal: new Date('2024-01-02T10:00:00Z') },
      ]);
      expect(shifted).toHaveLength(1);
      await repo.updateDateTimes([
        {
          id: '00000000-0000-4000-8000-000000000001',
          fileCreatedAt: new Date('2024-01-01T10:00:00Z'),
          localDateTime: new Date('2024-01-01T10:00:00Z'),
        },
        {
          id: '00000000-0000-4000-8000-000000000002',
          fileCreatedAt: new Date('2024-01-02T10:00:00Z'),
          localDateTime: new Date('2024-01-02T10:00:00Z'),
        },
      ]);
      expect(queries).toHaveLength(3);
      expect(queries[0].sql).toContain('update asset_exif');
      expect(queries[0].sql).toContain('from unnest(');
      expect(queries[0].parameters[1]).toEqual(['2024-01-01T10:00:00.000Z', '2024-01-02T10:00:00.000Z']);
      expect(queries[1].sql).toContain('update date_fix_item');
      expect(queries[2].sql).toContain('update asset');
      expect(queries[2].sql).toContain('from unnest(');
      expect(queries[2].parameters[1]).toEqual(['2024-01-01T10:00:00.000Z', '2024-01-02T10:00:00.000Z']);
      expect(queries[2].parameters[2]).toEqual(['2024-01-01T10:00:00.000Z', '2024-01-02T10:00:00.000Z']);
    } finally {
      await db.destroy();
    }
  });
});

describe('iPhone companions on permanent delete (FL-1036)', () => {
  it('sends the unedited original to the file trash as an original and the AAE with the derived files', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const { db } = scriptedKysely((query) => {
      if (query.sql.includes('"originalPath" AS "originalPath"')) return { rows: [{ originalPath: '/upload/a.heic' }] };
      if (query.sql.includes('FROM asset_companion_file c')) {
        const assetFileName = 'IMG_1.HEIC';
        return {
          rows: [
            {
              kind: 'ios-adjustment',
              path: '/r/adjustment.aae',
              checksum: Buffer.alloc(32, 1),
              size: 10,
              assetFileName,
            },
            {
              kind: 'ios-unadjusted',
              path: '/r/unadjusted.heic',
              checksum: Buffer.alloc(32, 2),
              size: 2048,
              assetFileName,
            },
          ],
        };
      }
      return { rows: [] };
    });
    try {
      const repository = new AssetRepository(db) as unknown as {
        readRemovedPaths: (
          tx: Kysely<DB>,
          id: string,
          lock: boolean,
        ) => Promise<{ additionalOriginals: unknown[]; derivedPaths: string[] }>;
      };
      const removed = await repository.readRemovedPaths(db, id, false);
      expect(removed.additionalOriginals).toEqual([
        {
          path: '/r/unadjusted.heic',
          checksum: Buffer.alloc(32, 2),
          sizeInBytes: 2048,
          originalFileName: 'IMG_1_original.heic',
        },
      ]);
      expect(removed.derivedPaths).toContain('/r/adjustment.aae');
      expect(removed.derivedPaths).not.toContain('/r/unadjusted.heic');
    } finally {
      await db.destroy();
    }
  });
});
