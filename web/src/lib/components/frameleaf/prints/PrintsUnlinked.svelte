<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { readCloudLink, type CloudLinkSummary } from '$lib/frameleaf/cloud-link-state';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiCloudOffOutline, mdiCloudOutline, mdiLinkVariant } from '@mdi/js';
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Informative, not a sales pitch: why ordering needs the server linked, and that it costs nothing. FL-2347: a link
   * Frameleaf Cloud ended reads as ended, as the account menu and Create read it (`readCloudLink`), with Link again.
   */
  const openCloud = () => void goto(commandCenterUrl('cloud', 'cloud-account'));

  /** The link as the account menu reads it, for an administrator: unknown (null) until it is read. */
  let link = $state<CloudLinkSummary | null>(null);
  const ended = $derived(link?.revoked ?? false);

  onMount(() => {
    let alive = true;
    if (authManager.user.isAdmin) {
      void readCloudLink()
        .then((read) => {
          if (alive) {
            link = read;
          }
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  });
</script>

<section class="pb-unlinked" aria-labelledby="pb-unlinked-title">
  <span class="pb-empty-icon"
    ><Icon icon={ended ? mdiCloudOffOutline : mdiCloudOutline} size="28" aria-hidden={true} /></span
  >
  <div>
    {#if link?.revoked}
      <h2 id="pb-unlinked-title">{$t('frameleaf_cloud_revoked_title')}</h2>
      <p>{link.revokedReason || $t('frameleaf_cloud_revoked_no_reason')} {$t('frameleaf_cloud_revoked_help')}</p>
      <ul>
        <li>{$t('frameleaf_prints_unlinked_text')}</li>
        <li>{$t('frameleaf_prints_unlinked_library')}</li>
      </ul>
    {:else}
      <h2 id="pb-unlinked-title">{$t('frameleaf_prints_unlinked_title')}</h2>
      <p>{$t('frameleaf_prints_unlinked_text')}</p>
      <ul>
        <li>{$t('frameleaf_prints_unlinked_library')}</li>
        <li>{$t('frameleaf_prints_unlinked_design')}</li>
      </ul>
    {/if}
    <div class="pb-row">
      <Button variant="primary" onclick={openCloud}
        ><Icon icon={mdiLinkVariant} size="18" aria-hidden={true} />{$t(
          ended ? 'frameleaf_cloud_link_again' : 'frameleaf_prints_link_server',
        )}</Button
      >
      <Button onclick={openCloud}>{$t('frameleaf_prints_how_ordering_works')}</Button>
    </div>
  </div>
</section>
