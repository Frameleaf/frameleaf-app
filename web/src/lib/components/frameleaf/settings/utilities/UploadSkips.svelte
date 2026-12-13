<script lang="ts">
  /**
   * Phones › Deleted photos that won't upload again (FL-1625, the prototype's `Skipped` in
   * `settings-v2/library/phones.jsx`, mock `notes/backup/receipts/20-skipped.png`): what this account
   * deleted while "Don't upload photos I deleted in Frameleaf again" is on (FL-813). An item still
   * in the Trash can be brought back, which wins; once it is gone for good it stays skipped until it is
   * allowed again. The server lists Locked items only to an unlocked session.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import BackLink from '$lib/components/frameleaf/settings/kit/BackLink.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { utilitiesUrl } from '$lib/frameleaf/utilities';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    allowUploadSkips,
    AssetMediaSize,
    getUploadSkips,
    restoreAssets,
    type UploadSkipItemDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiImageOffOutline } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const BRING_BACK_HOURS = 24;
  const PAGE_SIZE = 50;

  let enabled = $state<boolean | null>(null);
  let items = $state<UploadSkipItemDto[]>([]);
  let total = $state(0);
  let failed = $state(false);
  let retrying = $state(false);
  let more = $state(false);
  let busy = $state<string | null>(null);
  let said = $state('');

  const load = async () => {
    failed = false;
    try {
      const list = await getUploadSkips({ limit: PAGE_SIZE, offset: 0, includeTrashed: true });
      enabled = list.enabled;
      items = list.items;
      total = list.total;
    } catch {
      failed = true;
    }
  };
  onMount(() => void load());

  const retry = async () => {
    retrying = true;
    await load();
    retrying = false;
  };

  const showMore = async () => {
    more = true;
    try {
      const list = await getUploadSkips({ limit: PAGE_SIZE, offset: items.length, includeTrashed: true });
      const known = new Set(items.map(({ checksum }) => checksum));
      items = [...items, ...list.items.filter(({ checksum }) => !known.has(checksum))];
      total = list.total;
    } catch (error) {
      handleError(error, $t('frameleaf_state_load_failed_body'));
    } finally {
      more = false;
    }
  };

  const nameOf = (item: UploadSkipItemDto) => item.originalFileName ?? $t('frameleaf_upload_skips_unnamed');
  const hoursSince = (item: UploadSkipItemDto) => (Date.now() - Date.parse(item.deletedAt)) / 3_600_000;
  const inWindow = (item: UploadSkipItemDto) => !!item.assetId && hoursSince(item) < BRING_BACK_HOURS;
  const when = (item: UploadSkipItemDto) =>
    DateTime.fromISO(item.deletedAt, { locale: $locale }).toRelative({
      unit: hoursSince(item) < 1 ? 'minutes' : hoursSince(item) < BRING_BACK_HOURS ? 'hours' : 'days',
    }) ?? '';
  const statusOf = (item: UploadSkipItemDto) =>
    inWindow(item)
      ? $t('frameleaf_upload_skips_window', {
          values: { when: when(item), hours: Math.max(1, Math.ceil(BRING_BACK_HOURS - hoursSince(item))) },
        })
      : $t('frameleaf_upload_skips_skipped', { values: { when: when(item) } });

  const act = async (item: UploadSkipItemDto) => {
    const back = !!item.assetId;
    busy = item.checksum;
    try {
      const changed = item.assetId
        ? (await restoreAssets({ bulkIdsDto: { ids: [item.assetId] } })).count
        : (await allowUploadSkips({ uploadSkipAllowDto: { checksums: [item.checksum] } })).allowed;
      if (changed === 0) {
        throw new Error('The item changed since the list was loaded');
      }
      items = items.filter(({ checksum }) => checksum !== item.checksum);
      total = Math.max(0, total - 1);
      said = $t(back ? 'frameleaf_upload_skips_brought_back' : 'frameleaf_upload_skips_allowed', {
        values: { name: nameOf(item) },
      });
      if (items.length === 0 && total > 0) {
        await load();
      }
    } catch (error) {
      handleError(error, $t('frameleaf_upload_skips_action_failed'));
      await load();
    } finally {
      busy = null;
    }
  };
</script>

<KitPage>
  <BackLink href={utilitiesUrl('phones')} label={$t('frameleaf_phones_label')} />
  {#if failed}
    <InlineError message={$t('frameleaf_state_load_failed_body')} onRetry={retry} {retrying} />
  {:else if enabled === null}
    <ListSkeleton rows={4} />
  {:else if !enabled}
    <Notice tone="info" title={$t('frameleaf_upload_skips_off_title')}>{$t('frameleaf_upload_skips_off_body')}</Notice>
  {:else}
    <Said message={said} onDismiss={() => (said = '')} />
    <Notice tone="info" title={$t('frameleaf_upload_skips_notice_title')}>
      {$t('frameleaf_upload_skips_notice_body', { values: { hours: BRING_BACK_HOURS } })}
    </Notice>
    <Section
      title={total > 0
        ? $t('frameleaf_upload_skips_count', { values: { count: total } })
        : $t('frameleaf_upload_skips_none_title')}
    >
      {#if items.length > 0}
        <ul class="skipped">
          {#each items as item (item.checksum)}
            {@const back = !!item.assetId}
            <li>
              {#if item.assetId}
                <img src={getAssetMediaUrl({ id: item.assetId, size: AssetMediaSize.Thumbnail })} alt="" />
              {:else}
                <span class="gone" aria-hidden="true"><Icon icon={mdiImageOffOutline} size="22" /></span>
              {/if}
              <div class="words">
                <strong>{nameOf(item)}</strong>
                <span class:is-window={inWindow(item)}>{statusOf(item)}</span>
              </div>
              <div class="action">
                <Button
                  variant={back ? 'primary' : 'default'}
                  disabled={busy !== null}
                  label={$t(back ? 'frameleaf_upload_skips_bring_back_label' : 'frameleaf_upload_skips_allow_label', {
                    values: { name: nameOf(item) },
                  })}
                  onclick={() => void act(item)}
                >
                  {$t(back ? 'frameleaf_upload_skips_bring_back' : 'frameleaf_upload_skips_allow')}
                </Button>
              </div>
            </li>
          {/each}
        </ul>
        {#if items.length < total}
          <div class="more">
            <Button disabled={more} onclick={() => void showMore()}>{$t('frameleaf_upload_skips_more')}</Button>
          </div>
        {/if}
      {:else}
        <EmptyState compact message={$t('frameleaf_upload_skips_none_body')} />
      {/if}
    </Section>
  {/if}
</KitPage>

<style>
  .skipped {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .skipped li {
    display: grid;
    grid-template-columns: 56px minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .skipped li:first-child {
    border-top: 0;
  }
  .skipped img,
  .gone {
    width: 56px;
    height: 56px;
    border-radius: var(--fl-radius-control);
    object-fit: cover;
  }
  .gone {
    display: grid;
    place-items: center;
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
  .words {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .words strong {
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .words span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .words span.is-window {
    color: var(--fl-accent);
  }
  .more {
    display: flex;
    justify-content: center;
    padding-top: var(--fl-space-4);
  }
  @media (max-width: 560px) {
    .skipped li {
      grid-template-columns: 56px minmax(0, 1fr);
    }
    .action {
      grid-column: 2;
    }
  }
</style>
