/** Face bounding box projection tests. */
import { describe, expect, it } from 'vitest';
import type { Faces as ViewerFace } from '$lib/managers/asset-viewer-manager.svelte';
import type { Size as DisplaySize } from '$lib/utils/container-utils';
import * as peopleUtils from '$lib/utils/people-utils';

const getBoundingBox = peopleUtils.getBoundingBox;
function buildFaceFromTuple(
  id: string,
  modelDims: readonly [number, number],
  bounds: readonly [number, number, number, number],
): ViewerFace {
  const [imageWidth, imageHeight] = modelDims;
  const [boundingBoxX1, boundingBoxY1, boundingBoxX2, boundingBoxY2] = bounds;
  return { id, imageWidth, imageHeight, boundingBoxX1, boundingBoxY1, boundingBoxX2, boundingBoxY2 };
}
function makeFace(patch: Partial<ViewerFace> = {}): ViewerFace {
  return { ...buildFaceFromTuple('face-1', [4000, 3000], [1000, 750, 2000, 1500]), ...patch };
}
function scalesModelSpaceFace() {
  const displaySize: DisplaySize = { width: 800, height: 600 };
  const [box] = peopleUtils.getBoundingBox([makeFace()], displaySize);
  expect(box).toEqual({ id: 'face-1', top: 150, left: 200, width: 200, height: 150 });
}
function mapsFullFrameFace() {
  const fullFrame = buildFaceFromTuple('face-1', [1000, 1000], [0, 0, 1000, 1000]);
  expect(peopleUtils.getBoundingBox([fullFrame], { width: 600, height: 600 })).toEqual([
    { id: 'face-1', top: 0, left: 0, width: 600, height: 600 },
  ]);
}
function returnsEmptyForNoFaces() {
  const viewport: DisplaySize = { width: 800, height: 600 };
  expect(peopleUtils.getBoundingBox([], viewport)).toEqual([]);
}
function ordersMultipleFacesHorizontally() {
  const leftFace = buildFaceFromTuple('face-1', [4000, 3000], [0, 0, 1000, 1000]);
  const rightFace = buildFaceFromTuple('face-2', [4000, 3000], [2000, 1500, 3000, 2500]);
  const projected = peopleUtils.getBoundingBox([leftFace, rightFace], { width: 800, height: 600 });
  expect(projected).toHaveLength(2);
  expect(projected[0].left).toBeLessThan(projected[1].left);
}
function faceProjectionSuite() {
  it('converts model-space face coordinates into rendered display pixels', scalesModelSpaceFace);
  it('spans the full display dimensions for a full-frame face box', mapsFullFrameFace);
  it('returns an empty list when given no faces', returnsEmptyForNoFaces);
  it('projects multiple faces while preserving relative horizontal placement', ordersMultipleFacesHorizontally);
}
function faceInvariantSuite() {
  it('uses each face model resolution independently', () => {
    const faces = [
      makeFace(),
      makeFace({
        id: 'second',
        imageWidth: 800,
        imageHeight: 600,
        boundingBoxX1: 200,
        boundingBoxY1: 150,
        boundingBoxX2: 400,
        boundingBoxY2: 300,
      }),
    ];
    expect(getBoundingBox(faces, { width: 800, height: 600 })).toEqual([
      { id: 'face-1', top: 150, left: 200, width: 200, height: 150 },
      { id: 'second', top: 150, left: 200, width: 200, height: 150 },
    ]);
  });

  it('preserves input order and duplicate ids without changing frozen face data', () => {
    const faces = [makeFace({ id: 'same' }), makeFace({ id: 'same', boundingBoxX1: 0 })];
    const before = structuredClone(faces);
    for (const face of faces) {
      Object.freeze(face);
    }
    Object.freeze(faces);
    const size = Object.freeze({ width: 800, height: 600 });
    expect(getBoundingBox(faces, size)).toEqual([
      { id: 'same', top: 150, left: 200, width: 200, height: 150 },
      { id: 'same', top: 150, left: 0, width: 400, height: 150 },
    ]);
    expect(faces).toEqual(before);
  });

  it('uses the current display size on every call', () => {
    const faces = [makeFace()];
    expect(getBoundingBox(faces, { width: 800, height: 600 })[0]).toEqual({
      id: 'face-1',
      top: 150,
      left: 200,
      width: 200,
      height: 150,
    });
    expect(getBoundingBox(faces, { width: 400, height: 300 })[0]).toEqual({
      id: 'face-1',
      top: 75,
      left: 100,
      width: 100,
      height: 75,
    });
  });

  it('retains signed geometry outside the model bounds without clamping or reversing endpoints', () => {
    const face = makeFace({
      imageWidth: 100,
      imageHeight: 100,
      boundingBoxX1: -10,
      boundingBoxY1: -20,
      boundingBoxX2: -20,
      boundingBoxY2: 120,
    });
    expect(getBoundingBox([face], { width: 200, height: 100 })).toEqual([
      { id: 'face-1', top: -20, left: -20, width: -20, height: 140 },
    ]);
  });
}
describe('face bounding box projection', faceProjectionSuite);
describe('face bounding box invariants', faceInvariantSuite);
