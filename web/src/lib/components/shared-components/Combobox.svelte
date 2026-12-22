<script lang="ts" module>
  import { get } from 'svelte/store';

  export type ComboBoxOption = {
    id?: string;
    label: string;
    value: string;
  };

  export const asComboboxOptions = (values: string[]): ComboBoxOption[] =>
    values.map((entry) => (entry === '' ? { label: get(t)('unknown'), value: '' } : { label: entry, value: entry }));

  export const asSelectedOption = (value?: string): ComboBoxOption | undefined =>
    value === undefined ? undefined : asComboboxOptions([value])[0];
</script>

<script lang="ts">
  import { focusOutside } from '$lib/actions/focus-outside';
  import { shortcuts } from '$lib/actions/shortcut';
  import { motionFly } from '$lib/frameleaf/motion';
  import { generateId } from '$lib/utils/generate-id';
  import { Icon, IconButton, Label } from '@frameleaf/ui';
  import { mdiChevronDown, mdiClose, mdiMagnify } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { FormEventHandler } from 'svelte/elements';

  interface Props {
    label: string;
    disabled?: boolean;
    hideLabel?: boolean;
    options?: ComboBoxOption[];
    selectedOption?: ComboBoxOption | undefined;
    placeholder?: string;
    /** Permits entering and selecting a new value not present in `options`. */
    allowCreate?: boolean;
    /** Automatically highlights the first matching option while typing. */
    defaultFirstOption?: boolean;
    onSelect?: (option: ComboBoxOption | undefined) => void;
    forceFocus?: boolean;
    /** Fallback text shown when no options match the query. */
    emptyText?: string;
    /** Invoked on open (`''`) and whenever the typed query changes. */
    onSearch?: (query: string) => void;
  }

  let {
    label,
    hideLabel = false,
    disabled = false,
    options = [],
    selectedOption = $bindable(),
    placeholder = '',
    allowCreate = false,
    defaultFirstOption = false,
    onSelect = () => {},
    forceFocus = false,
    emptyText,
    onSearch,
  }: Props = $props();

  const EDGE_MARGIN_PX = 15;
  const BOTTOM_SPACE_THRESHOLD_PX = 225;

  const instanceId = generateId();
  const inputId = `combobox-${instanceId}`;
  const listboxId = `listbox-${instanceId}`;

  let open = $state(false);
  let editing = $state(false);
  let queryText = $derived(selectedOption?.label ?? '');
  /**
   * The person has typed since the list opened. Until then the field keeps the chosen option's label and the
   * list shows every option with the chosen one highlighted, so opening the picker never loses the choice.
   */
  let searching = $state(false);
  /** The list was opened by a pointer press: its release must not undo the selected field text. */
  let keepSelectionOnPointerUp = false;
  let highlightedIndex = $state<number | undefined>();
  let optionElements = $state<HTMLElement[]>([]);
  let inputEl = $state<HTMLInputElement | undefined>();
  let anchorRect = $state<DOMRect | undefined>();
  let activeViewport = $state<VisualViewport | null>(null);

  const matchingOptions = $derived.by(() => {
    const query = editing && !searching ? '' : queryText;
    const normalized = query.trim().toLowerCase();
    const matches = options.filter((item) => item.label.toLowerCase().includes(normalized));

    if (allowCreate && query !== '' && matches.every((item) => item.label !== queryText)) {
      return [{ label: queryText, value: queryText }, ...matches];
    }

    return matches;
  });

  $effect.pre(() => {
    if (highlightedIndex !== undefined && highlightedIndex >= matchingOptions.length) {
      highlightedIndex = Math.max(matchingOptions.length - 1, 0);
    }
  });

  const placement = $derived.by((): 'bottom' | 'top' => {
    if (!anchorRect) {
      return 'bottom';
    }
    const vpHeight = activeViewport?.height || 0;
    const spaceBelow = vpHeight - anchorRect.bottom;
    const spaceAbove = anchorRect.top;
    const zoomed = Boolean(vpHeight && Math.floor(vpHeight) !== Math.floor(window.innerHeight));

    return spaceBelow <= BOTTOM_SPACE_THRESHOLD_PX && spaceAbove > spaceBelow && !zoomed ? 'top' : 'bottom';
  });

  const clampMaxHeight = (availablePx: number) => `min(${Math.max(availablePx, 0)}px,18rem)`;

  const readContainingDialogRect = (): DOMRect | undefined => {
    const dialogRoot = inputEl?.closest('[data-dialog-content]');
    if (!dialogRoot || !getComputedStyle(dialogRoot).contain.includes('layout')) {
      return undefined;
    }
    return dialogRoot.getBoundingClientRect();
  };

  const listStyle = $derived.by(() => {
    if (!anchorRect) {
      return undefined;
    }

    const dialogRect = readContainingDialogRect();
    const originTop = dialogRect?.top || 0;
    const originLeft = dialogRect?.left || 0;
    const containerHeight = dialogRect?.height || window.innerHeight;

    const topOffset = anchorRect.top - originTop;
    const bottomOffset = anchorRect.bottom - originTop;
    const leftOffset = anchorRect.left - originLeft;

    if (placement === 'top') {
      return {
        top: undefined,
        bottom: `${containerHeight - topOffset}px`,
        left: `${leftOffset}px`,
        width: `${anchorRect.width}px`,
        maxHeight: clampMaxHeight(anchorRect.top - EDGE_MARGIN_PX),
      };
    }

    const viewportHeight = activeViewport?.height || window.innerHeight;
    const roomBelow = viewportHeight - anchorRect.bottom;
    return {
      top: `${bottomOffset}px`,
      bottom: undefined,
      left: `${leftOffset}px`,
      width: `${anchorRect.width}px`,
      maxHeight: clampMaxHeight(roomBelow - EDGE_MARGIN_PX),
    };
  });

  const activeDescendantId = $derived(highlightedIndex !== undefined ? `${listboxId}-${highlightedIndex}` : '');

  const measureAnchor = () => {
    anchorRect = inputEl?.getBoundingClientRect();
  };

  const syncPositionIfOpen = () => {
    if (open) {
      measureAnchor();
    }
  };

  $effect(() => {
    const target = inputEl;
    if (!target) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry && entry.intersectionRatio < 1) {
          open = false;
        }
      },
      { threshold: 0.5 },
    );
    observer.observe(target);

    const scrollParent = target.closest('.overflow-y-auto, .overflow-y-scroll');
    const vv = window.visualViewport;
    activeViewport = vv;

    scrollParent?.addEventListener('scroll', syncPositionIfOpen, { passive: true });
    vv?.addEventListener('resize', syncPositionIfOpen, { passive: true });
    vv?.addEventListener('scroll', syncPositionIfOpen, { passive: true });

    return () => {
      observer.disconnect();
      scrollParent?.removeEventListener('scroll', syncPositionIfOpen);
      vv?.removeEventListener('resize', syncPositionIfOpen);
      vv?.removeEventListener('scroll', syncPositionIfOpen);
    };
  });

  const applyInitialFocus = (node: HTMLElement) => {
    if (forceFocus) {
      node.focus();
    }
  };

  const openList = () => {
    open = true;
    measureAnchor();
  };

  const closeList = () => {
    open = false;
    highlightedIndex = undefined;
  };

  /** Highlights the chosen option in the full list and scrolls it into view. */
  const showSelected = async () => {
    const index = selectedOption ? matchingOptions.findIndex((item) => item.value === selectedOption?.value) : -1;
    highlightedIndex = index === -1 ? undefined : index;
    await tick();
    if (highlightedIndex !== undefined) {
      optionElements[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
    }
  };

  const enterEditMode = () => {
    editing = true;
    searching = false;
    queryText = selectedOption?.label ?? '';
    onSearch?.('');
    openList();
    // Typing replaces the chosen label rather than adding to it.
    inputEl?.select();
    void showSelected();
  };

  /** Escape: the list closes and the field shows the choice again, as it was before the list opened. */
  const cancelSearch = () => {
    queryText = selectedOption?.label ?? '';
    searching = false;
    closeList();
  };

  /**
   * FL-2327: Escape with the list open closes the list and nothing else. With the list closed it is left alone, neither
   * stopped nor marked handled, so the dialog around the field closes: a native `<dialog>` skips its cancel for an
   * Escape whose default was prevented, which the shortcut action does unless told not to.
   */
  const closeListOnEscape = (event: KeyboardEvent) => {
    if (!open) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancelSearch();
  };

  const leaveEditMode = () => {
    queryText = selectedOption?.label ?? '';
    editing = false;
    searching = false;
    closeList();
  };

  const moveHighlight = async (delta: number) => {
    const count = matchingOptions.length;
    if (count === 0) {
      highlightedIndex = 0;
    } else if (highlightedIndex === undefined) {
      highlightedIndex = delta > 0 ? 0 : count - 1;
    } else {
      highlightedIndex = (highlightedIndex + delta + count) % count;
    }
    await tick();
    optionElements[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
  };

  const handleInput: FormEventHandler<HTMLInputElement> = (event) => {
    openList();
    searching = true;
    queryText = event.currentTarget.value;
    onSearch?.(queryText);
    highlightedIndex = defaultFirstOption ? 0 : undefined;
    optionElements[0]?.scrollIntoView({ block: 'nearest' });
  };

  const chooseOption = (option: ComboBoxOption) => {
    selectedOption = option;
    queryText = option.label;
    searching = false;
    onSelect(option);
    closeList();
  };

  const clearSelection = () => {
    inputEl?.focus();
    highlightedIndex = undefined;
    selectedOption = undefined;
    queryText = '';
    onSelect(undefined);
  };
</script>

<svelte:window onresize={syncPositionIfOpen} onanimationend={syncPositionIfOpen} />

{#if !hideLabel}
  <Label class="mb-2 block text-xs text-(--fl-muted)" for={inputId}>{label}</Label>
{/if}

<div
  class="relative w-full text-base text-(--fl-text)"
  use:focusOutside={{ onFocusOut: leaveEditMode }}
  use:shortcuts={[
    {
      shortcut: { key: 'Escape' },
      // FL-2327: only an open list keeps Escape; see `closeListOnEscape`
      preventDefault: false,
      onShortcut: closeListOnEscape,
    },
  ]}
>
  <div>
    {#if editing}
      <div class="absolute inset-y-0 inset-s-0 flex items-center ps-3">
        <div class="text-(--fl-muted)">
          <Icon icon={mdiMagnify} aria-hidden />
        </div>
      </div>
    {/if}

    <input
      id={inputId}
      type="text"
      role="combobox"
      autocomplete="off"
      {placeholder}
      {disabled}
      value={queryText}
      aria-activedescendant={activeDescendantId}
      aria-autocomplete="list"
      aria-controls={listboxId}
      aria-expanded={open}
      bind:this={inputEl}
      onpointerdown={() => (keepSelectionOnPointerUp = !editing)}
      onmouseup={(event) => {
        if (keepSelectionOnPointerUp) {
          keepSelectionOnPointerUp = false;
          event.preventDefault();
        }
      }}
      onfocus={enterEditMode}
      oninput={handleInput}
      class={[
        'fl-form-input w-full pe-12! text-sm transition-colors',
        editing && 'ps-8!',
        !editing && 'cursor-pointer',
        open && placement === 'bottom' && 'rounded-b-none!',
        open && placement === 'top' && 'rounded-t-none!',
      ]}
      use:applyInitialFocus
      use:shortcuts={[
        {
          shortcut: { key: 'ArrowUp' },
          onShortcut: () => {
            openList();
            void moveHighlight(-1);
          },
        },
        {
          shortcut: { key: 'ArrowDown' },
          onShortcut: () => {
            openList();
            void moveHighlight(1);
          },
        },
        {
          shortcut: { key: 'ArrowDown', alt: true },
          onShortcut: () => {
            openList();
          },
        },
        {
          shortcut: { key: 'Enter' },
          onShortcut: () => {
            if (highlightedIndex !== undefined && matchingOptions.length > 0) {
              chooseOption(matchingOptions[highlightedIndex]);
            }
            closeList();
          },
        },
        {
          shortcut: { key: 'Escape' },
          preventDefault: false,
          onShortcut: closeListOnEscape,
        },
      ]}
    />

    <div
      class={[
        'absolute inset-e-0 top-0 flex h-full content-between items-center justify-center px-4',
        selectedOption ? 'pe-2' : 'pointer-events-none',
      ]}
    >
      {#if selectedOption}
        <IconButton
          shape="round"
          color="secondary"
          variant="ghost"
          onclick={clearSelection}
          aria-label={$t('clear_value')}
          icon={mdiClose}
          size="small"
        />
      {:else if !open}
        <Icon icon={mdiChevronDown} aria-hidden />
      {/if}
    </div>
  </div>

  <ul
    id={listboxId}
    role="listbox"
    tabindex="-1"
    in:motionFly={{ duration: 250 }}
    class={[
      'fl-combobox-list fixed z-1 w-full overflow-y-auto border-(--fl-border) bg-(--fl-panel) text-start text-sm text-(--fl-text)',
      open && 'open border',
      placement === 'top' ? 'top rounded-t-xl' : 'rounded-b-xl shadow-sm',
    ]}
    style:top={listStyle?.top}
    style:bottom={listStyle?.bottom}
    style:left={listStyle?.left}
    style:width={listStyle?.width}
    style:max-height={listStyle?.maxHeight}
  >
    {#if open}
      {#if matchingOptions.length === 0}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={`${listboxId}-0`}
          role="option"
          aria-selected={highlightedIndex === 0}
          aria-disabled={true}
          class="w-full cursor-default px-4 py-2 text-start text-(--fl-muted)"
          onclick={closeList}
        >
          {allowCreate ? queryText : (emptyText ?? $t('no_results'))}
        </li>
      {/if}
      {#each matchingOptions as item, idx (item.id || item.label)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={`${listboxId}-${idx}`}
          role="option"
          aria-selected={idx === highlightedIndex}
          bind:this={optionElements[idx]}
          class="wrap-break-words w-full cursor-pointer px-4 py-2 text-start transition-colors hover:bg-(--fl-raised) aria-selected:bg-(--fl-raised)"
          onclick={() => chooseOption(item)}
        >
          {item.label}
        </li>
      {/each}
    {/if}
  </ul>
</div>

<style>
  .fl-combobox-list.open {
    box-shadow: var(--fl-shadow-2);
    transform-origin: top center;
    animation:
      fl-fade-in var(--fl-duration-reduced) var(--fl-ease) both,
      fl-pop-in var(--fl-duration-pop) var(--fl-spring) both;
  }
  .fl-combobox-list.open.top {
    transform-origin: bottom center;
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-combobox-list.open {
      animation: fl-fade-in var(--fl-duration-reduced) var(--fl-ease) both !important;
    }
  }
</style>
