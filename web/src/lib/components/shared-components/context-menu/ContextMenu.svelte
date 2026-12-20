<script lang="ts">
  import { clickOutside } from '$lib/actions/click-outside';
  import { languageManager } from '$lib/managers/language-manager.svelte';
  import type { Snippet } from 'svelte';

  interface Props {
    isVisible?: boolean;
    direction?: 'left' | 'right';
    x?: number;
    y?: number;
    id?: string | undefined;
    ariaLabel?: string | undefined;
    ariaLabelledBy?: string | undefined;
    ariaActiveDescendant?: string | undefined;
    menuScrollView?: HTMLDivElement | undefined;
    menuElement?: HTMLUListElement | undefined;
    /** Maximum height inset relative to viewport height (`window.innerHeight - maxHeightInset`). */
    maxHeightInset?: number | undefined;
    /** Minimum clearance between the menu bottom edge and the viewport bottom. */
    bottomInset?: number | undefined;
    onClose?: (() => void) | undefined;
    children?: Snippet;
  }

  let {
    isVisible = false,
    direction = 'right',
    x = 0,
    y = 0,
    id = undefined,
    ariaLabel = undefined,
    ariaLabelledBy = undefined,
    ariaActiveDescendant = undefined,
    menuScrollView = $bindable(),
    menuElement = $bindable(),
    maxHeightInset = undefined,
    bottomInset = undefined,
    onClose = undefined,
    children,
  }: Props = $props();

  const VIEWPORT_PADDING = 8;

  let viewportWidth = $state(0);
  let viewportHeight = $state(0);

  const resolvedDirection = $derived<'left' | 'right'>(
    languageManager.rtl ? (direction === 'left' ? 'right' : 'left') : direction,
  );

  const placement = $derived.by(() => {
    if (!menuScrollView || !menuElement) {
      return { left: 0, top: 0, maxHeight: 0, scrollable: false };
    }

    const box = menuScrollView.getBoundingClientRect();
    const horizontalShift = resolvedDirection === 'left' ? box.width : 0;
    const heightLimit = maxHeightInset === undefined ? Infinity : Math.max(0, viewportHeight - maxHeightInset);
    const bottomEdgeLimit = viewportHeight - (bottomInset ?? 0);

    const left = Math.max(
      VIEWPORT_PADDING,
      Math.min(viewportWidth - box.width - VIEWPORT_PADDING, x - horizontalShift),
    );
    const effectiveHeight = Math.min(menuElement.clientHeight, heightLimit);
    const top = Math.max(VIEWPORT_PADDING, Math.min(bottomEdgeLimit - effectiveHeight, y));
    const maxHeight = Math.max(0, Math.min(bottomEdgeLimit - top - VIEWPORT_PADDING, heightLimit));

    return {
      left,
      top,
      maxHeight,
      scrollable: menuElement.clientHeight > maxHeight,
    };
  });

  $effect(() => {
    if (isVisible && menuScrollView) {
      menuScrollView.scrollTop = 0;
    }
  });
</script>

<svelte:window bind:innerWidth={viewportWidth} bind:innerHeight={viewportHeight} />

<div
  bind:this={menuScrollView}
  tabindex="-1"
  class={[
    'fl-context-menu fixed z-70 fl-scrollbar',
    isVisible && 'open',
    isVisible && placement.scrollable ? 'overflow-auto' : 'overflow-hidden',
  ]}
  style:left="{placement.left}px"
  style:top="{placement.top}px"
  style:max-height={isVisible ? `${placement.maxHeight}px` : '0px'}
  use:clickOutside={{ onOutclick: onClose }}
>
  <ul
    {id}
    bind:this={menuElement}
    role="menu"
    tabindex="-1"
    aria-activedescendant={ariaActiveDescendant ?? ''}
    aria-label={ariaLabel}
    aria-labelledby={ariaLabelledBy}
    class="flex flex-col outline-none"
  >
    {@render children?.()}
  </ul>
</div>

<style>
  .fl-context-menu {
    width: max-content;
    min-width: 248px;
    max-width: min(300px, calc(100vw - 16px));
    border-radius: var(--fl-radius-card);
    color: var(--fl-viewer-text);
    scrollbar-color: color-mix(in srgb, var(--fl-viewer-text) 28%, transparent) transparent;
  }

  .fl-context-menu.open {
    background: var(--fl-viewer-raised);
    box-shadow:
      inset 0 0 0 1px var(--fl-viewer-border),
      var(--fl-shadow-2);
    animation: fl-context-menu-pop var(--fl-motion, 180ms) var(--fl-ease, ease);
  }

  ul {
    padding: var(--fl-space-2);
  }

  @keyframes fl-context-menu-pop {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .fl-context-menu.open {
      animation-name: fl-context-menu-fade;
    }

    @keyframes fl-context-menu-fade {
      from {
        opacity: 0;
      }
    }
  }
</style>
