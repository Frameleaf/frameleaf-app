<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import type { Component } from 'svelte';

  /** Holds an editor as the viewer does: `asset` moves on to the next item, and each item gets its own editor. */
  let { Editor, asset, ...rest }: { Editor: Component<any>; asset: AssetResponseDto } & Record<string, unknown> =
    $props();
</script>

{#key asset.id}
  <Editor {asset} {...rest} />
{/key}
