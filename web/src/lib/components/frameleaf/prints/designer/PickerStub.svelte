<script lang="ts">
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';

  /** Stands in for the photo picker in specs: picks a Locked photo and two others. */
  let { onPick }: { onPick: (photos: PrintPhoto[]) => void } = $props();
  const photo = (id: string, extra = {}) => ({ id, name: id, width: 4000, height: 3000, ...extra }) as PrintPhoto;
</script>

<button type="button" onclick={() => onPick([photo('locked', { secret: true }), photo('x'), photo('y')])}
  >pick three</button
>
