import {
  SCALE_SAMPLE,
  copyIdentity,
  isScaleCurrent,
  measureScale,
  parseVector,
  toBytes,
} from 'src/utils/smart-search-copy.js';

// a repeatable library with a few positions far larger than the rest, as search models make
const random = (seed: number) => () => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed / 2 ** 32 - 0.5;
};
const library = (count: number, size: number) => {
  const next = random(7);
  return Array.from({ length: count }, () =>
    parseVector(JSON.stringify(Array.from({ length: size }, (_, at) => next() * (at % 50 === 0 ? 12 : 1)))),
  );
};
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0;
  for (let at = 0; at < a.length; at++) {
    sum += a[at] * b[at];
  }
  return sum;
};
const top = (scores: number[]) =>
  scores
    .map((score, at) => ({ score, at }))
    .toSorted((x, y) => y.score - x.score)
    .slice(0, 10)
    .map(({ at }) => at);

describe('smart search copy', () => {
  it('ranks as the full numbers do', () => {
    const photos = library(1200, 256);
    const scale = measureScale(photos.slice(0, SCALE_SAMPLE));
    const bytes = new Int8Array(toBytes(photos, scale));
    let kept = 0;
    for (const query of photos.slice(0, 20)) {
      const steps = query.map((value, at) => value * scale[at]);
      const exact = photos.map((photo) => dot(query, photo));
      const copied = photos.map((_, row) => dot(steps, bytes.subarray(row * 256, (row + 1) * 256)));
      expect(Math.max(...copied.map((score, at) => Math.abs(score - exact[at])))).toBeLessThan(0.02);
      const wanted = new Set(top(exact));
      kept += top(copied).filter((at) => wanted.has(at)).length;
    }
    expect(kept).toBeGreaterThanOrEqual(190);
  });

  it('keeps numbers past the sample in range', () => {
    expect([...new Int8Array(toBytes([[9, -9, 0]], [0.01, 0.01, 0.01]))]).toEqual([127, -127, 0]);
  });

  it('measures again when the index changes or a small library doubles', () => {
    const stored = { index: 'a', sampled: 10, scale: [1] };
    expect(isScaleCurrent(stored, 'a', 19)).toBe(true);
    expect(isScaleCurrent(stored, 'a', 20)).toBe(false);
    expect(isScaleCurrent(stored, 'b', 10)).toBe(false);
    expect(isScaleCurrent({ ...stored, sampled: SCALE_SAMPLE }, 'a', SCALE_SAMPLE)).toBe(true);
    expect(isScaleCurrent(null, 'a', 0)).toBe(false);
  });

  it('has an identity for each index and scale', () => {
    expect(copyIdentity('a', [1])).toBe(copyIdentity('a', [1]));
    expect(new Set([copyIdentity('a', [1]), copyIdentity('b', [1]), copyIdentity('a', [2])]).size).toBe(3);
  });
});
