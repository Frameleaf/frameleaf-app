<script lang="ts">
  // FL-2309: stands in for svelte-maplibre's `GeoJSON` and records the source options it is given.
  import { setGeoJsonStubProps } from './map-libre-stub';

  const props: Record<string, unknown> = $props();

  $effect(() => {
    setGeoJsonStubProps({ id: props.id, data: props.data, promoteId: props.promoteId });
  });
</script>
