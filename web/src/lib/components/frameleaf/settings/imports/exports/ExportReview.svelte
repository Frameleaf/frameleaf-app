<script lang="ts">
  /**
   * What a check of a Flickr or chat export found, before anything is imported (the approved
   * prototype's `FlickrReview` and `ChatReview`, states 03b to 03d and 06b to 06h). The numbers are
   * the server's. Private Flickr photos come in as normal photos unless the person turns on "Put
   * private photos in Locked" (off by default, as drawn); Locked items are never listed here. The
   * server takes no more parts once an export is checked, so the review has no way back to the upload.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveEmpty from '$lib/components/frameleaf/settings/imports/drives/DriveEmpty.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import ExportNotes from '$lib/components/frameleaf/settings/imports/exports/ExportNotes.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { chatSkipped, emptyExport, type ExportFormat } from '$lib/frameleaf/service-imports';
  import { locale } from '$lib/stores/preferences.store';
  import type { TakeoutItemResponseDto, TakeoutResponseDto } from '@frameleaf/sdk';
  import {
    mdiCheckCircleOutline,
    mdiFileOutline,
    mdiFileQuestionOutline,
    mdiFolderOffOutline,
    mdiForumOutline,
    mdiImageAlbum,
    mdiMessageOffOutline,
    mdiTagOffOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    format,
    run,
    unreadable = [],
    albums = $bindable(true),
    locked = $bindable(false),
    sender = $bindable(false),
    busy = false,
    onAgain,
    onImport,
    onCancel,
    onFinish,
  }: {
    format: ExportFormat;
    run: TakeoutResponseDto;
    /** The first few files the check could not use. */
    unreadable?: TakeoutItemResponseDto[];
    /** Flickr: albums from Flickr's albums. Chats: an album for each chat. */
    albums?: boolean;
    /** Flickr: private photos go to Locked. */
    locked?: boolean;
    /** Chats: who sent a photo starts its description. */
    sender?: boolean;
    busy?: boolean;
    /** Start again with another export. */
    onAgain: () => void;
    onImport: () => void;
    /** Asks, then removes the import and what was uploaded. */
    onCancel: () => void;
    onFinish: () => void;
  } = $props();

  /** Albums and files listed before "and more": an export can hold thousands. */
  const SHOWN = 12;

  const flickr = $derived(format === 'flickr');
  const count = (value: number) => formatCount(value, $locale);
  const fresh = $derived(run.counts.newAssets);
  const already = $derived(run.counts.matchedOriginals);
  /** Only in the Trash: the server adds nothing for these, and they are gone once it empties. */
  const trashed = $derived(run.counts.inTrash);
  const cannot = $derived(run.counts.rejected + run.counts.failed);
  const skipped = $derived(chatSkipped(run.report));
  const bare = $derived(run.report?.missingMetadata ?? 0);
  const folders = $derived(run.albums.filter((album) => album.selected || !flickr));
  const empty = $derived(emptyExport(run, format));
  const sourceName = $derived(run.sources[0]?.name ?? '');
  const parts = $derived(run.sources.length);
  const looked = $derived(
    flickr
      ? $t('frameleaf_flickr_review_looked', { values: { count: parts } })
      : format === 'telegram'
        ? $t('frameleaf_chat_review_looked_telegram')
        : $t('frameleaf_chat_review_looked_whatsapp', { values: { count: parts } }),
  );
  const fileName = (path: string) => path.split('/').at(-1) ?? path;
</script>

{#if empty}
  <Section
    title={$t('frameleaf_export_nothing_title')}
    description={$t('frameleaf_export_read_named', { values: { name: sourceName } })}
  >
    <DriveEmpty
      icon={empty === 'nomedia'
        ? mdiMessageOffOutline
        : empty === 'nofiles'
          ? mdiFolderOffOutline
          : mdiFileQuestionOutline}
      title={empty === 'nomedia'
        ? $t('frameleaf_chat_nomedia_title')
        : empty === 'nofiles'
          ? $t('frameleaf_chat_nofiles_title')
          : flickr
            ? $t('frameleaf_flickr_wrong_title')
            : $t('frameleaf_chat_wrong_title')}
      body={empty === 'nomedia'
        ? $t('frameleaf_chat_nomedia_body')
        : empty === 'nofiles'
          ? $t('frameleaf_chat_nofiles_body', { values: { count: run.report?.notIncluded ?? 0 } })
          : flickr
            ? $t('frameleaf_flickr_wrong_body', { values: { name: sourceName } })
            : $t('frameleaf_chat_wrong_body')}
    >
      {#snippet actions()}
        <Button variant="primary" disabled={busy} onclick={onAgain}>
          {flickr ? $t('frameleaf_flickr_choose_other') : $t('frameleaf_chat_choose_another')}
        </Button>
      {/snippet}
    </DriveEmpty>
  </Section>
{:else if fresh === 0 && already > 0}
  <Section title={$t('frameleaf_drive_review_nothing_new_title')} description={looked}>
    <DriveEmpty
      icon={mdiCheckCircleOutline}
      title={$t('frameleaf_export_all_here_title', { values: { count: already } })}
      body={$t('frameleaf_export_all_here_body')}
    />
    {#if trashed > 0}
      <p class="more">{$t('frameleaf_export_in_trash', { values: { count: trashed } })}</p>
    {/if}
    <DriveFoot>
      <Button variant="primary" disabled={busy} onclick={onFinish}>{$t('done')}</Button>
    </DriveFoot>
  </Section>
{:else}
  <Section
    title={$t('frameleaf_drive_review_title')}
    description={flickr
      ? $t('frameleaf_flickr_review_description', { values: { looked, count: run.counts.files } })
      : $t('frameleaf_chat_review_description', { values: { looked } })}
  >
    <div class="facts">
      <Facts
        columns={4}
        rows={[
          { label: $t('frameleaf_drive_fact_new'), value: count(fresh), detail: $t('frameleaf_drive_fact_new_detail') },
          {
            label: $t('frameleaf_drive_fact_already'),
            value: already > 0 ? count(already) : '—',
            detail: albums
              ? $t('frameleaf_export_fact_already_detail_albums')
              : $t('frameleaf_export_fact_already_detail'),
          },
          flickr
            ? {
                label: $t('frameleaf_drive_fact_cannot'),
                value: count(cannot),
                detail: $t('frameleaf_drive_fact_cannot_detail'),
              }
            : {
                label: $t('frameleaf_chat_fact_skipped'),
                value: count(skipped),
                detail: $t('frameleaf_chat_skipped_detail'),
              },
          {
            label: $t('frameleaf_drive_fact_albums'),
            value: albums && folders.length > 0 ? count(folders.length) : $t('frameleaf_drive_fact_albums_none'),
            detail:
              albums && folders.length > 0
                ? flickr
                  ? $t('frameleaf_flickr_fact_albums_detail')
                  : $t('frameleaf_chat_fact_albums_detail')
                : $t('frameleaf_drive_fact_albums_detail_off'),
          },
        ]}
      />
      {#if trashed > 0}
        <p class="more">{$t('frameleaf_export_in_trash', { values: { count: trashed } })}</p>
      {/if}
    </div>

    {#if !flickr && folders.length > 0}
      <ItemList noMeasure>
        {#each folders.slice(0, SHOWN) as chat (chat.folder)}
          <Item
            icon={mdiForumOutline}
            quiet
            name={chat.name}
            detail={albums
              ? $t('frameleaf_chat_becomes', { values: { name: chat.name } })
              : $t('frameleaf_drive_folder_timeline')}
            tone="good"
            status={$t('frameleaf_drive_folder_items', { values: { count: chat.count } })}
          />
        {/each}
      </ItemList>
      {#if folders.length > SHOWN}
        <p class="more">{$t('frameleaf_drive_and_more', { values: { count: folders.length - SHOWN } })}</p>
      {/if}
    {/if}

    {#if flickr && bare > 0}
      <div class="stack">
        <Notice icon={mdiTagOffOutline} title={$t('frameleaf_flickr_bare_title', { values: { count: bare } })}>
          {$t('frameleaf_flickr_bare_body')}
        </Notice>
      </div>
    {/if}

    {#if flickr && albums && folders.length > 0}
      <Advanced summary={$t('frameleaf_flickr_albums_summary', { values: { count: folders.length } })}>
        <ItemList noMeasure>
          {#each folders.slice(0, SHOWN) as album (album.folder)}
            <Item
              icon={mdiImageAlbum}
              quiet
              name={album.name}
              detail={$t('frameleaf_drive_folder_becomes', { values: { name: album.name } })}
              tone="good"
              status={$t('frameleaf_drive_folder_items', { values: { count: album.count } })}
            />
          {/each}
        </ItemList>
        {#if folders.length > SHOWN}
          <p class="more">{$t('frameleaf_flickr_albums_more', { values: { count: folders.length - SHOWN } })}</p>
        {/if}
      </Advanced>
    {/if}

    {#if unreadable.length > 0}
      <Advanced summary={$t('frameleaf_drive_cannot_summary', { values: { count: run.counts.failed } })}>
        <ItemList noMeasure>
          {#each unreadable as item (item.id)}
            <Item
              icon={mdiFileOutline}
              quiet
              name={fileName(item.path)}
              detail={item.source ? $t('frameleaf_export_in_part', { values: { name: item.source } }) : undefined}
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
    {#if flickr}
      <Row
        label={$t('frameleaf_flickr_albums_label')}
        help={albums ? $t('frameleaf_flickr_albums_help') : $t('frameleaf_drive_albums_help_off')}
      >
        <Switch label={$t('frameleaf_flickr_albums_label')} checked={albums} onChange={(value) => (albums = value)} />
      </Row>
      <Row
        label={$t('frameleaf_flickr_locked_label')}
        help={locked
          ? bare > 0
            ? $t('frameleaf_flickr_locked_help_on_bare')
            : $t('frameleaf_flickr_locked_help_on')
          : $t('frameleaf_flickr_locked_help_off')}
      >
        <Switch label={$t('frameleaf_flickr_locked_label')} checked={locked} onChange={(value) => (locked = value)} />
      </Row>
    {:else}
      <Row
        label={$t('frameleaf_chat_albums_label')}
        help={albums ? $t('frameleaf_chat_albums_help') : $t('frameleaf_drive_albums_help_off')}
      >
        <Switch label={$t('frameleaf_chat_albums_label')} checked={albums} onChange={(value) => (albums = value)} />
      </Row>
      <Row
        label={$t('frameleaf_chat_sender_label')}
        help={sender ? $t('frameleaf_chat_sender_help_on') : $t('frameleaf_chat_sender_help_off')}
      >
        <Switch label={$t('frameleaf_chat_sender_label')} checked={sender} onChange={(value) => (sender = value)} />
      </Row>
      <p class="hint">{$t('frameleaf_chat_dates_hint')}</p>
    {/if}
    <div class="notes">
      <ExportNotes unchanged={format} />
    </div>
    <DriveFoot>
      {#snippet back()}
        <Button disabled={busy} onclick={onCancel}>{$t('frameleaf_drive_cancel_import')}</Button>
      {/snippet}
      <Button variant="primary" disabled={busy || fresh === 0} onclick={onImport}>
        {$t('frameleaf_drive_import_count', { values: { count: fresh } })}
      </Button>
    </DriveFoot>
  </Section>
{/if}

<style>
  .facts {
    padding-bottom: var(--fl-space-5);
  }
  .stack {
    padding: var(--fl-space-5) 0 var(--fl-space-6);
  }
  .notes {
    padding-top: var(--fl-space-5);
  }
  .hint {
    margin: 0;
    padding: var(--fl-space-4) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .more {
    margin: 0;
    padding: var(--fl-space-3) 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  /* The facts and the rest of the section keep their own distance. */
  .facts .more {
    padding: 0;
  }
</style>
