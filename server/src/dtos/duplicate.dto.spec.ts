import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import {
  DuplicateActiveGroupDto,
  DuplicateDecisionGroupDto,
  DuplicateReviewGroupDto,
} from 'src/dtos/duplicate-review.dto.js';
import { DuplicateResolveGroupDto, DuplicateResponseDto } from 'src/dtos/duplicate.dto.js';
import { MediaOperationDuplicateGroupDto } from 'src/dtos/media-operation.dto.js';

describe('duplicate group ids (FL-2089)', () => {
  // the identical-files check names its groups with v5 ids, look-alike detection with v4
  it.each([
    ['AssetResponseDto', AssetResponseDto],
    ['DuplicateResponseDto', DuplicateResponseDto],
    ['DuplicateResolveGroupDto', DuplicateResolveGroupDto],
    ['DuplicateReviewGroupDto', DuplicateReviewGroupDto],
    ['DuplicateDecisionGroupDto', DuplicateDecisionGroupDto],
    ['DuplicateActiveGroupDto', DuplicateActiveGroupDto],
    ['MediaOperationDuplicateGroupDto', MediaOperationDuplicateGroupDto],
  ])('%s accepts any version and refuses what is not an id', (_name, Dto) => {
    const { duplicateId } = (
      Dto.schema as unknown as { shape: Record<string, { safeParse(v: unknown): { success: boolean } }> }
    ).shape;
    expect(duplicateId.safeParse('74738ff5-5367-5958-9aee-98fffdcd1876').success).toBe(true);
    expect(duplicateId.safeParse('3fe388e4-2078-44d7-b36c-39d9dee3a657').success).toBe(true);
    expect(duplicateId.safeParse('nope').success).toBe(false);
  });
});
