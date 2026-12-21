<script lang="ts">
  import type { ComponentProps } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import FormatMessage from '$lib/elements/FormatMessage.svelte';

  type Props = {
    key: Translations;
    values: ComponentProps<typeof FormatMessage>['values'];
  };

  const { key, values }: Props = $props();
</script>

<FormatMessage {key} {values}>
  {#snippet children({ tag, message })}
    {#if tag === 'b'}<strong>{message}</strong>{/if}
  {/snippet}
</FormatMessage>
