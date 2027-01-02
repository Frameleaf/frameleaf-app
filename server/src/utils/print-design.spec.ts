import { describe, expect, it } from 'vitest';
import {
  type DesignImage,
  type DesignText,
  type PrintDesign,
  PrintDesignSchema,
  type StoreProductFacts,
  bookLabPages,
  checkDesign,
  designAreas,
  designAssetIds,
  designProblem,
  fitPhoto,
} from 'src/utils/print-design.js';

const PHOTO = '5b1c0d2e-0000-4000-8000-0000000000a1';
const OTHER = '5b1c0d2e-0000-4000-8000-0000000000a2';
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
const words = (extra: Partial<DesignText> = {}): DesignText => ({
  t: 'text',
  text: 'Hello',
  x: 0.5,
  y: 0.5,
  size: 0.1,
  color: '#142026',
  font: 'sans',
  ...extra,
});
const area = (id: string, widthMm: number, heightMm: number, extra = {}) => ({
  id,
  widthMm,
  heightMm,
  bleedMm: 4,
  safeMm: 4,
  shape: 'rect' as const,
  pages: 1,
  ...extra,
});
const print: StoreProductFacts = {
  productId: 'prints',
  designer: 'flat',
  fileKind: 'jpeg',
  areas: [area('front', 130, 180)],
};
const design = (elements: (DesignImage | DesignText)[], extra: Partial<PrintDesign> = {}): PrintDesign => ({
  version: 1,
  productId: 'prints',
  variantId: 'prints-13x18-lustre',
  turned: false,
  sides: [{ areaId: 'front', page: 0, background: '#ffffff', layout: null, elements }],
  ...extra,
});
const big = new Map([[PHOTO, { width: 6000, height: 4000 }]]);
const codes = (issues: ReturnType<typeof checkDesign>) => issues.map(({ level, code }) => `${level}:${code}`);

describe('PrintDesignSchema', () => {
  it('takes a good design', () => {
    expect(PrintDesignSchema.safeParse(design([image(), words()])).success).toBe(true);
  });

  const side = design([]).sides[0];
  it.each([
    ['a box past the edge', design([image({ box: [0.5, 0, 0.6, 1] })])],
    ['a position over 1', design([words({ x: 1.2 })])],
    ['a size below 0', design([words({ size: -0.1 })])],
    ['over 200 sides', design([], { sides: Array.from({ length: 201 }, (_, page) => ({ ...side, page })) })],
    ['over 40 elements on a side', design(Array.from({ length: 41 }, () => image()))],
    ['over 500 characters', design([words({ text: 'a'.repeat(501) })])],
    ['the same side twice', design([], { sides: [side, side] })],
    ['a colour that is not one', design([words({ color: 'red"/><script>' })])],
  ])('refuses %s', (_, input) => {
    expect(PrintDesignSchema.safeParse(input).success).toBe(false);
  });
});

describe('a design full of words', () => {
  const full = (count: number) => {
    const input = design([]);
    input.sides[0].elements = Array.from({ length: count }, () => ({ ...words(), text: 'word '.repeat(100) }));
    return input;
  };
  it('is refused above twenty thousand characters', () => {
    expect(PrintDesignSchema.safeParse(full(40)).success).toBe(true);
    const sides = [full(40).sides[0], { ...full(1).sides[0], areaId: 'back' as const }];
    expect(PrintDesignSchema.safeParse({ ...full(0), sides }).success).toBe(false);
  });
});

describe('designAreas', () => {
  it('turns a sheet sideways', () => {
    expect(designAreas(print, true)[0]).toMatchObject({ widthMm: 180, heightMm: 130 });
  });

  it('gives a book double pages', () => {
    const areas = designAreas(
      {
        productId: 'hardbook',
        designer: 'book',
        fileKind: 'pdf',
        areas: [area('cover', 200, 200, { bleedMm: 3 }), area('page', 200, 200, { bleedMm: 3, pages: 28 })],
      },
      false,
    );
    expect(areas[1]).toMatchObject({ id: 'page', widthMm: 400, heightMm: 200, pages: 99 });
  });

  it('keeps room for the days beside or under a month’s picture', () => {
    const calendar = (productId: string, width: number, height: number) =>
      designAreas(
        { productId, designer: 'calendar', fileKind: 'pdf', areas: [area('month', width, height, { pages: 12 })] },
        false,
      )[0];
    expect(calendar('wallcal', 210, 300)).toMatchObject({ widthMm: 210, heightMm: 186 });
    expect(calendar('deskcal', 210, 99)).toMatchObject({ widthMm: 120, heightMm: 99 });
  });
});

describe('designProblem', () => {
  const calendar = { year: 2027, start: 0, region: 'No holidays', weekStart: 0 as const };
  it.each([
    ['a side the product has not', design([], { sides: [{ ...design([]).sides[0], areaId: 'back' }] }), print],
    ['a page past the last', design([], { sides: [{ ...design([]).sides[0], page: 1 }] }), print],
    ['a turned mug', design([], { turned: true }), { ...print, designer: 'wrap' as const }],
    ['a print with months', design([], { calendar }), print],
    ['a calendar without a first month', design([]), { ...print, designer: 'calendar' as const }],
    ['a product with no confirmed sides', design([]), { ...print, areas: [] }],
  ])('refuses %s', (_, input, product) => {
    expect(designProblem(input, product)).toEqual(expect.any(String));
  });

  it('takes a design that fits', () => {
    expect(designProblem(design([image()], { turned: true }), print)).toBeNull();
  });
});

describe('bookLabPages', () => {
  it('has a blank first and last page around the spreads, and never fewer than 28', () => {
    const spread = (page: number) => ({ ...design([]).sides[0], areaId: 'page' as const, page });
    expect(bookLabPages(design([], { sides: [spread(0)] }))).toBe(28);
    expect(bookLabPages(design([], { sides: [spread(12)] }))).toBe(28);
    expect(bookLabPages(design([], { sides: [spread(13)] }))).toBe(30);
    expect(bookLabPages(design([], { sides: [spread(98)] }))).toBe(200);
  });
});

describe('fitPhoto', () => {
  it('covers the box, and pan places what is left over', () => {
    expect(fitPhoto(image({ panX: 0 }), { width: 100, height: 100 }, { width: 400, height: 200 })).toEqual({
      scale: 0.5,
      left: 0,
      top: 0,
      width: 200,
      height: 200,
    });
    expect(fitPhoto(image({ panX: 1, zoom: 2 }), { width: 100, height: 100 }, { width: 400, height: 200 })).toEqual({
      scale: 1,
      left: 300,
      top: 50,
      width: 100,
      height: 100,
    });
  });
});

describe('checkDesign', () => {
  it('has nothing to say about a good design', () => {
    expect(checkDesign(design([image(), words()]), print, big)).toEqual([]);
  });

  it('stops at an empty space, a photo that is gone and a front with nothing on it', () => {
    expect(codes(checkDesign(design([image({ assetId: null })]), print, big))).toEqual(['stop:empty']);
    expect(codes(checkDesign(design([image({ assetId: OTHER })]), print, big))).toEqual(['stop:empty']);
    expect(codes(checkDesign(design([]), print, big))).toEqual(['stop:empty']);
    expect(codes(checkDesign(design([], { sides: [] }), print, big))).toEqual(['stop:empty']);
  });

  it('stops at a missing calendar month', () => {
    const calendar: StoreProductFacts = {
      productId: 'wallcal',
      designer: 'calendar',
      fileKind: 'pdf',
      areas: [area('cover', 210, 297), area('month', 210, 297, { pages: 12 }), area('back', 210, 297)],
    };
    const sides = [
      { ...design([image()]).sides[0], areaId: 'cover' as const },
      ...Array.from({ length: 11 }, (_, page) => ({ ...design([image()]).sides[0], areaId: 'month' as const, page })),
    ];
    const issues = checkDesign(design([], { sides }), calendar, big);
    expect(issues).toEqual([{ sideIndex: -1, areaId: 'month', page: 11, level: 'stop', code: 'empty' }]);
  });

  it('lets the back of a card and a book’s pages stay blank', () => {
    const card: StoreProductFacts = {
      productId: 'folded',
      designer: 'card',
      fileKind: 'pdf',
      areas: [area('front', 105, 148), area('inside', 105, 148), area('back', 105, 148)],
    };
    expect(checkDesign(design([image()]), card, big)).toEqual([]);
  });

  it('stops at sample words', () => {
    expect(codes(checkDesign(design([image(), words({ sample: true })]), print, big))).toEqual(['stop:sample-text']);
  });

  it('warns about a photo under 110 pixels per inch, counting zoom', () => {
    const photo = new Map([[PHOTO, { width: 700, height: 950 }]]);
    expect(codes(checkDesign(design([image()]), print, photo))).toEqual([]);
    expect(codes(checkDesign(design([image({ zoom: 1.5 })]), print, photo))).toEqual(['warn:small-photo']);
  });

  it('warns about words close to the edge', () => {
    expect(codes(checkDesign(design([image(), words({ y: 0.99 })]), print, big))).toEqual(['warn:near-edge']);
    expect(codes(checkDesign(design([image(), words({ text: 'A very long line of words' })]), print, big))).toEqual([
      'warn:near-edge',
    ]);
  });

  it('stops at characters no font here has, and names them', () => {
    const [issue] = checkDesign(design([image(), words({ text: 'Hi ❤️ 你好 שלום' })]), print, big);
    expect(issue).toMatchObject({ level: 'stop', code: 'unprintable-text', characters: '❤你好שלום' });
    expect(
      checkDesign(design([image(), words({ text: 'Crème brûlée, Ærø & Łódź\nŽluťoučký', size: 0.05 })]), print, big),
    ).toEqual([]);
  });
});

describe('designAssetIds', () => {
  it('names each photo once', () => {
    expect(designAssetIds(design([image(), image(), image({ assetId: OTHER }), image({ assetId: null })]))).toEqual([
      PHOTO,
      OTHER,
    ]);
  });
});
