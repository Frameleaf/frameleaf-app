<script lang="ts">
  /**
   * What every export page says under its upload box and before its import (the approved prototype's
   * `BetaNote`, `Unchanged` and `LeaveNote`): why the source is Beta, that the export file is not
   * changed, and whether the page has to stay open.
   */
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import type { ExportFormat } from '$lib/frameleaf/service-imports';
  import { mdiFlaskOutline, mdiLaptop, mdiShieldCheckOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    beta,
    unchanged,
    leave,
  }: {
    /** "Importing from Flickr is new", with what always arrives. */
    beta?: ExportFormat;
    /** Nothing changes at this source either. */
    unchanged?: ExportFormat;
    /** `uploading` while only the upload keeps the person here. */
    leave?: 'uploading' | 'server';
  } = $props();

  const BETA = {
    flickr: 'frameleaf_export_beta_title_flickr',
    whatsapp: 'frameleaf_export_beta_title_whatsapp',
    telegram: 'frameleaf_export_beta_title_telegram',
  } as const;
  const UNCHANGED = {
    flickr: 'frameleaf_export_unchanged_body_flickr',
    whatsapp: 'frameleaf_export_unchanged_body_whatsapp',
    telegram: 'frameleaf_export_unchanged_body_telegram',
  } as const;
</script>

<div class="notes">
  {#if leave}
    <Notice
      icon={mdiLaptop}
      title={leave === 'uploading' ? $t('frameleaf_export_keep_open_title') : $t('frameleaf_export_leave_title')}
    >
      {leave === 'uploading' ? $t('frameleaf_export_keep_open_body') : $t('frameleaf_export_leave_body')}
    </Notice>
  {/if}
  {#if beta}
    <Notice icon={mdiFlaskOutline} title={$t(BETA[beta])}>
      {beta === 'flickr' ? $t('frameleaf_export_beta_body') : $t('frameleaf_export_beta_body_videos')}
    </Notice>
  {/if}
  {#if unchanged}
    <Notice icon={mdiShieldCheckOutline} title={$t('frameleaf_export_unchanged')}>
      {$t(UNCHANGED[unchanged])}
    </Notice>
  {/if}
</div>

<style>
  .notes {
    display: grid;
    gap: var(--fl-space-5);
    padding-bottom: var(--fl-space-6);
  }
</style>
