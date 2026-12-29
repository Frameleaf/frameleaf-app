import { getAssetNote, isHttpError, updateAssetNote } from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { authManager } from '$lib/managers/auth-manager.svelte';

/**
 * The owner's private note on an item (FL-2490). What was typed is held here, by item, until the server has it, so
 * going to another photo, page or look, or a save that fails, never loses it. After Locked closes it is held but
 * not shown: `readNote` answers only once the server lets the note be read again.
 */
const unsaved = new Map<string, string>();
/** The server's text that `unsaved` was typed over: a save is refused when the note is another by then. */
const based = new Map<string, string>();
/** Counts what was typed and saved, so a read that began before it is known to be old. */
const changes = new Map<string, number>();
const saving = new Map<string, Promise<boolean>>();
/** Tells the open field that another window's text was added to what is typed in it. */
const fields = new Map<string, (text: string, theirs: string) => void>();
let watching = false;

/** Browsers refuse a request that outlives its page above 64 KB. */
const KEEPALIVE_BYTES = 60_000;

const warnBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
const changed = (id: string) => changes.set(id, (changes.get(id) ?? 0) + 1);
const hold = (id: string, text: string) => {
  changed(id);
  unsaved.set(id, text);
  addEventListener('beforeunload', warnBeforeUnload);
};
const release = (id?: string) => {
  if (id === undefined) {
    unsaved.clear();
    based.clear();
  } else {
    unsaved.delete(id);
  }
  if (unsaved.size === 0) {
    removeEventListener('beforeunload', warnBeforeUnload);
  }
};

export const readNote = async (id: string) => {
  await saving.get(id);
  const began = changes.get(id);
  const { note: read } = await getAssetNote({ id });
  const note = changes.get(id) === began ? read : (based.get(id) ?? read);
  if (!unsaved.has(id)) {
    based.set(id, note);
  }
  return { text: unsaved.get(id) ?? note, isSaved: !unsaved.has(id) };
};

export const typeNote = (id: string, text: string) => {
  if (!watching) {
    watching = true;
    onLibraryAccessChange(
      (change) => {
        if (change === 'account' || change === 'revoked') {
          release();
        }
      },
      authManager.authenticated ? authManager.user.id : undefined,
    );
  }
  hold(id, text);
};

export const watchNote = (id: string, onMerged: (text: string, theirs: string) => void) => {
  fields.set(id, onMerged);
  return () => {
    if (fields.get(id) === onMerged) {
      fields.delete(id);
    }
  };
};

/** Both texts, as merging duplicates does it: what was typed, then what the other text has that it was not typed over. */
const both = (mine: string, theirs: string, from: string) => {
  const added = from && theirs.startsWith(`${from}\n\n`) ? theirs.slice(from.length + 2) : theirs;
  if (!added.trim() || `\n\n${mine}\n\n`.includes(`\n\n${added}\n\n`)) {
    return mine;
  }
  return mine.trim() ? `${mine}\n\n${added}` : added;
};

const send = async (id: string, note: string) => {
  const assetNoteUpdateDto = { note, from: based.get(id) };
  const keepalive = new Blob([JSON.stringify(assetNoteUpdateDto)]).size < KEEPALIVE_BYTES;
  await updateAssetNote({ id, assetNoteUpdateDto }, { keepalive });
};

/** Another window, or a merge of duplicates, changed the note: nothing of either text is lost. */
const merge = async (id: string) => {
  const { note: theirs } = await getAssetNote({ id });
  const mine = unsaved.get(id);
  if (mine === undefined) {
    return;
  }
  const text = both(mine, theirs, based.get(id) ?? '');
  based.set(id, theirs);
  hold(id, text);
  fields.get(id)?.(text, theirs);
};

/** Saves what was typed, one request at a time. False when the server does not have all of it. */
export const saveNote = (id: string): Promise<boolean> => {
  const running = saving.get(id);
  if (running) {
    return running;
  }
  if (!unsaved.has(id)) {
    return Promise.resolve(true);
  }
  const run = async () => {
    try {
      for (let note = unsaved.get(id); note !== undefined; note = unsaved.get(id)) {
        try {
          await send(id, note);
        } catch (error) {
          if (!isHttpError(error) || error.status !== 409) {
            throw error;
          }
          await merge(id);
          continue;
        }
        if (unsaved.has(id)) {
          // a note of nothing but spaces is no note
          based.set(id, note.trim() ? note : '');
          changed(id);
        }
        if (unsaved.get(id) === note) {
          release(id);
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      saving.delete(id);
    }
  };
  const promise = run();
  saving.set(id, promise);
  return promise;
};
