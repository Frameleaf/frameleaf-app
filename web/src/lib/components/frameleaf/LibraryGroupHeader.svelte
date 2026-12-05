<script lang="ts">
  /**
   * A timeline group's sticky header: the select-all checkbox, the title and the item count.
   *
   * Ported from the group header in `design/frameleaf/template/src/TimelineLibrary.jsx`. Day groups
   * and the month, year and "all" groups draw the same header; it fills exactly the height the
   * timeline manager reserves for it.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiMinus } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    id: string;
    title: string;
    /** A day's places ("Banff and Lake Louise", FL-1392); empty where the photos have none. */
    places?: string;
    /**
     * Why this group waits apart ("The camera's clock was wrong", FL-1410), where the places would be:
     * the group of photos whose date cannot be right.
     */
    flag?: string;
    /**
     * Phones: the date keeps one line with the count at its end, and the places sit on a second line
     * under it (review-1110.css B3). The timeline reserves that line's height for a day with places.
     */
    stacked?: boolean;
    count: number;
    state: 'none' | 'some' | 'all';
    width: number;
    height: number;
    /** The pointer is over the group's items, which shows the checkbox (prototype `.tl-group:hover`). */
    hovered?: boolean;
    /** A selection is in progress: every group shows its checkbox (prototype `.is-selecting`). */
    selecting?: boolean;
    /**
     * Called with the checkbox's new state. Resolving `false` means the change did not take effect
     * (the group could not be loaded, or the view moved on), and the checkbox shows `state` again.
     */
    onSelect?: (checked: boolean) => void | boolean | Promise<boolean>;
  };

  let {
    id,
    title,
    places = '',
    flag = '',
    stacked = false,
    count,
    state,
    width,
    height,
    hovered = false,
    selecting = false,
    onSelect,
  }: Props = $props();

  const change = async (input: HTMLInputElement) => {
    const applied = await onSelect?.(input.checked);
    if (applied === false) {
      input.checked = state === 'all';
      input.indeterminate = state === 'some';
    }
  };
</script>

<header
  class="fl-group-header"
  class:is-stacked={stacked}
  class:has-places={!!places || !!flag}
  style:width="{width}px"
  style:height="{height}px"
>
  <label class="fl-group-select" class:is-active={state !== 'none'} class:is-shown={hovered || selecting}>
    <input
      type="checkbox"
      checked={state === 'all'}
      indeterminate={state === 'some'}
      aria-label={$t('frameleaf_library_select_all_in_group', { values: { title } })}
      onchange={(event) => void change(event.currentTarget)}
    />
    <span aria-hidden="true">
      {#if state === 'all'}
        <Icon icon={mdiCheck} size="13" />
      {:else if state === 'some'}
        <Icon icon={mdiMinus} size="13" />
      {/if}
    </span>
  </label>
  <!-- A long title (a day's full date in a narrow group) is cut short; the tooltip keeps it whole. -->
  <h2 {id} {title}>{title}</h2>
  {#if flag}
    <span class="fl-group-flag" data-testid="frameleaf-group-flag">{flag}</span>
  {:else if places}
    <span class="fl-group-places" title={places} data-testid="frameleaf-group-places">{places}</span>
  {/if}
  <span class="fl-group-count">{$t('items_count', { values: { count } })}</span>
</header>

<style>
  .fl-group-header {
    position: sticky;
    /*
     * Below the frosted results toolbar, whatever its height (LibraryView publishes it). A day's
     * header sits in a month that is placed by a transform, which sticky positioning does not see:
     * the month publishes how far it was moved, and the header takes that off.
     */
    top: calc(var(--fl-sticky-offset, 0px) - var(--fl-month-top, 0px));
    z-index: 3;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    box-sizing: border-box;
    margin: 0;
    /* The lead is the gap above the group (LibraryTimeline), inside the height it reserves. */
    padding: var(--fl-group-header-lead, 0px) 0 var(--fl-space-2);
    background: linear-gradient(var(--fl-canvas) 78%, transparent);
    pointer-events: auto;
  }
  .fl-group-header h2 {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fl-font-size);
    font-weight: 600;
    line-height: 1.4;
  }
  .fl-group-count {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }
  /* review-1110.css B3 `.tl-group-places`: where the day was spent, after a dot. It gives way before the date does. */
  .fl-group-places {
    flex-shrink: 99;
    min-width: 0;
    overflow: hidden;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-group-places::before {
    content: '·';
    margin-inline-end: var(--fl-space-2);
    color: var(--fl-muted);
  }
  /* messy-1110.css M4 `.tl-group-flag`: why these photos wait apart. */
  .fl-group-flag {
    flex: none;
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-warning) 16%, transparent);
    color: var(--fl-warning);
    font-size: var(--fl-font-micro);
    line-height: 15px;
    white-space: nowrap;
  }
  /* Phones: the date and the count on one line, the places under the date (19px: `PLACE_LINE_HEIGHT`). */
  .fl-group-header.is-stacked {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-content: center;
    column-gap: var(--fl-space-3);
    row-gap: var(--fl-space-half);
  }
  .is-stacked.has-places .fl-group-select {
    grid-row: 1 / span 2;
  }
  .is-stacked h2 {
    grid-row: 1;
    grid-column: 2;
  }
  .is-stacked .fl-group-count {
    grid-row: 1;
    grid-column: 3;
  }
  .is-stacked .fl-group-places {
    grid-row: 2;
    grid-column: 2 / 4;
    color: var(--fl-muted);
    line-height: 17px;
  }
  .is-stacked .fl-group-places::before {
    content: none;
  }
  .is-stacked .fl-group-flag {
    grid-row: 2;
    grid-column: 2 / 4;
    justify-self: start;
  }
  .fl-group-select {
    position: relative;
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    margin-inline-start: -6px; /* fl-tokens-allow: cancels the 20px circle's inset in its 32px box, (32 - 20) / 2 */
    cursor: pointer;
    opacity: 0;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-group-header:hover .fl-group-select,
  :global(.fl-day:hover) .fl-group-select,
  .fl-group-select:focus-within,
  .fl-group-select.is-active,
  .fl-group-select.is-shown {
    opacity: 1;
  }
  .fl-group-select input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    min-height: 0;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }
  .fl-group-select > span {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border: 2px solid var(--fl-muted);
    border-radius: 50%;
    color: var(--fl-accent-text);
  }
  .fl-group-select.is-active > span {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .fl-group-select:has(input:focus-visible) > span {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  /* Prototype `timeline-library.css`: without hover the checkbox always shows. */
  @media (hover: none) {
    .fl-group-select {
      opacity: 1;
    }
  }
  /* Prototype `timeline-library.css` `@container (max-width: 600px)`: a smaller title and a larger
     touch target. The container is the timeline (`LibraryTimeline` `.fl-timeline`). */
  @container fl-timeline (max-width: 600px) {
    .fl-group-header h2 {
      font-size: var(--fl-font-small);
    }
    .fl-group-select {
      width: 36px;
      height: 36px;
      margin-inline-start: calc(-1 * var(--fl-space-2));
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-group-select {
      transition: none;
    }
  }
</style>
