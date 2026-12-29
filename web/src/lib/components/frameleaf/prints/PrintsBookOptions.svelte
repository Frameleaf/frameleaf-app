<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import PrintsSaveStatus from '$lib/components/frameleaf/prints/PrintsSaveStatus.svelte';
  import type { BookDocument, PrintCatalogue } from '$lib/frameleaf/prints/api';
  import { bookSize, bookSold, pagesUsed, pageShape } from '$lib/frameleaf/prints/editors';
  import type { AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import type { Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** "Your book" (mock `BookOptions`): size, cover, pages and the live price, then the page's own buttons. */
  let {
    catalogue,
    book,
    price,
    status,
    warnings,
    onChange,
    onRetry,
    children,
  }: {
    catalogue: PrintCatalogue;
    book: BookDocument;
    price: number;
    status: AutosaveStatus;
    warnings: { id: string; title: string; text: string }[];
    onChange: (book: BookDocument) => void;
    onRetry: () => void;
    children?: Snippet;
  } = $props();

  const money = (cents: number) => formatMoney(cents, catalogue.currency, $locale);
  const size = $derived(bookSize(catalogue, book.sizeId));
  const sold = $derived(bookSold(catalogue, book));
  const covers = $derived(size?.covers ?? []);
  function pickSize(sizeId: string) {
    const next = catalogue.bookSizes.find((entry) => entry.id === sizeId);
    onChange({ ...book, sizeId, cover: next?.covers.includes(book.cover) ? book.cover : 'hard' });
  }
  const shapeName = (shape: number) =>
    Math.abs(shape - 1) < 0.02
      ? $t('frameleaf_prints_book_square')
      : shape > 1
        ? $t('frameleaf_prints_book_landscape')
        : $t('frameleaf_prints_book_portrait');
  const range = $derived(catalogue.bookPages);
</script>

<aside class="pb-side" aria-label={$t('frameleaf_prints_book_options')}>
  <div class="pb-card">
    <h2>{$headingName($t('frameleaf_prints_book_your_book'))}</h2>
    <div class="pb-field">
      <span>{$t('frameleaf_prints_size')}</span>
      <PrintsChoice
        label={$t('frameleaf_prints_size')}
        wrap
        value={book.sizeId}
        onChange={pickSize}
        options={catalogue.bookSizes.map((entry) => ({
          value: entry.id,
          label: entry.label,
          detail: shapeName(pageShape(entry)),
        }))}
      />
    </div>
    <div class="pb-field">
      <span>{$t('frameleaf_prints_book_cover')}</span>
      <PrintsChoice
        label={$t('frameleaf_prints_book_cover')}
        stack
        value={book.cover}
        onChange={(cover) => onChange({ ...book, cover })}
        options={covers.map((cover) => ({
          value: cover,
          label: $t(cover === 'soft' ? 'frameleaf_prints_book_soft_cover' : 'frameleaf_prints_book_hard_cover'),
          detail: size ? money(cover === 'soft' ? size.softPrice : size.hardPrice) : '',
        }))}
      />
    </div>
    <div class="pb-field is-row">
      <span>
        {$t('frameleaf_prints_book_pages')}
        {#if size}
          <small
            >{$t('frameleaf_prints_book_pages_included', {
              values: { count: range.included ?? range.min, price: money(size.extraPagePrice) },
            })}</small
          >
        {/if}
      </span>
      <PrintsQty
        label={$t('frameleaf_prints_book_pages')}
        value={book.pages}
        min={Math.max(range.min, pagesUsed(book))}
        max={range.max}
        step={range.step}
        lessLabel={$t('frameleaf_prints_book_fewer_pages', { values: { count: range.step } })}
        moreLabel={$t('frameleaf_prints_book_more_pages', { values: { count: range.step } })}
        onChange={(pages) => onChange({ ...book, pages })}
      />
    </div>
    <dl class="pb-sums">
      <div class="is-total">
        <dt>{$t('frameleaf_prints_price')}</dt>
        <dd aria-live="polite">{sold ? money(price) : '—'}</dd>
      </div>
    </dl>
    {@render children?.()}
    <PrintsSaveStatus {status} {onRetry} />
  </div>
  {#if !sold}
    <PrintsNotice tone="warning" title={$t('frameleaf_prints_size_not_sold')} />
  {/if}
  {#each warnings as warning (warning.id)}
    <PrintsNotice tone="warning" title={warning.title}>{warning.text}</PrintsNotice>
  {/each}
</aside>
