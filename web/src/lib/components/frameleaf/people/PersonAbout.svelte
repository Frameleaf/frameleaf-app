<script lang="ts">
  /**
   * The band under the person header (FL-874, FL-941): Categories beside Notes, as `PersonAbout` in the
   * approved prototype's QuickWinsJanMar.jsx. Both are the owner's alone; a partner's person shows
   * neither, and then nothing is drawn. 2.0 has their account here too (FL-2499): "This is…", and sharing with them.
   */
  import PersonAccountLink from '$lib/components/frameleaf/people/PersonAccountLink.svelte';
  import PersonCategories from '$lib/components/frameleaf/people/PersonCategories.svelte';
  import PersonNotes from '$lib/components/frameleaf/people/PersonNotes.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { isUnnamedPerson } from '$lib/frameleaf/people';
  import type { PersonResponseDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  interface Props {
    person: PersonResponseDto;
    onPersonChange?: (person: PersonResponseDto) => void;
    /** "This is…" was chosen in the person's menu. */
    askAccount?: boolean;
  }
  let { person, onPersonChange, askAccount = $bindable(false) }: Props = $props();

  const hasCategories = $derived(person.categoryIds !== undefined);
  const hasNotes = $derived(person.notes !== undefined);
</script>

{#if hasCategories || hasNotes}
  <div class="about" class:both={hasCategories && hasNotes}>
    <PersonCategories {person} {onPersonChange} />
    <PersonNotes {person} {onPersonChange} />
    {#if look.isV2 && onPersonChange && person.linkedUser !== undefined}
      <section class="account">
        <h2>{$t('account')}</h2>
        <PersonAccountLink
          {person}
          name={isUnnamedPerson(person) ? $t('unnamed_person') : person.name}
          {onPersonChange}
          bind:asking={askAccount}
        />
      </section>
    {/if}
  </div>
{/if}

<style>
  /* The prototype's quick-wins.css `.qw-about`; the side gutter is the person header's. */
  .about {
    display: grid;
    gap: var(--fl-space-4);
    max-width: calc(1200px + 2 * (var(--fl-space-2) + var(--fl-page-inline)));
    /* The header's band overlaps the next section by about 12px, so 40px leaves about the prototype's 24px. */
    padding: var(--fl-space-10) calc(var(--fl-space-2) + var(--fl-page-inline)) var(--fl-space-2);
    background: var(--fl-canvas);
  }
  .about.both {
    grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
  }
  /* As the cards beside it. */
  .account {
    grid-column: 1 / -1;
    padding: var(--fl-space-5) var(--fl-space-6);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .account h2 {
    margin: 0;
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  @media (max-width: 700px) {
    .about.both {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
