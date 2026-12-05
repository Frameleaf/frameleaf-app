<script lang="ts">
  /**
   * The band under the person header (FL-874, FL-941): Categories beside Notes, as `PersonAbout` in the
   * approved prototype's QuickWinsJanMar.jsx. Both are the owner's alone; a partner's person shows
   * neither, and then nothing is drawn.
   */
  import PersonCategories from '$lib/components/frameleaf/people/PersonCategories.svelte';
  import PersonNotes from '$lib/components/frameleaf/people/PersonNotes.svelte';
  import type { PersonResponseDto } from '@frameleaf/sdk';

  interface Props {
    person: PersonResponseDto;
    onPersonChange?: (person: PersonResponseDto) => void;
  }
  let { person, onPersonChange }: Props = $props();

  const hasCategories = $derived(person.categoryIds !== undefined);
  const hasNotes = $derived(person.notes !== undefined);
</script>

{#if hasCategories || hasNotes}
  <div class="about" class:both={hasCategories && hasNotes}>
    <PersonCategories {person} {onPersonChange} />
    <PersonNotes {person} {onPersonChange} />
  </div>
{/if}

<style>
  /* The prototype's quick-wins.css `.qw-about`; the side gutter is the person header's. */
  .about {
    display: grid;
    gap: var(--fl-space-4);
    max-width: calc(1200px + 2 * (var(--fl-space-2) + var(--fl-page-inline)));
    /* The header's band overlaps the next section by about 12px, so 36px leaves the prototype's 24px. */
    padding: calc(var(--fl-space-8) + var(--fl-space-1)) calc(var(--fl-space-2) + var(--fl-page-inline))
      var(--fl-space-2);
    background: var(--fl-canvas);
  }
  .about.both {
    grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
  }
  @media (max-width: 700px) {
    .about.both {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
