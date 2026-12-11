import type { AssistantActionResponseDto } from '@frameleaf/sdk';
import {
  mdiAccountMultipleOutline,
  mdiArchiveArrowDownOutline,
  mdiFilmstrip,
  mdiImageAlbum,
  mdiLockOutline,
  mdiPlusBoxMultipleOutline,
  mdiTagPlusOutline,
} from '@mdi/js';

/**
 * FL-986: how an assistant change reads on its cards, after the approved prototype `assistant.mjs`
 * `PROPOSAL` and `HISTORY` (FL-799). Everything here is worded from what the server answered for the
 * change; nothing is guessed.
 */

/** Undo lasts this many days (the server's `ASSISTANT_ACTION_UNDO_DAYS`). */
export const ASSISTANT_UNDO_DAYS = 30;

/** At most this many thumbnails on a proposal; the rest is a "+N" tile, as the mock draws it. */
export const PROPOSAL_STRIP = 6;

const KINDS = [
  'create_album',
  'add_to_album',
  'tag',
  'favourite',
  'cull',
  'move_to_locked',
  'share_with',
  'make_movie',
] as const;
export type AssistantActionKind = (typeof KINDS)[number];

/** A change this page can word; a kind a newer server adds is not shown as a card. */
export const isKnownAction = (action: Pick<AssistantActionResponseDto, 'kind'>): boolean =>
  (KINDS as readonly string[]).includes(action.kind);

/** `proposal`: what will be done. `done`: the result card. `past`: the toast and the history row. */
export type ActionPhrase = 'title' | 'done' | 'past';
type ActionValues = { count: number; name: string; tags: string; bursts: number };
export type ActionText = {
  key: `frameleaf_assistant_action_${ActionPhrase}_${AssistantActionKind}`;
  values: ActionValues;
};
type LineName = 'album_new' | 'album_add' | 'album_private' | 'tag' | 'cull' | 'locked' | 'share' | 'movie';
export type ActionLine = { icon: string; key: `frameleaf_assistant_action_line_${LineName}`; values: ActionValues };

const values = (action: AssistantActionResponseDto): ActionValues => ({
  count: action.total,
  name: (action.kind === 'share_with' ? action.sharedWith : action.albumName) ?? '',
  tags: action.tags.join(', '),
  bursts: action.bursts ?? 0,
});

export const actionText = (action: AssistantActionResponseDto, phrase: ActionPhrase): ActionText => ({
  key: `frameleaf_assistant_action_${phrase}_${action.kind as AssistantActionKind}`,
  values: values(action),
});

/** Reasons that mean an item the person asked about is not part of the change. */
const LEFT_OUT = new Set(['locked', 'not_found', 'already_done', 'too_many', 'not_scored', 'not_in_burst']);

/** How many of the items asked about the change leaves out. A cull's kept frames are not left out. */
export const leftOutCount = (action: Pick<AssistantActionResponseDto, 'skipped'>) =>
  action.skipped.filter(({ reason }) => LEFT_OUT.has(reason)).reduce((sum, { count }) => sum + count, 0);

/** The lines under a proposal's heading: what changes, in the mock's icon-and-sentence form. */
export const changeLines = (action: AssistantActionResponseDto): ActionLine[] => {
  const v = values(action);
  const line = (icon: string, name: LineName): ActionLine => ({
    icon,
    key: `frameleaf_assistant_action_line_${name}`,
    values: v,
  });
  switch (action.kind as AssistantActionKind) {
    case 'create_album': {
      return [
        line(mdiImageAlbum, 'album_new'),
        line(mdiPlusBoxMultipleOutline, 'album_add'),
        line(mdiAccountMultipleOutline, 'album_private'),
      ];
    }
    case 'tag': {
      return [line(mdiTagPlusOutline, 'tag')];
    }
    case 'cull': {
      return [line(mdiArchiveArrowDownOutline, 'cull')];
    }
    case 'move_to_locked': {
      return [line(mdiLockOutline, 'locked')];
    }
    case 'share_with': {
      return [line(mdiAccountMultipleOutline, 'share')];
    }
    case 'make_movie': {
      return [line(mdiFilmstrip, 'movie')];
    }
    default: {
      return [];
    }
  }
};

/** The quiet last line of a proposal. A cull archives and Locked hides, so those only promise no deletion. */
export const unchangedKey = (action: Pick<AssistantActionResponseDto, 'kind'>) =>
  action.kind === 'cull' || action.kind === 'move_to_locked'
    ? 'frameleaf_assistant_action_not_deleted'
    : 'frameleaf_assistant_action_unchanged';

/** A row of Assistant history: still undoable, already undone, or past its 30 days. */
export type HistoryState = 'undoable' | 'undone' | 'expired';
export const historyState = (action: Pick<AssistantActionResponseDto, 'status' | 'canUndo'>): HistoryState =>
  action.status === 'undone' ? 'undone' : action.canUndo ? 'undoable' : 'expired';

/** History lists changes that were made; a proposal nobody confirmed changed nothing and is not one. */
export const isHistoryRow = (action: AssistantActionResponseDto) => action.appliedAt !== null && isKnownAction(action);

/** How many items an undo left as they are, whatever the reason. */
export const undoSkippedCount = (action: Pick<AssistantActionResponseDto, 'undo'>) =>
  (action.undo?.skipped ?? []).reduce((sum, { count }) => sum + count, 0);
