<script lang="ts">
  import PhotographyPage from '../../routes/(user)/photography/+page.svelte';
  import type { PageData } from '../../routes/(user)/photography/$types';
  import { provideUserShell } from '$lib/components/layouts/user-shell.svelte';
  import UserShell from '$lib/components/layouts/UserShell.svelte';

  /** The Clients page inside the shell, as `(user)/+layout.svelte` draws it. */
  const shell = provideUserShell();
  const data = { meta: { title: 'Clients' }, place: { section: 'shoots' } } as unknown as PageData;
</script>

<UserShell page={shell.current}><PhotographyPage {data} /></UserShell>
