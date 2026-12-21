import { createHash } from 'node:crypto';
import { expect, suite as describe, test as it } from 'vitest';
import type { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import type { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import { AssetEditAction, MirrorAxis } from 'src/dtos/editing.dto.js';
import {
  createAffineMatrix,
  getOutputDimensions,
  transformFaceBoundingBox,
  transformOcrBoundingBox,
  transformPoints,
} from 'src/utils/transform.js';

const CANVAS_SIZE = { width: 1000, height: 800 };

const cropAction = (x: number, y: number, width: number, height: number): AssetEditActionItem => ({
  action: AssetEditAction.Crop,
  parameters: { x, y, width, height },
});

const rotateAction = (angle: number): AssetEditActionItem => ({
  action: AssetEditAction.Rotate,
  parameters: { angle },
});

const mirrorAction = (axis: MirrorAxis): AssetEditActionItem => ({
  action: AssetEditAction.Mirror,
  parameters: { axis },
});

describe('coordinate transformation utilities', () => {
  describe('transformFaceBoundingBox', () => {
    const sampleFace = {
      boundingBoxX1: 100,
      boundingBoxY1: 100,
      boundingBoxX2: 200,
      boundingBoxY2: 200,
      imageWidth: 1000,
      imageHeight: 800,
    };

    it('returns the original face object reference when edits are empty', () => {
      expect(transformFaceBoundingBox(sampleFace, [], CANVAS_SIZE)).toBe(sampleFace);
    });

    describe('crop edits', () => {
      it('shifts coordinates by crop origin and updates output image dimensions', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [cropAction(50, 50, 400, 300)], CANVAS_SIZE);
        expect(transformed).toMatchObject({
          boundingBoxX1: 50,
          boundingBoxY1: 50,
          boundingBoxX2: 150,
          boundingBoxY2: 150,
          imageWidth: 400,
          imageHeight: 300,
        });
      });

      it('produces negative coordinates when the face extends outside the crop origin', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [cropAction(150, 150, 400, 300)], CANVAS_SIZE);
        expect(transformed).toMatchObject({
          boundingBoxX1: -50,
          boundingBoxY1: -50,
          boundingBoxX2: 50,
          boundingBoxY2: 50,
        });
      });
    });

    describe('rotation edits', () => {
      it('rotates coordinates and swaps dimensions at 90 degrees clockwise', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [rotateAction(90)], CANVAS_SIZE);
        expect(transformed).toMatchObject({
          imageWidth: 800,
          imageHeight: 1000,
          boundingBoxX1: 600,
          boundingBoxY1: 100,
          boundingBoxX2: 700,
          boundingBoxY2: 200,
        });
      });

      it('rotates coordinates while keeping dimensions at 180 degrees', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [rotateAction(180)], CANVAS_SIZE);
        expect(transformed).toMatchObject({
          imageWidth: 1000,
          imageHeight: 800,
          boundingBoxX1: 800,
          boundingBoxY1: 600,
          boundingBoxX2: 900,
          boundingBoxY2: 700,
        });
      });

      it('swaps output dimensions at 270 degrees', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [rotateAction(270)], CANVAS_SIZE);
        expect(transformed).toMatchObject({ imageWidth: 800, imageHeight: 1000 });
      });
    });

    describe('mirror edits', () => {
      it('reflects x-coordinates for horizontal mirroring', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [mirrorAction(MirrorAxis.Horizontal)], CANVAS_SIZE);
        expect(transformed).toMatchObject({
          boundingBoxX1: 800,
          boundingBoxY1: 100,
          boundingBoxX2: 900,
          boundingBoxY2: 200,
          imageWidth: 1000,
          imageHeight: 800,
        });
      });

      it('reflects y-coordinates for vertical mirroring', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [mirrorAction(MirrorAxis.Vertical)], CANVAS_SIZE);
        expect(transformed).toMatchObject({
          boundingBoxX1: 100,
          boundingBoxY1: 600,
          boundingBoxX2: 200,
          boundingBoxY2: 700,
          imageWidth: 1000,
          imageHeight: 800,
        });
      });
    });

    describe('chained edits', () => {
      it('applies crop followed by 90-degree rotation', () => {
        const transformed = transformFaceBoundingBox(
          sampleFace,
          [cropAction(50, 50, 400, 300), rotateAction(90)],
          CANVAS_SIZE,
        );
        expect(transformed).toMatchObject({ imageWidth: 300, imageHeight: 400 });
      });

      it('applies crop followed by vertical mirror', () => {
        const transformed = transformFaceBoundingBox(
          sampleFace,
          [cropAction(0, 0, 500, 400), mirrorAction(MirrorAxis.Vertical)],
          CANVAS_SIZE,
        );
        expect(transformed).toMatchObject({
          boundingBoxX1: 100,
          boundingBoxX2: 200,
          boundingBoxY1: 200,
          boundingBoxY2: 300,
        });
      });
    });

    describe('rescaled target dimensions', () => {
      it('rescales face coordinates when target dimensions differ from stored image dimensions', () => {
        const transformed = transformFaceBoundingBox(sampleFace, [cropAction(50, 50, 200, 150)], {
          width: 500,
          height: 400,
        });
        expect(transformed).toMatchObject({
          boundingBoxX1: 0,
          boundingBoxY1: 0,
          boundingBoxX2: 50,
          boundingBoxY2: 50,
        });
      });

      it('truncates transformed face coordinates to whole integers', () => {
        const edits = [cropAction(50, 50, 250, 250)];

        expect(transformFaceBoundingBox(sampleFace, edits, { width: 1000, height: 400 })).toMatchObject({
          boundingBoxX1: 50,
          boundingBoxY1: 0,
          boundingBoxX2: 150,
          boundingBoxY2: 50,
        });
        expect(transformFaceBoundingBox(sampleFace, edits, { width: 1001, height: 401 })).toMatchObject({
          boundingBoxX1: 50,
          boundingBoxY1: 0,
          boundingBoxX2: 150,
          boundingBoxY2: 50,
        });
        expect(transformFaceBoundingBox(sampleFace, edits, { width: 999, height: 399 })).toMatchObject({
          boundingBoxX1: 49,
          boundingBoxY1: -0,
          boundingBoxX2: 149,
          boundingBoxY2: 49,
        });
      });
    });
  });

  describe('transformOcrBoundingBox', () => {
    const sampleOcr: AssetOcrResponseDto = {
      id: 'ocr-1',
      assetId: 'asset-1',
      x1: 0.1,
      y1: 0.1,
      x2: 0.2,
      y2: 0.1,
      x3: 0.2,
      y3: 0.2,
      x4: 0.1,
      y4: 0.2,
      boxScore: 0.9,
      textScore: 0.85,
      text: 'Test OCR',
    };

    const expectCornersClose = (
      actual: AssetOcrResponseDto,
      expected: [number, number, number, number, number, number, number, number],
    ) => {
      const [x1, y1, x2, y2, x3, y3, x4, y4] = expected;
      expect(actual.x1).toBeCloseTo(x1, 5);
      expect(actual.y1).toBeCloseTo(y1, 5);
      expect(actual.x2).toBeCloseTo(x2, 5);
      expect(actual.y2).toBeCloseTo(y2, 5);
      expect(actual.x3).toBeCloseTo(x3, 5);
      expect(actual.y3).toBeCloseTo(y3, 5);
      expect(actual.x4).toBeCloseTo(x4, 5);
      expect(actual.y4).toBeCloseTo(y4, 5);
    };

    it('returns the original OCR object reference when edits are empty', () => {
      expect(transformOcrBoundingBox(sampleOcr, [], CANVAS_SIZE)).toBe(sampleOcr);
    });

    it('renormalizes OCR corners into the cropped frame', () => {
      const transformed = transformOcrBoundingBox(sampleOcr, [cropAction(100, 80, 400, 320)], CANVAS_SIZE);
      expectCornersClose(transformed, [0, 0, 0.25, 0, 0.25, 0.25, 0, 0.25]);
    });

    describe('rotations', () => {
      it('rotates normalized corners by 90 degrees and reorders vertices', () => {
        const transformed = transformOcrBoundingBox(sampleOcr, [rotateAction(90)], CANVAS_SIZE);
        expect(transformed.id).toBe(sampleOcr.id);
        expect(transformed.text).toBe(sampleOcr.text);
        expectCornersClose(transformed, [0.8, 0.1, 0.9, 0.1, 0.9, 0.2, 0.8, 0.2]);
      });

      it('produces identical vertex ordering for consecutive 90-degree rotations vs a single 180-degree rotation', () => {
        const twoQuarterTurns = transformOcrBoundingBox(sampleOcr, [rotateAction(90), rotateAction(90)], CANVAS_SIZE);
        const halfTurn = transformOcrBoundingBox(sampleOcr, [rotateAction(180)], CANVAS_SIZE);
        for (const coord of ['x1', 'y1', 'x2', 'y2', 'x3', 'y3', 'x4', 'y4'] as const) {
          expect(twoQuarterTurns[coord]).toBeCloseTo(halfTurn[coord], 5);
        }
      });

      it('rotates normalized corners by 180 degrees and reorders vertices', () => {
        const transformed = transformOcrBoundingBox(sampleOcr, [rotateAction(180)], CANVAS_SIZE);
        expectCornersClose(transformed, [0.8, 0.8, 0.9, 0.8, 0.9, 0.9, 0.8, 0.9]);
      });

      it('rotates normalized corners by 270 degrees and reorders vertices', () => {
        const transformed = transformOcrBoundingBox(sampleOcr, [rotateAction(270)], CANVAS_SIZE);
        expect(transformed.id).toBe(sampleOcr.id);
        expect(transformed.text).toBe(sampleOcr.text);
        expectCornersClose(transformed, [0.1, 0.8, 0.2, 0.8, 0.2, 0.9, 0.1, 0.9]);
      });
    });

    describe('mirrors', () => {
      it('reflects normalized x-coordinates on horizontal mirror', () => {
        const transformed = transformOcrBoundingBox(sampleOcr, [mirrorAction(MirrorAxis.Horizontal)], CANVAS_SIZE);
        expect(transformed.x1).toBeCloseTo(0.9, 5);
        expect(transformed.y1).toBeCloseTo(0.1, 5);
      });

      it('reflects normalized y-coordinates on vertical mirror', () => {
        const transformed = transformOcrBoundingBox(sampleOcr, [mirrorAction(MirrorAxis.Vertical)], CANVAS_SIZE);
        expect(transformed.x1).toBeCloseTo(0.1, 5);
        expect(transformed.y1).toBeCloseTo(0.9, 5);
      });
    });

    it('preserves OCR metadata fields across chained transforms', () => {
      const transformed = transformOcrBoundingBox(
        sampleOcr,
        [cropAction(0, 0, 500, 400), rotateAction(90)],
        CANVAS_SIZE,
      );
      expect(transformed).toMatchObject({
        id: sampleOcr.id,
        assetId: sampleOcr.assetId,
        boxScore: sampleOcr.boxScore,
        textScore: sampleOcr.textScore,
        text: sampleOcr.text,
      });
    });
  });

  describe('transformPoints', () => {
    it('preserves input references on no-op transforms and never mutates frozen inputs across forward/inverse chains', () => {
      const frozenPoints = Object.freeze([Object.freeze({ x: -0, y: 20 }), Object.freeze({ x: 40, y: -30 })]);
      const inputList = [...frozenPoints];
      const bounds = { width: 100, height: 80 };

      const noOpResult = transformPoints(inputList, [], bounds);
      expect(noOpResult.points).not.toBe(inputList);
      expect(noOpResult.points[0]).toBe(frozenPoints[0]);
      expect(Object.is(noOpResult.points[0].x, -0)).toBe(true);

      const straightenOnly: AssetEditActionItem[] = [{ action: AssetEditAction.Straighten, parameters: { angle: 12 } }];
      expect(transformPoints(inputList, straightenOnly, bounds).points[0]).toBe(frozenPoints[0]);

      const fullChain: AssetEditActionItem[] = [
        rotateAction(90),
        cropAction(10, 5, 60, 40),
        mirrorAction(MirrorAxis.Horizontal),
        mirrorAction(MirrorAxis.Vertical),
      ];
      for (const inverse of [false, true]) {
        const output = transformPoints(inputList, fullChain, bounds, { inverse });
        expect(output.points[0]).not.toBe(frozenPoints[0]);
        expect(output.points[1]).not.toBe(frozenPoints[1]);
      }

      expect(frozenPoints[0]).toEqual({ x: -0, y: 20 });
      expect(frozenPoints[1]).toEqual({ x: 40, y: -30 });
    });

    it('reproduces exact seeded geometry digest across points, faces, OCR boxes, output sizes, and affine matrices', () => {
      let state = 0x51_f1_5e;
      const nextUnitFloat = () => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return state / 2 ** 32;
      };

      const digest = createHash('sha256');
      for (let idx = 0; idx < 256; idx++) {
        const space = { width: 1 + Math.floor(nextUnitFloat() * 8192), height: 1 + Math.floor(nextUnitFloat() * 8192) };
        const fullRecipe: AssetEditActionItem[] = [
          rotateAction((idx % 4) * 90),
          mirrorAction(MirrorAxis.Horizontal),
          cropAction(
            Math.floor(nextUnitFloat() * 80),
            Math.floor(nextUnitFloat() * 80),
            1 + Math.floor(nextUnitFloat() * 4096),
            1 + Math.floor(nextUnitFloat() * 4096),
          ),
          mirrorAction(MirrorAxis.Vertical),
          { action: AssetEditAction.Straighten, parameters: { angle: 7.5 } },
        ];
        const edits = fullRecipe.slice(idx % 6);
        const pts = Array.from({ length: idx % 17 }, () => ({
          x: (nextUnitFloat() - 0.25) * space.width,
          y: (nextUnitFloat() - 0.25) * space.height,
        }));
        const faceBox = {
          boundingBoxX1: nextUnitFloat() * 400,
          boundingBoxX2: nextUnitFloat() * 1000,
          boundingBoxY1: nextUnitFloat() * 400,
          boundingBoxY2: nextUnitFloat() * 1000,
          imageWidth: 1001,
          imageHeight: 997,
        };
        const ocrBox: AssetOcrResponseDto = {
          id: 'box',
          assetId: 'asset',
          x1: 0.1,
          y1: 0.2,
          x2: 0.4,
          y2: 0.21,
          x3: 0.41,
          y3: 0.6,
          x4: 0.11,
          y4: 0.59,
          boxScore: 0.8,
          textScore: 0.9,
          text: 'geometry',
        };

        digest.update(
          JSON.stringify(
            [
              transformPoints(pts, edits, space),
              transformPoints(pts, edits, space, { inverse: true }),
              transformFaceBoundingBox(faceBox, edits, space),
              transformOcrBoundingBox(ocrBox, edits, space),
              getOutputDimensions(edits, space),
              createAffineMatrix(edits, { pointSpace: space, targetSpace: { width: 777, height: 555 } }),
            ],
            (_k, val) => (typeof val === 'number' && Object.is(val, -0) ? '-0' : val),
          ),
        );
      }

      expect(digest.digest('hex')).toBe('720a12a54effed9f34c0a35066a7a65216f4c698662d475758334df8d0692a1d');
    });
  });
});
