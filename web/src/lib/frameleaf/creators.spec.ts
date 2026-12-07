import { MediaSubscriptionState, type MediaCreatorItemResponse, type MediaCreatorResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  chapterAt,
  clock,
  creatorsHref,
  creatorStatus,
  canWatch,
  creatorSection,
  findSaid,
  groupPosts,
  groupThreads,
  mixesKinds,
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

describe('a creator page that reads like its platform (FL-1966)', () => {
  it('opens a channel on Home and keeps an opened list in the address', () => {
    expect(creatorSection('youtube', null)).toBe('home');
    expect(creatorSection('x', null)).toBe('posts');
    const href = creatorsHref({ creator: 'c', section: 'playlists', list: 'PL1' });
    expect(href).toBe('/pro?area=creators&creator=c&section=playlists&list=PL1');
    expect(readCreatorsLocation(new URL(href, 'http://x')).list).toBe('PL1');
  });

  it('shows the kind chips only where a tab holds both, and watching filters only where there is something to watch', () => {
    expect(mixesKinds('x', 'posts')).toBe(true);
    expect(mixesKinds('x', 'videos')).toBe(false);
    expect(mixesKinds('youtube', 'videos')).toBe(false);
    expect(mixesKinds('pinterest', 'pins')).toBe(false);
    expect(canWatch('videos')).toBe(true);
    expect(canWatch('pins')).toBe(false);
  });

  it('keeps a thread together under its first post, follow-ups oldest first', () => {
    const post = (postId: string, threadId: string | null, publishedAt: string) =>
      ({ assetId: postId, postId, threadId, publishedAt, savedAt: publishedAt }) as MediaCreatorItemResponse;
    const threads = groupThreads(
      groupPosts([
        post('5', null, '2026-05'),
        post('3', '1', '2026-03'),
        post('2', '1', '2026-02'),
        post('1', '1', '2026-01'),
      ]),
    );
    expect(threads.map(({ head, rest }) => [head.id, ...rest.map(({ id }) => id)])).toEqual([['5'], ['1', '2', '3']]);
  });
});
