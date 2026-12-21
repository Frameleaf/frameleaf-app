<script lang="ts">
  import {
    shortcut as attachShortcut,
    shortcutLabel as formatShortcutLabel,
    type Shortcut,
  } from '$lib/actions/shortcut';
  import { getContextMenu } from '$lib/stores/context-menu.store';
  import { generateId } from '$lib/utils/generate-id';
  import { Icon, type IconLike } from '@frameleaf/ui';
  import { mdiChevronDown } from '@mdi/js';
  import { writable } from 'svelte/store';

  interface Props {
    text: string;
    subtitle?: string;
    icon?: IconLike;
    /** Styles the menu entry as a destructive action. */
    danger?: boolean;
    onClick: () => void;
    shortcut?: Shortcut | null;
    shortcutLabel?: string;
    /** Renders an inline disclosure chevron and keeps the menu open when clicked. */
    expanded?: boolean;
  }

  const {
    text,
    subtitle = '',
    icon,
    danger = false,
    onClick,
    shortcut = null,
    shortcutLabel = '',
    expanded = undefined,
  }: Props = $props();

  const optionId = generateId();
  const menuContext = getContextMenu();
  const activeSelectionStore = menuContext?.selectedId ?? writable<string | undefined>(undefined);

  const isHighlighted = $derived($activeSelectionStore === optionId);
  const resolvedShortcutText = $derived(shortcutLabel || (shortcut ? formatShortcutLabel(shortcut) : ''));

  const handleOptionClick = (event: MouseEvent) => {
    if (expanded === undefined) {
      menuContext?.onOptionClick();
    } else {
      event.stopPropagation();
    }
    onClick();
  };

  const registerDocumentShortcut = (node: HTMLElement) =>
    shortcut ? attachShortcut(node, { shortcut, onShortcut: onClick }) : undefined;
</script>

<svelte:document use:registerDocumentShortcut />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_mouse_events_have_key_events -->
<li
  id={optionId}
  role="menuitem"
  aria-expanded={expanded}
  class={['fl-menu-option', isHighlighted && 'active', danger && 'danger']}
  onclick={handleOptionClick}
  onmouseover={() => {
    $activeSelectionStore = optionId;
  }}
  onmouseleave={() => {
    $activeSelectionStore = undefined;
  }}
>
  <span class="fl-menu-option-icon" aria-hidden="true">
    {#if icon}
      <Icon {icon} aria-hidden size="18" />
    {/if}
  </span>
  <div class="fl-menu-option-text">
    <div class="fl-menu-option-line">
      {text}
      {#if resolvedShortcutText}
        <span class="fl-menu-option-hint">{resolvedShortcutText}</span>
      {/if}
    </div>
    {#if subtitle}
      <p class="fl-menu-option-hint">{subtitle}</p>
    {/if}
  </div>
  {#if expanded !== undefined}
    <span class="fl-menu-option-chevron" aria-hidden="true">
      <Icon icon={mdiChevronDown} aria-hidden size="16" />
    </span>
  {/if}
</li>

<style>
  .fl-menu-option {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: 100%;
    min-height: 34px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    text-align: start;
    cursor: pointer;
  }

  .fl-menu-option-icon {
    display: inline-flex;
    flex: none;
    width: 18px;
    height: 18px;
  }

  .fl-menu-option :global(svg) {
    flex-shrink: 0;
    color: var(--fl-viewer-muted);
  }

  .fl-menu-option.active {
    background: color-mix(in srgb, var(--fl-viewer-text) 6%, transparent);
  }

  .fl-menu-option.danger,
  .fl-menu-option.danger :global(svg) {
    color: var(--fl-danger);
  }

  .fl-menu-option-text {
    width: 100%;
    min-width: 0;
  }

  .fl-menu-option-line {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-4);
  }

  .fl-menu-option-hint {
    color: var(--fl-viewer-muted);
  }

  p.fl-menu-option-hint {
    font-size: var(--fl-font-micro);
  }

  .fl-menu-option-chevron {
    display: inline-flex;
    flex: none;
    transition: rotate var(--fl-motion) var(--fl-ease);
  }
  .fl-menu-option[aria-expanded='true'] .fl-menu-option-chevron {
    rotate: 180deg;
  }
  :global(.fl-menu-option[aria-expanded='true']) ~ .fl-menu-option:not([aria-expanded]) {
    padding-inline-start: var(--fl-space-10);
  }

  @media (pointer: coarse) {
    .fl-menu-option {
      min-height: var(--fl-control-height);
    }
  }
</style>
