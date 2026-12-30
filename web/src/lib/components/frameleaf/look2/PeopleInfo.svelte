<script lang="ts">
  import { goto } from '$app/navigation';
  import PetHeader from '$lib/components/frameleaf/look2/PetHeader.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import FamilySection from '$lib/components/frameleaf/people/FamilySection.svelte';
  import PersonAbout from '$lib/components/frameleaf/people/PersonAbout.svelte';
  import PersonHero from '$lib/components/frameleaf/people/PersonHero.svelte';
  import PetDecisions from '$lib/components/frameleaf/pets/PetDecisions.svelte';
  import { OpenQueryParam } from '$lib/constants';
  import type { PeopleRow } from '$lib/frameleaf/people-rows';
  import type { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getPerson,
    getPersonStatistics,
    type PersonResponseDto,
    type PersonStatisticsResponseDto,
  } from '@frameleaf/sdk';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  /** Info beside the Advanced table (FL-2486): a person's or pet's whole page in one narrow column. Mount it anew for each. */
  interface Props {
    row: PeopleRow;
    pets: PetsPage;
    onPersonChange: (person: PersonResponseDto) => void;
    onMergedAway: (id: string) => void;
  }
  let { row, pets, onPersonChange, onMergedAway }: Props = $props();

  let person = $state.raw<PersonResponseDto>();
  let statistics = $state.raw<PersonStatisticsResponseDto>();
  let failed = $state(false);
  let askAccount = $state(false);

  // An answer from before the last question, or before a change made here, is old.
  let asked = 0;
  const load = async (id: string) => {
    const mine = ++asked;
    failed = false;
    try {
      const answers = await Promise.all([getPerson({ id }), getPersonStatistics({ id })]);
      if (mine === asked) {
        [person, statistics] = answers;
      }
    } catch (error) {
      if (mine === asked) {
        failed = !person;
        if (person) {
          handleError(error, $t('errors.something_went_wrong'));
        }
      }
    }
  };
  // Read again when the list changed this person: a rename or a new date in the table shows here too.
  const version = $derived(row.person && `${row.id}:${row.person.updatedAt}`);
  $effect(() => {
    if (version) {
      void load(untrack(() => row.id));
    }
  });

  const change = (updated: PersonResponseDto) => {
    asked++;
    person = updated;
    onPersonChange(updated);
  };
</script>

{#if row.pet}
  {@const pet = row.pet}
  <PetHeader {pet} {pets} onMergedAway={(id) => onMergedAway(`pet:${id}`)} />
  <PetDecisions petId={pet.id} species={pet.species} expanded onChanged={() => void pets.refreshPets()} />
{:else if person && statistics}
  <PersonHero
    {person}
    {statistics}
    onPersonChange={change}
    onMergedAway={({ id }) => onMergedAway(id)}
    onFacesChanged={() => void load(row.id)}
    onOpenAsset={(assetId) => void goto(Route.viewAsset({ id: assetId }))}
    onOpenRecognitionGroups={() => void goto(Route.userSettings({ isOpen: OpenQueryParam.SHARING }))}
    onAskAccount={() => (askAccount = true)}
  />
  <PersonAbout {person} onPersonChange={change} bind:askAccount />
  {#if featureFlagsManager.value.videoUnderstanding}
    {#await import('$lib/components/frameleaf/video-understanding/PersonInVideos.svelte') then { default: PersonInVideos }}
      <PersonInVideos {person} />
    {/await}
  {/if}
  <FamilySection {person} />
{:else if failed}
  <InlineError message={$t('frameleaf_state_load_failed_body')} onRetry={() => load(row.id)} />
{:else}
  <ListSkeleton rows={3} />
{/if}
