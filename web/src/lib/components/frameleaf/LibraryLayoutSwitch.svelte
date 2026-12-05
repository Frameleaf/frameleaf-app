<script lang="ts" module>
  import type { LibraryLayout } from '$lib/frameleaf/library-session';
  import type { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
  import type { Translations } from 'svelte-i18n';

  export const LAYOUT_ORDER: readonly LibraryLayout[] = ['timeline', 'browse', 'work'];
  export const LAYOUT_LABELS: Record<LibraryLayout, Translations> = {
    timeline: 'frameleaf_library_layout_timeline',
    browse: 'frameleaf_library_layout_browse',
    work: 'frameleaf_library_layout_work',
  };
  /** FL-707 item 12 (App.jsx `LAYOUT_HINTS`): what each layout is for, as a tooltip and beside the tabs. */
  export const LAYOUT_HINTS: Record<LibraryLayout, Translations> = {
    timeline: 'frameleaf_library_layout_timeline_hint',
    browse: 'frameleaf_library_layout_browse_hint',
    work: 'frameleaf_library_layout_work_hint',
  };
  /** LIB-01: ⇧T, ⇧B and ⇧W (library-shortcuts.ts) switch from anywhere, the header scrolled away or not. */
  export const LAYOUT_KEYS: Record<LibraryLayout, string> = { timeline: 'T', browse: 'B', work: 'W' };

  /**
   * Show a layout. As in the prototype the Timeline opens grouped by day rather than as one "All"
   * group. The new layout dissolves in where it is drawn (`LibraryTimeline`, `dissolveView`).
   */
  export const showLibraryLayout = (session: LibrarySessionStore, layout: LibraryLayout) => {
    session.setLayout(layout);
    if (layout === 'timeline' && session.state.grouping === 'all') {
      session.patchView({ grouping: 'days' });
    }
  };
</script>

<script lang="ts">
  /**
   * Timeline, Browse and Work (FL-33), in the collection header as the prototype places it
   * (`App.jsx` `.collection-header` renders `layoutSwitch` beside the title, not in the results
   * toolbar). Timeline precedes Browse and Work.
   *
   * S-18: the template's `.layout-switch` (styles.css:198-225, 392-399, 1482-1488) is a row of
   * text tabs; the current one reads in the text colour over a 2px underline. The Locked collection
   * offers the Timeline only (`App.jsx` `collection === "Locked" ? ["timeline"]`).
   *
   * The underline slides from the old tab to the new one (sliding-plate.ts). FL-707 P2/12: the tabs
   * have their own row under the page header and any notice, directly above the toolbar, and each
   * tab's tooltip says what the layout is for.
   */
  import { slidingPlate } from '$lib/components/timeline/sliding-plate';
  import { t } from 'svelte-i18n';

  let { session, layouts = LAYOUT_ORDER }: { session: LibrarySessionStore; layouts?: readonly LibraryLayout[] } =
    $props();

  const shown = $derived(LAYOUT_ORDER.filter((layout) => layouts.includes(layout)));
  // With a single layout on offer (Locked), that one is current whatever this device last chose.
  const current = $derived(shown.length === 1 ? shown[0] : session.layout);
</script>

<div
  class="fl-layouts"
  role="group"
  aria-label={$t('frameleaf_library_layout')}
  data-testid="frameleaf-layout-switch"
  use:slidingPlate={current}
>
  {#each shown as layout (layout)}
    <button
      type="button"
      class="fl-layout"
      class:fl-current={current === layout}
      aria-pressed={current === layout}
      aria-keyshortcuts={shown.length > 1 ? `Shift+${LAYOUT_KEYS[layout]}` : undefined}
      title={shown.length > 1 ? `${$t(LAYOUT_HINTS[layout])} (⇧${LAYOUT_KEYS[layout]})` : $t(LAYOUT_HINTS[layout])}
      onclick={() => {
        if (shown.length === 1) {
          return;
        }
        showLibraryLayout(session, layout);
      }}
    >
      {$t(LAYOUT_LABELS[layout])}
    </button>
  {/each}
</div>

<style>
  /* As tall as its tabs, so the underline is the foot of what is drawn. */
  .fl-layouts {
    position: relative;
    display: flex;
    flex-shrink: 0;
    gap: var(--fl-space-2);
  }
  /* One underline that slides to the current tab; Reduce Motion makes it jump. */
  .fl-layouts::after {
    content: '';
    position: absolute;
    bottom: 0;
    left: 6px;
    width: calc(var(--plate-w, 12px) - 12px);
    height: 2px;
    border-radius: 2px;
    background: var(--fl-text);
    translate: var(--plate-x, 0) 0;
    opacity: 0;
  }
  .fl-layouts:global([data-plate-ready])::after {
    opacity: 1;
    transition:
      translate var(--fl-duration-pop) var(--fl-spring),
      width var(--fl-duration-pop) var(--fl-spring);
  }
  .fl-layouts:global([data-plate-ready]) .fl-current::after {
    opacity: 0;
  }
  .fl-layout {
    position: relative;
    padding: 0 var(--fl-space-4);
    border: 0;
    background: transparent;
    color: var(--fl-muted);
    white-space: nowrap;
  }
  .fl-layout:hover {
    color: var(--fl-text);
  }
  .fl-current {
    color: var(--fl-text);
  }
  .fl-current::after {
    content: '';
    position: absolute;
    inset-inline: 6px;
    bottom: 0;
    height: 2px;
    border-radius: 2px;
    background: var(--fl-text);
  }
  /*
   * FL-1390: with a mouse a tab is the prototype's 38px, and what is pressed is still the 44px
   * target: an unseen strip above and below the tab belongs to it. The current tab's `::after` is
   * its underline, so the strip is the `::before`.
   */
  @media (pointer: fine) {
    .fl-layout {
      min-height: var(--fl-tab-height);
    }
    .fl-layout::before {
      content: '';
      position: absolute;
      inset: calc((var(--fl-tab-height) - var(--fl-control-target)) / 2) 0;
    }
  }
  @media (max-width: 700px) {
    .fl-layouts {
      gap: 0;
    }
    .fl-layout {
      padding: 0 var(--fl-space-2);
      font-size: 12px;
    }
  }
</style>
