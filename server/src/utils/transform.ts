import { Matrix, applyToPoint, compose, flipX, flipY, identity, rotate, scale, translate } from 'transformation-matrix';
import type { ImageDimensions } from 'src/types.js';
import { AssetEditAction, AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';

export type Point = { x: number; y: number };

type TransformResult = {
  points: Point[];
  currentWidth: number;
  currentHeight: number;
};

type FaceBounds = {
  boundingBoxX1: number;
  boundingBoxX2: number;
  boundingBoxY1: number;
  boundingBoxY2: number;
  imageWidth: number;
  imageHeight: number;
};

const isQuarterTurn = (angleDegrees: number): boolean => angleDegrees === 90 || angleDegrees === 270;

const degreesToRadians = (degrees: number): number => (degrees * Math.PI) / 180;

const mirrorMatrixFor = (axis: 'horizontal' | 'vertical'): Matrix => (axis === 'horizontal' ? flipY() : flipX());

export const getOutputDimensions = (
  edits: AssetEditActionItem[],
  startingDimensions: ImageDimensions,
): ImageDimensions => {
  let { width, height } = startingDimensions;

  const cropEdit = edits.find((edit) => edit.action === AssetEditAction.Crop);
  if (cropEdit) {
    width = cropEdit.parameters.width;
    height = cropEdit.parameters.height;
  }

  for (const edit of edits) {
    if (edit.action === AssetEditAction.Rotate && isQuarterTurn(edit.parameters.angle)) {
      [width, height] = [height, width];
    }
  }

  return { width, height };
};

export const createAffineMatrix = (
  edits: AssetEditActionItem[],
  scalingParameters?: {
    pointSpace: ImageDimensions;
    targetSpace: ImageDimensions;
  },
): Matrix => {
  const baseScale = scalingParameters
    ? scale(scalingParameters.targetSpace.width / scalingParameters.pointSpace.width)
    : identity();

  const stepMatrices = edits.map((edit) => {
    switch (edit.action) {
      case 'rotate': {
        return rotate(-degreesToRadians(edit.parameters.angle));
      }
      case 'mirror': {
        return mirrorMatrixFor(edit.parameters.axis);
      }
      default: {
        return identity();
      }
    }
  });

  return compose(baseScale, ...stepMatrices);
};

export const transformPoints = (
  points: Point[],
  edits: AssetEditActionItem[],
  startingDimensions: ImageDimensions,
  { inverse = false } = {},
): TransformResult => {
  let currentWidth = startingDimensions.width;
  let currentHeight = startingDimensions.height;
  let workingPoints = [...points];
  let copiedPoints = false;

  const cropEdit = edits.find((edit) => edit.action === 'crop');
  if (!inverse && cropEdit) {
    const { x: offsetX, y: offsetY, width: cropWidth, height: cropHeight } = cropEdit.parameters;
    workingPoints = workingPoints.map((pt) => ({ x: pt.x - offsetX, y: pt.y - offsetY }));
    copiedPoints = true;
    currentWidth = cropWidth;
    currentHeight = cropHeight;
  }

  const orderedEdits = inverse ? edits.toReversed() : edits;
  for (const edit of orderedEdits) {
    let stepMatrix: Matrix;

    if (edit.action === 'rotate') {
      const angle = edit.parameters.angle;
      const radians = degreesToRadians(angle);
      const nextWidth = isQuarterTurn(angle) ? currentHeight : currentWidth;
      const nextHeight = isQuarterTurn(angle) ? currentWidth : currentHeight;

      stepMatrix = compose(
        translate(nextWidth / 2, nextHeight / 2),
        rotate(inverse ? -radians : radians),
        translate(-currentWidth / 2, -currentHeight / 2),
      );
      currentWidth = nextWidth;
      currentHeight = nextHeight;
    } else if (edit.action === 'mirror') {
      stepMatrix = compose(
        translate(currentWidth / 2, currentHeight / 2),
        mirrorMatrixFor(edit.parameters.axis),
        translate(-currentWidth / 2, -currentHeight / 2),
      );
    } else {
      continue;
    }

    if (!copiedPoints) {
      workingPoints = workingPoints.map((pt) => applyToPoint(stepMatrix, pt));
      copiedPoints = true;
    } else {
      for (const pt of workingPoints) {
        const { x, y } = pt;
        pt.x = stepMatrix.a * x + stepMatrix.c * y + stepMatrix.e;
        pt.y = stepMatrix.b * x + stepMatrix.d * y + stepMatrix.f;
      }
    }
  }

  if (inverse && cropEdit) {
    const { x: offsetX, y: offsetY } = cropEdit.parameters;
    if (!copiedPoints) {
      workingPoints = workingPoints.map((pt) => ({ x: pt.x + offsetX, y: pt.y + offsetY }));
    } else {
      for (const pt of workingPoints) {
        pt.x += offsetX;
        pt.y += offsetY;
      }
    }
  }

  return {
    points: workingPoints,
    currentWidth,
    currentHeight,
  };
};

export const transformFaceBoundingBox = (
  box: FaceBounds,
  edits: AssetEditActionItem[],
  imageDimensions: ImageDimensions,
): FaceBounds => {
  if (edits.length === 0) {
    return box;
  }

  const ratioX = imageDimensions.width / box.imageWidth;
  const ratioY = imageDimensions.height / box.imageHeight;
  const corners: Point[] = [
    { x: box.boundingBoxX1 * ratioX, y: box.boundingBoxY1 * ratioY },
    { x: box.boundingBoxX2 * ratioX, y: box.boundingBoxY2 * ratioY },
  ];

  const { points: mapped, currentWidth, currentHeight } = transformPoints(corners, edits, imageDimensions);
  const [first, second] = mapped;

  return {
    boundingBoxX1: Math.trunc(Math.min(first.x, second.x)),
    boundingBoxY1: Math.trunc(Math.min(first.y, second.y)),
    boundingBoxX2: Math.trunc(Math.max(first.x, second.x)),
    boundingBoxY2: Math.trunc(Math.max(first.y, second.y)),
    imageWidth: currentWidth,
    imageHeight: currentHeight,
  };
};

const rotateQuadCorners = (corners: Point[], netDegrees: number): Point[] => {
  const [c1, c2, c3, c4] = corners;
  switch (netDegrees) {
    case 90: {
      return [c4, c1, c2, c3];
    }
    case 180: {
      return [c3, c4, c1, c2];
    }
    case 270: {
      return [c2, c3, c4, c1];
    }
    default: {
      return corners;
    }
  }
};

export const transformOcrBoundingBox = (
  box: AssetOcrResponseDto,
  edits: AssetEditActionItem[],
  imageDimensions: ImageDimensions,
): AssetOcrResponseDto => {
  if (edits.length === 0) {
    return box;
  }

  const quad: Point[] = [
    { x: box.x1 * imageDimensions.width, y: box.y1 * imageDimensions.height },
    { x: box.x2 * imageDimensions.width, y: box.y2 * imageDimensions.height },
    { x: box.x3 * imageDimensions.width, y: box.y3 * imageDimensions.height },
    { x: box.x4 * imageDimensions.width, y: box.y4 * imageDimensions.height },
  ];

  const { points: mapped, currentWidth, currentHeight } = transformPoints(quad, edits, imageDimensions);

  let accumulatedDegrees = 0;
  for (const edit of edits) {
    if (edit.action === AssetEditAction.Rotate) {
      accumulatedDegrees += edit.parameters.angle;
    }
  }
  const normalizedDegrees = ((accumulatedDegrees % 360) + 360) % 360;
  const [p1, p2, p3, p4] = rotateQuadCorners(mapped, normalizedDegrees);

  return {
    ...box,
    x1: p1.x / currentWidth,
    y1: p1.y / currentHeight,
    x2: p2.x / currentWidth,
    y2: p2.y / currentHeight,
    x3: p3.x / currentWidth,
    y3: p3.y / currentHeight,
    x4: p4.x / currentWidth,
    y4: p4.y / currentHeight,
  };
};
