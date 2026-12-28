import type { QueueExecution } from 'src/queue/types.js';
import { DatabaseLock, MediaOperationDestination, MediaOperationKind, MediaOperationStatus } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { MEDIA_OPERATION_CHANNEL, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

describe('MediaOperationRepository idle coalescing and notifications', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces idle claimNext probes across pollers into one read-only snapshot with exponential backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    const sut = new MediaOperationRepository(db);
    sut.enableIdleCoalescing();

    try {
      const kinds = [
        MediaOperationKind.Bulk,
        MediaOperationKind.StudioExport,
        MediaOperationKind.LibraryScan,
        MediaOperationKind.ICloudSync,
      ];
      for (const kind of kinds) {
        await expect(sut.claimNext({ kinds: [kind], workerId: 'worker-1', leaseMs: 30_000 })).resolves.toBeUndefined();
      }
      // Four distinct pollers shared a single read-only SELECT and ran zero UPDATEs.
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain('select "kind"');
      expect(queries.some(({ sql }) => sql.includes('update "media_operation"'))).toBe(false);

      // Still cached before the 1s base TTL expires.
      await vi.advanceTimersByTimeAsync(750);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(1);

      // After 1s, second idle probe runs and backs off to the 2s cap.
      await vi.advanceTimersByTimeAsync(300);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(2);

      // Still cached 1.5s later because backoff doubled to 2s.
      await vi.advanceTimersByTimeAsync(1500);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(2);

      // Immediate invalidation (e.g., from LISTEN/NOTIFY) forces a fresh check on the next poll.
      sut.invalidateIdleCache();
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(3);
    } finally {
      sut.disableIdleCoalescing();
      await db.destroy();
    }
  });

  it('clamps idle snapshot expiry to the earliest pending retryAt', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-19T00:00:00Z');
    vi.setSystemTime(start);
    const retryAt = new Date(start.getTime() + 500);
    const { db, queries } = scriptedKysely(() => ({
      rows: [{ kind: MediaOperationKind.Bulk, ready: 0, nextRetryAt: retryAt }],
    }));
    const sut = new MediaOperationRepository(db);
    sut.enableIdleCoalescing();

    try {
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(1);

      // Before retryAt (400ms), cached snapshot is still valid.
      await vi.advanceTimersByTimeAsync(400);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(1);

      // At retryAt (500ms), snapshot expired even though base TTL is 2s.
      await vi.advanceTimersByTimeAsync(150);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(2);
    } finally {
      sut.disableIdleCoalescing();
      await db.destroy();
    }
  });

  it('publishes an immediate leading-edge pg_notify and coalesces rapid bursts', async () => {
    vi.useFakeTimers();
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    const sut = new MediaOperationRepository(db);
    sut.enableChangeNotifications();

    try {
      // First mutation notifies immediately (leading edge) so cross-process workers wake without delay.
      (sut as unknown as { changed: (row: { id: string; ownerId: string }) => void }).changed({
        id: 'op-1',
        ownerId: 'owner-1',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(queries.filter(({ sql }) => sql.includes('pg_notify'))).toHaveLength(1);

      // Burst of mutations inside the cooldown window coalesces into a single trailing notify.
      (sut as unknown as { changed: (row: { id: string; ownerId: string }) => void }).changed({
        id: 'op-2',
        ownerId: 'owner-1',
      });
      (sut as unknown as { changed: (row: { id: string; ownerId: string }) => void }).changed({
        id: 'op-3',
        ownerId: 'owner-1',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(queries.filter(({ sql }) => sql.includes('pg_notify'))).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(150);
      const notifies = queries.filter(({ sql }) => sql.includes('pg_notify'));
      expect(notifies).toHaveLength(2);
      expect(notifies[0].parameters).toContain(MEDIA_OPERATION_CHANNEL);
      expect(notifies[1].parameters).toContain(MEDIA_OPERATION_CHANNEL);
    } finally {
      sut.disableChangeNotifications();
      await db.destroy();
    }
  });

  it('bypasses the periodic-poller idle snapshot when claimNext runs inside a queue execution context', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const claimedRow = {
      id: 'op-scan-1',
      ownerId: 'owner-1',
      kind: MediaOperationKind.LibraryScan,
      status: 'preparing',
    };
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('update "media_operation"')) {
        return { rows: [claimedRow] };
      }
      return { rows: [] };
    });
    const sut = new MediaOperationRepository(db);
    sut.enableIdleCoalescing();

    try {
      // Populate empty idle cache via a periodic poller.
      await expect(
        sut.claimNext({ kinds: [MediaOperationKind.LibraryScan], workerId: 'poller', leaseMs: 30_000 }),
      ).resolves.toBeUndefined();
      expect(queries).toHaveLength(1);

      // An explicit queue-job wake (e.g. LibraryScanRun) must bypass the cached empty snapshot.
      const context = {
        signal: new AbortController().signal,
        progress: () => {},
        followups: [],
        adoptions: [],
        buffering: false,
        progressUnits: 0,
      } as unknown as QueueExecution;
      const claim = await queueExecution.run(context, () =>
        sut.claimNext({ kinds: [MediaOperationKind.LibraryScan], workerId: 'scan-worker', leaseMs: 30_000 }),
      );
      expect(claim?.operation.id).toBe('op-scan-1');
      expect(queries.some(({ sql }) => sql.includes('update "media_operation"'))).toBe(true);
    } finally {
      sut.disableIdleCoalescing();
      await db.destroy();
    }
  });

  it('emits pg_notify inside an external transaction for createUnlessActive so commit wakes listeners', async () => {
    const createdRow = { id: 'op-scan-2', ownerId: 'owner-1', kind: MediaOperationKind.LibraryScan };
    const { db, queries } = scriptedKysely(({ sql }) => {
      if (sql.includes('insert into "media_operation"')) {
        return { rows: [createdRow] };
      }
      return { rows: [] };
    });
    const sut = new MediaOperationRepository(db);
    sut.enableChangeNotifications();

    try {
      await db.transaction().execute((trx) =>
        sut.createUnlessActive(
          {
            ownerId: 'owner-1',
            kind: MediaOperationKind.LibraryScan,
            destination: MediaOperationDestination.Local,
            destinationDetail: null,
            label: 'Test',
            snapshot: { libraryId: 'lib-1' },
            settings: {},
            estimate: null,
            result: {},
          },
          { key: 'libraryId', value: 'lib-1', lock: DatabaseLock.Library },
          trx,
        ),
      );
      const notifies = queries.filter(({ sql }) => sql.includes('pg_notify'));
      expect(notifies).toHaveLength(1);
      expect(notifies[0].parameters).toContain(MEDIA_OPERATION_CHANNEL);
    } finally {
      sut.disableChangeNotifications();
      await db.destroy();
    }
  });

  it('fences empty-claim negative cache writes against intervening invalidation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    let selectCalls = 0;
    let invalidateDuringUpdate = true;
    const state: { invalidate?: () => void } = {};
    const { db } = scriptedKysely(({ sql }) => {
      if (sql.includes('select "kind"')) {
        selectCalls++;
        return { rows: [{ kind: MediaOperationKind.Bulk, ready: 1, nextRetryAt: null }] };
      }
      if (sql.includes('update "media_operation"')) {
        if (invalidateDuringUpdate) {
          invalidateDuringUpdate = false;
          // Simulate new work committing and invalidating the cache while this empty UPDATE was in flight.
          state.invalidate?.();
        }
        return { rows: [] };
      }
      return { rows: [] };
    });
    const sut = new MediaOperationRepository(db);
    state.invalidate = () => sut.invalidateIdleCache();
    sut.enableIdleCoalescing();

    try {
      await expect(
        sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'w1', leaseMs: 30_000 }),
      ).resolves.toBeUndefined();
      // Next poll must NOT see a stale negative entry; it must re-probe because invalidation intervened.
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'w1', leaseMs: 30_000 });
      expect(selectCalls).toBe(2);
    } finally {
      sut.disableIdleCoalescing();
      await db.destroy();
    }
  });

  it('saves progress again after a lost lock wait instead of failing the operation', async () => {
    const errors = [Object.assign(new Error('lock timeout'), { code: '55P03' })];
    const { db, queries } = scriptedKysely(({ sql }) => {
      const error = sql.startsWith('update "media_operation"') ? errors.shift() : undefined;
      if (error) throw error;
      return { rows: [{ id: 'operation', ownerId: 'owner' }] };
    });
    const sut = new MediaOperationRepository(db);
    const progress = { status: MediaOperationStatus.Rendering, processedUnits: 1, totalUnits: 2, progress: 50 };

    await expect(sut.reportProgress('operation', 'claim', progress)).resolves.toBe(true);

    expect(queries.filter(({ sql }) => sql.startsWith('update "media_operation"'))).toHaveLength(2);
    expect(queries.some(({ sql }) => sql === 'rollback')).toBe(true);
  });

  it('extends idle snapshot backoff up to 30 seconds while PostgreSQL LISTEN is subscribed and reuses it for canSkipIdlePoll/hasClaimable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    const sut = new MediaOperationRepository(db);
    sut.enableIdleCoalescing();
    sut.setListenerSubscribed(true);

    try {
      await expect(sut.canSkipIdlePoll([MediaOperationKind.Restoration])).resolves.toBe(true);
      await expect(sut.hasClaimable([MediaOperationKind.LibraryScan])).resolves.toBe(false);
      expect(queries).toHaveLength(1);

      // Step through exponential backoff: 1 s -> 2 s -> 4 s -> 8 s -> 16 s -> 30 s.
      for (const stepMs of [1100, 2100, 4100, 8100, 16_100]) {
        await vi.advanceTimersByTimeAsync(stepMs);
        await expect(sut.canSkipIdlePoll([MediaOperationKind.Restoration])).resolves.toBe(true);
      }
      expect(queries).toHaveLength(6);

      // Now capped at 30 s: 25 s later still served from cache without hitting Postgres.
      await vi.advanceTimersByTimeAsync(25_000);
      await expect(sut.canSkipIdlePoll([MediaOperationKind.Restoration])).resolves.toBe(true);
      expect(queries).toHaveLength(6);

      // LISTEN invalidation wakes the next probe immediately.
      sut.invalidateIdleCache();
      await expect(sut.canSkipIdlePoll([MediaOperationKind.Restoration])).resolves.toBe(true);
      expect(queries).toHaveLength(7);
    } finally {
      sut.disableIdleCoalescing();
      await db.destroy();
    }
  });

  it('skips all recovery write transactions when no expired claims exist', async () => {
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    const sut = new MediaOperationRepository(db);

    try {
      await expect(sut.recoverExpiredClaims({ errorCode: 'lease_expired', error: 'Worker stopped' })).resolves.toEqual({
        requeued: 0,
        retried: 0,
        failed: 0,
        abandonedCancels: 0,
        paused: 0,
      });
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain('select "id" from "media_operation"');
      expect(queries.some(({ sql }) => sql.startsWith('update'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });
});
