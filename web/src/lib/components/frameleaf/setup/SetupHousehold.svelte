<script lang="ts">
  /**
   * FL-2382: The rest of the household, right after the admin (new-server flow only).
   * Each person with a name and a valid email gets an account and a single-use setup link on Ready.
   * Nothing is sent from this step.
   */
  import { MAX_INVITES, type HouseholdPerson } from '$lib/frameleaf/first-run-setup';
  import { t } from '$lib/frameleaf/american';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose, mdiPlus } from '@mdi/js';

  let {
    people,
    error = '',
    onchange,
  }: {
    people: HouseholdPerson[];
    error?: string;
    onchange: (people: HouseholdPerson[]) => void;
  } = $props();

  const rows = $derived<HouseholdPerson[]>(people.length > 0 ? people : [{ name: '', email: '' }]);

  const edit = (index: number, patch: Partial<HouseholdPerson>) => {
    onchange(rows.map((person, at) => (at === index ? { ...person, ...patch } : person)));
  };

  const remove = (index: number) => {
    onchange(rows.filter((_, at) => at !== index));
  };

  const add = () => {
    if (rows.length < MAX_INVITES) {
      onchange([...rows, { name: '', email: '' }]);
    }
  };
</script>

<p class="frs-lead">{$t('frameleaf_setup_household_lead')}</p>
<div class="frs-household">
  {#each rows as person, index (index)}
    <div class="frs-household-row">
      <div class="auth-field">
        <label for="frs-person-{index}-name">{$t('name')}</label>
        <input
          id="frs-person-{index}-name"
          type="text"
          autocomplete="off"
          value={person.name}
          oninput={(event) => edit(index, { name: event.currentTarget.value })}
        />
      </div>
      <div class="auth-field">
        <label for="frs-person-{index}-email">{$t('email')}</label>
        <input
          id="frs-person-{index}-email"
          type="email"
          autocomplete="off"
          value={person.email}
          oninput={(event) => edit(index, { email: event.currentTarget.value })}
        />
      </div>
      <button
        type="button"
        class="button frs-person-remove"
        aria-label={person.name.trim()
          ? $t('frameleaf_setup_household_remove', { values: { name: person.name.trim() } })
          : $t('frameleaf_setup_household_remove_unnamed')}
        disabled={rows.length === 1 && !person.name && !person.email}
        onclick={() => remove(index)}
      >
        <Icon icon={mdiClose} size="16" aria-hidden={true} />
      </button>
    </div>
  {/each}
  {#if error}
    <p class="auth-error" role="alert">{error}</p>
  {/if}
  {#if rows.length < MAX_INVITES}
    <button type="button" class="button frs-person-add" onclick={add}>
      <Icon icon={mdiPlus} size="16" aria-hidden={true} />{$t('frameleaf_setup_household_add')}
    </button>
  {/if}
</div>
<p class="auth-note">{$t('frameleaf_setup_household_note')}</p>
