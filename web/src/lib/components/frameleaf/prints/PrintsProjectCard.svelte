<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DesignThumb from '$lib/components/frameleaf/prints/DesignThumb.svelte';
  import type { PrintCatalogue, PrintProject } from '$lib/frameleaf/prints/api';
  import { variantLabel, type DesignStore } from '$lib/frameleaf/prints/design-store';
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
    store,
    onOpen,
    menu,
  }: {
    project: PrintProject;
    catalogue: PrintCatalogue;
    store?: DesignStore;
    onOpen?: () => void;
    menu?: Snippet;
  } = $props();

  /** A design's product, when this country's store has it. */
  const product = $derived(
    project.kind === 'design' ? store?.products.find(({ id }) => id === project.productId) : undefined,
  );
  const variant = $derived(product?.variants.find(({ id }) => id === project.design?.document.variantId));

  const coverId = $derived(
    project.book?.coverId ?? project.calendar?.months.find((month) => month.photoId)?.photoId ?? null,
  );
  /** What the shop asks for it now; null for a size it no longer sells. */
  const price = $derived(
    project.kind === 'design'
      ? (variant?.price ?? null)
      : project.book
        ? bookSold(catalogue, project.book)
          ? bookPrice(catalogue, project.book)
          : null
        : (catalogue.calendarSizes.find((entry) => entry.id === project.calendar?.sizeId)?.price ?? null),
  );
  /** The shop's price is in its own currency, which may change a moment before or after the catalogue's. */
  const currency = $derived(project.kind === 'design' && store ? store.currency : catalogue.currency);
  const detail = $derived.by(() => {
    if (project.kind === 'design') {
      if (!product) {
        return '';
      }
      const size = variant ? variantLabel(product, variant, store!.unitSystem) : $t('frameleaf_prints_size_not_sold');
      return [product.name, size].filter(Boolean).join(' · ');
    }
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
  {#if project.kind === 'design'}
    <DesignThumb {project} {store} />
  {:else if coverId}<img src={getAssetMediaUrl({ id: coverId, size: AssetMediaSize.Thumbnail })} alt="" />{/if}
  {#if project.kind === 'book'}<b>{project.title}</b>{:else if project.kind === 'calendar'}<i></i>{/if}
{/snippet}

<article class="pb-project">
  {#if onOpen}
    <button
      type="button"
      class="pb-project-cover"
      class:is-design={project.kind === 'design'}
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
      >{project.kind === 'design'
        ? detail
        : `${project.kind === 'calendar' ? $t('frameleaf_prints_calendar') : $t('frameleaf_prints_photo_book')} · ${detail}`}</small
    >
    <small
      >{$t('frameleaf_prints_project_edited', { values: { date: formatDay(project.updatedAt, $locale) } })}{price ===
      null
        ? ''
        : ` · ${formatMoney(price, currency, $locale)}`}</small
    >
  </div>
  <div class="pb-row">
    {#if onOpen}<Button onclick={onOpen}>{$t('frameleaf_prints_continue')}</Button>{/if}
    {@render menu?.()}
  </div>
</article>
