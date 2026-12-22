<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiShieldCheckOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    accepted = $bindable(false),
    photoCount,
    partnerName,
    isPickup = false,
  }: {
    accepted?: boolean;
    photoCount: number;
    partnerName: string;
    isPickup?: boolean;
  } = $props();
</script>

<section class="pb-consent" aria-labelledby="pb-consent-title">
  <div class="pb-consent-head">
    <Icon icon={mdiShieldCheckOutline} size="20" aria-hidden={true} />
    <h3 id="pb-consent-title">{$t('frameleaf_prints_consent_title')}</h3>
  </div>
  <ul class="pb-consent-list">
    <li>
      {$t('frameleaf_prints_consent_share_count', {
        values: { count: photoCount, partner: partnerName },
      })}
    </li>
    <li>{$t('frameleaf_prints_consent_exif_stripped')}</li>
    <li>
      {isPickup ? $t('frameleaf_prints_consent_retention_pickup') : $t('frameleaf_prints_consent_retention_delivery')}
    </li>
  </ul>
  <label class="pb-check pb-consent-check">
    <input type="checkbox" bind:checked={accepted} />
    <span>{$t('frameleaf_prints_consent_checkbox')}</span>
  </label>
</section>
