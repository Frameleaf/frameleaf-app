<script lang="ts">
  import type { Snippet } from 'svelte';

  type LayoutStubProps = {
    buttons?: Snippet;
    children?: Snippet;
  };

  const { buttons, children }: LayoutStubProps = $props();
</script>

<section>
  {#if buttons}{@render buttons()}{/if}
  {#if children}{@render children()}{/if}
</section>
