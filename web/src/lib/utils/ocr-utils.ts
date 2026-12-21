import type { OcrBoundingBox } from '$lib/stores/ocr.svelte';
import type { Point, Size } from '$lib/utils/container-utils';

export type { Point } from '$lib/utils/container-utils';

export type VerticalMode = 'none' | 'cjk' | 'rotated';

export type OcrBox = {
  id: string;
  points: Point[];
  text: string;
  confidence: number;
  verticalMode: VerticalMode;
};

const CJK_SCRIPT_RE =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\u{3000}-\u{303F}\u{AC00}-\u{D7AF}\u{FF00}-\u{FFEF}]/u;
const VERTICAL_RATIO_THRESHOLD = 1.5;
const ROW_GROUP_RATIO = 0.02;

const BOX_BORDER_PX = 4;
const PADDING_HORIZONTAL = 16 + BOX_BORDER_PX;
const PADDING_VERTICAL = 8 + BOX_BORDER_PX;
const SAMPLE_FONT_PX = 100;
const MIN_FONT_PX = 8;
const MAX_FONT_PX = 96;
const DEFAULT_SAMPLE_FONT = `${SAMPLE_FONT_PX}px sans-serif`;

let measurementContext: CanvasRenderingContext2D | null = null;
let cachedSampleFont: string | undefined;

const edgeLength = (p1: Point, p2: Point): number => Math.hypot(p1.x - p2.x, p1.y - p2.y);

const resolveVerticalMode = (width: number, height: number, text: string): VerticalMode => {
  if (height / width < VERTICAL_RATIO_THRESHOLD) {
    return 'none';
  }
  return CJK_SCRIPT_RE.test(text) ? 'cjk' : 'rotated';
};

const getMeasurementContext = (): CanvasRenderingContext2D | null => {
  measurementContext ??= document.createElement('canvas').getContext('2d');
  return measurementContext;
};

const getSampleFont = (): string => {
  if (cachedSampleFont === undefined) {
    const cssFamily = globalThis.getComputedStyle?.(document.documentElement).getPropertyValue('--font-sans').trim();
    cachedSampleFont = cssFamily ? `${SAMPLE_FONT_PX}px ${cssFamily}` : DEFAULT_SAMPLE_FONT;
  }
  return cachedSampleFont;
};

/** Computes a CSS matrix3d homography mapping a local (width x height) box onto a 4-point quadrilateral. */
export const calculateBoundingBoxMatrix = (points: Point[]): Size & { matrix: number[] } => {
  const [topLeft, topRight, bottomRight, bottomLeft] = points;
  const width = Math.max(edgeLength(topLeft, topRight), edgeLength(bottomLeft, bottomRight));
  const height = Math.max(edgeLength(topLeft, bottomLeft), edgeLength(topRight, bottomRight));

  const dx1 = topRight.x - bottomRight.x;
  const dy1 = topRight.y - bottomRight.y;
  const dx2 = bottomLeft.x - bottomRight.x;
  const dy2 = bottomLeft.y - bottomRight.y;
  const det = dx1 * dy2 - dx2 * dy1;

  if (!width || !height || !det || !Number.isFinite(det)) {
    return {
      width: 0,
      height: 0,
      matrix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, topLeft.x, topLeft.y, 0, 1],
    };
  }

  const dx3 = topLeft.x - topRight.x + bottomRight.x - bottomLeft.x;
  const dy3 = topLeft.y - topRight.y + bottomRight.y - bottomLeft.y;
  const perspX = (dx3 * dy2 - dx2 * dy3) / det;
  const perspY = (dx1 * dy3 - dx3 * dy1) / det;

  return {
    width,
    height,
    matrix: [
      ((1 + perspX) * topRight.x - topLeft.x) / width,
      ((1 + perspX) * topRight.y - topLeft.y) / width,
      0,
      perspX / width,
      ((1 + perspY) * bottomLeft.x - topLeft.x) / height,
      ((1 + perspY) * bottomLeft.y - topLeft.y) / height,
      0,
      perspY / height,
      0,
      0,
      1,
      0,
      topLeft.x,
      topLeft.y,
      0,
      1,
    ],
  };
};

const measureTextBounds = (
  ctx: CanvasRenderingContext2D,
  text: string,
  verticalMode: VerticalMode,
): { width: number; height: number } => {
  ctx.font = getSampleFont();
  if (verticalMode === 'cjk') {
    let maxCharWidth = 0;
    let totalHeight = 0;
    for (const glyph of text) {
      const m = ctx.measureText(glyph);
      maxCharWidth = Math.max(maxCharWidth, m.width);
      totalHeight += Math.max(m.width, m.actualBoundingBoxAscent + m.actualBoundingBoxDescent);
    }
    return { width: maxCharWidth, height: totalHeight };
  }
  const m = ctx.measureText(text);
  return { width: m.width, height: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent };
};

export const calculateFittedFontSize = (
  text: string,
  boxWidth: number,
  boxHeight: number,
  verticalMode: VerticalMode,
): number => {
  const isVertical = verticalMode !== 'none';
  const innerWidth = boxWidth - (isVertical ? PADDING_VERTICAL : PADDING_HORIZONTAL);
  const innerHeight = boxHeight - (isVertical ? PADDING_HORIZONTAL : PADDING_VERTICAL);
  const targetWidth = verticalMode === 'rotated' ? innerHeight : innerWidth;
  const targetHeight = verticalMode === 'rotated' ? innerWidth : innerHeight;

  const ctx = getMeasurementContext();
  let computed: number;
  if (!ctx) {
    const codePointCount = Array.from(text).length;
    computed =
      verticalMode === 'cjk'
        ? Math.min(innerWidth, innerHeight / codePointCount)
        : (1.4 * targetWidth) / codePointCount;
  } else {
    const measured = measureTextBounds(ctx, text, verticalMode);
    computed = Math.min(targetWidth / measured.width, targetHeight / measured.height) * SAMPLE_FONT_PX;
  }

  return Math.max(MIN_FONT_PX, Math.min(MAX_FONT_PX, computed));
};

/** Projects normalized OCR regions to display coordinates and orders them in reading order (rows top-to-bottom, left-to-right). */
export const getOcrBoundingBoxes = (ocrData: OcrBoundingBox[], imageSize: Size): OcrBox[] => {
  const projected: OcrBox[] = ocrData.map((region) => {
    const points: Point[] = [
      { x: region.x1 * imageSize.width, y: region.y1 * imageSize.height },
      { x: region.x2 * imageSize.width, y: region.y2 * imageSize.height },
      { x: region.x3 * imageSize.width, y: region.y3 * imageSize.height },
      { x: region.x4 * imageSize.width, y: region.y4 * imageSize.height },
    ];
    const width = Math.max(edgeLength(points[0], points[1]), edgeLength(points[3], points[2]));
    const height = Math.max(edgeLength(points[0], points[3]), edgeLength(points[1], points[2]));
    return {
      id: region.id,
      points,
      text: region.text,
      confidence: region.textScore,
      verticalMode: resolveVerticalMode(width, height, region.text),
    };
  });

  projected.sort((a, b) => a.points[0].y - b.points[0].y);

  const rowBand = imageSize.height * ROW_GROUP_RATIO;
  let rowStart = 0;
  while (rowStart < projected.length) {
    const bandTop = projected[rowStart].points[0].y;
    let rowEnd = rowStart + 1;
    while (rowEnd < projected.length && projected[rowEnd].points[0].y - bandTop < rowBand) {
      rowEnd++;
    }
    if (rowEnd - rowStart > 1) {
      const sortedRow = projected.slice(rowStart, rowEnd).sort((a, b) => a.points[0].x - b.points[0].x);
      projected.splice(rowStart, sortedRow.length, ...sortedRow);
    }
    rowStart = rowEnd;
  }

  return projected;
};
