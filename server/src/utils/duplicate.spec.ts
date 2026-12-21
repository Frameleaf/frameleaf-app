import { expect, suite, test } from 'vitest';
import type { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import type { z as Zod } from 'zod';
import { ExifResponseSchema as ExifSchema } from 'src/dtos/exif.dto.js';
import { AssetType as MediaKind, AssetVisibility as Visibility } from 'src/enum.js';
import { DUPLICATE_KEEP_RULES } from 'src/utils/duplicate-keep-rules.js';
import {
  DEFAULT_DUPLICATE_KEEP_RULES,
  getExifCount,
  getFormatRank,
  resolveKeepRules,
  suggestDuplicate,
  suggestDuplicateKeepAssetIds,
} from 'src/utils/duplicate.js';

type ExifOverrides = Partial<Zod.infer<typeof ExifSchema>>;

const makeCandidate = (opts: {
  id: string;
  size?: number | null;
  exif?: ExifOverrides;
  fileName?: string;
}): AssetResponseDto => {
  const { id, size = null, exif = {}, fileName = 'asset.jpg' } = opts;
  const stamp = new Date().toISOString();
  const hasMetadataFields = size !== null || Object.keys(exif).length > 0;
  return {
    id,
    type: MediaKind.Image,
    thumbhash: null,
    localDateTime: stamp,
    duration: 0,
    hasMetadata: true,
    width: 1920,
    height: 1080,
    createdAt: stamp,
    ownerId: 'owner-1',
    originalPath: '/path/to/asset',
    originalFileName: fileName,
    fileCreatedAt: stamp,
    fileModifiedAt: stamp,
    updatedAt: stamp,
    isFavorite: false,
    isArchived: false,
    isTrashed: false,
    isOffline: false,
    isEdited: false,
    visibility: Visibility.Timeline,
    checksum: 'checksum',
    exifInfo: hasMetadataFields ? ExifSchema.parse({ fileSizeInByte: size, ...exif }) : undefined,
  };
};

const makeHeic = (id: string, size: number) => makeCandidate({ id, size, fileName: `${id}.heic` });
const makeJpg = (id: string, size: number) => makeCandidate({ id, size, fileName: `${id}.jpg` });
const makeRaw = (id: string, size: number) => makeCandidate({ id, size, fileName: `${id}.dng` });

suite('duplicate selection helpers', () => {
  suite('EXIF metadata counting', () => {
    test('returns 0 when exifInfo is missing', () => {
      const item = makeCandidate({ id: 'asset-1' });
      item.exifInfo = undefined;
      expect(getExifCount(item)).toBe(0);
    });

    test('returns 0 when exifInfo contains only empty/default fields', () => {
      const item = makeCandidate({ id: 'asset-1' });
      item.exifInfo = ExifSchema.parse({});
      expect(getExifCount(item)).toBe(0);
    });

    test('tallies all truthy metadata fields including fileSizeInByte', () => {
      const richExif: ExifOverrides = {
        make: 'Fujifilm',
        model: 'X-T5',
        dateTimeOriginal: new Date('2025-05-01T10:00:00.000Z').toISOString(),
        timeZone: 'America/Los_Angeles',
        latitude: 47.6062,
        longitude: -122.3321,
        city: 'Seattle',
        state: 'WA',
        country: 'US',
        description: 'Sample capture',
        rating: 4,
      };
      expect(getExifCount(makeCandidate({ id: 'asset-1', size: 1000, exif: richExif }))).toBe(12);
    });

    test('counts only own enumerable truthy values without coercing or mutating exifInfo', () => {
      const customExif = Object.assign(Object.create({ inherited: 'ignored' }), {
        zero: 0,
        negativeZero: -0,
        notANumber: NaN,
        empty: '',
        missing: undefined,
        disabled: false,
        negative: -1,
        text: '0',
        list: [],
        object: {},
      });
      Object.defineProperties(customExif, {
        hidden: { value: 'ignored' },
        [Symbol('ignored')]: { value: 'ignored', enumerable: true },
      });
      const item = { ...makeCandidate({ id: 'mixed' }), exifInfo: customExif };
      expect(getExifCount(item)).toBe(4);
      expect(item.exifInfo).toBe(customExif);
      expect(Object.is(customExif.negativeZero, -0)).toBe(true);
    });

    test('excludes null, undefined, and empty string fields from the count', () => {
      const sparseExif: ExifOverrides = { make: 'Fujifilm', model: null, latitude: undefined, city: '', rating: null };
      expect(getExifCount(makeCandidate({ id: 'asset-1', size: 1000, exif: sparseExif }))).toBe(2);
    });
  });

  suite('suggestDuplicate core ranking', () => {
    test('keeps the first tied reference and leaves the caller array order untouched', () => {
      const first = makeJpg('same', 1000);
      const second = makeJpg('same', 1000);
      const group = [first, makeJpg('smaller', 500), second];

      expect(suggestDuplicate(group)).toBe(first);
      expect(group[0]).toBe(first);
      expect(group[1].id).toBe('smaller');
      expect(group[2]).toBe(second);
    });

    test('reads originalFileName linearly across large duplicate groups', () => {
      let propertyAccesses = 0;
      const candidates = Array.from({ length: 128 }, (_, i) => {
        const item = makeJpg(`asset-${i}`, (i * 73) % 128);
        Object.defineProperty(item, 'originalFileName', {
          get: () => {
            propertyAccesses++;
            return 'asset.jpg';
          },
        });
        return item;
      });

      expect(suggestDuplicate(candidates)?.id).toBe('asset-7');
      expect(propertyAccesses).toBeLessThanOrEqual(candidates.length * 2);
    });

    test('returns undefined for an empty candidate array', () => {
      const emptyGroup: AssetResponseDto[] = [];
      expect(suggestDuplicate(emptyGroup)).toBeUndefined();
    });

    test('returns the sole item for a singleton group', () => {
      const only = makeCandidate({ id: 'asset-1', size: 1000 });
      expect(suggestDuplicate([only])).toEqual(only);
    });

    test('picks the largest file regardless of input ordering', () => {
      const tiny = makeCandidate({ id: 'small', size: 1000 });
      const biggest = makeCandidate({ id: 'large', size: 5000 });
      const mid = makeCandidate({ id: 'medium', size: 3000 });

      for (const perm of [
        [tiny, biggest, mid],
        [biggest, tiny, mid],
        [mid, tiny, biggest],
      ]) {
        expect(suggestDuplicate(perm)?.id).toBe('large');
      }
    });

    test('breaks equal file size ties using EXIF field count', () => {
      const sparse = makeCandidate({ id: 'less-exif', size: 1000, exif: { make: 'Fujifilm' } });
      const rich = makeCandidate({
        id: 'more-exif',
        size: 1000,
        exif: { make: 'Fujifilm', model: 'X-T5', dateTimeOriginal: '2025-05-01T10:00:00.000Z', city: 'Seattle' },
      });

      expect(suggestDuplicate([sparse, rich])?.id).toBe('more-exif');
      expect(suggestDuplicate([rich, sparse])?.id).toBe('more-exif');
    });

    test('treats missing exifInfo as zero bytes', () => {
      const bare = makeCandidate({ id: 'no-exif' });
      bare.exifInfo = undefined;
      const sized = makeCandidate({ id: 'with-exif', size: 1000 });

      expect(suggestDuplicate([bare, sized])?.id).toBe('with-exif');
    });

    test('treats exifInfo without fileSizeInByte as zero bytes', () => {
      const noSize = makeCandidate({ id: 'no-file-size' });
      noSize.exifInfo = ExifSchema.parse({ make: 'Fujifilm', model: 'X-T5' });
      const sized = makeCandidate({ id: 'with-file-size', size: 1000 });

      expect(suggestDuplicate([noSize, sized])?.id).toBe('with-file-size');
    });

    test('selects a deterministic winner when size and EXIF count match', () => {
      const first = makeCandidate({ id: 'asset-1', size: 1000, exif: { make: 'Fujifilm' } });
      const second = makeCandidate({ id: 'asset-2', size: 1000, exif: { make: 'Leica' } });

      const winner = suggestDuplicate([first, second]);
      expect(winner).toBeDefined();
      expect(['asset-1', 'asset-2']).toContain(winner?.id);
    });

    test('ranks larger file size ahead of richer EXIF metadata', () => {
      const bigSparse = makeCandidate({ id: 'large-less-exif', size: 5000, exif: { make: 'Fujifilm' } });
      const smallRich = makeCandidate({
        id: 'small-more-exif',
        size: 1000,
        exif: {
          make: 'Fujifilm',
          model: 'X-T5',
          dateTimeOriginal: '2025-05-01T10:00:00.000Z',
          city: 'Seattle',
          state: 'WA',
          country: 'US',
        },
      });

      expect(suggestDuplicate([bigSparse, smallRich])?.id).toBe('large-less-exif');
    });
  });

  suite('format preference ranking', () => {
    test('prefers HEIC over a larger JPEG when preferOriginalFormat is enabled', () =>
      expect(
        suggestDuplicate([makeJpg('large-jpg', 9000), makeHeic('small-heic', 1000)], { preferOriginalFormat: true })
          ?.id,
      ).toBe('small-heic'));

    test('ranks RAW above HEIC and JPEG when preferOriginalFormat is enabled', () => {
      const candidates = [makeJpg('jpg', 9000), makeHeic('heic', 8000), makeRaw('raw-dng', 1000)];
      expect(suggestDuplicate(candidates, { preferOriginalFormat: true })?.id).toBe('raw-dng');
    });

    test('uses file size to break ties within the same format tier', () => {
      const candidates = [makeHeic('small-heic', 1000), makeHeic('large-heic', 5000), makeJpg('jpg', 9000)];
      expect(suggestDuplicate(candidates, { preferOriginalFormat: true })?.id).toBe('large-heic');
    });

    test('continues preferring HEIC over JPEG even when legacy preferOriginalFormat is false or omitted', () => {
      const pair = [makeJpg('large-jpg', 9000), makeHeic('small-heic', 1000)];
      expect(suggestDuplicate(pair, { preferOriginalFormat: false })?.id).toBe('small-heic');
      expect(suggestDuplicate(pair)?.id).toBe('small-heic');
    });

    test.each(['HEIC', 'heif', 'HIF'])('prefers %s even without fileSizeInByte over a larger JPEG', (ext) => {
      const heifFile = makeCandidate({ id: 'original', size: null, fileName: `IMG_1.${ext}` });
      expect(suggestDuplicate([makeJpg('large-jpg', 9000), heifFile])?.id).toBe('original');
    });

    test('prefers RAW over HEIC under default options', () =>
      expect(suggestDuplicate([makeHeic('large-heic', 9000), makeRaw('small-raw', 1000)])?.id).toBe('small-raw'));

    test('uses a stable order-independent ID tie-breaker', () => {
      const alpha = makeJpg('a', 1000);
      const beta = makeJpg('b', 1000);
      expect(suggestDuplicate([alpha, beta])?.id).toBe('a');
      expect(suggestDuplicate([beta, alpha])?.id).toBe('a');
    });

    test('forwards options through suggestDuplicateKeepAssetIds', () => {
      const pair = [makeJpg('large-jpg', 9000), makeHeic('small-heic', 1000)];
      expect(suggestDuplicateKeepAssetIds(pair, { preferOriginalFormat: true })).toEqual(['small-heic']);
    });
  });

  suite('damaged asset exclusion (FL-1660)', () => {
    test('excludes damaged copies in favor of healthy ones before applying keep rules', () => {
      const damagedRaw = makeCandidate({ id: 'damaged', size: 9000, fileName: 'capture.DNG' });
      const healthyJpg = makeCandidate({ id: 'healthy', size: 10 });
      const damagedIds = new Set(['damaged']);

      expect(suggestDuplicateKeepAssetIds([damagedRaw, healthyJpg], { damagedIds })).toEqual(['healthy']);
      expect(suggestDuplicateKeepAssetIds([healthyJpg, damagedRaw], { damagedIds, rules: ['raw', 'largest'] })).toEqual(
        ['healthy'],
      );
    });

    test('applies normal ranking among the remaining healthy copies', () => {
      const damagedIds = new Set(['damaged']);
      const group = [
        makeCandidate({ id: 'damaged', size: 9000 }),
        makeCandidate({ id: 'small', size: 10 }),
        makeCandidate({ id: 'large', size: 500 }),
      ];
      expect(suggestDuplicateKeepAssetIds(group, { damagedIds })).toEqual(['large']);
    });

    test('returns an empty list when all copies in a group are marked damaged', () => {
      const group = [makeCandidate({ id: 'a', size: 10 }), makeCandidate({ id: 'b', size: 20 })];
      expect(suggestDuplicateKeepAssetIds(group, { damagedIds: new Set(['a', 'b']) })).toEqual([]);
    });
  });

  suite('keep-asset ID suggestions', () => {
    test('returns an empty array for no candidates', () => {
      const none: AssetResponseDto[] = [];
      expect(suggestDuplicateKeepAssetIds(none)).toStrictEqual([]);
    });

    test('returns the single candidate ID when given one asset', () =>
      expect(suggestDuplicateKeepAssetIds([makeCandidate({ id: 'asset-1', size: 1000 })])).toEqual(['asset-1']));

    test('returns the winning asset ID for a multi-asset group', () =>
      expect(
        suggestDuplicateKeepAssetIds([
          makeCandidate({ id: 'small', size: 1000 }),
          makeCandidate({ id: 'large', size: 5000 }),
        ]),
      ).toEqual(['large']));
  });

  suite('custom keep rules (FL-832)', () => {
    const referenceLegacyRanker = (candidates: AssetResponseDto[]) => {
      let winner: AssetResponseDto | undefined;
      for (const item of candidates) {
        if (winner === undefined) {
          winner = item;
          continue;
        }
        const delta =
          getFormatRank(winner) - getFormatRank(item) ||
          (winner.exifInfo?.fileSizeInByte ?? 0) - (item.exifInfo?.fileSizeInByte ?? 0) ||
          getExifCount(winner) - getExifCount(item) ||
          (item.id < winner.id ? -1 : item.id > winner.id ? 1 : 0);
        if (delta < 0) {
          winner = item;
        }
      }
      return winner;
    };

    const nextRand = (() => {
      let seed = 832;
      return () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed / 2_147_483_648;
      };
    })();
    const pickOne = <T>(pool: readonly T[]) => pool[Math.floor(nextRand() * pool.length)];

    test('matches legacy ranking across 2,000 deterministic randomized groups under default rules', () => {
      const fileNames = ['a.jpg', 'b.JPG', 'c.heic', 'd.HEIF', 'e.hif', 'f.dng', 'g.CR3', 'h.png', 'i'];
      const byteSizes = [null, 0, 1000, 1000, 5000, 9000];
      const metadataSets = [{}, { make: 'Canon' }, { make: 'Canon', model: 'R5' }, { city: 'Oslo', rating: 5 }];

      for (let trial = 0; trial < 2000; trial++) {
        const group = Array.from({ length: 2 + Math.floor(nextRand() * 4) }, () =>
          makeCandidate({
            id: `id-${Math.floor(nextRand() * 6)}`,
            size: pickOne(byteSizes),
            exif: pickOne(metadataSets),
            fileName: pickOne(fileNames),
          }),
        );
        const expected = referenceLegacyRanker(group);
        expect(suggestDuplicate(group)).toBe(expected);
        expect(suggestDuplicate(group, { rules: [] })).toBe(expected);
        expect(suggestDuplicate(group, { rules: [...DEFAULT_DUPLICATE_KEEP_RULES] })).toBe(expected);
      }
    });

    test('deduplicates, filters unknown rules, and appends remaining defaults in order', () => {
      expect(resolveKeepRules()).toEqual(['raw', 'heic', 'largest', 'mostMetadata']);
      expect(resolveKeepRules(['favorite', 'favorite', 'nope', 'largest'])).toEqual([
        'favorite',
        'largest',
        'raw',
        'heic',
        'mostMetadata',
      ]);
      expect(new Set(resolveKeepRules([...DUPLICATE_KEEP_RULES])).size).toBe(DUPLICATE_KEEP_RULES.length);
    });

    test('honors the raw rule', () =>
      expect(suggestDuplicate([makeJpg('big', 9000), makeRaw('small', 10)], { rules: ['raw'] })?.id).toBe('small'));

    test('honors the heic rule ahead of RAW when configured first', () =>
      expect(suggestDuplicate([makeRaw('raw', 9000), makeHeic('heic', 10)], { rules: ['heic'] })?.id).toBe('heic'));

    test('honors the largest rule ahead of RAW when configured first', () =>
      expect(suggestDuplicate([makeRaw('raw', 1000), makeJpg('jpg', 9000)], { rules: ['largest'] })?.id).toBe('jpg'));

    test('honors highestResolution using asset dimensions or EXIF fallback while ignoring unknown dimensions', () => {
      const lowRes = { ...makeJpg('small', 9000), width: 1000, height: 1000 };
      const highRes = { ...makeJpg('big', 10), width: 4000, height: 3000 };
      expect(suggestDuplicate([lowRes, highRes], { rules: ['highestResolution'] })?.id).toBe('big');

      const exifDims = {
        ...makeCandidate({ id: 'exif', size: 10, exif: { exifImageWidth: 6000, exifImageHeight: 4000 } }),
        width: null,
        height: null,
      };
      const unknownDims = { ...makeJpg('unknown', 9000), width: null, height: null };
      expect(suggestDuplicate([lowRes, exifDims, unknownDims], { rules: ['highestResolution'] })?.id).toBe('exif');
      expect(suggestDuplicate([unknownDims, lowRes], { rules: ['highestResolution'] })?.id).toBe('small');
    });

    test('honors oldest and newest using capture timestamp with fileCreatedAt fallback', () => {
      const earlier = makeCandidate({
        id: 'b-early',
        size: 10,
        exif: { dateTimeOriginal: '2020-01-01T00:00:00.000Z' },
      });
      const later = { ...makeJpg('a-late', 9000), fileCreatedAt: '2024-01-01T00:00:00.000Z' };
      expect(suggestDuplicate([later, earlier], { rules: ['oldest'] })?.id).toBe('b-early');
      expect(suggestDuplicate([earlier, later], { rules: ['newest'] })?.id).toBe('a-late');

      const unparseable = { ...makeJpg('undated', 1), fileCreatedAt: 'not a date' };
      expect(suggestDuplicate([unparseable, later], { rules: ['oldest'] })?.id).toBe('a-late');
      expect(suggestDuplicate([unparseable, later], { rules: ['newest'] })?.id).toBe('a-late');
    });

    test('falls back to fileCreatedAt when EXIF dateTimeOriginal is unparseable', () => {
      const earlier = makeCandidate({
        id: 'b-early',
        size: 10,
        exif: { dateTimeOriginal: '2020-01-01T00:00:00.000Z' },
      });
      const badDateExif = {
        ...makeCandidate({ id: 'a-bad-exif', size: 10, exif: { dateTimeOriginal: 'not a date' } }),
        fileCreatedAt: '2024-01-01T00:00:00.000Z',
      };
      expect(suggestDuplicate([earlier, badDateExif], { rules: ['newest'] })?.id).toBe('a-bad-exif');
      expect(suggestDuplicate([badDateExif, earlier], { rules: ['oldest'] })?.id).toBe('b-early');
    });

    test('honors the inAlbum rule when album membership is provided', () => {
      const pair = [makeRaw('raw', 9000), makeJpg('jpg', 10)];
      expect(suggestDuplicate(pair, { rules: ['inAlbum'], inAlbumIds: new Set(['jpg']) })?.id).toBe('jpg');
      expect(suggestDuplicate(pair, { rules: ['inAlbum'] })?.id).toBe('raw');
    });

    test('honors the hasEdits rule via editedIds set or isEdited flag', () => {
      const pair = [makeRaw('raw', 9000), makeJpg('jpg', 10)];
      expect(suggestDuplicate(pair, { rules: ['hasEdits'], editedIds: new Set(['jpg']) })?.id).toBe('jpg');
      expect(suggestDuplicate([pair[0], { ...pair[1], isEdited: true }], { rules: ['hasEdits'] })?.id).toBe('jpg');
    });

    test('honors the favorite rule', () =>
      expect(
        suggestDuplicate([makeRaw('raw', 9000), { ...makeJpg('jpg', 10), isFavorite: true }], { rules: ['favorite'] })
          ?.id,
      ).toBe('jpg'));

    test('honors the mostMetadata rule ahead of file size', () => {
      const rich = makeCandidate({ id: 'detailed', size: 10, exif: { make: 'Canon', model: 'R5', city: 'Oslo' } });
      expect(suggestDuplicate([makeJpg('big', 9000), rich], { rules: ['mostMetadata'] })?.id).toBe('detailed');
    });

    test('chains tie-breaking through subsequent rules, default order, and lexicographically lowest ID', () => {
      const favJpg = { ...makeJpg('b-jpg', 9000), isFavorite: true };
      const favRaw = { ...makeRaw('c-raw', 10), isFavorite: true };
      const plain = makeJpg('a-plain', 99_999);

      expect(suggestDuplicate([plain, favRaw, favJpg], { rules: ['favorite', 'largest'] })?.id).toBe('b-jpg');
      expect(suggestDuplicate([plain, favJpg, favRaw], { rules: ['favorite'] })?.id).toBe('c-raw');
      expect(
        suggestDuplicate([makeJpg('z', 10), makeJpg('m', 10)], { rules: ['favorite', 'hasEdits', 'inAlbum'] })?.id,
      ).toBe('m');
    });
  });
});
