import { MediaOperationKind, MediaOperationStatus } from 'src/enum.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import {
  MEDIA_HEALTH_LOCK_TRIES,
  MEDIA_HEALTH_SCAN_BATCH,
  MediaHealthOperationService,
} from 'src/services/media-health-operation.service.js';
import { MediaHealthService } from 'src/services/media-health.service.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

const scanSnapshot = { mode: 'scan', userId: 'user-1', missingRunId: 'missing-run', corruptRunId: 'corrupt-run' };
const locateSnapshot = {
  mode: 'locate',
  userId: 'user-1',
  runId: 'run-1',
  findingIds: ['health-1', 'health-2'],
  rootIds: ['managed'],
  anyOwner: false,
};

const operationOf = (snapshot: Record<string, unknown>, overrides: Partial<MediaOperation> = {}): MediaOperation =>
  ({
    id: '0195e2a0-0000-7000-8000-0000000000e1',
    ownerId: 'user-1',
    kind: MediaOperationKind.MediaHealth,
    status: MediaOperationStatus.Preparing,
    snapshot,
    result: null,
    ...overrides,
  }) as unknown as MediaOperation;

const page = (checked: number, lastId: string | null, { missing = 0, corrupt = 0 } = {}) => ({
  checked,
  lastId,
  missing,
  corrupt,
});

describe(MediaHealthOperationService.name, () => {
  let sut: MediaHealthOperationService;
  let mocks: ServiceMocks;
  let operations: MediaOperationRepository;
  let mediaHealth: {
    countScanAssets: any;
    scanPage: any;
    restoreUntracked: any;
    setRunState: any;
    locateStep: any;
    finishLookIn: any;
  };

  const running = { status: MediaOperationStatus.Rendering, cancelRequestedAt: null, pauseRequestedAt: null };

  beforeEach(() => {
    mocks = getMocks();
    operations = {
      claimNext: vi.fn().mockResolvedValue(undefined),
      reportProgress: vi.fn().mockResolvedValue(true),
      setBulkResult: vi.fn().mockResolvedValue(running),
      beginValidation: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue('retrying'),
      acknowledgeCancel: vi.fn().mockResolvedValue(true),
      settlePause: vi.fn().mockResolvedValue(true),
      heartbeat: vi.fn().mockResolvedValue(true),
      requeue: vi.fn().mockResolvedValue(true),
    } as unknown as MediaOperationRepository;
    mediaHealth = {
      countScanAssets: vi.fn().mockResolvedValue(30),
      scanPage: vi.fn(),
      restoreUntracked: vi.fn().mockResolvedValue(undefined),
      setRunState: vi.fn().mockResolvedValue(undefined),
      locateStep: vi.fn(),
      finishLookIn: vi.fn().mockResolvedValue(undefined),
    };
    sut = new MediaHealthOperationService(
      mocks.logger as never,
      operations,
      mediaHealth as unknown as MediaHealthService,
      mocks.job as never,
    );
  });

  describe('Media Health queue paused in Job manager', () => {
    it('claims nothing while the queue is paused', async () => {
      mocks.job.isPaused.mockResolvedValue(true);
      await sut.drain();
      expect(operations.claimNext).not.toHaveBeenCalled();
    });

    it('hands a running scan back between batches, cursor kept, and marks its runs paused', async () => {
      mocks.job.isPaused.mockResolvedValueOnce(false).mockResolvedValue(true);
      mediaHealth.scanPage.mockResolvedValueOnce(page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25'));
      await sut.run(operationOf(scanSnapshot), 'token');
      expect(mediaHealth.scanPage).toHaveBeenCalledTimes(1);
      expect(operations.requeue).toHaveBeenCalledWith('0195e2a0-0000-7000-8000-0000000000e1', 'token', {
        delayMs: 0,
        returnAttempt: true,
      });
      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(
        expect.anything(),
        'paused',
        expect.objectContaining({ cursor: 'asset-25' }),
      );
      // Paused is written while the claim is still ours, so a worker resuming it after the requeue isn't overwritten.
      const pausedAt = vi.mocked(mediaHealth.setRunState).mock.invocationCallOrder.at(-1)!;
      expect(pausedAt).toBeLessThan(vi.mocked(operations.requeue).mock.invocationCallOrder.at(-1)!);
    });
  });

  describe('scan', () => {
    it.each(['between batches', 'mid-batch'])(
      'hands the scan back when the server stops %s, so a restart does not use its automatic retry',
      async (when) => {
        mediaHealth.scanPage.mockImplementationOnce(async () => {
          await sut.onShutdown();
          if (when === 'mid-batch') {
            throw Object.assign(new Error('lock timeout'), { code: '55P03' });
          }
          return page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25');
        });

        await sut.run(operationOf(scanSnapshot), 'token');

        expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'token', {
          delayMs: 0,
          returnAttempt: true,
        });
        expect(operations.fail).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
      },
    );

    it('cancels on stopping a job its owner asked to cancel, instead of leaving it to its lease', async () => {
      vi.mocked(operations.requeue).mockResolvedValue(false); // a cancel is pending
      mediaHealth.scanPage.mockImplementationOnce(async () => {
        await sut.onShutdown();
        throw new Error('Connection terminated');
      });

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(expect.any(String), 'token', { released: false });
      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(scanSnapshot, 'cancelled', expect.anything());
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('leaves a claim it cannot hand back on stopping to its lease, without failing the job', async () => {
      vi.mocked(operations.requeue).mockRejectedValue(new Error('Connection terminated'));
      mediaHealth.scanPage.mockImplementationOnce(async () => {
        await sut.onShutdown();
        throw new Error('Connection terminated');
      });

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(operations.fail).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining(operationOf(scanSnapshot).id));
    });

    it.each([true, false])('records final cancellation only after acknowledging it: %s', async (acknowledged) => {
      mediaHealth.scanPage.mockResolvedValue(page(5, 'asset-5'));
      vi.mocked(operations.beginValidation).mockResolvedValue(false);
      vi.mocked(operations.acknowledgeCancel).mockResolvedValue(acknowledged);

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(expect.any(String), 'token', { released: false });
      if (acknowledged) {
        expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(scanSnapshot, 'cancelled', expect.anything());
      } else {
        expect(mediaHealth.setRunState).toHaveBeenCalledOnce();
      }
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it.each(['cancelled', 'claim-lost', 'resumed'])(
      'rechecks active authority after a failed pause before scanning another batch: %s',
      async (state) => {
        mediaHealth.scanPage
          .mockResolvedValueOnce(page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25'))
          .mockResolvedValueOnce(page(5, 'asset-30'));
        vi.mocked(operations.setBulkResult).mockResolvedValueOnce({ ...running, pauseRequestedAt: new Date() });
        vi.mocked(operations.settlePause).mockResolvedValueOnce(false);
        vi.mocked(operations.heartbeat).mockResolvedValue(state === 'resumed');
        vi.mocked(operations.acknowledgeCancel).mockResolvedValue(state === 'cancelled');

        await sut.run(operationOf(scanSnapshot), 'token');

        expect(operations.heartbeat).toHaveBeenCalledWith(expect.any(String), 'token', expect.any(Number), {
          requireActiveClaim: true,
        });
        if (state === 'resumed') {
          expect(mediaHealth.scanPage).toHaveBeenCalledTimes(2);
          expect(operations.complete).toHaveBeenCalled();
        } else {
          expect(mediaHealth.scanPage).toHaveBeenCalledOnce();
          expect(mediaHealth.restoreUntracked).not.toHaveBeenCalled();
          expect(operations.complete).not.toHaveBeenCalled();
          expect(operations.acknowledgeCancel).toHaveBeenCalledWith(expect.any(String), 'token', { released: false });
          if (state === 'cancelled') {
            expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(scanSnapshot, 'cancelled', expect.anything());
          } else {
            expect(mediaHealth.setRunState).toHaveBeenCalledOnce();
          }
        }
      },
    );

    it('scans chosen photos without restoring untracked files (FL-737)', async () => {
      const chosen = { ...scanSnapshot, assetIds: ['asset-1', 'asset-2'] };
      mediaHealth.scanPage.mockResolvedValueOnce(page(2, 'asset-2', { missing: 1, corrupt: 1 }));

      await sut.run(operationOf(chosen), 'token');

      expect(mediaHealth.countScanAssets).not.toHaveBeenCalled();
      expect(mediaHealth.scanPage).toHaveBeenCalledWith(chosen, null, MEDIA_HEALTH_SCAN_BATCH);
      expect(mediaHealth.restoreUntracked).not.toHaveBeenCalled();
      expect(operations.setBulkResult).toHaveBeenLastCalledWith(
        expect.any(String),
        'token',
        expect.objectContaining({ totalUnits: 2, processedUnits: 2 }),
      );
      expect(operations.complete).toHaveBeenCalled();
    });

    it('scans a night’s share of the library without walking storage for untracked files (FL-1686)', async () => {
      const share = {
        ...scanSnapshot,
        changedSince: '2026-11-01T00:00:00.000Z',
        slice: { after: null, to: 'asset-9' },
      };
      mediaHealth.scanPage.mockResolvedValueOnce(page(2, 'asset-2', { missing: 0, corrupt: 0 }));

      await sut.run(operationOf(share), 'token');

      expect(mediaHealth.restoreUntracked).not.toHaveBeenCalled();
      expect(operations.complete).toHaveBeenCalled();
    });

    it('skips restoreUntracked on a full scheduled scan when the same night already queued the integrity untracked scan (FL-2205)', async () => {
      const scheduledWithIntegrity = { ...scanSnapshot, scheduled: true, skipUntrackedRestore: true };
      mediaHealth.scanPage.mockResolvedValueOnce(page(2, 'asset-2', { missing: 0, corrupt: 0 }));

      await sut.run(operationOf(scheduledWithIntegrity), 'token');

      expect(mediaHealth.restoreUntracked).not.toHaveBeenCalled();
      expect(operations.complete).toHaveBeenCalled();
    });

    it('works through the owner’s assets a batch at a time, then restores untracked files and completes', async () => {
      mediaHealth.scanPage
        .mockResolvedValueOnce(page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25', { missing: 1, corrupt: 0 }))
        .mockResolvedValueOnce(page(5, 'asset-30', { missing: 0, corrupt: 2 }));

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(mediaHealth.scanPage).toHaveBeenNthCalledWith(1, scanSnapshot, null, MEDIA_HEALTH_SCAN_BATCH);
      expect(mediaHealth.scanPage).toHaveBeenNthCalledWith(2, scanSnapshot, 'asset-25', MEDIA_HEALTH_SCAN_BATCH);
      expect(mediaHealth.restoreUntracked).toHaveBeenCalledTimes(1);
      expect(operations.setBulkResult).toHaveBeenLastCalledWith(
        expect.any(String),
        'token',
        expect.objectContaining({
          result: { cursor: 'asset-30', total: 30, checked: 30, missing: 1, corrupt: 2, restored: true },
          processedUnits: 30,
          totalUnits: 30,
        }),
      );
      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(
        scanSnapshot,
        'completed',
        expect.objectContaining({ checked: 30, missing: 1, corrupt: 2 }),
      );
      expect(operations.complete).toHaveBeenCalledWith(expect.any(String), 'token', { resultAssetId: null });
    });

    it('resumes from the recorded cursor after a restart, without counting assets twice', async () => {
      mediaHealth.scanPage.mockResolvedValueOnce(page(3, 'asset-28'));
      const resumed = operationOf(scanSnapshot, {
        result: { cursor: 'asset-25', total: 28, checked: 25, missing: 1, corrupt: 0, restored: false },
      } as never);

      await sut.run(resumed, 'token');

      expect(mediaHealth.countScanAssets).not.toHaveBeenCalled();
      expect(mediaHealth.scanPage).toHaveBeenCalledWith(scanSnapshot, 'asset-25', MEDIA_HEALTH_SCAN_BATCH);
      expect(operations.setBulkResult).toHaveBeenCalledWith(
        expect.any(String),
        'token',
        expect.objectContaining({ result: expect.objectContaining({ checked: 28, missing: 1 }) }),
      );
    });

    it('stops at a batch boundary when paused, and records the pause on its runs', async () => {
      mediaHealth.scanPage.mockResolvedValue(page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25'));
      vi.mocked(operations.setBulkResult).mockResolvedValueOnce({ ...running, pauseRequestedAt: new Date() });

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(mediaHealth.scanPage).toHaveBeenCalledTimes(1);
      expect(operations.settlePause).toHaveBeenCalledWith(expect.any(String), 'token');
      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(scanSnapshot, 'paused', expect.anything());
      expect(mediaHealth.restoreUntracked).not.toHaveBeenCalled();
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it.each([true, false])('records cancellation only when its claim acknowledges it: %s', async (acknowledged) => {
      mediaHealth.scanPage.mockResolvedValue(page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25'));
      vi.mocked(operations.acknowledgeCancel).mockResolvedValue(acknowledged);
      vi.mocked(operations.setBulkResult).mockResolvedValueOnce({
        ...running,
        status: MediaOperationStatus.Cancelling,
        cancelRequestedAt: new Date(),
      });

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(expect.any(String), 'token', { released: false });
      if (acknowledged) {
        expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(scanSnapshot, 'cancelled', expect.anything());
      } else {
        expect(mediaHealth.setRunState).toHaveBeenCalledOnce();
      }
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('stops writing when its claim was taken away', async () => {
      mediaHealth.scanPage.mockResolvedValue(page(MEDIA_HEALTH_SCAN_BATCH, 'asset-25'));
      vi.mocked(operations.setBulkResult).mockResolvedValueOnce(undefined);

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(mediaHealth.scanPage).toHaveBeenCalledTimes(1);
      expect(operations.complete).not.toHaveBeenCalled();
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('hands a failure to the automatic retry and says so on its runs', async () => {
      mediaHealth.scanPage.mockRejectedValue(new Error('disk offline'));

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(operations.fail).toHaveBeenCalledWith(expect.any(String), 'token', {
        error: 'disk offline',
        errorCode: 'media_health_failed',
      });
      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(
        scanSnapshot,
        'retrying',
        expect.anything(),
        'disk offline',
      );
    });

    describe('when an import holds the rows it checks', () => {
      const lockTimeout = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      beforeEach(() => vi.useFakeTimers());
      afterEach(() => vi.useRealTimers());

      it('waits and repeats a batch that lost a lock wait, without failing the scan', async () => {
        mediaHealth.scanPage
          .mockRejectedValueOnce(lockTimeout())
          .mockRejectedValueOnce(lockTimeout())
          .mockResolvedValueOnce(page(5, 'asset-5'));

        const run = sut.run(operationOf(scanSnapshot), 'token');
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await run;

        expect(mediaHealth.scanPage).toHaveBeenCalledTimes(3);
        expect(mediaHealth.scanPage).toHaveBeenLastCalledWith(scanSnapshot, null, MEDIA_HEALTH_SCAN_BATCH);
        expect(operations.fail).not.toHaveBeenCalled();
        expect(operations.complete).toHaveBeenCalledOnce();
      });

      it('fails the scan as before once the lock waits are spent', async () => {
        mediaHealth.scanPage.mockRejectedValue(lockTimeout());

        const run = sut.run(operationOf(scanSnapshot), 'token');
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await run;

        expect(mediaHealth.scanPage).toHaveBeenCalledTimes(MEDIA_HEALTH_LOCK_TRIES);
        expect(operations.fail).toHaveBeenCalledWith(expect.any(String), 'token', {
          error: 'canceling statement due to lock timeout',
          errorCode: 'media_health_failed',
        });
      });
    });

    it('reports the failure once its automatic retry is spent', async () => {
      mediaHealth.scanPage.mockRejectedValue(new Error('disk offline'));
      vi.mocked(operations.fail).mockResolvedValueOnce('failed');

      await sut.run(operationOf(scanSnapshot), 'token');

      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(
        scanSnapshot,
        'failed',
        expect.anything(),
        'disk offline',
      );
    });

    it('fails a job whose snapshot cannot be read, without touching any run', async () => {
      await sut.run(operationOf({ mode: 'scan' }), 'token');

      expect(operations.fail).toHaveBeenCalledWith(
        expect.any(String),
        'token',
        expect.objectContaining({ errorCode: 'media_health_snapshot_invalid' }),
      );
      expect(mediaHealth.setRunState).not.toHaveBeenCalled();
    });
  });

  describe('search for originals', () => {
    it('carries the directory cursor from step to step until the walk is complete', async () => {
      const continuation = { cursor: [{ path: '/data/upload/user-2', after: 'b' }], matches: {} };
      mediaHealth.locateStep
        .mockResolvedValueOnce({ checkedAssets: 2, foundAssets: 0, continuation })
        .mockResolvedValueOnce({ checkedAssets: 2, foundAssets: 1 });

      await sut.run(operationOf(locateSnapshot), 'token');

      expect(mediaHealth.locateStep).toHaveBeenNthCalledWith(1, locateSnapshot, null);
      expect(mediaHealth.locateStep).toHaveBeenNthCalledWith(2, locateSnapshot, continuation);
      expect(operations.setBulkResult).toHaveBeenNthCalledWith(
        1,
        expect.any(String),
        'token',
        expect.objectContaining({ result: expect.objectContaining({ managedSearch: continuation }), progress: 0 }),
      );
      expect(mediaHealth.setRunState).toHaveBeenLastCalledWith(
        locateSnapshot,
        'completed',
        expect.objectContaining({ checked: 2, found: 1 }),
      );
      expect(operations.complete).toHaveBeenCalled();
    });

    it('resumes a paused search from where the walk stopped', async () => {
      const continuation = { cursor: [{ path: '/data/upload/user-2', after: 'c' }], matches: {} };
      mediaHealth.locateStep.mockResolvedValueOnce({ checkedAssets: 2, foundAssets: 2 });

      const paused = { result: { managedSearch: continuation, checked: 0, found: 0, steps: 3 } };
      await sut.run(operationOf(locateSnapshot, paused as never), 'token');

      expect(mediaHealth.locateStep).toHaveBeenCalledWith(locateSnapshot, continuation);
    });

    it('records what a Look in a folder found once its search is complete (FL-1337)', async () => {
      const lookIn = { ...locateSnapshot, findingIds: ['health-1'], lookIn: { folder: 'Holiday drive' } };
      const continuation = { cursor: [{ path: '/data/upload/user-1', after: 'b' }], matches: {} };
      mediaHealth.locateStep
        .mockResolvedValueOnce({ checkedAssets: 1, foundAssets: 0, continuation, checkedIds: ['health-1'] })
        .mockResolvedValueOnce({ checkedAssets: 1, foundAssets: 1, checkedIds: ['health-1'] });

      await sut.run(operationOf(lookIn), 'token');

      expect(operations.complete).toHaveBeenCalled();
      // it speaks for what the walk's last step checked
      expect(mediaHealth.finishLookIn).toHaveBeenCalledTimes(1);
      expect(mediaHealth.finishLookIn).toHaveBeenCalledWith(lookIn, ['health-1']);
    });

    it('records nothing for a search nobody asked to look in a folder, or one that was cancelled', async () => {
      mediaHealth.locateStep.mockResolvedValue({ checkedAssets: 2, foundAssets: 1 });
      await sut.run(operationOf(locateSnapshot), 'token');

      vi.mocked(operations.complete).mockResolvedValue(false);
      await sut.run(operationOf({ ...locateSnapshot, lookIn: { folder: 'Holiday drive' } }), 'token');

      expect(mediaHealth.finishLookIn).not.toHaveBeenCalled();
    });
  });

  describe('drain', () => {
    it('claims only Library Care jobs', async () => {
      await sut.drain();

      expect(operations.claimNext).toHaveBeenCalledWith(
        expect.objectContaining({ kinds: [MediaOperationKind.MediaHealth] }),
      );
    });
  });
});
