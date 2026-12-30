<script lang="ts">
  /**
   * A highlight video made directly from a memory (FL-194, `REC-105`), next to "Make a movie in
   * Studio" in the memory player.
   *
   * The owner asks for it (length, resolution, sound, where it renders), and the server renders it
   * as a Studio export through the qualified render workers; nothing is created or contacted before
   * that. The run is the memory's private `highlight` export: this control follows it as the
   * server reports it (never inventing progress), offers to cancel it while it renders, and once it
   * is ready to download it or save it to the library. A failed or cancelled render can be tried
   * again with the same settings. A run already under way for the memory — started before a reload
   * or in another tab — is picked up instead of offering a second one.
   */
  import {
    MemoryExportFormat,
    MemoryExportStatus,
    cancelMemoryExport,
    createMemoryExport,
    downloadMemoryExport,
    getMemoryExport,
    getMemoryExports,
    isHttpError,
    saveMemoryExportToLibrary,
    type MemoryExportResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiDownload,
    mdiImagePlusOutline,
    mdiMovieOpenCheckOutline,
    mdiMovieOpenPlayOutline,
    mdiRefresh,
    mdiStopCircleOutline,
  } from '@mdi/js';
  import { t, type Translations } from 'svelte-i18n';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import MemoryHighlightDialog, {
    defaultHighlightChoice,
    type MemoryHighlightChoice,
  } from '$lib/components/frameleaf/MemoryHighlightDialog.svelte';
  import { exportProgress, isExportActive, latestExport } from '$lib/frameleaf/memory-stories';
  import { probeStudioHost } from '$lib/frameleaf/studio/capabilities';
  import type { StudioRenderEvidence } from '$lib/frameleaf/studio/host-contract';
  import { browserTimeZone } from '$lib/frameleaf/time-zones';
  import { Route } from '$lib/route';
  import { downloadBlob } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';

  let {
    memoryId,
    memoryTitle,
    pollMs = 2000,
    inMenu = false,
    onStatus,
  }: {
    memoryId: string;
    memoryTitle: string;
    /** How often a render in progress is asked for its state. */
    pollMs?: number;
    /** The player's "…" menu lists `actions()`, so only a render in progress and what went wrong show here. */
    inMenu?: boolean;
    /** A short message for the player's live region. */
    onStatus?: (message: string) => void;
  } = $props();

  let run = $state<MemoryExportResponseDto | undefined>();
  let busy = $state(false);
  let dialogOpen = $state(false);
  let initial = $state<MemoryHighlightChoice>(defaultHighlightChoice);
  let renderEvidence = $state<StudioRenderEvidence[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped when the memory changes or the control goes: an answer about an earlier run is dropped. */
  let generation = 0;

  const active = $derived(!!run && isExportActive(run.status));
  const percent = $derived(run ? Math.round(exportProgress(run) * 100) : 0);
  const savedAssetId = $derived(run?.highlight?.savedAssetId ?? null);
  const ended = $derived(run?.status === MemoryExportStatus.Failed || run?.status === MemoryExportStatus.Cancelled);

  const stopPolling = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const follow = () => {
    stopPolling();
    if (run && isExportActive(run.status)) {
      timer = setTimeout(() => void poll(), pollMs);
    }
  };

  const poll = async () => {
    const current = run;
    const asked = generation;
    if (!current) {
      return;
    }
    try {
      const next = await getMemoryExport({ id: current.id });
      if (asked !== generation) {
        return;
      }
      if (next.status === MemoryExportStatus.Ready && current.status !== MemoryExportStatus.Ready) {
        onStatus?.($t('frameleaf_memories_highlight_ready'));
      }
      run = next;
    } catch (error) {
      if (asked !== generation) {
        return;
      }
      // A 4xx will not change on its own (404: the run is gone with its memory; 401/403: no access), so stop
      // following; offline, timeouts, rate limits and server errors keep the run, and the next poll tries again.
      if (isHttpError(error) && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
        handleError(error, $t('frameleaf_memories_highlight_failed'));
        run = undefined;
      }
    }
    follow();
  };

  $effect(() => {
    const id = memoryId;
    generation++;
    stopPolling();
    run = undefined;
    let stale = false;
    void (async () => {
      try {
        const runs = await getMemoryExports({ memoryId: id });
        if (!stale) {
          run = latestExport(runs, id, MemoryExportFormat.Highlight);
          follow();
        }
      } catch {
        // an unreachable export list must not take the player down with it
      }
    })();
    return () => {
      stale = true;
      generation++;
      stopPolling();
    };
  });

  const openDialog = async (choice: MemoryHighlightChoice = defaultHighlightChoice) => {
    initial = choice;
    dialogOpen = true;
    // What the render workers verified, from this server only, so the dialog can name a refusal.
    ({ renderEvidence } = await probeStudioHost());
  };

  const start = async (choice: MemoryHighlightChoice) => {
    if (busy) {
      return;
    }
    busy = true;
    const asked = generation;
    try {
      const created = await createMemoryExport({
        id: memoryId,
        memoryExportCreateDto: {
          format: MemoryExportFormat.Highlight,
          highlight: { ...choice, timeZone: browserTimeZone() },
        },
      });
      if (asked !== generation) {
        return;
      }
      run = created;
      dialogOpen = false;
      onStatus?.($t('frameleaf_memories_highlight_started'));
      follow();
    } catch (error) {
      // the server's own reason: no qualified worker for this resolution, a source it may not render…
      handleError(error, $t('frameleaf_memories_highlight_failed'));
    } finally {
      busy = false;
    }
  };

  const retry = () => {
    const previous = run?.highlight;
    void openDialog(
      previous
        ? {
            lengthSeconds: previous.lengthSeconds,
            resolution: previous.resolution,
            audio: previous.audio,
            destination: previous.destination,
          }
        : defaultHighlightChoice,
    );
  };

  const cancel = async () => {
    if (!run || busy) {
      return;
    }
    busy = true;
    const asked = generation;
    try {
      const cancelled = await cancelMemoryExport({ id: run.id });
      if (asked !== generation) {
        return;
      }
      run = cancelled;
      onStatus?.($t('frameleaf_memories_highlight_cancelled'));
      follow();
    } catch (error) {
      handleError(error, $t('frameleaf_memories_highlight_failed'));
    } finally {
      busy = false;
    }
  };

  const download = async () => {
    if (!run?.isDownloadable || busy) {
      return;
    }
    busy = true;
    try {
      const blob = await downloadMemoryExport({ id: run.id });
      downloadBlob(blob, `${run.title}.mp4`);
    } catch (error) {
      handleError(error, $t('frameleaf_memories_highlight_failed'));
    } finally {
      busy = false;
    }
  };

  const save = async () => {
    if (!run?.isDownloadable || busy) {
      return;
    }
    busy = true;
    const asked = generation;
    try {
      const saved = await saveMemoryExportToLibrary({ id: run.id });
      if (asked !== generation) {
        return;
      }
      run = saved;
      onStatus?.($t('frameleaf_memories_highlight_saved'));
    } catch (error) {
      handleError(error, $t('frameleaf_memories_highlight_failed'));
    } finally {
      busy = false;
    }
  };

  /** What can be done now. While it renders that is only to stop it, which shows beside the progress. */
  export const actions = (): { key: Translations; icon: string; onSelect?: () => void; href?: string }[] => {
    if (active) {
      return [];
    }
    if (run?.status === MemoryExportStatus.Ready && run.isDownloadable) {
      return [
        { key: 'frameleaf_memories_highlight_download', icon: mdiDownload, onSelect: () => void download() },
        savedAssetId
          ? {
              key: 'frameleaf_memories_highlight_open_saved',
              icon: mdiMovieOpenCheckOutline,
              href: Route.viewAsset({ id: savedAssetId }),
            }
          : { key: 'frameleaf_memories_highlight_save', icon: mdiImagePlusOutline, onSelect: () => void save() },
        { key: 'frameleaf_memories_highlight', icon: mdiMovieOpenPlayOutline, onSelect: () => void openDialog() },
      ];
    }
    return ended
      ? [{ key: 'frameleaf_memories_highlight_retry', icon: mdiRefresh, onSelect: retry }]
      : [{ key: 'frameleaf_memories_highlight', icon: mdiMovieOpenPlayOutline, onSelect: () => void openDialog() }];
  };
</script>

{#if active}
  <span
    class="fmh-progress"
    role="status"
    aria-live="polite"
    aria-label={$t('frameleaf_memories_highlight_progress', { values: { percent } })}
  >
    <span class="fmh-bar" aria-hidden="true"><span class="fmh-fill" style:inline-size={`${percent}%`}></span></span>
    <span class="fmh-text">
      {run?.status === MemoryExportStatus.Cancelling
        ? $t('frameleaf_memories_highlight_cancelling')
        : $t('frameleaf_memories_highlight_progress', { values: { percent } })}
    </span>
  </span>
  <IconButton label={$t('frameleaf_memories_highlight_cancel')} onclick={() => void cancel()}>
    <Icon icon={mdiStopCircleOutline} size="20" />
  </IconButton>
{:else if !inMenu}
  {#each actions() as action (action.key)}
    <IconButton label={$t(action.key)} href={action.href} onclick={action.onSelect}>
      <Icon icon={action.icon} size="20" />
    </IconButton>
  {/each}
{/if}

{#if run?.status === MemoryExportStatus.Failed}
  <p class="fmh-error" role="alert">{run.error ?? $t('frameleaf_memories_highlight_failed')}</p>
{/if}

<MemoryHighlightDialog bind:open={dialogOpen} {memoryTitle} {initial} {busy} {renderEvidence} onStart={start} />

<style>
  /* The archive export's progress pill in MemoryPlayerPanel (.fmp-export), for the render. */
  .fmh-progress {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.25rem 0.625rem;
    border-radius: 999px;
    color: var(--fl-viewer-text);
    background: rgb(0 0 0 / 45%);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }
  .fmh-bar {
    display: block;
    inline-size: 5rem;
    block-size: 0.25rem;
    border-radius: 999px;
    background: rgb(255 255 255 / 30%);
    overflow: hidden;
  }
  .fmh-fill {
    display: block;
    block-size: 100%;
    background: var(--fl-viewer-text);
    transition: inline-size 200ms linear;
  }
  @media (prefers-reduced-motion: reduce) {
    .fmh-fill {
      transition: none;
    }
  }
  .fmh-error {
    flex-basis: 100%;
    margin: 0;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    text-shadow: 0 1px 2px rgb(0 0 0 / 60%);
  }
</style>
