<script lang="ts">
  /**
   * The files of an export arriving (the approved prototype's `FlickrUpload` and `ChatUpload`,
   * states 02b to 02e, 05c and 05d). Each part says how far it is; checking waits for the person to
   * press the button, because Flickr's parts can arrive over several days. A gap in the numbers of
   * Flickr's photo files is warned about, and the export can still be checked without that part.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import DriveProgress from '$lib/components/frameleaf/settings/imports/drives/DriveProgress.svelte';
  import ExportNotes from '$lib/components/frameleaf/settings/imports/exports/ExportNotes.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import {
    flickrMissingPart,
    isFlickrPhotoPart,
    isPartUploaded,
    type ExportFormat,
  } from '$lib/frameleaf/service-imports';
  import { TakeoutSourceKind, type TakeoutResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircleOutline, mdiFolderZipOutline, mdiPlus, mdiPuzzleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    format,
    run,
    active,
    waiting = [],
    busy = false,
    onAdd,
    onCheck,
    onCancel,
  }: {
    format: ExportFormat;
    run: TakeoutResponseDto;
    /** The file this page is sending right now, and how much of it the server holds. */
    active?: { name: string; bytes: number };
    /** Files chosen and not started yet. */
    waiting?: { name: string; size: number }[];
    busy?: boolean;
    /** Opens the file chooser; a part chosen again carries on from where it stopped. */
    onAdd: () => void;
    onCheck: () => void;
    onCancel: () => Promise<void> | void;
  } = $props();

  type PartState = 'done' | 'going' | 'waiting' | 'stopped';
  type Part = { name: string; size: number; received: number; state: PartState };

  let asking = $state(false);

  const flickr = $derived(format === 'flickr');
  const percentOf = (part: Pick<Part, 'received' | 'size'>) =>
    part.size > 0 ? Math.min(100, Math.floor((part.received / part.size) * 100)) : 100;

  const parts = $derived.by((): Part[] => {
    const staged = run.sources
      .filter((source) => source.kind === TakeoutSourceKind.Zip)
      .map((source): Part => {
        const going = active?.name === source.name;
        const received = going ? Math.max(source.received, active.bytes) : source.received;
        let state: PartState = 'stopped';
        if (isPartUploaded({ ...source, received })) {
          state = 'done';
        } else if (going) {
          state = 'going';
        } else if (waiting.some((file) => file.name === source.name)) {
          state = 'waiting';
        }
        return { name: source.name, size: source.size, received, state };
      });
    const fresh = waiting
      .filter((file) => !staged.some((part) => part.name === file.name))
      .map((file): Part => ({ name: file.name, size: file.size, received: 0, state: 'waiting' }));
    return [...staged, ...fresh];
  });

  const uploading = $derived(!!active || waiting.length > 0);
  const stopped = $derived(uploading ? undefined : parts.find((part) => part.state === 'stopped'));
  const allIn = $derived(parts.length > 0 && parts.every((part) => part.state === 'done'));
  const missing = $derived(flickr && allIn ? flickrMissingPart(parts.map((part) => part.name)) : undefined);
  const received = $derived(parts.reduce((total, part) => total + part.received, 0));
  const size = $derived(parts.reduce((total, part) => total + part.size, 0));

  const what = (name: string) =>
    flickr
      ? isFlickrPhotoPart(name)
        ? $t('frameleaf_flickr_part_photos')
        : $t('frameleaf_flickr_part_details')
      : $t('frameleaf_chat_part');

  const STATUS: Record<PartState, KitTone> = { done: 'good', going: 'good', waiting: 'off', stopped: 'warn' };
  const status = (part: Part) => {
    switch (part.state) {
      case 'done': {
        return $t('frameleaf_export_part_uploaded');
      }
      case 'going': {
        return $t('frameleaf_export_part_uploading', { values: { percent: percentOf(part) } });
      }
      case 'waiting': {
        return $t('frameleaf_export_part_waiting');
      }
      default: {
        return $t('frameleaf_export_part_stopped', { values: { percent: percentOf(part) } });
      }
    }
  };

  const description = $derived(
    missing === undefined
      ? flickr
        ? $t('frameleaf_flickr_upload_added', { values: { count: parts.length } })
        : $t('frameleaf_chat_upload_added', { values: { count: parts.length } })
      : $t('frameleaf_flickr_upload_added_missing', { values: { count: parts.length } }),
  );
</script>

<Section title={$t('frameleaf_export_upload_title')} {description}>
  {#snippet action()}
    <Button disabled={busy && !uploading} onclick={onAdd}>
      <Icon icon={mdiPlus} size="18" aria-hidden />
      {flickr ? $t('frameleaf_flickr_add_more') : $t('frameleaf_chat_add_more')}
    </Button>
  {/snippet}

  <div class="stack">
    {#if uploading}
      <DriveProgress
        label={$t('frameleaf_takeout_step_upload')}
        text={$t('frameleaf_export_uploaded_bytes', {
          values: { done: formatBytes(received), total: formatBytes(size) },
        })}
        done={received}
        total={size}
      />
    {/if}
    {#if allIn && missing === undefined}
      <Notice
        icon={mdiCheckCircleOutline}
        title={flickr
          ? $t('frameleaf_flickr_all_in', { values: { count: parts.length } })
          : $t('frameleaf_chat_all_in', { values: { count: parts.length } })}
      >
        {flickr
          ? $t('frameleaf_flickr_all_in_body')
          : format === 'telegram'
            ? $t('frameleaf_chat_all_in_body_telegram')
            : $t('frameleaf_chat_all_in_body_whatsapp')}
      </Notice>
    {/if}
    {#if stopped}
      <Notice
        tone="warn"
        title={$t('frameleaf_export_stopped_title', { values: { name: stopped.name, percent: percentOf(stopped) } })}
      >
        {#snippet action()}
          <Button onclick={onAdd}>{$t('frameleaf_drive_try_again')}</Button>
        {/snippet}
        {$t('frameleaf_export_stopped_body')}
      </Notice>
    {/if}
    {#if missing !== undefined}
      <Notice tone="warn" title={$t('frameleaf_flickr_missing_title')}>
        {$t('frameleaf_flickr_missing_body', { values: { number: missing } })}
      </Notice>
    {/if}

    <ItemList>
      {#each parts as part (part.name)}
        <Item
          icon={mdiFolderZipOutline}
          quiet
          name={part.name}
          detail="{what(part.name)} · {formatBytes(part.size)}"
          tone={STATUS[part.state]}
          status={status(part)}
        >
          {#snippet measure()}
            {#if part.state === 'going' || part.state === 'stopped'}
              <progress
                class="bar"
                aria-label={$t('frameleaf_export_part_upload', { values: { name: part.name } })}
                max={100}
                value={percentOf(part)}
              ></progress>
            {/if}
          {/snippet}
        </Item>
      {/each}
    </ItemList>

    {#if flickr && missing === undefined}
      <Notice tone="warn" icon={mdiPuzzleOutline} title={$t('frameleaf_flickr_every_part_title')}>
        {$t('frameleaf_flickr_every_part_body')}
      </Notice>
    {/if}
  </div>

  {#if uploading || stopped}
    <ExportNotes leave="uploading" />
  {/if}

  <DriveFoot>
    {#snippet back()}
      <Button disabled={busy && !uploading} onclick={() => (asking = true)}
        >{$t('frameleaf_drive_cancel_import')}</Button
      >
    {/snippet}
    {#if !allIn}
      <span class="note">{$t('frameleaf_export_check_waits')}</span>
    {/if}
    {#if missing === undefined}
      <Button variant="primary" disabled={busy || !allIn} onclick={onCheck}>
        {parts.length > 1 && !flickr ? $t('frameleaf_chat_check_these') : $t('frameleaf_export_check_this')}
      </Button>
    {:else}
      <Button disabled={busy} onclick={onCheck}>{$t('frameleaf_flickr_check_without')}</Button>
      <Button variant="primary" disabled={busy} onclick={onAdd}>{$t('frameleaf_flickr_add_missing')}</Button>
    {/if}
  </DriveFoot>
</Section>

<ConfirmDialog
  bind:open={asking}
  title={$t('frameleaf_takeout_cancel_confirm_title')}
  prompt={$t('frameleaf_export_cancel_body')}
  confirmText={$t('frameleaf_drive_cancel_import')}
  cancelText={$t('frameleaf_takeout_keep_going')}
  onConfirm={onCancel}
/>

<style>
  .stack {
    display: grid;
    gap: var(--fl-space-5);
    padding-bottom: var(--fl-space-6);
  }
  .bar {
    width: 100%;
    height: 6px;
    accent-color: var(--fl-accent);
  }
</style>
