<script lang="ts">
  /**
   * An import that finished (FL-1016; the approved prototype's `Done`, states 09a and 09b). What
   * could not be added is listed with the server's reason. Trying again is for the whole import: the
   * server tries every file it could not add and never adds one twice.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { driveChoice, driveName, nightlyKey, type DriveSource } from '$lib/frameleaf/cloud-drives';
  import { Route } from '$lib/route';
  import type { ImportConnectionResponseDto, TakeoutItemResponseDto, TakeoutResponseDto } from '@frameleaf/sdk';
  import { mdiAlertCircleOutline, mdiCheckCircleOutline, mdiImageBrokenVariant } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    source,
    connection,
    run,
    failed = [],
    unlisted = false,
    busy = false,
    onDaily,
    onRetry,
    onList,
    onOpen,
    onFinish,
  }: {
    source: DriveSource;
    connection: ImportConnectionResponseDto;
    run: TakeoutResponseDto;
    /** The first few files that could not be added. */
    failed?: TakeoutItemResponseDto[];
    /** Which files could not be added could not be read. */
    unlisted?: boolean;
    busy?: boolean;
    onDaily: (daily: boolean) => void;
    onRetry: () => void;
    /** Ask again which files could not be added. */
    onList: () => void;
    onOpen: () => void;
    onFinish: () => void;
  } = $props();

  const name = $derived(driveName(source, connection));
  const added = $derived(run.counts.imported);
  const missed = $derived(run.counts.failed);
  const already = $derived(run.counts.matched);
  /** The folders that became albums. With files missing, a folder may have none yet, so nothing is claimed. */
  const albums = $derived(run.options.albums && missed === 0 ? run.albums.filter((album) => album.selected).length : 0);
  const daily = $derived(connection.dailyCheck);
  const choice = $derived(driveChoice(connection.roots));
  const fileName = (path: string) => path.split('/').at(-1) ?? path;

  const body = $derived(
    [
      already > 0
        ? run.options.albums
          ? $t('frameleaf_drive_done_already_albums', { values: { count: already } })
          : $t('frameleaf_drive_done_already', { values: { count: already } })
        : '',
      albums > 0 ? $t('frameleaf_drive_done_albums', { values: { count: albums } }) : '',
      $t('frameleaf_drive_kept'),
    ]
      .filter(Boolean)
      .join(' '),
  );
</script>

<Hero
  label={$t('frameleaf_drive_step_import')}
  tone={missed > 0 ? 'warn' : 'good'}
  icon={missed > 0 ? mdiAlertCircleOutline : mdiCheckCircleOutline}
  title={missed > 0
    ? $t('frameleaf_drive_done_partial_title', { values: { count: added, missed } })
    : $t('frameleaf_drive_done_title', { values: { count: added } })}
  {body}
>
  {#snippet actions()}
    {#if added > 0}
      <Button variant="primary" onclick={() => goto(Route.recentlyAdded())}>{$t('frameleaf_drive_see_new')}</Button>
    {/if}
  {/snippet}
</Hero>

{#if missed > 0}
  <Section
    title={$t('frameleaf_drive_missed_title')}
    description={$t('frameleaf_drive_missed_description', { values: { name } })}
  >
    {#snippet action()}
      <Button disabled={busy} onclick={onRetry}>{$t('frameleaf_drive_try_again')}</Button>
    {/snippet}
    <ItemList noMeasure>
      {#each failed as item (item.id)}
        <Item
          icon={mdiImageBrokenVariant}
          quiet
          name={fileName(item.path)}
          detail={item.error ?? undefined}
          tone="warn"
          status={$t('frameleaf_drive_not_added')}
        />
      {/each}
    </ItemList>
    {#if unlisted}
      <Notice tone="warn" title={$t('frameleaf_drive_missed_unlisted')}>
        {#snippet action()}
          <Button onclick={onList}>{$t('refresh')}</Button>
        {/snippet}
      </Notice>
    {:else if missed > failed.length}
      <p class="more">{$t('frameleaf_drive_and_more', { values: { count: missed - failed.length } })}</p>
    {/if}
  </Section>
{/if}

<Section title={$t('frameleaf_drive_from_now_title')}>
  <Row
    label={$t('frameleaf_drive_daily_label')}
    help={daily
      ? source.picks
        ? $t('frameleaf_drive_daily_done_google')
        : choice.loose
          ? $t(nightlyKey(connection.roots), { values: { name } })
          : $t('frameleaf_drive_daily_done', { values: { count: choice.folders.length } })
      : $t('frameleaf_drive_daily_done_off', { values: { name } })}
  >
    <Switch label={$t('frameleaf_drive_daily_label')} checked={daily} held={busy} onChange={onDaily} />
  </Row>
  <DriveFoot>
    <Button onclick={onOpen}>{$t('frameleaf_drive_open_connection')}</Button>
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
