<script lang="ts">
  import { appPath, withBase } from '$lib/utils/base-path';
  let { pathname }: { pathname: string } = $props();

  // Settings must remain usable even when the administrator's CSS hides the rest of the app.
  const settings = $derived(
    ['/user-settings', '/admin'].some((root) => appPath(pathname) === root || appPath(pathname).startsWith(`${root}/`)),
  );
</script>

<svelte:head>
  {#if !settings}
    <link rel="stylesheet" href={withBase('/custom.css')} />
  {/if}
</svelte:head>
