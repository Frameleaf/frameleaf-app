import { AssetTypeEnum, type AssetResponseDto } from '@frameleaf/sdk';
import {
  cameraLabel,
  dimensionsLabel,
  exposureParts,
  folderOf,
  formatDuration,
  formatFileSize,
  frameRateLabel,
  megapixels,
  viewerHeadline,
  viewerWhenWhere,
} from '$lib/frameleaf/viewer-headline';
import { assetFactory } from '@test-data/factories/asset-factory';

const still = (overrides: Partial<AssetResponseDto> = {}): AssetResponseDto =>
  assetFactory.build({
    type: AssetTypeEnum.Image,
    duration: null,
    width: 6000,
    height: 4000,
    exifInfo: {
      make: 'Fujifilm',
      model: 'X-T5',
      lensModel: 'XF 23mm F1.4',
      fNumber: 1.4,
      exposureTime: '1/125',
      iso: 400,
      focalLength: 23,
      exifImageWidth: 6000,
      exifImageHeight: 4000,
      fileSizeInByte: 24_500_000,
    },
    ...overrides,
  });

describe('formatFileSize', () => {
  it('scales the unit with the size', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(24_500)).toBe('25 KB');
    expect(formatFileSize(24_500_000)).toBe('24.5 MB');
    expect(formatFileSize(2_400_000_000)).toBe('2.40 GB');
  });

  it('rejects missing and negative sizes', () => {
    expect(formatFileSize(null)).toBeNull();
    expect(formatFileSize(undefined)).toBeNull();
    expect(formatFileSize(-1)).toBeNull();
    expect(formatFileSize(NaN)).toBeNull();
  });
});

describe('megapixels', () => {
  it('keeps one decimal below ten and rounds above', () => {
    expect(megapixels(4000, 3000)).toBe('12 MP');
    expect(megapixels(3000, 2000)).toBe('6.0 MP');
  });

  it('rejects incomplete dimensions', () => {
    expect(megapixels(4000, null)).toBeNull();
    expect(megapixels(0, 100)).toBeNull();
  });
});

describe('formatDuration', () => {
  it('formats the asset DTO milliseconds', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(65_000)).toBe('1:05');
    expect(formatDuration(3_725_000)).toBe('1:02:05');
  });

  it('rejects a missing duration', () => {
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(-5)).toBeNull();
  });
});

describe('dimensionsLabel', () => {
  it('gives the size of the picture as shown, not of the original beside a saved version (FL-2102)', () => {
    expect(dimensionsLabel(still({ width: 3000, height: 3000 }))).toBe('3,000 × 3,000');
  });

  it('falls back to the EXIF dimensions', () => {
    expect(dimensionsLabel(still({ width: null, height: null }))).toBe('6,000 × 4,000');
  });

  it('is null when nothing is known', () => {
    expect(dimensionsLabel(still({ width: null, height: null, exifInfo: {} }))).toBeNull();
  });
});

describe('cameraLabel', () => {
  it('joins make and model', () => {
    expect(cameraLabel({ make: 'Fujifilm', model: 'X-T5' })).toBe('Fujifilm X-T5');
    expect(cameraLabel({ model: 'X-T5' })).toBe('X-T5');
    expect(cameraLabel({})).toBeNull();
    expect(cameraLabel(undefined)).toBeNull();
  });

  it('does not repeat a make already recorded in the model', () => {
    expect(cameraLabel({ make: 'Canon', model: 'Canon EOS R6' })).toBe('Canon EOS R6');
    expect(cameraLabel({ make: ' NIKON ', model: ' Nikon Z 8 ' })).toBe('Nikon Z 8');
    expect(cameraLabel({ make: ' ', model: ' ' })).toBeNull();
    expect(cameraLabel({ make: 'Sony' })).toBe('Sony');
  });
});

describe('exposureParts', () => {
  it('renders aperture, shutter, ISO and focal length', () => {
    expect(exposureParts(still().exifInfo)).toEqual(['ƒ/1.4', '1/125 s', 'ISO 400', '23 mm']);
  });

  it('does not double the seconds suffix', () => {
    expect(exposureParts({ exposureTime: '30 s' })).toEqual(['30 s']);
  });

  it('drops the parts it does not have', () => {
    expect(exposureParts({ iso: 100 })).toEqual(['ISO 100']);
    expect(exposureParts(undefined)).toEqual([]);
  });
});

describe('viewerHeadline', () => {
  it('orders a still as camera, lens, exposure, dimensions, size, as the template does (V-26)', () => {
    expect(viewerHeadline(still())).toEqual([
      'Fujifilm X-T5',
      'XF 23mm F1.4',
      'ƒ/1.4',
      '1/125 s',
      'ISO 400',
      '23 mm',
      '6,000 × 4,000',
      '24.5 MB',
    ]);
  });

  it('leaves out a built-in lens that only names the camera again (FL-1870)', () => {
    const exifInfo = {
      ...still().exifInfo,
      make: 'Apple',
      model: 'iPhone 16 Pro',
      lensModel: 'iPhone 16 Pro back triple camera 6.765mm f/1.78',
    };
    expect(viewerHeadline(still({ exifInfo })).slice(0, 2)).toEqual(['Apple iPhone 16 Pro', 'ƒ/1.4']);
  });

  it('replaces the exposure of a video with its frame rate and duration (V-26)', () => {
    const headline = viewerHeadline(
      still({ type: AssetTypeEnum.Video, duration: 65_000, exifInfo: { ...still().exifInfo, fps: 29.97 } }),
    );
    expect(headline).not.toContain('ƒ/1.4');
    expect(headline).not.toContain('ISO 400');
    expect(headline).toContain('29.97 fps');
    expect(headline).toContain('1:05');
    expect(headline.indexOf('29.97 fps')).toBeLessThan(headline.indexOf('1:05'));
  });

  it('leaves out an unknown frame rate', () => {
    expect(frameRateLabel(null)).toBeNull();
    expect(frameRateLabel(0)).toBeNull();
    expect(frameRateLabel(60)).toBe('60 fps');
  });

  it('is empty when the asset carries no metadata at all', () => {
    expect(viewerHeadline(still({ width: null, height: null, exifInfo: undefined, duration: null }))).toEqual([]);
  });
});

// FL-1392 (UI review 2026-11-10, B3): the viewer's title says when and where.
describe('viewerWhenWhere', () => {
  const taken = (overrides: Partial<AssetResponseDto> = {}) =>
    still({ originalFileName: 'PXL_20260816_071400123.jpg', localDateTime: '2026-08-16T07:14:00.000Z', ...overrides });

  it('titles a photo with its date and place, and gives the time for the line under it', () => {
    const asset = taken({ exifInfo: { city: 'Banff', state: 'Alberta', country: 'Canada' } });
    const { title, time } = viewerWhenWhere(asset, 'en-US');

    expect(title).toBe('Sun, Aug 16, 2026 · Banff, Alberta');
    expect(time).toMatch(/^7:14\sAM$/);
  });

  it('titles a photo with no place with its date alone', () => {
    expect(viewerWhenWhere(taken({ exifInfo: { city: null, state: null } }), 'en-US').title).toBe('Sun, Aug 16, 2026');
    expect(viewerWhenWhere(taken({ exifInfo: undefined }), 'en-US').title).toBe('Sun, Aug 16, 2026');
  });

  it('names the city alone when the photo has no region', () => {
    expect(viewerWhenWhere(taken({ exifInfo: { city: 'Reykjavík', state: null } }), 'en-US').title).toBe(
      'Sun, Aug 16, 2026 · Reykjavík',
    );
  });

  it('reads the clock of the place the photo was taken in', () => {
    const asset = taken({
      localDateTime: '2026-08-15T22:31:00.000Z',
      exifInfo: { dateTimeOriginal: '2026-08-16T04:31:00.000Z', timeZone: 'America/Edmonton', city: 'Banff' },
    });
    const { title, time } = viewerWhenWhere(asset, 'en-US');

    expect(title).toBe('Sat, Aug 15, 2026 · Banff');
    expect(time).toMatch(/^10:31\sPM$/);
  });

  it('falls back to the file name, with no time, for a photo whose date cannot be read', () => {
    const asset = taken({ localDateTime: 'not a date', exifInfo: { city: null } });

    expect(viewerWhenWhere(asset, 'en-US')).toEqual({ title: 'PXL_20260816_071400123.jpg', time: '' });
  });
});

describe('folderOf', () => {
  it('returns the containing directory of an original path', () => {
    expect(folderOf('/library/taylor/2026/09/IMG_0001.jpg')).toBe('/library/taylor/2026/09');
    expect(folderOf('/IMG_0001.jpg')).toBe('/');
  });

  it('is null without a directory', () => {
    expect(folderOf('IMG_0001.jpg')).toBeNull();
    expect(folderOf(null)).toBeNull();
    expect(folderOf(undefined)).toBeNull();
  });
});
