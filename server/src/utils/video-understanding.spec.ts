import {
  CHAPTER_MAX,
  carryRenamedTitles,
  collapseAppearances,
  cosineDistance,
  createFaceClusterer,
  faceSampleTimes,
  planChapters,
  sceneFrameCount,
  titleFromCaption,
} from 'src/utils/video-understanding.js';

/** Frames every 3 s with a small distance between neighbours and a jump at each given index. */
const synthetic = (count: number, jumpsAt: number[], jump = 0.5) => ({
  times: Array.from({ length: count }, (_, index) => index * 3000 + 1500),
  distances: Array.from({ length: count }, (_, index) => (index === 0 ? 0 : jumpsAt.includes(index) ? jump : 0.02)),
});

describe('planChapters', () => {
  it('cuts halfway between frames where the distance jumps, covering the whole video', () => {
    const { times, distances } = synthetic(60, [20, 40]);
    expect(planChapters(times, distances, 180_000)).toEqual([
      { startMs: 0, endMs: 60_000 },
      { startMs: 60_000, endMs: 120_000 },
      { startMs: 120_000, endMs: 180_000 },
    ]);
  });

  it('is one chapter when nothing jumps', () => {
    const { times, distances } = synthetic(40, []);
    expect(planChapters(times, distances, 120_000)).toEqual([{ startMs: 0, endMs: 120_000 }]);
  });

  it('merges a scene shorter than 8 seconds by dropping its weaker edge', () => {
    // cuts at 60 s (strong) and 63 s (weaker): the 3 s scene between them goes
    const { times, distances } = synthetic(60, [20, 21]);
    distances[21] = 0.3;
    expect(planChapters(times, distances, 180_000)).toEqual([
      { startMs: 0, endMs: 60_000 },
      { startMs: 60_000, endMs: 180_000 },
    ]);
  });

  it('merges a short first scene into the next', () => {
    const { times, distances } = synthetic(60, [1, 30]);
    expect(planChapters(times, distances, 180_000)).toEqual([
      { startMs: 0, endMs: 90_000 },
      { startMs: 90_000, endMs: 180_000 },
    ]);
  });

  it('keeps at most 30 chapters, dropping the weakest cuts', () => {
    const jumps = Array.from({ length: 39 }, (_, index) => (index + 1) * 3);
    const { times, distances } = synthetic(120, jumps);
    for (const [order, index] of jumps.entries()) {
      distances[index] = 0.5 + order / 1000;
    }
    const chapters = planChapters(times, distances, 360_000);
    expect(chapters).toHaveLength(CHAPTER_MAX);
    expect(chapters[0].startMs).toBe(0);
    expect(chapters.at(-1)!.endMs).toBe(360_000);
    for (const [index, chapter] of chapters.entries()) {
      if (index > 0) {
        expect(chapter.startMs).toBe(chapters[index - 1].endMs);
      }
    }
  });
});

describe('collapseAppearances', () => {
  const samples = [5000, 15_000, 25_000, 35_000, 45_000, 55_000];

  it('joins hits on neighbouring samples into one range', () => {
    expect(collapseAppearances([5000, 15_000, 25_000, 45_000], samples)).toEqual([
      { startMs: 5000, endMs: 25_000 },
      { startMs: 45_000, endMs: 45_000 },
    ]);
  });

  it('joins ranges closer than five seconds even across a missed sample', () => {
    expect(collapseAppearances([10_000, 14_000], [10_000, 12_000, 14_000])).toEqual([
      { startMs: 10_000, endMs: 14_000 },
    ]);
  });

  it('counts a hit once however many faces matched in the frame', () => {
    expect(collapseAppearances([35_000, 35_000], samples)).toEqual([{ startMs: 35_000, endMs: 35_000 }]);
  });
});

describe('createFaceClusterer', () => {
  it('groups near faces and keeps far ones apart', () => {
    const cluster = createFaceClusterer(0.5);
    expect([cluster([1, 0]), cluster([0.95, 0.05]), cluster([0, 1]), cluster([0.9, 0.1])]).toEqual([
      'u1',
      'u1',
      'u2',
      'u1',
    ]);
  });
});

describe('sampling', () => {
  it('samples scenes about every three seconds, at most 120', () => {
    expect(sceneFrameCount(120_000)).toBe(40);
    expect(sceneFrameCount(3_600_000)).toBe(120);
  });

  it('looks for faces every ten seconds, at most 60 frames', () => {
    expect(faceSampleTimes(24_000)).toEqual([4000, 12_000, 20_000]);
    expect(faceSampleTimes(3_600_000)).toHaveLength(60);
    expect(faceSampleTimes(0)).toEqual([]);
  });

  it('measures cosine distance', () => {
    expect(cosineDistance([1, 0], [1, 0])).toBeCloseTo(0);
    expect(cosineDistance([1, 0], [0, 1])).toBeCloseTo(1);
  });
});

describe('titleFromCaption', () => {
  it('takes the first clause, at most eight words', () => {
    expect(titleFromCaption('Jamie skips stones across the lake, while Emma watches.')).toBe(
      'Jamie skips stones across the lake',
    );
    expect(titleFromCaption('a long line of kayaks paddling slowly past the old wooden pier at dusk')).toBe(
      'A long line of kayaks paddling slowly past',
    );
  });

  it('drops a dangling article or preposition', () => {
    expect(titleFromCaption('Two children walking along the beach with a dog')).toBe(
      'Two children walking along the beach',
    );
  });
});

describe('carryRenamedTitles', () => {
  it('keeps a rename on the chapter that still covers it, and drops it with a chapter that is gone', () => {
    const titles = carryRenamedTitles(
      [
        { startMs: 0, endMs: 60_000, title: 'Breakfast' },
        { startMs: 60_000, endMs: 70_000, title: 'Gone' },
      ],
      [
        { startMs: 0, endMs: 58_000 },
        { startMs: 58_000, endMs: 180_000 },
      ],
    );
    expect(titles).toEqual(new Map([[0, 'Breakfast']]));
  });
});
