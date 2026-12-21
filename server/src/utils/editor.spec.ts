import { expect, suite, test } from 'vitest';
import type { AssetFace as FaceRecord } from 'src/database.js';
import type { AssetOcrResponseDto as OcrDto } from 'src/dtos/ocr.dto.js';
import { SourceType as DetectionSource } from 'src/enum.js';
import {
  boundingBoxOverlap as computeOverlap,
  checkFaceVisibility as partitionFaces,
  checkOcrVisibility as partitionOcr,
} from 'src/utils/editor.js';

type VisibilityOcr = OcrDto & { isVisible: boolean };

const SQUARE_FRAME = { width: 1000, height: 1000 };
const LEFT_HALF_CROP = { x1: 0, y1: 0, x2: 500, y2: 500 };

const buildFace = (overrides: Partial<FaceRecord> = {}): FaceRecord => {
  const base: FaceRecord = {
    id: 'sample-face',
    assetId: 'sample-asset',
    updateId: 'sample-update',
    deletedAt: null,
    personGroupId: null,
    person: null,
    sourceType: DetectionSource.MachineLearning,
    updatedAt: new Date(0),
    isVisible: true,
    imageWidth: SQUARE_FRAME.width,
    imageHeight: SQUARE_FRAME.height,
    boundingBoxX1: 100,
    boundingBoxY1: 100,
    boundingBoxX2: 200,
    boundingBoxY2: 200,
  };
  return { ...base, ...overrides };
};

const buildOcr = (overrides: Partial<VisibilityOcr> = {}): VisibilityOcr => {
  const base: VisibilityOcr = {
    id: 'sample-ocr',
    assetId: 'sample-asset',
    text: 'OCR Sample',
    boxScore: 0.9,
    textScore: 0.9,
    isVisible: true,
    x1: 0.1,
    y1: 0.1,
    x2: 0.2,
    y2: 0.1,
    x3: 0.2,
    y3: 0.2,
    x4: 0.1,
    y4: 0.2,
  };
  return { ...base, ...overrides };
};

suite('editor visibility and overlap utilities', () => {
  suite('boundingBoxOverlap', () => {
    const overlapCases: Array<{
      label: string;
      first: { x1: number; y1: number; x2: number; y2: number };
      second: { x1: number; y1: number; x2: number; y2: number };
      expected: number;
    }> = [
      {
        label: 'identical rectangles',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 0, y1: 0, x2: 100, y2: 100 },
        expected: 1,
      },
      {
        label: 'disjoint rectangles',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 200, y1: 200, x2: 300, y2: 300 },
        expected: 0,
      },
      {
        label: '50% horizontal overlap',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 50, y1: 0, x2: 150, y2: 100 },
        expected: 0.5,
      },
      {
        label: '25% corner overlap',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 50, y1: 50, x2: 150, y2: 150 },
        expected: 0.25,
      },
      {
        label: 'first box fully contained inside second',
        first: { x1: 25, y1: 25, x2: 75, y2: 75 },
        second: { x1: 0, y1: 0, x2: 100, y2: 100 },
        expected: 1,
      },
      {
        label: 'second box occupying a quarter of the first box',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 25, y1: 25, x2: 75, y2: 75 },
        expected: 0.25,
      },
      {
        label: 'edge-touching boxes with zero shared area',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 100, y1: 0, x2: 200, y2: 100 },
        expected: 0,
      },
      {
        label: '50% vertical overlap',
        first: { x1: 0, y1: 0, x2: 100, y2: 100 },
        second: { x1: 0, y1: 50, x2: 100, y2: 150 },
        expected: 0.5,
      },
    ];

    test.each(overlapCases)('computes overlap ratio $expected for $label', ({ first, second, expected }) =>
      expect(computeOverlap(first, second)).toBe(expected),
    );
  });

  suite('checkFaceVisibility', () => {
    test.each([149.9999999999, 150, 150.0000000001])('enforces the exact 0.5 overlap threshold at x1=%s', (x1) => {
      const face = buildFace();
      const partition = partitionFaces([face], SQUARE_FRAME, { x1, y1: 100, x2: 500, y2: 500 });
      expect(partition).toEqual(x1 <= 150 ? { visible: [face], hidden: [] } : { visible: [], hidden: [face] });
    });

    test.each([
      { boundingBoxX2: 100 },
      { boundingBoxX1: NaN },
      { boundingBoxX2: Infinity },
      { boundingBoxX1: 200, boundingBoxX2: 100 },
      { imageWidth: 0 },
    ])('hides degenerate or invalid face boxes (%j)', (badBox) => {
      const face = buildFace(badBox);
      expect(partitionFaces([face], SQUARE_FRAME, LEFT_HALF_CROP)).toEqual({ visible: [], hidden: [face] });
    });

    test('preserves input order, sparse holes, and frozen references including duplicates', () => {
      const inCrop = Object.freeze(buildFace({ isVisible: false }));
      const outOfCrop = Object.freeze(buildFace({ boundingBoxX1: 600, boundingBoxX2: 700 }));
      const sparseFaces = [outOfCrop, inCrop, outOfCrop, inCrop];
      delete sparseFaces[1];
      Object.freeze(sparseFaces);

      const frozenCrop = Object.freeze({ ...LEFT_HALF_CROP });
      const frozenFrame = Object.freeze({ ...SQUARE_FRAME });
      const partition = partitionFaces(sparseFaces, frozenFrame, frozenCrop);

      expect(partition.visible).toEqual([inCrop]);
      expect(partition.hidden).toEqual([outOfCrop, outOfCrop]);
      expect(partition.visible[0]).toBe(inCrop);
      expect(partition.hidden[0]).toBe(outOfCrop);
      expect(partition.hidden[1]).toBe(outOfCrop);
      expect(partitionFaces(sparseFaces, frozenFrame)).toEqual({ visible: [inCrop], hidden: [] });
      expect(sparseFaces).toHaveLength(4);
      expect(1 in sparseFaces).toBe(false);
      expect(inCrop.isVisible).toBe(false);
      expect(outOfCrop.isVisible).toBe(true);
    });

    test('marks infinite target dimensions hidden while accepting an unbounded crop', () => {
      const face = buildFace();
      const unboundedCrop = { x1: 0, y1: 0, x2: Infinity, y2: Infinity };
      expect(partitionFaces([face], SQUARE_FRAME, unboundedCrop).visible).toEqual([face]);
      expect(partitionFaces([face], { width: Infinity, height: 1000 }, unboundedCrop).hidden).toEqual([face]);
    });

    test('restores only currently hidden faces when no crop is supplied', () => {
      const items = [
        buildFace({ id: 'face-1', isVisible: true }),
        buildFace({ id: 'face-2', isVisible: false }),
        buildFace({ id: 'face-3', isVisible: false }),
      ];
      const partition = partitionFaces(items, SQUARE_FRAME);

      expect(partition.visible.map((f) => f.id)).toEqual(['face-2', 'face-3']);
      expect(partition.hidden).toHaveLength(0);
    });

    test('marks every face visible when all are hidden and no crop is active', () => {
      const items = [buildFace({ id: 'face-1', isVisible: false }), buildFace({ id: 'face-2', isVisible: false })];
      const partition = partitionFaces(items, SQUARE_FRAME);

      expect(partition.visible).toHaveLength(2);
      expect(partition.hidden).toHaveLength(0);
    });

    test('returns empty changes when every face is already visible without a crop', () => {
      const items = [buildFace({ id: 'face-1', isVisible: true }), buildFace({ id: 'face-2', isVisible: true })];
      expect(partitionFaces(items, SQUARE_FRAME)).toEqual({ visible: [], hidden: [] });
    });

    test('returns empty partitions for an empty face list', () =>
      expect(partitionFaces([], SQUARE_FRAME)).toEqual({ visible: [], hidden: [] }));

    test('classifies a face wholly inside the crop as visible', () => {
      const partition = partitionFaces([buildFace()], SQUARE_FRAME, LEFT_HALF_CROP);
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('classifies a face wholly outside the crop as hidden', () => {
      const outside = buildFace({ boundingBoxX1: 600, boundingBoxY1: 600, boundingBoxX2: 700, boundingBoxY2: 700 });
      const partition = partitionFaces([outside], SQUARE_FRAME, LEFT_HALF_CROP);
      expect(partition.visible).toHaveLength(0);
      expect(partition.hidden).toHaveLength(1);
    });

    test('classifies a face with 50% overlap as visible', () => {
      const partition = partitionFaces([buildFace()], SQUARE_FRAME, { x1: 150, y1: 100, x2: 500, y2: 500 });
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('classifies a face with 40% overlap as hidden', () => {
      const partition = partitionFaces([buildFace()], SQUARE_FRAME, { x1: 160, y1: 100, x2: 500, y2: 500 });
      expect(partition.visible).toHaveLength(0);
      expect(partition.hidden).toHaveLength(1);
    });

    test('partitions a mix of inside, outside, and 25%-overlapping faces', () => {
      const items = [
        buildFace({
          id: 'face-inside',
          boundingBoxX1: 100,
          boundingBoxY1: 100,
          boundingBoxX2: 200,
          boundingBoxY2: 200,
        }),
        buildFace({
          id: 'face-outside',
          boundingBoxX1: 800,
          boundingBoxY1: 800,
          boundingBoxX2: 900,
          boundingBoxY2: 900,
        }),
        buildFace({
          id: 'face-partial',
          boundingBoxX1: 400,
          boundingBoxY1: 400,
          boundingBoxX2: 600,
          boundingBoxY2: 600,
        }),
      ];
      const partition = partitionFaces(items, SQUARE_FRAME, LEFT_HALF_CROP);

      expect(partition.visible.map((f) => f.id)).toEqual(['face-inside']);
      expect(partition.hidden.map((f) => f.id)).toEqual(expect.arrayContaining(['face-partial', 'face-outside']));
      expect(partition.hidden).toHaveLength(2);
    });

    test('rescales face coordinates stored against smaller image dimensions', () => {
      const box = { boundingBoxX1: 50, boundingBoxY1: 50, boundingBoxX2: 100, boundingBoxY2: 100 };
      const scaledFace = buildFace({ imageWidth: 500, imageHeight: 500, ...box });
      const partition = partitionFaces([scaledFace], SQUARE_FRAME, { x1: 0, y1: 0, x2: 200, y2: 200 });
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('evaluates crop visibility solely on overlap regardless of existing isVisible flags', () => {
      const items = [
        buildFace({ id: 'face-inside-visible', isVisible: true }),
        buildFace({
          id: 'face-inside-not-visible',
          boundingBoxX1: 250,
          boundingBoxY1: 250,
          boundingBoxX2: 350,
          boundingBoxY2: 350,
          isVisible: false,
        }),
        buildFace({
          id: 'face-outside-visible',
          boundingBoxX1: 800,
          boundingBoxY1: 800,
          boundingBoxX2: 900,
          boundingBoxY2: 900,
          isVisible: true,
        }),
        buildFace({
          id: 'face-outside-not-visible',
          boundingBoxX1: 700,
          boundingBoxY1: 700,
          boundingBoxX2: 800,
          boundingBoxY2: 800,
          isVisible: false,
        }),
      ];
      const partition = partitionFaces(items, SQUARE_FRAME, LEFT_HALF_CROP);

      expect(partition.visible.map((f) => f.id)).toEqual(['face-inside-visible', 'face-inside-not-visible']);
      expect(partition.hidden.map((f) => f.id)).toEqual(['face-outside-visible', 'face-outside-not-visible']);
    });

    test('handles boundary partial overlaps across differing initial visibility flags', () => {
      const visibleFace = buildFace({ id: 'face-partial-50', isVisible: true });
      const hiddenFace = buildFace({ id: 'face-partial-40', isVisible: false });

      const halfOverlap = partitionFaces([visibleFace], SQUARE_FRAME, { x1: 150, y1: 100, x2: 500, y2: 500 });
      const underOverlap = partitionFaces([hiddenFace], SQUARE_FRAME, { x1: 160, y1: 100, x2: 500, y2: 500 });

      expect(halfOverlap).toEqual({ visible: [visibleFace], hidden: [] });
      expect(underOverlap).toEqual({ visible: [], hidden: [hiddenFace] });
    });
  });

  suite('checkOcrVisibility', () => {
    test.each([149.9999999999, 150, 150.0000000001])('enforces the exact 0.5 OCR overlap threshold at x1=%s', (x1) => {
      const entry = buildOcr();
      const partition = partitionOcr([entry], SQUARE_FRAME, { x1, y1: 100, x2: 500, y2: 500 });
      expect(partition).toEqual(x1 <= 150 ? { visible: [entry], hidden: [] } : { visible: [], hidden: [entry] });
    });

    test.each([{ x1: 0.1, x2: 0.1, x3: 0.1, x4: 0.1 }, { x1: NaN }, { x2: Infinity }])(
      'hides degenerate or non-finite OCR polygons (%j)',
      (badCoords) => {
        const entry = buildOcr(badCoords);
        expect(partitionOcr([entry], SQUARE_FRAME, LEFT_HALF_CROP)).toEqual({ visible: [], hidden: [entry] });
      },
    );

    test('preserves sparse frozen OCR inputs and exact DTO object references', () => {
      const insideEntry = Object.freeze(buildOcr({ isVisible: false, text: 'Original text', boxScore: 0.7 }));
      const outsideEntry = Object.freeze(buildOcr({ x1: 0.6, x2: 0.7, x3: 0.7, x4: 0.6 }));
      const sparseEntries = [outsideEntry, insideEntry, outsideEntry, insideEntry];
      delete sparseEntries[1];
      Object.freeze(sparseEntries);

      const frozenCrop = Object.freeze({ ...LEFT_HALF_CROP });
      const frozenFrame = Object.freeze({ ...SQUARE_FRAME });
      const partition = partitionOcr(sparseEntries, frozenFrame, frozenCrop);

      expect(partition.visible).toEqual([insideEntry]);
      expect(partition.hidden).toEqual([outsideEntry, outsideEntry]);
      expect(partition.visible[0]).toBe(insideEntry);
      expect(partition.hidden[0]).toBe(outsideEntry);
      expect(partition.hidden[1]).toBe(outsideEntry);
      expect(partitionOcr(sparseEntries, frozenFrame)).toEqual({ visible: [insideEntry], hidden: [] });
      expect(sparseEntries).toHaveLength(4);
      expect(1 in sparseEntries).toBe(false);
      expect(insideEntry.isVisible).toBe(false);
      expect(outsideEntry.isVisible).toBe(true);
    });

    test('marks non-finite dimensions hidden while keeping an infinite containing crop visible', () => {
      const entry = buildOcr();
      const unboundedCrop = { x1: 0, y1: 0, x2: Infinity, y2: Infinity };
      expect(partitionOcr([entry], SQUARE_FRAME, unboundedCrop).visible).toEqual([entry]);
      expect(partitionOcr([entry], { width: Infinity, height: 1000 }, unboundedCrop).hidden).toEqual([entry]);
    });

    test('restores only hidden OCR entries when no crop is supplied', () => {
      const entries = [
        buildOcr({ id: 'ocr-1', isVisible: true }),
        buildOcr({ id: 'ocr-2', isVisible: false }),
        buildOcr({ id: 'ocr-3', isVisible: false }),
      ];
      const partition = partitionOcr(entries, SQUARE_FRAME);

      expect(partition.visible.map((o) => o.id)).toEqual(['ocr-2', 'ocr-3']);
      expect(partition.hidden).toHaveLength(0);
    });

    test('marks all OCR entries visible when all start hidden and no crop is active', () => {
      const entries = [buildOcr({ id: 'ocr-1', isVisible: false }), buildOcr({ id: 'ocr-2', isVisible: false })];
      const partition = partitionOcr(entries, SQUARE_FRAME);
      expect(partition.visible).toHaveLength(2);
      expect(partition.hidden).toHaveLength(0);
    });

    test('returns empty changes when all OCR entries are already visible and no crop is active', () => {
      const entries = [buildOcr({ id: 'ocr-1', isVisible: true }), buildOcr({ id: 'ocr-2', isVisible: true })];
      expect(partitionOcr(entries, SQUARE_FRAME)).toEqual({ visible: [], hidden: [] });
    });

    test('returns empty partitions for an empty OCR array', () =>
      expect(partitionOcr([], SQUARE_FRAME)).toEqual({ visible: [], hidden: [] }));

    test('marks an OCR entry inside the crop as visible', () => {
      const partition = partitionOcr([buildOcr()], SQUARE_FRAME, LEFT_HALF_CROP);
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('marks an OCR entry outside the crop as hidden', () => {
      const farBox = buildOcr({ x1: 0.8, y1: 0.8, x2: 0.9, y2: 0.8, x3: 0.9, y3: 0.9, x4: 0.8, y4: 0.9 });
      const partition = partitionOcr([farBox], SQUARE_FRAME, LEFT_HALF_CROP);
      expect(partition.visible).toHaveLength(0);
      expect(partition.hidden).toHaveLength(1);
    });

    test('marks an OCR entry with 50% crop overlap as visible', () => {
      const partition = partitionOcr([buildOcr()], SQUARE_FRAME, { x1: 150, y1: 100, x2: 500, y2: 500 });
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('marks an OCR entry with 40% crop overlap as hidden', () => {
      const partition = partitionOcr([buildOcr()], SQUARE_FRAME, { x1: 160, y1: 100, x2: 500, y2: 500 });
      expect(partition.visible).toHaveLength(0);
      expect(partition.hidden).toHaveLength(1);
    });

    test('partitions multiple OCR entries across inside and outside regions', () => {
      const entries = [
        buildOcr({ id: 'ocr-inside' }),
        buildOcr({ id: 'ocr-outside', x1: 0.8, y1: 0.8, x2: 0.9, y2: 0.8, x3: 0.9, y3: 0.9, x4: 0.8, y4: 0.9 }),
      ];
      const partition = partitionOcr(entries, SQUARE_FRAME, LEFT_HALF_CROP);

      expect(partition.visible.map((o) => o.id)).toEqual(['ocr-inside']);
      expect(partition.hidden.map((o) => o.id)).toEqual(['ocr-outside']);
    });

    test('uses the enclosing axis-aligned bounding box for rotated OCR polygons', () => {
      const vertices = { x1: 0.15, y1: 0.1, x2: 0.2, y2: 0.15, x3: 0.15, y3: 0.2, x4: 0.1, y4: 0.15 };
      const diamond = buildOcr({ id: 'rotated-box', ...vertices });
      const partition = partitionOcr([diamond], SQUARE_FRAME, LEFT_HALF_CROP);
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('scales normalized OCR boxes according to the provided asset dimensions', () => {
      const partition = partitionOcr([buildOcr()], { width: 500, height: 500 }, { x1: 0, y1: 0, x2: 200, y2: 200 });
      expect(partition.visible).toHaveLength(1);
      expect(partition.hidden).toHaveLength(0);
    });

    test('partitions OCR entries by crop overlap regardless of prior isVisible values', () => {
      const farCoords = { x1: 0.8, y1: 0.8, x2: 0.9, y2: 0.8, x3: 0.9, y3: 0.9, x4: 0.8, y4: 0.9 };
      const entries = [
        buildOcr({ id: 'ocr-inside-visible', isVisible: true }),
        buildOcr({ id: 'ocr-inside-not-visible', isVisible: false }),
        buildOcr({ id: 'ocr-outside-visible', ...farCoords, isVisible: true }),
        buildOcr({ id: 'ocr-outside-not-visible', ...farCoords, isVisible: false }),
      ];
      const partition = partitionOcr(entries, SQUARE_FRAME, LEFT_HALF_CROP);

      expect(partition.visible.map((o) => o.id)).toEqual(['ocr-inside-visible', 'ocr-inside-not-visible']);
      expect(partition.hidden.map((o) => o.id)).toEqual(['ocr-outside-visible', 'ocr-outside-not-visible']);
    });

    test('handles mixed visibility states at 50% and 40% crop overlaps', () => {
      const halfEntry = buildOcr({ id: 'ocr-partial-50', isVisible: true });
      const underEntry = buildOcr({ id: 'ocr-partial-40', isVisible: false });

      expect(partitionOcr([halfEntry], SQUARE_FRAME, { x1: 150, y1: 100, x2: 500, y2: 500 })).toEqual({
        visible: [halfEntry],
        hidden: [],
      });
      expect(partitionOcr([underEntry], SQUARE_FRAME, { x1: 160, y1: 100, x2: 500, y2: 500 })).toEqual({
        visible: [],
        hidden: [underEntry],
      });
    });
  });
});
