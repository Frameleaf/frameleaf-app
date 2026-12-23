<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import MergeConfirm from '$lib/components/frameleaf/people/MergeConfirm.svelte';
  import { isUnnamedPerson, sortPeopleForGrid } from '$lib/frameleaf/people';
  import { needsMergeConfirmation, personResets } from '$lib/frameleaf/person-resets.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { getAlikePeople, mergePeople, type PeopleListItemDto, type PersonAlikePairDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertOutline, mdiCallMerge, mdiEyeOffOutline } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * FL-2385: merges the people ticked on Manage people or the People page into one of them. People whose faces do not
   * look like the one kept start unticked, and more people than the limit cannot be merged at all. Mount it anew for
   * each selection.
   */
  interface Props {
    people: PeopleListItemDto[];
    open?: boolean;
    /** `asked` is everyone this dialog was about; the page may have opened another one by then. */
    onMerged: (target: PeopleListItemDto, mergedIds: string[], asked: PeopleListItemDto[]) => void;
    onHide: () => void;
  }

  let { people, open = $bindable(false), onMerged, onHide }: Props = $props();

  // named people first, then whoever has the most photos
  let keepId = $state(
    untrack(() => {
      const byCount = sortPeopleForGrid(people, 'count');
      return (byCount.find((person) => !isUnnamedPerson(person)) ?? byCount[0]).id;
    }),
  );
  /** Undefined while the faces are compared, null when that failed. */
  let pairs = $state.raw<PersonAlikePairDto[] | null>();
  let ticked = $state.raw<string[]>([]);
  let sure = $state(false);
  let refused = $state(false);
  let busy = $state(false);

  const nameOf = (person: PeopleListItemDto) => (isUnnamedPerson(person) ? $t('unnamed_person') : person.name);
  const items = (person: PeopleListItemDto) =>
    $t('frameleaf_people_items_count', { values: { count: person.assetCount } });

  const tooMany = $derived(people.length > personResets.mergeLimit);
  const target = $derived(people.find(({ id }) => id === keepId)!);
  const name = $derived(nameOf(target));
  const others = $derived(people.filter(({ id }) => id !== keepId));
  const alikeIds = $derived(
    new Set(
      (pairs ?? []).flatMap(({ first, second }) => (first === keepId ? [second] : second === keepId ? [first] : [])),
    ),
  );
  const groups = $derived(
    pairs === null
      ? [{ id: 'all', title: '', list: others }]
      : [
          {
            id: 'alike',
            title: $t('frameleaf_people_merge_alike', { values: { name } }),
            list: others.filter(({ id }) => alikeIds.has(id)),
          },
          {
            id: 'unlike',
            title: $t('frameleaf_people_merge_unlike', { values: { name } }),
            list: others.filter(({ id }) => !alikeIds.has(id)),
          },
        ].filter(({ list }) => list.length > 0),
  );
  const asks = $derived(refused || personResets.asksBeforeMerge(keepId, ticked));

  const keep = (id: string) => {
    keepId = id;
    ticked = [...alikeIds];
    sure = false;
    refused = false;
  };

  const toggle = (id: string) => {
    ticked = ticked.includes(id) ? ticked.filter((other) => other !== id) : [...ticked, id];
    sure = false; // it was said of the others
  };

  onMount(async () => {
    if (tooMany) {
      return;
    }
    try {
      ({ pairs } = await getAlikePeople({ personAlikeDto: { ids: people.map(({ id }) => id) } }));
      ticked = [...alikeIds];
    } catch {
      pairs = null; // the choice is still theirs, only without the comparison
    }
  });

  const merge = async () => {
    if (busy) {
      return;
    }
    busy = true;
    const kept = target;
    const asked = people;
    try {
      const results = await mergePeople({
        mergePersonDto: { ids: [kept.id, ...ticked], ...(asks && { confirmed: true }) },
      });
      const mergedIds = results.filter(({ success }) => success).map(({ id }) => id);
      if (mergedIds.length === 0) {
        throw new Error('Nobody was merged');
      }
      eventManager.emit('PersonFacesChange', { personIds: [kept.id, ...mergedIds], removedPersonIds: mergedIds });
      if (people === asked) {
        open = false;
      }
      onMerged(kept, mergedIds, asked);
    } catch (error) {
      if (needsMergeConfirmation(error)) {
        refused = true;
        sure = false;
        void personResets.refresh();
      } else {
        handleError(error, $t('errors.unable_to_merge_people'));
      }
    } finally {
      busy = false;
    }
  };
</script>

{#if tooMany}
  <Dialog
    title={$t('frameleaf_people_merge_too_many', { values: { count: people.length } })}
    closeLabel={$t('close')}
    bind:open
  >
    <div class="wall" aria-hidden="true">
      {#each people.slice(0, 24) as person (person.id)}
        <PersonAvatar {person} size={44} />
      {/each}
    </div>
    <p class="hint">
      {$t('frameleaf_people_merge_too_many_description', { values: { limit: personResets.mergeLimit } })}
    </p>
    {#snippet actions()}
      <Button
        onclick={() => {
          open = false;
          onHide();
        }}
      >
        <Icon icon={mdiEyeOffOutline} size="18" aria-hidden="true" />
        {$t('frameleaf_people_merge_hide_instead', { values: { count: people.length } })}
      </Button>
      <Button variant="primary" initialFocus onclick={() => (open = false)}>
        {$t('frameleaf_people_merge_back_to_selection')}
      </Button>
    {/snippet}
  </Dialog>
{:else}
  <Dialog
    title={$t('frameleaf_people_merge_selected_title', { values: { count: people.length } })}
    closeLabel={$t('close')}
    bind:open
  >
    <div class="keep">
      <PersonAvatar person={target} size={64} />
      <label>
        <span>{$t('keep')}</span>
        <select value={keepId} disabled={busy} onchange={(event) => keep(event.currentTarget.value)}>
          {#each people as person (person.id)}
            <option value={person.id}>{nameOf(person)} · {items(person)}</option>
          {/each}
        </select>
      </label>
    </div>
    {#if asks}
      <MergeConfirm {target} {name} bind:sure />
    {/if}
    {#if pairs === undefined}
      <ListSkeleton rows={Math.min(others.length, 4)} />
    {:else}
      {#each groups as group (group.id)}
        <section>
          {#if group.title}
            <h3>
              {#if group.id === 'unlike'}<Icon icon={mdiAlertOutline} size="16" aria-hidden="true" />{/if}
              {group.title}
            </h3>
          {/if}
          <ul>
            {#each group.list as person (person.id)}
              <li>
                <label class="row">
                  <input
                    type="checkbox"
                    checked={ticked.includes(person.id)}
                    disabled={busy}
                    onchange={() => toggle(person.id)}
                  />
                  <PersonAvatar {person} size={40} />
                  <span class:unnamed={isUnnamedPerson(person)}>{nameOf(person)}</span>
                  <span class="number">{items(person)}</span>
                </label>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    {/if}
    {#snippet actions()}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={busy || ticked.length === 0 || (asks && !sure)} onclick={() => void merge()}>
        <Icon icon={mdiCallMerge} size="18" aria-hidden="true" />
        {ticked.length > 0
          ? $t('frameleaf_people_merge_count_into', { values: { count: ticked.length, name } })
          : $t('frameleaf_people_merge')}
      </Button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .wall {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-5);
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .keep {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: var(--fl-space-4);
    margin-bottom: var(--fl-space-6);
  }
  .keep label {
    display: grid;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
  }
  .keep select {
    width: 100%;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  section {
    margin-bottom: var(--fl-space-5);
  }
  h3 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-2);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  h3 :global(svg) {
    flex: none;
    color: var(--fl-warning);
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 56px;
    cursor: pointer;
  }
  input {
    flex: none;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .unnamed,
  .number {
    color: var(--fl-muted);
  }
  .number {
    margin-inline-start: auto;
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
</style>
