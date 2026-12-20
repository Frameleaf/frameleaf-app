<script lang="ts">
  import { cleanClass } from '$lib';

  interface Props {
    alt?: string;
    preload?: boolean;
    class?: string;
  }

  const { alt = '', preload = false, class: extraClass }: Props = $props();

  const loadingMode = $derived<'eager' | 'lazy'>(preload ? 'eager' : 'lazy');
  const imageClasses = $derived(cleanClass('size-full rounded-xl object-cover aspect-square', extraClass));
</script>

<enhanced:img
  src="$lib/assets/no-thumbnail.png"
  {alt}
  class={imageClasses}
  data-testid="album-image"
  draggable="false"
  loading={loadingMode}
  sizes="min(271px,186px)"
/>
