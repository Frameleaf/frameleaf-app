import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { parseFrameSources } from 'src/dtos/frame.dto.js';
import { decodeFrameCursor, encodeFrameCursor, frameScore, pickFramePage } from 'src/services/frame.service.js';

const DAY = new Date('2026-12-10');
let next = 0;
const candidate = (over: Partial<Parameters<typeof frameScore>[0]> = {}) => ({
  id: `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
  localDateTime: new Date('2024-06-10T12:00:00.000Z'),
  width: 4000,
  height: 3000,
  exifImageWidth: null,
  exifImageHeight: null,
  orientation: null,
  city: null,
  state: null,
  country: null,
  score: 0.5,
  inMemory: false,
  hasNamedFace: false,
  ...over,
});

describe('frame feed (FL-815)', () => {
  it('ranks by score, a named person, recency and anniversaries', () => {
    const plain = candidate();
    expect(frameScore(candidate({ score: 0.9 }), DAY)).toBeGreaterThan(frameScore(plain, DAY));
    expect(frameScore(candidate({ hasNamedFace: true }), DAY)).toBeCloseTo(frameScore(plain, DAY) + 0.25);
    expect(frameScore(candidate({ inMemory: true }), DAY)).toBeCloseTo(frameScore(plain, DAY) + 0.1);
    expect(frameScore(candidate({ localDateTime: new Date('2026-06-10T12:00:00.000Z') }), DAY)).toBeGreaterThan(
      frameScore(plain, DAY),
    );
    // on this day two years ago, and across New Year
    const before = frameScore(candidate({ localDateTime: new Date('2024-12-01T12:00:00.000Z') }), DAY);
    expect(frameScore(candidate({ localDateTime: new Date('2024-12-11T12:00:00.000Z') }), DAY)).toBeGreaterThan(
      before + 0.15,
    );
    expect(
      frameScore(candidate({ localDateTime: new Date('2024-01-01T12:00:00.000Z') }), new Date('2026-12-31')),
    ).toBeGreaterThan(
      frameScore(candidate({ localDateTime: new Date('2024-01-10T12:00:00.000Z') }), new Date('2026-12-31')) + 0.15,
    );
  });

  it('keeps one photo of a ten-minute burst and three of a day on a page', () => {
    const at = (time: string, score: number) => candidate({ localDateTime: new Date(time), score });
    const burst = [at('2024-06-10T12:00:00.000Z', 0.9), at('2024-06-10T12:05:00.000Z', 0.8)];
    const sameDay = [
      at('2024-06-10T13:00:00.000Z', 0.7),
      at('2024-06-10T14:00:00.000Z', 0.6),
      at('2024-06-10T15:00:00.000Z', 0.5),
    ];
    const other = at('2024-06-11T12:00:00.000Z', 0.1);
    const page = pickFramePage([...burst, ...sameDay, other], DAY);
    expect(page.map(({ id }) => id)).toEqual([burst[0].id, sameDay[0].id, sameDay[1].id, other.id]);
    expect(pickFramePage([...burst, ...sameDay, other], DAY, 2)).toHaveLength(2);
  });

  it('round-trips a cursor and refuses a made-up one', () => {
    const cursor = { day: '2026-12-10', after: { score: 0.1234, id: candidate().id } };
    expect(decodeFrameCursor(encodeFrameCursor(cursor))).toEqual(cursor);
    expect(decodeFrameCursor(encodeFrameCursor({ day: '2026-12-10' }))).toEqual({ day: '2026-12-10' });
    for (const bad of ['', 'nope', Buffer.from('["2026-12-10",1,"x"]').toString('base64url')]) {
      expect(() => decodeFrameCursor(bad)).toThrow(BadRequestException);
    }
  });

  it('reads sources', () => {
    const id = candidate().id;
    expect(parseFrameSources('')).toEqual({ highlights: true, memories: false, albumIds: [], personIds: [] });
    expect(parseFrameSources(`memories, album:${id},person:${id}`)).toEqual({
      highlights: false,
      memories: true,
      albumIds: [id],
      personIds: [id],
    });
    for (const bad of ['videos', 'album:1', `album:${id}:x`, 'highlights:1']) {
      expect(parseFrameSources(bad)).toBeUndefined();
    }
  });
});
