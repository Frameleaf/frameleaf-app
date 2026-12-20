<script lang="ts">
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PublicShellFrame from '$lib/components/frameleaf/PublicShellFrame.svelte';
  import { withBase } from '$lib/utils/base-path';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiClockOutline, mdiLinkOff } from '@mdi/js';
  import { t, type Translations } from 'svelte-i18n';

  type ErrorPresentation = {
    icon: string;
    title: Translations;
    body: Translations;
    allowRetry: boolean;
  };

  const pageError = $derived(page.error as { code?: string | number; reason?: string } | null);
  const statusCode = $derived(Number(pageError?.code ?? page.status));

  const presentation = $derived.by((): ErrorPresentation => {
    if (!statusCode || statusCode >= 500) {
      return {
        icon: mdiAlertCircleOutline,
        title: 'frameleaf_error_server_title',
        body: 'frameleaf_error_server_body',
        allowRetry: true,
      };
    }
    if (pageError?.reason === 'expired') {
      return {
        icon: mdiClockOutline,
        title: 'frameleaf_public_expired_title',
        body: 'frameleaf_public_expired_body',
        allowRetry: false,
      };
    }
    return {
      icon: mdiLinkOff,
      title: 'frameleaf_public_unavailable_title',
      body: 'frameleaf_public_unavailable_body',
      allowRetry: false,
    };
  });

  const handleRetry = () => location.reload();
  const handleGoHome = () => location.assign(withBase('/'));
</script>

<svelte:head>
  <title>{$t(presentation.title)}</title>
</svelte:head>

<PublicShellFrame hero footer={presentation.allowRetry}>
  <div class="pv-state" role="status">
    <Icon icon={presentation.icon} size="40" aria-hidden={true} />
    <h1>{$t(presentation.title)}</h1>
    <p>{$t(presentation.body)}</p>
    {#if presentation.allowRetry}
      <Button variant="primary" onclick={handleRetry}>{$t('frameleaf_public_try_again')}</Button>
    {:else}
      <Button onclick={handleGoHome}>{$t('frameleaf_public_go_home')}</Button>
    {/if}
  </div>
</PublicShellFrame>

<style>
  .pv-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    width: 100%;
    max-width: 380px;
    margin: 0 auto;
    padding: var(--fl-space-10) var(--fl-space-8);
    text-align: center;
    color: var(--fl-muted);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .pv-state > :global(svg) {
    margin-bottom: var(--fl-space-2);
    color: var(--fl-muted);
  }
  .pv-state h1 {
    margin: 0;
    color: var(--fl-text);
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.02em;
  }
  .pv-state p {
    margin: 0 0 var(--fl-space-3);
    font-size: 13px;
    line-height: 1.55;
  }
</style>
