<script lang="ts">
  import Portal from '$lib/elements/Portal.svelte';
  import '$lib/frameleaf/look2-library.css';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';

  /**
   * The top of a 2.0 page that leads with one photo (FL-2489: a place, a memory), drawn as the Library's cover is
   * (LibraryCover, look2-library.css): behind the top bar and the sidebar, scrolling away with the page.
   */
  let {
    assetId,
    title,
    over,
    line,
    heading,
    fitted = false,
    children,
  }: {
    assetId: string | null | undefined;
    title: string;
    over?: string;
    line?: string;
    /** The page's own `h1` in place of `title`, where the name can be edited (an album's). */
    heading?: Snippet;
    /** The picture ends where this does, for a page whose photos follow at once (as LibraryCover's). */
    fitted?: boolean;
    children?: Snippet;
  } = $props();

  let head = $state<HTMLElement>();
  let art = $state<HTMLElement>();
  let height = $state(0);
  $effect(() => {
    if (!assetId) {
      return;
    }
    document.documentElement.dataset.flCover = '';
    return () => delete document.documentElement.dataset.flCover;
  });
  $effect(() => {
    if (!art || !head) {
      return;
    }
    const element = art;
    let scroller = head.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    const follow = () => {
      const top = scroller?.scrollTop ?? 0;
      element.style.translate = `0 ${-Math.min(top, element.offsetHeight)}px`;
      element.style.opacity = String(Math.max(0, 1 - top / 420));
    };
    follow();
    scroller?.addEventListener('scroll', follow, { passive: true });
    return () => scroller?.removeEventListener('scroll', follow);
  });
</script>

<div class="fl2-cover-title" class:has-picture={!!assetId} bind:this={head} bind:offsetHeight={height}>
  {#if over}<p class="fl2-cover-over">{over}</p>{/if}
  {#if heading}{@render heading()}{:else}<h1>{title}</h1>{/if}
  {#if line}<p>{line}</p>{/if}
  {@render children?.()}
</div>

{#if assetId}
  <Portal target="body">
    <div
      class="fl2-cover"
      bind:this={art}
      style:max-height={fitted && height > 0 ? `calc(var(--fl-topbar-height-phone) + ${height}px)` : undefined}
      aria-hidden="true"
    >
      <img src={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Preview })} alt="" draggable="false" />
    </div>
  </Portal>
{/if}

<style>
  /* The page's own surface lets the photo behind it through, as the Library does. */
  :global(:root[data-look='2'][data-fl-cover] .frameleaf:has(.fl2-cover-title.has-picture)) {
    background: none;
  }
</style>
