<script lang="ts">
  import type { Snippet } from 'svelte';

  /** Stands in for `LibraryView`: shows the timeline options it was given and renders the page's slots. */
  let {
    options,
    downloadFileName,
    children,
    subheader,
    toolbarStart,
    empty,
  }: {
    options?: Record<string, unknown>;
    downloadFileName?: string;
    children?: Snippet;
    subheader?: Snippet;
    toolbarStart?: Snippet;
    empty?: Snippet;
  } = $props();
</script>

<output data-testid="library-options" data-download-name={downloadFileName}>{JSON.stringify(options)}</output>
{@render children?.()}
{@render subheader?.()}
<div data-testid="library-toolbar-start">{@render toolbarStart?.()}</div>
<div data-testid="library-empty">{@render empty?.()}</div>
