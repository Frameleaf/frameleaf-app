import { MediaOperationKind } from 'src/enum.js';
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

      // Still cached before the 2s base TTL expires.
      await vi.advanceTimersByTimeAsync(1500);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(1);

      // After 2s, second idle probe runs and backs off to 4s.
      await vi.advanceTimersByTimeAsync(600);
      await sut.claimNext({ kinds: [MediaOperationKind.Bulk], workerId: 'worker-1', leaseMs: 30_000 });
      expect(queries).toHaveLength(2);

      // Still cached 3s later because backoff doubled to 4s.
      await vi.advanceTimersByTimeAsync(3000);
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

  it('publishes coalesced pg_notify signals when change notifications are enabled', async () => {
    vi.useFakeTimers();
    const { db, queries } = scriptedKysely(() => ({ rows: [] }));
    const sut = new MediaOperationRepository(db);
    sut.enableChangeNotifications();

    try {
      // Simulate rapid local mutations triggering changed().
      (sut as unknown as { changed: (row: { id: string; ownerId: string }) => void }).changed({
        id: 'op-1',
        ownerId: 'owner-1',
      });
      (sut as unknown as { changed: (row: { id: string; ownerId: string }) => void }).changed({
        id: 'op-2',
        ownerId: 'owner-1',
      });
      await vi.advanceTimersByTimeAsync(150);
      const notifies = queries.filter(({ sql }) => sql.includes('pg_notify'));
      expect(notifies).toHaveLength(1);
      expect(notifies[0].parameters).toContain(MEDIA_OPERATION_CHANNEL);
    } finally {
      sut.disableChangeNotifications();
      await db.destroy();
    }
  });
});
