import { AssetTypeEnum, type TrashItemResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  allSelected,
  deleteConfirmationPhrase,
  errorStatus,
  isStaleReview,
  matchesDeleteConfirmation,
  mergeTrashPage,
  pruneSelection,
  remainingNames,
  toggleSelection,
  trashAgeDays,
  trashAgeLabel,
  trashGoingWithin,
  trashTimeLeft,
  trashKind,
  trashTypeFilter,
  withoutIds,
} from '$lib/frameleaf/trash';

describe('time left in the Trash (FL-519)', () => {
  const now = Date.parse('2026-10-23T12:00:00.000Z');

  it('counts whole days until it goes, and the day it goes', () => {
    expect(trashTimeLeft('2026-09-27T12:00:00.000Z', 30, now)).toEqual({
      daysLeft: 4,
      removedOn: new Date('2026-10-27T12:00:00.000Z'),
    });
    // deleted a moment ago, or late this evening: still all 30 days (FL-2128)
    const evening = new Date(2026, 9, 23, 23, 30).getTime();
    expect(trashTimeLeft(new Date(2026, 9, 23, 9).toISOString(), 30, evening)?.daysLeft).toBe(30);
    // the day the clocks change on counts once
    expect(trashTimeLeft(new Date(2026, 9, 1, 9).toISOString(), 60, new Date(2026, 9, 1, 10).getTime())?.daysLeft).toBe(
      60,
    );
    // overdue items go with the next tidy-up, never "-2 days"
    expect(trashTimeLeft('2026-09-01T00:00:00.000Z', 30, now)?.daysLeft).toBe(0);
    expect(trashTimeLeft(null, 30, now)).toBeNull();
  });

  it('narrows Show to the next week only for "Going in the next 7 days"', () => {
    expect(trashGoingWithin('soon')).toBe(7);
    expect(trashGoingWithin('all')).toBeUndefined();
    expect(trashTypeFilter('soon')).toBeUndefined();
  });
});

const item = (id: string, overrides: Partial<TrashItemResponseDto> = {}): TrashItemResponseDto => ({
  id,
  originalFileName: `${id}.jpg`,
  type: AssetTypeEnum.Image,
  fileSizeInByte: 1024,
  trashedAt: '2026-09-20T10:00:00.000Z',
  isLocked: false,
  isOffline: false,
  ...overrides,
});

describe('what an item in the Trash is (FL-2128)', () => {
  it('names fonts, design files and RAW, which the server keeps as images', () => {
    const kind = (originalFileName: string, type = AssetTypeEnum.Image) => trashKind({ originalFileName, type });
    expect(kind('lake.jpg')).toEqual({ key: 'frameleaf_trash_kind_photo' });
    expect(kind('lake.mov', AssetTypeEnum.Video)).toEqual({ key: 'frameleaf_trash_kind_video' });
    expect(kind('voice-memo.m4a', AssetTypeEnum.Audio)).toEqual({ key: 'frameleaf_trash_media_audio' });
    expect(kind('notes.pdf', AssetTypeEnum.Other)).toEqual({
      key: 'frameleaf_trash_kind_file',
      values: { format: 'PDF' },
    });
    expect(kind('README', AssetTypeEnum.Other)).toEqual({ key: 'other' });
    expect(kind('Lodge Serif.otf')).toEqual({ key: 'frameleaf_boards_font' });
    expect(kind('poster.fig')).toEqual({ key: 'frameleaf_trash_kind_file', values: { format: 'FIG' } });
    expect(kind('DSC_1.NEF')).toEqual({ key: 'frameleaf_trash_kind_file', values: { format: 'NEF' } });
  });
});

const now = Date.parse('2026-09-23T12:00:00.000Z');

describe('trash (FL-47)', () => {
  describe('permanent deletion confirmation', () => {
    it('should ask for DELETE and the count, as the template does', () => {
      expect(deleteConfirmationPhrase(12)).toBe('DELETE 12');
      expect(matchesDeleteConfirmation({ count: 12 }, 'DELETE 12')).toBe(true);
      expect(matchesDeleteConfirmation({ count: 12 }, '  DELETE 12 ')).toBe(true);
      expect(matchesDeleteConfirmation({ count: 12 }, 'DELETE 11')).toBe(false);
      expect(matchesDeleteConfirmation({ count: 12 }, 'delete 12')).toBe(false);
    });
  });

  describe('age', () => {
    it('should count whole days in the trash', () => {
      expect(trashAgeDays('2026-09-20T10:00:00.000Z', now)).toBe(3);
      expect(trashAgeDays('2026-09-23T11:00:00.000Z', now)).toBe(0);
    });

    it('should not invent an age for a missing, unreadable or future date', () => {
      expect(trashAgeDays(null, now)).toBeNull();
      expect(trashAgeDays('yesterday', now)).toBeNull();
      expect(trashAgeDays('2026-09-24T00:00:00.000Z', now)).toBeNull();
    });

    it('should label today, days ago and unknown dates', () => {
      expect(trashAgeLabel('2026-09-23T11:00:00.000Z', now)).toEqual({ key: 'frameleaf_trash_age_today', values: {} });
      expect(trashAgeLabel('2026-09-22T11:00:00.000Z', now)).toEqual({
        key: 'frameleaf_trash_age_days',
        values: { count: 1 },
      });
      expect(trashAgeLabel(null, now)).toEqual({ key: 'frameleaf_trash_age_unknown', values: {} });
    });
  });

  describe('filters', () => {
    it('should map the media filter to the server type', () => {
      expect(trashTypeFilter('all')).toBeUndefined();
      expect(trashTypeFilter('image')).toBe(AssetTypeEnum.Image);
      expect(trashTypeFilter('video')).toBe(AssetTypeEnum.Video);
      // FL-2236: fonts (OTHER) and audio have a filter of their own
      expect(trashTypeFilter('audio')).toBe(AssetTypeEnum.Audio);
      expect(trashTypeFilter('other')).toBe(AssetTypeEnum.Other);
    });
  });

  describe('selection', () => {
    it('should keep only ids still on the page', () => {
      expect(pruneSelection(['a', 'b', 'c'], [item('c'), item('a')])).toEqual(['a', 'c']);
    });

    it('should toggle one id', () => {
      expect(toggleSelection(['a'], 'b')).toEqual(['a', 'b']);
      expect(toggleSelection(['a', 'b'], 'a')).toEqual(['b']);
    });

    it('should report every row chosen, and nothing for an empty page', () => {
      expect(allSelected(['a', 'b'], [item('a'), item('b')])).toBe(true);
      expect(allSelected(['a'], [item('a'), item('b')])).toBe(false);
      expect(allSelected([], [])).toBe(false);
    });
  });

  describe('pages', () => {
    it.each([true, false])('keeps the first occurrence of a repeated incoming row (replace=%s)', (replace) => {
      const shown = [item('a')];
      const page = [item('b', { originalFileName: 'first.jpg' }), item('b', { originalFileName: 'duplicate.jpg' })];
      expect(mergeTrashPage(shown, page, replace)).toEqual(replace ? [page[0]] : [shown[0], page[0]]);
      expect(shown).toHaveLength(1);
      expect(page).toHaveLength(2);
    });

    it('should replace the list on a first page and append later pages without repeats', () => {
      const shown = [item('a'), item('b')];
      expect(mergeTrashPage(shown, [item('c')], true).map(({ id }) => id)).toEqual(['c']);
      expect(mergeTrashPage(shown, [item('b'), item('c')], false).map(({ id }) => id)).toEqual(['a', 'b', 'c']);
    });

    it('should drop rows that left the trash', () => {
      expect(withoutIds([item('a'), item('b')], ['a']).map(({ id }) => id)).toEqual(['b']);
      expect(withoutIds([item('a')], [])).toHaveLength(1);
    });
  });

  describe('review', () => {
    it('should say how many names are not listed', () => {
      expect(remainingNames({ names: ['a', 'b'], count: 10 })).toBe(8);
      expect(remainingNames({ names: ['a', 'b'], count: 2 })).toBeNull();
    });

    it('should recognise a review that went stale', () => {
      expect(isStaleReview({ status: 409 })).toBe(true);
      expect(isStaleReview({ status: 400 })).toBe(false);
      expect(isStaleReview(new Error('offline'))).toBe(false);
      expect(errorStatus('nope')).toBeUndefined();
    });
  });
});
