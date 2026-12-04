import { MediaSubscriptionState, type MediaCreatorResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  chapterAt,
  clock,
  creatorsHref,
  creatorStatus,
  findSaid,
  readCreatorsLocation,
  saidLines,
} from '$lib/frameleaf/creators';

const creator = (error: string | null) =>
  ({ following: true, subscription: { status: MediaSubscriptionState.Attention, error } }) as MediaCreatorResponseDto;

describe('creatorStatus', () => {
  it('says what stopped a subscription instead of always asking to sign in again', () => {
    expect(creatorStatus(creator('Refresh site access before continuing'))).toEqual({
      key: 'frameleaf_creators_state_attention_reason',
      values: { reason: 'Refresh site access before continuing' },
    });
    expect(creatorStatus(creator(null))).toEqual({ key: 'frameleaf_creators_state_attention' });
  });
});

describe('watching a saved video (FL-1900)', () => {
  it('keeps the watch view in the address, only for an item on a creator page', () => {
    const href = creatorsHref({ creator: 'c', item: 'a', watch: true });
    expect(href).toBe('/pro?area=creators&creator=c&item=a&watch=1');
    expect(readCreatorsLocation(new URL(href, 'http://x')).watch).toBe(true);
    expect(readCreatorsLocation(new URL('/pro?area=creators&creator=c&watch=1', 'http://x')).watch).toBe(false);
  });

  it('finds the chapter playing and reads clock times', () => {
    const chapters = [
      { startMs: 0, title: 'Layout' },
      { startMs: 190_000, title: 'First bent' },
    ];
    expect(chapterAt(chapters, 189_999)?.title).toBe('Layout');
    expect(chapterAt(chapters, 190_000)?.title).toBe('First bent');
    expect(chapterAt([], 5)).toBeUndefined();
    expect(clock(0)).toBe('0:00');
    expect(clock(3735)).toBe('1:02:15');
  });

  it('says each rolled-up caption line once and finds words with accents ignored', () => {
    const lines = saidLines([
      { startTime: 1, text: 'Morning. Today is\nframe day' },
      { startTime: 3, text: 'frame day\nand we have a  crane' },
      { startTime: 6, text: 'Café   break' },
    ]);
    expect(lines).toEqual([
      { startMs: 1000, text: 'Morning. Today is' },
      { startMs: 1000, text: 'frame day' },
      { startMs: 3000, text: 'and we have a crane' },
      { startMs: 6000, text: 'Café break' },
    ]);
    expect(findSaid(lines, ' FRAME ').map(({ text }) => text)).toEqual(['frame day']);
    expect(findSaid(lines, 'cafe')).toHaveLength(1);
    expect(findSaid(lines, '')).toHaveLength(4);
  });
});
