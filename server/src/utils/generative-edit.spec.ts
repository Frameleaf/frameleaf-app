import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  assembleCloudGenerative,
  cloudInstruction,
  extendCanvas,
  generativeLabel,
  markedBox,
  prepareCloudGenerative,
} from 'src/utils/generative-edit.js';

const solid = (width: number, height: number, colour: [number, number, number]) =>
  sharp({ create: { width, height, channels: 3, background: { r: colour[0], g: colour[1], b: colour[2] } } })
    .png()
    .toBuffer();

/** A greyscale PNG, white inside the box. */
const maskOf = (width: number, height: number, box: { left: number; top: number; width: number; height: number }) => {
  const data = Buffer.alloc(width * height);
  for (let y = box.top; y < box.top + box.height; y++)
    data.fill(255, y * width + box.left, y * width + box.left + box.width);
  return sharp(data, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();
};

const pixels = async (png: Buffer) => {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    data,
    width: info.width,
    height: info.height,
    at: (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)],
  };
};

/** What Frameleaf Cloud answers: a green picture at a working size, each side a multiple of 16. */
const cloudOutput = (width: number, height: number) =>
  solid(Math.max(16, Math.floor(width / 32) * 16), Math.max(16, Math.floor(height / 32) * 16), [0, 255, 0]);

describe('generative edit helpers', () => {
  it('names a version from what was asked', () => {
    expect(generativeLabel({ mode: 'instruct', prompt: '  Make   the water bluer ' })).toBe('Make the water bluer');
    expect(generativeLabel({ mode: 'sky', prompt: 'sunset' })).toBe('New sky: sunset');
    expect(generativeLabel({ mode: 'extend', prompt: '' })).toBe('Extended');
  });

  it('always sends Frameleaf Cloud some words, at most 2,000 characters', () => {
    expect(cloudInstruction('extend', '')).not.toBe('');
    expect(cloudInstruction('relight', '  ')).toBe('soft natural light');
    expect(cloudInstruction('instruct', 'x'.repeat(3000))).toHaveLength(2000);
  });

  it('finds the marked box and the extended canvas', () => {
    const mask = Buffer.alloc(10 * 10);
    expect(markedBox(mask, 10, 10)).toBeNull();
    mask[3 * 10 + 4] = 1;
    mask[6 * 10 + 7] = 255;
    expect(markedBox(mask, 10, 10)).toEqual({ left: 4, top: 3, right: 8, bottom: 7 });
    expect(extendCanvas(400, 300, { aspect: '1:1' })).toEqual({ width: 400, height: 400, left: 0, top: 50 });
    expect(extendCanvas(400, 300, { left: 0.5 })).toEqual({ width: 600, height: 300, left: 200, top: 0 });
  });

  it('sends the whole photo when nothing is masked and scales the result back to its size', async () => {
    const prepared = await prepareCloudGenerative({ mode: 'relight', picture: await solid(320, 200, [200, 0, 0]) });
    expect(prepared.mask).toBeNull();
    expect(prepared.plan).toEqual({
      sent: { width: 320, height: 200 },
      canvas: { width: 320, height: 200 },
      box: { left: 0, top: 0 },
      area: { width: 320, height: 200 },
    });
    expect((await sharp(prepared.photo).metadata()).format).toBe('jpeg');
    const master = await pixels(
      await assembleCloudGenerative({
        output: await cloudOutput(320, 200),
        plan: prepared.plan,
        base: prepared.base,
        mask: null,
      }),
    );
    expect([master.width, master.height]).toEqual([320, 200]);
    expect(master.at(10, 10)).toEqual([0, 255, 0]);
  });

  it('crops around a masked area and keeps every pixel outside the mask exactly', async () => {
    const picture = await solid(1000, 800, [200, 0, 0]);
    const mask = await maskOf(1000, 800, { left: 500, top: 400, width: 100, height: 100 });
    const prepared = await prepareCloudGenerative({ mode: 'instruct', picture, mask });
    // the area plus its 64-pixel margin is what goes
    expect(prepared.plan.box).toEqual({ left: 436, top: 336 });
    expect(prepared.plan.sent).toEqual({ width: 228, height: 228 });
    const master = await pixels(
      await assembleCloudGenerative({
        output: await cloudOutput(228, 228),
        plan: prepared.plan,
        base: prepared.base,
        mask: prepared.mask,
      }),
    );
    expect([master.width, master.height]).toEqual([1000, 800]);
    expect(master.at(550, 450)).toEqual([0, 255, 0]);
    expect(master.at(450, 350)).toEqual([200, 0, 0]);
    expect(master.at(10, 10)).toEqual([200, 0, 0]);
  });

  it('refuses a mask that marks nothing', async () => {
    const picture = await solid(100, 100, [0, 0, 0]);
    const mask = await maskOf(100, 100, { left: 0, top: 0, width: 0, height: 0 });
    await expect(prepareCloudGenerative({ mode: 'sky', picture, mask })).rejects.toThrow('marks nothing');
  });

  it('extends onto a new canvas and puts the photo back untouched', async () => {
    const picture = await solid(400, 300, [200, 0, 0]);
    const prepared = await prepareCloudGenerative({ mode: 'extend', picture, extend: { aspect: '1:1' } });
    expect(prepared.plan.sent).toEqual({ width: 400, height: 400 });
    const sentMask = await pixels(await sharp(prepared.mask!).toColourspace('srgb').png().toBuffer());
    expect(sentMask.at(200, 10)[0]).toBe(255);
    expect(sentMask.at(200, 200)[0]).toBe(0);
    const master = await pixels(
      await assembleCloudGenerative({
        output: await cloudOutput(400, 400),
        plan: prepared.plan,
        base: prepared.base,
        mask: prepared.mask,
      }),
    );
    expect([master.width, master.height]).toEqual([400, 400]);
    expect(master.at(200, 10)).toEqual([0, 255, 0]);
    expect(master.at(200, 200)).toEqual([200, 0, 0]);
  });

  it('refuses an Extend that adds no picture, which Frameleaf Cloud would charge for and fail', async () => {
    const picture = await solid(400, 400, [0, 0, 0]);
    await expect(prepareCloudGenerative({ mode: 'extend', picture, extend: { aspect: '1:1' } })).rejects.toThrow(
      'already this shape',
    );
  });

  it('places a subject from another photo and blends only around it', async () => {
    const picture = await solid(600, 400, [0, 0, 200]);
    const reference = await solid(200, 200, [255, 255, 0]);
    const referenceMask = await maskOf(200, 200, { left: 50, top: 50, width: 100, height: 100 });
    const prepared = await prepareCloudGenerative({
      mode: 'transfer',
      picture,
      reference,
      referenceMask,
      placement: [0.5, 0.5, 0.25, 0.25],
    });
    expect(prepared.reference).not.toBeNull();
    const base = await pixels(prepared.base);
    // the subject stands in its box (300..450 across, 200..300 down), centred and on the bottom edge
    expect(base.at(375, 280)).toEqual([255, 255, 0]);
    expect(base.at(10, 10)).toEqual([0, 0, 200]);
    const master = await pixels(
      await assembleCloudGenerative({
        output: await cloudOutput(prepared.plan.sent.width, prepared.plan.sent.height),
        plan: prepared.plan,
        base: prepared.base,
        mask: prepared.mask,
      }),
    );
    expect(master.at(10, 10)).toEqual([0, 0, 200]);
    expect(master.at(375, 250)).toEqual([0, 255, 0]);
  });
});
