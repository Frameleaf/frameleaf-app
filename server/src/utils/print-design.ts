/**
 * FL-2551: a design for any product of the print store: photos and words on the sides the product has. The same sums
 * place them in the editor, the proof and the print file. Positions, sizes and boxes are shares of the side, so a
 * design survives a change of size.
 */
import * as fontkit from 'fontkit';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import z from 'zod';

const MAX_SIDES = 200;
const MAX_ELEMENTS = 40;
const MAX_TEXT = 500;
/** All the words of a design: measuring them holds up the server. */
const MAX_WORDS = 20_000;
/** Below this many pixels per inch a photo is warned about. */
export const DESIGN_LOW_PPI = 110;
/** What the lab prints of a book, blank first and last page included. */
const BOOK_LAB_PAGES = { min: 28, max: 200 };
/** How much of a calendar's month page the picture has; the days take the rest. */
const WALL_MONTH_PICTURE = 0.62;
const DESK_MONTH_PICTURE = 120 / 210;
const MM_PER_INCH = 25.4;

const Share = z.number().meta({ format: 'double' }).min(0).max(1);
const Colour = z.string().regex(/^#[0-9a-f]{6}$/i);

const DesignImageSchema = z
  .strictObject({
    t: z.literal('image'),
    assetId: z.uuidv4().nullable().describe('Null for an empty photo space'),
    box: z
      .array(Share)
      .length(4)
      .refine(([x, y, width, height]) => x + width <= 1.0001 && y + height <= 1.0001, 'The box runs past the edge')
      .refine((box) => box[2] > 0 && box[3] > 0, 'The box has no size')
      .describe('[x, y, width, height]. A box that touches an edge runs on past it, into the part that is cut off'),
    zoom: z.number().meta({ format: 'double' }).min(1).max(10).describe('1 just covers the box'),
    panX: Share.describe('Where the photo sits in its box: 0 shows its left edge, 1 its right'),
    panY: Share.describe('0 shows its top edge, 1 its bottom'),
    turn: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).describe('Clockwise'),
    shape: z.enum(['rect', 'round', 'circle', 'heart']).meta({ id: 'PrintDesignShape' }),
  })
  .meta({ id: 'PrintDesignImageDto' });
const DesignTextSchema = z
  .strictObject({
    t: z.literal('text'),
    text: z.string().min(1).max(MAX_TEXT),
    x: Share.describe('The middle of the words'),
    y: Share,
    size: Share.refine((size) => size > 0, 'The words have no size').describe(
      'The font size, as a share of the height',
    ),
    color: Colour,
    font: z.enum(['sans', 'serif', 'script']).meta({ id: 'PrintDesignFont' }),
    sample: z.boolean().optional().describe('Words the editor put there as an example, not yet changed'),
  })
  .meta({ id: 'PrintDesignTextDto' });
const DesignSideSchema = z
  .strictObject({
    areaId: z
      .enum(['front', 'back', 'wrap', 'inside', 'cover', 'page', 'month'])
      .describe('`page` is a double page of a book')
      .meta({ id: 'PrintDesignAreaId' }),
    page: z.int().min(0).max(MAX_SIDES).describe('Which one, from 0, where a product has several of this side'),
    background: Colour.nullable().describe('Null leaves the product itself showing, or white paper'),
    layout: z.string().max(60).nullable().describe('The editor’s name for the arrangement'),
    elements: z
      .array(z.discriminatedUnion('t', [DesignImageSchema, DesignTextSchema]))
      .max(MAX_ELEMENTS)
      .describe('From the back to the front'),
  })
  .meta({ id: 'PrintDesignSideDto' });
export const PrintDesignSchema = z
  .strictObject({
    version: z.int().min(1).max(1).describe('The form of this document'),
    productId: z.string().min(1).max(40),
    variantId: z.string().min(1).max(40),
    turned: z.boolean().describe('A print or card on its side'),
    sides: z
      .array(DesignSideSchema)
      .max(MAX_SIDES)
      .refine(
        (sides) => new Set(sides.map(({ areaId, page }) => `${areaId}:${page}`)).size === sides.length,
        'A side is there twice',
      )
      .refine(
        (sides) =>
          sides.reduce(
            (sum, { elements }) => sum + elements.reduce((all, e) => all + (e.t === 'text' ? e.text.length : 0), 0),
            0,
          ) <= MAX_WORDS,
        'There are too many words',
      ),
    calendar: z
      .strictObject({
        year: z.int().min(2000).max(2100),
        start: z.int().min(0).max(11).describe('The first month, 0 for January'),
        region: z.string().max(80),
        weekStart: z.union([z.literal(0), z.literal(1)]).describe('0 Sunday, 1 Monday'),
      })
      .optional(),
  })
  .meta({ id: 'PrintDesignDto' });
export type PrintDesign = z.infer<typeof PrintDesignSchema>;
export type DesignSide = z.infer<typeof DesignSideSchema>;
export type DesignImage = z.infer<typeof DesignImageSchema>;
export type DesignText = z.infer<typeof DesignTextSchema>;

export type StoreArea = {
  id: string;
  widthMm: number;
  heightMm: number;
  bleedMm: number;
  safeMm: number;
  shape: 'rect' | 'circle' | 'heart';
  pages: number;
};
/** What a design has to know about its product, as Cloud described it. */
export type StoreProductFacts = {
  productId: string;
  designer: 'flat' | 'wrap' | 'free' | 'book' | 'calendar' | 'card';
  fileKind: 'jpeg' | 'png' | 'pdf';
  areas: StoreArea[];
};

/** The product of a design, kept with it: what it was designed for, and how an order names it. */
export type DesignProduct = StoreProductFacts & { minQuantity: number; title: string; detail: string };
/** What a design's project holds. `approved` has the version of each photo in the proof that was approved. */
export type DesignPages = {
  design: PrintDesign;
  product: DesignProduct;
  approved?: { revision: number; photos: Record<string, string> };
};

type StoreProduct = Pick<StoreProductFacts, 'designer' | 'fileKind'> & {
  id: string;
  name: string;
  options: { id: string; label: string; values: { id: string; label: string }[] }[];
  variants: { id: string; options: Record<string, string>; minQuantity: number; areas: StoreArea[] }[];
};
export function designProduct(products: StoreProduct[], productId: string, variantId: string): DesignProduct | null {
  const product = products.find(({ id }) => id === productId);
  const variant = product?.variants.find(({ id }) => id === variantId);
  if (!product || !variant) return null;
  return {
    productId,
    designer: product.designer,
    fileKind: product.fileKind,
    areas: variant.areas,
    minQuantity: variant.minQuantity,
    title: product.name,
    detail: product.options
      .flatMap(({ id, label, values }) => {
        const value = values.find((candidate) => candidate.id === variant.options[id]);
        return value ? [`${label}: ${value.label}`] : [];
      })
      .join(', '),
  };
}

/** Whether a design, and its proof, come out the same on both. */
export const isSamePrint = (a: StoreProductFacts, b: StoreProductFacts) => {
  const what = ({ productId, designer, fileKind, areas }: StoreProductFacts) => ({
    productId,
    designer,
    fileKind,
    areas,
  });
  return isDeepStrictEqual(what(a), what(b));
};

/** The sides a customer designs: what is printed, except that a book opens flat and a month keeps room for its days. */
export function designAreas({ productId, designer, areas }: StoreProductFacts, turned: boolean): StoreArea[] {
  return areas.map((area) => {
    if (designer === 'book' && area.id === 'page') {
      return { ...area, widthMm: area.widthMm * 2, pages: (BOOK_LAB_PAGES.max - 2) / 2 };
    }
    if (designer === 'calendar' && area.id === 'month') {
      return productId === 'deskcal'
        ? { ...area, widthMm: area.widthMm * DESK_MONTH_PICTURE }
        : { ...area, heightMm: area.heightMm * WALL_MONTH_PICTURE };
    }
    return turned ? { ...area, widthMm: area.heightMm, heightMm: area.widthMm } : area;
  });
}

/** Why this design can't belong to this product; null when it can. */
export function designProblem(design: PrintDesign, product: StoreProductFacts): string | null {
  if (product.areas.length === 0) return 'This product can’t be designed yet';
  if (design.turned && !['flat', 'card'].includes(product.designer)) return 'This product can’t be turned';
  if ((product.designer === 'calendar') !== !!design.calendar) return 'Only a calendar has a first month';
  const areas = designAreas(product, design.turned);
  const unknown = design.sides.some(({ areaId, page }) => page >= (areas.find(({ id }) => id === areaId)?.pages ?? 0));
  return unknown ? 'This product has no such side' : null;
}

/** The pages the lab prints for a book: its first and last stay blank, so that facing pages are designed together. */
export function bookLabPages({ sides }: PrintDesign): number {
  const spreads = Math.max(0, ...sides.filter(({ areaId }) => areaId === 'page').map(({ page }) => page + 1));
  return Math.max(BOOK_LAB_PAGES.min, 2 * spreads + 2);
}

export const designAssetIds = ({ sides }: PrintDesign): string[] => [
  ...new Set(
    sides.flatMap(({ elements }) => elements.flatMap((e) => (e.t === 'image' && e.assetId ? [e.assetId] : []))),
  ),
];

/** The design with an empty space for every photo outside `keep`; `silent` also drops every word, which may tell of them. */
export const withoutPhotos = (
  design: PrintDesign,
  keep: { has(id: string): boolean },
  silent = false,
): PrintDesign => ({
  ...design,
  sides: design.sides.map((side) => {
    const gone = (element: DesignImage | DesignText) =>
      element.t === 'image' && !!element.assetId && !keep.has(element.assetId);
    if (!silent && !side.elements.some((element) => gone(element))) return side;
    return {
      ...side,
      elements: side.elements
        .filter((element) => !silent || element.t === 'image')
        .map((element) => (gone(element) ? { ...(element as DesignImage), assetId: null } : element)),
    };
  }),
});

type Size = { width: number; height: number };
/** The part of a photo (already turned) that its box shows, and the box's pixels for each of the photo's. */
export function fitPhoto({ zoom, panX, panY }: Pick<DesignImage, 'zoom' | 'panX' | 'panY'>, box: Size, photo: Size) {
  const scale = Math.max(box.width / photo.width, box.height / photo.height) * zoom;
  const [width, height] = [box.width / scale, box.height / scale];
  return { scale, left: (photo.width - width) * panX, top: (photo.height - height) * panY, width, height };
}

/** A box in the units of `side`, whose own origin is its trimmed corner; at an edge it runs on through the bleed. */
export function bleedBox([x, y, width, height]: number[], side: Size, bleed: number) {
  const near = 0.001;
  const left = x <= near ? -bleed : x * side.width;
  const top = y <= near ? -bleed : y * side.height;
  const right = x + width >= 1 - near ? side.width + bleed : (x + width) * side.width;
  const bottom = y + height >= 1 - near ? side.height + bleed : (y + height) * side.height;
  return { left, top, width: right - left, height: bottom - top };
}

/* ---------- Words ---------- */

const fontRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../resources/fonts');
const FONTS: Record<DesignText['font'], { file: string; weight?: number }> = {
  sans: { file: 'google-sans.ttf', weight: 600 },
  serif: { file: 'noto-serif.ttf', weight: 500 },
  script: { file: 'great-vibes.ttf' },
};
const LINE_HEIGHT = 1.2;
const opened = new Map<DesignText['font'], fontkit.Font>();
function fontOf(name: DesignText['font']): fontkit.Font {
  let font = opened.get(name);
  if (!font) {
    const { file, weight } = FONTS[name];
    font = fontkit.openSync(resolve(fontRoot, file)) as fontkit.Font;
    if (weight) font = font.getVariation({ wght: weight });
    opened.set(name, font);
  }
  return font;
}

/** Right-to-left words would come out in the wrong order, so they count as missing even where a font has them. */
const RIGHT_TO_LEFT = /[\u{590}-\u{8FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFF}]/u;
/** Draw nothing of their own: joiners and the marks that choose how an emoji looks. */
const INVISIBLE = /\p{Variation_Selector}|\p{Join_Control}|\u{200B}|\n/u;
const unprintable = (text: string, font: DesignText['font']) =>
  [...new Set(text)]
    .filter(
      (character) =>
        !INVISIBLE.test(character) &&
        (RIGHT_TO_LEFT.test(character) || !fontOf(font).hasGlyphForCodePoint(character.codePointAt(0)!)),
    )
    .join('');

/** Words laid out but not drawn: all it takes to know their size. */
export function textLines({ text, font: name }: Pick<DesignText, 'text' | 'font'>, size: number) {
  const font = fontOf(name);
  const scale = size / font.unitsPerEm;
  const lines = text
    .replaceAll(/\p{Variation_Selector}|\p{Join_Control}|\u{200B}|\r/gu, '')
    .split('\n')
    .map((line) => font.layout(line));
  const width = Math.max(...lines.map((line) => line.advanceWidth)) * scale;
  return { font, scale, lines, width, height: lines.length * LINE_HEIGHT * size };
}

/** Words as outlines around their own middle, for a font size of `size`. */
export function textOutline(words: Pick<DesignText, 'text' | 'font'>, size: number) {
  const { font, scale, lines, width, height } = textLines(words, size);
  const paths: string[] = [];
  for (const [index, line] of lines.entries()) {
    const middle = (index - (lines.length - 1) / 2) * LINE_HEIGHT * size;
    const baseline = middle + ((font.ascent + font.descent) / 2) * scale;
    let x = (-line.advanceWidth / 2) * scale;
    for (const [at, glyph] of line.glyphs.entries()) {
      const { xAdvance, xOffset, yOffset } = line.positions[at];
      // A font's y goes up, a picture's down.
      paths.push(
        glyph.path
          .scale(scale, -scale)
          .translate(x + xOffset * scale, baseline - yOffset * scale)
          .toSVG(),
      );
      x += xAdvance * scale;
    }
  }
  return { width, height, path: paths.join('') };
}

/* ---------- Checks ---------- */

export type DesignIssue = {
  /** Its place in the design; -1 for a side that isn't there. */
  sideIndex: number;
  areaId: string;
  page: number;
  level: 'stop' | 'warn';
  code: 'empty' | 'sample-text' | 'small-photo' | 'near-edge' | 'unprintable-text';
  /** With `unprintable-text`: what can't be printed. */
  characters?: string;
};
/** Sides that can't be left blank. */
const NEEDED = new Set(['front', 'wrap', 'cover', 'month']);

/** What to tell the customer. `photos` holds those that may be printed; one that isn't there counts as an empty space. */
export function checkDesign(design: PrintDesign, product: StoreProductFacts, photos: Map<string, Size>): DesignIssue[] {
  const issues: DesignIssue[] = [];
  const areas = designAreas(product, design.turned);
  for (const area of areas) {
    if (!NEEDED.has(area.id)) continue;
    for (let page = 0; page < area.pages; page++) {
      if (!design.sides.some((side) => side.areaId === area.id && side.page === page)) {
        issues.push({ sideIndex: -1, areaId: area.id, page, level: 'stop', code: 'empty' });
      }
    }
  }
  for (const [sideIndex, side] of design.sides.entries()) {
    const area = areas.find(({ id }) => id === side.areaId);
    if (!area) continue;
    const found = new Map<DesignIssue['code'], Pick<DesignIssue, 'level' | 'characters'>>();
    if (side.elements.length === 0 && NEEDED.has(side.areaId)) found.set('empty', { level: 'stop' });
    let characters = '';
    for (const element of side.elements) {
      if (element.t === 'image') {
        const photo = element.assetId ? photos.get(element.assetId) : undefined;
        if (!photo) {
          found.set('empty', { level: 'stop' });
          continue;
        }
        const turned = element.turn % 180 ? { width: photo.height, height: photo.width } : photo;
        const box = bleedBox(element.box, { width: area.widthMm, height: area.heightMm }, area.bleedMm);
        if (MM_PER_INCH / fitPhoto(element, box, turned).scale < DESIGN_LOW_PPI) {
          found.set('small-photo', { level: 'warn' });
        }
        continue;
      }
      if (element.sample) found.set('sample-text', { level: 'stop' });
      characters += unprintable(element.text, element.font);
      const words = textLines(element, element.size * area.heightMm);
      const [x, y] = [element.x * area.widthMm, element.y * area.heightMm];
      if (
        x - words.width / 2 < area.safeMm ||
        x + words.width / 2 > area.widthMm - area.safeMm ||
        y - words.height / 2 < area.safeMm ||
        y + words.height / 2 > area.heightMm - area.safeMm
      ) {
        found.set('near-edge', { level: 'warn' });
      }
    }
    if (characters) {
      found.set('unprintable-text', { level: 'stop', characters: [...new Set(characters)].join('') });
    }
    for (const [code, issue] of found) {
      issues.push({ sideIndex, areaId: side.areaId, page: side.page, code, ...issue });
    }
  }
  return issues;
}
