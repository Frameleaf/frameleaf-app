<script lang="ts">
  import { goto } from '$app/navigation';
  import PetHeader from '$lib/components/frameleaf/look2/PetHeader.svelte';
  import { PetsPage } from '$lib/frameleaf/pets-page.svelte';
  import { Route } from '$lib/route';
  import type { PetResponseDto } from '@frameleaf/sdk';
  import { onDestroy, onMount, type Snippet } from 'svelte';

  /** The header of a pet's own page (FL-2486). */
  let { pet, frame }: { pet: PetResponseDto; frame?: Snippet<[Snippet]> } = $props();

  const pets = new PetsPage();
  onMount(() => void pets.load());
  onDestroy(() => pets.stop());
  const back = Route.people({ show: 'pets' });
</script>

<PetHeader
  {pet}
  {pets}
  backHref={back}
  {frame}
  onMergedAway={(id) => void goto(Route.viewPet({ id }), { replaceState: true })}
  onDeleted={() => void goto(back, { replaceState: true })}
/>
