<script lang="ts">
  /**
   * "Bring everything together" (FL-176): where Google Photos and iCloud Photos imports live, as
   * pointers only. Neutral icons, no service logos; nothing starts during setup.
   */
  import FrameleafSymbol from '$lib/components/frameleaf/setup/FrameleafSymbol.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
  import { placePath } from '$lib/frameleaf/place-path';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArrowRightThin,
    mdiCellphone,
    mdiCellphoneCheck,
    mdiClockOutline,
    mdiCloudOutline,
    mdiImageMultipleOutline,
    mdiServerOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  const sources = [
    {
      id: 'google',
      title: 'frameleaf_setup_import_google',
      via: 'frameleaf_setup_import_google_via',
      body: 'frameleaf_setup_import_google_body',
      where: 'frameleaf_setup_import_google_where',
      icon: mdiImageMultipleOutline,
    },
    {
      id: 'icloud',
      title: 'frameleaf_setup_import_icloud',
      via: 'frameleaf_setup_import_icloud_via',
      body: 'frameleaf_setup_import_icloud_body',
      where: 'frameleaf_setup_import_icloud_where',
      icon: mdiCloudOutline,
    },
  ] as const;
</script>

<p class="frs-lead">{$t('frameleaf_setup_imports_lead')}</p>
<div class="frs-imports">
  {#each sources as source (source.id)}
    <article class="frs-import {source.id}">
      <div class="frs-import-art" aria-hidden="true">
        {#if look2Pages.setup}
          {#each look2Pages.setup.importPhotos[source.id] as photo, index (photo)}
            <img class="su2-import-photo" src={photo} alt="" style:--i={index} />
          {/each}
        {:else}
          {#each [0, 1, 2, 3, 4, 5] as tile (tile)}
            <span class="frs-import-tile" style:--i={tile}></span>
          {/each}
        {/if}
        <span class="frs-import-badge"><Icon icon={source.icon} size="26" /></span>
        <span class="frs-import-arrow"><Icon icon={mdiArrowRightThin} size="28" /></span>
        <span class="frs-import-target"><FrameleafSymbol /></span>
      </div>
      <div class="frs-import-copy">
        <h2>{$t(source.title)} <small>{$t(source.via)}</small></h2>
        <p>{$t(source.body)}</p>
        <!-- Plain text: until setup finishes, any link out of it only leads back here. -->
        <p class="frs-later">
          <Icon icon={mdiClockOutline} size="14" aria-hidden={true} />{look.isV2
            ? $t('frameleaf_setup2_import_where', {
                values: { place: $placePath('settings', 'frameleaf_settings2_page_import', source.title) },
              })
            : $t(source.where)}
        </p>
      </div>
    </article>
  {/each}
</div>
<!-- FL-2384: why the server importer comes before phone backup for an iCloud library. -->
<aside class="frs-icloud-tip" aria-labelledby="frs-icloud-tip">
  <div class="frs-icloud-tip-copy">
    <span class="frs-eyebrow">{$t('frameleaf_setup_import_icloud_tip')}</span>
    <h2 id="frs-icloud-tip">{$t('frameleaf_setup_import_icloud_tip_title')}</h2>
    <p>{$t('frameleaf_setup_import_icloud_tip_body')}</p>
  </div>
  <div class="frs-icloud-lanes" aria-hidden="true">
    <div class="frs-icloud-lane fast">
      <span class="frs-icloud-route">
        <Icon icon={mdiCloudOutline} size="20" />
        <Icon icon={mdiArrowRightThin} size="20" />
        <Icon icon={mdiServerOutline} size="20" />
      </span>
      <span class="frs-icloud-bar"></span>
      <span class="frs-icloud-label">
        <strong>{$t('frameleaf_setup_import_icloud_tip_server')}</strong> ·
        {$t('frameleaf_setup_import_icloud_tip_server_detail')}
      </span>
    </div>
    <div class="frs-icloud-lane slow">
      <span class="frs-icloud-route">
        <Icon icon={mdiCloudOutline} size="20" />
        <Icon icon={mdiArrowRightThin} size="20" />
        <Icon icon={mdiCellphone} size="20" />
        <Icon icon={mdiArrowRightThin} size="20" />
        <Icon icon={mdiServerOutline} size="20" />
      </span>
      <span class="frs-icloud-bar"></span>
      <span class="frs-icloud-label">
        <strong>{$t('frameleaf_setup_import_icloud_tip_phone')}</strong> ·
        {$t('frameleaf_setup_import_icloud_tip_phone_detail')}
      </span>
    </div>
  </div>
  <p class="frs-icloud-after">
    <Icon icon={mdiCellphoneCheck} size="18" aria-hidden={true} />
    <span>{$t('frameleaf_setup_import_icloud_tip_after')}</span>
  </p>
</aside>
