<script lang="ts">
  import TidyLane from '$lib/components/frameleaf/tidy/TidyLane.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
</script>

<UserPageLayout>
  {#key data.lane}
    <TidyLane lane={data.lane} />
  {/key}
</UserPageLayout>
