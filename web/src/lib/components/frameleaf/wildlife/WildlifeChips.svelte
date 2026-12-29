<script lang="ts">
  /**
   * Wildlife as search chips (FL-1002, prototype `TidySpecies.jsx` `WildlifeChips`): the groups first
   * with their counts (Mammals 54, Birds 29), then each kind found with its count. Each chip opens the
   * photos with that name or in that group. Explore shows it after "Things in your photos" as
   * "Wildlife"; Pets shows it at the top as "Birds and wildlife".
   *
   * Nothing is drawn while "Name birds and wildlife" is off or nothing has been named yet: the server
   * answers with an empty summary then.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { wildlifeGroupLabel } from '$lib/frameleaf/wildlife';
  import { Route } from '$lib/route';
  import { getWildlifeSummary, type WildlifeSummaryDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiBird } from '@mdi/js';
  import { onMount } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  type Props = {
    /** Where it sits: Explore's sections, or the top of Pets. */
    placement?: 'explore' | 'pets';
  };

  let { placement = 'explore' }: Props = $props();

  let summary = $state<WildlifeSummaryDto | null>(null);

  onMount(() => {
    void (async () => {
      try {
        summary = (await getWildlifeSummary()) ?? null;
      } catch {
        // without a summary the block stays away; the rest of the page is unaffected
      }
    })();
  });

  const species = $derived(summary?.species ?? []);
  const groups = $derived(summary?.groups ?? []);
  const total = $derived(species.reduce((sum, item) => sum + item.count, 0));
  const title = $derived(placement === 'pets' ? $t('wildlife_chips_title_pets') : $t('wildlife_chips_title'));
  const headingId = $props.id();
  const count = (value: number) => value.toLocaleString($locale ?? undefined);
</script>

{#if species.length > 0}
  <section
    class="wild-chips-block"
    class:is-pets={placement === 'pets'}
    aria-labelledby={headingId}
    data-testid="wildlife-chips"
  >
    <h2 id={headingId}>
      <Icon icon={mdiBird} size="18" aria-hidden />
      <span>{$headingName(title)}</span>
      <small>{$t('wildlife_photo_count', { values: { count: total } })}</small>
    </h2>
    <div class="wild-chips">
      {#each groups as item (item.group)}
        <a href={Route.wildlife({ group: item.group })}>
          {wildlifeGroupLabel(item.group, (key) => $t(key))}
          <small>{count(item.count)}</small>
        </a>
      {/each}
      {#each species as item (item.name)}
        <a href={Route.wildlife({ name: item.name })}>
          {item.name}
          <small>{count(item.count)}</small>
        </a>
      {/each}
    </div>
  </section>
{/if}

<style>
  /* tidy.css `.tdy-chips-block`: a heading with the photo count, then the chips that wrap. */
  .wild-chips-block {
    display: grid;
    gap: var(--fl-space-4);
    min-width: 0;
    margin: 0 0 var(--fl-space-8);
    color: var(--fl-text);
  }
  .wild-chips-block.is-pets {
    margin: var(--fl-space-2) 0 var(--fl-space-4);
  }
  h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    font-size: 15px;
    font-weight: 580;
  }
  h2 small {
    color: var(--fl-muted);
    font-size: 12px;
    font-weight: 400;
  }
  .wild-chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2) var(--fl-space-3);
  }
  .wild-chips a {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 36px;
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-panel);
    color: var(--fl-text);
    font-size: 13px;
    text-decoration: none;
  }
  .wild-chips a:hover {
    border-color: var(--fl-accent);
  }
  .wild-chips a:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .wild-chips small {
    color: var(--fl-muted);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  @media (pointer: coarse) {
    .wild-chips a {
      min-height: var(--fl-control-height-touch);
    }
  }
</style>
