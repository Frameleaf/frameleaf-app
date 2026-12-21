import {
  mdiAppleKeyboardCommand,
  mdiAppleKeyboardOption,
  mdiAppleKeyboardShift,
  mdiArrowDown,
  mdiArrowLeft,
  mdiArrowRight,
  mdiArrowUp,
  mdiKeyboardReturn,
  mdiKeyboardTab,
  mdiKeyboardTabReverse,
  mdiMicrosoftWindows,
} from '@mdi/js';
import type { ActionReturn } from 'svelte/action';
import { on } from 'svelte/events';
import type { IconLike } from '../types.js';

export type Shortcut = {
  key: string;
  alt?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
};

export type ShortcutOptions<T = HTMLElement> = {
  shortcut: Shortcut;
  ignoreInputFields?: boolean;
  onShortcut: (event: KeyboardEvent & { currentTarget: T }) => unknown;
  preventDefault?: boolean;
};

export const shortcutLabel = (item: Shortcut): string => {
  let label = '';
  if (item.ctrl) {
    label += 'Ctrl ';
  }
  if (item.alt) {
    label += 'Alt ';
  }
  if (item.meta) {
    label += 'Cmd ';
  }
  if (item.shift) {
    label += '⇧';
  }
  label += item.key.toUpperCase();
  return label;
};

const NON_TYPING_INPUT_TYPES = ['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'];
const OPEN_DIALOG = 'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]';

export const shouldIgnoreEvent = (event: KeyboardEvent | ClipboardEvent): boolean => {
  if (event.target === event.currentTarget) {
    return false;
  }
  const target = event.target;
  if (typeof Element === 'undefined' || !(target instanceof Element)) {
    return false;
  }
  const dialogs = [...target.ownerDocument.querySelectorAll(OPEN_DIALOG)];
  const listener = event.currentTarget;
  if (dialogs.length > 0 && !dialogs.some((dialog) => listener instanceof Node && dialog.contains(listener))) {
    return true;
  }
  if (target.closest('[contenteditable]:not([contenteditable="false"])')) {
    return true;
  }
  if (target.tagName === 'INPUT') {
    return !NON_TYPING_INPUT_TYPES.includes((target as HTMLInputElement).type);
  }
  return target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
};

export const matchesShortcut = (event: KeyboardEvent, item: Shortcut): boolean =>
  item.key.toLowerCase() === event.key.toLowerCase() &&
  Boolean(item.alt) === event.altKey &&
  Boolean(item.ctrl) === event.ctrlKey &&
  Boolean(item.shift) === event.shiftKey &&
  Boolean(item.meta) === event.metaKey;

const isMacOS = Boolean(globalThis.navigator && /Mac(intosh|Intel)/.test(navigator.userAgent));

type ShortcutItem = { key: string } | { icon: IconLike };

type KeyboardRenderItem = {
  key: string;
  code: string;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
};

export const renderKeyboardEvent = (item: KeyboardRenderItem): ShortcutItem => {
  switch (item.key) {
    case 'ArrowLeft':
      return { icon: mdiArrowLeft };
    case 'ArrowRight':
      return { icon: mdiArrowRight };
    case 'ArrowUp':
      return { icon: mdiArrowUp };
    case 'ArrowDown':
      return { icon: mdiArrowDown };
    case 'Enter':
      return { icon: mdiKeyboardReturn };
    case 'Shift':
      return { icon: mdiAppleKeyboardShift };
    case 'Tab':
      return { icon: item.shiftKey ? mdiKeyboardTabReverse : mdiKeyboardTab };
    case 'Space':
    case ' ':
      return { key: 'Space' };
    default:
      return { key: item.key };
  }
};

export const renderShortcut = ({ alt, meta, ctrl, shift, key }: Shortcut): ShortcutItem[] => {
  const results: ShortcutItem[] = [];
  if (alt) {
    results.push(isMacOS ? { icon: mdiAppleKeyboardOption } : { key: 'Alt' });
  }
  if (meta) {
    results.push(isMacOS ? { icon: mdiAppleKeyboardCommand } : { key: mdiMicrosoftWindows });
  }
  if (ctrl) {
    results.push({ key: 'Ctrl' });
  }
  if (shift) {
    results.push({ icon: mdiAppleKeyboardShift });
  }
  const item = renderKeyboardEvent({
    key,
    code: key,
    shiftKey: shift ?? false,
    altKey: alt ?? false,
    metaKey: meta ?? false,
    ctrlKey: ctrl ?? false,
  });
  results.push('key' in item ? { key: key.toUpperCase() } : item);
  return results;
};

export const shortcut = <T extends HTMLElement | Window>(
  node: T,
  option: ShortcutOptions<T>,
): ActionReturn<ShortcutOptions<T>> => {
  const { update: shortcutsUpdate, destroy } = shortcuts(node, [option]);
  return {
    update(newOption) {
      shortcutsUpdate?.([newOption]);
    },
    destroy,
  };
};

export const shortcuts = <T extends HTMLElement | Window>(
  node: T,
  options: ShortcutOptions<T>[],
): ActionReturn<ShortcutOptions<T>[]> => {
  function onKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented) {
      return;
    }
    const ignoreShortcut = shouldIgnoreEvent(event);
    for (const { shortcut: item, onShortcut, ignoreInputFields = true, preventDefault = true } of options) {
      if (ignoreInputFields && ignoreShortcut) {
        continue;
      }
      if (matchesShortcut(event, item)) {
        if (preventDefault) {
          event.preventDefault();
        }
        onShortcut(event as KeyboardEvent & { currentTarget: T });
        return;
      }
    }
  }

  const off = on(node as EventTarget, 'keydown', onKeydown as EventListener);
  return {
    update(newOptions) {
      options = newOptions;
    },
    destroy() {
      off();
    },
  };
};
