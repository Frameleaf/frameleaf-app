<script lang="ts">
  /**
   * Why Clients can't email yet, with the two settings it needs (FL-2116). Both belong to the server, so only an
   * administrator gets the links; anyone else is told who to ask.
   * They open in a new tab: this also shows inside a campaign or contract being written.
   */
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { t } from 'svelte-i18n';

  let { message }: { message: string } = $props();
</script>

<p role="status">
  {message}
  {#if authManager.authenticated && authManager.user.isAdmin}
    <a href={commandCenterUrl('notifications', 'notifications')} target="_blank" rel="noopener"
      >{$t('frameleaf_cc_section_email')}</a
    >
    ·
    <a href={commandCenterUrl('server', 'server')} target="_blank" rel="noopener"
      >{$t('frameleaf_remote_public_url_title')}</a
    >
  {:else}
    {$t('frameleaf_clients_ask_administrator')}
  {/if}
</p>

<style>
  p {
    margin: 0;
    color: var(--fl-muted);
  }
  a {
    color: var(--fl-accent);
    text-decoration: underline;
  }
</style>
