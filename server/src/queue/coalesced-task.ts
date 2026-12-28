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

/**
 * A read shared by everyone who asks while it runs. One that took at least `minCostMs` is then reused for `factor`
 * times as long as it took, so a costly read cannot keep the database busy however often it is polled; a cheaper one
 * is never reused, so a page refreshed after an action, or a test, always sees the change. Activity's run counts recount an unfinished run's whole ledger: 3.5M rows took 12 s and spilled 2.2 GB of
 * temporary files per read, and every open tab polled it every 2.5 s.
 * `reusable` can turn a result down (an idle queue, which new work would not show in). `clear()` forgets every reuse; a read still in flight when it is called is not kept either.
 * `current` says whether a kept or shared result still holds, for answers a change must show in at once: when it does
 * not, everyone waiting shares one new read, begun after they asked.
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
  }: {
    factor?: number;
    minCostMs?: number;
    now?: () => number;
    reusable?: (value: T) => boolean;
    current?: (value: T) => Promise<boolean>;
  } = {},
) {
  const reads = new Map<string, { value: Promise<T>; reusableUntil: number }>();
  const start = (key: K, id: string): Promise<T> => {
    const started = now();
    const entry = { value: load(key), reusableUntil: Infinity };
    reads.set(id, entry);
    entry.value
      .then((value) => {
        const cost = now() - started;
        if (cost >= minCostMs && reusable(value)) entry.reusableUntil = now() + factor * cost;
        else if (reads.get(id) === entry) reads.delete(id);
      })
      .catch(() => reads.get(id) === entry && reads.delete(id));
    return entry.value;
  };
  const read = (key: K): Promise<T> => {
    const id = JSON.stringify(key);
    const asked = now();
    for (const [other, read] of reads) if (read.reusableUntil <= asked) reads.delete(other);
    const reused = reads.get(id);
    if (!reused) return start(key, id);
    if (!current) return reused.value;
    return reused.value.then(async (value) => {
      if (await current(value)) return value;
      if (reads.get(id) === reused) reads.delete(id);
      // any other read of this key began after `reused` was dropped, so after this caller asked
      return reads.get(id)?.value ?? start(key, id);
    });
  };
  return Object.assign(read, { clear: () => reads.clear() });
}
