<script lang="ts">
  /**
   * FL-794: the detail changes made in a shared space — dates, places, descriptions and names — newest
   * first, each with Undo for someone who may change details there (the server says who, per change).
   * Given an item, only the changes to that item ("Activity on this photo"). A change to an item the
   * reader cannot see in the space is never sent.
   */
  import { changeKind } from '$lib/frameleaf/space-details.svelte';
  import { timeAgo } from '$lib/frameleaf/classification-rules';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';
  import { getSharedSpaceChanges, undoSharedSpaceChange, type SharedSpaceChangeResponseDto } from '@frameleaf/sdk';
  import { DateTime } from 'luxon';
  import { t } from 'svelte-i18n';

  interface Props {
    spaceId: string;
    assetId?: string;
    title: string;
    /** Bumped by the parent after a change of its own, so the list shows it. */
    version?: number;
    /** After an undo, so the parent can show the restored value. */
    onUndone?: (change: SharedSpaceChangeResponseDto) => void;
  }

  let { spaceId, assetId, title, version = 0, onUndone }: Props = $props();

  let changes = $state<SharedSpaceChangeResponseDto[]>([]);
  let busyId = $state<string | null>(null);

  let request = 0;
  const load = async () => {
    // paging quickly through the viewer: only the newest request's answer is shown
    const mine = ++request;
    try {
      const result = await getSharedSpaceChanges({ id: spaceId, assetId });
      if (mine === request) {
        changes = result.changes;
      }
    } catch (error) {
      if (mine === request) {
        handleError(error, $t('frameleaf_space_changes_error'));
      }
    }
  };

  $effect(() => {
    void version;
    void assetId;
    void load();
  });

  const undo = async (change: SharedSpaceChangeResponseDto) => {
    busyId = change.id;
    try {
      const reverted = await undoSharedSpaceChange({ id: spaceId, changeId: change.id });
      await load();
      onUndone?.(reverted);
    } catch (error) {
      handleError(error, $t('frameleaf_space_change_undo_error'));
    } finally {
      busyId = null;
    }
  };

  const describe = (change: SharedSpaceChangeResponseDto) => {
    const name = change.actor?.name || $t('frameleaf_space_change_someone');
    const { after } = change;
    switch (changeKind(change)) {
      case 'name': {
        return $t('frameleaf_space_change_named', { values: { name, value: after.name ?? '' } });
      }
      case 'date': {
        const value = formatLuxon(
          DateTime.fromISO(after.dateTimeOriginal ?? '', { setZone: true }),
          { month: 'short', day: 'numeric', year: 'numeric' },
          $locale,
        );
        return $t('frameleaf_space_change_date', { values: { name, value } });
      }
      case 'place': {
        const value = `${after.latitude?.toFixed(4)}, ${after.longitude?.toFixed(4)}`;
        return $t('frameleaf_space_change_place', { values: { name, value } });
      }
      case 'placeRemoved': {
        return $t('frameleaf_space_change_place_removed', { values: { name } });
      }
      default: {
        return $t('frameleaf_space_change_description', { values: { name } });
      }
    }
  };
</script>

{#if changes.length > 0}
  <section class="space-changes" aria-label={title}>
    <h3>{title}</h3>
    <ul>
      {#each changes as change (change.id)}
        <li>
          <span class="avatar" aria-hidden="true">{(change.actor?.name ?? '?').slice(0, 1).toUpperCase()}</span>
          <span class="about">
            <span>{describe(change)}</span>
            <time datetime={change.createdAt}>{timeAgo(change.createdAt, Date.now(), $locale)}</time>
          </span>
          {#if change.undone}
            <span class="done">{$t('frameleaf_space_change_undone')}</span>
          {:else if change.canUndo}
            <button type="button" disabled={busyId !== null} onclick={() => undo(change)}>
              {$t('frameleaf_space_change_undo')}
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .space-changes {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    color: var(--fl-text);
  }
  h3 {
    margin: 0;
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fl-muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
  }
  li {
    display: flex;
    align-items: center;
    gap: 0.875rem;
    padding: 0.875rem 0;
    border-bottom: 1px solid var(--fl-border);
  }
  li:last-child {
    border-bottom: none;
  }
  .avatar {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    flex: none;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    font-size: 0.75rem;
    font-weight: 600;
  }
  .about {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    flex: 1;
    min-width: 0;
    font-size: 0.875rem;
  }
  time,
  .done {
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  button {
    padding: 0.375rem 0.5rem;
    border: none;
    background: none;
    color: var(--fl-accent);
    font-size: 0.875rem;
    font-weight: 600;
  }
  button:disabled {
    opacity: 0.6;
  }
</style>
