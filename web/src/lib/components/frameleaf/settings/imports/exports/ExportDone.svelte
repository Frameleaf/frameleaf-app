<script lang="ts">
  /**
   * A Flickr or chat-export import that finished (the approved prototype's `UploadDone`, states 04b,
   * 04c, 07b and 07c). What could not be added is listed with the server's reason, then what came in
   * without everything the source had and what was left out. Trying again is for the whole import:
   * the server tries every file that failed again.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { chatSkipped, type ExportFormat } from '$lib/frameleaf/service-imports';
  import { Route } from '$lib/route';
  import type { TakeoutItemResponseDto, TakeoutResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCheckCircleOutline,
    mdiDownload,
    mdiImageBrokenVariant,
    mdiMicrophoneOff,
    mdiTagOffOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    format,
    run,
    failed = [],
    busy = false,
    onRetry,
    onDownload,
    onAgain,
    onFinish,
  }: {
    format: ExportFormat;
    run: TakeoutResponseDto;
    /** The first few files that could not be added. */
    failed?: TakeoutItemResponseDto[];
    busy?: boolean;
    onRetry: () => void;
    onDownload: () => void;
    onAgain: () => void;
    onFinish: () => void;
  } = $props();

  const flickr = $derived(format === 'flickr');
  const missed = $derived(run.counts.failed);
  const added = $derived(run.counts.imported);
  const already = $derived(run.counts.matched);
  const withAlbums = $derived(flickr ? run.options.albums : run.options.albumPerChat !== false);
  const albums = $derived(withAlbums ? run.albums.filter((album) => album.selected || !flickr).length : 0);
  const bare = $derived(flickr ? (run.report?.missingMetadata ?? 0) : 0);
  const skipped = $derived(flickr ? 0 : chatSkipped(run.report));
  const reported = $derived(missed > 0 || bare > 0 || skipped > 0);
  const fileName = (path: string) => path.split('/').at(-1) ?? path;

  const body = $derived(
    [
      already > 0
        ? withAlbums
          ? $t('frameleaf_drive_done_already_albums', { values: { count: already } })
          : $t('frameleaf_drive_done_already', { values: { count: already } })
        : '',
      albums > 0
        ? flickr
          ? $t('frameleaf_drive_done_albums', { values: { count: albums } })
          : $t('frameleaf_chat_done_albums', { values: { count: albums } })
        : '',
      $t('frameleaf_export_unchanged'),
    ]
      .filter(Boolean)
      .join(' '),
  );
</script>

<Hero
  label={$t('frameleaf_takeout_step_import')}
  tone={missed > 0 ? 'warn' : 'good'}
  icon={missed > 0 ? mdiAlertCircleOutline : mdiCheckCircleOutline}
  title={missed > 0
    ? $t('frameleaf_drive_done_partial_title', { values: { count: added, missed } })
    : $t('frameleaf_drive_done_title', { values: { count: added } })}
  {body}
>
  {#snippet actions()}
    <Button variant="primary" onclick={() => goto(Route.recentlyAdded())}>{$t('frameleaf_drive_see_new')}</Button>
  {/snippet}
</Hero>

{#if reported}
  <Section
    title={$t('frameleaf_export_report_title')}
    description={flickr ? $t('frameleaf_flickr_report_description') : $t('frameleaf_chat_report_description')}
  >
    <ItemList>
      {#each failed as item (item.id)}
        <Item
          icon={mdiImageBrokenVariant}
          quiet
          name={fileName(item.path)}
          detail={item.error ?? undefined}
          tone="warn"
          status={$t('frameleaf_drive_not_added')}
        >
          {#snippet action()}
            <Button disabled={busy} onclick={onRetry}>{$t('frameleaf_drive_try_again')}</Button>
          {/snippet}
        </Item>
      {/each}
      {#if bare > 0}
        <Item
          icon={mdiTagOffOutline}
          quiet
          name={$t('frameleaf_flickr_report_bare', { values: { count: bare } })}
          detail={$t('frameleaf_flickr_bare_body_short')}
          status={$t('frameleaf_export_report_added')}
        />
      {/if}
      {#if skipped > 0}
        <Item
          icon={mdiMicrophoneOff}
          quiet
          name={$t('frameleaf_chat_report_skipped', { values: { count: skipped } })}
          detail={$t('frameleaf_chat_skipped_detail')}
          status={$t('frameleaf_chat_report_skipped_status')}
        />
      {/if}
    </ItemList>
    {#if missed > failed.length}
      <p class="more">{$t('frameleaf_drive_and_more', { values: { count: missed - failed.length } })}</p>
    {/if}
  </Section>
{/if}

<Section title={$t('frameleaf_export_next_title')}>
  <DriveFoot>
    {#snippet back()}
      <Button disabled={busy} onclick={onDownload}>
        <Icon icon={mdiDownload} size="18" aria-hidden />
        {$t('frameleaf_export_download_report')}
      </Button>
    {/snippet}
    <Button onclick={onAgain}>{$t('frameleaf_export_import_another')}</Button>
    <Button variant="primary" onclick={onFinish}>{$t('done')}</Button>
  </DriveFoot>
</Section>

<style>
  .more {
    margin: 0;
    padding: var(--fl-space-3) 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
</style>
