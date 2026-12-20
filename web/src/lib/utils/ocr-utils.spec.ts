/** OCR bounding box projection tests. */
import { describe, expect, it } from 'vitest';
import type { OcrBoundingBox as RawOcrBox } from '$lib/stores/ocr.svelte';
import type { Size as ViewportSize } from '$lib/utils/container-utils';
import * as ocrUtils from '$lib/utils/ocr-utils';

function buildQuadBox(
  corners: readonly [number, number, number, number],
  meta: Partial<Pick<RawOcrBox, 'id' | 'text' | 'boxScore' | 'textScore'>> = {},
): RawOcrBox {
  const [left, top, right, bottom] = corners;

  return {
    id: meta.id ?? 'box1',
    assetId: 'asset1',
    x1: left,
    y1: top,
    x2: right,
    y2: top,
    x3: right,
    y3: bottom,
    x4: left,
    y4: bottom,
    boxScore: meta.boxScore ?? 0.9,
    textScore: meta.textScore ?? 0.8,
    text: meta.text ?? 'test',
  };
}

function toPointList(pairs: ReadonlyArray<readonly [number, number]>) {
  return pairs.map(([x, y]) => ({ x, y }));
}

function scalesNormalizedCoordinates() {
  const raw = [buildQuadBox([0.1, 0.2, 0.9, 0.8], { boxScore: 0.95, textScore: 0.9, text: 'hello' })];
  const viewport: ViewportSize = { width: 1000, height: 500 };

  const projected = ocrUtils.getOcrBoundingBoxes(raw, viewport);

  const expectedEntry = {
    id: 'box1',
    text: 'hello',
    confidence: 0.9,
    points: toPointList([
      [100, 100],
      [900, 100],
      [900, 400],
      [100, 400],
    ]),
  };

  expect(projected).toHaveLength(1);
  expect(projected[0]).toMatchObject(expectedEntry);
}

function projectsFullFrameQuad() {
  const projected = ocrUtils.getOcrBoundingBoxes([buildQuadBox([0, 0, 1, 1])], { width: 600, height: 400 });

  expect(projected[0].points).toEqual(
    toPointList([
      [0, 0],
      [600, 0],
      [600, 400],
      [0, 400],
    ]),
  );
}

function handlesEmptyInput() {
  const emptyViewport: ViewportSize = { width: 800, height: 600 };

  expect(ocrUtils.getOcrBoundingBoxes([], emptyViewport)).toEqual([]);
}

function preservesMultipleRegions() {
  const projected = ocrUtils.getOcrBoundingBoxes(
    [
      buildQuadBox([0, 0, 0.5, 0.5], { id: 'a', text: 'first' }),
      buildQuadBox([0.5, 0.5, 1, 1], { id: 'b', textScore: 0.7, text: 'second' }),
    ],
    { width: 200, height: 200 },
  );

  expect(projected.map((item) => item.text)).toEqual(['first', 'second']);
}

function ocrProjectionSuite() {
  it('scales normalized box vertices to display pixels and forwards metadata', scalesNormalizedCoordinates);

  it('projects a unit-square box across the entire display rectangle', projectsFullFrameQuad);

  it('returns an empty list when no OCR boxes are provided', handlesEmptyInput);

  it('preserves order and text across multiple OCR regions', preservesMultipleRegions);
}

describe('OCR bounding box projection', ocrProjectionSuite);
