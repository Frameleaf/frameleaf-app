<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { Icon } from '@frameleaf/ui';
  import { mdiCloudOutline, mdiLinkVariant } from '@mdi/js';
  import { goto } from '$app/navigation';
  import { t } from 'svelte-i18n';

  /** Informative, not a sales pitch: why ordering needs the server linked, and that it costs nothing. */
  const openCloud = () => void goto(commandCenterUrl('cloud', 'cloud-account'));
</script>

<section class="pb-unlinked" aria-labelledby="pb-unlinked-title">
  <span class="pb-empty-icon"><Icon icon={mdiCloudOutline} size="28" aria-hidden={true} /></span>
  <div>
    <h2 id="pb-unlinked-title">{$t('frameleaf_prints_unlinked_title')}</h2>
    <p>{$t('frameleaf_prints_unlinked_text')}</p>
    <ul>
      <li>{$t('frameleaf_prints_unlinked_library')}</li>
      <li>{$t('frameleaf_prints_unlinked_design')}</li>
    </ul>
    <div class="pb-row">
      <Button variant="primary" onclick={openCloud}
        ><Icon icon={mdiLinkVariant} size="18" aria-hidden={true} />{$t('frameleaf_prints_link_server')}</Button
      >
      <Button onclick={openCloud}>{$t('frameleaf_prints_how_ordering_works')}</Button>
    </div>
  </div>
</section>
