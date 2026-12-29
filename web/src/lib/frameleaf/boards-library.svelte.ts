import {
  AlbumUserRole,
  getBoardsLibrary,
  getPartners,
  LibraryViewScope,
  PartnerDirection,
  updateBoardsLibrary,
  type BoardsLibraryResponseDto,
  type BoardsLibraryUpdateDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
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
  #failed = $state(false);
  /** Somebody else can look into this library, so what shows there is not only the person's own business. */
  partners = $state(false);
  /** Every read and every choice takes the next number: an answer older than the newest choice is dropped. */
  #version = 0;
  /** The newest choice sent, for an Undo pressed while it is on its way. */
  #last: Promise<BoardsLibraryResponseDto | undefined> = Promise.resolve(undefined);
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
    this.#failed = false;
    this.partners = false;
  }

  /** The choices are known and none is being saved. */
  get ready() {
    return !!this.#answer && !this.#saving;
  }

  /** The choices could not be read, so nobody knows what shows: ask again with `refresh`. */
  get unread() {
    return !this.#answer && this.#failed;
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
    this.#failed = !answer;
    clearTimeout(this.#timer);
    if (answer?.updating) {
      this.#timer = setTimeout(() => void this.refresh(), LIBRARY_POLL_MS);
    }
  }

  async #save(choice: BoardsLibraryUpdateDto): Promise<BoardsLibraryResponseDto | undefined> {
    const version = ++this.#version;
    this.#saving = true;
    try {
      const answer = await updateBoardsLibrary({ boardsLibraryUpdateDto: choice });
      if (version === this.#version) {
        this.#take(answer);
        return answer;
      }
    } catch (error) {
      if (version === this.#version) {
        handleError(error, get(t)('frameleaf_boards2_library_failed'));
      }
    } finally {
      if (version === this.#version) {
        this.#saving = false;
        // A choice that did not go through may still have changed something: ask what is true.
        void this.refresh();
      }
    }
  }

  /** The server puts back what was there, with what was taken out or put in by hand. */
  async #undo(target: BoardsTarget, shown: boolean, changedAt: string | undefined) {
    await this.#last;
    // Changed again since: that later choice stands.
    if (this.shown(target) !== shown) {
      return;
    }
    const answer = await (this.#last = this.#save({ ...target, shown: !shown, undo: changedAt }));
    // The server leaves it when something in or around it was chosen since: say so, as it may still be shown to others.
    if (answer && this.shown(target, answer) === shown) {
      toastManager.warning(get(t)('frameleaf_boards2_library_undo_late'));
    }
  }

  async show(target: BoardsTarget, shown: boolean, name: string) {
    if (!this.ready) {
      return;
    }
    const answer = await (this.#last = this.#save({ ...target, shown }));
    if (!answer) {
      return;
    }
    const say = get(t);
    const said =
      'allCreators' in target
        ? say(shown ? 'frameleaf_boards2_every_shown' : 'frameleaf_boards2_every_hidden')
        : say(shown ? 'frameleaf_boards2_library_shown' : 'frameleaf_boards2_library_hidden', { values: { name } });
    toastUndo(shown && this.partners ? `${said} ${say('frameleaf_boards2_library_partners')}` : said, () => {
      void this.#undo(target, shown, answer.changedAt);
    });
  }
}

export const boardsLibrary = new BoardsLibrary();
