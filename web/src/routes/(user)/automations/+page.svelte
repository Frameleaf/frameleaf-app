<script lang="ts">
  import { page } from '$app/state';
  import AutomationsHome from '$lib/components/frameleaf/automations/AutomationsHome.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';

  const param = (name: string) => page.url.searchParams.get(name) ?? undefined;
</script>

<UserPageLayout>
  <AutomationsHome
    automation={param('automation')}
    template={param('template')}
    workflowQuery={param('workflowQuery')}
    workflowName={param('workflowName')}
    workflowAlbum={param('workflowAlbum')}
  />
</UserPageLayout>
