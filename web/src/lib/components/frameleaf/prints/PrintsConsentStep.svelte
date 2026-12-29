<script lang="ts">
  import FormatMessage from '$lib/elements/FormatMessage.svelte';
  import { PRINT_TERMS_URL, WALGREENS_TERMS_URL } from '$lib/frameleaf/prints/checkout';
  import { Icon } from '@frameleaf/ui';
  import { mdiShieldCheckOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  let {
    onAccepted,
    photoCount,
    partnerName,
    isPickup = false,
  }: {
    /** Told whether everything is accepted, at once and on every change. */
    onAccepted: (accepted: boolean) => void;
    photoCount: number;
    partnerName: string;
    isPickup?: boolean;
  } = $props();

  let sharing = $state(false);
  let rights = $state(false);
  let terms = $state(false);
  // Also clears an earlier acceptance when the step opens again: every order is agreed to on its own.
  $effect(() => onAccepted(sharing && rights && terms));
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
    {#if isPickup}
      <li>{$t('frameleaf_prints_consent_time_pickup')}</li>
      <li>{$t('frameleaf_prints_consent_licence_pickup')}</li>
      <li>
        <FormatMessage key="frameleaf_prints_consent_walgreens_terms">
          {#snippet children({ message })}
            <a href={WALGREENS_TERMS_URL} target="_blank" rel="noopener noreferrer">{message}</a>
          {/snippet}
        </FormatMessage>
      </li>
    {/if}
  </ul>
  <label class="pb-check pb-consent-check">
    <input type="checkbox" bind:checked={sharing} />
    <span>{$t('frameleaf_prints_consent_checkbox')}</span>
  </label>
  <label class="pb-check pb-consent-check">
    <input type="checkbox" bind:checked={rights} />
    <span>{$t('frameleaf_prints_consent_rights')}</span>
  </label>
  <label class="pb-check pb-consent-check">
    <input type="checkbox" bind:checked={terms} />
    <span>
      <FormatMessage key="frameleaf_prints_consent_terms">
        {#snippet children({ message })}
          <a href={PRINT_TERMS_URL} target="_blank" rel="noopener noreferrer">{message}</a>
        {/snippet}
      </FormatMessage>
    </span>
  </label>
</section>
