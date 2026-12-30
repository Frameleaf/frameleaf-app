<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PeopleFace from '$lib/components/frameleaf/look2/PeopleFace.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import PersonNameField from '$lib/components/frameleaf/people/PersonNameField.svelte';
  import PetDialogs from '$lib/components/frameleaf/pets/PetDialogs.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { petRow } from '$lib/frameleaf/people-rows';
  import type { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { petAgeInYears, speciesLabelKey } from '$lib/frameleaf/pets';
  import type { PetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArrowLeft,
    mdiCakeVariantOutline,
    mdiCallMerge,
    mdiDotsHorizontal,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiHeart,
    mdiHeartOutline,
    mdiImageMultipleOutline,
    mdiPawOutline,
    mdiPencilOutline,
    mdiTrashCanOutline,
  } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * The top of a pet's page in Frameleaf 2.0 (FL-2486), laid out as a person's is, with everything the pet's card
   * can do. Info beside the table shows it too, without the way back.
   */
  interface Props {
    pet: PetResponseDto;
    pets: PetsPage;
    /** Where the way back leads; Info has none, and draws the dialogs with the page's own. */
    backHref?: string;
    onMergedAway?: (id: string) => void;
    onDeleted?: () => void;
    /** Everyday: draws the header over one of the pet's photos. */
    frame?: Snippet<[Snippet]>;
  }
  let { pet, pets, backHref, onMergedAway, onDeleted, frame }: Props = $props();

  const row = $derived(petRow(pet));
  const name = $derived(pets.nameOf(pet));
  const age = $derived(petAgeInYears(pet.birthDate));
  let editing = $state(false);

  const remove = async () => {
    if (await pets.remove(pet)) {
      onDeleted?.();
    }
  };
</script>

{#snippet word(text: string)}{#if look.isAdvanced}{text}{/if}{/snippet}

{#snippet header()}
  <section class="pd-hero" aria-label={$t('frameleaf_people_details_label', { values: { name } })}>
    <div class="pd-hero-content">
      {#if backHref}
        <a class="fl2-pp-back" href={backHref}>
          <Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />
          <span class:fl2-sr={look.isAdvanced}>{$t('frameleaf_look_name_people_pets')}</span>
        </a>
      {/if}
      <span class="pd-avatar fl2-pp-round"><PeopleFace {row} /></span>
      <div class="pd-identity">
        {#if editing}
          <PersonNameField
            person={pet}
            suggest={false}
            maxLength={100}
            placeholder={$t('frameleaf_pets_add_a_name')}
            onCommit={(next) => {
              editing = false;
              void pets.rename(pet, next);
            }}
            onCancel={() => (editing = false)}
          />
        {:else}
          <button
            type="button"
            class="pd-name"
            class:is-unnamed={row.unnamed}
            aria-label={row.unnamed
              ? $t('frameleaf_pets_add_a_name')
              : $t('frameleaf_people_rename_person', { values: { name } })}
            onclick={() => (editing = true)}
          >
            <h1>{row.unnamed ? $t('frameleaf_pets_add_a_name') : name}</h1>
            <Icon icon={mdiPencilOutline} size="16" aria-hidden={true} />
          </button>
        {/if}
        <div class="pd-facts">
          <span class="pd-fact">
            <Icon icon={mdiImageMultipleOutline} size="15" aria-hidden={true} />
            {$t('frameleaf_pets_confirmed_photos', { values: { count: pet.assetCount } })}
          </span>
          <button type="button" class="pd-fact pd-fact-link" onclick={() => pets.ask({ type: 'details', pet })}>
            <Icon icon={mdiPawOutline} size="15" aria-hidden={true} />{$t(speciesLabelKey(pet.species))}
          </button>
          <button type="button" class="pd-fact pd-fact-link" onclick={() => pets.ask({ type: 'details', pet })}>
            <Icon icon={mdiCakeVariantOutline} size="15" aria-hidden={true} />
            {age === null
              ? $t('frameleaf_people_add_birthday')
              : $t('frameleaf_pets_age_years', { values: { count: age } })}
          </button>
          {#if pet.isHidden}
            <span class="pd-fact pd-fact-flag">
              <Icon icon={mdiEyeOffOutline} size="15" aria-hidden={true} />{$t('frameleaf_pet_photos_hidden_note')}
            </span>
          {/if}
        </div>
      </div>
      <div class="pd-actions" role="toolbar" aria-label={$t('frameleaf_people_person_actions', { values: { name } })}>
        {#if look.isAdvanced}
          <Button disabled={pets.pets.length < 2} onclick={() => pets.ask({ type: 'merge', pet })}>
            <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$t('frameleaf_pets_merge_into')}
          </Button>
          <Button onclick={() => void pets.toggle(pet, { isHidden: !pet.isHidden })}>
            <Icon icon={pet.isHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden={true} />
            {$t(pet.isHidden ? 'frameleaf_people_unhide' : 'frameleaf_people_hide')}
          </Button>
        {/if}
        <Button
          pressed={pet.isFavorite}
          label={$t(pet.isFavorite ? 'unfavorite' : 'favorite')}
          onclick={() => void pets.toggle(pet, { isFavorite: !pet.isFavorite })}
        >
          <Icon icon={pet.isFavorite ? mdiHeart : mdiHeartOutline} size="18" aria-hidden={true} />
          {@render word($t(pet.isFavorite ? 'unfavorite' : 'favorite'))}
        </Button>
        {#if look.isAdvanced}
          <Button onclick={() => pets.ask({ type: 'details', pet })}>
            <Icon icon={mdiCakeVariantOutline} size="18" aria-hidden={true} />{$t('frameleaf_pets_edit_details')}
          </Button>
        {/if}
        <Menu label={$t('frameleaf_people_more_actions_for', { values: { name } })} align="end">
          {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" aria-hidden={true} />{/snippet}
          {#if !look.isAdvanced}
            <MenuItem onSelect={() => pets.ask({ type: 'details', pet })}>
              <Icon icon={mdiCakeVariantOutline} size="18" aria-hidden={true} />{$menuName(
                'frameleaf_pets_edit_details',
              )}
            </MenuItem>
            <MenuItem onSelect={() => void pets.toggle(pet, { isHidden: !pet.isHidden })}>
              <Icon icon={pet.isHidden ? mdiEyeOutline : mdiEyeOffOutline} size="18" aria-hidden={true} />
              {$menuName(pet.isHidden ? 'frameleaf_people_show_on_people' : 'frameleaf_people_hide')}
            </MenuItem>
            <MenuItem disabled={pets.pets.length < 2} onSelect={() => pets.ask({ type: 'merge', pet })}>
              <Icon icon={mdiCallMerge} size="18" aria-hidden={true} />{$menuName('frameleaf_pets_merge_into')}
            </MenuItem>
          {/if}
          <MenuItem onSelect={() => void remove()}>
            <Icon icon={mdiTrashCanOutline} size="18" aria-hidden={true} />{$menuName('frameleaf_pets_delete')}
          </MenuItem>
        </Menu>
      </div>
    </div>
  </section>
{/snippet}
{#if frame}{@render frame(header)}{:else}{@render header()}{/if}

{#if backHref}
  <PetDialogs page={pets} onMerged={onMergedAway} />
{/if}
