<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import type { Component } from 'svelte';

  /** Holds an editor as the viewer does: `asset` moves on to the next item, and each item gets its own editor. */
  let { Editor, asset, ...rest }: { Editor: Component<never>; asset: AssetResponseDto } & Record<string, unknown> =
    $props();
  // each editor has its own props; the viewer passes them as they are
  const Shown = $derived(Editor as unknown as Component<Record<string, unknown>>);
</script>

{#key asset.id}
  <Shown {asset} {...rest} />
{/key}
