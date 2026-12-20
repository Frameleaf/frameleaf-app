<script lang="ts">
  import { cleanClass } from '$lib';
  import BrokenAsset from '$lib/components/assets/BrokenAsset.svelte';

  interface Props {
    alt?: string;
    preload?: boolean;
    src: string;
    class?: string;
  }

  const { alt, preload = false, src, class: extraClass }: Props = $props();

  let loadFailed = $state(false);

  $effect.pre(() => {
    void src;
    loadFailed = false;
  });

  const loadingMode = $derived<'eager' | 'lazy'>(preload ? 'eager' : 'lazy');
  const imageClasses = $derived(cleanClass('size-full rounded-xl object-cover aspect-square', extraClass));
</script>

{#if loadFailed}
  <BrokenAsset hideMessage class="aspect-square rounded-xl" />
{:else}
  <img
    {src}
    {alt}
    class={imageClasses}
    data-testid="album-image"
    draggable="false"
    loading={loadingMode}
    onerror={() => {
      loadFailed = true;
    }}
  />
{/if}
