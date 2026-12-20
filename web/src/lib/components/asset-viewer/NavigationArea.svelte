<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    onClick: (event: MouseEvent) => void;
    label: string;
    children?: Snippet;
  }

  const { onClick, label, children }: Props = $props();
</script>

<button type="button" class="fl-viewer-arrow" aria-label={label} onclick={onClick}>
  {@render children?.()}
</button>

<style>
  /* Frosted rounded navigation arrow at the edge of the viewer canvas. */
  .fl-viewer-arrow {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--fl-control-target);
    height: var(--fl-control-target);
    margin: auto var(--fl-space-4);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-viewer-panel) 78%, transparent);
    backdrop-filter: var(--fl-material-blur);
    color: var(--fl-viewer-text);
    opacity: 0.6;
    cursor: pointer;
    transition: opacity var(--fl-motion) var(--fl-ease);
  }

  .fl-viewer-arrow:hover,
  .fl-viewer-arrow:focus-visible {
    opacity: 1;
  }

  :global(.chrome-hidden) .fl-viewer-arrow {
    opacity: 0;
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  .fl-viewer-arrow:focus-visible {
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: var(--fl-focus-offset);
  }

  /* Hide visual arrow on touch-only viewports while keeping it reachable for assistive tech. */
  @media (hover: none) and (pointer: coarse) {
    .fl-viewer-arrow:not(:focus-visible) {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: 0;
      overflow: hidden;
      clip-path: inset(50%);
      border: 0;
    }
  }

  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-viewer-arrow {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
      opacity: 1;
    }
  }
</style>
