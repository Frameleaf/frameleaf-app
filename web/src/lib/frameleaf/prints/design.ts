import type { PrintProjectResponseDto } from '@frameleaf/sdk';
import type { DesignArea, StoreProduct, StoreVariant } from '$lib/frameleaf/prints/design-store';

/*
 * A design for a product of the print store (FL-2552): photos and words on its sides. Positions and sizes are shares
 * of the side. The sums are the server's own (`print-design.ts` there), which draws the proof and the print file.
 */

export type DesignState = NonNullable<PrintProjectResponseDto['design']>;
export type PrintDesign = Omit<DesignState['document'], 'sides' | 'calendar'> & {
  sides: DesignSide[];
  calendar?: { year: number; start: number; region: string; weekStart: 0 | 1 };
};
export type DesignImage = {
  t: 'image';
  assetId: string | null;
  box: number[];
  zoom: number;
  panX: number;
  panY: number;
  turn: 0 | 90 | 180 | 270;
  shape: 'rect' | 'round' | 'circle' | 'heart';
};
export type DesignFont = 'sans' | 'serif' | 'script';
export type DesignText = {
  t: 'text';
  text: string;
  x: number;
  y: number;
  size: number;
  color: string;
  font: DesignFont;
  sample?: boolean;
};
export type DesignElement = DesignImage | DesignText;
export type DesignSide = {
  areaId: string;
  page: number;
  background: string | null;
  layout: string | null;
  elements: DesignElement[];
};
/** A photo's own pixels, upright. */
export type PhotoSize = { width: number; height: number };
export type DesignPhoto = PhotoSize & { image: string };
/** Photos by id; one that isn't there is not loaded yet, or can't be shown. */
export type DesignPhotos = Record<string, DesignPhoto | undefined>;

export const INK = '#142026';
export const INKS = ['#ffffff', INK, '#157b40', '#b3261e', '#1f4e9c', '#c98a00'];
export const PAPERS = ['#ffffff', '#f4efe4', '#e6eee6', '#dde8f2', '#f6dfdc', INK];
export const FONTS: Record<DesignFont, { family: string; weight: number; middle: number }> = {
  // `middle`: from the middle of a line to its baseline, as a share of the size: (ascent + descent) / 2.
  sans: { family: 'Print Sans', weight: 600, middle: 0.34 },
  serif: { family: 'Print Serif', weight: 500, middle: 0.388 },
  script: { family: 'Print Script', weight: 400, middle: 0.225 },
};
export const LINE_HEIGHT = 1.2;
/** Below this many pixels per inch a photo prints soft. */
const LOW_PPI = 110;
/** The spreads of the shortest book: 28 pages, of which the first and last stay blank. */
const BOOK_SPREADS = 13;

/* ---------- Layouts ---------- */

type Layout = [id: string, boxes: number[][]];
/** The approved arrangements; each name is `frameleaf_prints_layout_<id>`. */
export const LAYOUTS = {
  one: [
    ['fill', [[0, 0, 1, 1]]],
    ['border', [[0.07, 0.07, 0.86, 0.86]]],
    [
      'two',
      [
        [0, 0, 1, 0.495],
        [0, 0.505, 1, 0.495],
      ],
    ],
    [
      'beside',
      [
        [0, 0, 0.495, 1],
        [0.505, 0, 0.495, 1],
      ],
    ],
    [
      'one-two',
      [
        [0, 0, 1, 0.62],
        [0, 0.63, 0.495, 0.37],
        [0.505, 0.63, 0.495, 0.37],
      ],
    ],
    [
      'four',
      [
        [0, 0, 0.495, 0.495],
        [0.505, 0, 0.495, 0.495],
        [0, 0.505, 0.495, 0.495],
        [0.505, 0.505, 0.495, 0.495],
      ],
    ],
  ],
  wrap: [
    [
      'each-side',
      [
        [0.03, 0.06, 0.42, 0.88],
        [0.55, 0.06, 0.42, 0.88],
      ],
    ],
    ['around', [[0, 0, 1, 1]]],
    [
      'three-across',
      [
        [0.01, 0.05, 0.32, 0.9],
        [0.34, 0.05, 0.32, 0.9],
        [0.67, 0.05, 0.32, 0.9],
      ],
    ],
    [
      'six-across',
      [0, 1, 2].flatMap((column) => [
        [0.01 + column * 0.33, 0.05, 0.32, 0.44],
        [0.01 + column * 0.33, 0.51, 0.32, 0.44],
      ]),
    ],
  ],
  spread: [
    ['both-pages', [[0, 0, 1, 1]]],
    [
      'each-page',
      [
        [0.03, 0.06, 0.44, 0.88],
        [0.53, 0.06, 0.44, 0.88],
      ],
    ],
    [
      'page-two',
      [
        [0, 0, 0.5, 1],
        [0.53, 0.06, 0.44, 0.43],
        [0.53, 0.51, 0.44, 0.43],
      ],
    ],
    [
      'page-four',
      [
        [0, 0, 0.5, 1],
        [0.53, 0.06, 0.215, 0.43],
        [0.755, 0.06, 0.215, 0.43],
        [0.53, 0.51, 0.215, 0.43],
        [0.755, 0.51, 0.215, 0.43],
      ],
    ],
    ['words-photo', [[0.5, 0, 0.5, 1]]],
  ],
  free: [
    ['one', [[0.08, 0.03, 0.84, 0.86]]],
    ['wide', [[0.02, 0.2, 0.96, 0.5]]],
    [
      'pair',
      [
        [0.02, 0.12, 0.47, 0.6],
        [0.51, 0.12, 0.47, 0.6],
      ],
    ],
    [
      'grid',
      [
        [0.03, 0.03, 0.46, 0.42],
        [0.51, 0.03, 0.46, 0.42],
        [0.03, 0.47, 0.46, 0.42],
        [0.51, 0.47, 0.46, 0.42],
      ],
    ],
  ],
} satisfies Record<string, Layout[]> as Record<'one' | 'wrap' | 'spread' | 'free', Layout[]>;

export const layoutKind = (designer: string, areaId: string): keyof typeof LAYOUTS =>
  areaId === 'page' ? 'spread' : designer === 'wrap' || designer === 'free' ? designer : 'one';

/* ---------- A new design ---------- */

export const imageElement = (assetId: string | null, box: number[], shape: DesignImage['shape'] = 'rect') =>
  ({ t: 'image', assetId, box: [...box], zoom: 1, panX: 0.5, panY: 0.5, turn: 0, shape }) satisfies DesignImage;

/** The sides to design of a variant, a print on its side with its width and height changed round. */
export const sideAreas = (variant: StoreVariant, turned: boolean): DesignArea[] =>
  variant.areas.map((area) => (turned ? { ...area, widthMm: area.heightMm, heightMm: area.widthMm } : area));

/** How many of an area a new design has; a book's pages are added as they are needed. */
export const firstPages = (designer: string, area: DesignArea) =>
  designer === 'book' && area.id === 'page' ? Math.min(BOOK_SPREADS, area.pages) : area.pages;

const ON_FABRIC = new Set(['free', 'wrap']);
export const blankSide = (designer: string, areaId: string, page: number): DesignSide => ({
  areaId,
  page,
  background: ON_FABRIC.has(designer) ? null : '#ffffff',
  layout: null,
  elements: [],
});

/** A design to start from: the photos on the sides that need one, and an example where a card takes a message. */
export function startDesign(
  product: StoreProduct,
  variant: StoreVariant,
  photos: (PhotoSize & { id: string })[],
  message = 'Write your message',
): PrintDesign {
  const { designer } = product;
  const [first] = photos;
  const front = variant.areas.find(({ id }) => id === 'front');
  const turned =
    product.canTurn &&
    !!first &&
    !!front &&
    front.widthMm !== front.heightMm &&
    first.width > first.height !== front.widthMm > front.heightMm;
  let used = 0;
  const next = () => photos[used++]?.id ?? null;
  const sides = variant.areas.flatMap((area) =>
    Array.from({ length: firstPages(designer, area) }, (_, page): DesignSide => {
      const side = blankSide(designer, area.id, page);
      switch (area.id) {
        case 'wrap': {
          const [layout, boxes] = LAYOUTS.wrap[0];
          const elements = boxes.map((box, at) => imageElement((photos[at] ?? first)?.id ?? null, box));
          return { ...side, layout, elements };
        }
        case 'front': {
          const [layout, boxes] = LAYOUTS[layoutKind(designer, area.id)][0];
          return { ...side, layout, elements: boxes.map((box) => imageElement(next(), box)) };
        }
        case 'cover':
        case 'month': {
          return { ...side, layout: 'fill', elements: [imageElement(next(), [0, 0, 1, 1])] };
        }
        case 'inside':
        case 'back': {
          const takesMessage = designer === 'card' && (area.id === 'inside' || product.id === 'flat');
          return takesMessage
            ? { ...side, elements: [{ ...textElement(message, 0.5, 0.45), font: 'script', sample: true }] }
            : side;
        }
        default: {
          return side;
        }
      }
    }),
  );
  return {
    version: 1,
    productId: product.id,
    variantId: variant.id,
    turned,
    sides,
    ...(designer === 'calendar' && {
      calendar: { year: new Date().getFullYear() + 1, start: 0, region: 'No holidays', weekStart: 0 as const },
    }),
  };
}

export const textElement = (text: string, x: number, y: number, size = 0.06, color = INK): DesignText => ({
  t: 'text',
  text,
  x,
  y,
  size,
  color,
  font: 'serif',
});

/* ---------- Where things sit ---------- */

/** A box in millimetres from the trimmed corner; at an edge it runs on through the bleed. */
export function boxOf([x, y, width, height]: number[], { widthMm, heightMm, bleedMm }: DesignArea) {
  const near = 0.001;
  const left = x <= near ? -bleedMm : x * widthMm;
  const top = y <= near ? -bleedMm : y * heightMm;
  const right = x + width >= 1 - near ? widthMm + bleedMm : (x + width) * widthMm;
  const bottom = y + height >= 1 - near ? heightMm + bleedMm : (y + height) * heightMm;
  return { left, top, width: right - left, height: bottom - top };
}

/** A photo's sides once it is turned. */
export const turnedSize = ({ width, height }: PhotoSize, turn: number): PhotoSize =>
  turn % 180 ? { width: height, height: width } : { width, height };

/** Where a photo goes, in millimetres: its box, its top left corner, and the millimetres for each of its pixels. */
export function photoFrame(element: DesignImage, area: DesignArea, photo: PhotoSize) {
  const box = boxOf(element.box, area);
  const { width, height } = turnedSize(photo, element.turn);
  const scale = Math.max(box.width / width, box.height / height) * element.zoom;
  return {
    box,
    scale,
    left: box.left - (width * scale - box.width) * element.panX,
    top: box.top - (height * scale - box.height) * element.panY,
    width: width * scale,
    height: height * scale,
  };
}

export const photoPpi = (element: DesignImage, area: DesignArea, photo: PhotoSize) =>
  25.4 / photoFrame(element, area, photo).scale;
export const printsSoft = (element: DesignImage, area: DesignArea, photo: PhotoSize) =>
  photoPpi(element, area, photo) < LOW_PPI;

/** The outline of a photo's shape or a product's own, in the units of its box. */
export function shapePath(shape: string, left: number, top: number, width: number, height: number): string {
  const at = (...points: number[]) =>
    points.map((value, index) => (index % 2 ? top + value * height : left + value * width)).join(' ');
  switch (shape) {
    case 'circle': {
      const arc = `a${width / 2} ${height / 2} 0 1 0`;
      return `M${at(0, 0.5)}${arc} ${width} 0${arc} ${-width} 0Z`;
    }
    case 'heart': {
      return (
        `M${at(0.5, 0.14)}C${at(0.42, -0.02, 0.27, -0.03, 0.16, 0.03)}C${at(-0.02, 0.12, -0.03, 0.36, 0.08, 0.52)}` +
        `C${at(0.17, 0.67, 0.38, 0.82, 0.5, 1)}C${at(0.62, 0.82, 0.83, 0.67, 0.92, 0.52)}` +
        `C${at(1.03, 0.36, 1.02, 0.12, 0.84, 0.03)}C${at(0.73, -0.03, 0.58, -0.02, 0.5, 0.14)}Z`
      );
    }
    case 'round': {
      const r = Math.min(width, height) * 0.12;
      const corner = `a${r} ${r} 0 0 1`;
      return (
        `M${left + r} ${top}h${width - 2 * r}${corner} ${r} ${r}v${height - 2 * r}${corner} ${-r} ${r}` +
        `h${2 * r - width}${corner} ${-r} ${-r}v${2 * r - height}${corner} ${r} ${-r}Z`
      );
    }
    default: {
      return `M${left} ${top}h${width}v${height}h${-width}Z`;
    }
  }
}

export const designPhotoIds = ({ sides }: PrintDesign) => [
  ...new Set(
    sides.flatMap(({ elements }) => elements.flatMap((e) => (e.t === 'image' && e.assetId ? [e.assetId] : []))),
  ),
];
/** The first photo, for a small picture of the design. */
export const coverSide = (design: PrintDesign) =>
  design.sides.find(({ elements }) => elements.length > 0) ?? design.sides[0];

/** One side with a photo on it, to show a product before anything is designed. */
export const sampleSide = (
  product: StoreProduct,
  variant: StoreVariant,
  photo: (PhotoSize & { id: string }) | undefined,
) => {
  const design = startDesign(product, variant, photo ? [photo] : []);
  const [area] = sideAreas(variant, design.turned);
  return area && { side: design.sides[0], area };
};
