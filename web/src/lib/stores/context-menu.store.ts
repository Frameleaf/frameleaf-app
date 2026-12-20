import { getContext, setContext } from 'svelte';
import { writable, type Writable } from 'svelte/store';

export interface ContextMenuState {
  selectedId: Writable<string | undefined>;
  onOptionClick: () => void;
}

const CONTEXT_MENU_SYMBOL = Symbol('frameleaf.context-menu');

export function createContextMenu(onOptionClick: () => void): ContextMenuState {
  const state: ContextMenuState = {
    selectedId: writable<string | undefined>(undefined),
    onOptionClick,
  };
  return setContext(CONTEXT_MENU_SYMBOL, state);
}

export function getContextMenu(): ContextMenuState | undefined {
  return getContext<ContextMenuState | undefined>(CONTEXT_MENU_SYMBOL);
}
