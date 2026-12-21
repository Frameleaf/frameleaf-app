import Fuse, { type FuseResult, type FuseResultMatch, type IFuseOptions } from 'fuse.js';
import { on } from 'svelte/events';
import { matchesShortcut, shortcuts, shouldIgnoreEvent } from '../actions/shortcut.js';
import CommandPaletteModal from '../internal/CommandPaletteModal.svelte';
import { isModalOpen } from '../state/modal-state.svelte.js';
import type { ActionItem, MaybePromise, TranslationProps } from '../types.js';
import { isEnabled } from '../utilities/common.js';
import { asArray, generateId } from '../utilities/internal.js';
import { modalManager } from './modal-manager.svelte.js';

export type CommandPaletteTranslations = TranslationProps<
  | 'search_placeholder'
  | 'search_no_results'
  | 'command_palette_prompt_default'
  | 'command_palette_to_select'
  | 'command_palette_to_close'
  | 'command_palette_to_navigate'
  | 'command_palette_to_show_all'
>;

export type ActionProvider = {
  name?: string;
  types?: string[];
  onSearch: (query?: string) => MaybePromise<ActionItem[]>;
};

export type ActionDefaultProviderOptions = Omit<ActionProvider, 'onSearch'> & {
  actions: ActionItem[];
  options?: IFuseOptions<ActionItem>;
};

export const defaultProvider = ({ name, types, actions, options }: ActionDefaultProviderOptions) => {
  const index = new Fuse(actions, {
    keys: [
      { name: 'title', weight: 3 },
      { name: 'tags', weight: 2 },
      { name: 'description', weight: 2 },
      { name: 'text', weight: 1 },
    ],
    includeScore: true,
    shouldSort: true,
    includeMatches: true,
    ignoreLocation: true,
    minMatchCharLength: 3,
    ...options,
  });

  return {
    name,
    types,
    onSearch: (query?: string): ActionItem[] => (query ? index.search(query).map((result) => fromResult(result)) : actions),
  };
};

const HIGHLIGHT_PADDING = 30;
const DESCRIPTION_KEYS = new Set(['text', 'description']);

const asHighlight = (matches?: readonly FuseResultMatch[]) => {
  const highlights = new Set<string>();
  const descriptions: string[] = [];

  for (const match of matches ?? []) {
    const { value } = match;
    if (!value) {
      continue;
    }

    const windows: Array<[number, number]> = [];
    for (const [start, end] of match.indices) {
      if (end - start < 3) {
        continue;
      }
      highlights.add(value.slice(start, end + 1));
      windows.push([Math.max(0, start - HIGHLIGHT_PADDING), Math.min(value.length, end + 1 + HIGHLIGHT_PADDING)]);
    }

    if (!DESCRIPTION_KEYS.has(match.key ?? '')) {
      continue;
    }

    const merged: Array<[number, number]> = [];
    for (const [startIndex, endIndex] of windows.toSorted((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && startIndex <= last[1]) {
        last[1] = Math.max(last[1], endIndex);
      } else {
        merged.push([startIndex, endIndex]);
      }
    }

    for (const [startIndex, endIndex] of merged) {
      const description = value.slice(startIndex, endIndex);
      descriptions.push(`${startIndex === 0 ? '' : '...'}${description}${endIndex < value.length ? '...' : ''}`);
    }
  }

  return { description: descriptions.join(' '), items: [...highlights] };
};

const fromResult = ({ item, matches }: FuseResult<ActionItem>): ActionItem => {
  const highlight = asHighlight(matches);
  return {
    ...item,
    description: highlight.description || item.description,
    highlights: highlight.items.length > 0 ? highlight.items : undefined,
  };
};

const TYPE_REGEX = /type:("(?<quoted>[^"]+)"|(?<plain>\S+))/g;

type ResultGroup = {
  provider: ActionProvider;
  items: Array<ActionItem & { id: string }>;
};

class CommandPaletteManager {
  #translations: CommandPaletteTranslations = {};
  #providers: ActionProvider[] = [];
  #isEnabled = false;
  #isOpen = false;
  #results = $state<ResultGroup[]>([]);
  #selectedGroupIndex = $state(0);
  #selectedItemIndex = $state(0);

  get isEnabled(): boolean {
    return this.#isEnabled;
  }

  get results(): ResultGroup[] {
    return this.#results;
  }

  get selectedItem(): (ActionItem & { id: string }) | undefined {
    const group = this.#results[this.#selectedGroupIndex];
    return group?.items[this.#selectedItemIndex];
  }

  isSelected(item: { id: string }): boolean {
    return this.selectedItem?.id === item.id;
  }

  enable(): void {
    if (this.#isEnabled) {
      return;
    }
    this.#isEnabled = true;
    if (globalThis.window && document.body) {
      shortcuts(document.body, [
        { shortcut: { key: 'k', meta: true }, onShortcut: () => this.open() },
        { shortcut: { key: 'k', ctrl: true }, onShortcut: () => this.open() },
        { shortcut: { key: '/' }, preventDefault: true, onShortcut: () => this.open() },
      ]);
      on(document.body, 'keydown', (event) => void this.#handleKeydown(event));
    }
  }

  setTranslations(translations: CommandPaletteTranslations = {}): void {
    this.#translations = translations;
  }

  async #onSearch(query?: string): Promise<void> {
    let type: string | undefined;
    if (query) {
      for (const matches of query.matchAll(TYPE_REGEX)) {
        query = query.replaceAll(TYPE_REGEX, '').trim();
        type = matches.groups?.quoted ?? matches.groups?.plain;
        break;
      }
    }

    const newResults = await Promise.all(
      this.#providers
        .filter(({ types }) => !type || (types && types.includes(type)))
        .map(async (provider) => {
          const items = await provider.onSearch(query);
          return {
            provider,
            items: items.filter((item) => isEnabled(item)).map((item) => ({ ...item, id: generateId() })),
          };
        }),
    );

    this.#selectedGroupIndex = 0;
    this.#selectedItemIndex = 0;
    this.#results = newResults.filter((result) => result.items.length > 0);
  }

  queryUpdate(query: string): void {
    if (!query) {
      this.#results = [];
      return;
    }
    void this.#onSearch(query);
  }

  async #handleKeydown(event: KeyboardEvent): Promise<void> {
    if (event.defaultPrevented || isModalOpen()) {
      return;
    }
    const actions = await Promise.all(this.#providers.map((provider) => Promise.resolve(provider.onSearch())));
    for (const action of actions.flat()) {
      if (asArray(action.shortcuts).every((item) => !matchesShortcut(event, item))) {
        continue;
      }
      if (!isEnabled(action)) {
        continue;
      }
      const { ignoreInputFields = true, preventDefault = true } = action.shortcutOptions || {};
      if (ignoreInputFields && shouldIgnoreEvent(event)) {
        continue;
      }
      if (preventDefault) {
        event.preventDefault();
      }
      action.onAction(action);
      return;
    }
  }

  async #onClose(action?: ActionItem): Promise<void> {
    await action?.onAction(action);
    this.#isOpen = false;
    this.#results = [];
  }

  open(initialQuery?: string): void {
    if (this.#isOpen) {
      return;
    }
    const { onClose } = modalManager.open(CommandPaletteModal, {
      translations: this.#translations,
      initialQuery,
    });
    this.#isOpen = true;
    void onClose.then((action) => this.#onClose(action));
  }

  navigateUp(): void {
    const groups = this.#results;
    if (groups.length === 0) {
      return;
    }
    this.#selectedItemIndex--;
    if (this.#selectedItemIndex < 0) {
      this.#selectedGroupIndex--;
      if (this.#selectedGroupIndex < 0) {
        this.#selectedGroupIndex = groups.length - 1;
      }
      this.#selectedItemIndex = groups[this.#selectedGroupIndex].items.length - 1;
    }
  }

  navigateDown(): void {
    const groups = this.#results;
    if (groups.length === 0) {
      return;
    }
    const group = groups[this.#selectedGroupIndex];
    this.#selectedItemIndex++;
    if (this.#selectedItemIndex >= group.items.length) {
      this.#selectedItemIndex = 0;
      this.#selectedGroupIndex++;
      if (this.#selectedGroupIndex >= groups.length) {
        this.#selectedGroupIndex = 0;
      }
    }
  }

  loadAllItems(): void {
    void this.#onSearch();
  }

  addProvider(provider: ActionProvider): () => void {
    this.#providers.push(provider);
    return () => this.#removeProvider(provider);
  }

  #removeProvider(provider: ActionProvider): void {
    this.#providers = this.#providers.filter((actionProvider) => actionProvider !== provider);
  }
}

export const commandPaletteManager = new CommandPaletteManager();
