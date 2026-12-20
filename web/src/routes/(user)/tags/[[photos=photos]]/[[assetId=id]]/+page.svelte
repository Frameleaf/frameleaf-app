<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { scrollMemory, scrollMemoryClearer } from '$lib/actions/scroll-memory';
  import TagIndex from '$lib/components/frameleaf/tags/TagIndex.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { buildTagTree, tagAndDescendantIds, tagAtPath } from '$lib/frameleaf/tag-tree';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetInfo } from '@frameleaf/sdk';
  import { Theme as UiTheme, themeManager } from '@frameleaf/ui';
  import { onDestroy } from 'svelte';
  import type { PageData as TagsPageData } from './$types';

  const MAX_INCREMENTAL_TAG_CHECKS = 12;

  const { data }: { data: TagsPageData } = $props();

  let unmounted = false;
  onDestroy(() => {
    unmounted = true;
  });

  const tagTree = $derived(buildTagTree(data.tags, data.statistics));
  const selectedTag = $derived(tagAtPath(tagTree, data.path));
  const ActiveTagLibrary = $derived(data.TagLibrary);
  const availableTagOptions = $derived(data.tags.map((tag) => ({ id: tag.id, name: tag.value })));
  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  let timeline = $state<TimelineManager | undefined>(undefined);

  function reloadTags(): void {
    void invalidateAll();
  }

  async function handleTagMutations(assetIds: string[]): Promise<void> {
    reloadTags();
    if (!selectedTag || !timeline || assetIds.length > MAX_INCREMENTAL_TAG_CHECKS) {
      return;
    }

    const activeTimeline = timeline;
    const activeTagId = selectedTag.id;
    const isSameSession = authManager.captureSession();
    const descendantIds = new Set(tagAndDescendantIds(selectedTag));

    try {
      const updatedAssets = await Promise.all(assetIds.map((assetId) => getAssetInfo({ id: assetId })));
      if (unmounted || !isSameSession() || timeline !== activeTimeline || selectedTag?.id !== activeTagId) {
        return;
      }

      const detachedIds = updatedAssets
        .filter((asset) => (asset.tags ?? []).every((tag) => !descendantIds.has(tag.id)))
        .map((asset) => asset.id);

      if (detachedIds.length > 0) {
        activeTimeline.removeAssets(detachedIds);
      }
    } catch {
      // Tag counts are already invalidating; the grid will sync on next load.
    }
  }
</script>

<OnEvents
  onAssetsTag={handleTagMutations}
  onAssetsDelete={reloadTags}
  onAssetsArchive={reloadTags}
  onAssetsUnarchive={reloadTags}
/>

{#if selectedTag && ActiveTagLibrary}
  <PageShell scrollbar={false} use={[[scrollMemoryClearer, { routeStartsWith: Route.tags() }]]}>
    <ActiveTagLibrary
      node={selectedTag}
      tree={tagTree}
      tagOptions={availableTagOptions}
      bind:timelineManager={timeline}
      onMutated={reloadTags}
    />
  </PageShell>
{:else}
  <PageShell scrollbar use={[[scrollMemory, { routeStartsWith: Route.tags() }]]}>
    <SurfaceTheme theme={surfaceTheme}>
      <div class="tags-surface">
        <TagIndex tree={tagTree} />
      </div>
    </SurfaceTheme>
  </PageShell>
{/if}

<style>
  .tags-surface {
    min-height: calc(100dvh - var(--fl-topbar-height) - 1rem);
  }

  @media (max-width: 767px) {
    .tags-surface {
      min-height: calc(100dvh - var(--fl-topbar-height-phone) - 0.5rem - max(0.5rem, var(--fl-tabbar-space, 0px)));
    }
  }
</style>
