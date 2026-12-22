import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { QueueClaim, QueueExecution } from 'src/queue/types.js';
import {
  AssetType,
  AssetVisibility,
  JobName,
  MediaHealthCategory,
  MediaHealthSeverity,
  MediaHealthStatus,
  QueueName,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import {
  countQueueProblemItems,
  listQueueProblems,
  queueHolds,
  queueProblemJobs,
  queueProgress,
  recordQueueBatches,
} from 'src/queue/queue-problems.js';
import {
  type QueueProblemInput,
  problemRank,
  queueProblemCause,
  queueProblemRank,
} from 'src/queue/run-failure-cause.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-1486: Background work › Advanced: failures by what went wrong across every task, and why a task is not running. */
let database: Kysely<DB>;
let db: Kysely<any>;
beforeAll(async () => {
  database = await getKyselyDB();
  db = database as unknown as Kysely<any>;
});
beforeEach(async () => {
  await sql`truncate job_attempt, job, job_run, job_worker, job_queue, asset_processing_failure cascade`.execute(db);
  await sql`insert into job_queue(name) values ('thumbnailGeneration'), ('faceDetection'), ('videoConversion'),
    ('backupDatabase'), ('smartSearch'), ('storageTemplateMigration'), ('metadataExtraction')`.execute(db);
});

const setup = () => newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] }).ctx;

const ML =
  "Machine learning request '{}' to http://frameleaf-machine-learning:3003 failed with status 503: Service Unavailable";
const DEADLINE = 'Job deadline or cancellation requested';

type JobOptions = {
  state?: string;
  sensitive?: boolean;
  cancelReason?: string;
  parentId?: string;
  root?: string | null;
  /** The job's own subject (`data.id`) when it has no root item: work queued outside a run. */
  subject?: string;
};
const job = async (
  queue: string,
  name: string,
  root: string | null,
  error: string | null,
  options: JobOptions = {},
) => {
  const id = randomUUID();
  const state = options.state ?? 'failed';
  await sql`insert into job(id, queue, name, data, "safeToRetry", sensitive, "deadlineMs", "rootItemKey", state, error,
      "cancelReason", "parentId", token, "finishedAt")
    values (${id}::uuid, ${queue}, ${name}, ${JSON.stringify(root ? { id: root } : options.subject ? { id: options.subject } : {})}::text::jsonb, true,
      ${options.sensitive ?? false}, 1000, ${root}, ${state}, ${error}, ${options.cancelReason ?? null},
      ${options.parentId ?? null}::uuid, case when ${state} = 'active' then gen_random_uuid() end,
      case when ${state} in ('pending','waiting','active') then null else now() end)`.execute(db);
  return id;
};
const finding = async (assetId: string, category: MediaHealthCategory) => {
  await sql`insert into asset_health("assetId", category, status, severity, "originalPath", "originalFileName",
      evidence, resolution, "checkedAt")
    values (${assetId}::uuid, ${category}, ${category === MediaHealthCategory.Missing ? MediaHealthStatus.Missing : MediaHealthStatus.CorruptConfirmed},
      ${MediaHealthSeverity.Critical}, '/p', 'p.jpg', '{}', '{}', now())`.execute(db);
};

describe('listQueueProblems', () => {
  it('groups failures of every task by what went wrong, most photos first', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const photos = await Promise.all(
      [1, 2, 3].map(() => ctx.newAsset({ ownerId: user.id }).then(({ asset }) => asset)),
    );
    const { asset: video } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
    const { asset: gone } = await ctx.newAsset({ ownerId: user.id });
    await finding(gone.id, MediaHealthCategory.Missing);

    // the helper did not answer: three photos, in two tasks; one photo failed in both and counts once
    for (const photo of photos) await job('faceDetection', JobName.AssetDetectFaces, photo.id, ML);
    await job('smartSearch', JobName.SmartSearch, photos[0].id, ML);
    // a video ran past its deadline
    await job('videoConversion', JobName.AssetEncodeVideo, video.id, DEADLINE, { cancelReason: 'deadline' });
    // a missing file: the helper's message on it does not make it the helper's problem
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, gone.id, 'ENOENT: no such file or directory');
    await job('faceDetection', JobName.AssetDetectFaces, gone.id, null);
    // work that is no photo's
    await job('backupDatabase', JobName.DatabaseBackup, null, 'duplicate key value violates unique constraint "x"');
    // finished and waiting work is not a problem
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, photos[1].id, null, { state: 'completed' });

    expect(await listQueueProblems(database, {})).toEqual([
      { cause: 'mlUnavailable', count: 3, unit: 'photos', queues: ['faceDetection', 'smartSearch'], message: ML },
      {
        cause: 'missing',
        count: 1,
        unit: 'photos',
        // both of its failed tasks are the missing file's
        queues: ['faceDetection', 'thumbnailGeneration'],
        message: 'ENOENT: no such file or directory',
      },
      { cause: 'tooLong', count: 1, unit: 'videos', queues: ['videoConversion'], message: DEADLINE },
      {
        cause: 'other',
        count: 1,
        unit: 'jobs',
        queues: ['backupDatabase'],
        message: 'duplicate key value violates unique constraint "x"',
      },
    ]);
  });

  it('counts a photo once when one task failed in a run and another outside one (FL-2325)', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset: photo } = await ctx.newAsset({ ownerId: user.id });
    const { asset: other } = await ctx.newAsset({ ownerId: user.id });

    // the same photo failed in a run (rooted) and in work queued for it alone (no root, the photo is its subject)
    await job('faceDetection', JobName.AssetDetectFaces, photo.id, ML);
    await job('smartSearch', JobName.SmartSearch, null, ML, { subject: photo.id });
    await job('smartSearch', JobName.SmartSearch, null, ML, { subject: other.id });
    // work that is no photo's is still its own item
    await job('backupDatabase', JobName.DatabaseBackup, null, 'boom');

    const problems = await listQueueProblems(database, {});
    expect(problems.find(({ cause }) => cause === 'mlUnavailable')).toMatchObject({ count: 2, unit: 'photos' });
    // four failed jobs, three things to look at: the two photos and the backup
    expect(problems.reduce((sum, { count }) => sum + count, 0)).toBe(3);
    expect(await countQueueProblemItems(database)).toBe(3);
  });

  it('counts each subject once, and leaves out photo steps whose photo is gone for good (FL-2336)', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset: photo } = await ctx.newAsset({ ownerId: user.id });
    const gone = randomUUID();
    const face = randomUUID();

    await job('smartSearch', JobName.SmartSearch, null, ML, { subject: photo.id });
    // a deleted photo's failed steps: nothing to look at or try again
    for (let attempt = 0; attempt < 3; attempt++) {
      await job('smartSearch', JobName.SmartSearch, null, ML, { subject: gone });
    }
    // work about something that is not a photo counts once per subject, not once per failed job
    await job('faceDetection', JobName.FacialRecognition, null, 'boom', { subject: face });
    await job('faceDetection', JobName.FacialRecognition, null, 'boom', { subject: face });

    expect(await countQueueProblemItems(database)).toBe(2);
    const problems = await listQueueProblems(database, {});
    expect(problems.find(({ cause }) => cause === 'mlUnavailable')).toMatchObject({ count: 1, unit: 'photos' });
    expect(problems.find(({ cause }) => cause === 'other')).toMatchObject({ count: 1, unit: 'jobs' });
    expect((await queueProblemJobs(database, 'mlUnavailable')).flatMap(({ ids }) => ids)).toHaveLength(1);
  });

  it('leaves out every failed job whose photo was deleted, whatever its keys (FL-2346)', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset: photo } = await ctx.newAsset({ ownerId: user.id });
    const { asset: deleted } = await ctx.newAsset({ ownerId: user.id });
    const { asset: alsoDeleted } = await ctx.newAsset({ ownerId: user.id });
    await sql`insert into job_queue(name) values ('duplicateDetection'), ('ocr'), ('sidecar'), ('backgroundTask')
      on conflict do nothing`.execute(db);

    // a run's duplicate detection and text reading for photos deleted since: each job has the photo as its root item
    await job('duplicateDetection', JobName.AssetDetectDuplicates, deleted.id, 'boom');
    await job('ocr', JobName.Ocr, deleted.id, ML);
    await job('ocr', JobName.Ocr, alsoDeleted.id, ML);
    // and a sidecar write queued for one of them alone (no root item, the photo is its subject)
    await job('sidecar', JobName.SidecarWrite, null, 'boom', { subject: alsoDeleted.id });
    await sql`delete from asset where id = any(${[deleted.id, alsoDeleted.id]}::uuid[])`.execute(db);

    // still counted: a photo that is there, work that is no photo's, and an item of a run that is no photo
    await job('ocr', JobName.Ocr, photo.id, ML);
    await job('backupDatabase', JobName.DatabaseBackup, null, 'boom');
    await job('backgroundTask', JobName.IdenticalFilesCheck, 'import-identical-files', 'boom');
    await job('faceDetection', JobName.FacialRecognition, null, 'boom', { subject: randomUUID() });

    expect(await countQueueProblemItems(database)).toBe(4);
    const problems = await listQueueProblems(database, {});
    expect(problems.find(({ cause }) => cause === 'mlUnavailable')).toMatchObject({ count: 1, unit: 'photos' });
    expect(problems.reduce((sum, { count }) => sum + count, 0)).toBe(4);
    // Try again and Stop trying never reach the deleted photos' jobs either
    expect((await queueProblemJobs(database, 'mlUnavailable')).flatMap(({ ids }) => ids)).toHaveLength(1);
    expect((await queueProblemJobs(database, 'other')).flatMap(({ ids }) => ids)).toHaveLength(3);
  });

  it('counts a refused write apart from other failures', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const message = "EACCES: permission denied, mkdir '/library/library/admin/2019'";
    await job('storageTemplateMigration', JobName.StorageTemplateMigrationSingle, asset.id, message);
    expect(await listQueueProblems(database, {})).toEqual([
      { cause: 'writeDenied', count: 1, unit: 'photos', queues: ['storageTemplateMigration'], message },
    ]);
  });

  it('leaves out what was stopped', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { asset: stopped } = await ctx.newAsset({ ownerId: user.id });
    for (const { id } of [asset, stopped]) {
      await job(
        'thumbnailGeneration',
        JobName.AssetGenerateThumbnails,
        id,
        'Input file contains unsupported image format',
      );
    }
    await sql`insert into asset_processing_failure("assetId", step, attempts, "lastError", "lastFailedAt", "dismissedAt")
      values (${stopped.id}::uuid, ${JobName.AssetGenerateThumbnails}, 1, 'unsupported', now(), now())`.execute(db);
    expect(await listQueueProblems(database, {})).toMatchObject([{ cause: 'unsupported', count: 1 }]);
  });

  it("never quotes a message from another account's Locked photo, a hidden one or a sensitive job", async () => {
    const ctx = setup();
    const { user: admin } = await ctx.newUser({ isAdmin: true });
    const { user: other } = await ctx.newUser();
    const { asset: locked } = await ctx.newAsset({ ownerId: other.id, visibility: AssetVisibility.Locked });
    const { asset: nsfw } = await ctx.newAsset({ ownerId: other.id, is_nsfw: true });
    const { asset: mine } = await ctx.newAsset({ ownerId: admin.id });
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, locked.id, 'unsupported format: /locked.heic');
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, mine.id, 'unsupported format: /sensitive.heic', {
      sensitive: true,
    });
    const privacy = { othersRulesViewerId: admin.id, excludeNsfw: true };
    // counted, but nothing may speak for it
    expect(await listQueueProblems(database, privacy)).toEqual([
      { cause: 'unsupported', count: 2, unit: 'photos', queues: ['thumbnailGeneration'], message: null },
    ]);

    // the owner's own elevated session may read their Locked photo's message
    expect((await listQueueProblems(database, { lockedOwnerId: other.id }))[0].message).toBe(
      'unsupported format: /locked.heic',
    );

    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, nsfw.id, 'unsupported format: /nsfw.heic');
    expect((await listQueueProblems(database, privacy))[0]).toMatchObject({ count: 3, message: null });
  });

  it('counts with the same rule the code names causes with', async () => {
    const inputs: QueueProblemInput[] = [];
    for (const error of [
      ML,
      DEADLINE,
      "EACCES: permission denied, mkdir '/a'",
      'premature end',
      'ENOENT',
      'Executor stop could not be confirmed',
      'connect ECONNREFUSED 10.0.0.2:443',
      'Producer lost its claim',
      'the database system is shutting down',
      'x',
      null,
    ]) {
      for (const asset of [true, false]) {
        for (const deadline of [true, false]) {
          for (const finding of [null, 'missing', 'corrupt'] as const) {
            for (const [external, offline] of [
              [false, false],
              [true, false],
              [true, true],
            ]) {
              inputs.push({ asset, error, external, offline, finding, deadline });
            }
          }
        }
      }
    }
    for (const input of inputs) {
      const {
        rows: [row],
      } = await sql<{ rank: number }>`select ${queueProblemRank({
        asset: sql`${input.asset}::boolean`,
        error: sql`${input.error}::text`,
        external: sql`${input.external}::boolean`,
        offline: sql`${input.offline}::boolean`,
        finding: sql`${input.finding}::text`,
        deadline: sql`${input.deadline}::boolean`,
      })} rank`.execute(db);
      expect({ ...input, rank: row.rank }).toEqual({ ...input, rank: problemRank(queueProblemCause(input)) });
    }
  });
});

describe('acting on a problem', () => {
  const repository = () => new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);

  it('Try again puts back the failed jobs with that problem, in every task, and no others', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { asset: second } = await ctx.newAsset({ ownerId: user.id });
    const faces = await job('faceDetection', JobName.AssetDetectFaces, asset.id, ML);
    const search = await job('smartSearch', JobName.SmartSearch, second.id, ML);
    const { asset: third } = await ctx.newAsset({ ownerId: user.id });
    const damaged = await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, third.id, 'premature end');

    expect(await repository().actOnQueueProblem('mlUnavailable', 'retry')).toBe(2);
    const { rows } = await sql<{ id: string; state: string }>`select id, state from job`.execute(db);
    expect(Object.fromEntries(rows.map(({ id, state }) => [id, state]))).toEqual({
      [faces]: 'pending',
      [search]: 'pending',
      [damaged]: 'failed',
    });
    expect(await listQueueProblems(database, {})).toMatchObject([{ cause: 'damaged', count: 1 }]);
  });

  it('Stop trying leaves the jobs failed and the photos out of the count', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const id = await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, asset.id, 'unsupported image format');

    expect(await queueProblemJobs(database, 'unsupported')).toEqual([
      { queue: 'thumbnailGeneration', ids: [id], roots: 1 },
    ]);
    expect(await repository().actOnQueueProblem('unsupported', 'stop')).toBe(1);
    expect(await listQueueProblems(database, {})).toEqual([]);
    const { rows } = await sql<{ state: string }>`select state from job where id = ${id}::uuid`.execute(db);
    expect(rows[0].state).toBe('failed');
  });
});

describe('queueHolds', () => {
  const holdOf = async (name: string) => (await queueHolds(database)).find((hold) => hold.name === name);

  it('tells a pause from quiet hours', async () => {
    const store = new SqlQueueStore(db);
    await store.pause('faceDetection', true);
    const until = new Date(Date.now() + 3_600_000);
    await store.setSchedule('smartSearch', until);
    await store.setSchedule('videoConversion', new Date(Date.now() - 1000));

    expect(await holdOf('faceDetection')).toEqual({
      name: 'faceDetection',
      paused: true,
      closedUntil: null,
      waitingFor: null,
    });
    expect(await holdOf('smartSearch')).toMatchObject({ paused: false, closedUntil: until, waitingFor: null });
    // quiet hours that are over hold nothing
    expect(await holdOf('videoConversion')).toMatchObject({ paused: false, closedUntil: null });
  });

  it('names the task whose jobs a task waits for', async () => {
    const parent = await job('metadataExtraction', JobName.AssetExtractMetadata, 'a', null, { state: 'active' });
    await job('storageTemplateMigration', JobName.StorageTemplateMigrationSingle, 'a', null, {
      state: 'pending',
      parentId: parent,
    });
    expect(await holdOf('storageTemplateMigration')).toMatchObject({ waitingFor: 'metadataExtraction' });

    // a job of its own that can run now: it is next in line, not waiting for anything
    await job('storageTemplateMigration', JobName.StorageTemplateMigrationSingle, 'b', null, { state: 'pending' });
    expect(await holdOf('storageTemplateMigration')).toMatchObject({ waitingFor: null });
    expect(await holdOf('metadataExtraction')).toMatchObject({ waitingFor: null });
  });

  it('lists a job quiet hours hold as scheduled, and one somebody paused as paused', async () => {
    const jobs = new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
    await new SqlQueueStore(db).setSchedule('smartSearch', new Date(Date.now() + 3_600_000));
    await new SqlQueueStore(db).pause('faceDetection', true);
    await job('smartSearch', JobName.SmartSearch, 'a', null, { state: 'pending' });
    await job('faceDetection', JobName.AssetDetectFaces, 'a', null, { state: 'pending' });

    expect((await jobs.searchJobs(QueueName.SmartSearch, {})).map(({ status }) => status)).toEqual(['delayed']);
    expect((await jobs.searchJobs(QueueName.FaceDetection, {})).map(({ status }) => status)).toEqual(['paused']);
  });
});

/** FL-1496: an account's counts and job list cover the whole queue, not a share of its newest 1,000 jobs. */
describe('account filter', () => {
  it("counts and lists one account's jobs in the database", async () => {
    const ctx = setup();
    const { user: ada } = await ctx.newUser();
    const { user: grace } = await ctx.newUser();
    const { asset: adas } = await ctx.newAsset({ ownerId: ada.id });
    const { asset: graces } = await ctx.newAsset({ ownerId: grace.id });
    const pending = { state: 'pending' };
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, adas.id, null, pending);
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, adas.id, 'boom');
    // an account's own id names that account; a Locked job's data is not read; a non-uuid names nobody
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, ada.id, null, pending);
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, adas.id, null, { ...pending, sensitive: true });
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, 'not-a-uuid', null, pending);
    // a job whose `id` names nothing falls to the next thing it names
    const second = await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, 'also-not-a-uuid', null, pending);
    await sql`update job set data = data || ${JSON.stringify({ assetId: graces.id })}::text::jsonb
      where id = ${second}::uuid`.execute(db);
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, graces.id, null, pending);

    const jobs = new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
    expect(await jobs.getJobCounts(QueueName.ThumbnailGeneration, ada.id)).toMatchObject({ waiting: 2, failed: 1 });
    expect(await jobs.getJobCounts(QueueName.ThumbnailGeneration, grace.id)).toMatchObject({ waiting: 2, failed: 0 });
    expect(await jobs.getJobCounts(QueueName.ThumbnailGeneration)).toMatchObject({ waiting: 6, failed: 1 });
    expect(await jobs.searchJobs(QueueName.ThumbnailGeneration, { ownerId: grace.id })).toHaveLength(2);
    expect(await jobs.searchJobs(QueueName.ThumbnailGeneration, { ownerId: ada.id })).toHaveLength(3);
  });
});

/** FL-1785: a progress bar per task, and each failed job in the words Needs a look uses. */
describe('progress', () => {
  const finished = (queue: string, ago: string) =>
    sql`insert into job(id, queue, name, data, "safeToRetry", "deadlineMs", state, "finishedAt")
      values (gen_random_uuid(), ${queue}, 'x', '{}', true, 1000, 'completed', now() - ${ago}::interval)`.execute(db);
  const of = async (name: string) => (await queueProgress(database)).find((row) => row.name === name);

  beforeEach(() => sql`delete from system_metadata where key = 'frameleaf-queue-batch'`.execute(db));

  it('counts what a task finished, keeps the count once the jobs are deleted, and starts again when it runs dry', async () => {
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, 'a', null, { state: 'pending' });
    await finished('thumbnailGeneration', '30 minutes');
    await finished('thumbnailGeneration', '5 minutes');
    await finished('thumbnailGeneration', '1 minute');
    // two in the last ten minutes: twelve an hour
    expect(await of('thumbnailGeneration')).toEqual({ name: 'thumbnailGeneration', done: 3, perHour: 12 });
    expect(await of('faceDetection')).toEqual({ name: 'faceDetection', done: 0, perHour: 0 });

    // the sweep records the count, then the finished jobs go
    await recordQueueBatches(db);
    expect(await of('thumbnailGeneration')).toMatchObject({ done: 3 });
    await sql`delete from job where state = 'completed'`.execute(db);
    expect(await of('thumbnailGeneration')).toMatchObject({ done: 3, perHour: 0 });
    // a second sweep counts nothing twice
    await recordQueueBatches(db);
    expect(await of('thumbnailGeneration')).toMatchObject({ done: 3 });

    // nothing left to do: the next batch starts from nothing
    await sql`delete from job`.execute(db);
    await recordQueueBatches(db);
    expect(await of('thumbnailGeneration')).toMatchObject({ done: 0 });
  });

  it('says what went wrong with each failed job', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { asset: gone } = await ctx.newAsset({ ownerId: user.id });
    await finding(gone.id, MediaHealthCategory.Missing);
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, asset.id, ML);
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, gone.id, 'boom');
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, asset.id, 'x', { cancelReason: 'deadline' });
    await job('thumbnailGeneration', JobName.AssetGenerateThumbnails, asset.id, null, { state: 'pending' });

    const jobs = new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
    const rows = await jobs.searchJobs(QueueName.ThumbnailGeneration, {});
    // the waiting job has none
    expect(rows.map(({ cause }) => cause ?? 'none').sort((a, b) => a.localeCompare(b))).toEqual([
      'missing',
      'mlUnavailable',
      'none',
      'tooLong',
    ]);
  });
});

/** FL-2109: work a timer queues again and again only needs attention while it keeps failing. */
describe('repeating work that failed', () => {
  const queue = QueueName.BackgroundTask;
  let store: SqlQueueStore;
  let worker: string;
  beforeEach(async () => {
    store = new SqlQueueStore(database);
    worker = randomUUID();
    await store.initialize([queue], worker);
  });

  const failures = async () => (await store.attentionCounts()).get(queue)?.failed ?? 0;
  const start = async (name: string, data: Record<string, unknown> = {}) => {
    await store.enqueue([
      {
        queue,
        name,
        data,
        safeToRetry: false,
        sensitive: false,
        deadlineMs: 60_000,
      },
    ]);
    const [claim] = await store.claim(queue, worker);
    return claim;
  };
  const succeed = (claim: QueueClaim, skipped = false) =>
    queueExecution.run({ skipped } as QueueExecution, () => store.complete(claim, []));
  const states = async () => {
    const { rows } = await sql<{ state: string }>`select state from job order by "createdAt"`.execute(db);
    return rows.map(({ state }) => state);
  };

  it('a check-in that fails once and then succeeds leaves nothing to look at', async () => {
    await store.fail(await start(JobName.FrameleafHeartbeat), 'connect ECONNREFUSED');
    expect(await failures()).toBe(1);

    await succeed(await start(JobName.FrameleafHeartbeat));
    expect(await failures()).toBe(0);
    expect(await states()).toEqual(['cancelled', 'completed']);
    expect(await listQueueProblems(database, {})).toEqual([]);
  });

  it('also clears one whose worker was lost, which nothing else ever removes', async () => {
    await job(queue, JobName.CloudMlLibraryBatch, null, 'Executor stop could not be confirmed', {
      state: 'needs_attention',
    });
    expect(await failures()).toBe(1);
    await succeed(await start(JobName.CloudMlLibraryBatch));
    expect(await failures()).toBe(0);
  });

  it('keeps the failure while the check-in only skips its turn', async () => {
    await store.fail(await start(JobName.FrameleafHeartbeat), 'connect ECONNREFUSED');
    await succeed(await start(JobName.FrameleafHeartbeat), true);
    expect(await failures()).toBe(1);
  });

  it('leaves other work, other options and work about one thing alone', async () => {
    const person = { id: randomUUID() };
    await store.fail(await start(JobName.VersionCheck), 'boom');
    await store.fail(await start(JobName.PersonCleanup, { force: true }), 'boom');
    await store.fail(await start(JobName.PersonGenerateThumbnail, person), 'boom');
    expect(await failures()).toBe(3);

    await succeed(await start(JobName.PersonCleanup));
    await succeed(await start(JobName.PersonGenerateThumbnail, person));
    expect(await failures()).toBe(3);
  });

  it('does not mind who asked, or an option that is off', async () => {
    await store.fail(await start(JobName.VersionCheck, { force: true }), 'boom');
    await store.fail(await start(JobName.OvernightSequence, { manual: true }), 'boom');
    await store.fail(await start(JobName.PersonCleanup, { force: false }), 'boom');
    expect(await failures()).toBe(3);

    await succeed(await start(JobName.VersionCheck));
    await succeed(await start(JobName.OvernightSequence));
    await succeed(await start(JobName.PersonCleanup));
    expect(await failures()).toBe(0);
  });

  it('clears work that is queued for the same target again, for that target only', async () => {
    const [first, second] = [{ id: randomUUID() }, { id: randomUUID() }];
    await store.fail(await start(JobName.ICloudSync, first), 'boom');
    await store.fail(await start(JobName.ICloudSync, second), 'boom');
    await succeed(await start(JobName.ICloudSync, first));
    expect(await failures()).toBe(1);

    const owner = { userId: randomUUID() };
    await store.fail(await start(JobName.AutoStack, owner), 'boom');
    expect(await failures()).toBe(2);
    await succeed(await start(JobName.AutoStack, owner));
    expect(await failures()).toBe(1);
  });

  it('clears a removal somebody asked for once the nightly one removes the same account', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    await store.fail(await start(JobName.UserDelete, { id: first, force: true }), 'boom');
    await store.fail(await start(JobName.UserDelete, { id: second, force: true }), 'boom');
    await succeed(await start(JobName.UserDelete, { id: first }));
    expect(await failures()).toBe(1);
  });

  it('clears every failure of work that no longer runs here', async () => {
    await store.fail(await start(JobName.FrameleafHeartbeat), 'connect ECONNREFUSED');
    await store.fail(await start(JobName.VersionCheck), 'boom');
    expect(await store.clearRepeatedFailures(queue, JobName.FrameleafHeartbeat)).toBe(1);
    expect(await failures()).toBe(1);
  });
});

/** FL-1827: what keeps the Best Photos scan waiting, read in Postgres. */
describe('the Best Photos scan waits', () => {
  const jobs = () => new JobRepository({} as never, {} as never, {} as never, LoggingRepository.create(), db);
  const set = (id: string, columns: Record<string, unknown>) =>
    sql`update job set "dependencyReason" = ${(columns.dependencyReason as string) ?? null},
      "availableAt" = ${(columns.availableAt as string) ?? 'now'}::timestamptz where id = ${id}::uuid`.execute(db);

  it('for a share that can run, not for one waiting on a key or held', async () => {
    await sql`insert into job_queue(name) values ('backgroundTask') on conflict do nothing`.execute(db);
    const score = await job('backgroundTask', JobName.BestPhotosScore, 'a', null, { state: 'pending' });
    const runnable = () => jobs().hasRunnableJobs(QueueName.BackgroundTask, [JobName.BestPhotosScore]);
    expect(await runnable()).toBe(true);
    // a Locked photo waiting for its owner's key
    await set(score, { dependencyReason: 'locked-key-unavailable' });
    expect(await runnable()).toBe(false);
    await set(score, { availableAt: 'infinity' });
    expect(await runnable()).toBe(false);
    await sql`update job set state = 'active', token = gen_random_uuid() where id = ${score}::uuid`.execute(db);
    expect(await runnable()).toBe(true);
  });
});
