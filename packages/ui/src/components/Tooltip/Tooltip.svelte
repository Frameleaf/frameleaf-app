<script lang="ts" module>
  const NAVIGATION_KEYS = new Set(['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
  const NAVIGATION_WINDOW_MS = 100;
  let lastNavigationKeyAt = Number.NEGATIVE_INFINITY;
  let listening = false;

  const listen = () => {
    if (listening || typeof window === 'undefined') {
      return;
    }
    listening = true;
    window.addEventListener(
      'keydown',
      (event) => {
        if (NAVIGATION_KEYS.has(event.key)) {
          lastNavigationKeyAt = performance.now();
        }
      },
      { capture: true },
    );
  };

  export const focusFollowsNavigationKey = () => performance.now() - lastNavigationKeyAt < NAVIGATION_WINDOW_MS;
</script>

<script lang="ts">
  import { Tooltip } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { zIndex } from '../../constants.js';

  type Props = Tooltip.RootProps & {
    text?: string | null;
    child: Snippet<[{ props: Record<string, unknown> }]>;
  };

  let { open = $bindable(false), child: trigger, text, ...restProps }: Props = $props();

  listen();

  // Without a text nothing closes it, so it would show again by itself with the next one.
  $effect(() => {
    if (!text) {
      open = false;
    }
  });

  const keyboardFocusOnly = (props: Record<string, unknown>) => {
    const onfocus = props.onfocus as ((event: FocusEvent) => void) | undefined;
    return {
      ...props,
      onfocus: (event: FocusEvent) => {
        if (focusFollowsNavigationKey()) {
          onfocus?.(event);
        }
      },
    };
  };
</script>

<!-- An empty text keeps the trigger, and with it its focus, while there is nothing to say. -->
{#if text != null}
  <Tooltip.Root bind:open {...restProps} disabled={!text || restProps.disabled}>
    <Tooltip.Trigger>
      {#snippet child({ props })}
        {@render trigger({ props: keyboardFocusOnly(props) })}
      {/snippet}
    </Tooltip.Trigger>
    <Tooltip.Portal>
      <Tooltip.Content
        sideOffset={8}
        hidden={!text}
        class="tooltip-content bg-light-800 text-light {zIndex.Tooltip} rounded-lg px-3.5 py-2 text-xs shadow-lg"
      >
        {text}
      </Tooltip.Content>
    </Tooltip.Portal>
  </Tooltip.Root>
{:else}
  {@render trigger({ props: {} })}
{/if}

<style>
  :global(.tooltip-content[data-state='delayed-open']),
  :global(.tooltip-content[data-state='instant-open']) {
    animation: tooltip-enter 150ms ease-out;
  }

  @keyframes tooltip-enter {
    from {
      opacity: 0;
      transform: translateY(4px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
</style>
