<script lang="ts">
  import { t } from 'svelte-i18n';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import FormatMessage from '$lib/elements/FormatMessage.svelte';
  import { releaseNotesUrl } from '$lib/frameleaf/version-check';

  interface Props {
    serverVersion: string;
    releaseVersion: string;
    onClose: () => void;
  }

  let { serverVersion, releaseVersion, onClose }: Props = $props();

  let open = $state(true);

  const changelogHref = $derived(releaseNotesUrl(releaseVersion));
</script>

<!-- Announces a newer Frameleaf release to administrators with a link to its GitHub release notes. -->
<Dialog title={$t('frameleaf_version_announcement_title')} closeLabel={$t('close')} bind:open onClosed={onClose}>
  <p class="announcement-body">
    <FormatMessage key="version_announcement_message">
      {#snippet children({ tag, message })}
        {#if tag === 'link'}
          <a href={changelogHref} target="_blank" rel="noopener noreferrer">{message}</a>
        {:else if tag === 'code'}
          <code>{message}</code>
        {/if}
      {/snippet}
    </FormatMessage>
  </p>

  <dl class="version-comparison">
    <div>
      <dt>{$t('server_version')}</dt>
      <dd><code>{serverVersion}</code></dd>
    </div>
    <div>
      <dt>{$t('latest_version')}</dt>
      <dd><code>{releaseVersion}</code></dd>
    </div>
  </dl>

  {#snippet actions()}
    <button type="button" class="button primary" data-initial-focus onclick={() => (open = false)}>
      {$t('acknowledge')}
    </button>
  {/snippet}
</Dialog>

<style>
  .announcement-body {
    margin: 0;
    font-size: var(--fl-font-size);
  }

  .announcement-body a {
    color: var(--fl-text);
    text-decoration: underline;
  }

  .version-comparison {
    margin: var(--fl-space-4) 0 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--fl-space-3) var(--fl-space-4);
    padding: var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
  }

  .version-comparison div {
    display: grid;
    gap: 1px; /* fl-tokens-allow: hairline spacing below 2px token step */
  }

  .version-comparison dt {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    text-transform: uppercase;
    letter-spacing: 0.4px;
  }

  .version-comparison dd {
    margin: 0;
    font-size: var(--fl-font-small);
  }
</style>
