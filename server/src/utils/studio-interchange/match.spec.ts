import type { StudioGraphItem } from 'src/utils/studio-graph-build.js';
import { scoreMatch } from 'src/utils/studio-interchange/match.js';

const item = (type: string, from: number, durationInFrames: number, extra: object = {}) =>
  ({ type, from, durationInFrames, ...extra }) as unknown as StudioGraphItem;

describe(scoreMatch.name, () => {
  // Two seconds of the same picture, then two of another grade, at 5 pictures a second.
  const frames = [...Array.from({ length: 10 }, () => 0.99), ...Array.from({ length: 10 }, () => 0.8)];

  it('scores each clip from the pictures it covers, the lowest first', () => {
    const match = scoreMatch(
      [
        item('video', 0, 50, { label: 'Lake' }),
        item('video', 50, 50, { label: 'Kayak' }),
        item('text', 25, 50, { text: 'Opening title' }),
      ],
      25,
      frames,
    );
    expect(match).toMatchObject({ clips: 3, close: 1 });
    expect(match.low[0]).toEqual({ clip: 'Kayak', atSeconds: 2, score: 80 });
    expect(match.low[1]).toMatchObject({ clip: 'Opening title', atSeconds: 1 });
  });

  it('leaves out sound, and clips no picture falls in', () => {
    const items = [item('audio', 0, 50), item('video', 1, 2), item('video', 200, 50)];
    expect(scoreMatch(items, 25, frames)).toEqual({ clips: 0, close: 0, low: [] });
  });
});
