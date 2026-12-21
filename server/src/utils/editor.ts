import type { ImageDimensions } from 'src/types.js';
import { AssetFace } from 'src/database.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';

type BoundingBox = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

type FaceBounds = Pick<
  AssetFace,
  'boundingBoxX1' | 'boundingBoxY1' | 'boundingBoxX2' | 'boundingBoxY2' | 'imageWidth' | 'imageHeight' | 'isVisible'
>;

const VISIBILITY_OVERLAP_THRESHOLD = 0.5;

export const boundingBoxOverlap = (subject: BoundingBox, clip: BoundingBox): number => {
  const intersectWidth = Math.max(0, Math.min(subject.x2, clip.x2) - Math.max(subject.x1, clip.x1));
  const intersectHeight = Math.max(0, Math.min(subject.y2, clip.y2) - Math.max(subject.y1, clip.y1));
  const subjectArea = (subject.x2 - subject.x1) * (subject.y2 - subject.y1);
  return (intersectWidth * intersectHeight) / subjectArea;
};

const projectBox = (box: BoundingBox, target: ImageDimensions, source?: ImageDimensions): BoundingBox => {
  const sourceWidth = source?.width ?? 1;
  const sourceHeight = source?.height ?? 1;

  return {
    x1: (box.x1 / sourceWidth) * target.width,
    y1: (box.y1 / sourceHeight) * target.height,
    x2: (box.x2 / sourceWidth) * target.width,
    y2: (box.y2 / sourceHeight) * target.height,
  };
};

const partitionByCrop = <T extends { isVisible: boolean }, R = T>(
  items: T[],
  crop: BoundingBox | undefined,
  toBox: (item: T) => BoundingBox,
): { visible: R[]; hidden: R[] } => {
  if (!crop) {
    return {
      visible: items.filter((item) => !item.isVisible) as unknown as R[],
      hidden: [],
    };
  }

  const visible: R[] = [];
  const hidden: R[] = [];
  for (let index = 0; index < items.length; index++) {
    if (!(index in items)) {
      continue;
    }
    const item = items[index];
    if (boundingBoxOverlap(toBox(item), crop) >= VISIBILITY_OVERLAP_THRESHOLD) {
      visible.push(item as unknown as R);
    } else {
      hidden.push(item as unknown as R);
    }
  }

  return { visible, hidden };
};

export const checkFaceVisibility = <T extends FaceBounds = AssetFace>(
  faces: T[],
  originalAssetDimensions: ImageDimensions,
  crop?: BoundingBox,
): { visible: T[]; hidden: T[] } =>
  partitionByCrop<T, T>(faces, crop, (face) =>
    projectBox(
      {
        x1: face.boundingBoxX1,
        y1: face.boundingBoxY1,
        x2: face.boundingBoxX2,
        y2: face.boundingBoxY2,
      },
      originalAssetDimensions,
      { width: face.imageWidth, height: face.imageHeight },
    ),
  );

export const checkOcrVisibility = (
  ocrs: (AssetOcrResponseDto & { isVisible: boolean })[],
  originalAssetDimensions: ImageDimensions,
  crop?: BoundingBox,
): { visible: AssetOcrResponseDto[]; hidden: AssetOcrResponseDto[] } =>
  partitionByCrop<AssetOcrResponseDto & { isVisible: boolean }, AssetOcrResponseDto>(ocrs, crop, (ocr) =>
    projectBox(
      {
        x1: Math.min(ocr.x1, ocr.x2, ocr.x3, ocr.x4),
        y1: Math.min(ocr.y1, ocr.y2, ocr.y3, ocr.y4),
        x2: Math.max(ocr.x1, ocr.x2, ocr.x3, ocr.x4),
        y2: Math.max(ocr.y1, ocr.y2, ocr.y3, ocr.y4),
      },
      originalAssetDimensions,
    ),
  );
