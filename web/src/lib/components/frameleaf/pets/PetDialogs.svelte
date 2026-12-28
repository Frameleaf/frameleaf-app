<script lang="ts">
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import MergePetsDialog from '$lib/components/frameleaf/pets/MergePetsDialog.svelte';
  import type { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { petSpeciesOptions, speciesLabelKey } from '$lib/frameleaf/pets';
  import { PetSpecies } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  /** New pet, Edit details and Merge into… (FL-58), for whichever page draws the pets. */
  interface Props {
    page: PetsPage;
    /** A pet's own page follows its changes. */
    onSaved?: () => void;
    onMerged?: (id: string) => void;
  }
  let { page, onSaved, onMerged }: Props = $props();

  const blank = () => ({ name: '', species: PetSpecies.Dog, birthDate: '' });

  // The details start from the pet each time; a new pet keeps what was typed until it is made.
  let newPet = $state(blank());
  let edited = $state(blank());
  $effect(() => {
    if (page.dialog?.type === 'details') {
      const { species, birthDate } = page.dialog.pet;
      edited = { ...blank(), species, birthDate: birthDate ?? '' };
    }
  });

  const save = async (event: Event) => {
    event.preventDefault();
    const { dialog } = page;
    const { name, species, birthDate } = dialog?.type === 'details' ? edited : newPet;
    const values = { species, birthDate: birthDate || null };
    const saved =
      dialog?.type === 'details'
        ? await page.update(dialog.pet, values)
        : await page.create({ name: name.trim(), ...values });
    if (!saved) {
      return;
    }
    // Another dialog may have been opened meanwhile: it stays, with what was typed in it.
    const replaced = page.dialogOpen && page.dialog !== dialog;
    if (!replaced) {
      page.dialogOpen = false;
    }
    if (dialog?.type === 'create' && !(replaced && page.dialog?.type === 'create')) {
      newPet = blank();
    }
    onSaved?.();
  };
</script>

{#snippet fields(draft: typeof newPet)}
  <label>
    {$t('frameleaf_pets_species')}
    <select bind:value={draft.species}>
      {#each petSpeciesOptions() as option (option)}
        <option value={option}>{$t(speciesLabelKey(option))}</option>
      {/each}
    </select>
  </label>
  <label>
    {$t('frameleaf_pets_birthday')}
    <input type="date" bind:value={draft.birthDate} />
  </label>
{/snippet}

{#if page.dialog?.type === 'merge'}
  {@const source = page.dialog.pet}
  <MergePetsDialog
    pet={source}
    candidates={page.pets}
    bind:open={page.dialogOpen}
    onMerge={async (target) => {
      const { dialog } = page;
      const merged = await page.merge(source, target);
      if (merged) {
        onMerged?.(target.id);
      }
      // `true` closes the dialog: only the one that asked.
      return merged && page.dialog === dialog;
    }}
  />
{:else if page.dialog}
  {@const details = page.dialog.type === 'details' ? page.dialog.pet : undefined}
  <Dialog
    bind:open={page.dialogOpen}
    title={$t(details ? 'frameleaf_pets_edit_details' : 'frameleaf_pets_create')}
    closeLabel={$t('close')}
  >
    <form class="form" onsubmit={save}>
      {#if !details}
        <label>
          {$t('frameleaf_pets_name')}
          <input type="text" bind:value={newPet.name} maxlength="100" placeholder={$t('frameleaf_pets_add_a_name')} />
        </label>
      {/if}
      {@render fields(details ? edited : newPet)}
      {#if details}
        <p class="hint">{$t('frameleaf_pets_confirmed_photos', { values: { count: details.assetCount } })}</p>
      {/if}
      <div class="form-actions">
        <!-- FL-1870 (EXP-25): Cancel is a button like every other dialog's, and the action is named Create. -->
        <FrameleafButton onclick={() => (page.dialogOpen = false)}>{$t('cancel')}</FrameleafButton>
        <FrameleafButton variant="primary" type="submit">{$t(details ? 'save' : 'create')}</FrameleafButton>
      </div>
    </form>
  </Dialog>
{/if}

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: min(24rem, 100%);
  }
  .form label {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .form input,
  .form select {
    padding: 0.5rem 0.625rem;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .form-actions {
    display: flex;
    gap: 0.5rem;
    justify-content: flex-end;
  }
  .hint {
    margin: 0;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
</style>
