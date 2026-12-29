<script lang="ts">
  /** The one photo beside setup in Frameleaf 2.0. It changes with the chapter. */
  import cabin from '$lib/assets/frameleaf/auth-cabin.webp';
  import summit from '$lib/assets/frameleaf/auth-summit.webp';
  import campfire from '$lib/assets/frameleaf/setup-campfire.webp';
  import dog from '$lib/assets/frameleaf/setup-dog.webp';
  import hiking from '$lib/assets/frameleaf/setup-hiking.webp';
  import kayak from '$lib/assets/frameleaf/setup-kayak.webp';
  import type { SetupChapterId } from '$lib/frameleaf/first-run-setup';

  const PHOTOS: Record<SetupChapterId | 'tool', string> = {
    welcome: dog,
    account: cabin,
    library: summit,
    protection: campfire,
    ready: kayak,
    tool: hiking,
  };
  const { chapter }: { chapter: SetupChapterId | 'tool' } = $props();
</script>

<figure class="su2-photo" aria-hidden="true">
  {#key chapter}<img src={PHOTOS[chapter]} alt="" />{/key}
</figure>
