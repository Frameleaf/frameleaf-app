<script lang="ts" module>
  // Sorts and their Undos write one after another, also once the dialog that started them has closed,
  // so an older Undo still on its way cannot land in the middle of a newer sort.
  let queue: Promise<unknown> = Promise.resolve();
</script>

<script lang="ts">
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { isStaleDirectoryError } from '$lib/services/album.service';
  import { planRailSort, RAIL_SORTS, type RailSort, type RailSortGroup } from '$lib/frameleaf/rail-sort';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getAlbumInfo,
    setAlbumOrder,
    type AlbumRailItemDto,
    type AlbumResponseDto,
    type LibraryViewScope,
  } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { locale, t, type Translations } from 'svelte-i18n';

  /**
   * "Sort all albums?" (FL-2142, approved mock 2026-12-14, RailAlbumMenu.jsx): puts every album and
   * collection under All albums, and the albums inside each collection, in one order. It is a one-time
   * reorder saved as the person's own order (`setAlbumOrder`), so it replaces what they set by dragging;
   * albums added later are not sorted in. Pinned albums are a separate list and shared spaces keep their place.
   */
  interface Props {
    open?: boolean;
    /** The sidebar's albums, in the order it shows them. */
    albums: AlbumRailItemDto[];
    /** The same albums in full: only they carry the date an album was made. */
    fullAlbums: () => Promise<AlbumResponseDto[]>;
    libraryScope?: LibraryViewScope;
    onRefresh: () => Promise<void> | void;
  }

  let { open = $bindable(false), albums, fullAlbums, libraryScope, onRefresh }: Props = $props();

  const groupId = $props.id();
  const LABELS: Record<RailSort, Translations> = {
    name: 'frameleaf_rail_sort_name',
    'name-desc': 'frameleaf_rail_sort_name_desc',
    newest: 'newest_first',
    oldest: 'oldest_first',
    items: 'frameleaf_rail_sort_items',
  };
  let sort = $state<RailSort>('name');
  let saving = $state(false);
  // Each group as it stood before this dialog first changed it. A second try after a failure plans only
  // what is still unsorted, and its Undo must also put back what the first try saved.
  const before = new Map<string | null, RailSortGroup>();

  /** What a run of saves got through: the groups written, and whether every one was. */
  type Saved = { groups: RailSortGroup[]; complete: boolean };

  // ponytail: one request per group of siblings whose order changes, one after another. A library with
  // hundreds of collections wants a single server endpoint that sorts every group at once.
  type Order = (group: RailSortGroup) => string[];
  type Scope = LibraryViewScope | undefined;
  const save = (groups: RailSortGroup[], order: Order, scope: Scope): Promise<Saved> => {
    const run = queue.then(() => write(groups, order, scope));
    queue = run.catch(() => {});
    return run;
  };
  const write = async (groups: RailSortGroup[], order: Order, scope: Scope): Promise<Saved> => {
    const written: RailSortGroup[] = [];
    try {
      for (const group of groups) {
        await setAlbumOrder({
          albumOrderDto: {
            parentId: group.parentId,
            albumIds: order(group),
            hierarchy: true,
            ...(scope && { libraryScope: scope }),
          },
        });
        written.push(group);
      }
      return { groups: written, complete: true };
    } catch (error) {
      if (isStaleDirectoryError(error)) {
        toastManager.warning($t('frameleaf_albums_stale'));
      } else {
        handleError(error, $t('frameleaf_albums_order_failed'));
      }
      return { groups: written, complete: false };
    } finally {
      // Whatever was saved shows, also after a failure part way: in the sidebar, and on an open Albums
      // page, which reads its albums again on `AlbumUpdate` (as after a move by dragging).
      await onRefresh();
      const changed = written[0]?.albumIds[0];
      if (changed) {
        void getAlbumInfo({ id: changed })
          .then((album) => eventManager.emit('AlbumUpdate', album))
          .catch(() => {});
      }
    }
  };

  const undo = async (groups: RailSortGroup[], scope: Scope) => {
    const { complete } = await save(groups, ({ previousIds }) => previousIds, scope);
    if (complete) {
      toastManager.primary($t('frameleaf_rail_sort_undone'));
    }
  };

  const apply = async () => {
    // The order asked for, however the choice changes while this runs.
    const chosen = sort;
    // And the library it was asked in: Undo goes back to that one, whichever is open by then.
    const scope = libraryScope;
    saving = true;
    try {
      // An Undo still on its way finishes first, so this plans from the order it leaves behind.
      await queue;
      const byDate = chosen === 'newest' || chosen === 'oldest';
      const createdAt = new Map(byDate ? (await fullAlbums()).map(({ id, createdAt }) => [id, createdAt]) : []);
      const groups = planRailSort(albums, chosen, { createdAt, locale: $locale ?? undefined });
      if (groups.length === 0) {
        toastManager.primary($t('frameleaf_rail_sort_already'));
        open = false;
        return;
      }
      const saved = await save(groups, ({ albumIds }) => albumIds, scope);
      for (const group of saved.groups) {
        if (!before.has(group.parentId)) {
          before.set(group.parentId, group);
        }
      }
      const changed = [...before.values()];
      if (saved.complete) {
        open = false;
        toastUndo($t('frameleaf_rail_sorted', { values: { order: $t(LABELS[chosen]) } }), () => undo(changed, scope));
      } else if (saved.groups.length > 0) {
        // Stopped part way: the groups already sorted can still be put back.
        toastUndo($t('frameleaf_rail_sort_partial'), () => undo(changed, scope));
      }
    } catch (error) {
      handleError(error, $t('frameleaf_albums_order_failed'));
    } finally {
      saving = false;
    }
  };
</script>

<!-- It stays open while it saves, so a sort that was dismissed cannot write after a later one. -->
<Dialog title={$t('frameleaf_rail_sort_title')} closeLabel={$t('close')} stay={saving} bind:open>
  <div class="sort">
    <fieldset disabled={saving}>
      <legend>{$t('frameleaf_rail_sort_by')}</legend>
      {#each RAIL_SORTS as value (value)}
        <label>
          <input type="radio" name="{groupId}-sort" {value} bind:group={sort} />
          <span>{$t(LABELS[value])}</span>
        </label>
      {/each}
    </fieldset>
    <p class="warning">
      <strong>{$t('frameleaf_rail_sort_warning_lead')}</strong>
      {$t('frameleaf_rail_sort_warning')}
    </p>
    <p class="note">{$t('frameleaf_rail_sort_note')}</p>
    <div class="buttons">
      <button type="button" class="fl-control" disabled={saving} onclick={() => (open = false)}>{$t('cancel')}</button>
      <button type="button" class="primary fl-control" disabled={saving} onclick={() => void apply()}
        >{$t('frameleaf_albums_sort')}</button
      >
    </div>
  </div>
</Dialog>

<style>
  .sort {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    margin-block-start: 1rem;
    width: min(28rem, 100%);
  }
  fieldset {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    border: 0;
    padding: 0;
    margin: 0;
  }
  legend {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fl-muted);
    padding: 0;
    margin-block-end: 0.25rem;
  }
  label {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    color: var(--fl-text);
    font-size: 0.875rem;
  }
  p {
    margin: 0;
    font-size: 0.875rem;
  }
  /* review-1030-library.css `.rail-sort-warning`: the one thing to read before confirming. */
  .warning {
    padding: 0.625rem 0.75rem;
    color: var(--fl-text);
    background: color-mix(in srgb, var(--fl-warning), transparent 86%);
    border: 1px solid color-mix(in srgb, var(--fl-warning), transparent 55%);
    border-radius: var(--fl-radius);
  }
  .note {
    color: var(--fl-muted);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  .buttons button {
    padding: 0 1rem;
    min-height: var(--fl-control-height);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  .buttons .primary {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .buttons button:disabled {
    opacity: 0.6;
  }
</style>
