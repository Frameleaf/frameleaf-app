/**
 * Viewer coordinate-space helpers.
 *
 * - Normalized: resolution-independent [0..1] coordinates with (0, 0) at top-left.
 * - Content: container pixel coordinates after fit/cover scaling and centering offsets.
 * - Natural: intrinsic pixel dimensions of the underlying image or video element.
 */

export type Point = {
  x: number;
  y: number;
};

export type Size = {
  width: number;
  height: number;
};

export type ContentMetrics = {
  contentWidth: number;
  contentHeight: number;
  offsetX: number;
  offsetY: number;
};

export type Rect = {
  top: number;
  left: number;
  width: number;
  height: number;
};

const hasPositiveExtent = ({ width, height }: Size): boolean => width > 0 && height > 0;

const hasContentMetrics = (target: Size | ContentMetrics): target is ContentMetrics => 'contentWidth' in target;

const scaleDimensions = (source: Size, bounds: Size, pickFactor: (sx: number, sy: number) => number): Size => {
  if (!hasPositiveExtent(source)) {
    return { width: 0, height: 0 };
  }
  const factor = pickFactor(bounds.width / source.width, bounds.height / source.height);
  return {
    width: source.width * factor,
    height: source.height * factor,
  };
};

export const scaleToCover = (dimensions: Size, container: Size): Size =>
  scaleDimensions(dimensions, container, Math.max);

export const scaleToFit = (dimensions: Size, container: Size): Size => scaleDimensions(dimensions, container, Math.min);

export const getNaturalSize = (element: HTMLImageElement | HTMLVideoElement): Size =>
  element instanceof HTMLVideoElement
    ? { width: element.videoWidth, height: element.videoHeight }
    : { width: element.naturalWidth, height: element.naturalHeight };

export function mapNormalizedToContent(point: Point, sizeOrMetrics: Size | ContentMetrics): Point {
  if (hasContentMetrics(sizeOrMetrics)) {
    return {
      x: point.x * sizeOrMetrics.contentWidth + sizeOrMetrics.offsetX,
      y: point.y * sizeOrMetrics.contentHeight + sizeOrMetrics.offsetY,
    };
  }
  return {
    x: point.x * sizeOrMetrics.width,
    y: point.y * sizeOrMetrics.height,
  };
}

export function mapNormalizedRectToContent(
  topLeft: Point,
  bottomRight: Point,
  sizeOrMetrics: Size | ContentMetrics,
): Rect {
  const origin = mapNormalizedToContent(topLeft, sizeOrMetrics);
  const extent = mapNormalizedToContent(bottomRight, sizeOrMetrics);
  return {
    top: origin.y,
    left: origin.x,
    width: extent.x - origin.x,
    height: extent.y - origin.y,
  };
}
