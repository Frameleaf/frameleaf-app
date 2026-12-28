<script lang="ts">
  /**
   * FL-58: "Pets in this photo" in the viewer's information panel, next to People
   * (DetailPanelPeople.svelte, the prototype's MediaViewer.jsx people section): the owner's pets
   * confirmed in this photo as squircle chips, an "Add pet" menu that marks the whole photo, and a
   * region tagger (`PetTagger`). Removing or adding offers Undo in its toast.
   *
   * Pets are owner-only and never shared: nothing renders on a shared link or for anyone but the
   * owner, and a Locked photo only while the owner's session is unlocked. Every write names the
   * checksum of the photo on screen, so a decision about a replaced original is refused (409).
   */
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import PetTagger from '$lib/components/frameleaf/pets/PetTagger.svelte';
  import PetThumbnail from '$lib/components/frameleaf/pets/PetThumbnail.svelte';
  import { toastPetDecision } from '$lib/frameleaf/pet-undo';
  import {
    confirmedObservations,
    isSourceConflict,
    isStaleObservation,
    observationToCreate,
  } from '$lib/frameleaf/pets';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { goto } from '$app/navigation';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetVisibility,
    createPetObservation,
    deletePetObservation,
    getAllPets,
    getAssetPetObservations,
    type AssetResponseDto,
    type PetObservationResponseDto,
    type PetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiClose, mdiPlus, mdiVectorRectangle } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    asset: AssetResponseDto;
    isOwner: boolean;
    /** 2.0 has one section for people and pets: the people, drawn above the pets under one heading and Add menu. */
    people?: Snippet;
    /** How many people `people` shows. */
    peopleCount?: number;
    onAddPerson?: () => void;
  };

  const { asset, isOwner, people, peopleCount = 0, onAddPerson }: Props = $props();

  // The Work layout's panel and the viewer's can both be on the page.
  const headingId = $props.id();

  let pets = $state<PetResponseDto[]>([]);
  let observations = $state<PetObservationResponseDto[]>([]);
  // The photo the list was loaded for, by id and checksum: a replaced original reloads it.
  let loadedFor = $state<string | null>(null);
  let loadGeneration = 0;
  let taggerOpen = $state(false);
  let busy = $state(false);

  // FaceTagger's rule (face-tags.mjs `canTagAsset`): the owner only, never on a shared link or a
  // trashed photo, and a Locked photo only while the session is unlocked.
  const available = $derived(
    authManager.authenticated &&
      !authManager.isSharedLink &&
      isOwner &&
      asset.ownerId === authManager.user.id &&
      (asset.visibility !== AssetVisibility.Locked || sessionAccess.isElevated) &&
      !sessionAccess.lockPending &&
      !sessionAccess.concealed,
  );
  const editable = $derived(available && !asset.isTrashed);
  const petsById = $derived(new Map(pets.map((pet) => [pet.id, pet])));
  const confirmed = $derived(
    confirmedObservations(observations).filter((observation) => petsById.has(observation.petId)),
  );
  const addable = $derived(pets.filter((pet) => confirmed.every((observation) => observation.petId !== pet.id)));
  const nameOf = (pet: PetResponseDto | undefined) => pet?.name || $t('frameleaf_pets_unnamed');

  const photoKey = () => `${asset.id}:${asset.checksum}`;

  // Only the latest load is applied, and only while its photo (id and checksum) is still shown.
  const load = async () => {
    const generation = ++loadGeneration;
    const key = photoKey();
    try {
      const [allPets, found] = await Promise.all([
        getAllPets({ withHidden: false }),
        getAssetPetObservations({ assetId: asset.id }),
      ]);
      if (generation !== loadGeneration || key !== photoKey()) {
        return;
      }
      pets = allPets;
      observations = found;
      loadedFor = key;
    } catch (error) {
      handleError(error, $t('frameleaf_viewer_pets_error'));
    }
  };

  $effect(() => {
    if (available && loadedFor !== photoKey()) {
      void load();
    }
  });

  const reportFailure = (error: unknown) => {
    if (isSourceConflict(error)) {
      toastManager.warning($t('frameleaf_pets_photo_changed'));
    } else {
      handleError(error, $t('frameleaf_viewer_pets_error'));
    }
  };

  const upsertLocal = (observation: PetObservationResponseDto) => {
    observations = [...observations.filter((entry) => entry.id !== observation.id), observation];
  };

  const removeLocal = (id: string) => {
    observations = observations.filter((entry) => entry.id !== id);
  };

  // The photo a decision was made on: its Undo writes against that photo's checksum and only touches
  // the list on screen while the viewer still shows it.
  type Source = { id: string; checksum: string };
  const currentSource = (): Source => ({ id: asset.id, checksum: asset.checksum });
  const onScreen = (source: Source) => source.id === asset.id && source.checksum === asset.checksum;
  // Applies a finished write to the list on screen. If the same photo's original was replaced
  // meanwhile, the list is reloaded from the server instead (a newer load supersedes older ones).
  const settle = (source: Source, apply: () => void) => {
    if (onScreen(source)) {
      apply();
    } else if (source.id === asset.id && available) {
      void load();
    }
  };

  const undoAdd = (observation: PetObservationResponseDto, source: Source) => async () => {
    try {
      await deletePetObservation({ id: observation.id, expectedChecksum: source.checksum });
      settle(source, () => removeLocal(observation.id));
      toastManager.primary($t('frameleaf_pets_undone'));
    } catch (error) {
      reportFailure(error);
    }
  };

  const added = (observation: PetObservationResponseDto, pet: PetResponseDto, source: Source) => {
    settle(source, () => upsertLocal(observation));
    toastPetDecision(
      $t('frameleaf_viewer_pets_added', { values: { name: nameOf(pet) } }),
      undoAdd(observation, source),
    );
  };

  const addWholePhoto = async (pet: PetResponseDto) => {
    const source = currentSource();
    busy = true;
    try {
      const observation = await createPetObservation({
        id: pet.id,
        petObservationCreateDto: { assetId: source.id, expectedChecksum: source.checksum },
      });
      added(observation, pet, source);
    } catch (error) {
      reportFailure(error);
    } finally {
      busy = false;
    }
  };

  const remove = async (observation: PetObservationResponseDto) => {
    const pet = petsById.get(observation.petId);
    const source = currentSource();
    busy = true;
    try {
      await deletePetObservation({ id: observation.id, expectedChecksum: source.checksum });
      settle(source, () => removeLocal(observation.id));
      toastPetDecision($t('frameleaf_viewer_pets_removed', { values: { name: nameOf(pet) } }), async () => {
        try {
          // Undo writes the same decision back, region and all, on the photo it was removed from.
          const restored = await createPetObservation({
            id: observation.petId,
            petObservationCreateDto: observationToCreate(observation, source.checksum),
          });
          settle(source, () => upsertLocal(restored));
          toastManager.primary($t('frameleaf_pets_undone'));
        } catch (error) {
          reportFailure(error);
        }
      });
    } catch (error) {
      reportFailure(error);
    } finally {
      busy = false;
    }
  };
</script>

{#snippet petItems()}
  {#each addable as pet (pet.id)}
    <MenuItem disabled={busy} onSelect={() => void addWholePhoto(pet)}>{nameOf(pet)}</MenuItem>
  {/each}
  <MenuItem disabled={busy} onSelect={() => (taggerOpen = true)}>
    <Icon icon={mdiVectorRectangle} size="16" aria-hidden={true} />
    {$t('frameleaf_viewer_pets_draw')}
  </MenuItem>
{/snippet}

{#snippet petList()}
  <ul class="pets">
    {#each confirmed as observation (observation.id)}
      {@const pet = petsById.get(observation.petId)}
      <li class="pet" data-testid="viewer-pet">
        <a href={Route.viewPet({ id: observation.petId })} class="pet-link">
          <!-- Pets get the squircle photo shape, as people do (owner decision, FL-146). -->
          <PetThumbnail
            assetId={pet?.featuredAssetId}
            cacheKey={pet?.updatedAt}
            species={pet?.species}
            size={72}
            alt=""
          />
          <span class="name">{nameOf(pet)}</span>
        </a>
        {#if isStaleObservation(observation)}
          <span class="stale" title={$t('frameleaf_viewer_pets_stale')}>
            <Icon icon={mdiAlertCircleOutline} size="14" aria-hidden={true} />
            {$t('frameleaf_viewer_pets_stale')}
          </span>
        {/if}
        {#if editable}
          <span class="remove">
            <IconButton
              label={$t('frameleaf_viewer_pets_remove_label', { values: { name: nameOf(pet) } })}
              disabled={busy}
              onclick={() => void remove(observation)}
            >
              <Icon icon={mdiClose} size="14" />
            </IconButton>
          </span>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#if people && !authManager.isSharedLink}
  <!-- Someone who may not add anybody sees the section only when there is somebody to see. -->
  <section class="text-sm" aria-labelledby={headingId} data-testid="viewer-pets" hidden={!isOwner && !peopleCount}>
    <div class="fl-info-heading-row">
      <h3 id={headingId} class="fl-info-heading">{$t('frameleaf_look_name_people_pets')}</h3>
      {#if isOwner}
        <Menu label={$t('frameleaf_info2_add_person_or_pet')} align="end">
          {#snippet trigger()}
            <span class="add"
              ><Icon icon={mdiPlus} size="16" aria-hidden={true} />{$t('frameleaf_viewer_pets_add')}</span
            >
          {/snippet}
          <MenuItem onSelect={() => onAddPerson?.()}>{$t('frameleaf_info2_add_person')}</MenuItem>
          {#if editable && pets.length > 0}
            {@render petItems()}
          {:else if editable && loadedFor === photoKey()}
            <MenuItem onSelect={() => void goto(Route.pets())}>{$t('frameleaf_viewer_pets_no_pets')}</MenuItem>
          {/if}
        </Menu>
      {/if}
    </div>
    {@render people()}
    {#if isOwner && peopleCount === 0 && confirmed.length === 0}
      <p class="muted">{$t('frameleaf_info2_no_people_or_pets')}</p>
    {/if}
    {#if available}
      {@render petList()}
    {/if}
  </section>
{:else if available}
  <section class="text-sm" aria-labelledby={headingId} data-testid="viewer-pets">
    <div class="fl-info-heading-row">
      <h3 id={headingId} class="fl-info-heading">
        {$t('frameleaf_viewer_pets')}
      </h3>
      {#if editable && pets.length > 0}
        <Menu label={$t('frameleaf_viewer_pets_add_label')} align="end">
          {#snippet trigger()}
            <span class="add"
              ><Icon icon={mdiPlus} size="16" aria-hidden={true} />{$t('frameleaf_viewer_pets_add')}</span
            >
          {/snippet}
          {@render petItems()}
        </Menu>
      {/if}
    </div>

    {#if pets.length === 0 && loadedFor === photoKey()}
      <p class="muted">
        <a href={Route.pets()}>{$t('frameleaf_viewer_pets_no_pets')}</a>
      </p>
    {:else if confirmed.length === 0}
      <p class="muted">{$t('frameleaf_viewer_pets_none')}</p>
    {/if}

    {@render petList()}
  </section>
{/if}

{#if available && taggerOpen}
  <PetTagger {asset} {pets} onClose={() => (taggerOpen = false)} onSaved={added} />
{/if}

<style>
  .add {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
  }
  .muted {
    margin: 0;
    color: var(--fl-muted, currentColor);
  }
  .muted a {
    text-decoration: underline;
  }
  .pets {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.75rem;
    margin: 0.5rem 0 0;
    padding: 0;
    list-style: none;
  }
  .pet {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .pet-link {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    border-radius: 0.75rem;
  }
  .pet-link:focus-visible {
    outline: 2px solid var(--fl-accent, currentColor);
    outline-offset: var(--fl-focus-offset);
  }
  .name {
    overflow: hidden;
    font-weight: 500;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .stale {
    display: inline-flex;
    gap: 0.25rem;
    align-items: center;
    font-size: 0.75rem;
    color: var(--fl-warning);
  }
  .remove {
    position: absolute;
    top: -0.25rem;
    inset-inline-end: -0.25rem;
  }
</style>
