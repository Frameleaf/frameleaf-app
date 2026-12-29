import { setBoardsWords } from '$lib/frameleaf/collection-words';
import { look } from '$lib/frameleaf/look.svelte';
import { loadMessages } from '$lib/utils/i18n';

type Parts = typeof import('$lib/frameleaf/look2-boards');

/** What only 2.0's Boards draws (FL-2493), with its words: asked for when Boards or one of its menus opens. */
class Boards2 {
  #parts = $state.raw<Parts>();

  /** Undefined in the classic look, and until it has loaded: Boards then draws its classic self, which does it all. */
  get parts() {
    return look.isV2 ? this.#parts : undefined;
  }

  async load() {
    if (!look.isV2 || this.#parts) {
      return;
    }
    try {
      const [parts] = await Promise.all([import('$lib/frameleaf/look2-boards'), loadMessages('boards')]);
      this.#parts = parts;
      setBoardsWords((key) => this.parts?.wordOf(key));
    } catch {
      // Offline, or an update replaced the file: classic Boards stays, and the next page asks again.
    }
  }
}

export const boards2 = new Boards2();
