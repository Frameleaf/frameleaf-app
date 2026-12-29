<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsBookCover from '$lib/components/frameleaf/prints/PrintsBookCover.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsSpread from '$lib/components/frameleaf/prints/PrintsSpread.svelte';
  import type { BookDocument, SpreadLayout } from '$lib/frameleaf/prints/api';
  import { layoutFor, pagesUsed, spreadPages } from '$lib/frameleaf/prints/editors';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { Icon } from '@frameleaf/ui';
  import { mdiImageAlbum, mdiPencilOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /**
   * "Here's your book" (mock `BookEditor`, preview step): the cover, every spread and the blank pages left.
   * `review` is the phone's order-only view: the spreads are not links into the editor and its tools are hidden.
   */
  let {
    book,
    sourceName,
    left,
    photos,
    shape,
    layouts,
    review = false,
    onChangePhotos,
    onEdit,
  }: {
    book: BookDocument;
    sourceName: string;
    left: number;
    photos: Map<string, PrintPhoto>;
    shape: number;
    layouts: SpreadLayout[];
    review?: boolean;
    onChangePhotos: () => void;
    onEdit: (spreadId: string) => void;
  } = $props();

  const count = $derived(book.spreads.flatMap((spread) => spread.photoIds).length);
  const blanks = $derived(Math.max(0, Math.floor(book.pages / 2) - book.spreads.length));
</script>

<section class="pb-card" aria-labelledby="pb-book-made">
  <div class="pb-section-head">
    <h2 id="pb-book-made">
      {$t('frameleaf_prints_book_made_title')}
      <small>
        {sourceName
          ? $t('frameleaf_prints_book_made_summary', { values: { count, name: sourceName, pages: pagesUsed(book) } })
          : $t('frameleaf_prints_book_made_summary_unnamed', { values: { count, pages: pagesUsed(book) } })}
      </small>
    </h2>
    {#if !review}
      <div class="pb-row">
        <Button onclick={onChangePhotos}
          ><Icon icon={mdiImageAlbum} size="18" aria-hidden={true} />{$t('frameleaf_prints_book_change_photos')}</Button
        >
        <Button onclick={() => onEdit(book.spreads[0]?.id ?? 'cover')}
          ><Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />{$t('frameleaf_prints_book_edit_pages')}</Button
        >
      </div>
    {/if}
  </div>
  {#if left > 0}
    <PrintsNotice tone="info" title={$t('frameleaf_prints_book_left_title', { values: { count: left } })}>
      {$t('frameleaf_prints_book_left_text')}
    </PrintsNotice>
  {/if}
  <ol class="pb-book-grid" class:is-review={review}>
    <li>
      <PrintsBookCover {book} photo={photos.get(book.coverId ?? '')} {shape} small />
      <small>{$t('frameleaf_prints_book_cover_label')}</small>
    </li>
    {#each book.spreads as spread, at (spread.id)}
      {@const pages = spreadPages(at)}
      <li>
        {#if review}
          <PrintsSpread {spread} layout={layoutFor(layouts, spread.layout)} {shape} {photos} small />
        {:else}
          <button
            type="button"
            aria-label={$t('frameleaf_prints_book_edit_pages_label', { values: pages })}
            onclick={() => onEdit(spread.id)}
          >
            <PrintsSpread {spread} layout={layoutFor(layouts, spread.layout)} {shape} {photos} small />
          </button>
        {/if}
        <small>{$t('frameleaf_prints_book_pages_label', { values: pages })}</small>
      </li>
    {/each}
    {#each { length: blanks }, at (at)}
      <li>
        <div class="pb-spread is-small is-blank" style:aspect-ratio={String(shape * 2)}><i class="pb-gutter"></i></div>
        <small>{$t('frameleaf_prints_book_pages_blank', { values: spreadPages(book.spreads.length + at) })}</small>
      </li>
    {/each}
  </ol>
</section>

<style>
  /* The phone's review: one spread to a row, large enough to look at. */
  .pb-book-grid.is-review {
    grid-template-columns: minmax(0, 1fr);
  }
  .pb-book-grid.is-review :global(.pb-cover) {
    width: 60%;
  }
</style>
