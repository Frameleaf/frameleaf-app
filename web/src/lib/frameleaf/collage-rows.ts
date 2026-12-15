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
/** How much of a photo a featured block may crop away, the featured photo's or a side row's. */
const COLLAGE_MAX_CROP = 0.2;

/** What is cropped from a photo of shape `ratio` filling a box of shape `box`. */
const cropOf = (ratio: number, box: number) => 1 - Math.min(ratio / box, box / ratio);

/**
 * Where a month's collage leaves off, so the next month carries it on: which side the next featured
 * photo takes (`blocks`, its parity) and how many photos have passed since the last featured block
 * (`since`), so a block deferred at the month's end is not held back ten more photos.
 */
export type CollageState = { blocks: number; since: number };
export const COLLAGE_START: CollageState = { blocks: 0, since: 0 };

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
  /** The state at `tailStart`, for the month that carries the tail on. */
  state: CollageState;
};

/**
 * The photos that fill `width` at `height`, from `start`: how many, 0 if too few are left, or -1 if
 * the row nearest the height would crop its photos more than {@link COLLAGE_MAX_CROP}.
 */
const fillRow = (ratios: readonly number[], start: number, width: number, height: number, gap: number) => {
  // A row whose natural height is `fill` crops this much when it is drawn at `height`.
  const fits = (fill: number) => cropOf(fill, height) <= COLLAGE_MAX_CROP;
  let sum = 0;
  for (let end = start; end < ratios.length; end++) {
    sum += ratios[end];
    const count = end - start + 1;
    const fill = (width - gap * (count - 1)) / sum;
    if (fill <= height) {
      if (count > 1) {
        // One photo fewer leaves a taller row: take it when it is the nearer of the two.
        const fewer = (width - gap * (count - 2)) / (sum - ratios[end]);
        if (fewer - height < height - fill && fits(fewer)) {
          return count - 1;
        }
      }
      return fits(fill) ? count : -1;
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
    state = COLLAGE_START,
  }: { width: number; rowHeight: number; gap: number; caption: number; closeTail: boolean; state?: CollageState },
  rowsLayout: RowsLayout,
): CollageLayout => {
  const ratios = items.map((item) => item.ratio);
  const positions: (CommonPosition | undefined)[] = Array.from({ length: items.length }, () => undefined);
  let top = 0;
  let rowCount = 0;
  let blocks = state.blocks;
  // The index the last featured block ended at; before this flow, as far back as the state says.
  let lastEnd = -state.since;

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

  const finish = (tailStart: number): CollageLayout => ({
    positions,
    tailStart,
    rowCount,
    height: Math.max(0, top - gap),
    state: { blocks, since: tailStart - lastEnd },
  });

  // The block: the featured photo two rows and a gutter tall (its caption under the lower row), and
  // two rows beside it at the row height. `null` when the photo or a side row would crop too much,
  // 0 when too few photos follow it yet.
  const blockHeight = rowHeight * 2 + caption + gap;
  const blockAt = (feature: number) => {
    const featureWidth = Math.round(
      Math.min(width * FEATURE_MAX_SHARE, Math.max(width * FEATURE_MIN_SHARE, ratios[feature] * blockHeight)),
    );
    if (cropOf(ratios[feature], featureWidth / blockHeight) > COLLAGE_MAX_CROP) {
      return null;
    }
    const sideWidth = width - featureWidth - gap;
    const first = fillRow(ratios, feature + 1, sideWidth, rowHeight, gap);
    const second = first > 0 ? fillRow(ratios, feature + 1 + first, sideWidth, rowHeight, gap) : first;
    if (first < 0 || second < 0) {
      return null;
    }
    return second === 0 ? 0 : { featureWidth, sideWidth, first, second };
  };

  let start = 0;
  while (start < items.length) {
    let feature = -1;
    let block: ReturnType<typeof blockAt> = null;
    if (width >= COLLAGE_MIN_WIDTH) {
      for (let index = Math.max(start, lastEnd + COLLAGE_MIN_BETWEEN); index < items.length; index++) {
        if (items[index].featured) {
          block = blockAt(index);
          if (block !== null) {
            feature = index;
            break;
          }
        }
      }
    }
    if (feature === -1) {
      return finish(placeRows(start, items.length, false, closeTail));
    }
    if (!block) {
      // Too few photos left for the block. A month carries it on to the next; the last one has none.
      return finish(closeTail ? placeRows(start, items.length, false, true) : placeRows(start, feature, true, true));
    }

    const resumed = placeRows(start, feature, true, true);
    if (resumed < feature) {
      // The rows before the block could not all fill the width: leave the block for later.
      return finish(resumed);
    }
    const { featureWidth, sideWidth, first, second } = block;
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
    lastEnd = start;
  }
  return finish(items.length);
};
