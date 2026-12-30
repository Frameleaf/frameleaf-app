import { getContext, hasContext, setContext, type Snippet } from 'svelte';

/** What a page asks of the shell around it; read live, so a page can change its mind. */
export interface ShellPage {
  readonly hideNavbar: boolean;
  /** Show the library rail (Studio has none). */
  readonly rail: boolean;
  /** The page has a phone menu of its own (Clients in 2.0): ☰ opens that one, so the library rail stays away. */
  readonly ownMenu?: boolean;
  readonly onUploadClick: () => void;
  /** Extra content inside the library rail, below the navigation. */
  readonly railExtra?: Snippet;
}

/**
 * FL-1796: the pages that are drawing inside the shell right now. The newest decides what the shell
 * shows; with none, the shell draws nothing around the page (the viewer, a page with its own frame).
 * During a page change the old page leaves and the new one arrives in the same update, so the top
 * bar and the rail stay mounted.
 */
export class UserShellPages {
  // The list is plain and a counter announces its changes: a page leaves in a teardown, where Svelte
  // answers a state read with the value from before the update, so a list kept in state would be
  // filtered from a stale copy and lose the page that had just arrived.
  #pages: ShellPage[] = [];
  #changes = 0;
  #changed = $state(0);

  get current(): ShellPage | undefined {
    void this.#changed;
    return this.#pages.at(-1);
  }

  /** Returns the function that takes the page out again. */
  add(page: ShellPage) {
    this.#pages.push(page);
    this.#changed = ++this.#changes;
    return () => {
      this.#pages = this.#pages.filter((item) => item !== page);
      this.#changed = ++this.#changes;
    };
  }
}

const KEY = Symbol('user-shell');

export const provideUserShell = () => setContext(KEY, new UserShellPages());
export const useUserShell = () => getContext<UserShellPages | undefined>(KEY);

export const PAGE_MAIN_KEY = Symbol('user-page-main');
/** UserPageLayout draws the page's one `<main>`; content inside it must not draw another (FL-2258). */
export const providePageMain = () => setContext(PAGE_MAIN_KEY, true);
/** True inside UserPageLayout, whose `<main>` already holds this content. */
export const insidePageMain = () => hasContext(PAGE_MAIN_KEY);
