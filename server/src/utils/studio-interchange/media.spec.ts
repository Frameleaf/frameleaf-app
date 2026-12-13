import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  InterchangeCandidate,
  interchangeMediaFiles,
  matchByPictures,
  matchInterchangeFile,
  scoreCandidate,
} from 'src/utils/studio-interchange/media.js';
import { timeRange } from 'src/utils/studio-interchange/readers/common.js';
import { readFcpxml } from 'src/utils/studio-interchange/readers/fcpxml.js';

const fixtures = fileURLToPath(new URL('../../../test/fixtures/studio-interchange/', import.meta.url));
const project = readFcpxml(readFileSync(join(fixtures, 'lake-day.fcpxml')));
const lake = {
  key: 'lake',
  name: 'Lake morning.mov',
  kind: 'video' as const,
  durationSeconds: 60,
  width: 3840,
  height: 2160,
  clips: 1,
};
const candidate = (overrides: Partial<InterchangeCandidate>): InterchangeCandidate => ({
  id: '0198a1c2-0000-4000-8000-000000000001',
  name: 'Lake morning.mov',
  kind: 'video',
  durationSeconds: 60,
  width: 3840,
  height: 2160,
  ...overrides,
});

describe('interchangeMediaFiles', () => {
  it('lists each file once with what the project knew of it, nests included', () => {
    const files = interchangeMediaFiles(project);
    expect(files.map((file) => [file.name, file.clips])).toEqual([
      ['Lake morning.mov', 1],
      ['Kayak.mp4', 1],
      ['Ridge.jpg', 1],
      ['Campfire.wav', 1],
    ]);
    expect(files[0]).toMatchObject({ kind: 'video', durationSeconds: 60, width: 3840, height: 2160 });
    expect(files[3]).toMatchObject({ kind: 'audio' });
    // FL-1930: the asset's start is the file's own timecode
    expect(files[0].startSeconds).toBe(3600);
    expect(files[1].startSeconds).toBeUndefined();
    // only an EDL's source times are timecode
    expect(files.some((file) => file.usedRange)).toBe(false);
  });
});

describe('source timecode (FL-1930)', () => {
  const plain = { ...lake, durationSeconds: undefined, width: undefined, height: undefined };

  it('a matching start timecode makes the name a strong match, another one a weak one', () => {
    const file = { ...plain, startSeconds: 3600 };
    expect(scoreCandidate(file, candidate({ startSeconds: 3600.04 }))).toBe(0.8);
    expect(scoreCandidate(file, candidate({ startSeconds: 7200 }))).toBe(0.4);
    // half a second off (a 30-based label on a 60p file) says nothing either way
    expect(scoreCandidate(file, candidate({ startSeconds: 3600.5 }))).toBe(0.6);
    // a library item with no timecode (a re-encoded copy) is judged as before
    expect(scoreCandidate(file, candidate({ startSeconds: null }))).toBe(0.6);
    expect(scoreCandidate(plain, candidate({ startSeconds: 3600 }))).toBe(0.6);
  });

  it('an EDL clip matches the video whose timecode covers the source times it uses', () => {
    const file = { ...plain, usedRange: { from: 3610, to: 3620 } };
    expect(scoreCandidate(file, candidate({ startSeconds: 3600, durationSeconds: 60 }))).toBe(0.8);
    expect(scoreCandidate(file, candidate({ startSeconds: 3600, durationSeconds: 5 }))).toBe(0.4);
    expect(scoreCandidate(file, candidate({ startSeconds: 0, durationSeconds: 60 }))).toBe(0.4);
    // a non-drop EDL that names no rate counts a 23.976 label at 24: 45 s apart at 14:00, the same file
    const late = { ...plain, usedRange: { from: 50_405, to: 50_409 } };
    expect(scoreCandidate(late, candidate({ startSeconds: 50_450.4, durationSeconds: 600 }))).toBe(0.8);
  });

  it('a proxy or a converted copy with the same timecode is never used without asking', () => {
    const file = { ...lake, startSeconds: 3600 };
    const proxy = candidate({ startSeconds: 3600, width: 1920, height: 1080 });
    const converted = candidate({ startSeconds: 3600, name: 'Lake morning.mp4' });
    expect(matchInterchangeFile(file, [candidate({ startSeconds: 3600 })]).status).toBe('found');
    expect(matchInterchangeFile(file, [proxy]).status).toBe('very-likely');
    expect(matchInterchangeFile(file, [converted]).status).toBe('very-likely');
  });

  it('an EDL clip at a speed uses its length times the speed, and one played backwards says nothing', () => {
    const edl = (clips: { start: number; duration: number; speed?: number }[]) =>
      interchangeMediaFiles({
        ...project,
        source: 'edl',
        timelines: [
          {
            ...project.timelines[0],
            tracks: [
              {
                ...project.timelines[0].tracks[0],
                children: clips.map(({ start, duration, speed }) => ({
                  type: 'clip' as const,
                  name: 'A001.mov',
                  sourceRange: timeRange(start, duration, 25),
                  mediaReference: { kind: 'external' as const, key: 'A001.mov', name: 'A001.mov' },
                  ...(speed !== undefined && { frameleaf: { speed } }),
                })),
              },
            ],
          },
        ],
      })[0].usedRange;
    // ten seconds of the file over forty on the timeline, then a frozen frame
    expect(edl([{ start: 3600, duration: 40, speed: 0.25 }])).toEqual({ from: 3600, to: 3610 });
    expect(edl([{ start: 3609, duration: 5, speed: 0 }])).toEqual({ from: 3609, to: 3609 });
    expect(edl([{ start: 3609, duration: 5, speed: -1 }])).toBeUndefined();
    expect(
      edl([
        { start: 3609, duration: 5, speed: -1 },
        { start: 3602, duration: 2 },
        { start: 3601, duration: 2 },
      ]),
    ).toEqual({ from: 3601, to: 3604 });
  });
});

describe('matchInterchangeFile', () => {
  it('finds a file with the same name, length and picture size', () => {
    expect(matchInterchangeFile(lake, [candidate({})])).toMatchObject({ status: 'found', confidence: 1 });
  });

  it('offers a likely match when the length or size differs, and a re-encoded copy as possible', () => {
    expect(matchInterchangeFile(lake, [candidate({ width: 1920, height: 1080 })])).toMatchObject({ status: 'likely' });
    expect(matchInterchangeFile(lake, [candidate({ durationSeconds: 60.5 })])).toMatchObject({ status: 'very-likely' });
    expect(
      matchInterchangeFile(lake, [candidate({ name: 'Lake morning.mp4', width: 1920, height: 1080 })]),
    ).toMatchObject({
      status: 'possible',
    });
  });

  it('never uses one of two equally good copies without asking', () => {
    const twins = [candidate({}), candidate({ id: '0198a1c2-0000-4000-8000-000000000002' })];
    expect(matchInterchangeFile(lake, twins).status).toBe('likely');
  });

  it('says missing when nothing is named like it or the kind is wrong', () => {
    expect(matchInterchangeFile(lake, [candidate({ name: 'Other.mov' })])).toEqual({
      status: 'missing',
      assetId: null,
      assetName: null,
      confidence: 0,
    });
    expect(scoreCandidate(lake, candidate({ kind: 'image', durationSeconds: null }))).toBeLessThan(0.3);
    // Sound taken from a video's soundtrack is a fair match for a sound file of the same name.
    expect(
      scoreCandidate({ ...lake, kind: 'audio', width: undefined, height: undefined }, candidate({})),
    ).toBeGreaterThan(0.8);
  });

  describe('by pictures', () => {
    const paddle = candidate({ id: '0198a1c2-0000-4000-8000-000000000003', name: 'Paddle export.mp4' });
    const twin = candidate({ id: '0198a1c2-0000-4000-8000-000000000004', name: 'Paddle copy.mp4' });
    const locked = '0198a1c2-0000-4000-8000-000000000005';

    it('offers the same footage under another name, never as found', () => {
      expect(matchByPictures([{ assetId: paddle.id, matchFraction: 0.95 }], new Map([[paddle.id, paddle]]))).toEqual({
        status: 'very-likely',
        assetId: paddle.id,
        assetName: 'Paddle export.mp4',
        confidence: 0.93,
      });
      expect(matchByPictures([{ assetId: paddle.id, matchFraction: 1 }], new Map([[paddle.id, paddle]]))?.status).toBe(
        'very-likely',
      );
    });

    it('never reveals an item the owner may not be offered, such as a Locked one', () => {
      expect(matchByPictures([{ assetId: locked, matchFraction: 1 }], new Map([[paddle.id, paddle]]))).toBeNull();
      expect(
        matchByPictures(
          [
            { assetId: locked, matchFraction: 1 },
            { assetId: paddle.id, matchFraction: 0.8 },
          ],
          new Map([[paddle.id, paddle]]),
        ),
      ).toMatchObject({ assetId: paddle.id });
    });

    it('asks when two copies look equally alike', () => {
      const usable = new Map([
        [paddle.id, paddle],
        [twin.id, twin],
      ]);
      expect(
        matchByPictures(
          [
            { assetId: twin.id, matchFraction: 0.97 },
            { assetId: paddle.id, matchFraction: 0.99 },
          ],
          usable,
        ),
      ).toMatchObject({ status: 'likely', assetId: paddle.id });
    });
  });
});
