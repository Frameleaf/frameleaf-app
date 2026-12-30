import { describe, expect, it } from 'vitest';
import {
  buildSamePhotoEvidence,
  classifySamePhotoMatch,
  formatCameraName,
  formatDisplayPath,
  markTogetherEligible,
  normalizePhotoFileName,
} from 'src/utils/same-photo.js';

describe('same-photo utils (FL-2467)', () => {
  it('normalizes photo filenames and strips collision suffixes before extension', () => {
    expect(normalizePhotoFileName('IMG_4821+1.HEIC')).toBe('img_4821.heic');
    expect(normalizePhotoFileName('IMG_4821 (2).HEIC')).toBe('img_4821.heic');
    expect(normalizePhotoFileName('/data/library/user/2023/07/DSC_0412.NEF')).toBe('dsc_0412.nef');
    expect(normalizePhotoFileName('2019-05-11 14.03.22.jpg')).toBe('2019-05-11 14.03.22.jpg');
  });

  it('formats camera make and model without duplicating make', () => {
    expect(formatCameraName('NIKON CORPORATION', 'NIKON D750')).toBe('NIKON CORPORATION NIKON D750');
    expect(formatCameraName('Apple', 'Apple iPhone 14 Pro')).toBe('Apple iPhone 14 Pro');
    expect(formatCameraName(null, 'iPhone 14 Pro')).toBe('iPhone 14 Pro');
    expect(formatCameraName(null, null)).toBeNull();
  });

  it('classifies strong, likely, possible, and non-matches accurately', () => {
    const taken = new Date('2023-07-12T18:42:00Z');
    const base = {
      fileName: 'IMG_4821.HEIC',
      takenAt: taken,
      cameraMake: 'Apple',
      cameraModel: 'iPhone 14 Pro',
      width: 4032,
      height: 3024,
      sizeInBytes: 3_400_000,
    };

    // Strong: same time (within 2s), camera, rotated dimensions, normalized name (+1 suffix)
    const strongEvidence = buildSamePhotoEvidence(base, {
      ...base,
      fileName: 'IMG_4821+1.HEIC',
      takenAt: new Date(taken.getTime() + 1000),
      width: 3024,
      height: 4032,
      sizeInBytes: 3_300_000,
    });
    expect(strongEvidence).toEqual({ time: true, camera: true, pixels: true, name: true });
    expect(classifySamePhotoMatch(strongEvidence)).toBe('strong');

    // Likely: same time, camera, dimensions; different name
    const likelyEvidence = buildSamePhotoEvidence(base, {
      ...base,
      fileName: '2023-07-12 18.42.00.heic',
    });
    expect(likelyEvidence).toEqual({ time: true, camera: true, pixels: true, name: false, size: true });
    expect(classifySamePhotoMatch(likelyEvidence)).toBe('likely');

    // Possible (by name + time when camera/pixels missing)
    const possibleTimeEvidence = buildSamePhotoEvidence(
      {
        fileName: 'IMG_0142.jpg',
        takenAt: taken,
        cameraMake: null,
        cameraModel: null,
        width: null,
        height: null,
        sizeInBytes: 2_200_000,
      },
      {
        fileName: 'IMG_0142.jpg',
        takenAt: taken,
        cameraMake: null,
        cameraModel: null,
        width: 1920,
        height: 1280,
        sizeInBytes: 1_900_000,
      },
    );
    expect(classifySamePhotoMatch(possibleTimeEvidence)).toBe('possible');

    // Possible (by name + size when time missing)
    const possibleSizeEvidence = buildSamePhotoEvidence(
      {
        fileName: 'Scan_031.jpg',
        takenAt: null,
        cameraMake: null,
        cameraModel: null,
        width: 2480,
        height: 3508,
        sizeInBytes: 5_600_000,
      },
      {
        fileName: 'Scan_031.jpg',
        takenAt: null,
        cameraMake: null,
        cameraModel: null,
        width: 2480,
        height: 3508,
        sizeInBytes: 5_600_000,
      },
    );
    expect(classifySamePhotoMatch(possibleSizeEvidence)).toBe('possible');

    // Non-match: different time and different name
    const nonMatch = buildSamePhotoEvidence(base, {
      ...base,
      fileName: 'OTHER.HEIC',
      takenAt: new Date(taken.getTime() + 60_000),
    });
    expect(classifySamePhotoMatch(nonMatch)).toBeNull();
  });

  it('formats display paths cleanly without host prefixes', () => {
    expect(formatDisplayPath('/usr/src/app/upload/library/user-1/2023/07/IMG_4821.HEIC')).toBe('Library › 2023 › 07');
    expect(formatDisplayPath('/usr/src/app/upload/upload/user-1/3f/9a/DSC_0412.NEF')).toBe('Uploads › 3f › 9a');
  });

  it('marks only strict 1-to-1 unblocked strong matches as eligible for Confirm all strong matches', () => {
    const eligible = markTogetherEligible([
      // 1-to-1 unblocked strong -> eligible
      { assetId: 'a1', group: 'strong', files: [{ foundFileId: 'f1', group: 'strong', blockedReason: null }] },
      // 1-to-2 strong -> NOT eligible
      {
        assetId: 'a2',
        group: 'strong',
        files: [
          { foundFileId: 'f2a', group: 'strong', blockedReason: null },
          { foundFileId: 'f2b', group: 'strong', blockedReason: null },
        ],
      },
      // 2-to-1 shared file -> neither eligible
      { assetId: 'a3', group: 'strong', files: [{ foundFileId: 'f-shared', group: 'strong', blockedReason: null }] },
      { assetId: 'a4', group: 'strong', files: [{ foundFileId: 'f-shared', group: 'strong', blockedReason: null }] },
      // Blocked added photo -> NOT eligible
      { assetId: 'a5', group: 'strong', files: [{ foundFileId: 'f5', group: 'strong', blockedReason: 'in-album' }] },
      // Likely match -> NOT eligible
      { assetId: 'a6', group: 'likely', files: [{ foundFileId: 'f6', group: 'likely', blockedReason: null }] },
    ]);

    expect([...eligible]).toEqual(['a1']);
  });
});
