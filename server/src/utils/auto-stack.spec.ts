import type { AutoStackCandidate, AutoStackPairCandidate, AutoStackScores } from 'src/repositories/stack.repository.js';
import {
  DEFAULT_AUTO_STACK_SUFFIXES,
  appleCounterpartPatterns,
  autoStackScore,
  groupAutoStackPairs,
  groupAutoStacks,
  normalizeAutoStackSuffixes,
  pickBestFrame,
  pickBurstPrimary,
  pickPairPrimary,
} from 'src/utils/auto-stack.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 5, 12, 0, 0) + seconds * 1000);
const frame = (id: string, seconds: number, extra: Partial<AutoStackCandidate> = {}): AutoStackCandidate => ({
  id,
  fileCreatedAt: at(seconds),
  autoStackId: null,
  partitionKey: 'Canon:R5',
  prevSimilarity: 0.98,
  ...extra,
});
const pair = (
  id: string,
  originalFileName: string,
  seconds = 0,
  extra: Partial<AutoStackPairCandidate> = {},
): AutoStackPairCandidate => ({
  id,
  originalFileName,
  originalPath: `/upload/${originalFileName}`,
  fileCreatedAt: at(seconds),
  libraryId: null,
  stackId: null,
  partitionKey: ':timeline:false',
  ...extra,
});
const scores = (id: string, seconds: number, extra: Partial<AutoStackScores> = {}): AutoStackScores => ({
  id,
  originalFileName: `${id}.jpg`,
  fileCreatedAt: at(seconds),
  technicalScore: null,
  aestheticScore: null,
  eyeScore: null,
  ...extra,
});

describe(normalizeAutoStackSuffixes.name, () => {
  it('trims, drops empty or path-separator values, deduplicates case-insensitively and caps count', () => {
    expect(
      normalizeAutoStackSuffixes([' _edited ', '-Edit', '_EDITED', '', 'bad/path', String.raw`bad\path`, '  ', '-HDR']),
    ).toEqual(['_edited', '-Edit', '-HDR']);
  });
});

describe(pickPairPrimary.name, () => {
  const defaultOpts = {
    rawJpegPrimary: 'jpeg' as const,
    filenameSuffixes: [...DEFAULT_AUTO_STACK_SUFFIXES],
    preferSuffixOnTop: true,
  };

  it('prefers JPEG/HEIC over RAW by default and RAW over JPEG when rawJpegPrimary is raw', () => {
    const members = [
      { id: 'raw-1', originalFileName: 'IMG_1001.CR3', fileCreatedAt: at(0) },
      { id: 'jpg-1', originalFileName: 'IMG_1001.JPG', fileCreatedAt: at(1) },
    ];
    expect(pickPairPrimary(members, defaultOpts)).toBe('jpg-1');
    expect(pickPairPrimary(members, { ...defaultOpts, rawJpegPrimary: 'raw' })).toBe('raw-1');
  });

  it('prefers suffix-matched edited copies on top when preferSuffixOnTop is true, and base copy when false', () => {
    const members = [
      { id: 'raw-1', originalFileName: 'IMG_1001.CR3', fileCreatedAt: at(0) },
      { id: 'jpg-1', originalFileName: 'IMG_1001.JPG', fileCreatedAt: at(0) },
      { id: 'edit-1', originalFileName: 'IMG_1001_edited.JPG', fileCreatedAt: at(2) },
    ];
    expect(pickPairPrimary(members, defaultOpts)).toBe('edit-1');
    expect(pickPairPrimary(members, { ...defaultOpts, preferSuffixOnTop: false })).toBe('jpg-1');
    expect(pickPairPrimary(members, { ...defaultOpts, preferSuffixOnTop: false, rawJpegPrimary: 'raw' })).toBe('raw-1');
  });
});

describe(groupAutoStackPairs.name, () => {
  const defaultOpts = {
    rawJpeg: true,
    rawJpegPrimary: 'jpeg' as const,
    filenameSuffixes: [...DEFAULT_AUTO_STACK_SUFFIXES],
    preferSuffixOnTop: true,
  };

  it('pairs RAW+JPEG with the same filename stem and puts JPEG on top by default', () => {
    expect(groupAutoStackPairs([pair('raw', 'IMG_1234.CR3', 0), pair('jpg', 'IMG_1234.JPG', 1)], defaultOpts)).toEqual([
      { primaryAssetId: 'jpg', assetIds: ['jpg', 'raw'] },
    ]);
  });

  it('pairs same-stem RAW+JPEG even when their shared stem ends with a configured suffix', () => {
    expect(groupAutoStackPairs([pair('raw', 'IMG_HDR.CR3', 0), pair('jpg', 'IMG_HDR.JPG', 0)], defaultOpts)).toEqual([
      { primaryAssetId: 'jpg', assetIds: ['jpg', 'raw'] },
    ]);
  });

  it('puts RAW on top when rawJpegPrimary is raw', () => {
    expect(
      groupAutoStackPairs([pair('raw', 'DSC0001.ARW', 0), pair('heic', 'DSC0001.HEIC', 0)], {
        ...defaultOpts,
        rawJpegPrimary: 'raw',
      }),
    ).toEqual([{ primaryAssetId: 'raw', assetIds: ['raw', 'heic'] }]);
  });

  it('combines RAW, JPEG, and suffix-matched edited copy into one stack', () => {
    expect(
      groupAutoStackPairs(
        [pair('raw', 'IMG_1234.DNG', 0), pair('jpg', 'IMG_1234.JPG', 0), pair('edit', 'IMG_1234-Edit.jpg', 2)],
        defaultOpts,
      ),
    ).toEqual([{ primaryAssetId: 'edit', assetIds: ['edit', 'jpg', 'raw'] }]);
  });

  it('pairs files in the same external-library directory even when edited copy has a later timestamp', () => {
    const ext = { libraryId: 'lib-1', partitionKey: 'lib-1:timeline:false' };
    expect(
      groupAutoStackPairs(
        [
          pair('raw', 'IMG_5555.NEF', 0, { ...ext, originalPath: '/photos/2026/trip/IMG_5555.NEF' }),
          pair('edit', 'IMG_5555-Enhanced-NR.jpg', 86_400, {
            ...ext,
            originalPath: '/photos/2026/trip/IMG_5555-Enhanced-NR.jpg',
          }),
        ],
        defaultOpts,
      ),
    ).toEqual([{ primaryAssetId: 'edit', assetIds: ['edit', 'raw'] }]);
  });

  it('never pairs unrelated same-name photos taken far apart in internal uploads or different folders', () => {
    expect(
      groupAutoStackPairs([pair('raw', 'IMG_0001.CR3', 0), pair('jpg', 'IMG_0001.JPG', 3600)], defaultOpts),
    ).toEqual([]);
  });

  it('never stacks plain duplicate non-RAW files without a configured suffix', () => {
    expect(groupAutoStackPairs([pair('a', 'IMG_0001.JPG', 0), pair('b', 'IMG_0001.PNG', 0)], defaultOpts)).toEqual([]);
  });

  it('never mixes partitions (libraries, visibility, or Locked with normal)', () => {
    expect(
      groupAutoStackPairs(
        [
          pair('raw', 'IMG_1234.CR3', 0, { partitionKey: ':timeline:false' }),
          pair('jpg', 'IMG_1234.JPG', 0, { partitionKey: ':locked:true' }),
        ],
        defaultOpts,
      ),
    ).toEqual([]);
  });

  it('respects disabling rawJpeg while keeping suffix stacking active, and vice versa', () => {
    expect(
      groupAutoStackPairs([pair('raw', 'IMG_1234.CR3', 0), pair('jpg', 'IMG_1234.JPG', 0)], {
        ...defaultOpts,
        rawJpeg: false,
      }),
    ).toEqual([]);
    expect(
      groupAutoStackPairs([pair('base', 'IMG_1234.JPG', 0), pair('edit', 'IMG_1234_edited.JPG', 1)], {
        ...defaultOpts,
        rawJpeg: false,
      }),
    ).toEqual([{ primaryAssetId: 'edit', assetIds: ['edit', 'base'] }]);
    expect(
      groupAutoStackPairs([pair('base', 'IMG_1234.JPG', 0), pair('edit', 'IMG_1234_edited.JPG', 1)], {
        ...defaultOpts,
        filenameSuffixes: [],
      }),
    ).toEqual([]);
  });
});

describe('Apple Photos edits (FL-2188)', () => {
  const off = { rawJpeg: false, rawJpegPrimary: 'jpeg' as const, filenameSuffixes: [], preferSuffixOnTop: false };

  it('puts IMG_E1234 on top of IMG_1234 even with every other pairing turned off', () => {
    expect(groupAutoStackPairs([pair('o', 'IMG_1234.HEIC'), pair('e', 'IMG_E1234.HEIC')], off)).toEqual([
      { primaryAssetId: 'e', assetIds: ['e', 'o'] },
    ]);
  });

  it('pairs FullSizeRender with the one photo taken at the same instant', () => {
    expect(
      groupAutoStackPairs(
        [pair('o', 'IMG_0042.HEIC', 3), pair('e', 'FullSizeRender.heic', 3), pair('x', 'IMG_0043.HEIC', 9)],
        off,
      ),
    ).toEqual([{ primaryAssetId: 'e', assetIds: ['e', 'o'] }]);
  });

  it('leaves FullSizeRender alone when the instant is ambiguous or it has no original', () => {
    expect(
      groupAutoStackPairs([pair('a', 'IMG_1.HEIC'), pair('b', 'IMG_2.HEIC'), pair('e', 'FullSizeRender.heic')], off),
    ).toEqual([]);
    expect(groupAutoStackPairs([pair('e', 'FullSizeRender.heic')], off)).toEqual([]);
  });

  it('does not pair an edit with a different photo of the same number', () => {
    expect(groupAutoStackPairs([pair('o', 'IMG_1234.HEIC', 0), pair('e', 'IMG_E1234.HEIC', 3600)], off)).toEqual([]);
  });

  it('keeps the edit on top over the owner suffix and RAW preferences', () => {
    expect(
      pickPairPrimary([pair('raw', 'IMG_1.DNG', 0), pair('e', 'IMG_E1.JPG', 1), pair('s', 'IMG_1_edited.JPG', 0)], {
        rawJpegPrimary: 'raw',
        filenameSuffixes: ['_edited'],
        preferSuffixOnTop: true,
      }),
    ).toBe('e');
  });
});

describe(groupAutoStacks.name, () => {
  it('stacks a 10-frame burst as one', () => {
    const burst = Array.from({ length: 10 }, (_, index) => frame(`f${index}`, index * 0.2));
    expect(groupAutoStacks(burst)).toEqual([burst.map(({ id }) => id)]);
  });

  it('cuts a chain at a gap over 2 seconds', () => {
    expect(groupAutoStacks([frame('a', 0), frame('b', 1), frame('c', 5), frame('d', 6)])).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('cuts a chain where the next shot does not look alike, or is not compared yet', () => {
    expect(
      groupAutoStacks([
        frame('a', 0),
        frame('b', 1),
        frame('c', 2, { prevSimilarity: 0.9 }),
        frame('d', 3),
        frame('e', 4, { prevSimilarity: null }),
      ]),
    ).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('never mixes cameras, libraries or Locked with normal photos', () => {
    expect(
      groupAutoStacks([
        frame('a', 0),
        frame('b', 1, { partitionKey: 'Canon:R5::timeline:true' }),
        frame('c', 1.5, { partitionKey: 'Sony:A7' }),
      ]),
    ).toEqual([]);
  });

  it("trusts the camera's burst id over time and likeness", () => {
    expect(
      groupAutoStacks([
        frame('a', 0, { autoStackId: 'burst', prevSimilarity: null }),
        frame('b', 9, { autoStackId: 'burst', prevSimilarity: 0.1 }),
      ]),
    ).toEqual([['a', 'b']]);
  });
});

describe(pickBestFrame.name, () => {
  it('weighs technical 0.4, eyes 0.35 and aesthetic 0.25', () => {
    expect(autoStackScore(scores('a', 0, { technicalScore: 1, eyeScore: 0, aestheticScore: 0 }))).toBeCloseTo(0.4);
    expect(
      pickBestFrame([
        scores('sharp', 0, { technicalScore: 0.9, eyeScore: 0.1, aestheticScore: 0.5 }),
        scores('eyes-open', 1, { technicalScore: 0.8, eyeScore: 0.9, aestheticScore: 0.5 }),
      ]),
    ).toBe('eyes-open');
  });

  it('takes the earliest frame on a tie, and when nothing is scored', () => {
    expect(
      pickBestFrame([scores('late', 2, { technicalScore: 0.5 }), scores('early', 1, { technicalScore: 0.5 })]),
    ).toBe('early');
    expect(pickBestFrame([scores('late', 2), scores('early', 1)])).toBe('early');
  });

  it('prefers a scored frame to one not scored yet', () => {
    expect(pickBestFrame([scores('early', 1), scores('late', 2, { technicalScore: 0.1 })])).toBe('late');
  });
});

describe('appleCounterpartPatterns (FL-2188)', () => {
  it('names the original of an edit, the edit of an original, and nothing for FullSizeRender', () => {
    expect(appleCounterpartPatterns('IMG_E1234.HEIC')).toEqual([String.raw`IMG\_1234.%`]);
    expect(appleCounterpartPatterns('img_1234.mov')).toEqual([String.raw`IMG\_E1234.%`]);
    expect(appleCounterpartPatterns('FullSizeRender.jpg')).toEqual([]);
    expect(appleCounterpartPatterns('DSC_1234.JPG')).toBeNull();
  });
});

describe('Apple edited videos (FL-2188)', () => {
  it("pair IMG_E1234.MOV with IMG_1234.MOV, Apple's edit on top", () => {
    const video = (id: string, name: string) => ({
      id,
      originalFileName: name,
      originalPath: `/upload/${name}`,
      fileCreatedAt: new Date(id === 'o' ? 0 : 2000),
      libraryId: null,
      stackId: null,
      partitionKey: 'VIDEO::timeline:false',
    });
    expect(
      groupAutoStackPairs([video('o', 'IMG_1234.MOV'), video('e', 'IMG_E1234.MOV')], {
        rawJpeg: true,
        rawJpegPrimary: 'jpeg',
        filenameSuffixes: [],
        preferSuffixOnTop: false,
      }),
    ).toEqual([{ primaryAssetId: 'e', assetIds: ['e', 'o'] }]);
  });
});

describe(pickBurstPrimary.name, () => {
  it('puts the version of the best frame the owner prefers on top of a RAW+JPEG burst (FL-2194)', () => {
    const frames = [
      scores('raw1', 0, { originalFileName: 'IMG_1.CR3', technicalScore: 0.2 }),
      scores('jpg1', 0, { originalFileName: 'IMG_1.JPG', technicalScore: 0.3 }),
      scores('raw2', 1, { originalFileName: 'IMG_2.CR3', technicalScore: 0.9 }),
      scores('jpg2', 1, { originalFileName: 'IMG_2.JPG', technicalScore: 0.8 }),
      scores('edit2', 9, { originalFileName: 'IMG_2-Edit.jpg', technicalScore: 0.1 }),
    ];
    const options = { rawJpeg: true, filenameSuffixes: ['-Edit'], preferSuffixOnTop: false };
    expect(pickBurstPrimary(frames, { ...options, rawJpegPrimary: 'jpeg' })).toBe('jpg2');
    expect(pickBurstPrimary(frames, { ...options, rawJpegPrimary: 'raw' })).toBe('raw2');
    expect(pickBurstPrimary(frames, { ...options, rawJpegPrimary: 'raw', preferSuffixOnTop: true })).toBe('edit2');
  });
});
