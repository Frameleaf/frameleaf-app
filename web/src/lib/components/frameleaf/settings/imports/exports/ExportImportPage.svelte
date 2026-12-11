<script lang="ts">
  /**
   * One Flickr export (FL-1045) or WhatsApp or Telegram chat export (FL-1048) import, as the approved
   * prototype draws it (`PhotoServiceImports.jsx`): Upload, Check, Import on a page of its own. The
   * address says which import is open (`?section=flickr|chat-export&import=…&app=…`); which screen
   * shows is the import's real state on the server, asked again while a job is at work. Only the
   * upload needs this page open: a part chosen again carries on from where it stopped, after every
   * byte already on the server is compared.
   *
   * Everything here is the signed-in account's own; the server refuses another person's import.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import DriveLabel from '$lib/components/frameleaf/settings/imports/drives/DriveLabel.svelte';
  import DriveProgress from '$lib/components/frameleaf/settings/imports/drives/DriveProgress.svelte';
  import DriveStepper from '$lib/components/frameleaf/settings/imports/drives/DriveStepper.svelte';
  import ExportDone from '$lib/components/frameleaf/settings/imports/exports/ExportDone.svelte';
  import ExportNotes from '$lib/components/frameleaf/settings/imports/exports/ExportNotes.svelte';
  import ExportReview from '$lib/components/frameleaf/settings/imports/exports/ExportReview.svelte';
  import ExportStart from '$lib/components/frameleaf/settings/imports/exports/ExportStart.svelte';
  import ExportUpload from '$lib/components/frameleaf/settings/imports/exports/ExportUpload.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import PageHeading from '$lib/components/frameleaf/settings/kit/PageHeading.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import {
    exportFormatOf,
    exportPageUrl,
    isChatApp,
    type ChatApp,
    type ExportFormat,
    type ExportPage,
  } from '$lib/frameleaf/service-imports';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import {
    collectPages,
    findStagedArchive,
    isTakeoutMoving,
    resumeTakeoutArchive,
    takeoutImportOptions,
    takeoutProgress,
    takeoutReportCsv,
    takeoutStep,
    TakeoutUploadError,
    takeoutView,
  } from '$lib/frameleaf/takeout';
  import { locale } from '$lib/stores/preferences.store';
  import { downloadBlob } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    controlTakeoutImport,
    createTakeoutArchive,
    createTakeoutImport,
    deleteTakeoutImport,
    getTakeoutImport,
    getTakeoutItems,
    scanTakeoutImport,
    startTakeoutImport,
    TakeoutControlAction,
    TakeoutItemState,
    TakeoutState,
    uploadTakeoutArchiveChunk,
    verifyTakeoutArchiveChunk,
    type TakeoutFormat,
    type TakeoutItemResponseDto,
    type TakeoutResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiPause, mdiPlay, mdiSync } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  let { kind, pollMs = 2500 }: { kind: ExportPage; pollMs?: number } = $props();

  /** Files that could not be added, listed on Review and Finished. */
  const LISTED = 20;

  const query = $derived(page.url.searchParams);
  const importId = $derived(query.get('import') ?? undefined);
  const chosenApp = $derived<ChatApp>(isChatApp(query.get('app')) ? (query.get('app') as ChatApp) : 'whatsapp');

  let current = $state<TakeoutResponseDto>();
  let missing = $state(false);
  let failed = $state<string>();
  let busy = $state(false);
  let unreadable = $state<TakeoutItemResponseDto[]>([]);
  let asking = $state(false);
  let fileInput = $state<HTMLInputElement>();

  // The upload this page is sending
  let active = $state<{ name: string; bytes: number }>();
  let waiting = $state<{ name: string; size: number }[]>([]);
  let controller: AbortController | undefined;

  // Choices on the review
  let albums = $state(true);
  let locked = $state(false);
  let sender = $state(false);

  /** The format of the open import, or the one this page starts. */
  const format = $derived<ExportFormat>(
    (current && exportFormatOf(current)) ?? (kind === 'flickr' ? 'flickr' : chosenApp),
  );
  const uploading = $derived(!!active || waiting.length > 0);
  const view = $derived(importId && !current ? undefined : takeoutView(current, uploading));
  const hub = commandCenterUrl('backup');

  const go = (params: { import?: string; app?: ChatApp } = {}, replaceState = false) =>
    goto(exportPageUrl(kind, { app: kind === 'chat-export' ? (params.app ?? chosenApp) : undefined, ...params }), {
      replaceState,
    });

  const said = (error: unknown) =>
    (failed =
      error instanceof TakeoutUploadError
        ? $t(error.key)
        : (getServerErrorMessage(error) ?? $t('frameleaf_takeout_error_generic')));

  /** One thing pressed at a time; what the server refuses is said on the page. */
  const act = async (work: () => Promise<unknown>) => {
    busy = true;
    failed = undefined;
    try {
      await work();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        said(error);
      }
    } finally {
      busy = false;
    }
  };

  const adopt = (next: TakeoutResponseDto) => {
    const moved = !current || current.id !== next.id || current.phase !== next.phase;
    current = next;
    if (moved) {
      albums = exportFormatOf(next) === 'flickr' ? next.options.albums : next.options.albumPerChat !== false;
      locked = next.options.lockPrivate === true;
      sender = next.options.senderInDescription === true;
    }
  };

  const listUnreadable = async (of: TakeoutResponseDto) => {
    if (of.counts.failed === 0) {
      unreadable = [];
      return;
    }
    try {
      const answer = await getTakeoutItems({ id: of.id, state: TakeoutItemState.Failed, limit: LISTED });
      unreadable = answer?.items ?? [];
    } catch {
      unreadable = [];
    }
  };

  /** Bumped by every load, so an answer for an address the person has left is dropped. */
  let asked = 0;
  const load = async (id: string | undefined) => {
    const mine = ++asked;
    missing = false;
    if (!id) {
      current = undefined;
      return;
    }
    if (current?.id === id) {
      return;
    }
    try {
      const found = await getTakeoutImport({ id });
      if (mine !== asked) {
        return;
      }
      const foundFormat = found ? exportFormatOf(found) : undefined;
      if (!found || !foundFormat || (kind === 'flickr') !== (foundFormat === 'flickr')) {
        missing = true;
        return;
      }
      adopt(found);
      await listUnreadable(found);
    } catch {
      if (mine === asked) {
        missing = true;
      }
    }
  };
  $effect(() => {
    const id = importId;
    untrack(() => void load(id));
  });

  // A job at work is asked again until it stops; the page then shows what it came to.
  const refresh = async () => {
    if (!current) {
      return;
    }
    const id = current.id;
    const next = await getTakeoutImport({ id });
    if (next && current?.id === id) {
      const stopped = isTakeoutMoving(current.state) && !isTakeoutMoving(next.state);
      adopt(next);
      if (stopped) {
        await listUnreadable(next);
      }
    }
  };
  const moving = $derived(!!current && isTakeoutMoving(current.state));
  $effect(() => {
    if (!moving) {
      return;
    }
    const timer = setInterval(() => void refresh().catch(() => {}), pollMs);
    return () => clearInterval(timer);
  });
  $effect(() => () => controller?.abort());

  /* Upload ------------------------------------------------------------ */

  const choose = () => fileInput?.click();

  const send = async (importId: string, files: File[]) => {
    controller = new AbortController();
    const signal = controller.signal;
    waiting = files.map((file) => ({ name: file.name, size: file.size }));
    try {
      for (const file of files) {
        signal.throwIfAborted();
        if (!file.name.toLowerCase().endsWith('.zip')) {
          throw new TakeoutUploadError(
            format === 'flickr' ? 'frameleaf_flickr_error_not_zip' : 'frameleaf_chat_error_not_zip',
          );
        }
        await refresh();
        const archive =
          findStagedArchive(current?.sources ?? [], file) ??
          (await createTakeoutArchive({ id: importId, takeoutArchiveCreateDto: { name: file.name, size: file.size } }));
        await refresh();
        active = { name: file.name, bytes: archive.received };
        waiting = waiting.filter((each) => each.name !== file.name);
        await resumeTakeoutArchive(
          file,
          archive,
          {
            verify: (takeoutVerifyChunkDto) =>
              verifyTakeoutArchiveChunk({ id: importId, archiveId: archive.id, takeoutVerifyChunkDto }),
            upload: (offset, chunk) =>
              uploadTakeoutArchiveChunk(
                { id: importId, archiveId: archive.id, offset, body: chunk },
                { headers: { 'Content-Type': 'application/octet-stream' }, signal },
              ),
          },
          signal,
          (progress) => {
            if (progress.phase === 'uploading') {
              active = { name: progress.name, bytes: progress.bytes };
            }
          },
        );
      }
    } finally {
      controller = undefined;
      active = undefined;
      waiting = [];
      await refresh().catch(() => {});
    }
  };

  const chosen = (list: FileList | null) => {
    const files = [...(list ?? [])];
    if (fileInput) {
      fileInput.value = '';
    }
    if (files.length === 0) {
      return;
    }
    void act(async () => {
      if (!current) {
        const name = $t('frameleaf_export_default_name', {
          values: {
            name: format === 'flickr' ? 'Flickr' : format === 'telegram' ? 'Telegram' : 'WhatsApp',
            date: formatDate(new Date(), { day: 'numeric', month: 'long' }, $locale),
          },
        });
        const created = await createTakeoutImport({
          takeoutCreateDto: { name, format: format as TakeoutFormat },
        });
        adopt(created);
        await go({ import: created.id, app: kind === 'chat-export' ? (format as ChatApp) : undefined }, true);
      }
      await send(current!.id, files);
    });
  };

  /* Check and import ---------------------------------------------------- */

  const check = () =>
    act(async () => {
      adopt(await scanTakeoutImport({ id: current!.id }));
    });

  const startImport = () =>
    act(async () => {
      const run = current!;
      const options = takeoutImportOptions(
        { ...run.options, albums: format === 'flickr' ? albums : run.options.albums },
        run.albums,
      );
      adopt(
        await startTakeoutImport({
          id: run.id,
          takeoutOptionsDto:
            format === 'flickr'
              ? { ...options, lockPrivate: locked }
              : { ...options, albumPerChat: albums, senderInDescription: sender },
        }),
      );
    });

  const control = (action: TakeoutControlAction) =>
    act(async () => {
      adopt(await controlTakeoutImport({ id: current!.id, takeoutControlDto: { action } }));
    });

  const remove = async () => {
    controller?.abort();
    if (current) {
      await deleteTakeoutImport({ id: current.id });
    }
    current = undefined;
    await go({});
  };

  const again = () => {
    current = undefined;
    unreadable = [];
    return go({});
  };

  const download = () =>
    act(async () => {
      const run = current!;
      const items = await collectPages(async (offset, limit) => {
        const answer = await getTakeoutItems({ id: run.id, offset, limit });
        return { entries: answer.items, total: answer.total };
      });
      downloadBlob(
        new Blob([takeoutReportCsv(items)], { type: 'text/csv' }),
        `${format}-import-${run.createdAt.slice(0, 10)}-report.csv`,
      );
    });

  const title = $derived(kind === 'flickr' ? $t('frameleaf_flickr_page_title') : $t('frameleaf_chat_page_title'));
  const progress = $derived(current ? takeoutProgress(current) : undefined);
  const paused = $derived(current?.state === TakeoutState.Paused);
</script>

<KitPage>
  <PageHeading
    overline={$t('frameleaf_settings_area_backup')}
    {title}
    description={kind === 'flickr' ? $t('frameleaf_flickr_page_description') : $t('frameleaf_chat_page_description')}
    back={{ href: hub, label: $t('frameleaf_settings_area_backup') }}
  >
    {#snippet tag()}
      <DriveLabel>{$t('frameleaf_drive_beta')}</DriveLabel>
    {/snippet}
  </PageHeading>

  {#if view && !missing}
    <DriveStepper
      at={takeoutStep(view)}
      names={[
        $t('frameleaf_takeout_step_upload'),
        $t('frameleaf_takeout_step_check'),
        $t('frameleaf_takeout_step_import'),
      ]}
    />
  {/if}

  {#if failed}
    <Notice tone="warn" title={$t('frameleaf_drive_failed')}>{failed}</Notice>
  {/if}

  <input
    bind:this={fileInput}
    class="sr-only"
    type="file"
    accept=".zip,application/zip"
    multiple
    tabindex="-1"
    aria-hidden="true"
    onchange={(event) => chosen(event.currentTarget.files)}
  />

  {#if missing}
    <Notice tone="warn" title={$t('frameleaf_export_missing_title')}>{$t('frameleaf_export_missing_body')}</Notice>
  {:else if view === 'start'}
    <ExportStart {format} {busy} onApp={(app) => go({ app }, true)} onChoose={choose} />
  {:else if (view === 'upload' || view === 'stopped') && current}
    <ExportUpload
      {format}
      run={current}
      {active}
      {waiting}
      {busy}
      onAdd={choose}
      onCheck={check}
      onCancel={() => act(remove)}
    />
  {:else if (view === 'checking' || view === 'check-failed') && current && progress}
    <Section title={$t('frameleaf_export_checking_title')} description={$t('frameleaf_export_checking_description')}>
      <div class="stack">
        {#if view === 'check-failed'}
          <Notice tone="warn" title={$t('frameleaf_export_check_failed_title')}>
            {#snippet action()}
              <Button disabled={busy} onclick={check}>{$t('frameleaf_drive_try_again')}</Button>
            {/snippet}
            {current.error ?? $t('frameleaf_takeout_error_generic')}
          </Notice>
        {:else}
          <DriveProgress
            label={$t('frameleaf_takeout_step_check')}
            text={progress.total
              ? $t('frameleaf_export_checking_progress', { values: { done: progress.done, total: progress.total } })
              : $t('frameleaf_export_checking_started')}
            note={$t('frameleaf_export_checking_note')}
            done={progress.done}
            total={progress.total ?? undefined}
          />
        {/if}
      </div>
      <ExportNotes leave="server" />
    </Section>
  {:else if view === 'ready' && current}
    <ExportReview
      {format}
      run={current}
      {unreadable}
      bind:albums
      bind:locked
      bind:sender
      {busy}
      onAgain={again}
      onImport={startImport}
      onFinish={() => goto(hub)}
    />
  {:else if view === 'importing' && current && progress}
    <Hero
      label={$t('frameleaf_takeout_step_import')}
      icon={mdiSync}
      title={$t('frameleaf_export_importing_title', {
        values: { name: format === 'flickr' ? 'Flickr' : format === 'telegram' ? 'Telegram' : 'WhatsApp' },
      })}
      body={$t('frameleaf_drive_importing_body')}
    >
      {#snippet actions()}
        <Button
          disabled={busy || current?.state === TakeoutState.Cancelling}
          onclick={() => control(paused ? TakeoutControlAction.Resume : TakeoutControlAction.Pause)}
        >
          <Icon icon={paused ? mdiPlay : mdiPause} size="18" aria-hidden />
          {paused ? $t('frameleaf_drive_carry_on') : $t('frameleaf_drive_pause')}
        </Button>
      {/snippet}
      <div class="extra">
        <DriveProgress
          label={$t('frameleaf_takeout_step_import')}
          text={$t('frameleaf_drive_progress', {
            values: {
              done: current.counts.imported + current.counts.matched,
              total: current.counts.newAssets + current.counts.imported + current.counts.matched,
            },
          })}
          note={paused ? $t('frameleaf_drive_note_paused') : undefined}
          done={current.counts.imported + current.counts.matched}
          total={current.counts.newAssets + current.counts.imported + current.counts.matched}
        />
      </div>
    </Hero>
    <Section title={$t('frameleaf_export_while_title')}>
      <ExportNotes leave="server" />
      <DriveFoot>
        {#snippet back()}
          <Button disabled={current?.state === TakeoutState.Cancelling} onclick={() => (asking = true)}>
            {$t('frameleaf_drive_cancel_import')}
          </Button>
        {/snippet}
        <span class="note">{$t('frameleaf_export_unchanged')}</span>
      </DriveFoot>
    </Section>
    <ConfirmDialog
      bind:open={asking}
      title={$t('frameleaf_drive_cancel_title')}
      prompt={$t('frameleaf_drive_cancel_body')}
      confirmText={$t('frameleaf_drive_cancel_import')}
      cancelText={$t('frameleaf_drive_cancel_keep')}
      onConfirm={() => control(TakeoutControlAction.Cancel)}
    />
  {:else if (view === 'done' || view === 'unclear') && current}
    <ExportDone
      {format}
      run={current}
      failed={unreadable}
      {busy}
      onRetry={startImport}
      onDownload={download}
      onAgain={again}
      onFinish={() => goto(hub)}
    />
  {:else}
    <div class="loading"><Spinner label={$t('loading')} delay={300} /></div>
  {/if}
</KitPage>

<style>
  .stack {
    display: grid;
    gap: var(--fl-space-5);
    padding-bottom: var(--fl-space-6);
  }
  .extra {
    padding: 0 var(--fl-space-6) var(--fl-space-6);
  }
  .loading {
    display: grid;
    place-items: center;
    min-height: 240px;
  }
</style>
