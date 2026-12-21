import {
  batches,
  burstRuns,
  isTidyLane,
  localDate,
  reasonKey,
  rewindByYear,
  rewindDecide,
  rewindResume,
  rewindStart,
  rewindStep,
  rewindSummary,
  rewindUndo,
  sizeLabel,
  type RewindDecision,
  type RewindRun,
} from '$lib/frameleaf/tidy';

/** The mock's sample day: nine years, 46 photos, newest year first. */
const YEARS: [number, number][] = [
  [2025, 7],
  [2024, 6],
  [2023, 8],
  [2022, 4],
  [2021, 5],
  [2020, 3],
  [2019, 6],
  [2018, 4],
  [2017, 3],
];
const ITEMS = YEARS.flatMap(([year, count]) =>
  Array.from({ length: count }, (_, index) => ({ id: `rw-${year}-${index + 1}`, year, bytes: 4_000_000 })),
);

/** The mock's `rewindSample`: mostly kept, a few favourites, a few to the trash. */
const sample = (upTo = ITEMS.length) => {
  let run = rewindStart();
  for (let i = 0; i < upTo && !run.finished; i += 1) {
    const decision: RewindDecision = i % 7 === 3 ? 'trash' : i % 5 === 1 ? 'favourite' : 'keep';
    run = rewindDecide(run, decision, ITEMS);
  }
  return run;
};

describe('Tidy Rewind decisions (FL-971)', () => {
  it('moves on after a decision, undo comes back, and the last decision finishes the run', () => {
    let run = rewindDecide(rewindStart(), 'keep', ITEMS);
    expect(run.index).toBe(1);
    run = rewindDecide(run, 'trash', ITEMS);
    expect(rewindSummary(run, ITEMS)).toMatchObject({ done: 2, keep: 1, trash: 1, favourite: 0, left: 44 });
    run = rewindUndo(run, ITEMS);
    expect(run.index).toBe(1);
    expect(rewindSummary(run, ITEMS).trash).toBe(0);
    expect(rewindUndo(rewindStart(), ITEMS).index).toBe(0);
    expect(rewindDecide(run, 'delete-for-good' as RewindDecision, ITEMS)).toBe(run);

    const done = sample();
    expect(done.finished).toBe(true);
    const summary = rewindSummary(done, ITEMS);
    expect(summary.keep + summary.favourite + summary.trash).toBe(46);
    expect(summary.left).toBe(0);
    expect(summary.trash).toBeGreaterThan(0);
    expect(summary.bytes).toBe(summary.trash * 4_000_000);
    const back = rewindUndo(done, ITEMS);
    expect(back.finished).toBe(false);
    expect(back.index).toBe(45);
  });

  it('steps without deciding, stops at the ends, and brings skipped photos round again', () => {
    let run = rewindStep(rewindStart(), -1, ITEMS);
    expect(run.index).toBe(0);
    run = rewindStep(rewindStep(run, 1, ITEMS), 1, ITEMS);
    expect(run.index).toBe(2);
    expect(rewindSummary(run, ITEMS).done).toBe(0);
    expect(rewindStep(rewindStart(45), 1, ITEMS).index).toBe(45);
    // Deciding the last photo with earlier ones skipped goes back to the first skipped one.
    run = rewindDecide(rewindStart(45), 'keep', ITEMS);
    expect(run.finished).toBe(false);
    expect(run.index).toBe(0);
  });

  it('changing a decision keeps one entry in the undo log', () => {
    let run: RewindRun = rewindDecide(rewindStart(), 'keep', ITEMS);
    run = rewindDecide({ ...run, index: 0 }, 'trash', ITEMS);
    expect(run.log).toEqual([ITEMS[0].id]);
    expect(run.decided[ITEMS[0].id]).toBe('trash');
  });

  it('counts what is done in each year for the year strip', () => {
    const years = rewindByYear(sample(11), ITEMS);
    expect(years).toHaveLength(9);
    expect(years.slice(0, 3).map((year) => [year.year, year.count, year.done])).toEqual([
      [2025, 7, 7],
      [2024, 6, 4],
      [2023, 8, 0],
    ]);
    expect(years.filter((year) => year.current)).toHaveLength(1);
    expect(years[2].first).toBe(13);
  });

  it("picks up from the server's decisions on the first undecided photo", () => {
    const items = ITEMS.slice(0, 3).map((item, index) => ({ ...item, decision: index === 1 ? null : 'keep' }));
    expect(rewindResume(items)).toEqual({
      index: 1,
      decided: { [items[0].id]: 'keep', [items[2].id]: 'keep' },
      log: [items[0].id, items[2].id],
      finished: false,
    });
    expect(rewindResume(items.map((item) => ({ ...item, decision: 'favourite' }))).finished).toBe(true);
    expect(rewindResume([]).finished).toBe(false);
  });
});

describe('Tidy helpers', () => {
  it('says sizes as the rest of the app does (FL-2237)', () => {
    expect(sizeLabel(0)).toBe('0 B');
    // FL-2237: real sizes below a megabyte, never rounded up to "1 MB"
    expect(sizeLabel(6104)).toBe('6.1 KB');
    expect(sizeLabel(200_000)).toBe('200 KB');
    expect(sizeLabel(399_003)).toBe('399 KB');
    expect(sizeLabel(120_400_000)).toBe('120 MB');
    expect(sizeLabel(21_640_000_000)).toBe('22 GB');
    expect(sizeLabel(3_400_000_000)).toBe('3.4 GB');
  });

  it("numbers burst runs in the order they first appear, and reads the server's reasons", () => {
    const runs = burstRuns([
      { id: 'a', stackId: 's2' },
      { id: 'b', stackId: 's1' },
      { id: 'c', stackId: 's2' },
      { id: 'd', stackId: null },
    ]);
    expect([...runs.values()]).toEqual([1, 2, 1, 3]);
    expect(reasonKey('out-of-focus')).toBe('tidy_reason_out_of_focus');
    expect(reasonKey('large')).toBeUndefined();
  });

  it('knows the lanes, splits ids into batches and writes the local date', () => {
    expect(isTidyLane('memes')).toBe(true);
    expect(isTidyLane('duplicates')).toBe(false);
    expect(batches(Array.from({ length: 2001 }, (_, index) => index)).map((batch) => batch.length)).toEqual([
      1000, 1000, 1,
    ]);
    expect(localDate(new Date(2026, 11, 10, 23, 30))).toBe('2026-12-10');
  });
});
