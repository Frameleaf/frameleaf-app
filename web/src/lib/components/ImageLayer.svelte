<script lang="ts">
  import Image from '$lib/components/Image.svelte';
  import type { AdaptiveImageLoader, ImageQuality } from '$lib/utils/adaptive-image-loader.svelte';

  interface Props {
    adaptiveImageLoader: AdaptiveImageLoader;
    quality: ImageQuality;
    src: string | undefined;
    alt?: string;
    role?: string;
    ref?: HTMLImageElement;
    width: string;
    height: string;
  }

  let { adaptiveImageLoader, quality, src, alt = '', role, ref = $bindable(), width, height }: Props = $props();

  const handleStart = () => adaptiveImageLoader.onStart(quality);
  const handleLoad = () => adaptiveImageLoader.onLoad(quality);
  const handleError = () => adaptiveImageLoader.onError(quality);
</script>

{#key adaptiveImageLoader}
  <div class="absolute top-0" style:width style:height>
    <Image
      {src}
      {alt}
      {role}
      draggable={false}
      data-testid={quality}
      class="pointer-events-auto size-full bg-transparent"
      onStart={handleStart}
      onLoad={handleLoad}
      onError={handleError}
      bind:ref
    />
  </div>
{/key}
