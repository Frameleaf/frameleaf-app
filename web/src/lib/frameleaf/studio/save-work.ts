/**
 * Saving the person's work before something that needs it stored: leaving Studio, a preview, a bundle
 * or a video export. The session reports a failed save in its state rather than by throwing, so the
 * answer comes from what is still unsaved afterwards.
 */
import type { Translations } from 'svelte-i18n';
import type { StudioProjectSession, StudioProjectSessionState, StudioProjectStatus } from './project-session';

/** The longest one request to save keeps the person waiting; the save itself carries on after it. */
export const STUDIO_SAVE_WAIT_MS = 30_000;
/** Edits made while a save is under way get a save of their own, at most this often. */
const SAVE_ROUNDS = 5;

export interface StudioWorkToSave {
  session: Pick<StudioProjectSession, 'state' | 'flush'>;
  /** The editor has work it has not staged with the session yet. */
  dirty?: () => boolean;
  /** Resolves true once the editor has staged everything, false when it did not in time. */
  editorStaged?: () => Promise<boolean>;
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

/** True only when everything, up to the newest edit, is stored. Nothing is ever discarded here. */
export const saveStudioWork = async ({
  session,
  dirty = () => false,
  editorStaged = () => Promise.resolve(true),
  waitMs = STUDIO_SAVE_WAIT_MS,
}: StudioWorkToSave): Promise<boolean> => {
  const unsaved = () => dirty() || session.state.hasDraft;
  const deadline = Date.now() + waitMs;
  for (let round = 0; unsaved() && round < SAVE_ROUNDS; round++) {
    if (!canWrite(session.state) || !(await editorStaged()) || !canWrite(session.state)) {
      return false;
    }
    if (!(await finishes(session.flush(), deadline - Date.now())) || !canWrite(session.state)) {
      return false;
    }
    const { hasDraft, status, error } = session.state;
    // A draft without an error was staged during the save; it goes in the next round.
    if (hasDraft && (error || (status !== 'dirty' && status !== 'saving'))) {
      return false;
    }
  }
  return !unsaved();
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
    case 'error':
    case 'review': {
      return 'frameleaf_locked_rules_save_failed';
    }
    default: {
      return 'frameleaf_studio_save_failed';
    }
  }
};
