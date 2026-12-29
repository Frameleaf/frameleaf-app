import { getAssetNote, updateAssetNote } from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';

/**
 * The owner's private note on an item (FL-2490). What was typed is held here, by item, until the server has it, so
 * going to another photo, page or look, or a save that fails, never loses it. After Locked closes it is held but
 * not shown: `readNote` answers only once the server lets the note be read again.
 */
const unsaved = new Map<string, string>();
const saving = new Map<string, Promise<boolean>>();
let watching = false;

export const readNote = async (id: string) => {
  await saving.get(id);
  const { note } = await getAssetNote({ id });
  return { text: unsaved.get(id) ?? note, isSaved: !unsaved.has(id) };
};

export const typeNote = (id: string, text: string) => {
  if (!watching) {
    watching = true;
    onLibraryAccessChange((change) => {
      if (change === 'account' || change === 'revoked') {
        unsaved.clear();
      }
    });
  }
  unsaved.set(id, text);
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
        await updateAssetNote({ id, assetNoteDto: { note } });
        if (unsaved.get(id) === note) {
          unsaved.delete(id);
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
