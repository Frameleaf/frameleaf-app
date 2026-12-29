import {
  AlbumUserRole,
  getBoardsLibrary,
  getPartners,
  LibraryViewScope,
  PartnerDirection,
  updateBoardsLibrary,
  type BoardsLibraryResponseDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

export type BoardsTarget = { collectionId: string } | { creatorId: string } | { allCreators: true };

/** How often the page asks whether a large collection is done. */
export const LIBRARY_POLL_MS = 4000;

/**
 * Which collections and creators show their photos and videos in the Library too (FL-2493). The server holds the
 * choices and does the work; this keeps its last answer for the menus, the switches and the note on the page.
 */
class BoardsLibrary {
  #answer = $state.raw<BoardsLibraryResponseDto>();
  #saving = $state(false);
  /** Somebody else can look into this library, so what shows there is not only the person's own business. */
  partners = $state(false);
  /** Every read and every choice takes the next number: an answer older than the newest choice is dropped. */
  #version = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    onLibraryAccessChange(() => {
      const known = !!this.#answer;
      this.reset();
      if (known) {
        void this.refresh();
      }
    });
  }

  reset() {
    this.#version++;
    clearTimeout(this.#timer);
    this.#answer = undefined;
    this.#saving = false;
    this.partners = false;
  }

  /** The choices are known and none is being saved. */
  get ready() {
    return !!this.#answer && !this.#saving;
  }

  get updating() {
    return !!this.#answer?.updating;
  }

  #records = $derived(
    new Map((railSession.albums[LibraryViewScope.Design]?.records ?? []).map((album) => [album.id, album])),
  );

  /** The collection and those it is in, the nearest first, as far as they are the person's own. */
  #path(id: string) {
    const path = [id];
    for (;;) {
      const parent = this.#records.get(path.at(-1)!)?.parentId;
      if (!parent || path.includes(parent) || this.#records.get(parent)?.role !== AlbumUserRole.Owner) {
        return path;
      }
      path.push(parent);
    }
  }

  /** Whether it shows in the Library: its own choice, or else the one for what it is in. */
  shown(target: BoardsTarget, answer = this.#answer): boolean {
    if (!answer) {
      return false;
    }
    if ('collectionId' in target) {
      const chosen = new Map(answer.collections.map(({ id, shown }) => [id, shown]));
      return (
        this.#path(target.collectionId)
          .map((id) => chosen.get(id))
          .find((shown) => shown !== undefined) ?? false
      );
    }
    return 'creatorId' in target
      ? (answer.creators.find(({ id }) => id === target.creatorId)?.shown ?? answer.allCreators)
      : answer.allCreators;
  }

  /** Read again; what is shown stays when that fails, and a menu without an answer leaves its choice off. */
  async refresh() {
    if (this.#saving || !authManager.authenticated) {
      return;
    }
    const version = ++this.#version;
    const [answer, partners] = await Promise.all([
      getBoardsLibrary().catch(() => {}),
      getPartners({ direction: PartnerDirection.SharedBy }).catch(() => {}),
    ]);
    if (version !== this.#version) {
      return;
    }
    if (partners) {
      this.partners = partners.length > 0;
    }
    this.#take(answer ?? this.#answer);
  }

  #take(answer: BoardsLibraryResponseDto | undefined) {
    this.#answer = answer;
    clearTimeout(this.#timer);
    if (answer?.updating) {
      this.#timer = setTimeout(() => void this.refresh(), LIBRARY_POLL_MS);
    }
  }

  async #save(choices: () => Iterable<BoardsTarget & { shown: boolean }>) {
    const version = ++this.#version;
    this.#saving = true;
    try {
      for (const choice of choices()) {
        const answer = await updateBoardsLibrary({ boardsLibraryUpdateDto: choice });
        if (version !== this.#version) {
          return false;
        }
        this.#take(answer);
      }
      return true;
    } catch (error) {
      if (version === this.#version) {
        handleError(error, get(t)('frameleaf_boards2_library_failed'));
      }
      return false;
    } finally {
      if (version === this.#version) {
        this.#saving = false;
        // A choice that did not go through may still have changed something: ask what is true.
        void this.refresh();
      }
    }
  }

  async show(target: BoardsTarget, shown: boolean, name: string) {
    const before = this.#answer;
    if (!before || this.#saving || !(await this.#save(() => [{ ...target, shown }]))) {
      return;
    }
    const say = get(t);
    const said = say(shown ? 'frameleaf_boards2_library_shown' : 'frameleaf_boards2_library_hidden', {
      values: { name },
    });
    toastUndo(shown && this.partners ? `${said} ${say('frameleaf_boards2_library_partners')}` : said, () =>
      this.#undo(target, shown, before),
    );
  }

  /** Takes the choice back, and puts back the choices inside it that it covered. */
  async #undo(target: BoardsTarget, shown: boolean, before: BoardsLibraryResponseDto) {
    if (this.#saving || this.shown(target) !== shown) {
      // Changed again since: that later choice stands.
      return;
    }
    const inside: (BoardsTarget & { shown: boolean })[] =
      'collectionId' in target
        ? before.collections
            .filter(({ id }) => id !== target.collectionId && this.#path(id).includes(target.collectionId))
            // From the outside in: a choice for a collection covers those inside it.
            .sort((a, b) => this.#path(a.id).length - this.#path(b.id).length)
            .map(({ id, shown }) => ({ collectionId: id, shown }))
        : 'allCreators' in target
          ? before.creators.map(({ id, shown }) => ({ creatorId: id, shown }))
          : [];
    const isDifferent = (choice: BoardsTarget & { shown: boolean }) => this.shown(choice) !== choice.shown;
    await this.#save(function* () {
      yield { ...target, shown: !shown };
      for (const choice of inside) {
        if (isDifferent(choice)) {
          yield choice;
        }
      }
    });
  }
}

export const boardsLibrary = new BoardsLibrary();
