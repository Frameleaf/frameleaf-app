<script lang="ts">
  /**
   * FL-2371: on a page where a password is typed before sign-in. Opened at the plain `http://`
   * home address, it moves to the server's secure address once that answers from this device; when
   * it does not, it stays and says so in one quiet line.
   */
  import { LOCAL_HTTPS_GUIDE, switchToLocalHttps } from '$lib/frameleaf/local-https';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** `floating`: on a page with no card to sit under (first-run setup), the line rests at the foot of the window. */
  let { floating = false }: { floating?: boolean } = $props();

  let unreachable = $state(false);

  onMount(() => {
    void switchToLocalHttps(serverConfigManager.value.frameleaf.localHttps).then((result) => {
      unreachable = result === 'unreachable';
    });
  });
</script>

{#if unreachable}
  <p class="auth-note local-https-note" class:is-floating={floating} data-testid="local-https-unreachable">
    {$t('frameleaf_local_https_unreachable')}
    <a class="auth-link" href={LOCAL_HTTPS_GUIDE} target="_blank" rel="noreferrer"
      >{$t('frameleaf_local_https_unreachable_link')}</a
    >
  </p>
{/if}

<style>
  .local-https-note {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .local-https-note.is-floating {
    position: fixed;
    inset-inline: var(--fl-space-4);
    bottom: var(--fl-space-3);
    z-index: 1;
    text-align: center;
  }
</style>
