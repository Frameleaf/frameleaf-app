import {
  acceptPetCandidate,
  cancelPetRecognition,
  createPet,
  deletePet,
  deletePetObservation,
  getAllPets,
  getPetCandidates,
  getPetRecognition,
  mergePets,
  rejectPetCandidate,
  startPetRecognition,
  undoPetChange,
  updatePet,
  type PetCandidateListResponseDto,
  type PetCandidateResponseDto,
  type PetCreateDto,
  type PetObservationResponseDto,
  type PetRecognitionStatusResponseDto,
  type PetResponseDto,
  type PetUpdateDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { toastPetDecision } from '$lib/frameleaf/pet-undo';
import { findPet, isRecognitionRunActive, isSourceConflict } from '$lib/frameleaf/pets';
import { newRequestId } from '$lib/frameleaf/request-id';
import { toastUndo } from '$lib/frameleaf/toast';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/** How often a running recognition run is re-read, so progress and new suggestions appear. */
const RUN_POLL_MS = 4000;

export type PetDialog =
  | { type: 'create' }
  | { type: 'details'; pet: PetResponseDto }
  /** `into`: the pet that is kept, already chosen. */
  | { type: 'merge'; pet: PetResponseDto; into?: PetResponseDto };

/**
 * The owner's pets, their suggestions and everything that can be done with them (FL-58, FL-2486): the
 * classic Pets page and the 2.0 People and Pets page draw the same store. Every change goes through
 * the pet services and says what happened, with Undo where it can be put back.
 *
 * Make it while a component starts, and call `stop` when that component goes.
 */
export class PetsPage {
  pets = $state.raw<PetResponseDto[]>([]);
  candidates = $state.raw<PetCandidateResponseDto[]>([]);
  recognitionAvailable = $state(false);
  /** Undefined until the suggestions were read. */
  recognition = $state.raw<PetRecognitionStatusResponseDto>();
  loaded = $state(false);
  recognitionBusy = $state(false);
  busyCandidateId = $state<string | null>(null);
  dialog = $state.raw<PetDialog>();
  dialogOpen = $state(false);

  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;
  // An Undo is often pressed on the page after: that page's own store has to hear of it.
  #stopListening = eventManager.on({
    PetsChange: ({ by }) => {
      if (by !== this) {
        void this.#refreshAfterChange();
      }
    },
  });

  constructor(pets: PetResponseDto[] = [], candidates?: PetCandidateListResponseDto) {
    this.pets = pets;
    if (candidates) {
      this.#show(candidates);
    }
    // A run is durable on the server: a reload picks the same one up and follows it.
    $effect(() => {
      void this.recognition?.run?.status;
      this.#poll();
    });
  }

  /** Reads both; for a page whose loader did not. */
  load = async () => {
    try {
      await Promise.all([this.refreshPets(), this.refreshCandidates()]);
    } catch (error) {
      handleError(error, get(t)('errors.something_went_wrong'));
    } finally {
      this.loaded = true;
    }
  };

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#stopListening();
  }

  nameOf = (pet: { name: string } | undefined) => pet?.name || get(t)('frameleaf_pets_unnamed');

  ask(dialog: PetDialog) {
    this.dialog = dialog;
    this.dialogOpen = true;
  }

  // Only the answer to the last question counts: a slow one from before an Undo must not come back over it.
  #petsAsked = 0;
  #candidatesAsked = 0;

  refreshPets = async () => {
    const asked = ++this.#petsAsked;
    const pets = await getAllPets({ withHidden: true });
    if (asked === this.#petsAsked) {
      this.pets = pets;
    }
  };

  refreshCandidates = async () => {
    const asked = ++this.#candidatesAsked;
    const candidates = await getPetCandidates({});
    if (asked === this.#candidatesAsked) {
      this.#show(candidates);
    }
  };

  /** After a change that is already made: a failed read says so, and never that the change failed. */
  async #refreshAfterChange() {
    try {
      await Promise.all([this.refreshPets(), this.refreshCandidates()]);
    } catch (error) {
      handleError(error, get(t)('errors.something_went_wrong'));
    }
  }

  #show(response: PetCandidateListResponseDto) {
    this.candidates = response.candidates;
    this.recognitionAvailable = response.recognitionAvailable;
    this.recognition = response.recognition;
  }

  #poll() {
    clearTimeout(this.#timer);
    // A poll still in flight when the page closes must not start another one.
    if (this.#stopped || !isRecognitionRunActive(this.recognition?.run ?? null)) {
      return;
    }
    this.#timer = setTimeout(() => {
      // a failed read is left to the next poll or a reload
      void this.refreshCandidates()
        .catch(() => {})
        .finally(() => this.#poll());
    }, RUN_POLL_MS);
  }

  #replace(updated: PetResponseDto) {
    // The list alone knows when a pet was last seen; an answer to a change does not say.
    this.pets = this.pets.map((pet) => (pet.id === updated.id ? { ...pet, ...updated } : pet));
  }

  startRecognition = async () => {
    const translate = get(t);
    this.recognitionBusy = true;
    try {
      this.recognition = await startPetRecognition();
      toastManager.primary(translate('frameleaf_pets_recognition_started'));
    } catch (error) {
      handleError(error, translate('frameleaf_pets_recognition_error'));
      this.recognition = await getPetRecognition().catch(() => this.recognition);
    } finally {
      this.recognitionBusy = false;
    }
  };

  cancelRecognition = async () => {
    const translate = get(t);
    this.recognitionBusy = true;
    try {
      this.recognition = await cancelPetRecognition();
      toastManager.primary(translate('frameleaf_pets_recognition_stopped'));
    } catch (error) {
      handleError(error, translate('frameleaf_pets_recognition_error'));
    } finally {
      this.recognitionBusy = false;
    }
  };

  create = async (petCreateDto: PetCreateDto) => {
    const translate = get(t);
    try {
      const created = await createPet({ petCreateDto });
      this.pets = [...this.pets, created];
      toastManager.primary(translate('frameleaf_pets_created'));
      return true;
    } catch (error) {
      handleError(error, translate('frameleaf_pets_error_create'));
      return false;
    }
  };

  update = async (pet: PetResponseDto, petUpdateDto: PetUpdateDto) => {
    try {
      this.#replace(await updatePet({ id: pet.id, petUpdateDto }));
      eventManager.emit('PetsChange', { by: this });
      return true;
    } catch (error) {
      handleError(error, get(t)('frameleaf_pets_error_update'));
      return false;
    }
  };

  rename = async (pet: PetResponseDto, name: string) => {
    if (name !== pet.name) {
      await this.update(pet, { name });
    }
  };

  /** Hide, show and favorite are one field each: the toast says what happened and can put it back. */
  toggle = async (pet: PetResponseDto, change: { isHidden?: boolean; isFavorite?: boolean }, undoable = true) => {
    if (!(await this.update(pet, change))) {
      return;
    }
    const translate = get(t);
    const values = { name: this.nameOf(pet) };
    const message =
      change.isHidden === undefined
        ? translate(change.isFavorite ? 'frameleaf_people_favorited_status' : 'frameleaf_people_unfavorited_status', {
            values,
          })
        : translate(change.isHidden ? 'frameleaf_people_hidden_status' : 'frameleaf_people_shown_status', { values });
    if (undoable) {
      const previous =
        change.isHidden === undefined ? { isFavorite: !change.isFavorite } : { isHidden: !change.isHidden };
      toastUndo(message, () => void this.toggle(pet, previous, false));
    } else {
      toastManager.primary(message);
    }
  };

  /** Says a pet was merged or deleted, with Undo for the change this request made; `changeId` names it. */
  #sayRemoved(message: string, changeId: string | undefined) {
    if (!changeId) {
      toastManager.primary(message);
      return;
    }
    toastUndo(message, async () => {
      const translate = get(t);
      try {
        await undoPetChange({ id: changeId });
      } catch (error) {
        handleError(error, translate('frameleaf_pets_error_update'));
        return;
      }
      toastManager.primary(translate('frameleaf_pets_undone'));
      eventManager.emit('PetsChange', { photos: true });
    });
  }

  /** Whether the pet was deleted: not when that was cancelled or failed. */
  remove = async (pet: PetResponseDto) => {
    const translate = get(t);
    const confirmed = await confirmFrameleaf({
      title: translate('frameleaf_pets_delete'),
      prompt: translate('frameleaf_pets_delete_prompt', { values: { name: this.nameOf(pet) } }),
      confirmText: translate('frameleaf_pets_delete'),
      danger: true,
    });
    if (!confirmed) {
      return false;
    }
    const changeId = newRequestId();
    try {
      await deletePet({ id: pet.id, changeId });
    } catch (error) {
      handleError(error, translate('frameleaf_pets_error_delete'));
      return false;
    }
    this.pets = this.pets.filter((entry) => entry.id !== pet.id);
    this.#sayRemoved(translate('frameleaf_pets_deleted'), changeId);
    // Deleting an identity takes its proposals with it on the server, so the queue is
    // reloaded rather than filtered client side.
    void this.#refreshAfterChange();
    return true;
  };

  /**
   * The target keeps every durable observation of both pets; the server resolves a photo both pets
   * answered for in favour of the confirmation.
   */
  merge = async (source: PetResponseDto, target: PetResponseDto) => {
    const translate = get(t);
    const changeId = newRequestId();
    try {
      await mergePets({ id: target.id, petMergeDto: { ids: [source.id], changeId } });
    } catch (error) {
      handleError(error, translate('frameleaf_pets_error_merge'));
      return false;
    }
    this.pets = this.pets.filter((entry) => entry.id !== source.id);
    this.#sayRemoved(
      translate('frameleaf_people_merged_status', {
        values: { from: this.nameOf(source), into: this.nameOf(target) },
      }),
      changeId,
    );
    // The dialog closes on the merge itself, not on the lists read again.
    void this.#refreshAfterChange();
    return true;
  };

  /**
   * One review answer, then a toast whose Undo removes the durable decision it left (FL-58). Every
   * answer names the checksum of the photo as it was proposed, so an answer about a replaced
   * original is refused (409) and the queue is reloaded instead.
   */
  async #review(candidate: PetCandidateResponseDto, action: () => Promise<PetObservationResponseDto>, message: string) {
    const translate = get(t);
    this.busyCandidateId = candidate.id;
    try {
      const observation = await action();
      await Promise.all([this.refreshPets(), this.refreshCandidates()]);
      toastPetDecision(message, async () => {
        try {
          await deletePetObservation({ id: observation.id, expectedChecksum: candidate.assetChecksum });
          // The server sends the photo back through recognition; the proposal returns with it.
          this.candidates = [...this.candidates, candidate];
          await this.refreshPets();
          toastManager.primary(translate('frameleaf_pets_undone'));
        } catch (error) {
          handleError(error, translate('frameleaf_pets_error_review'));
        }
      });
    } catch (error) {
      if (isSourceConflict(error)) {
        toastManager.warning(translate('frameleaf_pets_photo_changed'));
        await this.refreshCandidates().catch(() => {});
      } else {
        handleError(error, translate('frameleaf_pets_error_review'));
      }
    } finally {
      this.busyCandidateId = null;
    }
  }

  /** "Yes", or with `petId` "it is this other pet". */
  accept = (candidate: PetCandidateResponseDto, petId?: string) =>
    this.#review(
      candidate,
      () =>
        acceptPetCandidate({
          id: candidate.id,
          petCandidateReviewDto: { ...(petId && { petId }), expectedChecksum: candidate.assetChecksum },
        }),
      get(t)('frameleaf_pets_review_accepted', {
        values: { name: this.nameOf(findPet(this.pets, petId ?? candidate.petId)) },
      }),
    );

  reject = (candidate: PetCandidateResponseDto) =>
    this.#review(
      candidate,
      () =>
        rejectPetCandidate({
          id: candidate.id,
          petCandidateRejectDto: { expectedChecksum: candidate.assetChecksum },
        }),
      get(t)('frameleaf_pets_review_ignored'),
    );
}
