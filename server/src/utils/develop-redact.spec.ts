import { describe, expect, it } from 'vitest';
import {
  type AssetDevelopCleanup,
  AssetDevelopCleanupMethod,
  AssetDevelopCleanupSchema,
} from 'src/dtos/asset-develop.dto.js';
import { HdrAssetDevelopRecipeSchema } from 'src/dtos/asset-develop.dto.js';
import { AssetDevelopRedactStyle } from 'src/queue/develop-values.js';
import {
  applyDevelopCleanup,
  developCleanupOrder,
  hasDevelopRedact,
  normalizeDevelopCleanup,
  redactBlockPixels,
  redactLastBlock,
} from 'src/utils/develop-cleanup.js';
import {
  DEVELOP_REDACT_RENDERER_VERSION,
  DEVELOP_RENDERER_VERSION,
  developRendererVersion,
} from 'src/utils/develop-recipe.js';

/**
 * FL-828 (renderer `frameleaf-develop/6`): the Clean Up method `redact`. A redacted area keeps
 * nothing finer than one colour per block (blur, pixelate) or nothing at all (solid), has a hard
 * edge, and runs before and after every other Clean Up operation.
 */
const W = 100;
const H = 80;
const info = { width: W, height: H, channels: 3 as const };
const noise = (seed: number) => {
  const data = new Uint8Array(W * H * 3);
  // xorshift32: integer-only, so the same bytes on every machine
  let state = seed;
  for (let index = 0; index < data.length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    data[index] = (state >>> 0) % 256;
  }
  return data;
};
const at = (x: number, y: number) => (y * W + x) * 3;
const op = (partial: Partial<AssetDevelopCleanup>) => normalizeDevelopCleanup([{ id: 'r', ...partial }])[0];
const region = { x: 0.2, y: 0.25, w: 0.4, h: 0.5 };
// the pixels whose centres the region covers
const inside = (x: number, y: number) =>
  x + 0.5 > region.x * W &&
  x + 0.5 < (region.x + region.w) * W &&
  y + 0.5 > region.y * H &&
  y + 0.5 < (region.y + region.h) * H;

describe('Redact (FL-828)', () => {
  it('normalizes with a hard edge, blur and strength 50 by default, and leaves other methods alone', () => {
    const redact = op({ method: AssetDevelopCleanupMethod.Redact, region, feather: 60 });
    expect(redact).toMatchObject({ method: 'redact', feather: 0, style: 'blur', strength: 50 });
    expect(
      op({ method: AssetDevelopCleanupMethod.Redact, region, style: 'bogus' as never, strength: 900 }),
    ).toMatchObject({ style: 'blur', strength: 100 });
    const pixelate = op({ method: AssetDevelopCleanupMethod.Pixelate, region, feather: 60 });
    expect(pixelate.feather).toBe(60);
    expect(pixelate).not.toHaveProperty('style');
    expect(pixelate).not.toHaveProperty('strength');
  });

  it('accepts style and strength in the API schema and refuses a strength out of range', () => {
    const base = { id: 'r', method: 'redact', region };
    expect(AssetDevelopCleanupSchema.safeParse({ ...base, style: 'solid', strength: 1 }).success).toBe(true);
    expect(AssetDevelopCleanupSchema.safeParse({ ...base, strength: 0 }).success).toBe(false);
    expect(AssetDevelopCleanupSchema.safeParse({ ...base, style: 'smudge' }).success).toBe(false);
  });

  it('sizes blocks from the area too, so a close-up face is as hidden as a small one', () => {
    const image = { width: 4000, height: 3000 };
    // a 2000 px face: 12 blocks across at strength 1, 3 at 100
    expect(redactBlockPixels(1, image, { width: 2000, height: 2400 })).toBe(167);
    expect(redactBlockPixels(100, image, { width: 2000, height: 2400 })).toBe(667);
    // a small area keeps the image-wide size
    expect(redactBlockPixels(1, image, { width: 120, height: 120 })).toBe(30);
  });

  it('folds a thin last block into the one before it', () => {
    expect(redactLastBlock(100, 30)).toBe(2); // 30, 30, 40: the 10 px sliver joins the third block
    expect(redactLastBlock(110, 30)).toBe(3); // 30, 30, 30, 20: half a block or more stays its own
    expect(redactLastBlock(20, 30)).toBe(0);
  });

  it('leaves no pixel of its own at the image edge', () => {
    // strength 69 gives 3 px blocks here, so 100 px leaves a 1 px last block
    expect(redactBlockPixels(69, { width: W, height: H }, { width: 10, height: H })).toBe(3);
    const data = new Uint8Array(W * H * 3);
    for (let index = 0; index < data.length; index += 3) data[index] = 10;
    // a bright last column the area covers
    for (let y = 0; y < H; y += 1) data[at(W - 1, y)] = 250;
    const result = applyDevelopCleanup(data, info, [
      op({
        method: AssetDevelopCleanupMethod.Redact,
        region: { x: 0.9, y: 0, w: 0.1, h: 1 },
        style: AssetDevelopRedactStyle.Pixelate,
        strength: 69,
      }),
    ]);
    expect(result[at(W - 1, 0)]).toBeLessThan(250);
  });

  it('makes its area opaque, so the shape of transparent text does not survive', () => {
    const data = new Uint8Array(W * H * 4);
    for (let index = 0; index < data.length; index += 4) data[index + 3] = (index / 4) % 7 === 0 ? 255 : 0;
    const result = applyDevelopCleanup(data, { width: W, height: H, channels: 4 }, [
      op({ method: AssetDevelopCleanupMethod.Redact, region, style: AssetDevelopRedactStyle.Solid }),
    ]);
    const alpha = (x: number, y: number) => result[(y * W + x) * 4 + 3];
    expect(alpha(40, 40)).toBe(255);
    expect(alpha(41, 40)).toBe(255);
    // outside the area nothing changes
    expect(alpha(1, 0)).toBe(0);
  });

  it('is refused in HDR versions, whose renderers predate it', () => {
    const hdr = {
      version: 6,
      renderer: 'frameleaf-develop-hdr/4',
      cleanup: [{ id: 'r', method: 'redact', region }],
    };
    expect(HdrAssetDevelopRecipeSchema.safeParse(hdr).success).toBe(false);
    expect(
      HdrAssetDevelopRecipeSchema.safeParse({ ...hdr, cleanup: [{ id: 'p', method: 'pixelate', region }] }).success,
    ).toBe(true);
  });

  it('sizes blocks from 1% to 5% of the shorter side', () => {
    expect(redactBlockPixels(1, { width: 4000, height: 3000 })).toBe(30);
    expect(redactBlockPixels(100, { width: 4000, height: 3000 })).toBe(150);
    expect(redactBlockPixels(undefined, { width: 4000, height: 3000 })).toBe(
      redactBlockPixels(50, { width: 4000, height: 3000 }),
    );
  });

  it('solid covers every pixel the area touches, even with a soft brush, and nothing outside', () => {
    const original = noise(7);
    const strokes = [{ points: [[0.5, 0.5]] as [number, number][], radius: 0.1, erase: false }];
    const result = applyDevelopCleanup(new Uint8Array(original), info, [
      op({ method: AssetDevelopCleanupMethod.Redact, strokes, style: AssetDevelopRedactStyle.Solid, feather: 100 }),
    ]);
    const radius = 0.1 * Math.min(W, H);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const distance = Math.hypot(x + 0.5 - W / 2, y + 0.5 - H / 2);
        const pixel = [...result.slice(at(x, y), at(x, y) + 3)];
        if (distance < radius - 0.01) expect(pixel).toEqual([0, 0, 0]);
        if (distance > radius + 0.01) expect(pixel).toEqual([...original.slice(at(x, y), at(x, y) + 3)]);
      }
    }
  });

  it.each([AssetDevelopRedactStyle.Blur, AssetDevelopRedactStyle.Pixelate])(
    '%s keeps nothing finer than one colour per block: rearranging pixels inside a block changes nothing',
    (style) => {
      const block = redactBlockPixels(50, { width: W, height: H }, { width: region.w * W, height: region.h * H });
      const a = noise(11);
      const b = new Uint8Array(a);
      // swap two pixels inside one block that lies wholly in the area: the block's mean is unchanged
      const bx = Math.ceil((region.x * W) / block) * block;
      const by = Math.ceil((region.y * H) / block) * block;
      for (let c = 0; c < 3; c += 1) {
        const first = b[at(bx, by) + c];
        b[at(bx, by) + c] = b[at(bx + 1, by + 1) + c];
        b[at(bx + 1, by + 1) + c] = first;
      }
      expect(b).not.toEqual(a);
      const redact = [op({ method: AssetDevelopCleanupMethod.Redact, region, style })];
      expect(applyDevelopCleanup(b, info, redact)).toEqual(applyDevelopCleanup(a, info, redact));
    },
  );

  it('changes every pixel inside the area and none outside', () => {
    const original = noise(3);
    const result = applyDevelopCleanup(new Uint8Array(original), info, [
      op({ method: AssetDevelopCleanupMethod.Redact, region, style: AssetDevelopRedactStyle.Blur }),
    ]);
    let changed = 0;
    let total = 0;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const before = [...original.slice(at(x, y), at(x, y) + 3)];
        const after = [...result.slice(at(x, y), at(x, y) + 3)];
        if (inside(x, y)) {
          total += 1;
          if (after.join(',') !== before.join(',')) changed += 1;
        } else {
          expect(after).toEqual(before);
        }
      }
    }
    // random noise blurred to block colours: (almost) no pixel keeps its exact value
    expect(changed / total).toBeGreaterThan(0.95);
  });

  it('runs before the other operations, so a clone from the hidden area copies the hidden version', () => {
    const original = noise(5);
    const redact = op({ method: AssetDevelopCleanupMethod.Redact, region, style: AssetDevelopRedactStyle.Solid });
    const target = { x: 0.62, y: 0.25, w: 0.3, h: 0.5 };
    // clone into the target from the redacted area, 0.4 of the width to the left; listed after Redact
    const clone = normalizeDevelopCleanup([
      { id: 'c', method: AssetDevelopCleanupMethod.Clone, region: target, source: { dx: -0.4, dy: 0 } },
    ])[0];
    const result = applyDevelopCleanup(new Uint8Array(original), info, [clone, redact]);
    // a target pixel whose source lies inside the redacted area is black, not the original face
    expect([...result.slice(at(70, 40), at(70, 40) + 3)]).toEqual([0, 0, 0]);
  });

  it('runs after the other operations, so nothing listed later paints over it', () => {
    const original = noise(9);
    const redact = op({ method: AssetDevelopCleanupMethod.Redact, region, style: AssetDevelopRedactStyle.Solid });
    const clone = normalizeDevelopCleanup([
      { id: 'c', method: AssetDevelopCleanupMethod.Clone, region, source: { dx: 0.35, dy: 0 } },
    ])[0];
    const result = applyDevelopCleanup(new Uint8Array(original), info, [redact, clone]);
    expect([...result.slice(at(40, 40), at(40, 40) + 3)]).toEqual([0, 0, 0]);
  });

  it('keeps the order of everything else, and runs Redact once when nothing else is enabled', () => {
    const [a, b] = normalizeDevelopCleanup([
      { id: 'a', method: AssetDevelopCleanupMethod.Pixelate, region },
      { id: 'b', method: AssetDevelopCleanupMethod.Pixelate, region: { x: 0, y: 0, w: 0.1, h: 0.1 } },
    ]);
    const redact = op({ method: AssetDevelopCleanupMethod.Redact, region });
    expect(developCleanupOrder([a, b]).map((item) => item.id)).toEqual(['a', 'b']);
    expect(developCleanupOrder([a, redact, b]).map((item) => item.id)).toEqual(['r', 'a', 'b', 'r']);
    expect(developCleanupOrder([{ ...a, enabled: false }, redact]).map((item) => item.id)).toEqual(['r', 'a']);
  });

  it('hides the area in the HDR (linear float) path too', () => {
    const data = new Float32Array(W * H * 4).fill(0.8);
    const result = applyDevelopCleanup(
      data,
      { width: W, height: H, channels: 4 },
      [op({ method: AssetDevelopCleanupMethod.Redact, region, style: AssetDevelopRedactStyle.Solid })],
      new Map(),
      1 << 30,
    );
    const index = (40 * W + 40) * 4;
    // colour gone and the area made opaque
    expect([...result.slice(index, index + 4)]).toEqual([0, 0, 0, 1]);
  });

  it('renders as frameleaf-develop/6 only when the recipe holds a Redact operation', () => {
    expect(DEVELOP_RENDERER_VERSION).toBe('frameleaf-develop/5');
    expect(developRendererVersion({ cleanup: [{ id: 'a', method: 'pixelate' }] })).toBe(DEVELOP_RENDERER_VERSION);
    expect(developRendererVersion({})).toBe(DEVELOP_RENDERER_VERSION);
    expect(developRendererVersion({ cleanup: [{ id: 'a', method: 'redact' }] })).toBe(DEVELOP_REDACT_RENDERER_VERSION);
    expect(hasDevelopRedact('nope')).toBe(false);
  });
});
