<script lang="ts">
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';
  import InlineError from './InlineError.svelte';
  import SharedLinkCopyButton from './SharedLinkCopyButton.svelte';
  import Skeleton from './Skeleton.svelte';
  import StatusLine from './StatusLine.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { groupUploadVisits, type UploadVisit } from '$lib/frameleaf/upload-link';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { asUrl } from '$lib/services/shared-link.service';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    deleteAssets,
    getSharedLinkUploads,
    updateSharedLink,
    type SharedLinkResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiLinkOff } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /**
   * FL-887: the owner's view of an upload-only link (mock screen 6, "Owner: activity"): whether it still works, when
   * it ends, how full it is, and who added what, a visit at a time, with "Remove these…" for each visit.
   */
  let { open = $bindable(false), link }: { open?: boolean; link: SharedLinkResponseDto } = $props();

  const album = $derived(link.album?.albumName ?? '');
  let current = $state<SharedLinkResponseDto | undefined>();
  const shown = $derived(current ?? link);
  let visits = $state<UploadVisit[]>([]);
  let loading = $state(true);
  let failed = $state(false);
  let stopping = $state(false);
  /** What Stop link or Remove these… just did. */
  let notice = $state<string | undefined>();

  /**
   * Said in the dialog while it is open; a toast once it has been closed, so it isn't lost. A toast
   * can't show over the open dialog: `showModal()` puts the dialog in the browser's top layer.
   */
  const report = (message: string) => {
    if (open) {
      notice = message;
    } else {
      toastManager.primary(message);
    }
  };

  const ended = $derived(!!shown.expiresAt && Date.parse(shown.expiresAt) <= Date.now());
  const count = $derived(shown.uploadCount ?? 0);
  const limit = $derived(shown.uploadLimit ?? null);
  const fullDate = (at: string) => formatDateTime(at, { dateStyle: 'full' }, $locale ?? undefined);
  const when = (at: string) => formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' }, $locale ?? undefined);

  let loadGeneration = 0;
  const load = async (targetId = link.id) => {
    const generation = ++loadGeneration;
    loading = true;
    failed = false;
    try {
      const result = groupUploadVisits(await getSharedLinkUploads({ id: targetId }));
      if (generation === loadGeneration && open && link.id === targetId) {
        visits = result;
      }
    } catch {
      if (generation === loadGeneration && open && link.id === targetId) {
        failed = true;
      }
    } finally {
      if (generation === loadGeneration) {
        loading = false;
      }
    }
  };

  let loadedForId: string | undefined;
  $effect(() => {
    const targetId = link.id;
    if (open) {
      if (loadedForId !== targetId) {
        loadedForId = targetId;
        current = undefined;
        notice = undefined;
        visits = [];
        void load(targetId);
      }
    } else if (loadedForId !== undefined) {
      loadedForId = undefined;
      loadGeneration++;
    }
  });

  const itemsOf = (visit: UploadVisit) => {
    const photos = $t('frameleaf_upload_link.count_photos', { values: { count: visit.photos } });
    const videos = $t('frameleaf_upload_link.count_videos', { values: { count: visit.videos } });
    if (visit.photos > 0 && visit.videos > 0) {
      return $t('frameleaf_upload_link.count_both', { values: { photos, videos } });
    }
    return visit.videos > 0 ? videos : photos;
  };
  const nameOf = (visit: UploadVisit) => visit.name ?? $t('frameleaf_upload_link.no_name');

  const stop = async () => {
    stopping = true;
    try {
      current = await updateSharedLink({ id: link.id, sharedLinkEditDto: { expiresAt: new Date().toISOString() } });
      eventManager.emit('SharedLinkUpdate', { album: link.album, ...current });
      report($t('frameleaf_upload_link.stopped', { values: { album } }));
    } catch (error) {
      handleError(error, $t('frameleaf_upload_link.error'));
    } finally {
      stopping = false;
    }
  };

  const remove = async (visit: UploadVisit) => {
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_upload_link.remove_title', { values: { name: nameOf(visit) } }),
      prompt: $t('frameleaf_upload_link.remove_body', { values: { count: visit.assetIds.length, album } }),
      confirmText: $t('frameleaf_upload_link.remove_confirm'),
    });
    if (!confirmed) {
      return;
    }
    try {
      // To the Trash, where the owner can restore them: the least that takes them out of the album.
      await deleteAssets({ assetBulkDeleteDto: { ids: visit.assetIds } });
      visits = visits.filter((other) => other !== visit);
      report($t('frameleaf_upload_link.removed'));
    } catch (error) {
      handleError(error, $t('frameleaf_upload_link.error'));
    }
  };
</script>

<Dialog title={$t('frameleaf_upload_link.page_title')} closeLabel={$t('close')} size="medium" bind:open>
  <div class="ula">
    <p class="ula-lead">{$t('frameleaf_upload_link.log_lead', { values: { album } })}</p>
    <StatusLine state={notice ? 'saved' : undefined} message={notice} />

    <section class="ula-card" aria-labelledby="ula-link">
      <div class="ula-card-head">
        <h3 id="ula-link">{$t('frameleaf_upload_link.the_link')}</h3>
        <div class="ula-actions">
          <SharedLinkCopyButton variant="default" value={asUrl(shown)} label={$t('frameleaf_upload_link.copy')} />
          {#if !ended}
            <span class="ula-danger">
              <Button disabled={stopping} onclick={() => void stop()}>
                <Icon icon={mdiLinkOff} size="18" aria-hidden={true} />
                {$t('frameleaf_upload_link.stop')}
              </Button>
            </span>
          {/if}
        </div>
      </div>
      <ul class="ula-facts">
        <li class="ula-status" data-ended={ended || undefined}>
          {ended ? $t('frameleaf_upload_link.status_ended') : $t('frameleaf_upload_link.status_working')}
        </li>
        <li>
          {shown.expiresAt
            ? $t(ended ? 'frameleaf_upload_link.ended_on' : 'frameleaf_upload_link.ends_on', {
                values: { date: fullDate(shown.expiresAt) },
              })
            : $t('frameleaf_upload_link.never_ends')}
        </li>
        {#if shown.askUploaderName}<li>{$t('frameleaf_upload_link.asks_name')}</li>{/if}
        <li>
          {limit
            ? $t('frameleaf_upload_link.progress', { values: { count, limit } })
            : $t('frameleaf_upload_link.limit_items', { values: { count } })}
        </li>
      </ul>
      {#if limit}
        <progress class="ula-progress" max={limit} value={Math.min(count, limit)} aria-hidden="true"></progress>
      {/if}
    </section>

    <section class="ula-card" aria-labelledby="ula-log" aria-busy={loading}>
      <h3 id="ula-log">{$t('frameleaf_upload_link.log_title')}</h3>
      {#if loading}
        <Skeleton variant="text" lines={3} />
      {:else if failed}
        <InlineError message={$t('frameleaf_upload_link.error')} onRetry={() => void load()} />
      {:else if visits.length === 0}
        <div class="ula-empty">
          <strong>{$t('frameleaf_upload_link.log_empty')}</strong>
          <p>{$t('frameleaf_upload_link.log_empty_body')}</p>
        </div>
      {:else}
        <ul class="ula-visits">
          {#each visits as visit (visit.key)}
            <li class="ula-visit">
              <span class="ula-avatar" data-anonymous={!visit.name || undefined} aria-hidden="true">
                {visit.name ? visit.name.slice(0, 1).toUpperCase() : '?'}
              </span>
              <span class="ula-who">
                <strong>{nameOf(visit)}</strong>
                <small>{when(visit.at)} · {itemsOf(visit)}</small>
              </span>
              <span class="ula-thumbs">
                {#each visit.assetIds.slice(0, 3) as id (id)}
                  <img src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
                {/each}
              </span>
              <Button onclick={() => void remove(visit)}>{$t('frameleaf_upload_link.remove')}</Button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
  {#snippet actions()}
    <Button variant="primary" onclick={() => (open = false)}>{$t('done')}</Button>
  {/snippet}
</Dialog>

<style>
  .ula {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-6);
  }
  .ula-lead {
    color: var(--fl-muted);
  }
  .ula-card {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .ula-card h3 {
    font-size: 1rem;
    font-weight: 600;
  }
  .ula-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .ula-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .ula-danger :global(button) {
    color: var(--fl-danger);
  }
  .ula-facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2) var(--fl-space-6);
    color: var(--fl-muted);
  }
  .ula-status {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-text);
    font-weight: 600;
  }
  .ula-status::before {
    content: '';
    width: var(--fl-space-2);
    height: var(--fl-space-2);
    border-radius: 50%;
    background: var(--fl-accent);
  }
  .ula-status[data-ended]::before {
    background: var(--fl-muted);
  }
  .ula-progress {
    width: 100%;
    accent-color: var(--fl-accent);
  }
  .ula-empty {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4) 0;
  }
  .ula-empty p {
    color: var(--fl-muted);
  }
  .ula-visits {
    display: flex;
    flex-direction: column;
  }
  .ula-visit {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
  }
  .ula-visit + .ula-visit {
    border-top: 1px solid var(--fl-border);
  }
  /* People pictures are rounded squares. */
  .ula-avatar {
    display: grid;
    place-items: center;
    width: var(--fl-space-10);
    height: var(--fl-space-10);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-accent), transparent 70%);
    font-weight: 600;
  }
  .ula-avatar[data-anonymous] {
    background: var(--fl-border);
  }
  .ula-who {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 10rem;
  }
  .ula-who small {
    color: var(--fl-muted);
  }
  .ula-thumbs {
    display: flex;
    gap: var(--fl-space-1);
  }
  .ula-thumbs img {
    width: var(--fl-space-12);
    height: var(--fl-space-12);
    object-fit: cover;
    border-radius: var(--fl-radius-control);
  }
</style>
