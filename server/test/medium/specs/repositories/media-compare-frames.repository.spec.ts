import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MATCH_FRAME, scoreMatch } from 'src/utils/studio-interchange/match.js';

const execute = promisify(execFile);

describe('comparing two movies (FL-2043)', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'compare-frames-'));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  /** Two clips of 2.5 s each; the second is `second`. */
  const movie = async (name: string, second: string) => {
    const path = join(folder, name);
    const size = 'size=320x180:rate=24:duration=2.5';
    await execute('ffmpeg', [
      ...['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=${size}`, '-f', 'lavfi', '-i', `${second}=${size}`],
      ...['-filter_complex', '[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]concat=n=2', '-c:v', 'ffv1', path],
    ]);
    return path;
  };

  it('keeps what is wrong with one clip out of the score of the clip before it', async () => {
    const sut = new MediaRepository(LoggingRepository.create());
    const first = await movie('render.mkv', 'smptebars');
    const second = await movie('original.mkv', 'mandelbrot');
    const frames = await sut.compareVideoFrames(first, second, MATCH_FRAME);
    expect(frames).toHaveLength(25);
    const clip = (from: number, label: string) => ({ id: label, type: 'video', from, durationInFrames: 60, label });
    expect(
      scoreMatch({ fps: 24, width: 320, height: 180, tracks: [], items: [clip(0, 'Same'), clip(60, 'Other')] }, frames),
    ).toEqual({ clips: 2, close: 1, low: [{ clip: 'Other', atSeconds: 2.5, score: expect.any(Number) }] });
    expect(Math.min(...frames.slice(0, 13))).toBeGreaterThan(0.99);
  });

  it('refuses a file that is not a movie', async () => {
    const sut = new MediaRepository(LoggingRepository.create());
    const first = await movie('render.mkv', 'smptebars');
    await expect(sut.compareVideoFrames(first, join(folder, 'missing.mov'), MATCH_FRAME)).rejects.toThrow();
  });
});
