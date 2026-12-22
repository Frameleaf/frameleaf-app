import type { ICloudFaceCropRecord, ICloudPersonRecord } from 'src/utils/icloud-records.js';
import { type LocalAssetFace, resolveUnambiguousPersonNames } from 'src/repositories/icloud-people.repository.js';

describe('resolveUnambiguousPersonNames', () => {
  const face = (overrides: Partial<LocalAssetFace> = {}): LocalAssetFace => ({
    assetId: 'asset-1',
    personGroupId: 'group-1',
    personName: '',
    imageWidth: 1000,
    imageHeight: 1000,
    boundingBoxX1: 400,
    boundingBoxY1: 200,
    boundingBoxX2: 600,
    boundingBoxY2: 400,
    ...overrides,
  });

  const person = (personId: string, fullName: string, deleted = false): ICloudPersonRecord => ({
    personId,
    fullName,
    deleted,
  });

  const crop = (overrides: Partial<ICloudFaceCropRecord> = {}): ICloudFaceCropRecord => ({
    faceCropId: 'crop-1',
    personId: 'p1',
    sourceAssetId: 'src-1',
    x: 0.5,
    y: 0.7,
    size: 0.2,
    deleted: false,
    ...overrides,
  });

  it('assigns a name when IoU >= 0.45 and the local person name is blank', () => {
    const result = resolveUnambiguousPersonNames(
      [person('p1', 'Ada Lovelace')],
      [crop()],
      new Map([['src-1', 'asset-1']]),
      [face()],
    );
    expect(result.matchedCrops).toBe(1);
    expect(result.assignments).toEqual(new Map([['group-1', 'Ada Lovelace']]));
  });

  it('never overwrites an existing non-blank local person name', () => {
    const result = resolveUnambiguousPersonNames(
      [person('p1', 'Ada Lovelace')],
      [crop()],
      new Map([['src-1', 'asset-1']]),
      [face({ personName: 'Mom' })],
    );
    expect(result.matchedCrops).toBe(1);
    expect(result.assignments.size).toBe(0);
  });

  it('skips groups where matched crops disagree on the person name', () => {
    const result = resolveUnambiguousPersonNames(
      [person('p1', 'Ada Lovelace'), person('p2', 'Grace Hopper')],
      [
        crop({ faceCropId: 'c1', personId: 'p1', sourceAssetId: 'src-1' }),
        crop({ faceCropId: 'c2', personId: 'p2', sourceAssetId: 'src-2' }),
      ],
      new Map([
        ['src-1', 'asset-1'],
        ['src-2', 'asset-2'],
      ]),
      [face({ assetId: 'asset-1', personGroupId: 'group-1' }), face({ assetId: 'asset-2', personGroupId: 'group-1' })],
    );
    expect(result.matchedCrops).toBe(2);
    expect(result.assignments.size).toBe(0);
  });

  it('rejects assignment when a local group matches both a named crop and an unnamed crop', () => {
    const result = resolveUnambiguousPersonNames(
      [person('p1', 'Ada Lovelace'), person('p2', '')],
      [
        crop({ faceCropId: 'c1', personId: 'p1', sourceAssetId: 'src-1' }),
        crop({ faceCropId: 'c2', personId: 'p2', sourceAssetId: 'src-2' }),
      ],
      new Map([
        ['src-1', 'asset-1'],
        ['src-2', 'asset-2'],
      ]),
      [face({ assetId: 'asset-1', personGroupId: 'group-1' }), face({ assetId: 'asset-2', personGroupId: 'group-1' })],
    );
    expect(result.matchedCrops).toBe(2);
    expect(result.assignments.size).toBe(0);
  });

  it('ignores crops whose bounding box IoU is below 0.45', () => {
    const result = resolveUnambiguousPersonNames(
      [person('p1', 'Ada Lovelace')],
      [crop({ x: 0.1, y: 0.1, size: 0.1 })],
      new Map([['src-1', 'asset-1']]),
      [face()],
    );
    expect(result.matchedCrops).toBe(0);
    expect(result.assignments.size).toBe(0);
  });

  it('ignores deleted iCloud persons and deleted face crops', () => {
    const result = resolveUnambiguousPersonNames(
      [person('p1', 'Ada Lovelace', true)],
      [crop()],
      new Map([['src-1', 'asset-1']]),
      [face()],
    );
    expect(result.matchedCrops).toBe(0);
    expect(result.assignments.size).toBe(0);
  });
});
