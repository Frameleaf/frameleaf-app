<script lang="ts">
  import { ownPreferencesPending } from '$lib/components/frameleaf/settings/own-preferences-pending.svelte';

  let value = $state('');
  $effect(() => (value ? ownPreferencesPending.hold() : undefined));
</script>

<input aria-label="Nickname" bind:value />
