<script lang="ts">
  import { goto } from '$app/navigation';
  import PersonTabs, { PANEL } from '$lib/components/frameleaf/look2/PersonTabs.svelte';
  import PetHeader from '$lib/components/frameleaf/look2/PetHeader.svelte';
  import { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { Route } from '$lib/route';
  import type { PetResponseDto } from '@frameleaf/sdk';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** The header and tabs of a pet's own page (FL-2486). */
  let { pet, tab = $bindable() }: { pet: PetResponseDto; tab: string } = $props();

  const pets = new PetsPage();
  onMount(() => void pets.load());
  onDestroy(() => pets.stop());
  const back = Route.people({ show: 'pets' });
</script>

<PetHeader
  {pet}
  {pets}
  backHref={back}
  onMergedAway={(id) => void goto(Route.viewPet({ id }), { replaceState: true })}
  onDeleted={() => void goto(back, { replaceState: true })}
/>
<PersonTabs
  tabs={[
    { id: 'photos', label: $t('photos') },
    { id: 'answers', label: $t('frameleaf_pets_tab_answers') },
  ]}
  bind:tab
  panel={tab === 'photos' ? undefined : PANEL}
/>
