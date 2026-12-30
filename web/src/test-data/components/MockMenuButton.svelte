<script lang="ts">
  import { sidebarStore } from '$lib/stores/sidebar.svelte';

  let { hasRail }: { hasRail?: boolean } = $props();
</script>

{#if hasRail}<button type="button" id="top-menu-button" onclick={() => sidebarStore.toggle()}>Main menu</button>{/if}
