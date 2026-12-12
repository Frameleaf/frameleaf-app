<script lang="ts">
  /**
   * The Info panel's Wildlife row (FL-1002, prototype `TidySpecies.jsx` `WildlifeRow`), in File and
   * camera after Exposure. The name is a link to every photo with that animal; "Not right?" opens a
   * short list with the cursor in its search field: the closest names for this photo first, any name
   * from the whole list once something is typed, and "It isn't wildlife: remove the name". After a
   * correction the row says so, with Undo, which puts back what Frameleaf found.
   *
   * The row is there only while "Name birds and wildlife" is on and the photo has a name (or its
   * owner removed one): the server answers with no name while the setting is off. Only the owner
   * corrects a name (`canEdit`).
   */
  import { wildlifeChoices, wildlifeGroupLabel } from '$lib/frameleaf/wildlife';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getAssetWildlife,
    getAssetWildlifeChoices,
    getWildlifeNames,
    resetAssetWildlife,
    updateAssetWildlife,
    type WildlifeAssetDto,
    type WildlifeNameDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiBird, mdiClose, mdiMagnify, mdiUndo } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    assetId: string;
  };

  let { assetId }: Props = $props();

  let wildlife = $state<WildlifeAssetDto | null>(null);
  let open = $state(false);
  let typed = $state('');
  let busy = $state(false);
  let closest = $state<WildlifeNameDto[]>([]);
  let allNames = $state<WildlifeNameDto[]>([]);
  let field = $state<HTMLInputElement>();
  const pickerId = $props.id();

  let trigger = $state<HTMLButtonElement>();

  // Every change of photo is a new visit. A slow answer from an earlier visit is dropped, even when the
  // person has come back to the same photo (A, then B, then A again).
  let visit = 0;
  const load = async (id: string, mine: number) => {
    try {
      const answer = await getAssetWildlife({ id });
      if (visit === mine) {
        wildlife = answer ?? null;
      }
    } catch {
      // no row: a photo the server can't name for this person simply has none
    }
  };
  $effect(() => {
    const id = assetId;
    const mine = ++visit;
    wildlife = null;
    open = false;
    typed = '';
    closest = [];
    void load(id, mine);
  });

  const removed = $derived(wildlife?.source === 'none');
  const shown = $derived(!!wildlife && (!!wildlife.name || removed));
  const corrected = $derived(wildlife?.source === 'user' || removed);
  const choices = $derived(wildlifeChoices(closest, allNames, typed, wildlife?.name ?? null));
  const groupLabel = (group: string) => wildlifeGroupLabel(group, (key) => $t(key));

  const openPicker = async () => {
    open = true;
    typed = '';
    // Any picker puts the cursor in its search field as it opens.
    await tick();
    field?.focus();
    const id = assetId;
    const mine = visit;
    try {
      const [near, names] = await Promise.all([
        getAssetWildlifeChoices({ id }),
        allNames.length > 0 ? Promise.resolve(allNames) : getWildlifeNames(),
      ]);
      if (visit === mine) {
        closest = near ?? [];
        allNames = names ?? [];
      }
    } catch (error) {
      handleError(error, $t('wildlife_error_load'));
    }
  };

  const closePicker = () => {
    open = false;
    typed = '';
  };

  // Escape puts the cursor back on "Not right?", where it came from.
  const closeAndReturn = async () => {
    closePicker();
    await tick();
    trigger?.focus();
  };

  const save = async (change: () => Promise<WildlifeAssetDto>) => {
    busy = true;
    const id = assetId;
    const mine = visit;
    try {
      const answer = await change();
      // the viewer may have moved on to another photo while this was saved
      if (visit === mine) {
        wildlife = answer;
        closePicker();
      } else if (assetId === id) {
        // returned to the same photo before the earlier save finished: refresh from the server
        void load(id, ++visit);
      }
    } catch (error) {
      handleError(error, $t('wildlife_error_save'));
    } finally {
      busy = false;
    }
  };

  const choose = (name: string | null) =>
    save(() => updateAssetWildlife({ id: assetId, wildlifeAssetUpdateDto: { name } }));
  const undo = () => save(() => resetAssetWildlife({ id: assetId }));
</script>

{#if shown && wildlife}
  <div class="flex gap-3" data-testid="frameleaf-info-wildlife">
    <dt class="flex w-24 shrink-0 items-start gap-2 text-xs text-gray-500 dark:text-gray-400">
      <Icon icon={mdiBird} size="16" aria-hidden />
      <span>{$t('wildlife_row_label')}</span>
    </dt>
    <dd class="wild min-w-0 flex-1">
      <span class="wild-line">
        {#if removed || !wildlife.name}
          <span class="wild-quiet">{$t('wildlife_no_name')}</span>
        {:else}
          <a
            href={Route.wildlife({ name: wildlife.name })}
            title={$t('wildlife_search_for', { values: { name: wildlife.name } })}
            class="hover:text-primary"
          >
            {wildlife.name}
          </a>
        {/if}
        {#if corrected}
          <small class="wild-quiet">
            {#if wildlife.canEdit}
              {removed ? $t('wildlife_you_removed') : $t('wildlife_you_named')}
            {:else}
              {removed ? $t('wildlife_row_removed_by_owner') : $t('wildlife_row_corrected_by_owner')}
            {/if}
          </small>
          {#if wildlife.canEdit}
            <button type="button" class="wild-text-button" disabled={busy} onclick={() => void undo()}>
              <Icon icon={mdiUndo} size="14" aria-hidden />
              {$t('undo')}
            </button>
          {/if}
        {:else if wildlife.canEdit}
          <button
            bind:this={trigger}
            type="button"
            class="wild-text-button"
            aria-expanded={open}
            aria-controls={open ? pickerId : undefined}
            onclick={() => (open ? closePicker() : void openPicker())}
          >
            {$t('wildlife_not_right')}
          </button>
        {/if}
      </span>

      {#if open}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="wild-picker"
          id={pickerId}
          role="group"
          aria-label={$t('wildlife_picker_label')}
          onkeydown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              void closeAndReturn();
            }
          }}
        >
          <label class="wild-search">
            <Icon icon={mdiMagnify} size="16" aria-hidden />
            <input
              bind:this={field}
              bind:value={typed}
              type="search"
              aria-label={$t('wildlife_find_placeholder')}
              placeholder={$t('wildlife_find_placeholder')}
            />
          </label>
          {#each choices as choice (choice.name)}
            <button type="button" class="wild-choice" disabled={busy} onclick={() => void choose(choice.name)}>
              <span>{choice.name}</span>
              <small>{groupLabel(choice.group)}</small>
            </button>
          {/each}
          {#if typed.trim() && choices.length === 0}
            <span class="wild-nomatch">{$t('wildlife_no_match')}</span>
          {/if}
          <button type="button" class="wild-choice is-quiet" disabled={busy} onclick={() => void choose(null)}>
            <Icon icon={mdiClose} size="14" aria-hidden />
            <span>{$t('wildlife_not_wildlife')}</span>
          </button>
        </div>
      {/if}
    </dd>
  </div>
{/if}

<style>
  /* tidy.css `.tdy-wild`: the name and "Not right?" on one line, the short list under them. */
  .wild {
    display: grid;
    gap: var(--fl-space-2);
  }
  .wild-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-1) var(--fl-space-3);
  }
  .wild-quiet {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }
  .wild-text-button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .wild-text-button:hover {
    color: var(--fl-viewer-text);
  }
  .wild-text-button:focus-visible,
  .wild-choice:focus-visible {
    border-radius: var(--fl-radius-xs);
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: 2px;
  }
  .wild-picker {
    display: grid;
    gap: var(--fl-space-1);
    padding: var(--fl-space-2);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-sm);
    background: var(--fl-viewer-raised);
  }
  .wild-search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 36px;
    margin-bottom: var(--fl-space-1);
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-sm);
    color: var(--fl-viewer-muted);
  }
  .wild-search:focus-within {
    border-color: var(--fl-viewer-focus);
  }
  .wild-search input {
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    outline: none;
  }
  .wild-choice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    min-height: 36px;
    padding: 0 var(--fl-space-2);
    border-radius: var(--fl-radius-xs);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    text-align: start;
  }
  .wild-choice:hover:not(:disabled) {
    background: rgb(255 255 255 / 6%);
  }
  .wild-choice small,
  .wild-nomatch {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }
  .wild-nomatch {
    padding: var(--fl-space-2);
  }
  .wild-choice.is-quiet {
    justify-content: flex-start;
    margin-top: var(--fl-space-1);
    padding-top: var(--fl-space-1);
    border-top: 1px solid var(--fl-viewer-border);
    border-radius: 0;
    color: var(--fl-viewer-muted);
  }
  @media (pointer: coarse) {
    .wild-choice,
    .wild-search {
      min-height: var(--fl-control-height-touch);
    }
  }
</style>
