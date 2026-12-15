import type { CommonPosition } from '$lib/utils/layout-utils';

/**
 * The Comfortable layout's collage (View menu, Browse and Work): even justified rows, where now and
 * then a featured photo — a portrait, a video, a favorite or one rated 4 or more — spans two rows and
 * two shorter rows fill the space beside it, the side alternating. Pure, so a month is laid out from
 * its aspect ratios and flags alone, like the rows around it.
 */

/** Photos between two featured tiles at least, so they stay occasional. */
const COLLAGE_MIN_BETWEEN = 10;
/** A featured tile's width as a share of the row, held between these (the photo crops to fit). */
const FEATURE_MIN_SHARE = 0.26;
const FEATURE_MAX_SHARE = 0.5;
/** Narrower than this (phones), the rows stay plain: two rows beside a tile would be too small. */
export const COLLAGE_MIN_WIDTH = 600;
/** How far a row beside a featured tile may be from the row height before the photos crop to fit. */
const ROW_SLACK = 0.25;

export type CollageItem = { ratio: number; featured: boolean };

/** Whether a photo may be featured: a portrait, a video, a favorite, or rated 4 or more. */
export const isFeatured = (asset: { ratio: number; isVideo: boolean; isFavorite: boolean; rating?: number | null }) =>
  asset.ratio < 0.85 || asset.isVideo || asset.isFavorite || (asset.rating ?? 0) >= 4;

export type RowsLayout = (
  ratios: readonly number[],
  closeTail: boolean,
  allFull: boolean,
) => { rows: { indexes: number[]; widths: number[]; height: number }[]; tailStart: number };

export type CollageLayout = {
  positions: (CommonPosition | undefined)[];
  tailStart: number;
  rowCount: number;
  height: number;
};

/** The photos that fill `width` at about `height`, from `start`: how many, or 0 if too few are left. */
const fillRow = (ratios: readonly number[], start: number, width: number, height: number, gap: number) => {
  let sum = 0;
  for (let end = start; end < ratios.length; end++) {
    sum += ratios[end];
    const count = end - start + 1;
    const fill = (width - gap * (count - 1)) / sum;
    if (fill <= height) {
      if (count === 1) {
        return 1;
      }
      // Take one photo fewer when that row is nearer the height and not much taller.
      const fewer = (width - gap * (count - 2)) / (sum - ratios[end]);
      return fewer <= height * (1 + ROW_SLACK) && fewer - height < height - fill ? count - 1 : count;
    }
  }
  return 0;
};

/** Widths for photos sharing `width` in proportion to their shapes, meeting the gutters exactly. */
const shareWidths = (ratios: readonly number[], indexes: number[], width: number, gap: number) => {
  const room = Math.max(indexes.length, width - gap * (indexes.length - 1));
  const total = indexes.reduce((sum, index) => sum + ratios[index], 0);
  let left = 0;
  let running = 0;
  return indexes.map((index, position) => {
    running += ratios[index];
    const right = position === indexes.length - 1 ? room : Math.round((room * running) / total);
    const tileWidth = Math.max(1, right - left);
    left = right;
    return tileWidth;
  });
};

/**
 * Lay `items` out as a collage `width` wide. `rowsLayout` lays a run of photos between featured
 * tiles in even rows (`allFull`: every row fills the width, so a featured block can follow). Without
 * `closeTail` a featured block that cannot be completed yet is left open with the rows after it, so
 * the next month carries it on, as the plain rows do.
 */
export const collageLayout = (
  items: readonly CollageItem[],
  {
    width,
    rowHeight,
    gap,
    caption,
    closeTail,
  }: { width: number; rowHeight: number; gap: number; caption: number; closeTail: boolean },
  rowsLayout: RowsLayout,
): CollageLayout => {
  const ratios = items.map((item) => item.ratio);
  const positions: (CommonPosition | undefined)[] = Array.from({ length: items.length }, () => undefined);
  let top = 0;
  let rowCount = 0;
  let blocks = 0;

  const placeRows = (start: number, end: number, allFull: boolean, close: boolean) => {
    const { rows, tailStart } = rowsLayout(ratios.slice(start, end), close, allFull);
    for (const row of rows) {
      let left = 0;
      for (const [position, offset] of row.indexes.entries()) {
        positions[start + offset] = { top, left, width: row.widths[position], height: row.height };
        left += row.widths[position] + gap;
      }
      top += row.height + caption + gap;
      rowCount++;
    }
    return start + tailStart;
  };

  let start = 0;
  while (start < items.length) {
    let feature = -1;
    if (width >= COLLAGE_MIN_WIDTH) {
      for (let index = start + COLLAGE_MIN_BETWEEN; index < items.length; index++) {
        if (items[index].featured) {
          feature = index;
          break;
        }
      }
    }
    if (feature === -1) {
      return { positions, tailStart: placeRows(start, items.length, false, closeTail), rowCount, height: top - gap };
    }

    // The block: the featured photo two rows and a gutter tall (its caption under the lower row),
    // and two rows beside it at the row height.
    const blockHeight = rowHeight * 2 + caption + gap;
    const featureWidth = Math.round(
      Math.min(width * FEATURE_MAX_SHARE, Math.max(width * FEATURE_MIN_SHARE, ratios[feature] * blockHeight)),
    );
    const sideWidth = width - featureWidth - gap;
    const first = fillRow(ratios, feature + 1, sideWidth, rowHeight, gap);
    const second = first ? fillRow(ratios, feature + 1 + first, sideWidth, rowHeight, gap) : 0;
    if (!second) {
      // Too few photos left for the block. A month carries it on to the next; the last one has none.
      if (!closeTail) {
        return { positions, tailStart: placeRows(start, feature, true, true), rowCount, height: top - gap };
      }
      return { positions, tailStart: placeRows(start, items.length, false, true), rowCount, height: top - gap };
    }

    const resumed = placeRows(start, feature, true, true);
    if (resumed < feature) {
      // The rows before the block could not all fill the width: leave the block for later.
      return { positions, tailStart: resumed, rowCount, height: top - gap };
    }
    const onLeft = blocks % 2 === 0;
    const sideLeft = onLeft ? featureWidth + gap : 0;
    positions[feature] = { top, left: onLeft ? 0 : sideWidth + gap, width: featureWidth, height: blockHeight };
    for (const [row, [from, count]] of [
      [feature + 1, first],
      [feature + 1 + first, second],
    ].entries()) {
      const indexes = Array.from({ length: count }, (_, offset) => from + offset);
      const widths = shareWidths(ratios, indexes, sideWidth, gap);
      let left = sideLeft;
      for (const [position, index] of indexes.entries()) {
        positions[index] = {
          top: top + row * (rowHeight + caption + gap),
          left,
          width: widths[position],
          height: rowHeight,
        };
        left += widths[position] + gap;
      }
    }
    top += blockHeight + caption + gap;
    rowCount += 2;
    blocks++;
    start = feature + 1 + first + second;
  }
  return { positions, tailStart: items.length, rowCount, height: Math.max(0, top - gap) };
};
