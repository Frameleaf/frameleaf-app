import { STUDIO_REVISION_KEEP_RECENT, planStudioRevisionThinning } from 'src/utils/studio-revision-thinning.js';

const START = Date.parse('2026-11-01T10:00:00.000Z');
const rows = (count: number, overrides: (revision: number) => object = () => ({})) =>
  Array.from({ length: count }, (_, index) => ({
    revision: index + 1,
    createdAt: new Date(START + index * 3000),
    graphBytes: 10,
    referenced: false,
    ...overrides(index + 1),
  }));
const limits = { maxCount: 1000, maxBytes: 1_000_000 };

describe('planStudioRevisionThinning', () => {
  it('drops nothing while the new revision fits', () => {
    expect(planStudioRevisionThinning([], 10, limits)).toEqual([]);
    expect(planStudioRevisionThinning(rows(999), 10, limits)).toEqual([]);
    expect(planStudioRevisionThinning(rows(100), 999_000, limits)).toEqual([]);
  });

  it('makes room with some headroom, keeping the first, the recent ones and every stretch of the past', () => {
    const dropped = planStudioRevisionThinning(rows(1000), 10, limits)!;
    expect(dropped).toHaveLength(51);
    expect(dropped).not.toContain(1);
    expect(Math.max(...dropped)).toBeLessThanOrEqual(1000 - STUDIO_REVISION_KEEP_RECENT);
    const sorted = dropped.toSorted((a, b) => a - b);
    // No two neighbours go: every other save of the thinned stretch stays.
    expect(sorted.every((revision, index) => index === 0 || revision - sorted[index - 1] >= 2)).toBe(true);
  });

  it('keeps the only saves of an old session and thins a dense burst instead', () => {
    const dropped = planStudioRevisionThinning(
      rows(1000, (revision) =>
        revision <= 5 ? { createdAt: new Date(START - (6 - revision) * 24 * 60 * 60_000) } : {},
      ),
      10,
      limits,
    )!;
    expect(Math.min(...dropped)).toBeGreaterThan(5);
  });

  it('never drops a referenced revision', () => {
    const dropped = planStudioRevisionThinning(
      rows(1000, (revision) => ({ referenced: revision % 2 === 0 })),
      10,
      limits,
    )!;
    expect(dropped).toHaveLength(51);
    expect(dropped.every((revision) => revision % 2 === 1)).toBe(true);
  });

  it('spreads what stays when saves share one instant', () => {
    const sorted = planStudioRevisionThinning(
      rows(1000, () => ({ createdAt: new Date(START) })),
      10,
      limits,
    )!.toSorted((a, b) => a - b);
    expect(sorted).toHaveLength(51);
    expect(sorted.every((revision, index) => index === 0 || revision - sorted[index - 1] >= 2)).toBe(true);
  });

  it('keeps large documents saving for as long as they change', () => {
    const mib = 1024 ** 2;
    const bytes = { maxCount: 1000, maxBytes: 256 * mib };
    let history: ReturnType<typeof rows> = [];
    for (let revision = 1; revision <= 200; revision++) {
      const dropped = planStudioRevisionThinning(history, 24 * mib, bytes)!;
      expect(dropped).not.toBeNull();
      expect(dropped).not.toContain(1);
      expect(dropped).not.toContain(revision - 1);
      history = history.filter((row) => !dropped.includes(row.revision));
      history.push({
        revision,
        createdAt: new Date(START + revision * 3000),
        graphBytes: 24 * mib,
        referenced: false,
      });
      expect(history.length * 24).toBeLessThanOrEqual(256);
    }
    expect(history[0].revision).toBe(1);
    expect(history.length).toBeGreaterThanOrEqual(9);
  });

  it('refuses rather than drop anything when room cannot be made', () => {
    expect(planStudioRevisionThinning([], 1_000_001, limits)).toBeNull();
    expect(planStudioRevisionThinning(rows(1000), 1_000_001, limits)).toBeNull();
    expect(
      planStudioRevisionThinning(
        rows(1000, () => ({ referenced: true })),
        10,
        limits,
      ),
    ).toBeNull();
    // One save of room is enough when the headroom is not there.
    expect(
      planStudioRevisionThinning(
        rows(1000, (revision) => ({ referenced: revision !== 400 })),
        10,
        limits,
      ),
    ).toEqual([400]);
  });
});
