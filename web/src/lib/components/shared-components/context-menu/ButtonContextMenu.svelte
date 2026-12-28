<script lang="ts">
  import { contextMenuNavigation } from '$lib/actions/context-menu-navigation';
  import { shortcuts } from '$lib/actions/shortcut';
  import ContextMenu from '$lib/components/shared-components/context-menu/ContextMenu.svelte';
  import { languageManager } from '$lib/managers/language-manager.svelte';
  import { createContextMenu } from '$lib/stores/context-menu.store';
  import {
    getContextMenuPositionFromBoundingRect,
    getContextMenuPositionFromEvent,
    type Align,
  } from '$lib/utils/context-menu';
  import { generateId } from '$lib/utils/generate-id';
  import { IconButton, type Color, type Size, type Variants } from '@frameleaf/ui';
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';

  type Props = {
    icon: string;
    title: string;
    /** Alignment of the popup relative to the trigger button. */
    align?: Align;
    /** Horizontal growth direction of the popup menu. */
    direction?: 'left' | 'right';
    color?: Color;
    size?: Size | undefined;
    variant?: Variants | undefined;
    /** Extra classes forwarded to the trigger IconButton. */
    buttonClass?: string | undefined;
    hideContent?: boolean;
    /** Caps menu height to `window height - menuMaxHeightInset`. */
    menuMaxHeightInset?: number;
    /** Keeps menu bottom edge at least this many pixels above the viewport bottom. */
    menuBottomInset?: number;
    children?: Snippet;
    offset?: {
      x: number;
      y: number;
    };
  } & HTMLAttributes<HTMLDivElement>;

  const {
    icon,
    title,
    align = 'top-left',
    direction = 'right',
    color = 'secondary',
    size = undefined,
    variant = 'ghost',
    buttonClass = undefined,
    hideContent = false,
    menuMaxHeightInset = undefined,
    menuBottomInset = undefined,
    children,
    offset,
    ...restProps
  }: Props = $props();

  const uid = generateId();
  const triggerId = `context-menu-button-${uid}`;
  const popupId = `context-menu-${uid}`;

  let open = $state(false);
  let atPoint = $state(false);
  let anchorCoords = $state({ x: 0, y: 0 });
  let listEl = $state<HTMLUListElement | undefined>();
  let triggerWrap = $state<HTMLDivElement | undefined>();

  const resolvedAlign = $derived.by((): Align => {
    if (!languageManager.rtl) {
      return align;
    }
    if (align.includes('left')) {
      return align.replace('left', 'right') as Align;
    }
    if (align.includes('right')) {
      return align.replace('right', 'left') as Align;
    }
    return align;
  });

  const restoreTriggerFocus = () => {
    triggerWrap?.querySelector<HTMLButtonElement>(`#${triggerId}`)?.focus();
  };

  const closeMenu = () => {
    if (!open) {
      return;
    }
    restoreTriggerFocus();
    open = false;
    $activeItemId = undefined;
  };

  const { selectedId: activeItemId } = createContextMenu(closeMenu);

  const openMenu = (event: KeyboardEvent | MouseEvent) => {
    atPoint = false;
    anchorCoords = getContextMenuPositionFromEvent(event, resolvedAlign);
    open = true;
  };

  /** Opens the same menu at a point, as a right-click does, instead of beside its button. */
  export const openAt = (x: number, y: number) => {
    anchorCoords = { x, y };
    atPoint = true;
    open = true;
  };

  const toggleMenu = (event: MouseEvent) => {
    if (open) {
      closeMenu();
    } else {
      openMenu(event);
    }
  };

  const handleEscape = (event: KeyboardEvent) => {
    if (open) {
      event.stopPropagation();
    }
    closeMenu();
  };

  const repositionMenu = () => {
    if (!open || !triggerWrap) {
      return;
    }
    if (atPoint) {
      closeMenu();
      return;
    }
    anchorCoords = getContextMenuPositionFromBoundingRect(triggerWrap.getBoundingClientRect(), resolvedAlign);
  };

  const handleOutsideDocumentClick = (event: MouseEvent) => {
    if (!open) {
      return;
    }
    const target = event.target as Node | null;
    if (triggerWrap?.contains(target)) {
      return;
    }
    closeMenu();
  };

  $effect(() => {
    if (open && listEl) {
      listEl.focus();
    }
  });
</script>

<svelte:window onresize={repositionMenu} />
<svelte:document onclick={handleOutsideDocumentClick} />

<div
  use:contextMenuNavigation={{
    closeDropdown: closeMenu,
    container: listEl,
    isOpen: open,
    onEscape: handleEscape,
    openDropdown: openMenu,
    selectedId: $activeItemId,
    selectionChanged: (nextId) => {
      $activeItemId = nextId;
    },
  }}
  onresize={repositionMenu}
  {...restProps}
>
  <div bind:this={triggerWrap}>
    <IconButton
      id={triggerId}
      {color}
      {icon}
      {size}
      shape="round"
      {variant}
      aria-label={title}
      aria-controls={popupId}
      aria-expanded={open}
      aria-haspopup={true}
      class={buttonClass}
      onclick={toggleMenu}
    />
  </div>

  {#if open || !hideContent}
    <div
      use:shortcuts={[
        { shortcut: { key: 'Tab' }, onShortcut: closeMenu, preventDefault: false },
        { shortcut: { key: 'Tab', shift: true }, onShortcut: closeMenu, preventDefault: false },
      ]}
    >
      <ContextMenu
        id={popupId}
        direction={atPoint ? 'right' : direction}
        ariaActiveDescendant={$activeItemId}
        ariaLabelledBy={triggerId}
        bind:menuElement={listEl}
        isVisible={open}
        maxHeightInset={menuMaxHeightInset}
        bottomInset={menuBottomInset}
        x={anchorCoords.x - (atPoint ? 0 : (offset?.x ?? 0))}
        y={anchorCoords.y + (atPoint ? 0 : (offset?.y ?? 0))}
      >
        {@render children?.()}
      </ContextMenu>
    </div>
  {/if}
</div>
