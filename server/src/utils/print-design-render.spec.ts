import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  designFilePpi,
  encodeWithin,
  renderDesignFile,
  renderProof,
  renderSide,
} from 'src/utils/print-design-render.js';
import {
  type DesignImage,
  type DesignSide,
  type PrintDesign,
  type StoreArea,
  type StoreProductFacts,
} from 'src/utils/print-design.js';
import { type PrintPicture } from 'src/utils/print-render.js';

const PHOTO = '5b1c0d2e-0000-4000-8000-0000000000a1';
const image = (extra: Partial<DesignImage> = {}): DesignImage => ({
  t: 'image',
  assetId: PHOTO,
  box: [0, 0, 1, 1],
  zoom: 1,
  panX: 0.5,
  panY: 0.5,
  turn: 0,
  shape: 'rect',
  ...extra,
});
const side = (areaId: string, elements: DesignSide['elements'] = [image()], page = 0): DesignSide => ({
  areaId: areaId as DesignSide['areaId'],
  page,
  background: null,
  layout: null,
  elements,
});
const area = (id: string, widthMm: number, heightMm: number, bleedMm = 4, pages = 1): StoreArea => ({
  id,
  widthMm,
  heightMm,
  bleedMm,
  safeMm: 4,
  shape: 'rect',
  pages,
});
const product = (
  designer: StoreProductFacts['designer'],
  fileKind: StoreProductFacts['fileKind'],
  areas: StoreArea[],
  productId = 'x',
): StoreProductFacts => ({ productId, designer, fileKind, areas });
const design = (sides: DesignSide[], extra: Partial<PrintDesign> = {}): PrintDesign => ({
  version: 1,
  productId: 'x',
  variantId: 'x-1',
  turned: false,
  sides,
  ...extra,
});

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const WHITE = [255, 255, 255];
/** 400 × 200: red, green over blue, yellow, a quarter each. */
let quarters: Buffer;
let photos: Map<string, PrintPicture>;
let folder: string;

const px = (mm: number, ppi = 300) => Math.round((mm / 25.4) * ppi);
async function pixel(picture: Buffer, x: number, y: number) {
  const { data, info } = await sharp(picture).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.round(y) * info.width + Math.round(x)) * info.channels;
  return [...data.subarray(at, at + 4)];
}
const near = (actual: number[], expected: number[]) =>
  expect(expected.every((value, index) => Math.abs(value - actual[index]) < 12) || actual).toBe(true);
/** Each page's size in points, from the file itself. */
const pdfPages = (pdf: Buffer) =>
  pdf
    .toString('latin1')
    .matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)
    .map(([, w, h]) => [Math.round((Number(w) / 72) * 25.4), Math.round((Number(h) / 72) * 25.4)])
    .toArray();

beforeAll(async () => {
  const block = (rgb: number[]) =>
    sharp({ create: { width: 200, height: 100, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } })
      .png()
      .toBuffer();
  quarters = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#000' } })
    .composite([
      { input: await block(RED), left: 0, top: 0 },
      { input: await block(GREEN), left: 200, top: 0 },
      { input: await block(BLUE), left: 0, top: 100 },
      { input: await block(YELLOW), left: 200, top: 100 },
    ])
    .withExif({ IFD0: { Copyright: 'SECRET PLACE' } })
    .png()
    .toBuffer();
  photos = new Map([[PHOTO, (use) => use(quarters)]]);
  folder = await mkdtemp(path.join(tmpdir(), 'print-design-'));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

describe('renderSide', () => {
  const options = { bleed: false, transparent: true, format: 'png' as const };
  const square = area('front', 254, 254, 0);

  it('puts a photo where pan, zoom and turn say, within two pixels', async () => {
    // 100 pixels per inch × 10 in. The photo covers the square at 5 ×; its left half shows.
    const left = await renderSide(side('front', [image({ panX: 0 })]), square, photos, 100, options);
    near(await pixel(left, 500, 497), RED);
    near(await pixel(left, 500, 503), BLUE);
    const middle = await renderSide(side('front'), square, photos, 100, options);
    near(await pixel(middle, 497, 250), RED);
    near(await pixel(middle, 503, 250), GREEN);
    const zoomed = await renderSide(
      side('front', [image({ zoom: 2, panX: 1, panY: 1 })]),
      square,
      photos,
      100,
      options,
    );
    near(await pixel(zoomed, 2, 2), YELLOW);
    // a quarter clockwise: blue comes to the top left
    const turned = await renderSide(side('front', [image({ turn: 90 })]), square, photos, 100, options);
    near(await pixel(turned, 250, 250), BLUE);
    near(await pixel(turned, 750, 250), RED);
    near(await pixel(turned, 250, 750), YELLOW);
  });

  it('cuts a photo to its shape and leaves the rest clear', async () => {
    for (const [shape, corner] of [
      ['circle', [110, 110]],
      ['round', [101, 101]],
      ['heart', [500, 101]],
    ] as const) {
      const picture = await renderSide(
        side('front', [image({ box: [0.1, 0.1, 0.8, 0.8], shape })]),
        square,
        photos,
        100,
        options,
      );
      expect((await pixel(picture, corner[0], corner[1]))[3], shape).toBe(0);
      expect((await pixel(picture, 350, 400))[3], shape).toBe(255);
      expect((await pixel(picture, 50, 50))[3], shape).toBe(0);
    }
  });

  it('runs a photo at the edge on through the bleed, and one inside not', async () => {
    const bleeding = area('front', 254, 254, 25.4);
    const full = await renderSide(side('front'), bleeding, photos, 100, { ...options, bleed: true });
    expect(await sharp(full).metadata()).toMatchObject({ width: 1200, height: 1200 });
    near(await pixel(full, 1, 1), RED);
    const inset = await renderSide(side('front', [image({ box: [0.1, 0.1, 0.8, 0.8] })]), bleeding, photos, 100, {
      ...options,
      bleed: true,
    });
    expect((await pixel(inset, 195, 600))[3]).toBe(0);
    expect((await pixel(inset, 205, 600))[3]).toBe(255);
  });

  it('draws words around their middle, in their colour, on the background', async () => {
    const text = { t: 'text' as const, text: 'I', x: 0.5, y: 0.5, size: 0.5, color: '#0000ff', font: 'sans' as const };
    const picture = await renderSide({ ...side('front', [text]), background: '#ffff00' }, square, photos, 100, options);
    near(await pixel(picture, 500, 500), BLUE);
    near(await pixel(picture, 300, 500), YELLOW);
    // words that run off the side are cut, not an error
    await renderSide(side('front', [{ ...text, text: 'W'.repeat(40), y: 0 }]), square, photos, 100, options);
    await renderSide(side('front', [{ ...text, text: ' ' }]), square, photos, 100, options);
  });
});

describe('renderDesignFile', () => {
  it.each([
    ['flat', 'jpeg', area('front', 130, 180)],
    ['flat', 'jpeg', area('front', 200, 200, 32)],
    ['wrap', 'png', area('wrap', 200, 80)],
    ['free', 'png', area('front', 200, 240, 0)],
  ] as const)(
    'makes a %s %s at 300 pixels per inch with its bleed, and nothing about the photo',
    async (designer, kind, at) => {
      const out = path.join(folder, `${designer}-${at.widthMm}.${kind}`);
      await renderDesignFile(design([side(at.id)]), product(designer, kind, [at]), photos, out);
      const file = await readFile(out);
      expect(await sharp(file).metadata()).toMatchObject({
        format: kind,
        width: px(at.widthMm + 2 * at.bleedMm),
        height: px(at.heightMm + 2 * at.bleedMm),
        hasAlpha: kind === 'png',
      });
      expect((await sharp(file).metadata()).exif).toBeUndefined();
      expect(file.includes('SECRET PLACE')).toBe(false);
    },
  );

  it('keeps clothing clear where nothing is drawn', async () => {
    const out = path.join(folder, 'tee.png');
    const shirt = product('free', 'png', [area('front', 50, 50, 0)]);
    await renderDesignFile(design([side('front', [image({ box: [0.2, 0.2, 0.5, 0.5] })])]), shirt, photos, out);
    expect((await pixel(await readFile(out), 5, 5))[3]).toBe(0);
  });

  it('turns a print on its side', async () => {
    const out = path.join(folder, 'turned.jpg');
    const print = product('flat', 'jpeg', [area('front', 50, 70)]);
    await renderDesignFile(design([side('front')], { turned: true }), print, photos, out);
    expect(await sharp(out).metadata()).toMatchObject({ width: px(78), height: px(58) });
  });

  it('draws the largest sizes at fewer pixels, so a small server can', () => {
    expect(designFilePpi(area('front', 300, 400))).toBe(300);
    const ppi = designFilePpi(area('front', 700, 1000));
    expect(ppi).toBeGreaterThan(180);
    expect(px(708, ppi) * px(1008, ppi)).toBeLessThanOrEqual(41_000_000);
  });

  const pages = async (input: PrintDesign, facts: StoreProductFacts) => {
    const out = path.join(folder, `${facts.productId}.pdf`);
    await renderDesignFile(input, facts, photos, out);
    return pdfPages(await readFile(out));
  };

  it('makes a card of two pages', async () => {
    const flat = product('card', 'pdf', [area('front', 105, 148), area('back', 105, 148)], 'postcard');
    expect(await pages(design([side('front')]), flat)).toEqual([
      [113, 156],
      [113, 156],
    ]);
  });

  it('opens a folded card to twice its width, or its height when turned', async () => {
    const folded = product(
      'card',
      'pdf',
      ['front', 'inside', 'back'].map((id) => area(id, 105, 148)),
      'folded',
    );
    expect(await pages(design([side('front')]), folded)).toEqual([
      [218, 156],
      [218, 156],
    ]);
    expect(await pages(design([side('front')], { turned: true }), folded)).toEqual([
      [156, 218],
      [156, 218],
    ]);
  });

  it('makes a calendar of its cover, twelve months and, on a wall, its back', async () => {
    const calendar = { year: 2027, start: 6, region: 'CA', weekStart: 1 as const };
    const sides = [side('cover'), ...Array.from({ length: 12 }, (_, page) => side('month', [image()], page))];
    const wall = product(
      'calendar',
      'pdf',
      [area('cover', 60, 90), area('month', 60, 90, 4, 12), area('back', 60, 90)],
      'wallcal',
    );
    expect(await pages(design(sides, { calendar }), wall)).toEqual(Array.from({ length: 14 }, () => [68, 98]));
    const desk = product('calendar', 'pdf', [area('cover', 105, 50), area('month', 105, 50, 4, 12)], 'deskcal');
    expect(await pages(design(sides, { calendar }), desk)).toHaveLength(13);
  });

  it('makes a book of its cover and every page the lab prints', async () => {
    const book = product('book', 'pdf', [area('cover', 50, 50, 3), area('page', 50, 50, 3, 28)], 'hardbook');
    expect(await pages(design([side('cover'), side('page'), side('page', [image()], 13)]), book)).toEqual(
      Array.from({ length: 31 }, () => [56, 56]),
    );
  });
});

describe('encodeWithin', () => {
  it('lowers the quality only as far as it must, so a thick book is never too large for Cloud', async () => {
    const noise = {
      create: {
        width: 800,
        height: 800,
        channels: 3 as const,
        background: '#888',
        noise: { type: 'gaussian' as const, mean: 128, sigma: 40 },
      },
    };
    const { data, info } = await sharp(noise).raw().toBuffer({ resolveWithObject: true });
    const best = await encodeWithin({ data, info }, Infinity);
    const small = await encodeWithin({ data, info }, best.length * 0.7);
    expect(small.length).toBeLessThanOrEqual(best.length * 0.7);
    expect(small.length).toBeGreaterThan(best.length * 0.3);
  });
});

describe('renderProof', () => {
  it('is the print cut at the trim, 900 pixels along its long side', async () => {
    const facts = product('flat', 'jpeg', [area('front', 100, 200, 10)]);
    const proof = await renderProof(design([side('front')]), facts, 0, photos);
    expect(await sharp(proof).metadata()).toMatchObject({ format: 'webp', width: 450, height: 900, hasAlpha: false });
    const out = path.join(folder, 'proof.jpg');
    await renderDesignFile(design([side('front')]), facts, photos, out);
    const print = await sharp(out).metadata();
    const bleed = px(10);
    const cut = await sharp(out)
      .extract({ left: bleed, top: bleed, width: print.width - 2 * bleed, height: print.height - 2 * bleed })
      .resize(450, 900, { fit: 'fill' })
      .png()
      .toBuffer();
    for (const [x, y] of [
      [215, 200],
      [235, 200],
      [100, 438],
      [100, 462],
    ]) {
      near(await pixel(proof, x, y), (await pixel(cut, x, y)).slice(0, 3));
    }
  });

  it('shows a month with its days', async () => {
    const facts = product('calendar', 'pdf', [area('month', 210, 300, 4, 12)], 'wallcal');
    const calendar = { year: 2027, start: 0, region: 'No holidays', weekStart: 0 as const };
    const proof = await renderProof(design([side('month')], { calendar }), facts, 0, photos);
    expect(await sharp(proof).metadata()).toMatchObject({ width: 630, height: 900 });
    near(await pixel(proof, 5, 540), BLUE);
    near(await pixel(proof, 5, 575), WHITE);
    const days = await sharp(proof).extract({ left: 0, top: 570, width: 630, height: 330 }).greyscale().stats();
    expect(days.channels[0].min).toBeLessThan(80);
  });
});
