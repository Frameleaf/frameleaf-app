<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * The library status bar (FL-33), ported from `footer.bottom-bar` in
   * `design/frameleaf/template/src/App.jsx` and apple-style.css "floating capsule toolbar".
   *
   * It only appears where photos are browsed (library, person and partner views, September 24
   * polish pass). As in the template (LIB-P6) it says how many items the view shows ("128 of
   * 4,210 items" while a filter narrows it), then the Thumbnail size control. It stays quiet about
   * what needs no attention (FL-1870): the selection is named only when something is selected ("0
   * selected" was noise), with how many of those these results do not show, and the view's saved
   * state only when this device could not keep it ("Saved on this device" read as if the photos
   * were stored here). Compare, Quick edit and Open in Studio are not here; they live on the
   * selection bar, which takes this bar's place while anything is selected. On phones the tab bar
   * replaces it.
   *
   * `controls` is the trailing slot for the Thumbnail size control (Packet 2i).
   */
  type Props = {
    /** Items these results show, when known. */
    count: number | null;
    /** More of these results are still to load, so a count above zero reads "250+ items" as the toolbar's does. */
    more?: boolean;
    /** Items in the whole scope (library, person, partner) before any filter, when known. */
    total?: number | null;
    /** Items selected in the session. */
    selected?: number;
    /** Selected items these results do not show. */
    outside?: number;
    /** Whether the view state was kept on this device (`LibrarySessionStore.persist`). */
    saved: boolean;
    /** Steps aside while the selection bar is open. */
    hidden?: boolean;
    controls?: Snippet;
  };

  let {
    count,
    more = false,
    total = null,
    selected = 0,
    saved,
    hidden = false,
    outside = 0,
    controls,
  }: Props = $props();

  const filtered = $derived(count !== null && total !== null && total !== count);
  const shown = $derived(count ?? total);
</script>

<footer
  class="fl-status-bar"
  class:is-hidden={hidden}
  aria-hidden={hidden}
  inert={hidden}
  data-testid="library-status-bar"
>
  <span class="fl-status-counts" aria-live="polite">
    {#if shown !== null}
      <!-- Keyed on the text, so a new count fades in rather than snapping. -->
      {#key `${count}/${total}/${more}`}
        <span class="fl-reveal">
          {more && count
            ? $t('frameleaf_search_results_count', { values: { count, more: 'yes' } })
            : filtered
              ? $t('frameleaf_status_items_of', { values: { count, total } })
              : $t('frameleaf_status_items', { values: { count: shown } })}
        </span>
      {/key}
    {/if}
    {#if selected > 0}
      {#if shown !== null}<i aria-hidden="true"></i>{/if}
      {$t('selected_count', { values: { count: selected } })}
      {#if outside > 0}
        {$t('frameleaf_status_outside', { values: { count: outside } })}
      {/if}
    {/if}
  </span>
  <!-- Always in the page, so a view that stops being kept is announced. -->
  <span
    class="fl-status-saved"
    class:is-unsaved={!saved}
    role="status"
    title={saved ? undefined : $t('frameleaf_status_not_saved_help')}
  >
    {#if !saved}
      <Icon icon={mdiAlertCircleOutline} size="13" aria-hidden={true} />
      {$t('frameleaf_status_not_saved')}
    {/if}
  </span>
  {@render controls?.()}
</footer>

<style>
  /* apple-style.css: the library bar floats as a frosted capsule centred over the photos. */
  .fl-status-bar {
    position: fixed;
    left: calc(var(--fl-left, 0px) + 12px);
    right: calc(var(--fl-right, 0px) + 12px);
    bottom: max(18px, var(--fl-safe-bottom));
    z-index: 25;
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    width: fit-content;
    max-width: calc(100vw - var(--fl-left, 0px) - var(--fl-right, 0px) - 24px);
    min-height: 52px;
    margin-inline: auto;
    padding: var(--fl-space-1) var(--fl-space-5);
    border: 1px solid var(--fl-material-edge);
    border-radius: var(--fl-radius-capsule);
    background: var(--fl-material);
    -webkit-backdrop-filter: var(--fl-material-blur);
    backdrop-filter: var(--fl-material-blur);
    box-shadow: var(--fl-shadow-3);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    transition:
      opacity var(--fl-duration-fade) var(--fl-ease),
      translate var(--fl-duration-dock) var(--fl-spring);
  }
  /* "#1 one toolbar": the library bar steps aside while the selection bar is open. */
  .fl-status-bar.is-hidden {
    opacity: 0;
    translate: 0 12px;
    pointer-events: none;
  }
  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-status-bar {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-status-bar,
    .fl-status-bar.is-hidden {
      translate: none;
      transition: opacity var(--fl-duration-reduced) var(--fl-ease) !important;
    }
  }
  .fl-status-counts {
    color: var(--fl-on-material-muted);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .fl-status-counts i {
    margin: 0 var(--fl-space-3);
    border-inline-start: 1px solid var(--fl-material-edge);
  }
  /* A view this device could not keep warns; a kept view says nothing. */
  .fl-status-saved {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }
  /* Out of sight but still in the page: a live region that appears with its text is often not announced. */
  .fl-status-saved:not(.is-unsaved) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .fl-status-saved :global(svg) {
    color: var(--fl-warning);
  }
  /* On phones the tab bar replaces the library bar. */
  @media (max-width: 700px) {
    .fl-status-bar {
      display: none;
    }
  }
</style>
