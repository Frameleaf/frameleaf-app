import { generateKeyPair } from '@frameleaf/locked-crypto';
import { ModuleRef } from '@nestjs/core';
import { Kysely } from 'kysely';
import type { JobItem } from 'src/types.js';
import { JobName, JobStatus, QueueName } from 'src/enum.js';
import { QUEUE_EXECUTION_CAPACITY, queueAdmission } from 'src/queue/admission.js';
import { ReadAgainError, queueExecution } from 'src/queue/context.js';
import { onJobSettled } from 'src/queue/settled.js';
import { QUEUE_TIMING, QueueClaim, QueueExecution } from 'src/queue/types.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MetricsRepository, setWorkerMetrics, workerMetrics } from 'src/repositories/metrics.repository.js';
import { DesktopMlService } from 'src/services/desktop-ml.service.js';
import * as attemptEvidence from 'src/utils/attempt-evidence.js';
import { AUTO_STACK_SOON_DELAY_MS } from 'src/utils/auto-stack.js';
import { DATABASE_QUEUE_FULL } from 'src/utils/execution-database.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import { LockedKeyUnavailableError, clearLockedDeferrals, deferForLockedKey } from 'src/utils/locked-read.js';
import { queueLockedSealFor, queueLockedSealOf } from 'src/utils/locked-seal-queue.js';
import { nightWork } from 'src/utils/night-work.js';
import * as serverStrain from 'src/utils/server-strain.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

/** Facade behavior; actual locking, retries, accounting and rollback are tested with PostgreSQL. */
describe(JobRepository.name, () => {
  let sut: JobRepository;
  const enqueue = vi.fn();
  const context = (): QueueExecution => ({
    claim: { id: 'parent', token: 'claim-token', runId: 'run', itemKey: 'asset' } as QueueClaim,
    signal: new AbortController().signal,
    progress: vi.fn(),
    progressUnits: 0,
    followups: [],
    adoptions: [],
    buffering: false,
  });
  beforeEach(() => {
    enqueue.mockReset().mockResolvedValue(undefined);
    sut = new JobRepository(
      {} as ModuleRef,
      {} as ConfigRepository,
      {} as EventRepository,
      { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() } as unknown as LoggingRepository,
      {} as Kysely<any>,
    );
    sut['store'].enqueue = enqueue;
    for (const name of Object.values(JobName)) {
      sut['handlers'][name] = {
        jobName: name,
        queueName: QueueName.ThumbnailGeneration,
        handler: vi.fn().mockResolvedValue(JobStatus.Success),
        label: 'fixture',
      } as never;
    }
  });

  it('does not require request-only admission for an empty transactional batch inside queued work', async () => {
    await expect(
      queueExecution.run(context(), () => sut.queueAllInTransaction({} as never, [])),
    ).resolves.toBeUndefined();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('still refuses nonempty request-only transactional batches inside queued work', async () => {
    await expect(
      queueExecution.run(context(), () =>
        sut.queueAllInTransaction({} as never, [{ name: JobName.AssetDetectFaces, data: { id: 'asset' } }]),
      ),
    ).rejects.toThrow('Queued work and run admission queue through their own transaction');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('retains delay and latest-pending deduplication options', async () => {
    await sut.queue({ name: JobName.ICloudSync, data: { id: 'account' } });
    expect(enqueue.mock.calls[0][0][0].options).toEqual({
      deduplication: { id: `${JobName.ICloudSync}:account`, keepLastIfActive: true },
    });
    await sut.queue({ name: JobName.NotifyAlbumUpdate, data: { id: 'album', recipientId: 'user', delay: 3000 } });
    expect(enqueue.mock.calls[1][0][0].options).toEqual({ jobId: 'album/user', delay: 3000 });
  });

  it('waits a little before pairing a file just added, once per file (FL-2188)', async () => {
    await sut.queue({ name: JobName.AutoStack, data: { userId: 'user', assetId: 'asset' } });
    expect(enqueue.mock.calls[0][0][0].options).toEqual({
      jobId: `${JobName.AutoStack}:asset`,
      delay: AUTO_STACK_SOON_DELAY_MS,
    });
  });

  it('takes the HDR copies of an upload out of the arrivals, so they never hold up the next photo (FL-2080)', async () => {
    await sut.queue({ name: JobName.AssetGenerateThumbnails, data: { id: 'asset', source: 'upload' } });
    await sut.queue({ name: JobName.AssetGenerateThumbnails, data: { id: 'asset', hdrCopies: true } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      undefined,
      // `availability` in the queue store puts only work without a delay in the arrivals' place
      { jobId: 'asset/hdr', delay: 1 },
    ]);
  });

  it('keeps one first-view thumbnail job per photo, ahead of an import (FL-980)', async () => {
    await sut.queue({ name: JobName.AssetGenerateThumbnails, data: { id: 'asset', onDemand: true } });
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({
      front: true,
      options: { deduplication: { id: `${JobName.AssetGenerateThumbnails}:onDemand:asset` } },
    });
    await sut.queue({ name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } });
    expect(enqueue.mock.calls[1][0][0].front).toBeUndefined();
    expect(enqueue.mock.calls[1][0][0].options).toBeUndefined();
  });

  it('starts the night at its time, and its clean-up ahead of the backlog (FL-2543)', async () => {
    await sut.queue({ name: JobName.OvernightSequence });
    expect(enqueue.mock.calls[0][0][0].options).toEqual({
      deduplication: { id: JobName.OvernightSequence },
      startedByHand: true,
    });
    (sut['handlers'][JobName.TagCleanup] as { queueName: QueueName }).queueName = QueueName.BackgroundTask;
    await nightWork.run({ startedAt: '2027-01-01T00:00:00.000Z', manual: false }, async () => {
      await sut.queue({ name: JobName.TagCleanup });
      await sut.queue({ name: JobName.LibraryScanQueueAll });
    });
    await sut.queue({ name: JobName.TagCleanup });
    expect(enqueue.mock.calls.slice(1).map(([items]) => items[0].front)).toEqual([true, undefined, undefined]);
  });

  it('redraws a person photo the owner just chose ahead of the thumbnail backlog', async () => {
    const data = { ownerId: 'owner', personGroupId: 'person' };
    await sut.queue({ name: JobName.PersonGenerateThumbnail, data: { ...data, onDemand: true } });
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({ front: true });
    await sut.queue({ name: JobName.PersonGenerateThumbnail, data });
    expect(enqueue.mock.calls[1][0][0].front).toBeUndefined();
  });

  it('deduplicates plain and facesOnly SidecarWrite jobs separately while preserving releaseDateLock jobs', async () => {
    await sut.queue({ name: JobName.SidecarWrite, data: { id: 'asset' } });
    await sut.queue({ name: JobName.SidecarWrite, data: { id: 'asset', facesOnly: true } });
    await sut.queue({ name: JobName.SidecarWrite, data: { id: 'asset', releaseDateLock: true } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: `${JobName.SidecarWrite}:asset`, keepLastIfActive: true } },
      { deduplication: { id: `${JobName.SidecarWrite}:faces:asset`, keepLastIfActive: true } },
      undefined,
    ]);
  });

  it('keeps one fix per photo, and lets a fix put itself back beside its own live row (FL-1337)', async () => {
    await sut.queue({ name: JobName.MediaHealthFixAsset, data: { id: 'asset', from: 'preview' } });
    await sut.queue({ name: JobName.MediaHealthFixAsset, data: { id: 'asset', from: 'check', requeue: 0 } });
    await sut.queue({
      name: JobName.MediaHealthFixAsset,
      data: { id: 'asset', from: 'check', requeue: 2, attempt: 2, delay: 1_800_000 },
    });
    await sut.queue({ name: JobName.MediaHealthFixAsset, data: { id: 'asset', from: 'person', attempt: 0 } });
    await sut.queue({
      name: JobName.MediaHealthFixAsset,
      data: { id: 'asset', from: 'person', requeue: 1, delay: 60_000, retry: 'try-2' },
    });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      // every feed of one photo collapses onto the fix that is queued or running
      { jobId: 'fix-asset' },
      { jobId: 'fix-asset' },
      // a fix that puts itself back gets a key of its own, and waits
      { jobId: 'fix-asset/r2', delay: 1_800_000 },
      // a person's Try again takes a queued feed's place, or runs after the one running, never dropped
      { jobId: 'fix-asset', deduplication: { id: 'fix-asset', keepLastIfActive: true } },
      // and once it waits for another fix it puts itself back under a person's key, which Try again never cancels
      { jobId: 'fix-asset/ptry-2-1', delay: 60_000 },
    ]);
  });

  it('keeps one live put-back per photo and found file, and every upload’s own (FL-2458)', async () => {
    const put = (data: { id: string; path: string; keepSource?: boolean }) =>
      sut.queue({ name: JobName.MediaHealthPutBackUpload, data });
    await put({ id: 'asset', path: '/data/a.jpg', keepSource: true });
    await put({ id: 'asset', path: '/data/a.jpg', keepSource: true });
    await put({ id: 'asset', path: '/data/b.jpg', keepSource: true });
    await put({ id: 'other', path: '/data/a.jpg', keepSource: true });
    await put({ id: 'asset', path: '/data/a.jpg' });

    const options = enqueue.mock.calls.map(([items]) => items[0].options);
    // only a deduplication id: the store holds it while a job is live, so a finished or failed one blocks nothing
    expect(options[0]).toEqual({ deduplication: { id: expect.stringMatching(/^MediaHealthPutBackUpload:asset:/) } });
    expect(options[1]).toEqual(options[0]);
    expect(new Set(options.slice(1, 4).map(({ deduplication }) => deduplication.id)).size).toBe(3);
    expect(options[4]).toBeUndefined();
  });

  it("keeps one waiting refresh of an owner's merge suggestions and leaves the nightly cleanup alone (FL-1790)", async () => {
    await sut.queue({ name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: 'owner' } });
    await sut.queue({ name: JobName.PersonCleanup });

    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { delay: 60_000, deduplication: { id: 'PersonCleanup:merge-candidates:owner', keepLastIfActive: true } },
      undefined,
    ]);
  });

  it("never drops a group's Regenerate people because another recognition pass is waiting", async () => {
    await sut.queue({ name: JobName.FacialRecognitionQueueAll, data: { force: false, nightly: true } });
    await sut.queue({ name: JobName.FacialRecognitionQueueAll, data: { clusterGroupId: 'a', force: true } });
    await sut.queue({ name: JobName.FacialRecognitionQueueAll, data: { clusterGroupId: 'b', force: true } });
    const ids = enqueue.mock.calls.map(([items]) => items[0].options?.deduplication?.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('keeps one read of a video and one rematch per named person queued or running (FL-1044)', async () => {
    await sut.queue({ name: JobName.VideoUnderstanding, data: { id: 'video' } });
    await sut.queue({ name: JobName.VideoUnderstanding, data: { id: 'video', force: true } });
    await sut.queue({ name: JobName.VideoUnderstandingRematch, data: { id: 'video', personGroupId: 'person' } });

    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: 'VideoUnderstanding:video' } },
      { deduplication: { id: 'VideoUnderstanding:video' } },
      { deduplication: { id: 'VideoUnderstandingRematch:video:person' } },
    ]);
  });

  it('lets the shared search wait longer under the same key while a scheduled scan runs (FL-1534)', async () => {
    await sut.queue({
      name: JobName.MediaHealthLocateMissing,
      data: { userId: 'owner', pending: true, delay: 600_000 },
    });

    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { delay: 600_000, deduplication: { id: 'MediaHealthLocateMissing:pending:owner', keepLastIfActive: true } },
    ]);
  });

  it('keeps one shared search per owner for the fixes waiting on it, and feeds each fix under its own key (FL-1337)', async () => {
    const managedSearch = { cursor: [{ path: '/data/library' }], matches: {} };
    await sut.queue({ name: JobName.MediaHealthLocateMissing, data: { userId: 'owner', pending: true } });
    await sut.queue({ name: JobName.MediaHealthLocateMissing, data: { userId: 'owner', pending: true } });
    await sut.queue({ name: JobName.MediaHealthLocateMissing, data: { userId: 'other', pending: true } });
    await sut.queue({
      name: JobName.MediaHealthLocateMissing,
      data: { userId: 'owner', pending: true, ids: ['health'], managedSearch },
    });
    await sut.queue({ name: JobName.MediaHealthLocateMissing, data: { userId: 'owner', ids: ['health'] } });
    await sut.queue({ name: JobName.MediaHealthFixAsset, data: { id: 'asset', from: 'check', searched: true } });
    const shared = (owner: string) => ({
      delay: 120_000,
      deduplication: { id: `MediaHealthLocateMissing:pending:${owner}`, keepLastIfActive: true },
    });
    // a shared search's step may run again after a failure or a restart; the classic search may not
    expect(enqueue.mock.calls.map(([items]) => items[0].safeToRetry)).toEqual([true, true, true, true, false, true]);
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      // two photos of one owner: one key, so the store keeps one waiting search, and one after a running walk
      shared('owner'),
      shared('owner'),
      shared('other'),
      // a walk carries on under no key, so no later request can overwrite where it was
      undefined,
      // the classic search is unchanged
      undefined,
      // the search's feed cannot be swallowed by a fix queued meanwhile
      { jobId: 'fix-asset/searched' },
    ]);
  });

  it('queues the shared search and its feeds outside the run of the job that asks (FL-1337 F8)', async () => {
    const execution = context();
    await queueExecution.run(execution, () =>
      sut.queueOutsideRun([
        { name: JobName.MediaHealthLocateMissing, data: { userId: 'owner', pending: true } },
        { name: JobName.MediaHealthFixAsset, data: { id: 'asset', from: 'check', searched: true } },
      ]),
    );

    // no run, no item key and no parent: `job_run_stage` can never drop a second one in the same run
    const [[intents, db]] = enqueue.mock.calls;
    expect(intents).toHaveLength(2);
    for (const intent of intents) {
      expect(intent).toMatchObject({ runId: undefined, itemKey: undefined, rootItemKey: null, parentId: undefined });
    }
    // their own keys still collapse a burst
    expect(intents.map(({ options }: { options: unknown }) => options)).toEqual([
      {
        delay: 120_000,
        deduplication: { id: 'MediaHealthLocateMissing:pending:owner', keepLastIfActive: true },
      },
      { jobId: 'fix-asset/searched' },
    ]);
    // not held back as the asking job's follow-ups (which join its run), and in a transaction of its own
    expect(execution.followups).toEqual([]);
    expect(db).toBeUndefined();

    // the same request through `queue` joins the asking job's run, one item per owner
    const inRun = queueExecution.run(context(), () =>
      sut['intent']({ name: JobName.MediaHealthLocateMissing, data: { userId: 'owner', pending: true } }),
    );
    expect(inRun).toMatchObject({ runId: 'run', itemKey: expect.stringContaining('MediaHealthLocateMissing:pending') });
  });

  it('deduplicates palette work per source revision and backfill cursor', async () => {
    await sut.queue({ name: JobName.AssetPaletteExtract, data: { id: 'asset', sourceRevision: 'rev1' } });
    await sut.queue({ name: JobName.AssetPaletteExtract, data: { id: 'asset', sourceRevision: 'rev2' } });
    await sut.queue({ name: JobName.AssetPaletteQueueAll, data: { afterId: 'cursor' } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: 'AssetPaletteExtract:asset:rev1' } },
      { deduplication: { id: 'AssetPaletteExtract:asset:rev2' } },
      { deduplication: { id: 'AssetPaletteQueueAll:cursor:false' } },
    ]);
  });

  it('keeps one live job per edit row, so a re-sent edit adds none while one waits', async () => {
    await sut.queue({ name: JobName.AssetVideoEditGeneration, data: { id: 'asset', operationId: 'op-video' } });
    await sut.queue({ name: JobName.AssetEditThumbnailGeneration, data: { id: 'asset', operationId: 'op-photo' } });
    await sut.queue({
      name: JobName.AssetDevelopRender,
      data: { id: 'asset', operationId: 'op-develop', delay: 5000 },
    });
    await sut.queue({ name: JobName.AssetVideoEditGeneration, data: { id: 'asset' } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: 'edit-operation:op-video' }, startedByHand: true },
      { deduplication: { id: 'edit-operation:op-photo' } },
      { deduplication: { id: 'edit-operation:op-develop' }, delay: 5000 },
      undefined,
    ]);
  });

  it('runs a saved video edit at once, past the quiet hours that close its queue (FL-2234)', async () => {
    await sut.queue({ name: JobName.AssetVideoEditGeneration, data: { id: 'asset', operationId: 'op-trim' } });
    await sut.queue({
      name: JobName.AssetVideoEditGeneration,
      data: { id: 'asset', versionId: 'export', operationId: 'op-export' },
    });
    // A rebuild with no edit row is background work and keeps its place in the queue.
    await sut.queue({ name: JobName.AssetVideoEditGeneration, data: { id: 'asset' } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options?.startedByHand)).toEqual([true, true, undefined]);
  });

  it('coalesces full landmark backfills while retaining independent per-asset work', async () => {
    await sut.queue({ name: JobName.LandmarkInfer });
    await sut.queue({ name: JobName.LandmarkInfer, data: {} });
    await sut.queue({ name: JobName.LandmarkInfer, data: { id: 'asset-a' } });
    await sut.queue({ name: JobName.LandmarkInfer, data: { id: 'asset-b' } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: JobName.LandmarkInfer, keepLastIfActive: true } },
      { deduplication: { id: JobName.LandmarkInfer, keepLastIfActive: true } },
      undefined,
      undefined,
    ]);
  });

  it('keeps the camera details pass apart from the content credentials pass, one of each (FL-2502)', async () => {
    await sut.queue({ name: JobName.ContentCredentialsBackfill, data: {} });
    await sut.queue({ name: JobName.ContentCredentialsBackfill, data: { cameraDetails: true, delay: 60_000 } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: 'ContentCredentialsBackfill', keepLastIfActive: true } },
      { delay: 60_000, deduplication: { id: 'ContentCredentialsBackfill:camera-details', keepLastIfActive: true } },
    ]);
  });

  it('lets a copy job ask for a later try of itself while it runs', async () => {
    const partner = { sourceAssetId: 'asset', targetOwnerId: 'bob', partnerSharedById: 'alice' };
    const space = { sourceAssetId: 'asset', targetOwnerId: 'bob', spaceId: 'space' };
    await sut.queue({ name: JobName.PartnerCopyAsset, data: partner });
    await sut.queue({ name: JobName.PartnerCopyAsset, data: { ...partner, delay: 300_000 } });
    await sut.queue({ name: JobName.SharedSpaceCopyAsset, data: space });
    await sut.queue({ name: JobName.SharedSpaceCopyAsset, data: { ...space, delay: 300_000 } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: 'partner-copy/asset/bob' } },
      { delay: 300_000, deduplication: { id: 'partner-copy/asset/bob/later', keepLastIfActive: true } },
      { deduplication: { id: 'space-copy/space/asset/bob' } },
      { delay: 300_000, deduplication: { id: 'space-copy/space/asset/bob/later', keepLastIfActive: true } },
    ]);
  });

  it('keeps one waiting Locked encryption job per item and step, and one sweep per person (FL-721)', async () => {
    await sut.queue({ name: JobName.LockedSeal, data: { id: 'asset' } });
    await sut.queue({ name: JobName.LockedUnseal, data: { id: 'asset' } });
    await sut.queue({ name: JobName.LockedRewrap, data: { id: 'asset' } });
    await sut.queue({ name: JobName.LockedSweep, data: { userId: 'user' } });
    await sut.queue({ name: JobName.LockedSweep, data: {} });
    await sut.queue({ name: JobName.LockedSweep, data: { userId: 'user', delay: 120_000 } });
    expect(enqueue.mock.calls.map(([items]) => items[0].options)).toEqual([
      { deduplication: { id: 'LockedSeal:asset', keepLastIfActive: true } },
      { deduplication: { id: 'LockedUnseal:asset', keepLastIfActive: true } },
      { deduplication: { id: 'LockedRewrap:asset', keepLastIfActive: true } },
      { deduplication: { id: 'LockedSweep:user', keepLastIfActive: true } },
      { deduplication: { id: 'LockedSweep:all', keepLastIfActive: true } },
      // the check after each seal or unseal: at most one waiting, apart from the immediate sweeps
      { delay: 120_000, deduplication: { id: 'LockedSweep:user:later', keepLastIfActive: true } },
    ]);
  });

  it('buffers success follow-ups for the final outcome transaction with run and dependency lineage', async () => {
    const execution = context();
    await queueExecution.run(execution, () =>
      sut.collectFollowups(() => sut.queue({ name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } })),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(execution.followups).toEqual([
      expect.objectContaining({ runId: 'run', itemKey: 'asset', parentId: 'parent' }),
    ]);
  });

  it('retains a separate sealing obligation for each accepted publication while coalescing live work per asset', async () => {
    const publication = async (id: string, token: string) => {
      const execution = context();
      execution.claim.id = id;
      execution.claim.token = token;
      execution.claim.rootItemKey = 'asset';
      await queueExecution.run(execution, () =>
        sut.collectFollowups(() => sut.queue({ name: JobName.LockedSeal, data: { id: 'asset' } })),
      );
      return execution.followups[0];
    };
    const first = await publication('thumbnail-parent', 'first-attempt');
    const replay = await publication('thumbnail-parent', 'first-attempt');
    const edited = await publication('edited-parent', 'edited-attempt');
    const newer = await publication('thumbnail-parent', 'next-publication');
    expect(first.itemKey).toBe(replay.itemKey);
    expect(new Set([first.itemKey, edited.itemKey, newer.itemKey]).size).toBe(3);
    for (const intent of [first, edited, newer]) {
      expect(intent).toMatchObject({ runId: 'run', rootItemKey: 'asset', data: { id: 'asset' } });
      expect(intent.options).toEqual({ deduplication: { id: 'LockedSeal:asset', keepLastIfActive: true } });
      expect(intent.itemKey).not.toMatch(/first-attempt|edited-attempt|next-publication/);
    }
  });

  it.each(['asset', 'lockedFile'] as const)('holds %s sealing until staged files publish', async (source) => {
    const execution = context();
    const adopt = vi.fn();
    execution.adoptions.push(adopt);
    const deps = {
      asset: { getLockedEncryptionItems: vi.fn().mockResolvedValue([{ id: 'asset', pending: false }]) },
      lockedFile: { encryptedSetOwner: vi.fn().mockResolvedValue('owner') },
      job: sut,
      logger: { warn: vi.fn() },
    };
    await queueExecution.run(execution, () =>
      sut.collectFollowups(() =>
        source === 'asset' ? queueLockedSealFor(deps, ['asset']) : queueLockedSealOf(deps, ['asset']),
      ),
    );
    expect(deps.logger.warn).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
    expect(execution.followups).toEqual([
      expect.objectContaining({ name: JobName.LockedSeal, data: { id: 'asset' }, parentId: 'parent' }),
    ]);
  });

  it.each(['asset', 'lockedFile'] as const)(
    'retains committed %s sealing when the producer later fails',
    async (source) => {
      const { db, queries } = scriptedKysely(({ sql }) => ({
        rows: sql.startsWith('select id from job where id =') ? [{ id: 'parent' }] : [],
      }));
      const handlers = sut['handlers'];
      sut = new JobRepository(
        {} as ModuleRef,
        {} as ConfigRepository,
        {} as EventRepository,
        { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() } as unknown as LoggingRepository,
        db as Kysely<any>,
      );
      Object.assign(sut['handlers'], handlers);
      const execution = context();
      // A source guard or unrelated adoption does not make committed files staged.
      execution.adoptions.push(vi.fn());
      const deps = {
        asset: { getLockedEncryptionItems: vi.fn().mockResolvedValue([{ id: 'asset', pending: false }]) },
        lockedFile: { encryptedSetOwner: vi.fn().mockResolvedValue('owner') },
        job: sut,
        logger: { warn: vi.fn() },
      };
      await expect(
        queueExecution.run(execution, async () => {
          if (source === 'asset') await queueLockedSealFor(deps, ['asset']);
          else await queueLockedSealOf(deps, ['asset']);
          throw new Error('completion failed');
        }),
      ).rejects.toThrow('completion failed');
      expect(deps.logger.warn).not.toHaveBeenCalled();
      expect(execution.followups).toEqual([]);
      const inserted = queries.findIndex(({ sql }) => sql.startsWith('insert into job('));
      expect(inserted).toBeGreaterThanOrEqual(0);
      expect(queries[inserted].parameters).toContain(JobName.LockedSeal);
      expect(queries[inserted].parameters).toContain(JSON.stringify({ id: 'asset' }));
      expect(queries[inserted].parameters.at(-1)).toBeNull();
      expect(queries.findIndex(({ sql }) => sql === 'commit')).toBeGreaterThan(inserted);
      await db.destroy();
    },
  );

  it.each(['asset', 'lockedFile'] as const)(
    'still admits %s sealing immediately outside a queued writer',
    async (source) => {
      const deps = {
        asset: { getLockedEncryptionItems: vi.fn().mockResolvedValue([{ id: 'asset', pending: false }]) },
        lockedFile: { encryptedSetOwner: vi.fn().mockResolvedValue('owner') },
        job: sut,
        logger: { warn: vi.fn() },
      };
      if (source === 'asset') await queueLockedSealFor(deps, ['asset', 'asset']);
      else await queueLockedSealOf(deps, ['asset', 'asset']);
      expect(deps.logger.warn).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledOnce();
      expect(enqueue.mock.calls[0][0]).toEqual([
        expect.objectContaining({ name: JobName.LockedSeal, data: { id: 'asset' } }),
      ]);
    },
  );

  it.each([false, true])('retains outer follow-up collection after a nested collector (throws=%s)', async (throws) => {
    const execution = context();
    await queueExecution.run(execution, () =>
      sut.collectFollowups(async () => {
        try {
          await sut.collectFollowups(() => (throws ? Promise.reject(new Error('fixture')) : Promise.resolve()));
        } catch {
          // A handled inner failure must preserve the outer collection.
        }
        expect(execution.buffering).toBe(true);
        await sut.queue({ name: JobName.LockedSeal, data: { id: 'asset' } });
      }),
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(execution.followups).toHaveLength(1);
    expect(execution.buffering).toBe(false);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('keeps overlapping follow-up collection scoped (initial=%s, throws=%s)', async (initial, throws) => {
    const execution = context();
    execution.buffering = initial;
    const { promise: firstGate, resolve: finishFirst } = Promise.withResolvers<void>();
    const { promise: secondGate, resolve: finishSecond } = Promise.withResolvers<void>();
    await queueExecution.run(execution, async () => {
      const first = sut.collectFollowups(() => firstGate);
      const second = sut.collectFollowups(async () => {
        await secondGate;
        if (throws) throw new Error('fixture');
      });
      const secondOutcome = second.catch((error: unknown) => error);
      try {
        finishFirst();
        await first;
        expect(execution.buffering).toBe(true);
        await sut.queue({ name: JobName.LockedSeal, data: { id: 'asset' } });
        expect(execution.followups).toHaveLength(1);
      } finally {
        finishSecond();
        const outcome = await secondOutcome;
        expect(outcome instanceof Error).toBe(throws);
      }
      expect(execution.buffering).toBe(initial);
      expect(execution.followupCollection).toBeUndefined();
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('keeps metadata and embedding inference distinct within one media run', async () => {
    const execution = context();
    execution.claim.rootItemKey = 'asset';
    await queueExecution.run(execution, () =>
      sut.collectFollowups(() =>
        sut.queueAll([
          { name: JobName.LandmarkInfer, data: { id: 'asset', trigger: 'metadata' } },
          { name: JobName.LandmarkInfer, data: { id: 'asset', trigger: 'embedding' } },
          { name: JobName.LandmarkInfer, data: { id: 'asset', trigger: 'metadata' } },
          { name: JobName.LandmarkInfer, data: { id: 'asset' } },
        ]),
      ),
    );
    expect(execution.followups.map(({ itemKey }) => itemKey)).toEqual([
      'asset/metadata',
      'asset/embedding',
      'asset/metadata',
      'asset',
    ]);
    expect(execution.followups.every((item) => item.runId === 'run' && item.rootItemKey === 'asset')).toBe(true);
    expect(execution.followups.every((item) => item.options === undefined)).toBe(true);
  });

  it('keys same-subject jobs with their own identity as separate run items', async () => {
    const execution = context();
    await queueExecution.run(execution, () =>
      sut.collectFollowups(() =>
        sut.queueAll([
          { name: JobName.WorkflowAssetTrigger, data: { workflowId: 'w1', assetId: 'asset', executionId: 'e1' } },
          { name: JobName.WorkflowAssetTrigger, data: { workflowId: 'w2', assetId: 'asset', executionId: 'e2' } },
          { name: JobName.NotifyAlbumUpdate, data: { id: 'album', recipientId: 'u1' } },
          { name: JobName.NotifyAlbumUpdate, data: { id: 'album', recipientId: 'u2' } },
          { name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } },
        ] as never),
      ),
    );
    expect(execution.followups.map(({ itemKey }) => itemKey)).toEqual([
      'asset/workflow-e1',
      'asset/workflow-e2',
      'album/album/u1',
      'album/album/u2',
      'asset',
    ]);
  });

  it('keys a duplicate recheck after each group mate fingerprint as its own run item (FL-651)', async () => {
    const execution = context();
    await queueExecution.run(execution, () =>
      sut.collectFollowups(() =>
        sut.queueAll([
          { name: JobName.AssetDetectDuplicates, data: { id: 'video' } },
          { name: JobName.AssetDetectDuplicates, data: { id: 'video', recheckAfter: 'mate-1' } },
          { name: JobName.AssetDetectDuplicates, data: { id: 'video', recheckAfter: 'mate-2' } },
        ]),
      ),
    );
    expect(execution.followups.map(({ itemKey }) => itemKey)).toEqual([
      'video',
      'video/video/after/mate-1',
      'video/video/after/mate-2',
    ]);
  });

  it('does not silently turn an explicit Failed result into success', async () => {
    sut['handlers'][JobName.AssetGenerateThumbnails]!.handler = vi.fn().mockResolvedValue(JobStatus.Failed);
    const execution = context();
    const outcome = await queueExecution.run(execution, () =>
      sut.run({ name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } }),
    );
    expect(outcome).toBe(JobStatus.Failed);
    expect(execution.outcome).toBe('failed');
  });

  it('assigns ML the thirty-minute deadline and never independently replays an operation-owned render', async () => {
    sut['handlers'][JobName.SmartSearch]!.queueName = QueueName.SmartSearch;
    await sut.queue({ name: JobName.SmartSearch, data: { id: 'asset' } });
    expect(enqueue.mock.calls[0][0][0].deadlineMs).toBe(QUEUE_TIMING.mlDeadline);
    await sut.queue({ name: JobName.AssetDevelopRender, data: { id: 'asset', operationId: 'operation' } });
    expect(enqueue.mock.calls[1][0][0].safeToRetry).toBe(false);
  });

  it('admits routine database backups with the audited one-retry policy', async () => {
    sut['handlers'][JobName.DatabaseBackup]!.queueName = QueueName.BackupDatabase;
    await sut.queue({ name: JobName.DatabaseBackup });
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({
      name: JobName.DatabaseBackup,
      queue: QueueName.BackupDatabase,
      safeToRetry: true,
    });
  });

  it('resumes campaign batches through their durable recipient ledger', async () => {
    await sut.queue({ name: JobName.PhotographyCampaignSend });
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({
      safeToRetry: true,
      options: { deduplication: { id: JobName.PhotographyCampaignSend, keepLastIfActive: true } },
    });
  });
  it('keeps XMP import retries and coalescing scoped to the asset', async () => {
    await sut.queue({ name: JobName.DevelopImport, data: { id: 'asset', delay: 2500 } });
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({
      safeToRetry: true,
      options: {
        delay: 2500,
        deduplication: { id: 'DevelopImport:asset', keepLastIfActive: true },
      },
    });
  });

  it('lets a sidecar write that arrives during a failed one run, and leaves a date-lock release unrepeated (FL-2212)', async () => {
    // The store marks an unsafe request that waited on a failed job as needing attention, and drops it after an
    // unconfirmed stop. A sidecar write rewrites the file from current values, so the waiting one must run.
    await sut.queue({ name: JobName.SidecarWrite, data: { id: 'asset' } });
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({
      safeToRetry: true,
      options: { deduplication: { id: 'SidecarWrite:asset', keepLastIfActive: true } },
    });
    await sut.queue({ name: JobName.SidecarWrite, data: { id: 'asset', facesOnly: true } });
    expect(enqueue.mock.calls[1][0][0].safeToRetry).toBe(true);
    await sut.queue({ name: JobName.SidecarWrite, data: { id: 'asset', releaseDateLock: true } });
    expect(enqueue.mock.calls[2][0][0]).toMatchObject({ safeToRetry: false, options: undefined });
  });

  it('never automatically replays notification side effects and redacts sensitive history', async () => {
    await sut.queue({ name: JobName.SendMail, data: {} } as never);
    expect(enqueue.mock.calls[0][0][0]).toMatchObject({ safeToRetry: false, sensitive: true });
  });

  it('rejects enqueueing after cancellation before writing any intent', async () => {
    const execution = context();
    const abort = new AbortController();
    abort.abort(new Error('cancelled'));
    execution.signal = abort.signal;
    await expect(
      queueExecution.run(execution, () => sut.queue({ name: JobName.VersionCheck, data: {} })),
    ).rejects.toThrow('cancelled');
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('retries fenced media publication and the non-destructive forced CLIP producer', async () => {
    for (const item of [
      { name: JobName.AssetExtractMetadata, data: { id: 'asset' } },
      { name: JobName.AssetDetectFaces, data: { id: 'asset' } },
      { name: JobName.SmartSearchQueueAll, data: { force: true } },
      { name: JobName.PartnerBackfill, data: { sharedById: 'owner', sharedWithId: 'partner' } },
      { name: JobName.PartnerPropagate, data: { kind: 'asset', sourceId: 'asset', fields: ['sensitive'] } },
    ] satisfies JobItem[]) {
      await sut.queue(item);
      expect(enqueue.mock.lastCall?.[0][0].safeToRetry).toBe(true);
    }
  });

  it('delivers observers only after accepted adoption and never when the token was rejected', async () => {
    const recordStopped = vi.spyOn(attemptEvidence, 'recordStoppedAttempt').mockResolvedValue(undefined);
    const notify = vi.fn();
    const abort = new AbortController();
    const claim = {
      ...context().claim,
      name: JobName.VersionCheck,
      queue: QueueName.BackgroundTask,
      data: {},
      startedAt: new Date(),
    };
    sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
      const execution = queueExecution.getStore()!;
      execution.afterCommit = [notify];
      return Promise.resolve();
    });
    sut['store'].complete = vi.fn().mockResolvedValue(false);
    sut['store'].fail = vi.fn().mockResolvedValue(true);
    await sut['execute'](claim, abort);
    expect(sut['store'].complete).toHaveBeenCalledOnce();
    expect(sut['store'].fail).toHaveBeenCalledWith(
      claim,
      'Job deadline or cancellation requested',
      undefined,
      expect.objectContaining({ stopRequestedOnly: true }),
    );
    expect(recordStopped.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(sut['store'].fail).mock.invocationCallOrder[0],
    );
    expect(notify).not.toHaveBeenCalled();
    sut['store'].complete = vi.fn().mockImplementation(() => {
      expect(notify).not.toHaveBeenCalled();
      return Promise.resolve(true);
    });
    await sut['execute'](claim, abort);
    expect(recordStopped).toHaveBeenCalledTimes(2);
    expect(recordStopped).toHaveBeenLastCalledWith(sut['store'].db, claim.id, claim.token);
    expect(recordStopped.mock.invocationCallOrder[1]).toBeLessThan(
      vi.mocked(sut['store'].complete).mock.invocationCallOrder[0],
    );
    expect(notify).toHaveBeenCalledOnce();
    // FL-1485: repeatable work that completes cleanly writes no proof of its own; its completed attempt is the proof
    sut['store'].complete = vi.fn().mockResolvedValue(true);
    await sut['execute']({ ...claim, safeToRetry: true }, abort);
    expect(sut['store'].complete).toHaveBeenCalledOnce();
    expect(recordStopped).toHaveBeenCalledTimes(2);
  });

  it.each(['committed', 'stale claim', 'rolled back'] as const)(
    'counts Desktop inference only after committed queue adoption (%s)',
    async (outcome) => {
      const previousMetrics = workerMetrics;
      const metrics = new MetricsRepository();
      const observe = vi.spyOn(metrics, 'observeDesktopResultAdoption');
      setWorkerMetrics(metrics);
      const recordStopped = vi.spyOn(attemptEvidence, 'recordStoppedAttempt').mockResolvedValue(undefined);
      try {
        const repository = {
          create: vi.fn().mockResolvedValue({ id: 'task' }),
          result: vi.fn().mockResolvedValue({
            state: 'completed',
            modelKey: 'model',
            authorityKey: 'authority',
            result: { clip: [1, 2] },
          }),
          assertAdoption: vi.fn().mockResolvedValue(undefined),
          discard: vi.fn().mockResolvedValue(undefined),
          cancel: vi.fn().mockResolvedValue(undefined),
        };
        const desktop = new DesktopMlService(repository as never, {} as never);
        const dispatch = () =>
          desktop.dispatch({
            request: {
              ownerId: 'owner',
              modelKey: 'model',
              authorityKey: 'authority',
              config: {},
              input: Buffer.from('fixture'),
              inputKind: 'text',
              deadlineAt: new Date(Date.now() + 60_000),
            },
            assertAuthority: () => Promise.resolve(),
            decodeResult: (value) => value,
          });
        // A non-queue caller can read valid worker output but has no durable job adoption.
        await expect(dispatch()).resolves.toEqual({ clip: [1, 2] });
        expect(observe).not.toHaveBeenCalled();
        repository.assertAdoption.mockClear();
        repository.discard.mockClear();

        sut['eventRepository'].emit = vi.fn().mockImplementation(async () => {
          await expect(dispatch()).resolves.toEqual({ clip: [1, 2] });
          expect(observe).not.toHaveBeenCalled();
          expect(repository.assertAdoption).not.toHaveBeenCalled();
        });
        sut['store'].complete = vi.fn().mockImplementation(async (_claim, _followups, adopt) => {
          if (outcome === 'stale claim') return false;
          await adopt('publication-transaction');
          expect(repository.assertAdoption).toHaveBeenCalledWith('task', { id: 'task' }, 'publication-transaction');
          expect(observe).not.toHaveBeenCalled();
          if (outcome === 'rolled back') throw new Error('Publication lease expired before commit');
          return true;
        });
        sut['store'].fail = vi.fn().mockResolvedValue(true);
        const claim = {
          ...context().claim,
          name: JobName.VersionCheck,
          queue: QueueName.BackgroundTask,
          data: {},
          startedAt: new Date(),
        };

        await sut['execute'](claim, new AbortController());
        expect(sut['store'].complete).toHaveBeenCalledOnce();
        if (outcome === 'committed') {
          await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
          expect(repository.discard).toHaveBeenCalledOnce();
          expect(sut['store'].fail).not.toHaveBeenCalled();
        } else {
          expect(observe).not.toHaveBeenCalled();
          expect(repository.discard).not.toHaveBeenCalled();
          expect(sut['store'].fail).toHaveBeenCalledOnce();
        }
      } finally {
        recordStopped.mockRestore();
        setWorkerMetrics(previousMetrics);
      }
    },
  );

  it('reads a changed photo again, but not once the worker stops during the pause before it', async () => {
    vi.spyOn(attemptEvidence, 'recordStoppedAttempt').mockResolvedValue(undefined);
    const claim = {
      ...context().claim,
      name: JobName.AssetExtractMetadata,
      queue: QueueName.MetadataExtraction,
      attempt: 1,
      data: { id: 'asset' },
      startedAt: new Date(),
      safeToRetry: true,
    };
    const run = (sut['eventRepository'].emit = vi.fn().mockResolvedValue(undefined));
    sut['store'].fail = vi.fn().mockResolvedValue(true);
    const complete = (sut['store'].complete = vi.fn().mockRejectedValueOnce(new ReadAgainError('changed')));
    complete.mockResolvedValue(true);
    await sut['execute'](claim, new AbortController());
    expect(run).toHaveBeenCalledTimes(2);
    expect(sut['store'].fail).not.toHaveBeenCalled();

    run.mockClear();
    const worker = new AbortController();
    complete.mockImplementationOnce(() => {
      // the pause has begun by the time this runs
      setTimeout(() => worker.abort(new Error('Worker stopped')), 20);
      return Promise.reject(new ReadAgainError('changed'));
    });
    await sut['execute'](claim, worker);
    expect(run).toHaveBeenCalledOnce();
    expect(sut['store'].fail).toHaveBeenCalledOnce();
  });

  it.each([
    ['Prepared output source changed', 'prepared_output_source_changed'],
    ['Thumbnail source changed before publication', 'thumbnail_source_changed'],
    ['Video version changed before publication', 'video_version_changed'],
    ['video_version_invalid_paths', 'video_version_invalid_paths'],
    ['Edit operation lost its claim before publication', 'edit_operation_claim_lost'],
    ['Publication lease expired before commit', 'publication_lease_expired'],
    ['The details of this photo or its source changed before publication', 'photo_changed_during_scan'],
    ['private-fixture-value', 'other_error'],
    ['Prepared output source changed: private-fixture-value', 'other_error'],
    ['toString', 'other_error'],
  ])('classifies deferred publication failure without private diagnostics: %s', async (message, reasonCode) => {
    vi.spyOn(attemptEvidence, 'recordStoppedAttempt').mockResolvedValue(undefined);
    const privateValue = 'private-fixture-value';
    const error = Object.assign(new Error(message, { cause: new Error(privateValue) }), {
      code: '23505',
      detail: privateValue,
      query: privateValue,
      parameters: [privateValue],
    });
    Object.defineProperty(error, 'stack', { value: privateValue });
    const claim = {
      ...context().claim,
      id: '11111111-1111-4111-8111-111111111111',
      name: JobName.AssetVideoEditGeneration,
      queue: QueueName.VideoConversion,
      attempt: 1,
      data: { privateValue },
      startedAt: new Date(),
    };
    sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
      queueExecution.getStore()!.adoptions.push(() => Promise.reject(error));
      return Promise.resolve();
    });
    sut['store'].complete = vi.fn().mockImplementation((_claim, _followups, adopt) => adopt({}));
    sut['store'].fail = vi.fn().mockResolvedValue(true);
    await sut['execute'](claim, new AbortController());
    expect(sut['logger'].error).toHaveBeenCalledExactlyOnceWith('Queue execution failed', {
      jobName: JobName.AssetVideoEditGeneration,
      queue: QueueName.VideoConversion,
      attempt: 1,
      jobId: claim.id,
      phase: 'deferred_publication',
      category: 'database',
      reasonCode,
      sqlState: '23505',
      aborted: false,
    });
    expect(JSON.stringify(vi.mocked(sut['logger'].error).mock.calls)).not.toContain(privateValue);
    expect(sut['store'].fail).toHaveBeenCalledWith(claim, message, undefined, expect.any(Object));

    vi.mocked(sut['logger'].error).mockClear();
    error.code = privateValue;
    claim.id = privateValue;
    await sut['execute'](claim, new AbortController());
    expect(sut['logger'].error).toHaveBeenCalledExactlyOnceWith('Queue execution failed', {
      jobName: JobName.AssetVideoEditGeneration,
      queue: QueueName.VideoConversion,
      attempt: 1,
      jobId: null,
      phase: 'deferred_publication',
      category: 'error',
      reasonCode,
      sqlState: null,
      aborted: false,
    });
    expect(JSON.stringify(vi.mocked(sut['logger'].error).mock.calls)).not.toContain(privateValue);
  });

  it.each([
    { queue: QueueName.ThumbnailGeneration, message: 'ffmpeg was killed with signal SIGKILL', strained: true },
    { queue: QueueName.ThumbnailGeneration, message: 'Invalid data found when processing input', strained: false },
    { queue: QueueName.SmartSearch, message: 'ffmpeg was killed with signal SIGKILL', strained: false },
  ])(
    'tells the iCloud sync the server is behind: $queue, $message, $strained',
    async ({ queue, message, strained }) => {
      vi.spyOn(attemptEvidence, 'recordStoppedAttempt').mockResolvedValue(undefined);
      const note = vi.spyOn(serverStrain, 'noteServerStrain').mockReturnValue(undefined);
      sut['eventRepository'].emit = vi.fn().mockRejectedValue(new Error(message));
      sut['store'].fail = vi.fn().mockResolvedValue(true);
      const claim = { ...context().claim, name: JobName.AssetGenerateThumbnails, queue, startedAt: new Date() };
      await sut['execute'](claim, new AbortController());
      expect(note).toHaveBeenCalledTimes(strained ? 1 : 0);
    },
  );

  describe('database admission', () => {
    const claim = (index: number): QueueClaim => ({
      id: String(index),
      token: `token-${index}`,
      workerId: 'worker',
      attempt: 1,
      runId: null,
      itemKey: null,
      data: {},
      name: JobName.SendMail,
      queue: QueueName.BackgroundTask,
      startedAt: new Date(),
      deadlineMs: 60_000,
      safeToRetry: false,
    });

    beforeEach(() => {
      vi.spyOn(attemptEvidence, 'recordStoppedAttempt').mockResolvedValue(undefined);
      sut['store'].complete = vi.fn().mockResolvedValue(true);
      sut['store'].fail = vi.fn().mockResolvedValue(true);
      sut['store'].defer = vi.fn().mockResolvedValue(true);
    });

    it('waits out a full connection pool instead of losing the result of a finished job', async () => {
      const full = Object.assign(new Error('full'), { code: DATABASE_QUEUE_FULL });
      sut['eventRepository'].emit = vi.fn().mockResolvedValue(undefined);
      sut['store'].complete = vi.fn().mockRejectedValueOnce(full).mockResolvedValue(true);
      await sut['execute'](claim(5), new AbortController());
      expect(sut['store'].complete).toHaveBeenCalledTimes(2);
      expect(sut['store'].fail).not.toHaveBeenCalled();
    });

    it('waits out a full connection pool to save why a job failed', async () => {
      const full = Object.assign(new Error('full'), { code: DATABASE_QUEUE_FULL });
      sut['eventRepository'].emit = vi.fn().mockRejectedValue(new Error('corrupt file'));
      vi.mocked(attemptEvidence.recordStoppedAttempt).mockRejectedValueOnce(full).mockResolvedValue(undefined);
      sut['store'].fail = vi.fn().mockRejectedValueOnce(full).mockResolvedValue(true);
      await sut['execute'](claim(6), new AbortController());
      expect(attemptEvidence.recordStoppedAttempt).toHaveBeenCalledTimes(2);
      expect(sut['store'].fail).toHaveBeenCalledTimes(2);
    });

    it('defers a late operation-owned claim after shutdown without starting its handler', async () => {
      const late = { ...claim(4), data: { operationId: 'late-operation' } };
      sut['eventRepository'].emit = vi.fn().mockResolvedValue(undefined);
      await sut.stopWorkers(0);
      await sut['execute'](late, new AbortController());
      expect(sut['eventRepository'].emit).not.toHaveBeenCalled();
      expect(sut['store'].complete).not.toHaveBeenCalled();
      expect(sut['store'].defer).toHaveBeenCalledExactlyOnceWith(late, 'local-capacity');
      expect(attemptEvidence.recordStoppedAttempt).toHaveBeenCalledWith(sut['store'].db, late.id, late.token);
    });

    it.each([
      ['succeeds', () => Promise.resolve()],
      ['fails', () => Promise.reject(new Error('corrupt file'))],
      [
        'is deferred',
        () => {
          queueExecution.getStore()!.dependencyReason = 'destination-unavailable';
          return Promise.reject(new Error('refused'));
        },
      ],
    ])('tells settle listeners when a job %s (FL-1794)', async (_outcome, run) => {
      const settled = vi.fn();
      const stop = onJobSettled(settled);
      sut['eventRepository'].emit = vi.fn().mockImplementation(run);
      try {
        await sut['execute'](claim(7), new AbortController());
        expect(settled).toHaveBeenCalledExactlyOnceWith(QueueName.BackgroundTask);
      } finally {
        stop();
      }
    });

    it('warns once per queue and reason when dependency refusals defer jobs, instead of logging each as a failure', async () => {
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        queueExecution.getStore()!.dependencyReason = 'destination-unavailable';
        return Promise.reject(new Error('Machine learning destination refused'));
      });
      for (let index = 0; index < 3; index++) {
        await sut['execute'](claim(index), new AbortController());
      }
      expect(sut['store'].defer).toHaveBeenCalledTimes(3);
      expect(sut['store'].fail).not.toHaveBeenCalled();
      expect(sut['logger'].error).not.toHaveBeenCalled();
      expect(sut['logger'].warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`${QueueName.BackgroundTask} queue are waiting (destination-unavailable)`),
      );
    });

    describe('a job waiting for a Locked key whose key loads while it runs (FL-721)', () => {
      const OWNER = '00000000-0000-4000-8000-0000000000f1';
      const pair = generateKeyPair();
      const loadKey = () => lockedKeys.load(OWNER, pair.publicKey, Buffer.from(pair.privateKey), null);
      const order: string[] = [];

      beforeEach(() => {
        lockedKeys.clear();
        clearLockedDeferrals();
        order.length = 0;
        sut['store'].defer = vi.fn().mockImplementation(() => {
          order.push('defer');
          return Promise.resolve(true);
        });
        sut['store'].wakeDeferred = vi.fn().mockImplementation((ids: string[]) => {
          order.push(`wake ${ids.join(',')}`);
          return Promise.resolve(ids.length);
        });
      });

      afterEach(() => {
        lockedKeys.clear();
        clearLockedDeferrals();
      });

      const run = (steps: Array<'defer' | 'load'>) => {
        sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
          for (const step of steps) {
            if (step === 'load') {
              loadKey();
            } else {
              deferForLockedKey(new LockedKeyUnavailableError([OWNER]));
            }
          }
          return Promise.reject(new LockedKeyUnavailableError([OWNER]));
        });
      };

      it('wakes it once its deferral is written when the key loaded before the wait was recorded', async () => {
        run(['load', 'defer']);
        await sut['execute'](claim(21), new AbortController());
        expect(order).toEqual(['defer', 'wake 21']);
      });

      it('wakes it once its deferral is written when the key loaded after the wait was recorded', async () => {
        run(['defer', 'load']);
        await sut['execute'](claim(22), new AbortController());
        expect(order).toEqual(['defer', 'wake 22']);
      });

      it('leaves it waiting while the key stays closed', async () => {
        run(['defer']);
        await sut['execute'](claim(23), new AbortController());
        expect(order).toEqual(['defer']);
        // and a later run of the same id is not woken by the stale record
        loadKey();
        lockedKeys.clear();
        run(['defer']);
        await sut['execute'](claim(23), new AbortController());
        expect(order).toEqual(['defer', 'defer']);
      });

      it('forgets the wait of a job deferred for another reason first, so it never wakes a later run (M2)', async () => {
        const OTHER = '00000000-0000-4000-8000-0000000000f2';
        // another dependency was refused first: the queue writes that deferral, not the Locked one
        sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
          queueExecution.getStore()!.dependencyReason = 'destination-unavailable';
          deferForLockedKey(new LockedKeyUnavailableError([OWNER]));
          return Promise.reject(new Error('Machine learning destination refused'));
        });
        await sut['execute'](claim(24), new AbortController());
        // OWNER's key loads; the same job runs again and now waits only for OTHER's closed key
        loadKey();
        sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
          deferForLockedKey(new LockedKeyUnavailableError([OTHER]));
          return Promise.reject(new LockedKeyUnavailableError([OTHER]));
        });
        await sut['execute'](claim(24), new AbortController());

        expect(order).toEqual(['defer', 'defer']);
      });
    });

    it('releases local admission and settles execution while committed observers are pending', async () => {
      const observer = Promise.withResolvers<void>();
      const held = await Promise.all(
        Array.from({ length: QUEUE_EXECUTION_CAPACITY - 1 }, () =>
          queueAdmission(sut['store'].db).execution.acquire(new AbortController().signal),
        ),
      );
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        if (queueExecution.getStore()!.claim.id === '1') {
          queueExecution.getStore()!.afterCommit = [() => observer.promise];
        }
        return Promise.resolve();
      });
      const settled = vi.fn();
      const first = sut['execute'](claim(1), new AbortController()).finally(settled);
      const second = sut['execute'](claim(2), new AbortController());
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toHaveBeenCalledOnce();
        expect(sut['eventRepository'].emit).toHaveBeenCalledTimes(2);
        expect(sut['store'].complete).toHaveBeenCalledTimes(2);
        expect(sut['store'].fail).not.toHaveBeenCalled();
      } finally {
        observer.resolve();
        for (const release of held) release();
        await Promise.all([first, second]);
      }
    });

    it('reserves post-commit capacity before starting handlers and eventually delivers every callback', async () => {
      const pending = Promise.withResolvers<void>();
      const delivered: string[] = [];
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        const execution = queueExecution.getStore()!;
        execution.afterCommit = [
          () => pending.promise,
          () => {
            delivered.push(execution.claim.id);
            return Promise.resolve();
          },
        ];
        return Promise.resolve();
      });
      const executions = Array.from({ length: 24 }, (_, index) => sut['execute'](claim(index), new AbortController()));
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(sut['eventRepository'].emit).toHaveBeenCalledTimes(16);
        expect(sut['store'].complete).toHaveBeenCalledTimes(16);
        expect(delivered).toEqual([]);
      } finally {
        pending.resolve();
        await Promise.all(executions);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(new Set(delivered)).toEqual(new Set(Array.from({ length: 24 }, (_, index) => String(index))));
      expect(sut['store'].fail).not.toHaveBeenCalled();
    });

    it('drains cleanup observers registered by active jobs during shutdown', async () => {
      const handler = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      sut['eventRepository'].emit = vi.fn().mockImplementation(async () => {
        await handler.promise;
        queueExecution.getStore()!.afterCommit = [() => cleanup.promise];
      });
      const abort = new AbortController();
      const execution = sut['execute'](claim(1), abort).finally(() => sut['active'].delete('1'));
      sut['active'].set('1', { abort, finished: execution.then(() => {}) });
      const finished = vi.fn();
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const stopping = sut.stopWorkers(1000).then(finished);
        handler.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(finished).not.toHaveBeenCalled();
        expect(sut['active'].size).toBe(0);
        cleanup.resolve();
        await stopping;
        expect(finished).toHaveBeenCalledOnce();
      } finally {
        handler.resolve();
        cleanup.resolve();
        await execution;
      }
    });

    it('bounds shutdown waiting for a pending committed observer by the grace period', async () => {
      const observer = Promise.withResolvers<void>();
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        queueExecution.getStore()!.afterCommit = [() => observer.promise];
        return Promise.resolve();
      });
      const execution = sut['execute'](claim(1), new AbortController());
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await sut.stopWorkers(0);
        expect(sut['store'].fail).not.toHaveBeenCalled();
      } finally {
        observer.resolve();
        await execution;
      }
    });

    it('contains rejected observers and failed warning logging after a durable completion', async () => {
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        queueExecution.getStore()!.afterCommit = [() => Promise.reject(new Error('offline'))];
        return Promise.resolve();
      });
      vi.mocked(sut['logger'].warn).mockImplementation(() => {
        throw new Error('logging unavailable');
      });
      await expect(sut['execute'](claim(1), new AbortController())).resolves.toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sut['store'].complete).toHaveBeenCalledOnce();
      expect(sut['store'].fail).not.toHaveBeenCalled();
      expect(sut['store'].defer).not.toHaveBeenCalled();
    });

    it('backpressures 128 claimed handlers to the shared execution capacity', async () => {
      const work = Promise.withResolvers<void>();
      let active = 0;
      let peak = 0;
      let completed = 0;
      sut['eventRepository'].emit = vi.fn().mockImplementation(async () => {
        active++;
        peak = Math.max(peak, active);
        await work.promise;
        active--;
        completed++;
      });
      const other = new JobRepository(
        {} as ModuleRef,
        {} as ConfigRepository,
        sut['eventRepository'],
        sut['logger'],
        sut['store'].db,
      );
      other['store'].complete = sut['store'].complete;
      other['store'].fail = sut['store'].fail;
      other['store'].defer = sut['store'].defer;
      const executions = Array.from({ length: 128 }, (_, index) =>
        (index % 2 ? sut : other)['execute'](claim(index), new AbortController()),
      );
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(peak).toBeGreaterThan(0);
        expect(peak).toBeLessThanOrEqual(QUEUE_EXECUTION_CAPACITY);
      } finally {
        work.resolve();
        await Promise.all(executions);
      }
      expect(completed).toBe(128);
      expect(sut['store'].complete).toHaveBeenCalledTimes(128);
      expect(sut['store'].fail).not.toHaveBeenCalled();
      expect(sut['store'].defer).not.toHaveBeenCalled();
    });

    it('publishes completions side by side and never reruns external work after an outcome error', async () => {
      const publication = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let running = 0;
      let peak = 0;
      const sent = new Set<string>();
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        const id = queueExecution.getStore()!.claim.id;
        expect(sent.has(id)).toBe(false);
        sent.add(id);
        return Promise.resolve();
      });
      sut['store'].complete = vi.fn().mockImplementation(async () => {
        running++;
        peak = Math.max(peak, running);
        entered.resolve();
        await publication.promise;
        running--;
        throw new Error('Outcome unavailable after external work');
      });
      const executions = [
        sut['execute'](claim(1), new AbortController()),
        sut['execute'](claim(2), new AbortController()),
      ];
      try {
        await entered.promise;
        await vi.waitFor(() => expect(peak).toBe(2));
      } finally {
        publication.resolve();
        await Promise.all(executions);
      }
      expect(sent).toEqual(new Set(['1', '2']));
      expect(sut['store'].complete).toHaveBeenCalledTimes(2);
      expect(sut['store'].fail).toHaveBeenCalledTimes(2);
      expect(sut['store'].defer).not.toHaveBeenCalled();
    });

    it('runs a completion again after a deadlock, without the follow-ups its rolled-back adoption added', async () => {
      sut['eventRepository'].emit = vi.fn().mockImplementation(() => {
        const context = queueExecution.getStore()!;
        context.followups.push({ name: 'kept' } as never);
        context.adoptions.push(() => {
          context.followups.push({ name: 'adopted' } as never);
          return Promise.resolve();
        });
        return Promise.resolve();
      });
      const seen: string[][] = [];
      sut['store'].complete = vi
        .fn()
        .mockImplementation(async (_claim, followups: Array<{ name: string }>, adopt: (tx: never) => Promise<void>) => {
          await adopt({} as never);
          seen.push(followups.map(({ name }) => name));
          if (seen.length === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          return true;
        });
      await sut['execute'](claim(5), new AbortController());
      expect(seen).toEqual([
        ['kept', 'adopted'],
        ['kept', 'adopted'],
      ]);
      expect(sut['store'].fail).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'never starts a cancelled waiter, including when immediate deferral is fenced (%s)',
      async (deferred) => {
        const admission = queueAdmission(sut['store'].db);
        const held = await Promise.all(
          Array.from({ length: QUEUE_EXECUTION_CAPACITY }, () =>
            admission.execution.acquire(new AbortController().signal),
          ),
        );
        sut['store'].defer = vi.fn().mockResolvedValue(deferred);
        sut['eventRepository'].emit = vi.fn();
        const postMessage = vi.fn();
        sut['coordinator'] = { postMessage } as never;
        const abort = new AbortController();
        const execution = sut['execute'](claim(3), abort);
        abort.abort(new Error('Queue deadline reached'));
        await execution;
        for (const release of held) release();
        await Promise.resolve();
        expect(sut['eventRepository'].emit).not.toHaveBeenCalled();
        expect(postMessage).not.toHaveBeenCalled();
        expect(sut['store'].complete).not.toHaveBeenCalled();
        expect(sut['store'].fail).toHaveBeenCalledTimes(deferred ? 0 : 1);
        if (!deferred) {
          expect(sut['store'].fail).toHaveBeenCalledWith(
            expect.objectContaining({ id: '3', token: 'token-3' }),
            'Job deadline or cancellation requested',
            undefined,
            expect.objectContaining({ stopRequestedOnly: true }),
          );
        }
        expect(sut['store'].defer).toHaveBeenCalledWith(
          expect.objectContaining({ id: '3', token: 'token-3' }),
          'local-capacity',
        );
        expect(attemptEvidence.recordStoppedAttempt).toHaveBeenCalledWith(sut['store'].db, '3', 'token-3');
      },
    );

    it('checks queue activity with an EXISTS probe instead of scanning full counts', async () => {
      const hasActiveWork = vi.spyOn(sut['store'], 'hasActiveWork').mockResolvedValue(true);
      const counts = vi.spyOn(sut['store'], 'counts');
      await expect(sut.isActive(QueueName.ThumbnailGeneration)).resolves.toBe(true);
      expect(hasActiveWork).toHaveBeenCalledWith(QueueName.ThumbnailGeneration);
      expect(counts).not.toHaveBeenCalled();
    });
  });
});
