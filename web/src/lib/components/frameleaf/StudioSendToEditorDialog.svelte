<script lang="ts">
  /**
   * Send a Studio project to another video editor (FL-1566, Beta; approved mock 2026-11-26,
   * prototype `StudioSendBack.jsx`). The person picks the editor, sees what that kind of file can't
   * carry, and downloads it. The saved project is what is written; the project is not changed.
   *
   * The AAF row of the mock (Media Composer, Pro Tools) waits for an AAF writer and is not offered.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import {
    SEND_BACK_TARGETS,
    sendBackArchiveName,
    sendBackGroups,
    type SendBackTarget,
  } from '$lib/frameleaf/studio/send-back';
  import { downloadBlob, downloadUrlPost } from '$lib/utils';
  import { getByteUnitString } from '$lib/utils/byte-units';
  import {
    downloadStudioSendBack,
    getBaseUrl,
    getStudioSendBack,
    type StudioSendBackDto,
    type StudioSendBackTarget,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertOutline, mdiCheckCircleOutline, mdiDownload } from '@mdi/js';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  let {
    open = $bindable(false),
    projectId,
  }: {
    open?: boolean;
    /** The saved project to send. */
    projectId: string;
  } = $props();

  let to = $state<SendBackTarget>('premiere');
  let withMedia = $state(false);
  let report = $state<StudioSendBackDto | null>(null);
  let failed = $state(false);
  let busy = $state(false);
  /** The file that was downloaded, once one was. */
  let done = $state<{ fileName: string; streaming: boolean } | null>(null);
  /** Not reactive: the opening a late answer belongs to. */
  let opening = 0;

  const tr = (key: string, values?: Record<string, string | number>) => $t(key as Translations, { values });

  const load = async () => {
    const mine = ++opening;
    report = null;
    failed = false;
    try {
      const answer = await getStudioSendBack({ id: projectId });
      if (mine === opening) {
        report = answer;
      }
    } catch {
      if (mine === opening) {
        failed = true;
      }
    }
  };

  $effect(() => {
    if (open) {
      to = 'premiere';
      withMedia = false;
      done = null;
      busy = false;
      void load();
    } else {
      opening++;
    }
  });

  const editor = $derived(SEND_BACK_TARGETS[to].editor ?? tr('frameleaf_studio_send_back_any_editor'));
  const target = $derived(report?.targets.find((item) => item.target === (to as StudioSendBackTarget)) ?? null);
  const archive = $derived(withMedia && to === 'resolve' && (report?.media.files ?? 0) > 0);
  const fileName = $derived(target ? (archive ? sendBackArchiveName(target.fileName) : target.fileName) : '');
  const groups = $derived(target ? sendBackGroups(to, target.staysBehind) : []);

  const download = async () => {
    if (!target || busy) {
      return;
    }
    failed = false;
    if (archive) {
      // The archive holds the original files, so the browser streams it straight to disk.
      downloadUrlPost(`${getBaseUrl()}/studio/projects/${projectId}/send-back/archive`, [], fileName);
      done = { fileName, streaming: true };
      return;
    }
    busy = true;
    try {
      const blob = await downloadStudioSendBack({
        id: projectId,
        studioSendBackFileDto: { target: to as StudioSendBackTarget },
      });
      downloadBlob(blob, fileName);
      done = { fileName, streaming: false };
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  };
</script>

<Dialog bind:open title={tr('frameleaf_studio_send_back_title')} closeLabel={$t('close')} size="medium">
  <div class="ssb" data-testid="studio-send-back-dialog">
    <div class="top">
      <span class="beta">{tr('frameleaf_studio_editor_import_beta')}</span>
    </div>
    {#if done}
      <p class="note ok" role="status">
        <Icon icon={mdiCheckCircleOutline} size="18" />
        <span>
          {tr(done.streaming ? 'frameleaf_studio_send_back_downloading' : 'frameleaf_studio_send_back_done', {
            file: done.fileName,
          })}
        </span>
      </p>
      <p>{tr(`frameleaf_studio_send_back_how_${to}`)}</p>
      <p class="muted small">{tr('frameleaf_studio_send_back_relink')}</p>
    {:else}
      <p>{tr('frameleaf_studio_send_back_intro')}</p>
      {#if failed}
        <p class="note warn" role="alert">
          <Icon icon={mdiAlertOutline} size="18" />
          <span>{tr('frameleaf_studio_send_back_failed')}</span>
        </p>
      {/if}
      <div class="columns">
        <section aria-labelledby="ssb-to">
          <h3 id="ssb-to">{tr('frameleaf_studio_send_back_send_to')}</h3>
          <ul class="picks">
            {#each Object.entries(SEND_BACK_TARGETS) as [id, item] (id)}
              <li>
                <label>
                  <input type="radio" name="ssb-target" value={id} bind:group={to} />
                  <span>
                    <strong>{item.editor ?? tr('frameleaf_studio_send_back_any_editor')}</strong>
                    <small>{item.file ?? tr('frameleaf_studio_send_back_file_edl')}</small>
                  </span>
                </label>
              </li>
            {/each}
          </ul>
          {#if to === 'resolve' && report && report.media.files > 0}
            <label class="use">
              <input type="checkbox" bind:checked={withMedia} />
              <span>
                {tr('frameleaf_studio_send_back_include_media')}
                <small class="muted">
                  · {tr('frameleaf_studio_send_back_include_media_size', {
                    size: getByteUnitString(report.media.sizeBytes, $locale ?? undefined),
                  })}
                </small>
              </span>
            </label>
          {/if}
        </section>
        <section aria-labelledby="ssb-behind">
          <h3 id="ssb-behind">{tr('frameleaf_studio_send_back_stays_behind')}</h3>
          {#if !report && !failed}
            <p class="waiting"><Spinner label={$t('loading')} /></p>
          {:else if report}
            {#if groups.length === 0 && report.media.unnamed === 0}
              <p class="muted">{tr('frameleaf_studio_send_back_nothing')}</p>
            {/if}
            <ul class="groups">
              {#each groups as group (group.code)}
                <li>
                  <strong>
                    {tr(`frameleaf_studio_send_back_${group.code}`)}
                    {#if group.clips.length > 0}<small>· {group.clips.length}</small>{/if}
                  </strong>
                  <small>{tr(`frameleaf_studio_send_back_${group.code}_reason`, { editor })}</small>
                  {#if group.clips.length > 0}
                    <ul class="names">
                      {#each group.clips as clip, index (index)}
                        <li>{clip}</li>
                      {/each}
                    </ul>
                  {/if}
                </li>
              {/each}
              {#if report.media.unnamed > 0}
                <li>
                  <small>{tr('frameleaf_studio_send_back_unnamed', { count: report.media.unnamed })}</small>
                </li>
              {/if}
            </ul>
          {/if}
        </section>
      </div>
    {/if}
  </div>

  {#snippet actions()}
    {#if done}
      <Button variant="primary" onclick={() => (open = false)}>{$t('done')}</Button>
    {:else}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={!target || busy} onclick={() => void download()}>
        <Icon icon={mdiDownload} size="18" />
        {tr('frameleaf_studio_send_back_download', { file: fileName })}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  .ssb {
    display: grid;
    gap: var(--fl-space-3);
  }
  .ssb p {
    margin: 0;
  }
  .top {
    display: flex;
    align-items: center;
  }
  .beta {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    /* The accent on its own soft fill; the text-on-accent colour is for a solid accent ground. */
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  /* A heading reads above the bold row names under it: 16px over it, 8px under. */
  h3 {
    margin: var(--fl-space-1) 0 var(--fl-space-2);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .columns {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
    gap: var(--fl-space-6);
  }
  .picks,
  .groups {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .picks label,
  .use {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
  }
  .picks label > span,
  .groups li {
    display: grid;
  }
  .use {
    margin-top: var(--fl-space-4);
  }
  .names {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-1) var(--fl-space-2);
    margin: var(--fl-space-1) 0 0;
    padding: 0;
    list-style: none;
    font-size: var(--fl-font-small);
  }
  .muted,
  .picks small,
  .groups small {
    color: var(--fl-muted);
  }
  .groups strong small {
    font-weight: 400;
  }
  .small,
  small {
    font-size: var(--fl-font-small);
  }
  .note {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
  }
  .note.warn {
    color: var(--fl-warning);
  }
  .note.ok {
    color: var(--fl-success-text, var(--fl-success));
  }
  .waiting {
    display: flex;
    align-items: center;
  }
</style>
