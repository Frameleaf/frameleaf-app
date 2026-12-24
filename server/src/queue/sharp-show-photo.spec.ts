import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { SharpProcessPool } from 'src/queue/sharp-pool.js';

describe('photos enhanced for a show', () => {
  let pool: SharpProcessPool;
  let folder: string;
  beforeEach(async () => {
    pool = new SharpProcessPool({ workers: 1, pending: 0, deadlineMs: 10_000 });
    folder = await mkdtemp(path.join(tmpdir(), 'show-photo-'));
  });
  afterEach(async () => {
    await pool.close();
    await rm(folder, { recursive: true });
  });

  /** A grey ramp between two levels, and the levels it comes back with. */
  const enhance = async (from: number, to: number) => {
    const raw = { width: 256, height: 64, channels: 3 as const };
    const pixels = Buffer.from(
      Array.from({ length: 256 * 64 * 3 }, (_, index) =>
        Math.round(from + ((to - from) * (Math.floor(index / 3) % 256)) / 255),
      ),
    );
    const output = path.join(folder, `${from}-${to}.jpg`);
    await pool.run('renderShowPhoto', [pixels, raw, output]);
    const { channels } = await sharp(output).stats();
    return { min: channels[0].min, max: channels[0].max, mean: channels[0].mean };
  };

  it('gives a flat photo more range, but not all of it', async () => {
    const { min, max } = await enhance(80, 160);
    expect(max - min).toBeGreaterThan(95);
    expect(max - min).toBeLessThan(150);
  });

  it('leaves a photo that already has its full range as it is', async () => {
    const { min, max, mean } = await enhance(0, 255);
    expect(min).toBeLessThan(6);
    expect(max).toBeGreaterThan(249);
    expect(Math.abs(mean - 127.5)).toBeLessThan(4);
  });

  it('lifts a dark photo and keeps it dark', async () => {
    const { mean } = await enhance(0, 90);
    expect(mean).toBeGreaterThan(48);
    expect(mean).toBeLessThan(100);
  });
});
