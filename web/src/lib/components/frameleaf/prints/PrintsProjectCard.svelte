<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import type { PrintCatalogue, PrintProject } from '$lib/frameleaf/prints/api';
  import { bookPrice, bookSold } from '$lib/frameleaf/prints/editors';
  import { formatDay } from '$lib/frameleaf/prints/prints';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** A book or calendar draft (mock `ProjectCard`). Without `onOpen` (in the trash) it is not opened. */
  let {
    project,
    catalogue,
    onOpen,
    menu,
  }: { project: PrintProject; catalogue: PrintCatalogue; onOpen?: () => void; menu?: Snippet } = $props();

  const coverId = $derived(
    project.book?.coverId ?? project.calendar?.months.find((month) => month.photoId)?.photoId ?? null,
  );
  /** What the shop asks for it now; null for a size it no longer sells. */
  const price = $derived(
    project.book
      ? bookSold(catalogue, project.book)
        ? bookPrice(catalogue, project.book)
        : null
      : (catalogue.calendarSizes.find((entry) => entry.id === project.calendar?.sizeId)?.price ?? null),
  );
  const detail = $derived.by(() => {
    if (project.book) {
      const size = catalogue.bookSizes.find((entry) => entry.id === project.book!.sizeId);
      return $t(
        project.book.cover === 'hard' ? 'frameleaf_prints_project_book_hard' : 'frameleaf_prints_project_book_soft',
        {
          values: { size: size?.label ?? '', pages: project.book.pages },
        },
      );
    }
    const size = catalogue.calendarSizes.find((entry) => entry.id === project.calendar?.sizeId);
    return $t('frameleaf_prints_project_calendar', {
      values: { size: size?.label ?? '', year: project.calendar?.year ?? '' },
    });
  });
</script>

{#snippet cover()}
  {#if coverId}<img src={getAssetMediaUrl({ id: coverId, size: AssetMediaSize.Thumbnail })} alt="" />{/if}
  {#if project.kind === 'book'}<b>{project.title}</b>{:else}<i></i>{/if}
{/snippet}

<article class="pb-project">
  {#if onOpen}
    <button
      type="button"
      class="pb-project-cover"
      class:is-calendar={project.kind === 'calendar'}
      onclick={onOpen}
      aria-label={$t('frameleaf_prints_open_project', { values: { title: project.title } })}
    >
      {@render cover()}
    </button>
  {:else}
    <div class="pb-project-cover" class:is-calendar={project.kind === 'calendar'}>{@render cover()}</div>
  {/if}
  <div class="pb-project-text">
    <strong>{project.title}</strong>
    <small
      >{project.kind === 'calendar' ? $t('frameleaf_prints_calendar') : $t('frameleaf_prints_photo_book')} · {detail}</small
    >
    <small
      >{$t('frameleaf_prints_project_edited', { values: { date: formatDay(project.updatedAt, $locale) } })}{price ===
      null
        ? ''
        : ` · ${formatMoney(price, catalogue.currency, $locale)}`}</small
    >
  </div>
  <div class="pb-row">
    {#if onOpen}<Button onclick={onOpen}>{$t('frameleaf_prints_continue')}</Button>{/if}
    {@render menu?.()}
  </div>
</article>
