<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { isUnnamedPerson } from '$lib/frameleaf/people';
  import { mergeTimeZone, personResets } from '$lib/frameleaf/person-resets.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { getPersonMergeDays, PersonResetMode, type PersonMergeDayDto, type PersonResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiRestore } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * FL-2385: resets one person or several. "Undo merges" puts back the people merged in (for one person, only the days
   * ticked); "Sort the faces again" regroups the faces from scratch. Mount it anew for each selection.
   */
  type ResettablePerson = Pick<PersonResponseDto, 'id' | 'name' | 'updatedAt'> & { assetCount?: number };

  interface Props {
    people: ResettablePerson[];
    open?: boolean;
    /** With everyone this dialog was about; the page may have opened another one by then. */
    onStarted?: (asked: ResettablePerson[]) => void;
  }

  let { people, open = $bindable(false), onStarted }: Props = $props();

  let chosen = $state<PersonResetMode>();
  let days = $state.raw<PersonMergeDayDto[]>([]);
  let skippedDays = $state.raw<string[]>([]);
  let keepTagged = $state(true);
  let busy = $state(false);

  const single = $derived(people.length === 1 ? people[0] : null);
  const name = $derived(single && !isUnnamedPerson(single) ? single.name : $t('unnamed_person'));
  const withMerges = $derived(people.filter(({ id }) => personResets.merged(id) > 0));
  const merged = $derived(withMerges.reduce((sum, { id }) => sum + personResets.merged(id), 0));
  const items = $derived(people.reduce((sum, { assetCount }) => sum + (assetCount ?? 0), 0));
  const mode = $derived(chosen ?? (merged > 0 ? PersonResetMode.Merges : PersonResetMode.Faces));
  const pickedDays = $derived(days.filter(({ day }) => !skippedDays.includes(day)));
  const back = $derived(days.length > 0 ? pickedDays.reduce((sum, { count }) => sum + count, 0) : merged);
  const facesOff = $derived(!featureFlagsManager.value.facialRecognition);
  const blocked = $derived(mode === PersonResetMode.Merges ? back === 0 : facesOff);

  onMount(async () => {
    void personResets.refresh();
    if (!single) {
      return;
    }
    try {
      ({ days } = await getPersonMergeDays({ id: single.id, timeZone: mergeTimeZone() }));
    } catch (error) {
      handleError(error, $t('frameleaf_people_correction_history_error'));
    }
  });

  const toggleDay = (day: string) => {
    skippedDays = skippedDays.includes(day) ? skippedDays.filter((other) => other !== day) : [...skippedDays, day];
  };

  const reset = async () => {
    if (busy || blocked) {
      return;
    }
    busy = true;
    const asked = people;
    try {
      const merges = mode === PersonResetMode.Merges;
      await personResets.start({
        ids: (merges ? withMerges : people).map(({ id }) => id),
        mode,
        keepTagged,
        ...(merges && skippedDays.length > 0 && { days: pickedDays.map(({ day }) => day) }),
      });
      if (people === asked) {
        open = false;
      }
      onStarted?.(asked);
    } catch (error) {
      handleError(error, $t('frameleaf_people_reset_error'));
    } finally {
      busy = false;
    }
  };
</script>

<Dialog
  title={single
    ? $t('frameleaf_people_reset_title', { values: { name } })
    : $t('frameleaf_people_reset_title_many', { values: { count: people.length } })}
  closeLabel={$t('close')}
  bind:open
>
  <div class="who">
    <span class="stack" aria-hidden="true">
      {#each people.slice(0, 4) as person (person.id)}
        <PersonAvatar {person} size={56} />
      {/each}
    </span>
    <span>
      {[
        items > 0 ? $t('frameleaf_people_items_count', { values: { count: items } }) : '',
        merged > 0 ? $t('frameleaf_people_merged_in', { values: { count: merged } }) : '',
      ]
        .filter(Boolean)
        .join(' · ')}
    </span>
  </div>
  <fieldset>
    <legend class="sr-only">{$t('frameleaf_people_reset_how')}</legend>
    <div class="option" class:is-on={mode === PersonResetMode.Merges}>
      <label class="choice" class:is-disabled={merged === 0}>
        <input
          type="radio"
          name="reset-mode"
          checked={mode === PersonResetMode.Merges}
          disabled={merged === 0}
          onchange={() => (chosen = PersonResetMode.Merges)}
        />
        <span>
          <strong>{$t('frameleaf_people_reset_merges')}</strong>
          <span>
            {merged > 0
              ? $t('frameleaf_people_reset_merges_description', { values: { count: merged } })
              : $t('frameleaf_people_reset_merges_none')}
          </span>
        </span>
      </label>
      {#if mode === PersonResetMode.Merges && days.length > 0}
        <ul aria-label={$t('frameleaf_people_reset_days')}>
          {#each days as { day, count } (day)}
            <li>
              <label class="day">
                <input type="checkbox" checked={!skippedDays.includes(day)} onchange={() => toggleDay(day)} />
                <span>{formatDate(`${day}T00:00:00Z`, { dateStyle: 'medium', timeZone: 'UTC' })}</span>
                <span class="number">{$t('frameleaf_people_count', { values: { count } })}</span>
              </label>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
    <div class="option" class:is-on={mode === PersonResetMode.Faces}>
      <label class="choice" class:is-disabled={facesOff}>
        <input
          type="radio"
          name="reset-mode"
          checked={mode === PersonResetMode.Faces}
          disabled={facesOff}
          onchange={() => (chosen = PersonResetMode.Faces)}
        />
        <span>
          <strong>{$t('frameleaf_people_reset_faces')}</strong>
          <span>
            {#if facesOff}
              {$t('frameleaf_people_faces_off_title')}
            {:else if single}
              {$t('frameleaf_people_reset_faces_description', { values: { name } })}
            {:else}
              {$t('frameleaf_people_reset_faces_description_many')}
            {/if}
          </span>
        </span>
      </label>
      {#if mode === PersonResetMode.Faces && !facesOff}
        <ul>
          <li>
            <label class="day">
              <input type="checkbox" bind:checked={keepTagged} />
              <span>{$t('frameleaf_people_reset_keep_tagged')}</span>
            </label>
          </li>
        </ul>
      {/if}
    </div>
  </fieldset>
  <p class="hint">
    {single ? $t('frameleaf_people_reset_hint', { values: { name } }) : $t('frameleaf_people_reset_hint_many')}
    {#if mode === PersonResetMode.Merges}
      {$t('frameleaf_people_reset_hint_merges')}
    {/if}
  </p>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={busy || blocked} onclick={() => void reset()}>
      <Icon icon={mdiRestore} size="18" aria-hidden="true" />
      {mode === PersonResetMode.Merges
        ? $t('frameleaf_people_reset_put_back', { values: { count: back } })
        : $t('frameleaf_people_reset_sort_faces')}
    </Button>
  {/snippet}
</Dialog>

<style>
  .who {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    margin-bottom: var(--fl-space-5);
    color: var(--fl-muted);
  }
  .stack {
    display: flex;
  }
  .stack > :global(* + *) {
    margin-inline-start: calc(-1 * var(--fl-space-4));
  }
  fieldset {
    display: grid;
    gap: var(--fl-space-3);
    min-width: 0;
    margin: 0 0 var(--fl-space-5);
    padding: 0;
    border: 0;
  }
  .option {
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .option.is-on {
    border-color: var(--fl-accent);
  }
  .choice {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    cursor: pointer;
  }
  .choice.is-disabled {
    cursor: default;
    opacity: 0.55;
  }
  .choice > span {
    display: grid;
    gap: var(--fl-space-1);
  }
  .choice strong {
    font-weight: 600;
  }
  .choice span span {
    color: var(--fl-muted);
    line-height: 1.5;
  }
  input {
    flex: none;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  ul {
    margin-block: 0 var(--fl-space-2);
    margin-inline: var(--fl-space-12) var(--fl-space-4);
    padding: 0;
    border-top: 1px solid var(--fl-border);
    list-style: none;
  }
  .day {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
    cursor: pointer;
  }
  .number {
    margin-inline-start: auto;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  @media (max-width: 700px) {
    ul {
      margin-inline-start: var(--fl-space-4);
    }
  }
</style>
