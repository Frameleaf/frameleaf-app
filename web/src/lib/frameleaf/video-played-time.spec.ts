import {
  AssetEditAction,
  VideoTrimMode,
  VideoUnderstandingState,
  type AssetEditActionItemDto,
  type VideoUnderstandingResponseDto,
} from '@frameleaf/sdk';
import {
  fromKeyframe,
  inPlayedTime,
  keptMs,
  mayStartAtKeyframe,
  partsForDuration,
  playedMs,
  playedParts,
} from './video-played-time';

const trim = (startMs: number, endMs: number, mode = VideoTrimMode.Precise): AssetEditActionItemDto => ({
  action: AssetEditAction.Trim,
  parameters: { startMs, endMs, mode },
});
const speed = (rate: number, startMs?: number, endMs?: number): AssetEditActionItemDto => ({
  action: AssetEditAction.Speed,
  parameters: { rate, startMs, endMs },
});

describe('played time of an edited video (FL-2192)', () => {
  it.each<[string, AssetEditActionItemDto[], number[][]]>([
    ['a look only', [], [[0, 0], [90_000, 90_000]]], // prettier-ignore
    ['a trim', [trim(60_000, 180_000)], [[0, 0], [60_000, 0], [100_000, 40_000], [200_000, 120_000]]], // prettier-ignore
    ['a whole-clip speed', [speed(2)], [[0, 0], [100_000, 50_000]]], // prettier-ignore
    ['a speed range', [speed(0.5, 10_000, 20_000)], [[5000, 5000], [15_000, 20_000], [30_000, 40_000]]], // prettier-ignore
    [
      'a trim, a speed and a range reaching over the trim',
      [trim(10_000, 70_000), speed(2), speed(4, 50_000, 90_000)],
      [[10_000, 0], [30_000, 10_000], [50_000, 20_000], [70_000, 25_000], [99_000, 25_000]], // prettier-ignore
    ],
  ])('follows %s', (_name, edits, times) => {
    const parts = playedParts(edits);
    expect(times.map(([ms]) => playedMs(parts, ms))).toEqual(times.map(([, played]) => played));
  });

  it('tells from the length of the file whether a fast trim starts at its keyframe', () => {
    const edits = [trim(5500, 12_000, VideoTrimMode.Fast)];
    expect(mayStartAtKeyframe(edits)).toBe(true);
    expect(mayStartAtKeyframe([...edits, speed(2)])).toBe(false);
    const parts = playedParts(edits);
    const layouts = [parts, fromKeyframe(parts, [0, 2000, 4000, 6000])];
    expect(partsForDuration(layouts, 8000)?.[0].startMs).toBe(4000);
    expect(partsForDuration(layouts, 6500)?.[0].startMs).toBe(5500);
    expect(partsForDuration(layouts, 20_000)).toBeNull();
    expect(partsForDuration([], 8000)).toBeNull();
  });

  it('checks a file without a trim against the length of the original', () => {
    expect(partsForDuration([playedParts([speed(2)], 300_000)], 150_000)).toEqual([
      { startMs: 0, endMs: 300_000, rate: 2 },
    ]);
    expect(partsForDuration([playedParts([speed(2)], 300_000)], 300_000)).toBeNull();
    expect(partsForDuration([playedParts([speed(2)])], 150_000)).toBeNull();
  });

  it('tells a moment that was cut away from one that plays', () => {
    const parts = playedParts([trim(60_000, 180_000), speed(2)]);
    expect([0, 60_000, 160_000, 180_000, 200_000].map((ms) => keptMs(parts, ms))).toEqual([
      null,
      0,
      50_000,
      60_000,
      null,
    ]);
  });

  it('keeps the chapters and people that play, at the times they play', () => {
    const chapter = (id: string, startMs: number, endMs: number) => ({ id, startMs, endMs }) as never;
    const person = (personId: string, ...appearances: Array<{ startMs: number; endMs: number }>) =>
      ({ personId, appearances }) as never;
    const data: VideoUnderstandingResponseDto = {
      enabled: true,
      state: VideoUnderstandingState.Ready,
      progress: 1,
      durationMs: 300_000,
      readUpToMs: 300_000,
      chapters: [chapter('cut', 0, 50_000), chapter('part', 50_000, 100_000), chapter('rest', 100_000, 300_000)],
      people: [
        person('gone', { startMs: 1000, endMs: 2000 }),
        person('here', { startMs: 1000, endMs: 2000 }, { startMs: 120_000, endMs: 130_000 }),
      ],
    };
    expect(inPlayedTime(data, playedParts([trim(60_000, 200_000), speed(2)]))).toEqual({
      ...data,
      durationMs: 70_000,
      readUpToMs: 70_000,
      chapters: [chapter('part', 0, 20_000), chapter('rest', 20_000, 70_000)],
      people: [person('here', { startMs: 30_000, endMs: 35_000 })],
    });
  });
});
