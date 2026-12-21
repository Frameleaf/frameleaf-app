<script lang="ts">
  import { cleanClass } from '$lib';

  type Props = {
    alt?: string;
    preload?: boolean;
    class?: string;
  };

  const BASE_COVER_CLASS = 'size-full rounded-xl object-cover aspect-square';
  const { alt = '', preload = false, class: className }: Props = $props();

  const loadingStrategy = $derived<'eager' | 'lazy'>(preload ? 'eager' : 'lazy');
  const mergedClass = $derived(cleanClass(BASE_COVER_CLASS, className));
</script>

<enhanced:img
  src="$lib/assets/no-thumbnail.png"
  {alt}
  class={mergedClass}
  data-testid="album-image"
  draggable="false"
  loading={loadingStrategy}
  sizes="min(271px,186px)"
/>
