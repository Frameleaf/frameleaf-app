import type { StudioGraphItem } from 'src/utils/studio-graph-build.js';
import { scoreMatch } from 'src/utils/studio-interchange/match.js';

const item = (type: string, from: number, durationInFrames: number, extra: object = {}) =>
  ({ type, from, durationInFrames, ...extra }) as unknown as StudioGraphItem;

const timeline = (items: StudioGraphItem[]) => ({
  fps: 25,
  width: 1920,
  height: 1080,
  tracks: [
    { id: 'top', order: 0 },
    { id: 'main', order: 1 },
  ],
  items,
});

describe(scoreMatch.name, () => {
  // Two seconds of the same picture, then two of another grade, at 5 pictures a second.
  const frames = [...Array.from({ length: 10 }, () => 0.99), ...Array.from({ length: 10 }, () => 0.8)];

  it('scores each clip from the pictures it covers, the lowest first', () => {
    const match = scoreMatch(
      timeline([
        item('video', 0, 50, { label: 'Lake' }),
        item('video', 50, 50, { label: 'Kayak' }),
        item('text', 25, 50, { text: 'Opening title' }),
      ]),
      frames,
    );
    expect(match).toMatchObject({ clips: 3, close: 1 });
    expect(match.low[0]).toEqual({ clip: 'Kayak', atSeconds: 2, score: 80 });
    expect(match.low[1]).toMatchObject({ clip: 'Opening title', atSeconds: 1 });
  });

  it('leaves out sound, and clips no picture falls in', () => {
    const items = [item('audio', 0, 50), item('video', 1, 2)];
    expect(scoreMatch(timeline(items), frames)).toEqual({ clips: 0, close: 0, low: [] });
  });

  it('counts a clip after the end of a shorter movie as not matching', () => {
    const match = scoreMatch(timeline([item('video', 0, 50), item('video', 200, 50, { label: 'Campfire' })]), frames);
    expect(match).toEqual({ clips: 2, close: 1, low: [{ clip: 'Campfire', atSeconds: 8, score: 0 }] });
  });

  it('scores a clip only where nothing full-frame is drawn over it', () => {
    const full = { x: 0, y: 0, width: 1920, height: 1080, rotation: 0 };
    const over = (transform: object) =>
      scoreMatch(
        timeline([
          item('video', 50, 50, { trackId: 'top', transform }),
          item('video', 0, 100, { trackId: 'main', label: 'Interview' }),
          item('video', 60, 30, { trackId: 'main', label: 'Hidden' }),
        ]),
        frames,
      );
    expect(over(full)).toMatchObject({ clips: 2, close: 1 });
    // A picture in picture hides nothing, so every clip under it is scored.
    expect(over({ ...full, width: 480, height: 270 })).toMatchObject({ clips: 3, close: 0 });
  });
});
