<script lang="ts">
  /** An empty or waiting state inside a section: an icon or a spinner, what it is, and what to do (`.ic-empty`). */
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import { Icon } from '@frameleaf/ui';
  import type { Snippet } from 'svelte';

  let {
    icon,
    waiting = false,
    title,
    body,
    actions,
  }: {
    icon?: string;
    /** Something is being waited for: a spinner takes the icon's place and the title is announced. */
    waiting?: boolean;
    title: string;
    body?: string;
    actions?: Snippet;
  } = $props();
</script>

<div class="drive-empty" role={waiting ? 'status' : undefined}>
  {#if waiting}
    <Spinner size={32} decorative />
  {:else if icon}
    <span class="icon" aria-hidden="true"><Icon {icon} size="32" /></span>
  {/if}
  <h3>{title}</h3>
  {#if body}<p>{body}</p>{/if}
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</div>

<style>
  .drive-empty {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-6) var(--fl-space-4) var(--fl-space-10);
    text-align: center;
  }
  .icon {
    display: inline-flex;
    color: var(--fl-muted);
  }
  h3 {
    margin: 0;
    font-size: var(--fl-font-headline);
    font-weight: 600;
  }
  p {
    max-width: 52ch;
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-2);
  }
  .actions :global(.fl-control) {
    min-height: 40px;
    padding-inline: var(--fl-space-4);
  }
  @container kit (max-width: 620px) {
    .drive-empty {
      padding: var(--fl-space-6) 0;
    }
    .actions :global(.fl-control) {
      min-height: 44px;
    }
  }
</style>
