<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import type { Snippet } from 'svelte';

  /** An empty Prints & books list (mock `Empty`). */
  let { icon, title, text, action }: { icon: string; title: string; text: string; action?: Snippet } = $props();
</script>

<div class="pb-empty" role="status">
  <span class="pb-empty-icon"><Icon {icon} size="28" aria-hidden={true} /></span>
  <h2>{title}</h2>
  <p>{text}</p>
  {@render action?.()}
</div>
