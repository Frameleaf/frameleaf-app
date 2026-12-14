<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SharedLinkResponseDto } from '@frameleaf/sdk';
  import { publicViewState } from './public-view-state';
  let {
    children,
    sharedLink,
    title,
    count,
    onUpload,
    onSelectAll,
    options,
    timelineManager = $bindable(),
  }: {
    children?: Snippet;
    sharedLink?: SharedLinkResponseDto;
    title?: string;
    count?: number;
    onUpload?: () => void;
    onSelectAll?: () => void;
    options?: { albumId?: string };
    timelineManager?: unknown;
  } = $props();
  $effect.pre(() => {
    if (options && !timelineManager) {
      timelineManager = publicViewState.timeline;
    }
  });
</script>

<div data-timeline-ready={!!timelineManager}>
  {#if sharedLink}
    <output data-testid="upload-offered">{sharedLink.allowUpload}</output>
    <output data-testid="public-title">{title}</output>
    <output data-testid="public-count">{count}</output>
    <button type="button" onclick={onUpload}>Upload</button>
    <button type="button" onclick={onSelectAll}>Select all</button>
  {/if}
  {#if options}<output data-testid="album-id">{options.albumId}</output>{/if}
  {@render children?.()}
</div>
