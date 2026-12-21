<script lang="ts">
  import AccountSetupTool from '$lib/components/frameleaf/setup/AccountSetupTool.svelte';
  import FirstRunSetup from '$lib/components/frameleaf/setup/FirstRunSetup.svelte';
  import { loadLocalSetup, resumeSetup } from '$lib/frameleaf/first-run-setup';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const resumedSetup = $derived.by(() => {
    if (data.mode !== 'setup' || !data.flow) {
      return null;
    }
    return resumeSetup(data.flow, { server: data.saved?.progress, local: loadLocalSetup(data.flow) }, data.signedIn);
  });
</script>

{#if data.mode === 'setup' && data.flow && resumedSetup}
  {#key data.flow}
    <FirstRunSetup initial={resumedSetup} authenticated={data.signedIn} />
  {/key}
{:else}
  <AccountSetupTool continueTo={data.mode === 'account' ? data.continueTo : undefined} />
{/if}
