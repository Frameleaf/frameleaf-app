<script lang="ts">
  import OnEvents from '$lib/components/OnEvents.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import ResetPeopleDialog from '$lib/components/frameleaf/people/ResetPeopleDialog.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { isUnnamedPerson } from '$lib/frameleaf/people';
  import { isResetActive, mergeTimeZone, personResets } from '$lib/frameleaf/person-resets.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import {
    confirmMergedPeople,
    getPerson,
    getPersonMergeDays,
    PersonResetMode,
    PersonResetStatus,
    type PersonMergeDayDto,
    type PersonResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAlertOutline, mdiCheckCircleOutline, mdiRestore, mdiUndo } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * FL-2385: the one notice for a person who gathered too many others, and for a reset under way, finished or stopped.
   * With `person` it speaks of that person only (their own page).
   */
  interface Props {
    person?: PersonResponseDto;
  }

  /** One Reset of many people is sent in parts, so they start moments apart. */
  const TOGETHER_MS = 60_000;

  let { person }: Props = $props();

  let found = $state.raw<PersonResponseDto>();
  let biggestDay = $state.raw<PersonMergeDayDto>();
  let resetOpen = $state(false);
  /** Whose reset dialog is mounted; a new object each time, so the dialog starts afresh. */
  let resetting = $state.raw<PersonResponseDto>();
  let busy = $state(false);

  $effect(() => personResets.watch());

  const mine = $derived(personResets.shown.filter(({ personId }) => !person || personId === person.id));
  const lead = $derived(
    mine.find((reset) => isResetActive(reset)) ??
      mine.find(({ status }) => status === PersonResetStatus.Failed) ??
      mine[0],
  );
  /** People reset together share one notice, and its Undo; a reset made at another time gets its own turn. */
  const resets = $derived(
    mine.filter(
      ({ status, mode, createdAt }) =>
        status === lead?.status &&
        mode === lead.mode &&
        Math.abs(Date.parse(createdAt) - Date.parse(lead.createdAt)) < TOGETHER_MS,
    ),
  );
  const total = $derived(resets.reduce((sum, reset) => sum + reset.total, 0));
  const done = $derived(resets.reduce((sum, reset) => sum + reset.done, 0));
  const skipped = $derived(resets.reduce((sum, reset) => sum + reset.skipped, 0));
  const merges = $derived(lead?.mode === PersonResetMode.Merges);

  const check = $derived(
    lead ? undefined : personResets.toCheck.find(({ personId }) => !person || personId === person.id),
  );
  const subjectId = $derived(
    person ? undefined : (check?.personId ?? (resets.length === 1 ? lead?.personId : undefined)),
  );
  const subject = $derived(person ?? (found?.id === subjectId ? found : undefined));
  const name = $derived(subject && !isUnnamedPerson(subject) ? subject.name : $t('unnamed_person'));
  const checkId = $derived(check?.personId);

  $effect(() => {
    const id = subjectId;
    if (id) {
      getPerson({ id })
        .then((result) => {
          if (id === subjectId) {
            found = result;
          }
        })
        .catch(() => {}); // the notice waits for the next change; the lists still work
    }
  });

  $effect(() => {
    const id = checkId;
    biggestDay = undefined;
    if (id) {
      getPersonMergeDays({ id, timeZone: mergeTimeZone() })
        .then(({ days }) => {
          if (id === checkId) {
            biggestDay = [...days].sort((a, b) => b.count - a.count)[0];
          }
        })
        .catch(() => {}); // the day is a detail of the sentence, which reads without it
    }
  });

  const act = async (action: () => Promise<unknown>, message: string) => {
    if (busy) {
      return;
    }
    busy = true;
    try {
      await action();
    } catch (error) {
      handleError(error, message);
    } finally {
      busy = false;
    }
  };

  const confirmAll = (id: string) =>
    act(async () => {
      await confirmMergedPeople({ id });
      await personResets.refresh();
    }, $t('errors.something_went_wrong'));
</script>

<OnEvents
  onPersonUpdate={(updated) => {
    if (updated.id === found?.id) {
      found = updated;
    }
  }}
  onPersonResetFinish={({ undone }) => {
    if (undone) {
      toastManager.primary($t('frameleaf_people_reset_undone'));
    }
  }}
/>

{#if lead && isResetActive(lead)}
  <section class="notice" aria-label={$t('frameleaf_people_reset_label')}>
    <Icon icon={lead.status === PersonResetStatus.Undoing ? mdiUndo : mdiRestore} size="22" aria-hidden="true" />
    <div class="copy">
      <strong>
        {lead.status === PersonResetStatus.Undoing
          ? $t('frameleaf_people_reset_undoing')
          : merges
            ? $t('frameleaf_people_reset_running_merges')
            : $t('frameleaf_people_reset_running_faces')}
      </strong>
      <span role="status">{$t('frameleaf_people_reset_progress', { values: { done, total } })}</span>
      <progress max={Math.max(total, 1)} value={done} aria-label={$t('frameleaf_people_reset_label')}></progress>
    </div>
  </section>
{:else if lead}
  {@const stopped = lead.status === PersonResetStatus.Failed}
  <section
    class="notice"
    class:is-done={!stopped}
    class:is-warning={stopped}
    aria-label={$t('frameleaf_people_reset_label')}
  >
    <Icon icon={stopped ? mdiAlertOutline : mdiCheckCircleOutline} size="22" aria-hidden="true" />
    <div class="copy">
      <strong>
        {stopped
          ? $t('frameleaf_people_reset_stopped')
          : merges
            ? $t('frameleaf_people_reset_done_merges', { values: { count: total - skipped } })
            : $t('frameleaf_people_reset_done_faces')}
      </strong>
      <span role="status">
        {#if stopped}
          {$t('frameleaf_people_reset_stopped_description')}
        {:else if merges}
          {subject
            ? $t('frameleaf_people_reset_done_merges_description', { values: { name } })
            : $t('frameleaf_people_reset_done_merges_description_many')}
          {#if skipped > 0}
            {$t('frameleaf_people_reset_skipped', { values: { count: skipped } })}
          {/if}
        {:else}
          {$t('frameleaf_people_reset_done_faces_description')}
        {/if}
      </span>
    </div>
    <div class="actions">
      <Button
        disabled={busy}
        onclick={() => void act(() => personResets.undo(resets), $t('frameleaf_people_reset_undo_error'))}
      >
        <Icon icon={mdiUndo} size="18" aria-hidden="true" />
        <!-- "1 person is back" and "Undo reset" side by side did not say that it merges them again (FL-2513) -->
        {merges ? $t('frameleaf_people_reset_merge_again') : $t('frameleaf_people_reset_undo')}
      </Button>
      <Button variant="primary" onclick={() => personResets.close(resets)}>{$t('done')}</Button>
    </div>
  </section>
{:else if check && subject}
  <section class="notice is-warning" aria-label={$t('frameleaf_people_check_title', { values: { name } })}>
    <PersonAvatar person={subject} size={48} />
    <div class="copy">
      <strong>{$t('frameleaf_people_check_title', { values: { name } })}</strong>
      <span>
        {biggestDay && biggestDay.count < check.count
          ? $t('frameleaf_people_check_description_day', {
              values: {
                count: check.count,
                name,
                most: biggestDay.count,
                day: formatDate(`${biggestDay.day}T00:00:00Z`, { dateStyle: 'medium', timeZone: 'UTC' }),
              },
            })
          : $t('frameleaf_people_check_description', { values: { count: check.count, name } })}
      </span>
    </div>
    <div class="actions">
      <Button disabled={busy} onclick={() => void confirmAll(check.personId)}>
        {$t('frameleaf_people_check_confirm', { values: { name } })}
      </Button>
      <Button
        variant="primary"
        onclick={() => {
          resetting = { ...subject };
          resetOpen = true;
        }}
      >
        <Icon icon={mdiRestore} size="18" aria-hidden="true" />
        {$t('frameleaf_people_check_reset', { values: { name } })}
      </Button>
    </div>
  </section>
{/if}

{#if resetting}
  {#key resetting}
    <ResetPeopleDialog people={[resetting]} bind:open={resetOpen} />
  {/key}
{/if}

<style>
  .notice {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) var(--fl-space-5);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .is-warning {
    background: color-mix(in srgb, var(--fl-warning) 14%, transparent);
    border-color: color-mix(in srgb, var(--fl-warning), transparent 55%);
  }
  .is-done > :global(svg) {
    color: var(--fl-accent);
  }
  .copy {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  strong {
    font-weight: 600;
  }
  .copy span {
    color: var(--fl-muted);
  }
  progress {
    width: 100%;
    height: 6px;
    margin-top: var(--fl-space-1);
    accent-color: var(--fl-accent);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  @media (max-width: 700px) {
    .notice {
      grid-template-columns: auto minmax(0, 1fr);
      padding: var(--fl-space-4);
    }
    .actions {
      grid-column: 1 / -1;
    }
    .actions :global(button) {
      flex: 1;
      min-height: 44px;
    }
  }
</style>
