import { describe, expect, it } from 'vitest';
import * as containerUtils from '$lib/utils/container-utils';
import type { ContentMetrics, Size } from '$lib/utils/container-utils';

const { getNaturalSize, mapNormalizedRectToContent, mapNormalizedToContent, scaleToCover, scaleToFit } = containerUtils;
type ImageDims = { naturalWidth: number; naturalHeight: number; width: number; height: number };
type VideoDims = { videoWidth: number; videoHeight: number; clientWidth: number; clientHeight: number };
const mockImage = (dimensions: ImageDims): HTMLImageElement => ({ ...dimensions }) as unknown as HTMLImageElement;
function mockVideo(dimensions: VideoDims): HTMLVideoElement {
  const video = Object.create(HTMLVideoElement.prototype) as HTMLVideoElement;
  Object.defineProperties(
    video,
    Object.fromEntries(
      Object.entries(dimensions).map(([prop, val]) => [prop, { value: val, writable: true, configurable: true }]),
    ),
  );
  return video;
}
function dimensionFittingSuite() {
  it.each([
    [
      'wide media constrained by container width',
      { width: 2000, height: 1000 },
      { width: 800, height: 600 },
      { width: 800, height: 400 },
    ],
    [
      'tall media constrained by container height',
      { width: 1000, height: 2000 },
      { width: 800, height: 600 },
      { width: 300, height: 600 },
    ],
    ['identical aspect ratios', { width: 1600, height: 900 }, { width: 800, height: 450 }, { width: 800, height: 450 }],
    [
      'square media inside a landscape container',
      { width: 500, height: 500 },
      { width: 800, height: 600 },
      { width: 600, height: 600 },
    ],
    [
      'square media inside a portrait container',
      { width: 500, height: 500 },
      { width: 400, height: 600 },
      { width: 400, height: 400 },
    ],
  ] as const)('scaleToFit computes %s', (_caseName, source, bounds, expected) => {
    expect(scaleToFit(source, bounds)).toEqual(expected);
  });
  it.each([
    [
      'upscaling smaller media to fill the bounds',
      { width: 400, height: 300 },
      { width: 800, height: 600 },
      { width: 800, height: 600 },
    ],
    [
      'matching height when media is wider than the bounds',
      { width: 2000, height: 1000 },
      { width: 800, height: 600 },
      { width: 1200, height: 600 },
    ],
    [
      'matching width when media is taller than the bounds',
      { width: 1000, height: 2000 },
      { width: 800, height: 600 },
      { width: 800, height: 1600 },
    ],
  ] as const)('scaleToCover computes %s', (_caseName, source, bounds, expected) => {
    expect(scaleToCover(source, bounds)).toEqual(expected);
  });
}
function intrinsicSizeSuite() {
  it('reads naturalWidth and naturalHeight from image elements', () => {
    const element = mockImage({ naturalWidth: 4000, naturalHeight: 3000, width: 800, height: 600 });
    expect(getNaturalSize(element)).toEqual({ width: 4000, height: 3000 });
  });
  it('reads videoWidth and videoHeight from video elements', () => {
    const element = mockVideo({ videoWidth: 1920, videoHeight: 1080, clientWidth: 800, clientHeight: 600 });
    expect(getNaturalSize(element)).toEqual({ width: 1920, height: 1080 });
  });
}
function coordinateProjectionSuite() {
  const verticalLetterbox: ContentMetrics = { contentWidth: 800, contentHeight: 400, offsetX: 0, offsetY: 100 };
  const horizontalLetterbox: ContentMetrics = { contentWidth: 300, contentHeight: 600, offsetX: 250, offsetY: 0 };
  const plainSize: Size = { width: 800, height: 400 };
  it.each([
    ['origin corner', { x: 0, y: 0 }, { x: 0, y: 100 }],
    ['far corner', { x: 1, y: 1 }, { x: 800, y: 500 }],
    ['midpoint', { x: 0.5, y: 0.5 }, { x: 400, y: 300 }],
  ] as const)('maps %s onto vertically offset content metrics', (_label, point, expected) => {
    expect(mapNormalizedToContent(point, verticalLetterbox)).toEqual(expected);
  });
  it('applies horizontal offsets when content is pillarboxed', () => {
    expect(mapNormalizedToContent({ x: 0, y: 0 }, horizontalLetterbox)).toEqual({ x: 250, y: 0 });
    expect(mapNormalizedToContent({ x: 1, y: 1 }, horizontalLetterbox)).toEqual({ x: 550, y: 600 });
  });
  it('treats plain Size inputs as zero-offset metrics for points', () => {
    expect(mapNormalizedToContent({ x: 0, y: 0 }, plainSize)).toEqual({ x: 0, y: 0 });
    expect(mapNormalizedToContent({ x: 0.5, y: 0.5 }, plainSize)).toEqual({ x: 400, y: 200 });
    expect(mapNormalizedToContent({ x: 1, y: 1 }, plainSize)).toEqual({ x: 800, y: 400 });
  });
  it.each([
    [
      'inner sub-rectangle with vertical offset',
      { x: 0.25, y: 0.25 },
      { x: 0.75, y: 0.75 },
      verticalLetterbox,
      { left: 200, top: 200, width: 400, height: 200 },
    ],
    [
      'full-frame rectangle with vertical offset',
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      verticalLetterbox,
      { left: 0, top: 100, width: 800, height: 400 },
    ],
    [
      'full-frame rectangle with horizontal offset',
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      horizontalLetterbox,
      { left: 250, top: 0, width: 300, height: 600 },
    ],
    [
      'inner sub-rectangle against zero-offset Size',
      { x: 0.25, y: 0.25 },
      { x: 0.75, y: 0.75 },
      plainSize,
      { left: 200, top: 100, width: 400, height: 200 },
    ],
  ] as const)('projects %s into pixel rect bounds', (_label, start, end, target, expected) => {
    expect(mapNormalizedRectToContent(start, end, target)).toEqual(expected);
  });
}
describe('container dimension fitting', dimensionFittingSuite);
describe('intrinsic media size extraction', intrinsicSizeSuite);
describe('normalized coordinate projection', coordinateProjectionSuite);

describe('coordinate invariants', () => {
  it('preserves endpoint rounding before subtracting offsets', () => {
    const metrics = { contentWidth: 1, contentHeight: 1, offsetX: 2 ** 53, offsetY: -(2 ** 53) };
    expect(mapNormalizedRectToContent({ x: 0, y: 0 }, { x: 1, y: 1 }, metrics)).toEqual({
      left: 2 ** 53,
      top: -(2 ** 53),
      width: 0,
      height: 1,
    });
  });

  it('preserves signed zero, non-finite values, reversed points and inherited metrics without mutation', () => {
    const values = [-0, 0, -1, 1, Number.MIN_VALUE, Number.MAX_VALUE, NaN, Infinity, -Infinity];
    const inherited: ContentMetrics = Object.freeze(
      Object.create({
        contentWidth: 800,
        contentHeight: 600,
        offsetX: 250,
        offsetY: 100,
      }),
    );
    const sizes: (Size | ContentMetrics)[] = [
      Object.freeze({ width: 800, height: 600 }),
      Object.freeze({ width: -0, height: -0 }),
      Object.freeze({ contentWidth: Infinity, contentHeight: 0, offsetX: -Infinity, offsetY: -0 }),
      inherited,
    ];
    for (const size of sizes) {
      for (const x of values) {
        for (const y of values) {
          const topLeft = Object.freeze({ x, y });
          const bottomRight = Object.freeze({ x: y, y: x });
          const tl = mapNormalizedToContent(topLeft, size);
          const br = mapNormalizedToContent(bottomRight, size);
          const result = mapNormalizedRectToContent(topLeft, bottomRight, size);
          expect(result.top).toBe(tl.y);
          expect(result.left).toBe(tl.x);
          expect(result.width).toBe(br.x - tl.x);
          expect(result.height).toBe(br.y - tl.y);
        }
      }
    }
  });

  it('matches independent point mapping across seeded finite rectangles', () => {
    let seed = 0x5e_43_06_39;
    const random = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let i = 0; i < 256; i++) {
      const topLeft = Object.freeze({ x: random() * 4 - 2, y: random() * 4 - 2 });
      const bottomRight = Object.freeze({ x: random() * 4 - 2, y: random() * 4 - 2 });
      const size = Object.freeze({ width: random() * 8000, height: random() * 8000 });
      const metrics = Object.freeze({
        contentWidth: size.width,
        contentHeight: size.height,
        offsetX: random() * 4000,
        offsetY: random() * 4000,
      });
      for (const dimensions of [size, metrics]) {
        const tl = mapNormalizedToContent(topLeft, dimensions);
        const br = mapNormalizedToContent(bottomRight, dimensions);
        expect(mapNormalizedRectToContent(topLeft, bottomRight, dimensions)).toEqual({
          top: tl.y,
          left: tl.x,
          width: br.x - tl.x,
          height: br.y - tl.y,
        });
      }
    }
  });

  it('reads new image and video dimensions after a resize or source change', () => {
    const image = mockImage({ naturalWidth: 2000, naturalHeight: 1000, width: 800, height: 600 });
    const video = mockVideo({ videoWidth: 2000, videoHeight: 1000, clientWidth: 800, clientHeight: 600 });
    expect(getNaturalSize(image)).toEqual(getNaturalSize(video));
    Object.assign(image, { naturalWidth: 1000, naturalHeight: 2000, width: 400, height: 300 });
    Object.assign(video, { videoWidth: 1000, videoHeight: 2000, clientWidth: 400, clientHeight: 300 });
    expect(getNaturalSize(image)).toEqual({ width: 1000, height: 2000 });
    expect(getNaturalSize(video)).toEqual(getNaturalSize(image));
    expect(scaleToFit(getNaturalSize(image), { width: 400, height: 300 })).toEqual({ width: 150, height: 300 });
    expect(scaleToFit(getNaturalSize(video), { width: 400, height: 300 })).toEqual({ width: 150, height: 300 });
  });
});
