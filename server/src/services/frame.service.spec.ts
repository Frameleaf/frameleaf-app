import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { parseFrameSources } from 'src/dtos/frame.dto.js';
import {
  decodeFrameCursor,
  encodeFrameCursor,
  frameReason,
  frameScore,
  normalizePairCode,
  pickFramePage,
} from 'src/services/frame.service.js';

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
  isFavorite: false,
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

  it('shows the best photo of a ten-minute burst first, its other shots last, and spreads a day out', () => {
    const at = (time: string, score: number) => candidate({ localDateTime: new Date(time), score });
    const burst = [at('2024-06-10T12:00:00.000Z', 0.9), at('2024-06-10T12:05:00.000Z', 0.8)];
    const sameDay = [
      at('2024-06-10T13:00:00.000Z', 0.7),
      at('2024-06-10T14:00:00.000Z', 0.6),
      at('2024-06-10T15:00:00.000Z', 0.5),
    ];
    const other = at('2024-06-11T12:00:00.000Z', 0.1);
    const page = pickFramePage([...burst, ...sameDay, other], DAY);
    // the second shot of the burst waits for the end of the page; the other day goes between two of the same day
    expect(page.map(({ id }) => id)).toEqual([
      burst[0].id,
      other.id,
      sameDay[0].id,
      sameDay[1].id,
      sameDay[2].id,
      burst[1].id,
    ]);
  });

  it('never leaves out a photo, even when a whole page is one burst', () => {
    const shots = Array.from({ length: 50 }, (_, i) =>
      candidate({ localDateTime: new Date(Date.UTC(2024, 5, 10, 12, 0, i)), score: Math.random() }),
    );
    expect(new Set(pickFramePage(shots, DAY).map(({ id }) => id))).toEqual(new Set(shots.map(({ id }) => id)));
  });

  it('round-trips a cursor and refuses a made-up one', () => {
    const cursor = { phase: 'scored' as const, after: { score: 0.1234, id: candidate().id } };
    expect(decodeFrameCursor(encodeFrameCursor(cursor))).toEqual(cursor);
    expect(decodeFrameCursor(encodeFrameCursor({ phase: 'unscored' }))).toEqual({ phase: 'unscored' });
    for (const bad of [
      '',
      'nope',
      Buffer.from('["s",1,"x"]').toString('base64url'),
      Buffer.from('["x",null,null]').toString('base64url'),
    ]) {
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

describe('frame pairing and reasons (FL-858)', () => {
  const all = { highlights: true, memories: true, albumIds: [], personIds: [] };
  const albumsOnly = { highlights: false, memories: false, albumIds: [], personIds: [] };

  it('says why a photo was chosen', () => {
    expect(frameReason(candidate({ localDateTime: new Date('2023-12-11T12:00:00.000Z') }), DAY, all)).toBe(
      'On this day, 3 years ago',
    );
    expect(frameReason(candidate({ localDateTime: new Date('2025-12-09T12:00:00.000Z') }), DAY, all)).toBe(
      'On this day, 1 year ago',
    );
    expect(frameReason(candidate({ inMemory: true }), DAY, all)).toBe('From Memories');
    expect(frameReason(candidate(), DAY, all)).toBe('From Highlights');
    expect(frameReason(candidate(), DAY, albumsOnly)).toBeUndefined();
  });

  it('reads a code however it was typed', () => {
    expect(normalizePairCode(' k7m-2qx ')).toBe('K7M2QX');
  });
});
