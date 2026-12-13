import type { AssistantActionResponseDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import en from '../../../../i18n/en.json';
import {
  actionText,
  changeLines,
  historyState,
  isHistoryRow,
  isKnownAction,
  leftOutCount,
  unchangedKey,
  undoSkippedCount,
} from './assistant-actions';

const action = (overrides: Partial<AssistantActionResponseDto> = {}) =>
  ({
    id: 'a1',
    kind: 'create_album',
    status: 'proposed',
    total: 14,
    albumName: 'Lake 2026',
    tags: [],
    bursts: null,
    skipped: [],
    appliedAt: null,
    canUndo: false,
    undo: null,
    ...overrides,
  }) as AssistantActionResponseDto;

const KINDS = [
  'create_album',
  'add_to_album',
  'tag',
  'favourite',
  'cull',
  'move_to_locked',
  'share_with',
  'make_movie',
];

describe('assistant actions (FL-986)', () => {
  it('has a heading, a result and a past sentence in the catalogue for every change', () => {
    for (const kind of KINDS) {
      for (const phrase of ['title', 'done', 'past'] as const) {
        expect(en).toHaveProperty(actionText(action({ kind }), phrase).key);
      }
      for (const line of changeLines(action({ kind }))) {
        expect(en).toHaveProperty(line.key);
      }
    }
  });

  it('words a change from what the server answered', () => {
    expect(actionText(action(), 'title')).toEqual({
      key: 'frameleaf_assistant_action_title_create_album',
      values: { count: 14, name: 'Lake 2026', tags: '', bursts: 0 },
    });
    expect(actionText(action({ kind: 'share_with', sharedWith: 'Jamie', albumName: null }), 'done').values.name).toBe(
      'Jamie',
    );
    expect(actionText(action({ kind: 'tag', tags: ['receipts', 'taxes'] }), 'past').values.tags).toBe(
      'receipts, taxes',
    );
  });

  it('lists the three album lines of the mock, and promises only no deletion for a cull or Locked', () => {
    expect(changeLines(action()).map(({ key }) => key)).toEqual([
      'frameleaf_assistant_action_line_album_new',
      'frameleaf_assistant_action_line_album_add',
      'frameleaf_assistant_action_line_album_private',
    ]);
    expect(changeLines(action({ kind: 'favourite' }))).toEqual([]);
    expect(unchangedKey(action())).toBe('frameleaf_assistant_action_unchanged');
    expect(unchangedKey(action({ kind: 'cull' }))).toBe('frameleaf_assistant_action_not_deleted');
    expect(unchangedKey(action({ kind: 'move_to_locked' }))).toBe('frameleaf_assistant_action_not_deleted');
  });

  it('counts what is left out, but not the frames a cull keeps', () => {
    const skipped = [
      { reason: 'locked', count: 2, sampleAssetIds: [] },
      { reason: 'already_done', count: 3, sampleAssetIds: [] },
      { reason: 'kept', count: 5, sampleAssetIds: [] },
      { reason: 'not_scored', count: 4, sampleAssetIds: [] },
      { reason: 'not_in_burst', count: 1, sampleAssetIds: [] },
    ];
    expect(leftOutCount(action({ skipped }))).toBe(10);
  });

  it('shows only confirmed changes in history, each undoable, undone or past its 30 days', () => {
    expect(isHistoryRow(action())).toBe(false);
    expect(isHistoryRow(action({ appliedAt: '2026-12-01T10:00:00.000Z' }))).toBe(true);
    expect(isHistoryRow(action({ appliedAt: '2026-12-01T10:00:00.000Z', kind: 'something_new' }))).toBe(false);
    expect(isKnownAction({ kind: 'cull' })).toBe(true);
    expect(historyState({ status: 'applied', canUndo: true })).toBe('undoable');
    expect(historyState({ status: 'undone', canUndo: false })).toBe('undone');
    expect(historyState({ status: 'expired', canUndo: false })).toBe('expired');
  });

  it('counts what an undo left alone', () => {
    const undo = {
      restored: 12,
      skipped: [{ reason: 'changed_since', count: 2, sampleAssetIds: [] }],
    } as unknown as AssistantActionResponseDto['undo'];
    expect(undoSkippedCount(action({ undo }))).toBe(2);
    expect(undoSkippedCount(action())).toBe(0);
  });
});
