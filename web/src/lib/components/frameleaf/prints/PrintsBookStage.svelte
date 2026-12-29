<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsBookCover from '$lib/components/frameleaf/prints/PrintsBookCover.svelte';
  import PrintsSpread from '$lib/components/frameleaf/prints/PrintsSpread.svelte';
  import type { BookDocument, SpreadLayout } from '$lib/frameleaf/prints/api';
  import { layoutFor, pagesUsed, patchSpread, spreadPages } from '$lib/frameleaf/prints/editors';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertOutline,
    mdiArrowLeft,
    mdiArrowRight,
    mdiPlus,
    mdiSwapHorizontal,
    mdiViewGridOutline,
  } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * "Edit pages" (mock `BookEditor`, edit step): the selected spread or the cover on a stage, its tools, and the
   * strip of every spread below. Arrow keys, Home and End move through the strip.
   */
  let {
    book,
    selected,
    slot,
    photos,
    shape,
    layouts,
    maxPages,
    warned,
    onSelect,
    onSlot,
    onSwap,
    onLayout,
    onMove,
    onAdd,
    onChange,
  }: {
    book: BookDocument;
    /** 'cover' or a spread id. */
    selected: string;
    slot: number | null;
    photos: Map<string, PrintPhoto>;
    shape: number;
    layouts: SpreadLayout[];
    maxPages: number;
    /** Spread ids with a warning. */
    warned: Set<string>;
    onSelect: (id: string) => void;
    onSlot: (slot: number) => void;
    onSwap: () => void;
    onLayout: () => void;
    onMove: (by: -1 | 1) => void;
    onAdd: () => void;
    onChange: (book: BookDocument) => void;
  } = $props();

  let strip = $state<HTMLElement>();
  const index = $derived(book.spreads.findIndex((spread) => spread.id === selected));
  const spread = $derived(index >= 0 ? book.spreads[index] : undefined);
  const layout = $derived(spread ? layoutFor(layouts, spread.layout) : undefined);
  const pagesLabel = (at: number) => $t('frameleaf_prints_book_pages_label', { values: spreadPages(at) });
  const selectedPhoto = $derived(spread && slot !== null ? photos.get(spread.photoIds[slot] ?? '') : undefined);

  async function onStripKey(event: KeyboardEvent) {
    const ids = ['cover', ...book.spreads.map((entry) => entry.id)];
    const at = ids.indexOf(spread ? selected : 'cover');
    const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: ids.length - 1 }[event.key];
    if (next === undefined || next < 0 || next >= ids.length) {
      return;
    }
    event.preventDefault();
    onSelect(ids[next]);
    await tick();
    strip?.querySelector<HTMLElement>(`[data-page="${CSS.escape(ids[next])}"]`)?.focus();
  }
</script>

<section
  class="pb-card pb-book-stage"
  aria-label={spread ? pagesLabel(index) : $t('frameleaf_prints_book_cover_label')}
>
  {#if !spread}
    <div class="pb-section-head">
      <h2>{$headingName($t('frameleaf_prints_book_cover_label'))}</h2>
      <Button onclick={onSwap}
        ><Icon icon={mdiSwapHorizontal} size="18" aria-hidden={true} />{$t(
          'frameleaf_prints_book_change_cover_photo',
        )}</Button
      >
    </div>
    <div class="pb-cover-stage">
      <PrintsBookCover {book} photo={photos.get(book.coverId ?? '')} {shape} />
    </div>
    <label>
      {$t('frameleaf_prints_book_cover_title')}
      <input
        value={book.title}
        maxlength={60}
        oninput={(event) => onChange({ ...book, title: event.currentTarget.value })}
      />
    </label>
  {:else}
    <div class="pb-section-head">
      <h2>
        {pagesLabel(index)}
        <small>{layout?.name}</small>
      </h2>
      <div class="pb-row">
        <Button onclick={onLayout}
          ><Icon icon={mdiViewGridOutline} size="18" aria-hidden={true} />{$t(
            'frameleaf_prints_book_change_layout',
          )}</Button
        >
        <Button disabled={slot === null} onclick={onSwap}
          ><Icon icon={mdiSwapHorizontal} size="18" aria-hidden={true} />{$t(
            'frameleaf_prints_book_swap_photo',
          )}</Button
        >
        <Button label={$t('frameleaf_prints_book_move_earlier')} disabled={index === 0} onclick={() => onMove(-1)}
          ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} /></Button
        >
        <Button
          label={$t('frameleaf_prints_book_move_later')}
          disabled={index === book.spreads.length - 1}
          onclick={() => onMove(1)}><Icon icon={mdiArrowRight} size="18" aria-hidden={true} /></Button
        >
      </div>
    </div>
    <PrintsSpread {spread} {layout} {shape} {photos} selectedSlot={slot} {onSlot} />
    <p class="pb-muted">
      {#if slot === null}
        {$t('frameleaf_prints_book_stage_hint')}
      {:else if selectedPhoto}
        {$t('frameleaf_prints_book_slot_selected', { values: { name: selectedPhoto.name } })}
      {:else}
        {$t('frameleaf_prints_book_empty_selected')}
      {/if}
    </p>
    <label>
      {layout?.text ? $t('frameleaf_prints_book_words_label') : $t('frameleaf_prints_book_caption_label')}
      <input
        value={spread.caption}
        maxlength={120}
        placeholder={$t('frameleaf_prints_book_caption_placeholder')}
        oninput={(event) => onChange(patchSpread(book, spread.id, { caption: event.currentTarget.value }))}
      />
    </label>
  {/if}
</section>
<nav class="pb-strip-nav" aria-label={$t('frameleaf_prints_book_pages')} bind:this={strip}>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <ol onkeydown={onStripKey}>
    <li>
      <button
        type="button"
        data-page="cover"
        aria-current={!spread ? 'true' : undefined}
        tabindex={!spread ? 0 : -1}
        onclick={() => onSelect('cover')}
      >
        <PrintsBookCover {book} photo={photos.get(book.coverId ?? '')} {shape} small />
        <small>{$t('frameleaf_prints_book_cover_label')}</small>
      </button>
    </li>
    {#each book.spreads as entry, at (entry.id)}
      {@const pages = spreadPages(at)}
      <li>
        <button
          type="button"
          data-page={entry.id}
          aria-current={entry.id === selected ? 'true' : undefined}
          tabindex={entry.id === selected ? 0 : -1}
          aria-label={warned.has(entry.id)
            ? $t('frameleaf_prints_book_pages_warned', { values: pages })
            : $t('frameleaf_prints_book_pages_label', { values: pages })}
          onclick={() => onSelect(entry.id)}
        >
          <PrintsSpread spread={entry} layout={layoutFor(layouts, entry.layout)} {shape} {photos} small />
          <small
            >{#if warned.has(entry.id)}<Icon icon={mdiAlertOutline} size="12" aria-hidden={true} />{/if}{$t(
              'frameleaf_prints_book_pages_short',
              { values: pages },
            )}</small
          >
        </button>
      </li>
    {/each}
    <li>
      <button type="button" class="pb-strip-add" disabled={pagesUsed(book) + 2 > maxPages} onclick={onAdd}>
        <Icon icon={mdiPlus} size="20" aria-hidden={true} />
        <small>{$t('frameleaf_prints_book_add_pages')}</small>
      </button>
    </li>
  </ol>
</nav>
