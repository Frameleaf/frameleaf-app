import { Kysely } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { performance } from 'node:perf_hooks';
import { type MessagePort, parentPort, workerData } from 'node:worker_threads';
import type { ConfigRepository } from 'src/repositories/config.repository.js';
import { QueueName } from 'src/enum.js';
import { coalescedTask } from 'src/queue/coalesced-task.js';
import { createQueueClient } from 'src/queue/connection.js';
import { queueNotifications } from 'src/queue/notifications.js';
import { foldOpenRunsPage, pruneQueueHistoryPage } from 'src/queue/retention.js';
import { finishRuns, refreshRunCounts } from 'src/queue/run-summary.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { QUEUE_EXECUTION_CAPACITY, QUEUE_TIMING, QueueClaim, QueueWorkerMessage } from 'src/queue/types.js';
import { QueueWatchdog, monitorQueueProgress } from 'src/queue/watchdog.js';

/** Report hold reconciliation on its third failure in a row, then every 120th (about every ten minutes). */
const HOLDS_FAILURE_REPORT = 3;
const HOLDS_FAILURE_REPEAT = 120;

/**
 * Deterministic model-affinity drain order for non-front ML backlogs.
 * Draining one ML stage before moving to the next keeps the ML container from evicting and reloading
 * multi-gigabyte models on every settled job during initial library imports on low-RAM hosts.
 * Heavy video conversion runs ahead of ML (Priority 1) so thumbnails/metadata (Priority 0) finish first.
 */
const ML_STAGE_ORDER: readonly string[] = [
  QueueName.SmartSearch,
  QueueName.PetRecognition,
  QueueName.FaceDetection,
  QueueName.FacialRecognition,
  QueueName.Ocr,
  QueueName.NsfwDetection,
  QueueName.ImageEnrichment,
  QueueName.ImageDescription,
];
const ML_STAGE_RANK = new Map<string, number>(ML_STAGE_ORDER.map((queue, rank) => [queue, rank]));
const VIDEO_STAGE_QUEUES = new Set<string>([QueueName.VideoConversion]);

/** How many earlier-stage jobs are claimed before one video or ML backlog job is let in ahead of them. */
const LATER_STAGE_TURN = 8;
/** Max multiplier of `QUEUE_TIMING.scan` between idle fallback ticks when PostgreSQL LISTEN is active (6 * 5s = 30s). */
const MAX_IDLE_SCAN_MULTIPLIER = 6;
/** Idle sweep interval (120s) when the coordinator has no active work and the previous sweep had no maintenance work. */
const IDLE_SWEEP_MS = 120_000;

type CoordinatorData = {
  workerId: string;
  queues: string[];
  /** Jobs run at once across all queues; a `capacity` message changes it live. */
  capacity?: number;
  connection: ReturnType<ConfigRepository['getEnv']>['database']['config'];
  supervisor: MessagePort;
};

/** This thread owns no media execution. Even a synchronous handler hang cannot stop its watchdog. */
export async function coordinate({
  workerId,
  queues,
  capacity: initialCapacity,
  connection,
  supervisor,
}: CoordinatorData) {
  let executionCapacity = initialCapacity ?? QUEUE_EXECUTION_CAPACITY;
  const createClient = (maxConnections: number) => createQueueClient(connection, maxConnections);
  const client = createClient(2);
  // A slow renewal still renews: on saturated NAS disks a 5 s limit can fail every beat until the lease runs out.
  const heartbeatClient = createQueueClient(connection, 1, QUEUE_TIMING.heartbeat);
  // Two sessions so `reconcileHolds` never waits behind a long `finishRuns`/`refreshRunCounts` sweep.
  const maintenanceClient = createClient(2);
  const db = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: client }) });
  const store = new SqlQueueStore(db);
  const heartbeatDb = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: heartbeatClient }) });
  const heartbeatStore = new SqlQueueStore(heartbeatDb);
  const maintenanceDb = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: maintenanceClient }) });
  const maintenanceStore = new SqlQueueStore(maintenanceDb);
  const watchdog = new QueueWatchdog();
  const active = new Map<string, QueueClaim>();
  let stopping = false;
  let ready = false;
  let lastHeartbeat = performance.now();
  let lastRecovery = 0;
  let lastHousekeeping = 0;
  let idleSweep = false;
  let maintenance: Promise<void> | undefined;
  let progressBusy = false;
  let nextQueue = 0;
  // front queues take turns too, on their own cursor: during an import nearly every queue is a front queue
  let nextFront = 0;
  let earlierClaims = 0;
  let frontClaims = 0;
  let laterVideoFirst = false;
  let reconciliationDue = true;
  // An idle server reconciles every queue less often: the 5 s scan doubles up to 30 s while full
  // passes find nothing to run, and the first claim brings it back. Wakes still check for work each scan.
  let idleReconciliations = 0;
  let scansBeforeReconciliation = 0;
  // When PostgreSQL LISTEN is connected and no queue has unfinished work, back off fallback scans up to 30 s.
  // Any notification, settled job, or capacity change wakes immediately and resets the backoff.
  let idleScanStep = 0;
  let scansBeforeTick = 0;
  let wokenByNotify = false;
  const progress = new Map<string, number>();

  parentPort!.on('message', (message: QueueWorkerMessage) => {
    switch (message.type) {
      case 'settled': {
        active.delete(message.id);
        watchdog.remove(message.id);
        idleScanStep = 0;
        scansBeforeTick = 0;
        idleSweep = false;
        void tick();
        break;
      }
      case 'progress': {
        watchdog.progress(message.id, message.units, performance.now());
        progress.set(message.id, message.units);
        break;
      }
      case 'capacity': {
        executionCapacity = message.value;
        idleScanStep = 0;
        scansBeforeTick = 0;
        void tick();
        break;
      }
      case 'stop': {
        stopping = true;
        break;
      }
    }
  });

  // This timer never awaits PostgreSQL. A failed or saturated pool cannot silence cancellation.
  const stopWatchdog = monitorQueueProgress(watchdog, {
    alive: () => supervisor.postMessage({ type: 'alive' }),
    cancel: (id) => parentPort!.postMessage({ type: 'cancel', id }),
    terminate: () => supervisor.postMessage({ type: 'terminate' }),
    lastHeartbeat: () => lastHeartbeat,
  });

  // Maintenance and dispatch must never reserve the lease-renewal connection or delay its timer.
  const beat = coalescedTask(async () => {
    if (!ready) return;
    try {
      await heartbeatStore.heartbeat(workerId, active.values().toArray());
      lastHeartbeat = performance.now();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      parentPort!.postMessage({ type: 'heartbeatFailing', code: typeof code === 'string' ? code : undefined });
    }
  });
  const heartbeat = setInterval(() => void beat(), QUEUE_TIMING.heartbeat);

  // A recovery backlog must neither hold dispatch nor reserve one of its database sessions.
  // Expired-claim recovery always stays on the normal 30 s cadence (persisted claims from other workers can expire
  // while this coordinator's local `active` map is empty), while heavier history/run housekeeping backs off to 120 s
  // when idle and LISTEN is healthy.
  const sweep = () => {
    if (stopping || maintenance) return;
    const startedAt = performance.now();
    const recoveryDue = lastRecovery === 0 || startedAt - lastRecovery >= QUEUE_TIMING.sweep;
    const housekeepingInterval =
      idleSweep && active.size === 0 && notifications.isSubscribed?.() ? IDLE_SWEEP_MS : QUEUE_TIMING.sweep;
    const housekeepingDue = lastHousekeeping === 0 || startedAt - lastHousekeeping >= housekeepingInterval;
    if (!recoveryDue && !housekeepingDue) return;
    maintenance = (async () => {
      // Each step on its own: a step that keeps failing (a run too big to finish in time) must not stop lease
      // recovery, pruning or the other steps behind it.
      let failed = false;
      let hadWork = false;
      let recoveredAny = false;
      const step = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
        if (stopping) return undefined;
        try {
          return await work();
        } catch {
          if (!failed && !stopping) parentPort!.postMessage({ type: 'unavailable' });
          failed = true;
          return undefined;
        }
      };
      try {
        if (recoveryDue) {
          const recovered = await step(() => maintenanceStore.recoverExpired());
          if ((recovered ?? 0) > 0) {
            hadWork = true;
            recoveredAny = true;
          }
        }
        if (housekeepingDue) {
          // FL-1213: one page per sweep cannot keep up after a big library scan (millions of jobs at 250
          // per 30 seconds), so keep going for a few seconds while pages are full and still deleting. A full
          // page that deleted nothing waits for the next sweep once its history is not yet due; one kept whole for
          // an open run goes on to the history behind it.
          await step(async () => {
            const deadline = performance.now() + QUEUE_TIMING.pruneBudget;
            let first = true;
            while (!stopping) {
              const page = await pruneQueueHistoryPage(maintenanceDb, { housekeeping: first });
              first = false;
              if ((page?.pruned ?? 0) > 0) hadWork = true;
              if (!page?.fullPage || (page.pruned === 0 && !page.due) || performance.now() >= deadline) break;
            }
          });
          // FL-1826: an open run's photos whose every task finished over an hour ago leave `job` for the run's totals.
          // Its own few seconds: a long import finishes jobs faster than one page a sweep can fold them.
          await step(async () => {
            const deadline = performance.now() + QUEUE_TIMING.pruneBudget;
            while (!stopping) {
              const page = await foldOpenRunsPage(maintenanceDb);
              if ((page?.folded ?? 0) > 0) hadWork = true;
              if (!page?.more || performance.now() >= deadline) break;
            }
          });
          // FL-1265: runs whose work has ended are finished, their counts written once.
          const finished = await step(() => finishRuns(maintenanceDb, 10));
          if ((finished ?? 0) > 0) hadWork = true;
          // FL-1656: large runs still open keep a stored tally, so reading Activity never counts their jobs.
          const refreshed = await step(() => refreshRunCounts(maintenanceDb));
          if ((refreshed?.length ?? 0) > 0) hadWork = true;
          const settled = await step(() => maintenanceStore.settleTerminalLibrarySources());
          if ((settled ?? 0) > 0) hadWork = true;
        }
      } finally {
        if (recoveryDue) lastRecovery = startedAt;
        if (housekeepingDue) {
          lastHousekeeping = performance.now();
          idleSweep = !failed && !hadWork && active.size === 0;
        } else if (recoveredAny) {
          idleSweep = false;
        }
        maintenance = undefined;
        if (recoveredAny && !stopping) {
          idleScanStep = 0;
          scansBeforeTick = 0;
          void tick();
        }
      }
    })();
  };

  // FL-1265: changed run holds reach their jobs in batches, a little each visit, on the maintenance session.
  // Repeated failures leave held work claimable or released work waiting, so the parent logs them.
  let holdsBusy = false;
  let holdsFailures = 0;
  const reconcileHolds = () => {
    if (stopping || holdsBusy) return;
    holdsBusy = true;
    void maintenanceStore
      .reconcileHolds(1000)
      .then(() => (holdsFailures = 0))
      .catch((error: unknown) => {
        holdsFailures++;
        if (stopping || (holdsFailures !== HOLDS_FAILURE_REPORT && holdsFailures % HOLDS_FAILURE_REPEAT !== 0)) return;
        // Only the database error code: the message may carry connection details or job data.
        const code = (error as { code?: unknown } | null)?.code;
        parentPort!.postMessage({
          type: 'holdsFailing',
          failures: holdsFailures,
          code: typeof code === 'string' ? code : undefined,
        });
      })
      .finally(() => (holdsBusy = false));
  };

  const tick = coalescedTask(async () => {
    const reconcile = reconciliationDue;
    reconciliationDue = false;
    const fromNotify = wokenByNotify;
    wokenByNotify = false;
    let claimed = 0;
    try {
      if (!ready) {
        await store.initialize(queues, workerId);
        ready = true;
        await beat();
      }
      sweep();
      reconcileHolds();
      if (!progressBusy) {
        progressBusy = true;
        try {
          for (const [id, units] of progress) {
            progress.delete(id);
            const claim = active.get(id);
            if (claim) {
              await store.progress(claim, units);
            }
          }
        } finally {
          progressBusy = false;
        }
      }
      if (active.size > 0) {
        for (const deadline of await store.deadlines(workerId)) {
          watchdog.cancel(deadline.id, performance.now());
          parentPort!.postMessage({ type: 'cancel', id: deadline.id });
        }
      }
      let hadUnfinished = false;
      if (!stopping) {
        // Ordinary wakes discover claimable work once, rather than running an idle claim per queue.
        const outstanding = reconcile ? undefined : new Set(await store.queuesWithUnfinishedWork(queues, false));
        hadUnfinished = !outstanding || outstanding.size > 0;
        if (hadUnfinished) {
          // FL-1479: queues holding work from the front of the line (started by hand, or photos that just came in) are
          // visited first, each up to how many it may run at once; the rest take turns as before.
          const front = new Set(await store.queuesWithFrontWork(queues));
          const order = (start: number) =>
            Array.from({ length: queues.length }, (_, offset) => (start + offset) % queues.length);
          const frontIndices = order(nextFront).filter((i) => front.has(queues[i]));
          const backlogIndices = order(nextQueue).filter((i) => !front.has(queues[i]));
          const primaryBacklog = backlogIndices.filter(
            (i) => !VIDEO_STAGE_QUEUES.has(queues[i]) && !ML_STAGE_RANK.has(queues[i]),
          );
          const videoBacklog = backlogIndices.filter((i) => VIDEO_STAGE_QUEUES.has(queues[i]));
          const mlBacklog = backlogIndices
            .filter((i) => ML_STAGE_RANK.has(queues[i]))
            .sort((a, b) => ML_STAGE_RANK.get(queues[a])! - ML_STAGE_RANK.get(queues[b])!);
          // FL-2212: with few slots the fixed order would hold video conversion and ML back until every earlier
          // queue is empty, which on a small server is days. After LATER_STAGE_TURN earlier jobs, one later job goes first.
          const laterTurn =
            earlierClaims >= LATER_STAGE_TURN
              ? laterVideoFirst
                ? [...videoBacklog, ...mlBacklog]
                : [...mlBacklog, ...videoBacklog]
              : [];
          let laterTurnOpen = laterTurn.length > 0;
          // FL-2543: a large import's faces and search are arrivals too, and kept clean-ups, file checks and sidecars
          // waiting for days. After as many jobs from the front of the line, one job of the other queues goes first.
          const backlogTurn = frontClaims >= LATER_STAGE_TURN && frontIndices.length > 0 ? primaryBacklog : [];
          let backlogTurnOpen = true;
          const visits = [
            ...laterTurn.map((index) => ({ index, backlog: false })),
            ...backlogTurn.map((index) => ({ index, backlog: true })),
            ...[...frontIndices, ...primaryBacklog, ...videoBacklog, ...mlBacklog].map((index) => ({
              index,
              backlog: false,
            })),
          ];
          for (const { index, backlog } of visits) {
            const free = executionCapacity - active.size;
            if (stopping || free <= 0) break;
            if (backlog && !backlogTurnOpen) continue;
            const queue = queues[index];
            if (outstanding && !outstanding.has(queue)) continue;
            const isLater = ML_STAGE_RANK.has(queue) || VIDEO_STAGE_QUEUES.has(queue);
            const ownTurn = laterTurnOpen && isLater;
            const capacity = ownTurn || backlog ? 1 : free;
            // Resume at the next queue after filling the shared budget, so a deep queue cannot starve others.
            // ML backlog queues intentionally drain in fixed stage order to avoid model-cache thrashing.
            if (front.has(queue)) nextFront = (index + 1) % queues.length;
            else if (!ML_STAGE_RANK.has(queue) && !VIDEO_STAGE_QUEUES.has(queue))
              nextQueue = (index + 1) % queues.length;
            const claims = await store.claim(queue, workerId, capacity);
            claimed += claims.length;
            if (front.has(queue)) {
              frontClaims += claims.length;
            } else if (!isLater && claims.length > 0) {
              frontClaims = 0;
              backlogTurnOpen = false;
            }
            if (ownTurn && claims.length > 0) {
              laterTurnOpen = false;
              earlierClaims = 0;
              laterVideoFirst = !laterVideoFirst;
            } else if (!isLater) {
              laterTurnOpen = false;
              earlierClaims += claims.length;
            }
            for (const claim of claims) {
              active.set(claim.id, claim);
              watchdog.add(claim.id, performance.now(), claim.deadlineMs);
              parentPort!.postMessage({ type: 'execute', claim });
            }
          }
        }
      }
      if (claimed > 0 || active.size > 0) {
        idleReconciliations = 0;
        scansBeforeReconciliation = 0;
        idleScanStep = 0;
        scansBeforeTick = 0;
        idleSweep = false;
      } else {
        if (reconcile) {
          idleReconciliations = Math.min(idleReconciliations + 1, 3);
          // 2, 4, then 6 scans: 10 s, 20 s, then 30 s apart (or 30 s..180 s when idle LISTEN backoff is active)
          scansBeforeReconciliation = Math.min(2 ** idleReconciliations, 6) - 1;
        }
        // After an empty full reconciliation, verify no delayed/unfinished jobs remain before backing off the scan,
        // because delayed jobs become claimable by time alone without a new NOTIFY.
        // Also never advance backoff directly from a best-effort NOTIFY wake, because a separate-connection NOTIFY
        // can arrive before a caller's transaction commits; keep the next 5 s periodic scan to preserve discovery latency.
        let queueIdle = !reconcile && !hadUnfinished;
        if (
          reconcile &&
          !stopping &&
          !fromNotify &&
          !wokenByNotify &&
          notifications.isSubscribed?.() &&
          holdsFailures === 0
        ) {
          queueIdle = (await store.queuesWithUnfinishedWork(queues, false)).length === 0;
        }
        if (notifications.isSubscribed?.() && queueIdle && holdsFailures === 0 && !fromNotify && !wokenByNotify) {
          idleScanStep = Math.min(idleScanStep + 1, 3);
          scansBeforeTick = Math.min(2 ** idleScanStep, MAX_IDLE_SCAN_MULTIPLIER) - 1;
        } else {
          idleScanStep = 0;
          scansBeforeTick = 0;
        }
      }
    } catch {
      if (reconcile) reconciliationDue = true;
      idleScanStep = 0;
      scansBeforeTick = 0;
      // The watchdog owns the outage decision. Do not leak connection strings or job payloads.
      parentPort!.postMessage({ type: 'unavailable' });
    }
  });
  // LISTEN owns its own dedicated one-connection pg pool; socket drops immediately clear `isSubscribed()`.
  const notifications = queueNotifications(connection, () => {
    wokenByNotify = true;
    idleScanStep = 0;
    scansBeforeTick = 0;
    void tick();
  });
  notifications.connect();
  const scan = setInterval(() => {
    notifications.connect();
    // Run due recovery checks independently of skipped idle dispatch scans so recovery stays on its 30 s cadence.
    if (ready) sweep();
    if (notifications.isSubscribed?.() && scansBeforeTick > 0) {
      scansBeforeTick--;
      return;
    }
    if (scansBeforeReconciliation-- <= 0) reconciliationDue = true;
    void tick();
  }, QUEUE_TIMING.scan);
  parentPort!.on('close', () => {
    stopping = true;
    stopWatchdog();
    clearInterval(scan);
    clearInterval(heartbeat);
    void notifications.close();
    void client.end({ timeout: 1 });
    void heartbeatClient.end({ timeout: 1 });
    void maintenanceClient.end({ timeout: 1 });
  });
  await tick();
}

if (parentPort) {
  void coordinate(workerData as CoordinatorData).catch(() => {
    (workerData as CoordinatorData).supervisor.postMessage({ type: 'terminate' });
  });
}
