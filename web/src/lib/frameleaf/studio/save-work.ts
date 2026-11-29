/**
 * Saving the person's work before something that needs it stored: leaving Studio, a preview, a bundle
 * or a video export. The session reports a failed save in its state rather than by throwing, so the
 * answer comes from what is still unsaved afterwards.
 */
import type { Translations } from 'svelte-i18n';
import type { StudioProjectSession, StudioProjectSessionState, StudioProjectStatus } from './project-session';

/** The longest one request to save keeps the person waiting; the save itself carries on after it. */
export const STUDIO_SAVE_WAIT_MS = 30_000;
/** The part of that wait the editor may take to hand over its newest edit, thumbnail included. */
export const STUDIO_STAGE_WAIT_MS = 15_000;
/** The pause before another round, while there is newer work to save. */
const SAVE_ROUND_MS = 250;

export interface StudioWorkToSave {
  session: Pick<StudioProjectSession, 'state' | 'flush'>;
  /** The editor has work it has not staged with the session yet. */
  dirty?: () => boolean;
  /** Resolves true once the editor has staged everything, false when it did not in time. */
  editorStaged?: (waitMs: number) => Promise<boolean>;
  waitMs?: number;
}

const READ_ONLY = new Set<StudioProjectStatus>(['idle', 'loading', 'review', 'conflict', 'lease-lost', 'forbidden']);
const canWrite = ({ project, status }: StudioProjectSessionState) => project.hasLease && !READ_ONLY.has(status);

const finishes = async (work: Promise<void>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true).catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** True only when everything, up to the newest edit, is stored. Nothing is ever discarded here. */
export const saveStudioWork = async ({
  session,
  dirty = () => false,
  editorStaged = () => Promise.resolve(true),
  waitMs = STUDIO_SAVE_WAIT_MS,
}: StudioWorkToSave): Promise<boolean> => {
  const unsaved = () => dirty() || session.state.hasDraft;
  const deadline = Date.now() + waitMs;
  const left = () => Math.max(0, deadline - Date.now());
  let again = true;
  while (unsaved()) {
    if (!canWrite(session.state)) {
      return false;
    }
    const staged = await editorStaged(Math.min(STUDIO_STAGE_WAIT_MS, left()));
    // A draft the session already holds is stored even when the editor has not handed over the rest.
    if (
      !canWrite(session.state) ||
      !(await finishes(session.flush(), left())) ||
      !canWrite(session.state) ||
      left() === 0
    ) {
      return false;
    }
    if (!staged) {
      return !unsaved();
    }
    const { hasDraft, status, error } = session.state;
    if (hasDraft) {
      if (status !== 'dirty' && status !== 'saving') {
        return false;
      }
      // After an error the draft may already be due to go again in another form: once more, no more.
      if (error && !again) {
        return false;
      }
      again &&= !error;
    }
    if (unsaved()) {
      // Edits made meanwhile, or a save of the editor's own still under way.
      await pause(Math.min(SAVE_ROUND_MS, left()));
    }
  }
  return true;
};

/** Why the work is still unsaved, in the words the save banner uses. */
export const studioUnsavedKey = (status: StudioProjectStatus): Translations => {
  switch (status) {
    case 'conflict': {
      return 'frameleaf_studio_conflict_body';
    }
    case 'lease-lost': {
      return 'frameleaf_studio_lease_lost_body';
    }
    case 'offline': {
      return 'frameleaf_studio_offline_saving';
    }
    // Final until the person changes something: not being tried again on its own.
    case 'error': {
      return 'frameleaf_studio_save_refused';
    }
    case 'review': {
      return 'frameleaf_locked_rules_save_failed';
    }
    // Everything the session holds is stored; the editor has not handed over its newest edit.
    case 'saved': {
      return 'frameleaf_studio_save_not_ready';
    }
    default: {
      return 'frameleaf_studio_save_failed';
    }
  }
};
