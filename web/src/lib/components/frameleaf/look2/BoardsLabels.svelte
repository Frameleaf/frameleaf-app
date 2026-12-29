<script lang="ts">
  import SearchByTextNotice from '$lib/components/frameleaf/SearchByTextNotice.svelte';
  import SearchLabels from '$lib/components/frameleaf/look2/SearchLabels.svelte';
  import { t } from '$lib/frameleaf/american';
  import type { BoardsBar } from '$lib/frameleaf/boards2-bar';
  import { searchLabels, type SearchLabel } from '$lib/frameleaf/search-picks';
  import { searchWordsIn } from '$lib/frameleaf/search-words';
  import { locale } from '$lib/stores/preferences.store';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { LibraryViewScope } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose } from '@mdi/js';

  /** What narrows Boards now: one label for each filter and for the words looked for, each with its cross. */
  let { bar }: { bar: BoardsBar } = $props();

  /** The kind of item, by the name it has in Filter and in the sidebar. */
  const kind = $derived(bar.type === 'all' ? undefined : bar.types.find(({ id }) => id === bar.type));
  const labels = $derived<SearchLabel[]>(
    searchLabels($t, bar.query, {
      words: searchWordsIn($t, $locale),
      locale: $locale,
      nameFor: (field, id) =>
        field === 'tagIds'
          ? bar.tags.find((tag) => tag.id === id)?.value
          : railSession.albums[LibraryViewScope.Design]?.records.find((album) => album.id === id)?.albumName,
      // Unfiled is a page of its own, named by the heading.
    }).filter(
      ({ key, field }) =>
        !bar.scopeFields.includes(field ?? key) && field !== 'hasAlbums' && !(kind && (field ?? key) === 'type'),
    ),
  );
</script>

{#if labels.length > 0 || kind || bar.countCapped || bar.textFallback}
  <div class="fl2-bd-labels" aria-live="polite">
    {#if kind}
      {@const name = $t(kind.labelKey)}
      <span class="fl2-label">
        <span class="fl2-bd-label-name">{name}</span>
        <button
          type="button"
          class="fl2-label-x"
          aria-label={$t('frameleaf_search_remove_filter', { values: { filter: name } })}
          onclick={() => bar.setType('all')}><Icon icon={mdiClose} size="14" aria-hidden /></button
        >
      </span>
    {/if}
    <SearchLabels {labels} people={[]} onQuery={bar.setQuery} />
    {#if labels.length > 0 || kind}
      <button type="button" class="fl2-bd-text" onclick={bar.clear}>{$t('frameleaf_boards_clear_filters')}</button>
    {/if}
    {#if bar.countCapped}<span role="status">{$t('frameleaf_pro_count_capped')}</span>{/if}
    {#if bar.textFallback}<SearchByTextNotice />{/if}
  </div>
{/if}
