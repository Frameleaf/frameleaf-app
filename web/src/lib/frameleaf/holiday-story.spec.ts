import { swirlPaths, timeWords } from './holiday-story';

// The drawings are made as the module loads, and jsdom cannot draw.
vi.hoisted(() => vi.stubGlobal('Path2D', class {}));

const COUNTS = [14, 15, 16, 17, 18, 19, 20];

/** FL-2415: steps through the swirl a frame at a time and lists every pair that changes places while overlapping. */
function snaps(at: ReturnType<typeof swirlPaths>) {
  const found: string[] = [];
  const placesAt = (time: number) => new Map(at(time).map((item, order) => [item.index, { ...item, order }]));
  let before = placesAt(39.9);
  for (let time = 39.9; time < 48.5; time += 1 / 60) {
    const now = placesAt(time);
    for (const a of now.values()) {
      for (const b of now.values()) {
        if (a.index >= b.index) {
          continue;
        }
        const swapped = a.order < b.order !== before.get(a.index)!.order < before.get(b.index)!.order;
        // A photo's longer side is its size, whichever way up it is.
        const reach = ((a.size + b.size) / 2) * 0.99;
        if (swapped && Math.abs(a.x - b.x) < reach && Math.abs(a.y - b.y) < reach) {
          found.push(`${time.toFixed(2)}: ${a.index} and ${b.index}`);
        }
      }
    }
    before = now;
  }
  return found;
}

describe('swirlPaths', () => {
  it.each(COUNTS)('never lets two of %i photos change places while one covers the other', (count) => {
    expect(snaps(swirlPaths(count))).toEqual([]);
  });

  it('hangs every photo on the tree', () => {
    expect(swirlPaths(20)(48.5).every(({ land }) => land === 1)).toBe(true);
  });
});

describe('timeWords', () => {
  const times = [1, 2, 3, 5];

  it('lights each word as it is said when the words match', () => {
    expect(timeWords('one two three four', times)).toEqual([
      { text: 'one ', at: 1 },
      { text: 'two ', at: 2 },
      { text: 'three ', at: 3 },
      { text: 'four ', at: 5 },
    ]);
  });

  it('spreads a translation over the same time', () => {
    expect(timeWords('eins zwei drei', times).map(({ at }) => at)).toEqual([1, 3, 5]);
  });

  it('splits a line written without spaces, and keeps all of it', () => {
    const line = 'クリスマスの前の夜のことでした';
    const words = timeWords(line, times);
    expect(words.length).toBeGreaterThan(3);
    expect(words.map(({ text }) => text).join('')).toBe(line);
    expect(words.at(-1)!.at).toBe(5);
  });
});
