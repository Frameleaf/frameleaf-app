<script lang="ts">
  import type { MapLook2, MapTarget } from '$lib/components/frameleaf/MapScreen.svelte';
  import type { UserPlaceResponseDto } from '@frameleaf/sdk';
  import { atlasMapStub } from './atlas-map-stub';

  // Stands in for MapScreen under look2/AtlasMap: a map needs WebGL, which jsdom does not have.
  let { look2 }: { look2: MapLook2 } = $props();
  // svelte-ignore state_referenced_locally
  atlasMapStub.look2 = look2;
  export const show = (target: MapTarget) => atlasMapStub.show(target);
  export const refresh = () => atlasMapStub.refresh();
  export const nameAt = (latitude: number, longitude: number) => atlasMapStub.nameAt(latitude, longitude);
  export const changeAt = (place: UserPlaceResponseDto) => atlasMapStub.changeAt(place);
</script>

<div data-testid="map-{look2.mode}">
  {@render look2.controls?.()}
  {@render look2.card?.()}
</div>
