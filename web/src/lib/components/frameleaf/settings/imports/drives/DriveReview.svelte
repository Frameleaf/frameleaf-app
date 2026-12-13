<script lang="ts">
  /**
   * What a check found, before anything is imported (FL-1016; the approved prototype's `Review`,
   * states 07a to 07d and 04d). The numbers are the server's own. It learns that a photo is already
   * in the library only when it reads the file during the import, so that fact is promised here and
   * counted on the finished page.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveEmpty from '$lib/components/frameleaf/settings/imports/drives/DriveEmpty.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import DriveLeftOut from '$lib/components/frameleaf/settings/imports/drives/DriveLeftOut.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { driveChoice, driveName, nightlyKey, type DriveSource } from '$lib/frameleaf/cloud-drives';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getImportConnectionFolders,
    type ImportConnectionResponseDto,
    type TakeoutItemResponseDto,
    type TakeoutResponseDto,
  } from '@frameleaf/sdk';
  import {
    mdiCheckCircleOutline,
    mdiFileOutline,
    mdiFolderOutline,
    mdiImageMultipleOutline,
    mdiImageOffOutline,
    mdiShieldCheckOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    source,
    connection,
    run,
    unreadable = [],
    albums = $bindable(true),
    daily = $bindable(true),
    busy = false,
    onBack,
    onImport,
    onFinish,
  }: {
    source: DriveSource;
    connection: ImportConnectionResponseDto;
    run: TakeoutResponseDto;
    /** The first few files the check could not use. */
    unreadable?: TakeoutItemResponseDto[];
    albums?: boolean;
    daily?: boolean;
    busy?: boolean;
    onBack: () => void;
    onImport: () => void;
    /** Nothing to import: keep the connection as it is set here. */
    onFinish: () => void;
  } = $props();

  /** Folders listed before "and more": a drive can hold thousands. */
  const SHOWN = 12;

  const name = $derived(driveName(source, connection));
  const count = (value: number) => formatCount(value, $locale);
  const fresh = $derived(run.counts.ready);
  const cannot = $derived(run.counts.rejected + run.counts.failed);
  const folders = $derived(run.albums.filter((album) => album.selected));
  const choice = $derived(
    source.picks ? { whole: false, loose: false, folders: connection.roots } : driveChoice(connection.roots),
  );
  const looked = $derived.by(() => {
    if (choice.whole) {
      return $t('frameleaf_drive_review_looked_all', { values: { name } });
    }
    if (choice.folders.length === 0) {
      return $t('frameleaf_drive_review_looked_loose', { values: { name } });
    }
    const values = { count: choice.folders.length, name };
    return choice.loose
      ? $t('frameleaf_drive_review_looked_folders_loose', { values })
      : $t('frameleaf_drive_review_looked', { values });
  });

  /** Photos at the top of the drive outside any folder; a drive that cannot say is not spoken for. */
  let outside = $state(0);
  onMount(async () => {
    if (source.picks) {
      return;
    }
    try {
      outside = (await getImportConnectionFolders({ id: connection.id, path: '' }))?.loose ?? 0;
    } catch {
      // The review stands without it.
    }
  });
  const fileName = (path: string) => path.split('/').at(-1) ?? path;

  const dailyHelp = $derived(
    daily
      ? source.picks
        ? $t('frameleaf_drive_daily_help_google')
        : $t(nightlyKey(connection.roots), { values: { name } })
      : $t('frameleaf_drive_daily_help_off'),
  );
</script>

{#snippet leftOut()}
  {#if outside > 0 && !source.picks && !choice.loose}
    <div class="left-out">
      <DriveLeftOut count={outside} tone="warn" label={$t('frameleaf_drive_change_choice')} onAdd={onBack} />
    </div>
  {/if}
{/snippet}

{#snippet dailyRow()}
  <Row label={$t('frameleaf_drive_daily_label')} help={dailyHelp}>
    <Switch
      label={$t('frameleaf_drive_daily_label')}
      checked={daily}
      held={busy}
      onChange={(value) => (daily = value)}
    />
  </Row>
{/snippet}

{#if fresh === 0 && connection.importedItems === 0 && run.counts.matched === 0}
  <Section title={$t('frameleaf_drive_review_nothing_title')} description={looked}>
    <DriveEmpty
      icon={mdiImageOffOutline}
      title={$t('frameleaf_drive_review_no_photos_title')}
      body={cannot > 0 ? $t('frameleaf_drive_review_no_photos_body', { values: { count: cannot } }) : undefined}
    >
      {#snippet actions()}
        <Button variant="primary" onclick={onBack}>{$t('frameleaf_drive_other_folders')}</Button>
      {/snippet}
    </DriveEmpty>
    {@render leftOut()}
  </Section>
{:else if fresh === 0}
  <Section title={$t('frameleaf_drive_review_nothing_new_title')} description={looked}>
    <DriveEmpty
      icon={mdiCheckCircleOutline}
      title={$t('frameleaf_drive_review_all_here_title', {
        values: { count: Math.max(connection.importedItems, run.counts.matched) },
      })}
      body={$t('frameleaf_drive_review_all_here_body')}
    />
    {@render leftOut()}
    {@render dailyRow()}
    <DriveFoot>
      {#snippet back()}
        <Button onclick={onBack}>{$t('frameleaf_drive_other_folders')}</Button>
      {/snippet}
      <Button variant="primary" disabled={busy} onclick={onFinish}>
        {daily && !connection.dailyCheck ? $t('frameleaf_drive_daily_turn_on') : $t('done')}
      </Button>
    </DriveFoot>
  </Section>
{:else}
  <Section
    title={$t('frameleaf_drive_review_title')}
    description={$t('frameleaf_drive_review_description', { values: { looked, count: run.counts.files } })}
  >
    <div class="facts">
      <Facts
        columns={4}
        rows={[
          { label: $t('frameleaf_drive_fact_new'), value: count(fresh), detail: $t('frameleaf_drive_fact_new_detail') },
          {
            label: $t('frameleaf_drive_fact_already'),
            value: run.counts.matched > 0 ? count(run.counts.matched) : '—',
            detail: albums
              ? $t('frameleaf_drive_fact_already_detail_albums')
              : $t('frameleaf_drive_fact_already_detail'),
          },
          {
            label: $t('frameleaf_drive_fact_cannot'),
            value: count(cannot),
            detail: $t('frameleaf_drive_fact_cannot_detail'),
          },
          {
            label: $t('frameleaf_drive_fact_albums'),
            value: albums && folders.length > 0 ? count(folders.length) : $t('frameleaf_drive_fact_albums_none'),
            detail:
              albums && folders.length > 0
                ? $t('frameleaf_drive_fact_albums_detail')
                : $t('frameleaf_drive_fact_albums_detail_off'),
          },
        ]}
      />
    </div>
    {#if folders.length > 0 || (choice.loose && outside > 0)}
      <ItemList noMeasure>
        {#each folders.slice(0, SHOWN) as folder (folder.folder)}
          <Item
            icon={mdiFolderOutline}
            quiet
            name={folder.folder}
            detail={albums
              ? $t('frameleaf_drive_folder_becomes', { values: { name: folder.name } })
              : $t('frameleaf_drive_folder_timeline')}
            tone="good"
            status={$t('frameleaf_drive_folder_items', { values: { count: folder.count } })}
          />
        {/each}
        {#if choice.loose && outside > 0}
          <!-- No number: the drive says how many lie there, not how many of them are new. -->
          <Item
            icon={mdiImageMultipleOutline}
            quiet
            name={$t('frameleaf_drive_loose_name')}
            detail={$t('frameleaf_drive_loose_detail')}
          />
        {/if}
      </ItemList>
      {#if folders.length > SHOWN}
        <p class="more">{$t('frameleaf_drive_and_more', { values: { count: folders.length - SHOWN } })}</p>
      {/if}
    {/if}
    {@render leftOut()}
    {#if unreadable.length > 0}
      <Advanced summary={$t('frameleaf_drive_cannot_summary', { values: { count: run.counts.failed } })}>
        <ItemList noMeasure>
          {#each unreadable as item (item.id)}
            <Item
              icon={mdiFileOutline}
              quiet
              name={fileName(item.path)}
              detail={item.folder ? $t('frameleaf_drive_in_folder', { values: { folder: item.folder } }) : undefined}
              status={item.error ?? $t('frameleaf_drive_not_added')}
            />
          {/each}
        </ItemList>
        {#if run.counts.failed > unreadable.length}
          <p class="more">
            {$t('frameleaf_drive_and_more', { values: { count: run.counts.failed - unreadable.length } })}
          </p>
        {/if}
      </Advanced>
    {/if}
  </Section>

  <Section title={$t('frameleaf_drive_before_title')}>
    <Row
      label={$t('frameleaf_drive_albums_label')}
      help={albums ? $t('frameleaf_drive_albums_review_help') : $t('frameleaf_drive_albums_help_off')}
    >
      <Switch label={$t('frameleaf_drive_albums_label')} checked={albums} onChange={(value) => (albums = value)} />
    </Row>
    {@render dailyRow()}
    <div class="form">
      <Notice icon={mdiShieldCheckOutline} title={$t('frameleaf_drive_kept')}>
        {$t('frameleaf_drive_kept_body', { values: { name } })}
      </Notice>
    </div>
    <DriveFoot>
      {#snippet back()}
        <Button onclick={onBack}>{$t('frameleaf_drive_other_folders')}</Button>
      {/snippet}
      <Button variant="primary" disabled={busy} onclick={onImport}>
        {$t('frameleaf_drive_import_count', { values: { count: fresh } })}
      </Button>
    </DriveFoot>
  </Section>
{/if}

<style>
  .facts {
    padding-bottom: var(--fl-space-5);
  }
  .left-out {
    padding: var(--fl-space-5) 0 var(--fl-space-6);
  }
  .form {
    max-width: 640px;
    padding: var(--fl-space-4) 0 var(--fl-space-6);
  }
  .more {
    margin: 0;
    padding: var(--fl-space-3) 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
</style>
