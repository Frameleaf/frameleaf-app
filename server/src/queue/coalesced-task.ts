/** Serialize coordinator visits requested by local settlement and PostgreSQL notifications. */
export function coalescedTask(action: () => Promise<void>): () => Promise<void> {
  let active: Promise<void> | undefined;
  let requested = false;
  return () => {
    requested = true;
    active ??= (async () => {
      try {
        do {
          requested = false;
          await action();
        } while (requested);
      } finally {
        active = undefined;
      }
    })();
    return active;
  };
}

/** How many out of date but presentable results one read keeps. */
const KEPT_RESULTS = 64;

/**
 * A read shared by everyone who asks while it runs. One that took at least `minCostMs` is then reused for `factor`
 * times as long as it took, so a costly read cannot keep the database busy however often it is polled; a cheaper one
 * is never reused, so a page refreshed after an action, or a test, always sees the change. Activity's run counts recount an unfinished run's whole ledger: 3.5M rows took 12 s and spilled 2.2 GB of
 * temporary files per read, and every open tab polled it every 2.5 s.
 * `reusable` can turn a result down (an idle queue, which new work would not show in). `clear()` forgets every reuse; a read still in flight when it is called is not kept either.
 * `current` says whether a kept or shared result still holds, for answers a change must show in at once: when it does
 * not, everyone waiting shares one new read, begun after they asked.
 * `presentable` says whether a kept result that is no longer current may still be shown (FL-2529). Then it is answered
 * at once and read again behind it, `factor` times its cost apart at most, so a library that never stands still does
 * not make every visitor wait for the whole count. Such results are kept until `KEPT_RESULTS` newer ones push them out.
 * FL-1656: a large unfinished run is now read from the tally the coordinator stores (`refreshRunCounts`), so this
 * guards what is left: a large run not yet tallied, and Recent work's reads of left-over photos.
 * ponytail: per-process memo, so each server process reads at most once per window.
 */
export function costReusedRead<K, T>(
  load: (key: K) => Promise<T>,
  {
    factor = 10,
    minCostMs = 1000,
    now = () => Date.now(),
    reusable = () => true,
    current,
    presentable,
  }: {
    factor?: number;
    minCostMs?: number;
    now?: () => number;
    reusable?: (value: T) => boolean;
    current?: (value: T) => Promise<boolean>;
    presentable?: (value: T, key: K) => Promise<boolean>;
  } = {},
) {
  type Entry = { value: Promise<T>; reusableUntil: number; refreshing?: boolean; reread?: boolean };
  const reads = new Map<string, Entry>();
  const keep = (id: string, entry: Entry, cost: number) => {
    entry.reusableUntil = now() + factor * cost;
    if (!presentable) return;
    reads.delete(id);
    reads.set(id, entry);
    for (const [other, { reusableUntil }] of reads) {
      if (reads.size <= KEPT_RESULTS) break;
      if (reusableUntil !== Infinity) reads.delete(other);
    }
  };
  const start = (key: K, id: string): Promise<T> => {
    const started = now();
    const entry: Entry = { value: load(key), reusableUntil: Infinity };
    reads.set(id, entry);
    entry.value
      .then((value) => {
        const cost = now() - started;
        const replaced = reads.get(id) !== entry;
        if (cost >= minCostMs && reusable(value)) {
          if (!replaced) keep(id, entry, cost);
        } else if (!replaced) reads.delete(id);
      })
      .catch(() => reads.get(id) === entry && reads.delete(id));
    return entry.value;
  };
  /** Reads `shown` again behind the answer it just gave. A failure leaves it: the next visit tries again. */
  const refresh = (key: K, id: string, shown: Entry) => {
    if (shown.refreshing || shown.reusableUntil > now() || reads.get(id) !== shown) return;
    shown.refreshing = true;
    const started = now();
    const value = load(key);
    value
      .then((fresh) => {
        if (reads.get(id) !== shown) return;
        const cost = now() - started;
        if (cost >= minCostMs && reusable(fresh)) keep(id, { value, reusableUntil: 0, reread: true }, cost);
        else reads.delete(id);
      })
      .catch(() => {})
      .finally(() => (shown.refreshing = false));
  };
  const read = (key: K): Promise<T> => {
    const id = JSON.stringify(key);
    const asked = now();
    if (!presentable) for (const [other, read] of reads) if (read.reusableUntil <= asked) reads.delete(other);
    const reused = reads.get(id);
    if (!reused) return start(key, id);
    if (!current) return reused.value;
    return reused.value.then(async (value) => {
      if (await current(value)) return value;
      if (presentable && (await presentable(value, key))) {
        refresh(key, id, reused);
        return value;
      }
      if (reads.get(id) === reused) reads.delete(id);
      // one read behind a page may have begun before this caller asked: it is checked like any kept result
      if (reads.get(id)?.reread) return read(key);
      // any other read of this key began after `reused` was dropped, so after this caller asked
      return reads.get(id)?.value ?? start(key, id);
    });
  };
  return Object.assign(read, { clear: () => reads.clear() });
}
