<script lang="ts" module>
  /** Where a book starts: an album or a memory by id, or a trip's photos. */
  export type PrintSource = {
    kind: 'album' | 'memory' | 'trip';
    id: string;
    name: string;
    detail: string;
    count: number;
    thumb: string;
    assetIds?: string[];
  };
</script>

<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import MoreRows, { rowPage } from '$lib/components/frameleaf/MoreRows.svelte';
  import { albumCoverUrl, showsCover } from '$lib/frameleaf/album-covers';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { formatDay } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, MemoryType, searchMemories, type MemoryResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight, mdiMagnify } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * "Make a book from…" (mock `SourcePicker`): an album, a memory or a trip, with the search field
   * focused on open. A trip is a memory of an outing over more than one day; its photos are sent.
   */
  let { title, onPick, onClose }: { title?: string; onPick: (source: PrintSource) => void; onClose: () => void } =
    $props();

  let open = $state(true);
  let query = $state('');
  let kind = $state<'all' | 'album' | 'memory' | 'trip'>('all');
  let others = $state<PrintSource[]>([]);
  const sources = $derived<PrintSource[]>([
    ...railSession
      .listed()
      .filter((album) => album.assetCount > 0)
      .map((album) => ({
        kind: 'album' as const,
        id: album.id,
        name: album.albumName,
        detail: $t('frameleaf_prints_source_album'),
        count: album.assetCount,
        thumb: '',
      })),
    ...others,
  ]);
  /** Rows drawn so far; more are drawn as the end of the list is scrolled near. */
  let rowLimit = $state(rowPage());
  const thumbOf = (source: PrintSource) => (source.kind === 'album' ? (albumCoverUrl(source.id) ?? '') : source.thumb);
  let loading = $state(true);
  let failed = $state(false);

  const thumb = (id: string | null | undefined) => (id ? getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail }) : '');
  const isTrip = (memory: MemoryResponseDto) =>
    memory.type === MemoryType.EventStory && 'dayCount' in memory.data && (memory.data.dayCount ?? 0) > 1;
  const memoryName = (memory: MemoryResponseDto) =>
    memory.title || ('title' in memory.data && memory.data.title) || formatDay(memory.memoryAt, $locale);

  async function load() {
    loading = true;
    failed = false;
    try {
      const [, memories] = await Promise.all([railSession.loadListed(), searchMemories({ size: 100 })]);
      others = memories
        .filter((memory) => memory.assets.length > 0)
        .map((memory): PrintSource => {
          const trip = isTrip(memory);
          return {
            kind: trip ? 'trip' : 'memory',
            id: memory.id,
            name: memoryName(memory),
            detail: trip ? $t('frameleaf_prints_source_trip') : $t('frameleaf_prints_source_memory'),
            count: memory.assets.length,
            thumb: thumb(memory.assets[0]?.id),
            assetIds: trip ? memory.assets.map((asset) => asset.id) : undefined,
          };
        });
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  }
  onMount(() => void load());

  const shown = $derived(
    sources.filter(
      (source) =>
        (kind === 'all' || source.kind === kind) && source.name.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
</script>

<Dialog bind:open title={title ?? $t('frameleaf_prints_book_from')} closeLabel={$t('close')} onClosed={onClose}>
  <div class="pb-picker is-narrow">
    <label class="pb-search">
      <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
      <span class="pb-sr">{$t('frameleaf_prints_search_sources')}</span>
      <input data-initial-focus type="search" bind:value={query} placeholder={$t('frameleaf_prints_search_sources')} />
    </label>
    <PrintsChoice
      label={$t('frameleaf_prints_show')}
      value={kind}
      onChange={(value) => (kind = value)}
      options={[
        { value: 'all', label: $t('frameleaf_prints_show_all') },
        { value: 'album', label: $t('frameleaf_prints_show_albums') },
        { value: 'memory', label: $t('frameleaf_prints_show_memories') },
        { value: 'trip', label: $t('frameleaf_prints_show_trips') },
      ]}
    />
    {#if failed}
      <p class="pb-muted pb-none" role="alert">{$t('frameleaf_prints_sources_failed')}</p>
    {:else if loading}
      <p class="pb-muted pb-none" aria-busy="true">{$t('frameleaf_prints_loading')}</p>
    {:else if shown.length}
      <ul class="pb-source-list">
        {#each shown.slice(0, rowLimit) as source (`${source.kind}-${source.id}`)}
          {@const image = thumbOf(source)}
          <li use:showsCover={source.kind === 'album' ? source.id : undefined}>
            <button
              type="button"
              onclick={() => {
                onPick({ ...source, thumb: image });
                open = false;
              }}
            >
              {#if image}<img src={image} alt="" loading="lazy" />{:else}<span></span>{/if}
              <span>
                <strong>{source.name}</strong>
                <small
                  >{source.detail} · {$t('frameleaf_prints_photo_count', { values: { count: source.count } })}</small
                >
              </span>
              <Icon icon={mdiChevronRight} size="18" aria-hidden={true} />
            </button>
          </li>
        {/each}
        {#if shown.length > rowLimit}
          {#key rowLimit}<MoreRows onNear={() => (rowLimit += rowPage())} />{/key}
        {/if}
      </ul>
    {:else}
      <p class="pb-muted pb-none">
        {query.trim()
          ? $t('frameleaf_prints_sources_no_match', { values: { query: query.trim() } })
          : $t('frameleaf_prints_sources_none')}
      </p>
    {/if}
  </div>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
  {/snippet}
</Dialog>
