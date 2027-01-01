import { Kysely, type QueryExecutorProvider, type RawBuilder, type SelectQueryBuilder, Transaction, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { validate as isUuid } from 'uuid';
import type { RunFailureCause } from 'src/queue/run-failure-cause.js';
import type { DB } from 'src/schema/index.js';
import { JobName, MediaOperationKind, QueueName } from 'src/enum.js';
import { costReusedRead } from 'src/queue/coalesced-task.js';
import { queueExecution } from 'src/queue/context.js';
import { QUEUE_CHANNEL } from 'src/queue/notifications.js';
import {
  clearProcessingFailure,
  isProcessingFailureStep,
  processingFailureSteps,
  processingIsSetAside,
  queuedProcessingIsSetAside,
  rearmProcessingFailures,
  recordProcessingFailure,
} from 'src/queue/processing-failure.js';
import { listRecentWork } from 'src/queue/recent-work.js';
import {
  getRun,
  listRunItems,
  listRuns,
  markRunCountsStale,
  observeQueueRun,
  ownerJobs,
  readFolded,
  reportedQueueJobs,
  rewriteFailureCauses,
  runCountsPhotos,
  runFailureRoots,
} from 'src/queue/run-query.js';
import {
  JobDependencyReason,
  QUEUE_BATCH,
  QUEUE_TIMING,
  QueueClaim,
  QueueExecution,
  QueueIntent,
  QueueState,
  RunHolds,
} from 'src/queue/types.js';
import { NIGHT_DATA_KEY } from 'src/utils/night-work.js';
import { canonicalJson } from 'src/utils/object.js';

type Executor = Kysely<DB>;

/** What a job's data says about its own progress or who asked, not about what it was asked to do. */
const BOOKKEEPING_KEYS = [NIGHT_DATA_KEY, '_producerCheckpoints', '_selectionCursor', 'attempt', 'causation'];
/** Work that does the same thing whether a person or the timer asked for it, and the keys that say who did. */
const WHO_ASKED_KEYS: Partial<Record<string, string[]>> = {
  [JobName.DatabaseBackup]: ['force'],
  [JobName.FrameleafHeartbeat]: ['force'],
  [JobName.FrameleafLicenseRefresh]: ['force'],
  [JobName.OvernightSequence]: ['manual'],
  // a removal an administrator asked for now, and the nightly one, remove the same account
  [JobName.UserDelete]: ['force'],
  [JobName.VersionCheck]: ['force'],
};
/** Work that names its target, and is queued for the same target again and again. */
const REPEATING_TARGET_JOBS = new Set<string>([
  JobName.AlbumCleanupScan,
  JobName.AssetDelete,
  JobName.AutoStack,
  JobName.DateDoctorScan,
  JobName.ICloudSync,
  JobName.LibraryDelete,
  JobName.LibraryFolderAlbumSync,
  JobName.UserDelete,
]);
/** Work about nothing in particular (no photo, person or account named in its data): a timer queues it again. */
const isRepeatingJob = ({ name, data, rootItemKey }: Pick<QueueClaim, 'name' | 'data' | 'rootItemKey'>) =>
  REPEATING_TARGET_JOBS.has(name) ||
  (!rootItemKey &&
    Object.entries(data).every(
      ([key, value]) => BOOKKEEPING_KEYS.includes(key) || (typeof value !== 'string' && typeof value !== 'object'),
    ));

// FL-2364: the supervisor writes this once a worker's process is gone, so its active jobs are released at once
// instead of holding their queue's slots for the whole lease (five minutes since FL-2339) after every restart.
const workerStopped = sql`exists (select 1 from system_metadata m
  where m.key = 'frameleaf-worker-stopped:' || "workerId"::text
    and m.value->>'workerId' = "workerId"::text and m.value ? 'stoppedAt')`;

// An unclaimed row no longer carries its token. Retained attempts, not its state, prove it stopped.
const stoppedJobAttempts = sql`((j.attempt = 0 or exists (
  select 1 from job_attempt a where a."jobId" = j.id and a.attempt = j.attempt))
  and not exists (select 1 from job_attempt a where a."jobId" = j.id
    and (a.outcome is distinct from 'completed' or a."finishedAt" is null)
    and not exists (select 1 from system_metadata m where m.key = 'frameleaf-attempt-evidence:' || a.token::text
      and m.value->>'jobId' = j.id::text and m.value ? 'stoppedAt')
    and not exists (select 1 from system_metadata m where m.key = 'frameleaf-worker-stopped:' || a."workerId"::text
      and m.value->>'workerId' = a."workerId"::text and m.value ? 'stoppedAt')))`;

/**
 * Local or destination capacity frees up within seconds. Any other dependency (machine learning off or unreachable,
 * consent, budget, a missing preview) can stay down for hours, so its jobs wait longer on each claim
 * (30s, 1m, 2m, 4m, 8m, then every 10m) instead of re-running every 30 seconds forever.
 */
const deferralDelay = (reason: JobDependencyReason) =>
  reason === 'local-capacity' || reason === 'destination-capacity'
    ? sql`interval '30 seconds'`
    : reason === 'locked-key-unavailable'
      ? // FL-721: an hour per wait (LOCKED_DEFERRAL_DELAY_MS); a key load wakes it sooner (`wakeDeferred`)
        sql`interval '1 hour'`
      : sql`least(interval '30 seconds' * power(2, least(attempt - 1, 5)), interval '10 minutes')`;

/**
 * The `availableAt` of a job started by hand (Start now, Run on one item). Nothing else is available
 * from the epoch: queued work is available from when it was queued (arrivals from ARRIVAL), or later when delayed.
 */
const STARTED_BY_HAND = sql`'epoch'::timestamptz`;
/**
 * FL-2234: a job queued with `startedByHand` (such as a saved video edit or export). Runs ahead of arrivals and
 * backlog and skips quiet hours (`closed`), while still respecting an explicit queue pause and queue concurrency so
 * multiple user-initiated edits cannot starve global worker slots.
 */
const PRIORITY_BY_HAND = sql`'epoch'::timestamptz + interval '1 hour'`;
/** FL-1265: a held job (setup, a setup pause, a parked stage) waits with this `availableAt`; claims never reach it. */
const HELD = sql`'infinity'::timestamptz`;
const LIVE = sql`('pending','waiting','active')`;
/** Coalesces queue wakes; long enough for the caller's transaction to commit first. */
const WAKE_DELAY_MS = 50;
/**
 * FL-1272: later steps of an item a queue has already started. Each finished first step adds one, so the
 * queue's waiting total stays flat while work progresses; `counts` reports them apart as `followUp`.
 */
const FOLLOW_UP_STEPS: Partial<Record<string, string[]>> = {
  [QueueName.MetadataExtraction]: [JobName.AssetMetadataPostprocess],
  [QueueName.SmartSearch]: [JobName.SmartSearchPostprocess],
};
/**
 * FL-2427: search follow-ups (tags, landmarks) run on this server, photos usually on a connected computer. In one line
 * together, a follow-up backlog held every slot and the computer was given nothing. Matches the first column of
 * `job_claim_search`, so it must stay this exact expression, with literals. A number, not a boolean: PostgreSQL turns
 * `not (name = x)` into `name <> x`, which no longer matches the index.
 */
const SEARCH_SIDE = sql<number>`(case when name = ${sql.lit(JobName.SmartSearchPostprocess)} then 1 else 0 end)`;
/** Pages of the coordinator's hold reconciliation, one statement each. */
const HOLD_PAGE = 500;

/** Whether the run holds this stage: its jobs are inserted or retried held. */
const stageHeld = (runId: RawBuilder<unknown>, name: RawBuilder<unknown>) =>
  sql<boolean>`exists (select 1 from job_run r where r.id = ${runId} and r.selection->'holds' ? ${name})`;
/**
 * FL-1478: the `availableAt` of work for photos that just came in (an upload from a phone, a computer, an app or a
 * shared link). It sorts after work started by hand and before every backlog job, so a new upload's thumbnails do not
 * wait behind a library-wide queue. Arrivals stay in order among themselves by `createdAt`; the claim index is
 * unchanged. FL-1603: folder scans (`library`) and imports (`import`: Google Photos, Eagle) keep their origin for
 * Activity but queue as backlog, so a phone upload made during a two-million-photo import is not stuck behind it.
 */
const ARRIVAL = sql`'epoch'::timestamptz + interval '1 day'`;
const arrivalRun = (runId: RawBuilder<unknown>) =>
  sql<boolean>`exists (select 1 from job_run r where r.id = ${runId} and r.origin is not null
    and r.origin not in ('library', 'import'))`;
const availability = (
  runId: RawBuilder<unknown>,
  name: RawBuilder<unknown>,
  delayMs: number = 0,
  front = false,
  place: string | null = null,
) =>
  delayMs > 0
    ? sql`case when ${stageHeld(runId, name)} then ${HELD} else now() + ${delayMs} * interval '1 millisecond' end`
    : sql`case when ${stageHeld(runId, name)} then ${HELD} when ${front} or ${arrivalRun(runId)} then ${ARRIVAL}
        else least(coalesce(${place}::timestamptz, now()), now()) end`;
const intentAvailability = (intent: QueueIntent) =>
  intent.options?.startedByHand && !intent.options.delay
    ? sql`case when ${stageHeld(sql`${intent.runId ?? null}::uuid`, sql`${intent.name}::text`)} then ${HELD}
        else ${PRIORITY_BY_HAND} end`
    : availability(
        sql`${intent.runId ?? null}::uuid`,
        sql`${intent.name}::text`,
        intent.options?.delay ?? 0,
        intent.front === true,
        intent.place ?? null,
      );
/**
 * FL-1479: a wait (a retry, a busy server) replaces `availableAt`, which is also the job's place in line. A job from
 * the front of the line (started by hand, or an arrival) keeps that place in `resumeAt` while it waits, and the next
 * claim after the wait puts it back (`claim`). Without it the job came back behind the whole backlog.
 */
const KEEP_PLACE = sql`case when "availableAt" <= ${ARRIVAL} then "availableAt" end`;

type WakeState = { timer?: NodeJS.Timeout; inFlight: boolean; again: boolean };
/** One wake state per database pool: stores built per call on the same pool share it. */
const wakeStates = new WeakMap<Kysely<DB>, WakeState>();

/**
 * Tells the claim loops new work may be ready. Never inside a caller's transaction: PostgreSQL serializes every
 * NOTIFY commit on one cluster-wide lock, so a job write that notified could fail its COMMIT on lock_timeout and
 * roll back. Instead at most one notification per pool per WAKE_DELAY_MS goes out on its own pooled connection,
 * after the caller's commit in practice, and a stalled one holds a single connection: wakes asked for meanwhile
 * collapse into one follow-up. A lost wake only costs latency; the five-second scan stays authoritative.
 */
const wakeClaimLoops = (db: Kysely<DB>) => {
  let state = wakeStates.get(db);
  if (!state) {
    state = { inFlight: false, again: false };
    wakeStates.set(db, state);
  }
  if (state.timer) {
    return;
  }
  if (state.inFlight) {
    state.again = true;
    return;
  }
  const current = state;
  current.timer = setTimeout(() => {
    current.timer = undefined;
    current.inFlight = true;
    void sql`select pg_notify(${QUEUE_CHANNEL}, '')`
      .execute(db)
      .catch(() => {})
      .finally(() => {
        current.inFlight = false;
        if (current.again) {
          current.again = false;
          wakeClaimLoops(db);
        }
      });
  }, WAKE_DELAY_MS);
  current.timer.unref();
};

/**
 * All methods own short transactions. No connection escapes to a handler or an enumerator.
 * Bind serialized JSON as text before casting: postgres.js otherwise JSON-encodes it a second time.
 */

export class SqlQueueStore {
  constructor(readonly db: Kysely<DB>) {}

  private wake() {
    wakeClaimLoops(this.db);
  }

  async initialize(queues: string[], workerId?: string) {
    // Preserve the Manager discriminator before recovery can lose the detailed marker.
    await sql`update job_run set selection=selection || '{"managerSetupRequired":true}'::jsonb
      where kind in ('immich-import-derived','library-import-derived')
        and selection ? 'managerSetup' and not selection ? 'managerSetupRequired'`.execute(this.db);
    for (const name of queues) {
      await sql`insert into job_queue(name) values (${name}) on conflict do nothing`.execute(this.db);
    }
    if (workerId) {
      // A start-up retried after a lost reply finds its own row: it must not fail on it for ever.
      await sql`insert into job_worker(id) values (${workerId}::uuid) on conflict (id) do nothing`.execute(this.db);
    }
  }

  /**
   * Inserts only; no queue row is locked (FL-1265). Returns how many intents this call took on: new or re-armed jobs,
   * and latest requests recorded on or moved into a live job (those belong to the intent's run). `liveRunId` is
   * a run kept open by the caller's own live job (its claim, or a run this transaction creates).
   */
  async enqueue(intents: QueueIntent[], db: Executor = this.db, liveRunId?: string | null): Promise<number> {
    let inserted = 0;
    for (let offset = 0; offset < intents.length; offset += QUEUE_BATCH) {
      const batch = intents.slice(offset, offset + QUEUE_BATCH);
      inserted += db.isTransaction
        ? await this.insertBatch(batch, db, liveRunId)
        : await db.transaction().execute((tx) => this.insertBatch(batch, tx, liveRunId));
    }
    return inserted;
  }

  private async insertBatch(intents: QueueIntent[], db: Executor, liveRunId?: string | null) {
    const queues = [...new Set(intents.map((intent) => intent.queue))].sort();
    await sql`insert into job_queue(name) select unnest(${queues}::text[]) on conflict do nothing`.execute(db);
    const runIds = [...new Set(intents.flatMap((intent) => (intent.runId ? [intent.runId] : [])))].sort();
    const reopened = runIds.filter((runId) => runId !== liveRunId);
    if (reopened.length > 0) {
      // New work reopens a finished run. Unconditional, so the row lock also orders this with `finishRuns`;
      // the caller's own live run cannot finish under it and is left unlocked.
      await sql`update job_run set "finishedAt" = null where id = any(${reopened}::uuid[])`.execute(db);
    }
    if (runIds.length > 0) {
      // A run's holds are read under its row, so a concurrent `setRunHolds` (`for update`) cannot be overwritten by an
      // older view, while `for key share` avoids blocking `for no key update` (`foldOpenRunsPage`, `finishRuns`, counts).
      await sql`select id from job_run where id = any(${runIds}::uuid[]) and selection ? 'holds' order by id for key share`.execute(
        db,
      );
    }
    const setAside = await this.setAsideIntents(intents, db);
    let inserted = 0;
    // Runs of direct inserts (unkeyed, or keyed without keepLastIfActive/run-stage rearm) go in as one statement;
    // a keyed job needing inspection flushes them first, so the order stays the same.
    let direct: Array<{ intent: QueueIntent; key: string | null }> = [];
    const flushDirect = async () => {
      inserted += await this.insertDirect(direct, db);
      direct = [];
    };
    for (const intent of intents) {
      if (setAside.has(intent)) continue;
      const key = intent.options?.deduplication?.id ?? intent.options?.jobId ?? null;
      if (!key || (!intent.options?.deduplication?.keepLastIfActive && !(intent.runId && intent.itemKey))) {
        direct.push({ intent, key });
        continue;
      }
      await flushDirect();
      const {
        rows: [existing],
      } = await sql<{
        id: string;
        name: string;
        data: Record<string, unknown>;
        state: QueueState;
        ownsProducerState: boolean;
      }>`select j.id, j.name, j.data, j.state,
          (j.data ? '_producerCheckpoints' or j.data ? '_selectionCursor') "ownsProducerState"
        from job j where j.queue = ${intent.queue} and j."dedupKey" = ${key}
        and j.state in ${LIVE} for update of j`.execute(db);
      if (existing) {
        if (intent.options?.deduplication?.keepLastIfActive) {
          // A pending seal covers every later publication for this asset; it keeps its original request.
          const sharedSealing =
            intent.name === JobName.LockedSeal &&
            existing.name === intent.name &&
            typeof intent.data.id === 'string' &&
            existing.data.id === intent.data.id &&
            !existing.ownsProducerState;
          if (existing.state === 'active' || existing.ownsProducerState) {
            // A running job, or a producer that may own a checkpoint, settles first; the latest request runs after it.
            await sql`update job set "latestPending" = ${JSON.stringify(intent)}::text::jsonb where id = ${existing.id}::uuid`.execute(
              db,
            );
            inserted++;
          } else if (!sharedSealing) {
            await sql`update job set data = ${JSON.stringify(intent.data)}::text::jsonb,
              "safeToRetry" = ${intent.safeToRetry}, sensitive = ${intent.sensitive}, "deadlineMs" = ${intent.deadlineMs},
              "runId" = ${intent.runId ?? null}::uuid, "itemKey" = ${intent.itemKey ?? null}, "rootItemKey" = ${intent.rootItemKey ?? null},
              "availableAt" = ${intentAvailability(intent)}
              where id = ${existing.id}::uuid`.execute(db);
            inserted++;
          }
        }
        continue;
      }
      const { rows } =
        await sql`insert into job(id, queue, name, data, "dedupKey", "externalId", "safeToRetry", sensitive,
        "deadlineMs", "availableAt", "runId", "itemKey", "rootItemKey", "parentId")
        values (${randomUUID()}::uuid, ${intent.queue}, ${intent.name}, ${JSON.stringify(intent.data)}::text::jsonb,
        ${key}, ${intent.options?.jobId ?? null}, ${intent.safeToRetry}, ${intent.sensitive}, ${intent.deadlineMs},
        ${intentAvailability(intent)}, ${intent.runId ?? null}::uuid,
        ${intent.itemKey ?? null}, ${intent.rootItemKey ?? null}, ${intent.parentId ?? null}::uuid)
        on conflict do nothing returning id`.execute(db);
      if (rows.length > 0 || (intent.runId && intent.itemKey && (await this.rearmRunStage(intent, key, db)))) {
        inserted++;
      }
    }
    await flushDirect();
    // Notifications only reduce latency; the independent five-second scan remains authoritative.
    this.wake();
    return inserted;
  }

  /**
   * Jobs that need no pre-insert inspection (`unkeyed`, or keyed without `keepLastIfActive`/run-stage re-arm),
   * inserted in one statement. Unkeyed rows whose run already holds a `job_run_stage` entry are skipped by
   * `on conflict do nothing` and re-armed one by one, matching single-row insertion.
   */
  private async insertDirect(entries: Array<{ intent: QueueIntent; key: string | null }>, db: Executor) {
    if (entries.length === 0) return 0;
    const ids = entries.map(() => randomUUID());
    const rows = entries.map(
      ({ intent, key }, index) => sql`(${ids[index]}::uuid, ${intent.queue}, ${intent.name},
        ${JSON.stringify(intent.data)}::text::jsonb, ${key}, ${intent.options?.jobId ?? null}, ${intent.safeToRetry}, ${intent.sensitive},
        ${intent.deadlineMs}, ${intentAvailability(intent)}, ${intent.runId ?? null}::uuid, ${intent.itemKey ?? null},
        ${intent.rootItemKey ?? null}, ${intent.parentId ?? null}::uuid)`,
    );
    const { rows: added } = await sql<{ id: string }>`insert into job(id, queue, name, data, "dedupKey", "externalId",
        "safeToRetry", sensitive, "deadlineMs", "availableAt", "runId", "itemKey", "rootItemKey", "parentId")
      values ${sql.join(rows)} on conflict do nothing returning id`.execute(db);
    const accepted = new Set(added.map(({ id }) => id));
    let inserted = accepted.size;
    for (const [index, { intent, key }] of entries.entries()) {
      if (
        !accepted.has(ids[index]) &&
        !key &&
        intent.runId &&
        intent.itemKey &&
        (await this.rearmRunStage(intent, null, db))
      ) {
        inserted++;
      }
    }
    return inserted;
  }

  /** The intents whose file and step are set aside, read in one round trip for the whole batch. */
  private async setAsideIntents(intents: QueueIntent[], db: Executor) {
    const checked = intents.filter(
      ({ name, data }) =>
        isProcessingFailureStep(name) &&
        typeof data.id === 'string' &&
        isUuid(data.id) &&
        data.includeSetAside !== true,
    );
    if (checked.length === 0) return new Set<QueueIntent>();
    const { rows } = await sql<{ id: string; name: string }>`select t.id, t.name
      from unnest(${checked.map(({ data }) => data.id as string)}::uuid[], ${checked.map(({ name }) => name)}::text[])
        as t(id, name)
      where ${processingIsSetAside(sql`t.id`, sql`t.name`, sql`false`)}`.execute(db);
    const found = new Set(rows.map(({ id, name }) => `${id}/${name}`));
    return new Set(checked.filter(({ name, data }) => found.has(`${(data.id as string).toLowerCase()}/${name}`)));
  }

  /**
   * The run already holds a job row for this item/stage (`job_run_stage`). A finished row is new work
   * again when it was cancelled, or when the same parent asks for it again (that parent was re-run):
   * reuse the row like `retryFailed`, so the request is not silently dropped. A different job asking
   * for the same finished stage still coalesces onto the old row, so a pipeline cannot loop.
   */
  private async rearmRunStage(intent: QueueIntent, key: string | null, db: Executor) {
    const { rows } = await sql`update job set state = 'pending', data = ${JSON.stringify(intent.data)}::text::jsonb,
      "dedupKey" = ${key}, "externalId" = ${intent.options?.jobId ?? null}, "safeToRetry" = ${intent.safeToRetry},
      sensitive = ${intent.sensitive}, "deadlineMs" = ${intent.deadlineMs}, "rootItemKey" = ${intent.rootItemKey ?? null},
      "parentId" = ${intent.parentId ?? null}::uuid, "availableAt" = ${intentAvailability(intent)},
      "retryBaseAttempt" = attempt, "finishedAt" = null, error = null, "cancelRequestedAt" = null, "cancelReason" = null,
      "workerId" = null, "latestPending" = null, "dependencyReason" = null
      where "runId" = ${intent.runId}::uuid and "itemKey" = ${intent.itemKey} and name = ${intent.name}
        and state in ('completed','failed','needs_attention','cancelled','blocked')
        -- A request without a parent (a direct enqueue) never matches (null = null is unknown): it re-arms
        -- only a cancelled row. Nothing ties it to one requester, so it coalesces like a loop would.
        and (state = 'cancelled' or "parentId" = ${intent.parentId ?? null}::uuid)
      returning id`.execute(db);
    return rows.length > 0;
  }

  /** A bare run header; its enumeration is open until `finishEnumeration`. */
  async createRun(kind: string, selection: Record<string, unknown>) {
    const id = randomUUID();
    await sql`insert into job_run(id, kind, selection) values (${id}::uuid, ${kind}, ${JSON.stringify(selection)}::text::jsonb)`.execute(
      this.db,
    );
    return id;
  }

  /**
   * Admit a run and its initial intents inside one caller-owned transaction. When every intent coalesced into work
   * already queued, the new run is dropped and the run doing that work is returned instead.
   */
  async admitRun(
    id: string,
    kind: string,
    selection: Record<string, unknown>,
    intents: QueueIntent[],
    tx: Transaction<DB>,
  ): Promise<{ runId: string; inserted: number }> {
    await sql`insert into job_run(id, kind, selection, "enumerationDone")
      values (${id}::uuid, ${kind}, ${JSON.stringify(selection)}::text::jsonb, true)`.execute(tx);
    const inserted = await this.enqueue(intents, tx, id);
    if (inserted > 0 || intents.length === 0) return { runId: id, inserted };
    const [first] = intents;
    const key = first.options?.deduplication?.id ?? first.options?.jobId ?? null;
    const {
      rows: [live],
    } = await sql<{ runId: string | null }>`select "runId" from job where queue = ${first.queue}
      and "dedupKey" = ${key} and state in ${LIVE} limit 1`.execute(tx);
    if (!live?.runId) return { runId: id, inserted };
    await sql`delete from job_run r where r.id = ${id}::uuid
      and not exists (select 1 from job where "runId" = r.id)`.execute(tx);
    return { runId: live.runId, inserted };
  }

  /**
   * One keyset page of a selection, inserted as jobs of `intent.runId` (FL-1265: no manifest). `last` is the page's
   * last selected id, or null once the selection is exhausted. Identical requests coalesce into live jobs.
   */
  async insertSelectionPage(
    intent: QueueIntent,
    selection: SelectQueryBuilder<any, any, { id: string }>,
    after: string | null,
    limit: number,
    tx: Transaction<DB>,
  ): Promise<{ inserted: number; last: string | null }> {
    if (!intent.runId) throw new Error('A selection page belongs to a run');
    await sql`insert into job_queue(name) values (${intent.queue}) on conflict do nothing`.execute(tx);
    await sql`select id from job_run where id = ${intent.runId}::uuid and selection ? 'holds' for key share`.execute(
      tx,
    );
    const kind = typeof intent.data.kind === 'string' ? intent.data.kind : 'all';
    // Same item identity as `JobRepository.intent` gives one queued item.
    const itemKey =
      intent.name === JobName.SmartAlbumReevaluate
        ? sql<string>`s.id::text || ${`/${intent.name}:`}::text || s.id::text || ${`:${kind}`}::text`
        : intent.name === JobName.FacialRecognition && intent.data.deferred
          ? sql<string>`s.id::text || '/deferred'`
          : sql<string>`s.id::text`;
    // FL-1430: the night's marker says who asked, not what: a person's same request coalesces with the night's
    const { [NIGHT_DATA_KEY]: _night, ...requestData } = intent.data;
    const dedupKey =
      intent.name === JobName.SmartAlbumReevaluate
        ? sql<string>`${`${intent.name}:`}::text || s.id::text || ${`:${kind}`}::text`
        : intent.name === JobName.VideoUnderstanding
          ? // FL-1044: the key `JobRepository` gives one video's read, so the night's read and a single one coalesce
            sql<string>`${`${intent.name}:`}::text || s.id::text`
          : // A row's own data (a pet run's id) is part of the request: a restarted run must not coalesce into the old one.
            sql<string>`${`sel:${intent.name}:`}::text || ${itemKey} || ${`:${createHash('sha1').update(canonicalJson(requestData)).digest('hex')}`}::text
            || coalesce(':' || md5((s."row"->'data')::text), '')`;
    const {
      rows: [page],
    } = await sql<{ selected: number; inserted: number; last: string | null }>`with page as materialized (
        select s.id, to_jsonb(s) "row" from (${selection}) s ${after === null ? sql`` : sql`where s.id > ${after}`}
        order by s.id limit ${limit}
      ), inserted as (
        insert into job(id, queue, name, data, "dedupKey", "safeToRetry", sensitive, "deadlineMs", "availableAt",
          "runId", "itemKey", "rootItemKey")
        select gen_random_uuid(), ${intent.queue}, ${intent.name},
          ${JSON.stringify(intent.data)}::text::jsonb || coalesce(s."row"->'data', '{}'::jsonb) || jsonb_build_object('id', s.id),
          ${dedupKey}, ${intent.safeToRetry}, ${intent.sensitive}, ${intent.deadlineMs},
          ${availability(sql`${intent.runId}::uuid`, sql`${intent.name}::text`)}, ${intent.runId}::uuid, ${itemKey},
          coalesce(s."row"->>'rootItemKey', s.id::text)
        from page s
        ${
          isProcessingFailureStep(intent.name)
            ? sql`where not ${processingIsSetAside(
                sql`case when pg_input_is_valid(s.id::text, 'uuid') then s.id::text::uuid end`,
                sql`${intent.name}`,
                sql`${intent.data.includeSetAside === true}::boolean`,
              )}`
            : sql``
        }
        order by s.id
        on conflict do nothing returning 1
      ) select (select count(*) from page)::int selected, (select count(*) from inserted)::int inserted,
        (select id::text from page order by id desc limit 1) last`.execute(tx);
    if (page.inserted > 0) {
      await sql`update job_run set "finishedAt" = null where id = ${intent.runId}::uuid`.execute(tx);
      this.wake();
    }
    return { inserted: page.inserted, last: page.selected < limit ? null : page.last };
  }

  /** A run finishes once its enumeration is done and no live job remains (`finishRuns`). */
  async finishEnumeration(runId: string, db: Executor = this.db) {
    await sql`update job_run set "enumerationDone" = true where id = ${runId}::uuid`.execute(db);
  }

  /**
   * FL-1265 claim: one short transaction per queue. No hold predicate: held jobs wait at `availableAt = 'infinity'`,
   * the end of the claim index, and are never read.
   */
  async claim(queue: string, workerId: string, maxClaims = QUEUE_BATCH): Promise<QueueClaim[]> {
    if (!Number.isSafeInteger(maxClaims) || maxClaims <= 0) return [];
    // The partial index keeps this empty probe independent of the remaining media backlog.
    const { rows: cancelled } = await sql<{ id: string }>`select id from job where queue = ${queue}
      and state in ('pending','waiting') and "cancelRequestedAt" is not null
      and "cancelReason" is distinct from 'deadline' order by "createdAt", id limit ${QUEUE_BATCH}`.execute(this.db);
    for (const { id } of cancelled) {
      await this.fail({ id, queue, token: null }, 'Job cancellation requested', undefined, {
        queuedCancellation: true,
      });
    }
    return this.db.transaction().execute(async (tx) => {
      const {
        rows: [config],
      } = await sql<{ paused: boolean; concurrency: number; closed: boolean }>`
        select paused, concurrency, coalesce("closedUntil" > now(), false) closed from job_queue
        where name = ${queue} for no key update skip locked`.execute(tx);
      if (!config) {
        return [];
      }
      // FL-1479: jobs whose wait is over go back to their place at the front of the line.
      // Bounded and `skip locked` so a contended or large burst of resuming rows cannot stall `claim`.
      await sql`with due as (
          select id from job
          where queue = ${queue} and state in ('pending','waiting') and "resumeAt" is not null
            and "availableAt" <= now() and "availableAt" > "resumeAt"
          order by "resumeAt", id limit ${QUEUE_BATCH} for update skip locked
        )
        update job j set "availableAt" = j."resumeAt", "resumeAt" = null
        from due where j.id = due.id`.execute(tx);
      // Started by hand via Start now / Run on one item: claimed first, even while the task is paused, closed or full.
      const { claims: byHand } = await this.claimPending(
        tx,
        queue,
        workerId,
        Math.min(QUEUE_BATCH, maxClaims),
        'startNow',
      );
      if (config.paused || byHand.length >= maxClaims) {
        return byHand;
      }
      const {
        rows: [{ active }],
      } = await sql<{ active: number }>`select count(*)::int active from job
        where queue = ${queue} and state = 'active'`.execute(tx);
      // The ones started by hand already count as active.
      const capacity = Math.min(QUEUE_BATCH - byHand.length, maxClaims - byHand.length, config.concurrency - active);
      if (capacity <= 0) {
        return byHand;
      }
      // Queued with `startedByHand` (e.g. saved video edits): skip quiet hours while honoring pause and concurrency.
      const mode = config.closed ? 'priorityByHand' : 'ready';
      if (mode === 'ready' && queue === QueueName.SmartSearch) {
        return [...byHand, ...(await this.claimSearch(tx, workerId, capacity))];
      }
      const { claims } = await this.claimPending(tx, queue, workerId, capacity, mode);
      return [...byHand, ...claims];
    });
  }

  /**
   * FL-2427: photos first, with one slot kept for follow-ups so neither backlog stops the other. Follow-ups take
   * every slot no photo is ready for (the computer that encodes them is away).
   * ponytail: when only one job may run at all there is no slot to keep, so follow-ups wait until no photo is ready.
   */
  private async claimSearch(tx: Transaction<DB>, workerId: string, capacity: number) {
    const queue = QueueName.SmartSearch;
    const {
      rows: [running],
    } = await sql<{ photos: boolean; followUps: boolean }>`select
      exists (select 1 from job where queue = ${queue} and state = 'active' and ${SEARCH_SIDE} = 0) photos,
      exists (select 1 from job where queue = ${queue} and state = 'active' and ${SEARCH_SIDE} = 1) "followUps"`.execute(
      tx,
    );
    // A lone free slot is kept only while photos hold others: it may be all the shared capacity ever leaves here.
    const kept = !running.followUps && (running.photos || capacity > 1) ? 1 : 0;
    const photos = await this.claimPending(tx, queue, workerId, capacity - kept, 'searchPhotos');
    // Photos may be ready behind a page of set-aside ones: their slots wait for the next pass.
    const forFollowUps = photos.unread ? kept : capacity - photos.claims.length;
    const followUps = await this.claimPending(tx, queue, workerId, forFollowUps, 'searchFollowUps');
    const left = capacity - photos.claims.length - followUps.claims.length;
    // The kept slot goes to a photo when no follow-up is ready.
    const more = left > 0 && kept > 0 ? await this.claimPending(tx, queue, workerId, left, 'searchPhotos') : undefined;
    return [...photos.claims, ...followUps.claims, ...(more?.claims ?? [])];
  }

  /**
   * Claims up to `limit` jobs of one queue in claim order; `mode` selects explicit `startNow` overrides,
   * quiet-hours-bypassing `priorityByHand` jobs, all ready jobs, or one side of the search queue. The page is made
   * active and audited before any claim reaches an executor. `unread`: the page was full and held set-aside jobs, so
   * fewer than `limit` claims does not mean that nothing else is ready.
   */
  private async claimPending(
    tx: Transaction<DB>,
    queue: string,
    workerId: string,
    limit: number,
    mode: 'startNow' | 'priorityByHand' | 'ready' | 'searchPhotos' | 'searchFollowUps',
  ): Promise<{ claims: QueueClaim[]; unread: boolean }> {
    if (limit <= 0) {
      return { claims: [], unread: false };
    }
    const availableFilter =
      mode === 'startNow'
        ? sql`"availableAt" = ${STARTED_BY_HAND}`
        : mode === 'priorityByHand'
          ? sql`"availableAt" = ${PRIORITY_BY_HAND}`
          : sql`"availableAt" <= now()`;
    // The literal queue and the literal side let `job_claim_search` answer in claim order, however long the other side.
    const sideFilter =
      mode === 'searchPhotos' || mode === 'searchFollowUps'
        ? sql`and queue = ${sql.lit(QueueName.SmartSearch)}
          and ${SEARCH_SIDE} = ${sql.lit(mode === 'searchPhotos' ? 0 : 1)}`
        : sql``;
    const { rows: picked } = await sql<QueueClaim & { state: string }>`
      with candidates as materialized (
        select j.id, (${queuedProcessingIsSetAside}) as "setAside" from job j
        where queue = ${queue} and state in ('pending','waiting')
          and ${availableFilter} ${sideFilter}
          and ("cancelRequestedAt" is null or "cancelReason" = 'deadline')
          and ("parentId" is null or exists (select 1 from job p where p.id = j."parentId" and p.state = 'completed'))
        order by "availableAt", "createdAt", id limit ${limit} for update skip locked
      )
      update job j set state = case when c."setAside" then 'blocked' else 'active' end,
        token = case when not c."setAside" then gen_random_uuid() end,
        "workerId" = case when not c."setAside" then ${workerId}::uuid end,
        attempt = case when c."setAside" then attempt else attempt + 1 end,
        "startedAt" = case when c."setAside" then j."startedAt" else now() end,
        "progressAt" = now(), "progressUnits" = 0,
        "finishedAt" = case when c."setAside" then now() end,
        error = case when c."setAside" then 'Processing set aside' end,
        "leaseExpiresAt" = case when not c."setAside" then now() + ${QUEUE_TIMING.lease} * interval '1 millisecond' end,
        "cancelRequestedAt" = null, "cancelReason" = null, "dependencyReason" = null
      from candidates c where j.id = c.id
      returning j.id, queue, name, data, token, "workerId", attempt, "runId", "itemKey",
        "rootItemKey", "deadlineMs", "startedAt", "safeToRetry", state
    `.execute(tx);
    await this.settleDependencies(
      tx,
      picked.filter(({ state }) => state === 'blocked').map(({ id }) => id),
    );
    const rows = picked.filter(({ state }) => state === 'active').map(({ state: _, ...claim }) => claim);
    if (rows.length > 0) {
      await sql`insert into job_attempt("jobId", attempt, token, "workerId")
          select id, attempt, token, "workerId" from job where id = any(${rows.map((claim) => claim.id)}::uuid[])`.execute(
        tx,
      );
    }
    return { claims: rows, unread: picked.length === limit && rows.length < limit };
  }

  /**
   * Start now (approved design, 2026-11-04): one pending job goes straight to the front and is claimed at the next
   * pass, even while its task is paused, closed or running as many as it may. Its dependencies and holds still
   * apply. False when the job is not waiting to run in this queue.
   */
  async startNow(queue: string, jobId: string): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`update job j set "availableAt" = ${STARTED_BY_HAND}, "resumeAt" = null
      where id = ${jobId}::uuid and queue = ${queue} and state in ('pending','waiting') and "availableAt" <> ${HELD}
        and ("cancelRequestedAt" is null or "cancelReason" = 'deadline')
        and ("parentId" is null or exists (select 1 from job p where p.id = j."parentId" and p.state = 'completed'))
      returning id`.execute(this.db);
    if (rows.length > 0) {
      this.wake();
    }
    this.forgetRunReads();
    return rows.length > 0;
  }

  async heartbeat(workerId: string, claims: Array<{ id: string; token: string }>) {
    await this.db.transaction().execute(async (tx) => {
      // Ephemeral lease renewals recover automatically on restart; skip WAL fsync stall per heartbeat.
      await sql`set local synchronous_commit = off`.execute(tx);
      await sql`update job_worker set "heartbeatAt" = now() where id = ${workerId}::uuid`.execute(tx);
      if (claims.length === 0) {
        return;
      }
      // A publication fence must not delay other leases; retry its locked claim on the next heartbeat.
      await sql`with renewable as materialized (
        select j.id from job j
        join jsonb_to_recordset(${JSON.stringify(claims)}::text::jsonb) as owned(id uuid, token uuid)
          on j.id = owned.id and j.token = owned.token
        where j.state = 'active' and j."workerId" = ${workerId}::uuid
          and j."leaseExpiresAt" > clock_timestamp()
        for no key update of j skip locked
      ) update job j set "leaseExpiresAt" = now() + ${QUEUE_TIMING.lease} * interval '1 millisecond'
        from renewable where j.id = renewable.id and j."leaseExpiresAt" > clock_timestamp()`.execute(tx);
    });
  }

  async progress(claim: QueueClaim, units: number) {
    if (!Number.isSafeInteger(units) || units < 0) {
      return;
    }
    // Skip a row its completion holds, like heartbeat and deadlines (FL-1590): waiting out the lock timeout here
    // would throw out of the coordinator's dispatch tick, and the completion settles the job anyway.
    await sql`update job set "progressAt" = now(), "progressUnits" = ${units}
      where id = (select id from job where id = ${claim.id}::uuid and token = ${claim.token}::uuid and state = 'active'
        and "leaseExpiresAt" > clock_timestamp() and "progressUnits" < ${units} for no key update skip locked)`.execute(
      this.db,
    );
  }

  /**
   * Adoption callback and follow-up intents share the token-fenced commit. No I/O here. FL-1265: it locks only its own
   * job row, then domain rows; completions run side by side (the caller retries a lost deadlock).
   */
  async complete(claim: QueueClaim, followups: QueueIntent[], adopt?: (tx: Transaction<DB>) => Promise<void>) {
    return this.db.transaction().execute(async (tx) => {
      const {
        rows: [job],
      } = await sql<{ latestPending: QueueIntent | null }>`
        select "latestPending" from job where id = ${claim.id}::uuid and token = ${claim.token}::uuid
        and state = 'active' and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null for update`.execute(
        tx,
      );
      if (!job) {
        return false;
      }
      await adopt?.(tx);
      const { rows: accepted } =
        await sql`update job set state = 'completed', "finishedAt" = clock_timestamp(), token = null,
        "leaseExpiresAt" = null, "latestPending" = null, "dependencyReason" = null,
        data = case when sensitive then '{}'::jsonb else data end
        where id = ${claim.id}::uuid and token = ${claim.token}::uuid and "leaseExpiresAt" > clock_timestamp()
        and "cancelRequestedAt" is null returning id`.execute(tx);
      if (accepted.length === 0) {
        throw new Error('Publication lease expired before commit');
      }
      await sql`update job_attempt set outcome = 'completed', "finishedAt" = now() where token = ${claim.token}::uuid`.execute(
        tx,
      );
      // FL-2080: a step that goes on in a job of its own (a photo's HDR copies) has not succeeded yet. Its failures
      // are kept, or one that always fails there would never reach the third failure that sets it aside.
      if (followups.every(({ name, data }) => name !== claim.name || data.id !== claim.data.id)) {
        await clearProcessingFailure(tx, claim.name, claim.data.id);
      }
      if (!queueExecution.getStore()?.skipped && isRepeatingJob(claim)) {
        await this.clearRepeatedFailures(claim.queue, claim.name, claim.id, tx);
      }
      await this.enqueueFollowups(claim, followups, tx);
      await this.scheduleLatest(claim.id, job.latestPending, tx);
      return true;
    });
  }

  /**
   * FL-2109: system work that runs again and again (a check-in, a nightly cleanup) makes its earlier failures history
   * once it succeeds: they are cancelled, so nothing counts them as needing attention and retention removes them
   * (it never removes `needs_attention`). With `doneId`, only jobs that asked for the same thing and had failed
   * before that job last started (a retry runs the oldest one again, so its own age says nothing).
   */
  async clearRepeatedFailures(queue: string, name: string, doneId?: string, db: Executor = this.db) {
    // what was asked for: not who asked, and an option that is off is the same as one left out
    const asked = (data: RawBuilder<unknown>) =>
      sql`(select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from jsonb_each(${data})
        where value <> 'false'::jsonb and key <> all(${[...BOOKKEEPING_KEYS, ...(WHO_ASKED_KEYS[name] ?? [])]}::text[]))`;
    const { rows } = await sql<{ runId: string | null }>`update job set state = 'cancelled'
      where id in (select old.id from job old ${
        doneId ? sql`join job done on done.id = ${doneId}::uuid` : sql``
      } where old.queue = ${queue} and old.name = ${name} and old.state in ('failed','needs_attention')
        and not old.data ? 'operationId'
        ${
          doneId
            ? sql`and old.id <> done.id and not old.sensitive
              and coalesce(old."finishedAt", old."createdAt") <= (select max(a."startedAt") from job_attempt a
                where a."jobId" = done.id)
              and old.data->>'id' is not distinct from done.data->>'id'
              and ${asked(sql`old.data`)} = ${asked(sql`done.data`)}`
            : sql``
        } for update of old skip locked)
      returning "runId"`.execute(db);
    const runIds = [...new Set(rows.flatMap(({ runId }) => (runId ? [runId] : [])))];
    if (runIds.length > 0) await markRunCountsStale(db, runIds);
    return rows.length;
  }

  /** A follow-up without a run of its own joins the claim's run and root (`JobRepository.intent` already does). */
  async enqueueFollowups(
    claim: Pick<QueueClaim, 'id' | 'runId' | 'itemKey' | 'rootItemKey'>,
    followups: QueueIntent[],
    tx: Executor,
  ) {
    const inherited = followups.map((intent) =>
      intent.runId || !claim.runId
        ? intent
        : {
            ...intent,
            runId: claim.runId,
            rootItemKey: intent.rootItemKey ?? claim.rootItemKey ?? null,
            itemKey:
              intent.itemKey ??
              String(
                intent.data.id ??
                  intent.data.assetId ??
                  createHash('sha256').update(JSON.stringify(intent.data)).digest('hex'),
              ),
          },
    );
    // FL-1479: the next steps of work from the front of the line (started by hand, or an arrival) run ahead of the
    // backlog too. Not as started by hand: only the job a person started skips a pause or a full task.
    // A backlog job's next step in its own queue takes the job's place instead of queueing behind everything that
    // came in meanwhile. A folder scan's sidecar step queues every extraction before the first one ends, so the
    // step after extraction (the one that leads to thumbnails) otherwise waited for the whole library's metadata.
    const {
      rows: [parent],
    } =
      inherited.length > 0
        ? await sql<{ front: boolean; queue: string; place: string }>`select "availableAt" <= ${ARRIVAL} front,
            queue, "availableAt"::text place from job where id = ${claim.id}::uuid`.execute(tx)
        : { rows: [] };
    await this.enqueue(
      parent
        ? inherited.map((intent) =>
            parent.front
              ? { ...intent, front: true }
              : intent.queue === parent.queue
                ? { ...intent, place: parent.place }
                : intent,
          )
        : inherited,
      tx,
      claim.runId,
    );
  }

  /**
   * FL-721: runs these deferred jobs now instead of at the end of their wait, when they still wait for
   * the reason they were deferred for (a key that has just been loaded). Returns how many it woke.
   */
  async wakeDeferred(ids: string[], reason: JobDependencyReason) {
    if (ids.length === 0) return 0;
    const { rows } = await sql`update job set "availableAt" = now()
      where id = any(${ids}::uuid[]) and state = 'pending' and "dependencyReason" = ${reason}
        and "availableAt" > now() and "availableAt" <> ${HELD} returning id`.execute(this.db);
    // claim loops run them now, not at their next scan
    if (rows.length > 0) this.wake();
    return rows.length;
  }

  /** Wakes bounded batches of pending jobs deferred for `reason`, optionally scoped to `queues`. */
  async wakeDeferredByReason(
    reason: JobDependencyReason,
    queues?: readonly QueueName[],
    limit = 5000,
  ): Promise<number> {
    const queueList = queues && queues.length > 0 ? [...queues] : null;
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM job
      WHERE state = 'pending'
        AND "dependencyReason" = ${reason}
        AND "availableAt" > now()
        AND "availableAt" <> ${HELD}
        AND (${queueList}::text[] IS NULL OR queue = ANY(${queueList}::text[]))
      ORDER BY "availableAt" ASC
      LIMIT ${limit}
    `.execute(this.db);
    if (rows.length === 0) return 0;
    return this.wakeDeferred(
      rows.map((row) => row.id),
      reason,
    );
  }

  /** A dependency refusal is not an execution failure. Keep the item and audit, refund its retry credit. */
  async defer(claim: QueueClaim, reason: JobDependencyReason) {
    return this.db.transaction().execute(async (tx) => {
      const { rows } = await sql`update job set state = 'pending', token = null, "leaseExpiresAt" = null,
        "workerId" = null, "cancelRequestedAt" = null, "cancelReason" = null, "finishedAt" = null, error = null,
        "retryBaseAttempt" = "retryBaseAttempt" + 1, "dependencyReason" = ${reason},
        "availableAt" = case when ${stageHeld(sql`job."runId"`, sql`job.name`)} then ${HELD}
          else clock_timestamp() + ${deferralDelay(reason)} end, "resumeAt" = ${KEEP_PLACE}
        where id = ${claim.id}::uuid and token = ${claim.token}::uuid and state = 'active'
          and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null returning id`.execute(tx);
      if (rows.length === 0) return false;
      await sql`update job_attempt set outcome = 'deferred', "finishedAt" = clock_timestamp(), error = ${reason}
        where token = ${claim.token}::uuid`.execute(tx);
      // FL-1502: a refusal that lasts (budget, consent, a destination that stays away) defers the same job
      // every few minutes with no cap, and each wait left an attempt row and its stop proof behind. Only
      // the latest wait is kept: it carries the reason and the proof that the job is not running.
      await sql`delete from system_metadata where key in (
        select 'frameleaf-attempt-evidence:' || a.token::text from job_attempt a
        where a."jobId" = ${claim.id}::uuid and a.outcome = 'deferred' and a.token <> ${claim.token}::uuid)`.execute(
        tx,
      );
      await sql`delete from job_attempt where "jobId" = ${claim.id}::uuid and outcome = 'deferred'
        and token <> ${claim.token}::uuid`.execute(tx);
      return true;
    });
  }

  async fail(
    claim: Pick<QueueClaim, 'id' | 'queue'> & { token: string | null },
    reason: string,
    diagnostic?: (tx: Transaction<DB>) => Promise<void>,
    options: {
      expiredRecovery?: boolean;
      stopRequestedOnly?: boolean;
      queuedCancellation?: boolean;
      interrupted?: boolean;
      settlements?: QueueExecution['failureSettlements'];
    } = {},
  ) {
    return this.db.transaction().execute(async (tx) => {
      const owned = options.queuedCancellation
        ? sql`queue = ${claim.queue} and state in ('pending','waiting') and token is null and "cancelRequestedAt" is not null
              and "cancelReason" is distinct from 'deadline'`
        : sql`token = ${claim.token}::uuid and state = 'active'
              and (${!options.expiredRecovery} or "leaseExpiresAt" <= clock_timestamp() or ${workerStopped})`;
      // Unknown/legacy causes are explicit requests: ambiguity must never authorize a replay.
      const {
        rows: [job],
      } = await sql<{
        stopped: boolean;
        graceElapsed: boolean;
        stopRequested: boolean;
        cancelled: boolean;
        safeToRetry: boolean;
        retryAvailable: boolean;
        operationId: string | null;
        name: string;
        assetId: string | null;
        includeSetAside: boolean;
      }>`select j.name, j.data->>'id' as "assetId",
          coalesce(j.data->'includeSetAside' = 'true'::jsonb, false) as "includeSetAside", data->>'operationId' "operationId", "safeToRetry", attempt < "retryBaseAttempt" + 2 "retryAvailable",
          "leaseExpiresAt" <= clock_timestamp() - interval '30 seconds' "graceElapsed",
          "cancelRequestedAt" is not null "stopRequested",
          ("cancelRequestedAt" is not null and "cancelReason" is distinct from 'deadline') cancelled,
          ${
            options.queuedCancellation
              ? stoppedJobAttempts
              : sql`(exists (select 1 from system_metadata m
            where m.key = 'frameleaf-attempt-evidence:' || j.token::text
              and m.value->>'jobId' = j.id::text and m.value ? 'stoppedAt')
          or exists (select 1 from system_metadata m
            where m.key = 'frameleaf-worker-stopped:' || j."workerId"::text
              and m.value->>'workerId' = j."workerId"::text and m.value ? 'stoppedAt'))`
          } stopped
          from job j where id = ${claim.id}::uuid and ${owned} for update`.execute(tx);
      if (!job || (options.stopRequestedOnly && !job.stopRequested)) return false;
      // A domain retry may not outlive an unconfirmed executor. Leave this claim to recovery
      // when the handler's bounded proof write failed; terminal queue state alone is not proof.
      if (options.settlements?.length && !job.stopped) return false;
      let unconfirmedStop = false;
      if (options.expiredRecovery || job.stopRequested) {
        // Allow one sweep after expiry for the supervisor's bounded proof write. Cancellation
        // and expiry already fence publication; neither alone permits another executor.
        if (!job.stopped && !job.graceElapsed && !options.queuedCancellation) {
          await sql`update job set "cancelRequestedAt" = coalesce("cancelRequestedAt", clock_timestamp()),
            "cancelReason" = case when "cancelRequestedAt" is null then 'deadline' else "cancelReason" end,
            error = 'Waiting for confirmation that the executor has stopped'
            where id = ${claim.id}::uuid`.execute(tx);
          return false;
        }
        unconfirmedStop = !job.stopped;
      }
      // Audited repeatable work (thumbnails, ML, metadata) publishes only under its claim token, which this
      // update revokes, so a second run is safe even if the old executor never confirmed its stop (e.g. the
      // container was replaced mid-job). It keeps its normal retry budget. Cancelled, operation-owned and
      // unclassified work still waits for a person: its effects may not be repeatable.
      const unconfirmedAttention = unconfirmedStop && (job.cancelled || !job.safeToRetry || !!job.operationId);
      if (unconfirmedAttention) {
        reason = 'Executor stop could not be confirmed; review the worker before retrying';
      } else if (unconfirmedStop) {
        // Same budget as the state chosen below: another attempt is scheduled, or the job fails and waits for retry.
        reason = job.retryAvailable
          ? 'Interrupted before it finished (for example by a restart); it is retried automatically'
          : 'Interrupted before it finished (for example by a restart) and out of automatic retries; retry failed jobs to run it again';
      }
      const operationId =
        options.expiredRecovery || (options.queuedCancellation && unconfirmedStop) ? job.operationId : null;
      if (job.cancelled && !unconfirmedStop) reason = 'Job cancellation requested';
      if (diagnostic && !job.stopRequested) {
        const { rows } = await sql`select id from job where id = ${claim.id}::uuid and token = ${claim.token}::uuid
          and state = 'active' and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null for update`.execute(
          tx,
        );
        if (rows.length === 0) return false;
        await diagnostic(tx);
        const { rows: valid } =
          await sql`select id from job where id = ${claim.id}::uuid and token = ${claim.token}::uuid
          and state = 'active' and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null`.execute(tx);
        if (valid.length === 0) throw new Error('Diagnostic publication lost its claim');
      }
      const setAside =
        !job.cancelled &&
        !options.interrupted &&
        (await recordProcessingFailure(
          tx,
          job,
          reason,
          options.expiredRecovery ? 'crashed' : job.stopRequested ? 'timed-out' : undefined,
        ));
      // Whether this failure ends the job; otherwise it is tried once more after a short wait.
      const settled = sql`${unconfirmedAttention} or ${job.cancelled} or ${setAside} or not "safeToRetry" or attempt >= "retryBaseAttempt" + 2`;
      const { rows } = await sql<{ id: string; state: QueueState; latestPending: QueueIntent | null }>`update job set
        state = case when ${unconfirmedAttention} then 'needs_attention' when ${job.cancelled} then 'cancelled'
          when not "safeToRetry" then 'needs_attention' when ${setAside} then 'failed' when attempt < "retryBaseAttempt" + 2 then 'pending' else 'failed' end,
        "availableAt" = case when ${stageHeld(sql`job."runId"`, sql`job.name`)} then ${HELD} else now() + interval '30 seconds' end,
        "dependencyReason" = null, token = null, "leaseExpiresAt" = null,
        "finishedAt" = case when ${settled} then now() else null end,
        "resumeAt" = case when not (${settled}) then ${KEEP_PLACE} end,
        error = case when sensitive then 'Job failed; sensitive details omitted' else ${reason.slice(0, 500)} end,
        data = case when sensitive then '{}'::jsonb else data end
        where id = ${claim.id}::uuid and ${owned}
        returning id, state, "latestPending"`.execute(tx);
      if (rows.length === 0) {
        return false;
      }
      await sql`update job_attempt set outcome = ${rows[0].state}, "finishedAt" = now(),
        error = (select error from job where id = ${claim.id}::uuid) where "jobId" = ${claim.id}::uuid
          and ${options.queuedCancellation ? sql`"finishedAt" is null` : sql`token = ${claim.token}::uuid`}`.execute(
        tx,
      );
      for (const settle of options.settlements ?? []) await settle(tx, reason, job.cancelled);
      if (operationId) {
        if (unconfirmedStop) {
          // The media-operation dispatcher must not acquire a second retry budget or replay
          // an executor whose stop is unknown after this queue claim is fenced.
          await sql`update media_operation set status = 'failed', "finishedAt" = now(),
            "claimToken" = null, "claimExpiresAt" = null, "claimedBy" = null,
            "errorCode" = 'executor_stop_unconfirmed', error = ${reason},
            result = coalesce(result, '{}'::jsonb) || '{"status":"needs_attention"}'::jsonb
            where id::text = ${operationId} and "claimedBy" = 'job-queue' and "claimToken" is not null`.execute(tx);
        } else {
          await sql`update media_operation set "claimExpiresAt" = now()
            where id::text = ${operationId} and "claimedBy" = 'job-queue' and "claimToken" is not null`.execute(tx);
        }
      }
      if (rows[0].state !== 'pending') {
        const terminalParents = [claim.id];
        await sql`update job set "latestPending" = null where id = ${claim.id}::uuid`.execute(tx);
        // Work held for attention never replays its deferred request. Repeatable work that ran out of retries
        // on an unconfirmed stop schedules it like any other failure: publication is fenced by the revoked
        // claim token, and scheduleLatest still holds an unsafe request for attention.
        if (!unconfirmedAttention && !setAside) {
          terminalParents.push(...(await this.scheduleLatest(claim.id, rows[0].latestPending, tx, false)));
        }
        await this.settleDependencies(tx, terminalParents);
      }
      return true;
    });
  }

  /** Runs the request that arrived while this job ran. Returns the ids of requests it had to stop for attention. */
  private async scheduleLatest(
    previousId: string,
    latest: QueueIntent | null,
    tx: Executor,
    predecessorSucceeded = true,
  ) {
    if (!latest) {
      return [];
    }
    // A repeated item/stage in one run retains its row and monotonic attempt audit.
    const { rows } = await sql`update job set state = 'pending', data = ${JSON.stringify(latest.data)}::text::jsonb,
      "rootItemKey" = ${latest.rootItemKey ?? null}, "safeToRetry" = ${latest.safeToRetry}, sensitive = ${latest.sensitive}, "deadlineMs" = ${latest.deadlineMs},
      "availableAt" = ${intentAvailability(latest)},
      "retryBaseAttempt" = attempt, "finishedAt" = null, "cancelRequestedAt" = null, "cancelReason" = null, error = null,
      "workerId" = null, "latestPending" = null
      where id = ${previousId}::uuid and "runId" = ${latest.runId ?? null}::uuid
      and "itemKey" = ${latest.itemKey ?? null} and name = ${latest.name} returning id`.execute(tx);
    if (rows.length > 0) {
      await sql`update job_run set "finishedAt" = null where id = ${latest.runId ?? null}::uuid`.execute(tx);
    } else {
      // A fresh safe request is not a dependency on the predecessor's success.
      await this.enqueue([{ ...latest, parentId: latest.parentId === previousId ? undefined : latest.parentId }], tx);
    }
    if (predecessorSucceeded || latest.safeToRetry) {
      return [];
    }
    // An ambiguous external effect cannot be replayed via the latest-request back door.
    const key = latest.options?.deduplication?.id ?? latest.options?.jobId;
    const { rows: blocked } = await sql<{ id: string }>`update job set state = 'needs_attention', "finishedAt" = now(),
      error = 'Previous execution did not settle safely; review this request before rerunning',
      data = case when sensitive then '{}'::jsonb else data end
      where queue = ${latest.queue} and "dedupKey" = ${key ?? null} and state in ('pending','waiting') returning id`.execute(
      tx,
    );
    return blocked.map(({ id }) => id);
  }

  /** Only the coordinator observes persisted deadlines; no handler event-loop timer is trusted. */
  async deadlines(workerId: string) {
    // Rows already asked to stop are sent the cancel again without being rewritten (a new row version every tick).
    const { rows } = await sql<{ id: string; token: string; cancelRequestedAt: Date | null }>`
      with due as materialized (select id, token, "cancelRequestedAt" from job
        where state = 'active' and "workerId" = ${workerId}::uuid and (
        "cancelRequestedAt" is not null or "leaseExpiresAt" <= now() or
        ("progressUnits" = 0 and "startedAt" + "deadlineMs" * interval '1 millisecond' <= now()) or
        ("progressUnits" > 0 and "progressAt" + ${QUEUE_TIMING.noProgressDeadline} * interval '1 millisecond' <= now())
      -- FL-1590: a fenced batch holds its job row; skip it until a later poll rather than stall dispatch on the lock
      -- (the batch's own closing claim check sees any cancel).
      ) for update skip locked), marked as (
        update job j set "cancelRequestedAt" = now(), "cancelReason" = 'deadline'
        from due where j.id = due.id and due."cancelRequestedAt" is null
        returning j.id, j.token, j."cancelRequestedAt")
      select id, token, "cancelRequestedAt" from marked
      union all select id, token, "cancelRequestedAt" from due where "cancelRequestedAt" is not null
    `.execute(this.db);
    return rows;
  }

  async recoverExpired(): Promise<number> {
    const { rows } = await sql<QueueClaim>`select id, queue, token from job
      where state = 'active' and ("leaseExpiresAt" < now() or ${workerStopped})
      order by "leaseExpiresAt" limit ${QUEUE_BATCH}`.execute(this.db);
    // Each row on its own: the oldest expiry comes first every sweep, so one that cannot settle must not stop the rest.
    let failure: unknown;
    let recovered = 0;
    for (const claim of rows) {
      try {
        if (
          await this.fail(claim, 'Worker lease expired after confirmed executor stop', undefined, {
            expiredRecovery: true,
          })
        ) {
          recovered++;
        }
      } catch (error) {
        failure ??= error;
      }
    }
    await sql`update job_worker set state = 'lost'
      where "heartbeatAt" < now() - ${QUEUE_TIMING.lease} * interval '1 millisecond' and state <> 'lost'`.execute(
      this.db,
    );
    if (failure) throw failure;
    return recovered;
  }

  private async settleDependencies(tx: Executor, parentIds: string[]) {
    if (parentIds.length === 0) return;
    // Walk outward from this transaction's terminal parents, never all retained dependencies.
    await sql`with recursive blocked as (
      select c.id from job c join job p on p.id = c."parentId"
      where c."parentId" is not null and c."parentId" = any(${parentIds}::uuid[]) and c.state in ('pending','waiting')
        and p.state in ('failed','needs_attention','cancelled','blocked')
      union select c.id from job c join blocked b on c."parentId" = b.id
        where c."parentId" is not null and c.state in ('pending','waiting')
    ) update job set state = 'blocked', error = 'Dependency did not succeed', "finishedAt" = now()
      where id in (select id from blocked)`.execute(tx);
  }

  async setConcurrency(name: string, concurrency: number) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new Error('Queue concurrency must be a positive integer');
    }
    await sql`insert into job_queue(name, concurrency) values (${name}, ${concurrency})
      on conflict (name) do update set concurrency = excluded.concurrency`.execute(this.db);
  }

  async pause(name: string, paused: boolean) {
    await sql`insert into job_queue(name, paused) values (${name}, ${paused})
      on conflict (name) do update set paused = excluded.paused`.execute(this.db);
    if (!paused) this.wake();
    this.forgetRunReads();
  }

  async isPaused(name: string) {
    const { rows } = await sql<{ paused: boolean }>`select paused from job_queue where name = ${name}`.execute(this.db);
    return rows[0]?.paused ?? false;
  }

  /** The names of every paused queue, in one round trip. */
  async pausedQueues() {
    const { rows } = await sql<{ name: string }>`select name from job_queue where paused`.execute(this.db);
    return new Set(rows.map(({ name }) => name));
  }

  /** Scans that ended (also by domain recovery or cancellation, without a worker) may finish their runs. */
  async settleTerminalLibrarySources(): Promise<number> {
    const { rows } = await sql`update job_run r set "enumerationDone" = true where r.id in (
        select r.id from job_run r join media_operation o on o.id = r.id
        where r.kind = ${MediaOperationKind.LibraryScan} and not r."enumerationDone"
          and o.status in ('completed','failed','cancelled') limit ${QUEUE_BATCH})
      returning r.id`.execute(this.db);
    return rows.length;
  }

  /** FL-1265 quiet hours: nothing new is claimed from the queue until `closedUntil`; null opens it. */
  async setSchedule(name: string, closedUntil: Date | null) {
    await sql`insert into job_queue(name, "closedUntil") values (${name}, ${closedUntil})
      on conflict (name) do update set "closedUntil" = excluded."closedUntil"`.execute(this.db);
    if (!closedUntil) this.wake();
    this.forgetRunReads();
  }

  async getSchedule(name: string): Promise<Date | null> {
    const { rows } = await sql<{ closedUntil: Date | null }>`select "closedUntil" from job_queue
      where name = ${name} and "closedUntil" > now()`.execute(this.db);
    return rows[0]?.closedUntil ?? null;
  }

  async hold(name: string): Promise<{ isPaused: boolean; closedUntil: Date | null }> {
    const { rows } = await sql<{ isPaused: boolean; closedUntil: Date | null }>`select paused "isPaused",
      case when "closedUntil" > now() then "closedUntil" end "closedUntil"
      from job_queue where name = ${name}`.execute(this.db);
    return rows[0] ?? { isPaused: false, closedUntil: null };
  }

  /** With `ownerId`, only the jobs that work for that account (FL-71), counted in full however long the queue. */
  async counts(name: string, ownerId?: string) {
    const steps = FOLLOW_UP_STEPS[name];
    const {
      rows: [row],
    } = await sql<{
      active: number;
      completed: number;
      failed: number;
      delayed: number;
      waiting: number;
      paused: number;
      followUp?: number;
    }>`select ${steps ? sql`count(*) filter (where state in ('pending','waiting') and j.name = any(${steps}::text[]))::int "followUp",` : sql``}
      count(*) filter (where state = 'active')::int active,
      count(*) filter (where state = 'completed')::int completed,
      count(*) filter (where state in ('failed','needs_attention','blocked'))::int failed,
      count(*) filter (where state in ('pending','waiting') and "availableAt" > now() and "availableAt" <> ${HELD}
        and not j."operationPaused")::int delayed,
      count(*) filter (where state in ('pending','waiting') and "availableAt" <= now() and not q.paused
        and not coalesce(q."closedUntil" > now(), false) and not j."operationPaused")::int waiting,
      count(*) filter (where state in ('pending','waiting') and (j."operationPaused" or "availableAt" = ${HELD}
        or ("availableAt" <= now() and (q.paused or coalesce(q."closedUntil" > now(), false)))))::int paused
      from (${reportedQueueJobs(name)}) j join job_queue q on q.name = j.queue
      ${ownerId ? ownerJobs(ownerId) : sql``}`.execute(this.db);
    return row;
  }

  /**
   * `counts` for a page that polls every queue (the Jobs page): each count reads the queue's whole retained history
   * (an import's millions of finished jobs stay until its run ends), so a read over 250 ms is reused for ten times as
   * long as it took. Callers that decide something from the counts use `counts`.
   */
  private readonly displayedCountReads = costReusedRead((name: string) => this.counts(name), { minCostMs: 250 });

  countsForDisplay(name: string) {
    return this.displayedCountReads(name);
  }

  /**
   * FL-421: only the counts `AttentionService` needs across every queue: failed jobs on any queue, and
   * waiting/paused jobs on the queues passed in `pausedQueues`. Non-edit queues skip retained `completed`
   * and `active` history completely via `job_queue_state_idx` in one parallel round.
   */
  async attentionCounts(
    pausedQueues: readonly QueueName[] = [],
  ): Promise<Map<QueueName, { failed: number; paused: number }>> {
    const editQueues = [QueueName.Editor, QueueName.VideoConversion] as const;
    const pausedRegular = pausedQueues.filter(
      (name) => name !== QueueName.Editor && name !== QueueName.VideoConversion,
    );
    const [failedRows, pausedRows, editorCounts, videoCounts] = await Promise.all([
      sql<{ queue: string; failed: number }>`
        select queue, count(*)::int as failed
        from job
        where queue <> all(${editQueues}::text[])
          and state in ('failed', 'needs_attention', 'blocked')
        group by queue
      `.execute(this.db),
      pausedRegular.length > 0
        ? sql<{ queue: string; paused: number }>`
            select queue, count(*)::int as paused
            from job
            where queue = any(${pausedRegular}::text[])
              and state in ('pending', 'waiting')
              and ("availableAt" <= now() or "availableAt" = ${HELD})
            group by queue
          `.execute(this.db)
        : Promise.resolve({ rows: [] as Array<{ queue: string; paused: number }> }),
      this.counts(QueueName.Editor),
      this.counts(QueueName.VideoConversion),
    ]);
    const result = new Map<QueueName, { failed: number; paused: number }>();
    const add = (queue: QueueName, patch: Partial<{ failed: number; paused: number }>) => {
      const current = result.get(queue) ?? { failed: 0, paused: 0 };
      result.set(queue, { failed: patch.failed ?? current.failed, paused: patch.paused ?? current.paused });
    };
    for (const row of failedRows.rows) {
      add(row.queue as QueueName, { failed: row.failed });
    }
    for (const row of pausedRows.rows) {
      add(row.queue as QueueName, { paused: row.paused });
    }
    add(QueueName.Editor, { failed: editorCounts.failed, paused: editorCounts.waiting + editorCounts.paused });
    add(QueueName.VideoConversion, { failed: videoCounts.failed, paused: videoCounts.waiting + videoCounts.paused });
    return result;
  }

  /**
   * FL-1480: whether a job the overnight run queued on this queue is not finished: one carrying that night's mark,
   * or one of a run the night opened. Held jobs wait for someone else and are left out, and so do jobs waiting for a
   * computer to do AI work: new photos can keep those busy for days (FL-2543).
   */
  async nightHasLiveWork(queue: string, startedAt: string) {
    const { rows } = await sql`select 1 from job j where queue = ${queue} and state in ${LIVE}
      and "availableAt" <> ${HELD}
      and (state = 'active' or "dependencyReason" is null
        or "dependencyReason" not in ('destination-capacity', 'destination-unavailable'))
      and (j.data->${NIGHT_DATA_KEY}::text->>'startedAt' = ${startedAt}
        or exists (select 1 from job_run r where r.id = j."runId"
          and r.selection->'night'->>'startedAt' = ${startedAt})) limit 1`.execute(this.db);
    return rows.length > 0;
  }

  async hasDedup(queue: string, key: string) {
    const { rows } = await sql`select 1 from job where queue = ${queue} and "dedupKey" = ${key}
      and state in ${LIVE} limit 1`.execute(this.db);
    return rows.length > 0;
  }

  private unfinished(queue: string, includeHeld: boolean) {
    // Individual edit retries can be delayed or paused before their next physical job exists.
    // Probe indexed operation kind/status, not retained failed queue history.
    const edits =
      queue === QueueName.Editor
        ? [JobName.AssetEditThumbnailGeneration, JobName.AssetDevelopRender]
        : queue === QueueName.VideoConversion
          ? [JobName.AssetVideoEditGeneration]
          : [];
    const operations =
      edits.length > 0
        ? sql`or exists (select 1 from media_operation
            where kind='quick_edit' and status in ('queued','paused','preparing','rendering','validating','cancelling')
              and snapshot->>'executor'='job_queue' and snapshot->'job'->>'name'=any(${edits}::text[]))`
        : sql``;
    // Without held work: the earliest waiting job in claim order (`job_claim`) tells, one index row.
    const jobs = includeHeld
      ? sql`exists (select 1 from job where queue = ${queue} and state in ${LIVE})`
      : sql`(exists (select 1 from job where queue = ${queue} and state = 'active')
          or coalesce((select "availableAt" from job where queue = ${queue} and state in ('pending','waiting')
            order by "availableAt" limit 1) < ${HELD}, false))`;
    return sql<boolean>`(${jobs} ${operations})`;
  }

  /** Whether any job in this queue is active right now, avoiding a full history count scan. */
  async hasActiveWork(queue: string): Promise<boolean> {
    const {
      rows: [row],
    } = await sql<{ active: boolean }>`select exists (
      select 1 from job where queue = ${queue} and state = 'active'
    ) active`.execute(this.db);
    if (row.active || (queue !== QueueName.Editor && queue !== QueueName.VideoConversion)) {
      return row.active;
    }
    const edits =
      queue === QueueName.Editor
        ? [JobName.AssetEditThumbnailGeneration, JobName.AssetDevelopRender]
        : [JobName.AssetVideoEditGeneration];
    const {
      rows: [op],
    } = await sql<{ active: boolean }>`select exists (
      select 1 from media_operation
      where kind = 'quick_edit' and status in ('preparing','rendering','validating','cancelling')
        and snapshot->>'executor' = 'job_queue' and snapshot->'job'->>'name' = any(${edits}::text[])
    ) active`.execute(this.db);
    if (!op.active) {
      return false;
    }
    return (await this.counts(queue)).active > 0;
  }

  /** Paused work counts; held work counts only with `includeHeld`. */
  async hasUnfinishedWork(queue: string, includeHeld = true) {
    const {
      rows: [row],
    } = await sql<{ unfinished: boolean }>`select ${this.unfinished(queue, includeHeld)} unfinished`.execute(this.db);
    return row.unfinished;
  }

  /** Which of these queues have unfinished work, in one round trip. */
  async queuesWithUnfinishedWork(queues: readonly string[], includeHeld = true) {
    if (queues.length === 0) return [];
    const { rows } = await sql<{ queue: string }>`${sql.join(
      queues.map((queue) => sql`select ${queue}::text queue where ${this.unfinished(queue, includeHeld)}`),
      sql` union all `,
    )}`.execute(this.db);
    return rows.map(({ queue }) => queue);
  }

  /**
   * FL-1479: which of these queues hold work from the front of the line (started by hand, or an arrival) that is
   * waiting to run. The coordinator visits them before the others.
   */
  async queuesWithFrontWork(queues: readonly string[]) {
    if (queues.length === 0) return [];
    const { rows } = await sql<{ queue: string }>`select q.queue from unnest(${queues}::text[]) q(queue)
      where exists (select 1 from job j where j.queue = q.queue and j.state in ('pending','waiting')
        and j."availableAt" <= ${ARRIVAL})`.execute(this.db);
    return rows.map(({ queue }) => queue);
  }

  /** Activity and the running-jobs summary poll this; a costly recount is shared and not repeated at once. */
  private readonly runReads = costReusedRead(
    ({ take, skip, foldNightly }: { take: number; skip: number; foldNightly: boolean }) =>
      foldNightly ? listRecentWork(this.db, take, skip) : listRuns(this.db, take, skip),
  );

  listRuns(take: number, skip: number, foldNightly = false) {
    return this.runReads({ take, skip, foldNightly });
  }

  /** A run's page polls this; a run not yet tallied (FL-1656) is counted from its jobs, so it is shared like `listRuns`. */
  private readonly singleRunReads = costReusedRead((runId: string) => getRun(this.db, runId));

  getRun(runId: string) {
    return this.singleRunReads(runId);
  }

  /**
   * After a pause, start, retry or cancel, Activity's next read is fresh, never a count from before the change. Called
   * once the change is committed; a caller that writes in its own transaction (`retryRun`) calls it after.
   */
  forgetRunReads() {
    this.runReads.clear();
    this.singleRunReads.clear();
    this.queueRunReads.clear();
    this.displayedCountReads.clear();
  }

  listRunItems(runId: string, take: number, skip: number) {
    return listRunItems(this.db, runId, take, skip);
  }

  /**
   * The running-jobs summary reads every queue each time any tab polls it; on a large backlog one queue took
   * 0.3-1.7 s and spilled to disk. A read over 250 ms is reused for ten times as long as it took.
   */
  private readonly queueRunReads = costReusedRead((name: string) => observeQueueRun(this.db, name), {
    minCostMs: 250,
    // an idle queue is never kept: the summary leaves idle queues out, so work started next would stay hidden
    reusable: (run) => run.active + run.waiting > 0,
  });

  observeQueueRun(name: string) {
    return this.queueRunReads(name);
  }

  /** Tasks per stage of a run, and how many of them ended. */
  async runStageProgress(runId: string) {
    const { rows } = await sql<{ name: string; total: number; done: number }>`select name, count(*)::int total,
      count(*) filter (where state not in ${LIVE})::int done
      from job where "runId" = ${runId}::uuid group by name order by name`.execute(this.db);
    // FL-1826: the tasks of photos folded out of `job` all ended
    const folded = await readFolded(this.db, runId);
    for (const [name, { n }] of Object.entries(folded.tasks)) {
      const row = rows.find((stage) => stage.name === name);
      if (row) {
        row.total += n;
        row.done += n;
      } else {
        rows.push({ name, total: n, done: n });
      }
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Whether the run still has live work; `ignoreParked` leaves out jobs held because their stage is parked. */
  async runHasLiveWork(runId: string, options: { ignoreParked?: boolean } = {}, db: Executor = this.db) {
    const {
      rows: [row],
    } = await sql<{ live: boolean }>`select exists (select 1 from job j where j."runId" = ${runId}::uuid
      and j.state in ${LIVE}
      ${
        options.ignoreParked
          ? sql`and not (j."availableAt" = ${HELD} and exists (select 1 from job_run r where r.id = j."runId"
              and r.selection->'holds'->>j.name = 'parked'))`
          : sql``
      }) live`.execute(db);
    return row.live;
  }

  /**
   * FL-1265: writes a run's holds descriptor. The coordinator then moves its pending jobs to and from
   * `availableAt = 'infinity'` in batches (`reconcileHolds`). Releasing a parked stage reopens a finished run.
   */
  async setRunHolds(runId: string, holds: RunHolds, db: Executor) {
    const {
      rows: [run],
    } = await sql<{ holds: RunHolds | null }>`select selection->'holds' holds from job_run
      where id = ${runId}::uuid for update`.execute(db);
    if (!run) return;
    const previous = run.holds ?? {};
    const next = Object.fromEntries(Object.entries(holds).filter(([, reason]) => reason));
    if (run.holds && canonicalJson(previous) === canonicalJson(next)) return;
    const reopen = Object.entries(previous).some(([stage, reason]) => reason === 'parked' && next[stage] !== 'parked');
    await sql`update job_run set selection = (selection - 'holdsCursor')
        || jsonb_build_object('holds', ${JSON.stringify(next)}::text::jsonb, 'holdsDirty', true)
        ${reopen ? sql`, "finishedAt" = null` : sql``}
      where id = ${runId}::uuid`.execute(db);
    this.wake();
  }

  /** Release every hold of a run (Jobs → Release). An import is released only once its journal is activated. */
  async releaseRun(runId: string): Promise<'released' | 'not_held' | 'import_not_activated' | 'not_found'> {
    const result = await this.db.transaction().execute(async (tx) => {
      const {
        rows: [run],
      } = await sql<{ kind: string; holds: RunHolds | null; held: boolean; activated: boolean }>`select r.kind,
          r.selection->'holds' holds,
          exists (select 1 from job j where j."runId" = r.id and j.state in ('pending','waiting')
            and j."availableAt" = ${HELD}) held,
          case r.kind
            when 'immich-import-derived' then exists (select 1 from frameleaf_immich_import where status = 'activated')
            when 'library-import-derived' then exists (select 1 from frameleaf_library_import where status = 'activated')
            else true end activated
        from job_run r where r.id = ${runId}::uuid for update`.execute(tx);
      if (!run) return 'not_found' as const;
      if (Object.keys(run.holds ?? {}).length === 0 && !run.held) return 'not_held' as const;
      if (!run.activated) return 'import_not_activated' as const;
      await sql`update job_run set "finishedAt" = null, selection = (selection - 'holdsCursor' - 'authorityHeld')
          || jsonb_build_object('holds', '{}'::jsonb, 'holdsDirty', true, 'releasedAt', now())
        where id = ${runId}::uuid`.execute(tx);
      this.wake();
      return 'released' as const;
    });
    this.forgetRunReads();
    return result;
  }

  /**
   * Coordinator: applies changed holds descriptors to pending jobs, one keyset page of a run's jobs per statement,
   * for up to `budgetMs`. A changed descriptor restarts its run's pass. Returns how many jobs changed.
   */
  async reconcileHolds(budgetMs: number): Promise<number> {
    const start = performance.now();
    let changed = 0;
    while (performance.now() - start < budgetMs) {
      const {
        rows: [run],
      } = await sql<{ id: string; holds: RunHolds | null; itemKey: string | null; name: string | null }>`select id,
          selection->'holds' holds, selection #>> '{holdsCursor,itemKey}' "itemKey", selection #>> '{holdsCursor,name}' name
        from job_run where selection->>'holdsDirty' = 'true' order by "createdAt", id limit 1`.execute(this.db);
      if (!run) break;
      const holds = run.holds ?? {};
      const held = Object.keys(holds);
      const {
        rows: [page],
      } = await sql<{
        selected: number;
        changed: number;
        released: number;
        skipped: number;
        itemKey: string | null;
        name: string | null;
      }>`
        with page as materialized (
          select id, "itemKey", name, state, "availableAt" from job where "runId" = ${run.id}::uuid
            ${run.itemKey === null ? sql`` : sql`and ("itemKey", name) > (${run.itemKey}, ${run.name})`}
          order by "itemKey", name limit ${HOLD_PAGE}
        ), targets as materialized (
          select id,
            (name = any(${held}::text[])) as should_hold
          from page
          where state in ('pending','waiting') and (
            (name = any(${held}::text[]) and "availableAt" <> ${HELD})
            or (not (name = any(${held}::text[])) and "availableAt" = ${HELD})
          )
        ), locked as materialized (
          select j.id, t.should_hold
          from job j join targets t on t.id = j.id
          order by j.id
          for update of j skip locked
        ), held as (
          update job j set "availableAt" = ${HELD}
          from locked l where j.id = l.id and l.should_hold
            and j.state in ('pending','waiting') and j."availableAt" <> ${HELD}
          returning 1
        ), released as (
          update job j set "availableAt" = case when ${arrivalRun(sql`${run.id}::uuid`)} then ${ARRIVAL} else now() end
          from locked l where j.id = l.id and not l.should_hold
            and j.state in ('pending','waiting') and j."availableAt" = ${HELD}
          returning 1
        ), last as (select "itemKey", name from page order by "itemKey" desc, name desc limit 1)
        select (select count(*) from page)::int selected,
          ((select count(*) from held) + (select count(*) from released))::int changed,
          (select count(*) from released)::int released,
          greatest((select count(*) from targets) - (select count(*) from locked), 0)::int skipped,
          (select "itemKey" from last) "itemKey", (select name from last) name`.execute(this.db);
      changed += page.changed;
      if (page.released > 0) this.wake();
      if (page.skipped > 0) {
        // One or more target rows were locked by a concurrent claim/completion; retry this page next tick.
        break;
      }
      const done = page.selected < HOLD_PAGE || page.itemKey === null;
      // Written only while the descriptor is the one this page applied; a newer one starts its own pass.
      await sql`update job_run set selection = ${
        done
          ? sql`selection - 'holdsDirty' - 'holdsCursor'`
          : sql`jsonb_set(selection, '{holdsCursor}', jsonb_build_object('itemKey', ${page.itemKey}::text, 'name', ${page.name}::text))`
      } where id = ${run.id}::uuid and coalesce(selection->'holds', '{}'::jsonb) = ${JSON.stringify(holds)}::text::jsonb`.execute(
        this.db,
      );
    }
    if (changed > 0) this.forgetRunReads();
    return changed;
  }

  /**
   * `entityIds` narrows the clear to the jobs about those items (their `data.id`), e.g. removed assets.
   * FL-1265: a whole-queue clear (Empty) keeps held jobs; they belong to a run that has not been released yet.
   */
  async clear(queue: string, states: QueueState[], entityIds?: string[]) {
    if (entityIds?.length === 0) return;
    const about = entityIds
      ? // the expression of `job_live_asset_step`, so removing items during an import does not scan every live job
        sql`and lower(j.data ->> 'id') collate "C" = any(${entityIds.map((id) => id.toLowerCase())}::text[])`
      : sql`and j."availableAt" <> ${HELD}`;
    await this.cancel(queue, states, about);
    // a whole queue emptied by hand; removing single items leaves the stored tallies to their next turn
    if (!entityIds) await markRunCountsStale(this.db);
    this.forgetRunReads();
  }

  /** Cancel one queued job by its `options.jobId`; a later request for its run stage re-arms the same row. */
  async cancelQueued(queue: string, externalId: string) {
    await this.cancel(queue, ['pending', 'waiting'], sql`and j."externalId" = ${externalId}`);
    this.forgetRunReads();
  }

  /** Cancel every queued job whose `options.jobId` starts with `prefix`. */
  async cancelQueuedWithPrefix(queue: string, prefix: string) {
    await this.cancel(queue, ['pending', 'waiting'], sql`and starts_with(j."externalId", ${prefix})`);
    this.forgetRunReads();
  }

  private async cancel(queue: string, states: QueueState[], about: RawBuilder<unknown>) {
    // Keep dependency history. Clearing hides payloads and cancels pending work.
    await this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{ id: string }>`update job j set state = 'cancelled', data = '{}'::jsonb,
        "latestPending" = null, "finishedAt" = now() where j.queue = ${queue} and j.state = any(${states}::text[])
        and j.state != 'active' ${about} returning id`.execute(tx);
      await this.settleDependencies(
        tx,
        rows.map((item) => item.id),
      );
    });
  }

  /**
   * Puts a run's failed and blocked repeatable work back (the import Retry): its own failures, and blocked work whose
   * parent can run again. Never replays cancelled, operation-owned or unsafe work. The run's holds still apply.
   */
  async retryRun(runId: string, db: Executor): Promise<number> {
    return (await this.putBackRunWork(runId, db)).jobs;
  }

  /**
   * `retryRun`, of only the photos (roots) `only.roots`, or the jobs `only.jobIds`, when given; returns how many jobs
   * and photos went back.
   */
  private async putBackRunWork(
    runId: string,
    db: Executor,
    only: { roots?: string[]; jobIds?: string[]; exclude?: string[] } = {},
  ) {
    const { roots, jobIds, exclude = [] } = only;
    let total = 0;
    const photos = new Set<string>();
    for (;;) {
      // A person asked for this, so work set aside goes back too (its failure records re-armed below); a job
      // blocked only because its file was set aside goes back like a failed one.
      const { rows } = await sql<{ id: string; root: string | null }>`WITH RECURSIVE eligible AS (
        SELECT j.id,j."parentId",j.state,(${queuedProcessingIsSetAside}) "setAside" FROM job j
        WHERE j."runId"=${runId}::uuid AND j."safeToRetry" AND j.data->>'operationId' IS NULL
          ${roots ? sql`AND j."rootItemKey" = any(${roots}::text[])` : sql``}
          ${jobIds ? sql`AND j.id = any(${jobIds}::uuid[])` : sql``}
          AND j.id <> all(${exclude}::uuid[])
          AND j.state IN ('failed','blocked')
          AND (j."dedupKey" IS NULL OR NOT EXISTS (
            SELECT 1 FROM job d WHERE d.queue=j.queue AND d."dedupKey"=j."dedupKey" AND d.id<>j.id
              AND (d.state IN ('pending','waiting','active') OR (d.state IN ('failed','blocked')
                AND (d."createdAt",d.id)<(j."createdAt",j.id)))))
      ), recoverable AS (
        SELECT e.id FROM eligible e WHERE ((e.state='failed' OR e."setAside") AND e."parentId" IS NULL) OR EXISTS (
          SELECT 1 FROM job p WHERE p.id=e."parentId" AND p.state IN ('pending','waiting','active','completed'))
        UNION SELECT e.id FROM eligible e JOIN recoverable p ON p.id=e."parentId"
      ) UPDATE job j SET state='pending',"availableAt"=${availability(sql`j."runId"`, sql`j.name`)},"finishedAt"=NULL,error=NULL,
        "retryBaseAttempt"=attempt,"cancelRequestedAt"=NULL,"cancelReason"=NULL
        WHERE id IN (SELECT id FROM recoverable LIMIT 1000) RETURNING id, "rootItemKey" root`.execute(db);
      await rearmProcessingFailures(
        db,
        rows.map(({ id }) => id),
      );
      total += rows.length;
      for (const { root } of rows) if (root) photos.add(root);
      if (rows.length < 1000) break;
    }
    if (total > 0) {
      await sql`UPDATE job_run SET "finishedAt"=NULL WHERE id=${runId}::uuid`.execute(db);
      this.wake();
    }
    return { jobs: total, photos: photos.size };
  }

  /**
   * FL-1349 Try again now: one cause's left-over photos (stopped ones aside) go back, their processing failures
   * re-armed as they go back (`putBackRunWork`). Returns how many photos went back (tasks, in a run
   * that counts tasks), or undefined for an unknown run.
   */
  /**
   * `only`: the photos (or, in a run that counts tasks, the failed jobs) to put back, worked out by the caller for a
   * Recent work card (FL-1430), leaving out `exclude`, the failed tasks newer work took over; otherwise the cause's
   * left-over photos of this run.
   */
  async retryRunFailures(
    runId: string,
    cause: RunFailureCause,
    only?: { items: string[]; exclude: string[] },
  ): Promise<number | undefined> {
    const photos = await this.db.transaction().execute(async (tx) => {
      const {
        rows: [run],
      } = await sql`select id from job_run where id = ${runId}::uuid for no key update`.execute(tx);
      if (!run) return;
      // a run that counts tasks has no photos: each failed task is its own item, named by its job id
      const countsPhotos = (await runCountsPhotos(tx, runId)) ?? true;
      const items = only?.items ?? (await runFailureRoots(tx, runId, cause, countsPhotos));
      const exclude = only?.exclude ?? [];
      if (items.length === 0) return 0;
      const { jobs, photos } = await this.putBackRunWork(
        runId,
        tx,
        countsPhotos ? { roots: items, exclude } : { jobIds: items, exclude },
      );
      await rewriteFailureCauses(tx, runId);
      await markRunCountsStale(tx, [runId]);
      return countsPhotos ? photos : jobs;
    });
    if (photos !== undefined) this.forgetRunReads();
    return photos;
  }

  /**
   * FL-1349 Stop trying: the processing steps (`processingFailureSteps`) that failed on one cause's left-over photos
   * are dismissed, so nightly reprocessing selects them no more. Their jobs stay failed: history and the per-photo
   * list are kept. Returns how many photos were stopped, or undefined for an unknown run.
   */
  /** `only`: the photos to stop, worked out by the caller for a Recent work card, without `exclude` (FL-1430). */
  async stopRunFailures(
    runId: string,
    cause: RunFailureCause,
    only?: { items: string[]; exclude: string[] },
  ): Promise<number | undefined> {
    const photos = await this.db.transaction().execute(async (tx) => {
      const {
        rows: [run],
      } = await sql`select id from job_run where id = ${runId}::uuid for no key update`.execute(tx);
      if (!run) return;
      const roots = only?.items ?? (await runFailureRoots(tx, runId, cause, true));
      const exclude = only?.exclude ?? [];
      if (roots.length === 0) return 0;
      // a fixed cause, never exception text (`recordProcessingFailure`)
      const lastError = cause === 'unsupported' ? 'unsupported' : 'unreadable';
      // keyed by what each task works on (`data.id`), as the set-aside checks are; counted by photo (root)
      const {
        rows: [stopped],
      } = await sql<{ photos: number }>`with picked as (
          select distinct j."rootItemKey" root, a.id "assetId", j.name step from job j join asset a
            on a.id = case when pg_input_is_valid(j.data->>'id', 'uuid') then (j.data->>'id')::uuid end
          where j."runId" = ${runId}::uuid and j."rootItemKey" = any(${roots}::text[]) and j.id <> all(${exclude}::uuid[])
            and j.state in ('failed','needs_attention') and j.name = any(${[...processingFailureSteps]}::text[])
        ), written as (
          insert into asset_processing_failure as f ("assetId", step, attempts, "lastError", "lastFailedAt", "dismissedAt")
          select distinct "assetId", step, 1, ${lastError}::text, clock_timestamp(), clock_timestamp() from picked
          on conflict ("assetId", step) do update set "dismissedAt" = coalesce(f."dismissedAt", excluded."dismissedAt")
          returning 1
        ) select (select count(distinct root) from picked)::int photos, (select count(*) from written) "written"`.execute(
        tx,
      );
      await rewriteFailureCauses(tx, runId);
      await markRunCountsStale(tx, [runId]);
      return stopped.photos;
    });
    if (photos !== undefined) this.forgetRunReads();
    return photos;
  }

  /**
   * FL-1486 Stop trying, for failed jobs of any run: their processing steps are dismissed on the photos they worked on,
   * as `stopRunFailures` does for one run. Returns how many photos were stopped.
   */
  async stopFailedJobs(jobIds: string[], lastError: 'unsupported' | 'unreadable') {
    const {
      rows: [stopped],
    } = await sql<{ photos: number }>`with picked as (
        select distinct j."rootItemKey" root, a.id "assetId", j.name step from job j join asset a
          on a.id = case when pg_input_is_valid(j.data->>'id', 'uuid') then (j.data->>'id')::uuid end
        where j.id = any(${jobIds}::uuid[]) and j.state in ('failed','needs_attention')
          and j.name = any(${[...processingFailureSteps]}::text[])
      ), written as (
        insert into asset_processing_failure as f ("assetId", step, attempts, "lastError", "lastFailedAt", "dismissedAt")
        select distinct "assetId", step, 1, ${lastError}::text, clock_timestamp(), clock_timestamp() from picked
        on conflict ("assetId", step) do update set "dismissedAt" = coalesce(f."dismissedAt", excluded."dismissedAt")
        returning 1
      ) select (select count(distinct coalesce(root, "assetId"::text)) from picked)::int photos,
        (select count(*) from written) "written"`.execute(this.db);
    await markRunCountsStale(this.db);
    this.forgetRunReads();
    return stopped.photos;
  }

  /**
   * The job of this name already running on one item or, with none running, the newest one still
   * waiting to run on it (FL-1249: Run on one item counts a running job as started).
   */
  async findOpenJob(queue: string, name: string, itemId: string): Promise<{ id: string; active: boolean } | undefined> {
    const { rows } = await sql<{ id: string; active: boolean }>`select id, state = 'active' as active from job
      where queue = ${queue} and name = ${name} and state in ${LIVE} and lower(data->>'id') collate "C" = ${itemId.toLowerCase()}
      order by state = 'active' desc, "createdAt" desc, id desc limit 1`.execute(this.db);
    return rows[0];
  }

  /**
   * Puts failed jobs back with their saved data: every one in the queue, or only `jobId`. Whatever they failed of:
   * work set aside, and jobs blocked only because their file was set aside, go back with their failure records
   * re-armed (`rearmProcessingFailures`), so a file type that opens since an update is read again.
   */
  async retryFailed(queue: string, jobId?: string | string[]) {
    const only = jobId === undefined ? undefined : [jobId].flat();
    let total = 0;
    for (;;) {
      const count = await this.db.transaction().execute(async (tx) => {
        const { rows } = await sql<{ id: string; runId: string | null }>`update job j set state = 'pending',
          "availableAt" = ${availability(sql`j."runId"`, sql`j.name`)}, "finishedAt" = null, error = null,
          "retryBaseAttempt" = attempt
          where id in (
            select id from (select id, "dedupKey", row_number() over (partition by coalesce("dedupKey", id::text) order by "createdAt", id) ordinal
              from job j where queue = ${queue} and "safeToRetry"
                and (state = 'failed' or (state = 'blocked' and ${queuedProcessingIsSetAside}
                  and ("parentId" is null or exists (select 1 from job p where p.id = j."parentId" and p.state = 'completed'))))
                ${only ? sql`and id = any(${only}::uuid[])` : sql``}) candidates
            where ordinal = 1 and (candidates."dedupKey" is null or not exists (
              select 1 from job d where d.queue = ${queue} and d."dedupKey" = candidates."dedupKey"
                and d.state in ('pending','waiting','active'))) limit 1000
          ) returning id, "runId"`.execute(tx);
        await rearmProcessingFailures(
          tx,
          rows.map(({ id }) => id),
        );
        const runIds = [...new Set(rows.flatMap(({ runId }) => (runId ? [runId] : [])))];
        if (runIds.length > 0) {
          await sql`update job_run set "finishedAt" = null where id = any(${runIds}::uuid[])`.execute(tx);
          await markRunCountsStale(tx, runIds);
        }
        if (rows.length > 0) this.wake();
        return rows.length;
      });
      total += count;
      if (count < 1000) {
        this.forgetRunReads();
        return total;
      }
    }
  }
}

/** Restore runs with all workers stopped. Only audited repeatable work retains its existing retry budget.
 * Operation-owned jobs are never resumed here; the media-operation dispatcher owns their retry.
 * Held jobs stay held: a hold is just their `availableAt`.
 */
export async function resetQueueAfterRestore(db: QueryExecutorProvider) {
  // Older dumps serialized this audited local job as unsafe. Its current handler publishes a
  // unique verified dump per attempt; retain the same one-retry budget and operation exclusions.
  const backup = sql`(name = ${JobName.DatabaseBackup} and queue = ${QueueName.BackupDatabase})`;
  const repeatable = sql`("safeToRetry" or ${backup}) and not (data ? 'operationId')`;
  // A restored dump already fulfilled its active backup invocation. Discard that transient
  // request without claiming handler success or manufacturing evidence that its executor stopped.
  const discardBackup = sql`(state = 'active' and ${backup} and not (data ? 'operationId'))`;
  const cancelled = sql`("cancelRequestedAt" is not null and "cancelReason" is distinct from 'deadline')`;
  await sql`update job_attempt a set outcome = case when ${discardBackup} then 'restored_discarded_backup' when ${cancelled} then
      case when ${stoppedJobAttempts} then 'restored_cancelled' else 'restored_needs_attention' end when ${repeatable}
      and j.attempt < j."retryBaseAttempt" + 2 then 'restored_retry' else 'restored_needs_attention' end,
      "finishedAt" = now() from job j where a."jobId" = j.id and a."finishedAt" is null`.execute(db);
  await sql`update job j set state = case when ${discardBackup} then 'cancelled' when ${cancelled} then
      case when ${stoppedJobAttempts} then 'cancelled' else 'needs_attention' end when ${repeatable}
        and attempt < "retryBaseAttempt" + 2 then 'pending' else 'needs_attention' end,
    "safeToRetry" = "safeToRetry" or (${backup} and not (data ? 'operationId')),
    token = null, "leaseExpiresAt" = null, "workerId" = null, "cancelRequestedAt" = null, "cancelReason" = null,
    "availableAt" = case when (state != 'active' and "availableAt" = ${HELD}) or ${stageHeld(sql`j."runId"`, sql`j.name`)} then ${HELD}
      else now() + interval '30 seconds' end,
    "resumeAt" = ${KEEP_PLACE},
    "latestPending" = null,
    "finishedAt" = case when not ${discardBackup} and not ${cancelled} and ${repeatable} and attempt < "retryBaseAttempt" + 2 then null else now() end,
    error = case when ${discardBackup} then 'Restore discarded the snapshot backup invocation'
      when ${cancelled} and not ${stoppedJobAttempts}
      then 'Executor stop could not be confirmed; review the worker before retrying'
      else 'Restore revoked the previous execution claim' end,
    data = case when sensitive then '{}'::jsonb else data end
    where state = 'active' or ((not "safeToRetry" or data ? 'operationId' or ${cancelled}) and state in ('pending','waiting'))`.execute(
    db,
  );
  await sql`update job_worker set state = 'lost'`.execute(db);
}
