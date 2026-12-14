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
  import ExportParts from '$lib/components/frameleaf/settings/imports/exports/ExportParts.svelte';
  import ExportNotes from '$lib/components/frameleaf/settings/imports/exports/ExportNotes.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import {
    flickrMissingPart,
    isPartUploaded,
    partKey,
    partPercent,
    type ExportFormat,
    type ExportPart,
    type ExportPartState,
  } from '$lib/frameleaf/service-imports';
  import { TakeoutSourceKind, type TakeoutResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircleOutline, mdiPlus, mdiPuzzleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    format,
    run,
    active,
    waiting = [],
    unsent = [],
    refused = {},
    busy = false,
    onAdd,
    onRetry,
    onRemove,
    onCheck,
    onCancel,
  }: {
    format: ExportFormat;
    run: TakeoutResponseDto;
    /** The file this page is sending right now, and how much of it the server holds. */
    active?: { name: string; size: number; bytes: number };
    /** Files chosen and not started yet. */
    waiting?: { name: string; size: number }[];
    /** Files that could not be sent. */
    unsent?: { name: string; size: number }[];
    /** Why the server refused a file, by `partKey`. */
    refused?: Record<string, string | undefined>;
    busy?: boolean;
    /** Opens the file chooser; a part chosen again carries on from where it stopped. */
    onAdd: () => void;
    /** Sends what stopped again. */
    onRetry: () => void;
    /** Takes one file out of the import. */
    onRemove: (part: ExportPart) => void;
    onCheck: () => void;
    onCancel: () => Promise<void> | void;
  } = $props();

  let asking = $state(false);

  const flickr = $derived(format === 'flickr');
  const parts = $derived.by((): ExportPart[] => {
    const staged = run.sources
      .filter((source) => source.kind === TakeoutSourceKind.Zip)
      .map((source): ExportPart => {
        const going = !!active && partKey(active) === partKey(source);
        const received = going ? Math.max(source.received, active.bytes) : source.received;
        let state: ExportPartState = 'stopped';
        if (isPartUploaded({ ...source, received })) {
          state = 'done';
        } else if (going) {
          state = 'going';
        } else if (waiting.some((file) => partKey(file) === partKey(source))) {
          state = 'waiting';
        }
        return { name: source.name, size: source.size, received, state };
      });
    const fresh = [
      ...waiting.map(({ name, size }): ExportPart => ({ name, size, received: 0, state: 'waiting' })),
      ...unsent.map(({ name, size }): ExportPart => ({ name, size, received: 0, state: 'stopped' })),
    ].filter((file) => staged.every((part) => partKey(part) !== partKey(file)));
    return [...staged, ...fresh];
  });

  const uploading = $derived(!!active || waiting.length > 0);
  /** The stopped file the notice is about: one the server gave a reason for comes first. */
  const stopped = $derived.by(() => {
    const all = uploading ? [] : parts.filter((part) => part.state === 'stopped');
    return all.find((part) => refused[partKey(part)]) ?? all[0];
  });
  const allIn = $derived(parts.length > 0 && parts.every((part) => part.state === 'done'));
  const missing = $derived(flickr && allIn ? flickrMissingPart(parts.map((part) => part.name)) : undefined);
  const received = $derived(parts.reduce((total, part) => total + part.received, 0));
  const size = $derived(parts.reduce((total, part) => total + part.size, 0));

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
        title={$t('frameleaf_export_stopped_title', { values: { name: stopped.name, percent: partPercent(stopped) } })}
      >
        {#snippet action()}
          <Button disabled={busy} onclick={onRetry}>{$t('frameleaf_drive_try_again')}</Button>
        {/snippet}
        {refused[partKey(stopped)] ?? $t('frameleaf_export_stopped_body')}
      </Notice>
    {/if}
    {#if missing !== undefined}
      <Notice tone="warn" title={$t('frameleaf_flickr_missing_title')}>
        {$t('frameleaf_flickr_missing_body', { values: { number: missing } })}
      </Notice>
    {/if}

    <ExportParts {format} {parts} busy={busy || uploading} {onRemove} />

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
</style>
