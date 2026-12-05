<script lang="ts">
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import PetThumbnail from '$lib/components/frameleaf/pets/PetThumbnail.svelte';
  import {
    confidencePercent,
    findPet,
    groupCandidatesByAsset,
    reviewEmptyState,
    speciesLabelKey,
  } from '$lib/frameleaf/pets';
  import { animalCrop, animalOutline, candidatePlacesAnimal } from '$lib/frameleaf/pet-review-region';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, type PetCandidateResponseDto, type PetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiClose, mdiSwapHorizontal } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * Recognition review (FL-58).
   *
   * Accept, reassign and reject each produce one durable decision on the server; this
   * panel only renders the queue and calls the caller's handlers.
   *
   * The empty state is deliberately two different messages. "Nothing left to review"
   * would be a false claim on a server with no pet recognition model, where nothing can
   * ever be proposed; the server reports which case applies and the panel says so.
   */
  interface Props {
    candidates: PetCandidateResponseDto[];
    pets: PetResponseDto[];
    /** Why it is unavailable is said by `PetRecognitionPanel` above this panel (FL-58). */
    recognitionAvailable: boolean;
    busyCandidateId?: string | null;
    /**
     * Name the recognition model behind each suggestion. For an administrator comparing revisions;
     * it means nothing to anyone else, so it is off unless asked for.
     */
    showModel?: boolean;
    onAccept: (candidate: PetCandidateResponseDto) => void;
    onReassign: (candidate: PetCandidateResponseDto, petId: string) => void;
    onReject: (candidate: PetCandidateResponseDto) => void;
  }

  let {
    candidates,
    pets,
    recognitionAvailable,
    busyCandidateId = null,
    showModel = false,
    onAccept,
    onReassign,
    onReject,
  }: Props = $props();

  const groups = $derived(groupCandidatesByAsset(candidates));
  const emptyState = $derived(reviewEmptyState({ candidateCount: candidates.length, recognitionAvailable }));

  let reassigning = $state<string | null>(null);
  let reassignTarget = $state('');

  /**
   * FL-1880: the photo an animal was found on. The region is in the pixels of the unedited preview,
   * so that is the picture the outline and the crop are drawn from.
   */
  const sourceUrl = (assetId: string) =>
    seen.has(assetId)
      ? `url("${getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Preview, edited: false })}")`
      : undefined;

  /** A preview is a large file and a review can hold a hundred photos: fetch each as it nears the screen. */
  let seen = $state(new Set<string>());
  const whenNear = (node: HTMLElement, assetId: string) => {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          seen = new Set(seen).add(assetId);
          observer.disconnect();
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  };

  const petName = (id: string) => findPet(pets, id)?.name || $t('frameleaf_pets_unnamed');

  const startReassign = (candidate: PetCandidateResponseDto) => {
    reassigning = candidate.id;
    reassignTarget = '';
  };

  const confirmReassign = (candidate: PetCandidateResponseDto) => {
    if (!reassignTarget) {
      return;
    }
    onReassign(candidate, reassignTarget);
    reassigning = null;
  };
</script>

<section class="review" aria-labelledby="pet-review-heading">
  <header>
    <h2 id="pet-review-heading">{$t('frameleaf_pets_review_title')}</h2>
    {#if candidates.length > 0}
      <p class="count">{$t('frameleaf_pets_review_count', { values: { count: candidates.length } })}</p>
    {/if}
  </header>

  {#if emptyState !== 'none'}
    <EmptyRow
      title={emptyState === 'unavailable'
        ? $t('frameleaf_pets_review_unavailable')
        : $t('frameleaf_pets_review_all_done')}
    />
  {:else}
    <ul class="groups">
      {#each groups as group (group.assetId)}
        {@const placed = group.candidates.filter((candidate) => candidatePlacesAnimal(candidate))}
        <li class="group" use:whenNear={group.assetId}>
          {#if placed.length > 0}
            <span
              class="source"
              aria-hidden="true"
              style:background-image={sourceUrl(group.assetId)}
              style:aspect-ratio="{placed[0].imageWidth} / {placed[0].imageHeight}"
            >
              {#each placed as candidate (candidate.id)}
                {@const outline = animalOutline(candidate)}
                <i
                  style:left={outline.left}
                  style:top={outline.top}
                  style:width={outline.width}
                  style:height={outline.height}
                ></i>
              {/each}
            </span>
          {:else}
            <PetThumbnail assetId={group.assetId} size={112} alt="" />
          {/if}
          <ul class="proposals">
            {#each group.candidates as candidate (candidate.id)}
              <li class="proposal">
                {#if candidatePlacesAnimal(candidate)}
                  {@const crop = animalCrop(candidate, 64, candidate.detectedSpecies)}
                  <span
                    class="crop"
                    aria-hidden="true"
                    style:background-image={sourceUrl(candidate.assetId)}
                    style:background-size={crop.backgroundSize}
                    style:background-position={crop.backgroundPosition}
                  ></span>
                {/if}
                <div class="proposal-text">
                  <p class="headline">
                    {$t('frameleaf_pets_review_question', { values: { name: petName(candidate.petId) } })}
                  </p>
                  <p class="evidence">
                    <span>
                      {$t('frameleaf_pets_review_confidence', {
                        values: { percent: confidencePercent(candidate.score) },
                      })}
                    </span>
                    {#if showModel}
                      <span aria-hidden="true">&middot;</span>
                      <!-- For an administrator: a proposal is only as good as the revision that
                           made it, and that revision can change. -->
                      <span>
                        {$t('frameleaf_pets_review_model', {
                          values: { model: candidate.modelName, revision: candidate.modelRevision },
                        })}
                      </span>
                    {/if}
                    {#if candidate.detectedSpecies}
                      <span aria-hidden="true">&middot;</span>
                      <span>
                        {$t('frameleaf_pets_review_detected_species', {
                          values: { species: candidate.detectedSpecies },
                        })}
                      </span>
                    {/if}
                  </p>
                </div>

                {#if reassigning === candidate.id}
                  <div class="reassign">
                    <label for="reassign-{candidate.id}">{$t('frameleaf_pets_review_reassign_label')}</label>
                    <select id="reassign-{candidate.id}" bind:value={reassignTarget}>
                      <option value="">{$t('frameleaf_pets_review_reassign_placeholder')}</option>
                      {#each pets as option (option.id)}
                        <option value={option.id}>
                          {option.name || $t('frameleaf_pets_unnamed')} &middot; {$t(speciesLabelKey(option.species))}
                        </option>
                      {/each}
                    </select>
                    <FrameleafButton
                      variant="primary"
                      disabled={!reassignTarget || busyCandidateId === candidate.id}
                      onclick={() => confirmReassign(candidate)}
                    >
                      {$t('frameleaf_pets_review_reassign_confirm')}
                    </FrameleafButton>
                    <FrameleafButton variant="quiet" onclick={() => (reassigning = null)}>
                      {$t('cancel')}
                    </FrameleafButton>
                  </div>
                {:else}
                  <div class="actions">
                    <FrameleafButton
                      variant="primary"
                      disabled={busyCandidateId === candidate.id}
                      onclick={() => onAccept(candidate)}
                    >
                      <Icon icon={mdiCheck} size="16" />
                      {$t('frameleaf_pets_review_accept')}
                    </FrameleafButton>
                    <FrameleafButton
                      disabled={busyCandidateId === candidate.id || pets.length < 2}
                      onclick={() => startReassign(candidate)}
                    >
                      <Icon icon={mdiSwapHorizontal} size="16" />
                      {$t('frameleaf_pets_review_reassign')}
                    </FrameleafButton>
                    <FrameleafButton
                      variant="quiet"
                      disabled={busyCandidateId === candidate.id}
                      onclick={() => onReject(candidate)}
                    >
                      <Icon icon={mdiClose} size="16" />
                      {$t('frameleaf_pets_review_reject')}
                    </FrameleafButton>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .review {
    padding: 1rem;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  header {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }
  h2 {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
    color: var(--fl-text);
  }
  .count,
  .evidence {
    margin: 0;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .groups,
  .proposals {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0;
    margin: 0;
    list-style: none;
  }
  .group {
    display: flex;
    gap: 1rem;
    align-items: center;
    padding: 0.75rem;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
  }
  .proposals {
    flex: 1;
    min-width: 0;
  }
  .proposal {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 1rem;
    align-items: center;
  }
  .proposal-text {
    flex: 1;
    min-width: 7.5rem;
  }
  /* The photo the animals were found on, each one outlined. */
  .source {
    position: relative;
    flex: none;
    width: 9rem;
    overflow: hidden;
    background-size: 100% 100%;
    border-radius: 0.5rem;
  }
  .source i {
    position: absolute;
    border: 2px solid var(--fl-viewer-text);
    border-radius: 0.375rem;
    box-shadow: 0 0 0 1px rgb(0 0 0 / 45%);
  }
  /* One animal on its own, cut from that photo. */
  .crop {
    flex: none;
    width: 64px;
    height: 64px;
    background-color: var(--fl-raised);
    background-repeat: no-repeat;
    border-radius: 18%;
  }
  .headline {
    margin: 0;
    color: var(--fl-text);
  }
  .evidence {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
  }
  .actions,
  .reassign {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .reassign label {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .reassign select {
    padding: 0.375rem 0.5rem;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }

  @media (max-width: 48rem) {
    .group {
      flex-direction: column;
      align-items: stretch;
    }
    .source {
      width: 100%;
    }
    /* Three answers side by side on a phone: the words fit, the icons do not. */
    .actions {
      flex-basis: 100%;
    }
    .actions :global(button) {
      flex: 1;
      min-height: 44px;
    }
    .actions :global(svg) {
      display: none;
    }
  }
</style>
