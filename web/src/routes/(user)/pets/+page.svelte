<script lang="ts">
  /**
   * Frameleaf Pets (FL-58).
   *
   * The grid mirrors the People grid on the Frameleaf primitives, and the review panel
   * below it turns recognition proposals into durable decisions. The split the server
   * enforces is visible here: renaming, hiding, favoriting, merging and deleting act on
   * the identity, while accept, reassign and reject act on a proposal and leave one
   * durable record behind.
   *
   * Every mutation goes through the real `@frameleaf/sdk` pet services. Nothing on this page
   * is a fixture, and the empty review state says which of the two empty cases applies.
   *
   * The header and controls are the People page's: title and summary, search, sort, the Show hidden
   * switch, the merge dialog with
   * both photos, and the Frameleaf confirmation for delete. Suggestions sit above the grid while
   * there is something to review. Hide and favorite say what happened in a toast with Undo.
   */
  import { goto } from '$app/navigation';
  import FrameleafButton from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import { listEnter, listFlip, listLeave } from '$lib/components/frameleaf/people/list-motion';
  import PetCard from '$lib/components/frameleaf/pets/PetCard.svelte';
  import PetDialogs from '$lib/components/frameleaf/pets/PetDialogs.svelte';
  import PetRecognitionPanel from '$lib/components/frameleaf/pets/PetRecognitionPanel.svelte';
  import PetReviewPanel from '$lib/components/frameleaf/pets/PetReviewPanel.svelte';
  import WildlifeChips from '$lib/components/frameleaf/wildlife/WildlifeChips.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { filterPetsByName, petsSummary, sortPets } from '$lib/frameleaf/pets';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountMultipleOutline, mdiEyeOffOutline, mdiEyeOutline, mdiPawOutline, mdiPlus } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  const page = untrack(() => new PetsPage(data.pets, data.candidates));
  onDestroy(() => page.stop());

  let search = $state('');
  let sort = $state<'name' | 'count'>('name');
  let showHidden = $state(false);
  let editingId = $state<string | null>(null);

  // Frameleaf 2.0 has pets on the People and Pets page; somebody who turns it on here is taken there.
  $effect(() => {
    if (look.isV2) {
      void goto(Route.people({ show: 'pets' }), { replaceState: true });
    }
  });

  const named = $derived(sortPets(filterPetsByName(page.pets, search)).filter((pet) => showHidden || !pet.isHidden));
  // DISCOVERY-P8: the People summary line, for pets: how many, their confirmed photos, and how many are hidden.
  const summary = $derived(petsSummary(page.pets, showHidden, $t));
  // DISCOVERY-P7: with recognition off and nothing proposed, the Recognition notice says it all; no empty Suggestions card.
  const showReview = $derived(page.recognitionAvailable || page.candidates.length > 0);
  // "Photo count" keeps the name order between pets with the same number of photos.
  const visible = $derived(sort === 'count' ? [...named].sort((a, b) => b.assetCount - a.assetCount) : named);
</script>

<UserPageLayout scrollbar={true}>
  <section class="pets">
    <!-- People's one-row header (DISCOVERY-P1): title and summary, the controls on the same row, a hairline below. -->
    <header class="pets-header">
      <div class="pets-heading">
        <h1 class="fl-type-display">{data.meta.title}</h1>
        <p class="pets-summary">{summary}</p>
      </div>
      <div class="toolbar">
        <input
          type="search"
          bind:value={search}
          placeholder={$t('frameleaf_pets_search_placeholder')}
          aria-label={$t('frameleaf_pets_search_placeholder')}
        />
        <select aria-label={$t('frameleaf_pets_sort')} bind:value={sort}>
          <option value="name">{$t('name')}</option>
          <option value="count">{$t('frameleaf_people_sort_count')}</option>
        </select>
        <!-- Always offered, as on People (DISCOVERY-P3). -->
        <FrameleafButton pressed={showHidden} onclick={() => (showHidden = !showHidden)}>
          <Icon icon={showHidden ? mdiEyeOutline : mdiEyeOffOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {showHidden ? $t('frameleaf_people_hide_hidden') : $t('frameleaf_people_show_hidden')}
        </FrameleafButton>
        <FrameleafButton variant="primary" onclick={() => page.ask({ type: 'create' })}>
          <Icon icon={mdiPlus} size={ICON_SIZE.md} aria-hidden="true" />
          {$t('frameleaf_pets_create')}
        </FrameleafButton>
        <!-- FL-1960 (C20): People is one click from here, as Pets is from People. -->
        <FrameleafButton onclick={() => goto(Route.people())}>
          <Icon icon={mdiAccountMultipleOutline} size={ICON_SIZE.lg} aria-hidden="true" />
          {$t('people')}
        </FrameleafButton>
      </div>
    </header>

    <!-- FL-1002: birds and wildlife sit at the top of Pets as chips, while the setting is on. -->
    <WildlifeChips placement="pets" />

    <!-- Suggestions come first while there is something to review, as on People. -->
    {#if page.candidates.length > 0}
      {@render review()}
    {/if}

    {#if visible.length === 0}
      <!-- FL-1457 (FL-1412 M13): the one empty-page pattern. -->
      <EmptyState
        icon={mdiPawOutline}
        message={$t(
          page.pets.length === 0
            ? 'frameleaf_pets_empty'
            : search.trim()
              ? 'frameleaf_pets_no_matches'
              : 'frameleaf_pets_all_hidden',
        )}
      />
    {:else}
      <ul class="grid">
        {#each visible as pet (pet.id)}
          <li
            animate:listFlip={{ count: visible.length }}
            in:listEnter={{ count: visible.length }}
            out:listLeave={{ count: visible.length }}
          >
            <PetCard
              {pet}
              editing={editingId === pet.id}
              onOpen={() => void goto(Route.viewPet({ id: pet.id }))}
              onStartRename={() => (editingId = pet.id)}
              onCommitRename={(name) => {
                editingId = null;
                void page.rename(pet, name);
              }}
              onCancelRename={() => (editingId = null)}
              onToggleFavorite={() => void page.toggle(pet, { isFavorite: !pet.isFavorite })}
              onToggleHide={() => void page.toggle(pet, { isHidden: !pet.isHidden })}
              onMerge={() => page.ask({ type: 'merge', pet })}
              onEditDetails={() => page.ask({ type: 'details', pet })}
              onDelete={() => void page.remove(pet)}
            />
          </li>
        {/each}
      </ul>
    {/if}

    {#if page.recognition}
      <PetRecognitionPanel
        recognition={page.recognition}
        isAdmin={authManager.user.isAdmin}
        busy={page.recognitionBusy}
        onStart={() => void page.startRecognition()}
        onCancel={() => void page.cancelRecognition()}
      />
    {/if}

    {#if page.candidates.length === 0 && showReview}
      {@render review()}
    {/if}
  </section>
</UserPageLayout>

{#snippet review()}
  <PetReviewPanel
    candidates={page.candidates}
    pets={page.pets}
    recognitionAvailable={page.recognitionAvailable}
    busyCandidateId={page.busyCandidateId}
    showModel={authManager.user.isAdmin}
    onAccept={(candidate) => void page.accept(candidate)}
    onReassign={(candidate, petId) => void page.accept(candidate, petId)}
    onReject={(candidate) => void page.reject(candidate)}
  />
{/snippet}

<PetDialogs {page} />

<style>
  .pets {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    /* The one page gutter: the page area's 8px + --fl-page-inline = 24px desktop, 16px phone. */
    padding: var(--fl-space-4) var(--fl-page-inline);
  }
  /* As People's `.pl-header` (styles.css `.people-header`): one row, a hairline below. */
  .pets-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3) var(--fl-space-5);
    /* With the page's 24px, the prototype's 32px above the title. */
    padding: var(--fl-space-2) 0 var(--fl-space-6);
    /* With the page's 16px gap, 24px from the hairline to what follows. */
    margin-bottom: var(--fl-space-2);
    border-bottom: 1px solid var(--fl-border);
  }
  .pets-heading {
    min-width: 0;
  }
  h1 {
    margin: 0;
    color: var(--fl-text);
  }
  .pets-summary {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    /* One subtitle size under every discovery page title (the prototype's 13px). */
    font-size: var(--fl-font-callout);
    line-height: 1.6;
  }
  @media (max-width: 700px) {
    .pets-header {
      padding: 0 0 var(--fl-space-4);
      margin-bottom: 0;
    }
    /* The size Tags and Places step down to on phones. */
    h1 {
      font-size: var(--fl-font-title);
    }
    .toolbar {
      width: 100%;
    }
  }
  /* As People's `.pl-toolbar`: a capped search field, the sort and the buttons beside it. */
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3) var(--fl-space-2);
    align-items: center;
  }
  .toolbar input[type='search'] {
    flex: 1;
    min-width: 12rem;
    max-width: 24rem;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font: var(--fl-type-body);
  }
  .toolbar input[type='search']::placeholder {
    color: var(--fl-muted);
  }
  @media (max-width: 700px) {
    .toolbar input[type='search'] {
      flex: 1 1 100%;
      max-width: none;
    }
  }
  .toolbar select {
    font: var(--fl-type-body);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    gap: 0.5rem;
    padding: 0;
    margin: 0;
    list-style: none;
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .pets {
    padding-top: 0;
  }
  .pets-header {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
</style>
