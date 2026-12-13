<script lang="ts">
  /** The foot of a step: the way back on the left, the note and the way forward on the right (`.ic-foot`). */
  import type { Snippet } from 'svelte';

  let { back, children }: { back?: Snippet; children?: Snippet } = $props();
</script>

<div class="drive-foot">
  {#if back}<div class="back">{@render back()}</div>{/if}
  {#if children}<div class="forward">{@render children()}</div>{/if}
</div>

<style>
  .drive-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3) var(--fl-space-4);
    padding: var(--fl-space-5) 0 var(--fl-space-6);
    border-top: 1px solid var(--fl-border);
  }
  .back,
  .forward {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .forward {
    justify-content: flex-end;
    margin-inline-start: auto;
  }
  .drive-foot :global(.fl-control) {
    min-height: 40px;
    padding-inline: var(--fl-space-4);
  }
  .drive-foot :global(.note) {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  @container kit (max-width: 620px) {
    .drive-foot {
      padding: var(--fl-space-4) 0;
    }
    .back,
    .forward {
      width: 100%;
    }
    .drive-foot :global(.fl-control) {
      flex: 1 1 100%;
      min-height: 44px;
    }
    .drive-foot :global(.note) {
      flex: 1 1 100%;
    }
  }
</style>
