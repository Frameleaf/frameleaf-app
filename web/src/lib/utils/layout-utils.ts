import type { AssetResponseDto } from '@frameleaf/sdk';
import createJustifiedLayout from 'justified-layout';
import { filledJustifiedLayout } from '$lib/frameleaf/justified-rows';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
import { getAssetRatio } from '$lib/utils/asset-utils';
import { isTimelineAsset } from '$lib/utils/timeline-util';

export type CommonPosition = {
  top: number;
  left: number;
  width: number;
  height: number;
};

export type CommonJustifiedLayout = {
  containerWidth: number;
  containerHeight: number;
  getTop(boxIdx: number): number;
  getLeft(boxIdx: number): number;
  getWidth(boxIdx: number): number;
  getHeight(boxIdx: number): number;
  getPosition(boxIdx: number): CommonPosition;
};

export type CommonLayoutOptions = {
  rowHeight: number;
  rowWidth: number;
  spacing: number;
  heightTolerance: number;
  /**
   * Frameleaf (FL-33): stretch the final row of a group to the container width when it fits inside
   * the height tolerance, so a day group with only a few photos still fills the timeline.
   */
  fillRowWidth?: boolean;
  /**
   * Frameleaf (FL-33, T-7): space for a caption under every row. Tiles keep the row height; the next
   * row starts this much lower and the group grows by it per row. Honoured by the filling layout.
   */
  captionHeight?: number;
  /**
   * Frameleaf: choose every row break together so rows stay near one height (the View menu's
   * Comfortable Browse and Work), instead of filling one row at a time. Honoured by the filling layout.
   */
  balanced?: boolean;
};

const toAspectRatios = (assets: readonly (TimelineAsset | AssetResponseDto)[]): number[] =>
  assets.map((asset) => (isTimelineAsset(asset) ? asset.ratio : (getAssetRatio(asset) ?? 1)));

const firstRowWidth = (boxes: readonly CommonPosition[]): number => {
  let width = 0;
  for (const box of boxes) {
    if (box.top !== 0) {
      break;
    }
    width = box.left + box.width;
  }
  return width;
};

class NativeJustifiedLayout implements CommonJustifiedLayout {
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly #boxes: readonly CommonPosition[];

  constructor(boxes: readonly CommonPosition[], containerHeight: number) {
    this.#boxes = boxes;
    this.containerWidth = firstRowWidth(boxes);
    this.containerHeight = containerHeight;
  }

  getTop(boxIdx: number): number {
    return this.#boxes[boxIdx]?.top;
  }

  getLeft(boxIdx: number): number {
    return this.#boxes[boxIdx]?.left;
  }

  getWidth(boxIdx: number): number {
    return this.#boxes[boxIdx]?.width;
  }

  getHeight(boxIdx: number): number {
    return this.#boxes[boxIdx]?.height;
  }

  getPosition(boxIdx: number): CommonPosition {
    const box = this.#boxes[boxIdx];
    return { top: box.top, left: box.left, width: box.width, height: box.height };
  }
}

export function getJustifiedLayoutFromAssets(
  assets: TimelineAsset[] | AssetResponseDto[],
  options: CommonLayoutOptions,
): CommonJustifiedLayout {
  if (options.fillRowWidth) {
    return filledJustifiedLayout(toAspectRatios(assets), options);
  }
  return justifiedLayout(assets, options);
}

export function justifiedLayout(
  assets: (TimelineAsset | AssetResponseDto)[],
  options: CommonLayoutOptions,
): CommonJustifiedLayout {
  if (assets.length === 0) {
    return new NativeJustifiedLayout([], 0);
  }

  const geometry = createJustifiedLayout(toAspectRatios(assets), {
    targetRowHeight: options.rowHeight,
    containerWidth: options.rowWidth,
    boxSpacing: options.spacing,
    targetRowHeightTolerance: options.heightTolerance,
    containerPadding: 0,
  });

  return new NativeJustifiedLayout(geometry.boxes, geometry.containerHeight);
}
