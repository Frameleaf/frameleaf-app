import sharp from 'sharp';
import { SeededRandom } from 'src/ui/generators/timeline/utils.js';

type Dimensions = { width: number; height: number };
type RgbColor = readonly [number, number, number];

const THUMBNAIL_HEIGHT = 235;
const PREVIEW_HEIGHT = 500;
const BAND_SIZE = 10;

const rgbString = ([r, g, b]: RgbColor): string => `rgb(${r},${g},${b})`;

const hashSeedString = (input: string): number => {
  let acc = 0;
  for (let idx = 0; idx < input.length; idx++) {
    acc = (acc << 5) - acc + (input.codePointAt(idx) ?? 0);
    acc &= acc;
  }
  return Math.abs(acc);
};

const drawSolidSvg = ({ width, height }: Dimensions, primary: RgbColor): string =>
  `<svg width="${width}" height="${height}"><rect x="0" y="0" width="${width}" height="${height}" fill="${rgbString(primary)}"/></svg>`;

const drawStripedSvg = (
  { width, height }: Dimensions,
  primary: RgbColor,
  secondary: RgbColor,
  horizontal: boolean,
): string => {
  const count = (horizontal ? height : width) / BAND_SIZE;
  const rects = Array.from({ length: count }, (_, idx) => {
    const fill = rgbString(idx % 2 ? primary : secondary);
    const offset = idx * BAND_SIZE;
    return horizontal
      ? `<rect x="0" y="${offset}" width="${width}" height="${BAND_SIZE}" fill="${fill}"/>`
      : `<rect x="${offset}" y="0" width="${BAND_SIZE}" height="${height}" fill="${fill}"/>`;
  }).join('');
  return `<svg width="${width}" height="${height}">${rects}</svg>`;
};

const drawCheckerboardSvg = ({ width, height }: Dimensions, primary: RgbColor, secondary: RgbColor): string => {
  const tile = BAND_SIZE * 2;
  const fillA = rgbString(primary);
  const fillB = rgbString(secondary);
  const alignedW = Math.floor(width / BAND_SIZE) * BAND_SIZE;
  const alignedH = Math.floor(height / BAND_SIZE) * BAND_SIZE;
  return [
    `<svg width="${width}" height="${height}">`,
    '<defs>',
    `<pattern id="checkerboard" width="${tile}" height="${tile}" patternUnits="userSpaceOnUse">`,
    `<rect width="${BAND_SIZE}" height="${BAND_SIZE}" fill="${fillA}"/>`,
    `<rect x="${BAND_SIZE}" width="${BAND_SIZE}" height="${BAND_SIZE}" fill="${fillB}"/>`,
    `<rect y="${BAND_SIZE}" width="${BAND_SIZE}" height="${BAND_SIZE}" fill="${fillB}"/>`,
    `<rect x="${BAND_SIZE}" y="${BAND_SIZE}" width="${BAND_SIZE}" height="${BAND_SIZE}" fill="${fillA}"/>`,
    '</pattern>',
    '</defs>',
    `<rect width="${alignedW}" height="${alignedH}" fill="url(#checkerboard)"/>`,
    '</svg>',
  ].join('');
};

const drawDiagonalSvg = ({ width, height }: Dimensions, primary: RgbColor, secondary: RgbColor): string =>
  [
    `<svg width="${width}" height="${height}">`,
    '<defs>',
    '<pattern id="diagonal" x="0" y="0" width="20" height="20" patternUnits="userSpaceOnUse">',
    `<rect x="0" y="0" width="10" height="20" fill="${rgbString(primary)}"/>`,
    `<rect x="10" y="0" width="10" height="20" fill="${rgbString(secondary)}"/>`,
    '</pattern>',
    '</defs>',
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#diagonal)" transform="rotate(45 50 50)"/>`,
    '</svg>',
  ].join('');

const sampleColor = (rng: SeededRandom): RgbColor => [rng.nextInt(0, 256), rng.nextInt(0, 256), rng.nextInt(0, 256)];

export const randomThumbnail = async (seed: string, ratio: number) =>
  randomImageFromString(seed, { width: Math.round(THUMBNAIL_HEIGHT * ratio), height: THUMBNAIL_HEIGHT });

export const randomPreview = async (seed: string, ratio: number) =>
  randomImageFromString(seed, { width: Math.round(PREVIEW_HEIGHT * ratio), height: PREVIEW_HEIGHT });

export const randomImageFromString = async (seed = '', { width = 100, height = 100 }: Dimensions) =>
  randomImage(new SeededRandom(hashSeedString(seed)), { width, height });

export const randomImage = async (rng: SeededRandom, dims: Dimensions) => {
  const firstColor = sampleColor(rng);
  const secondColor = sampleColor(rng);
  const motif = rng.nextInt(0, 5);

  let markup = '';
  switch (motif) {
    case 0: {
      markup = drawSolidSvg(dims, firstColor);
      break;
    }
    case 1: {
      markup = drawStripedSvg(dims, firstColor, secondColor, true);
      break;
    }
    case 2: {
      markup = drawStripedSvg(dims, firstColor, secondColor, false);
      break;
    }
    case 3: {
      markup = drawCheckerboardSvg(dims, firstColor, secondColor);
      break;
    }
    case 4: {
      markup = drawDiagonalSvg(dims, firstColor, secondColor);
      break;
    }
  }

  return sharp(Buffer.from(markup)).jpeg({ quality: 50 }).toBuffer();
};
