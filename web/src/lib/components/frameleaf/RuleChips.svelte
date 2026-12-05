<script lang="ts">
  import { formatDate } from '$lib/frameleaf/date-format';
  import { ruleChips, type RuleChip, type RuleDraft } from '$lib/frameleaf/classification-rules';
  import type { PersonResponseDto, TagResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountOutline,
    mdiArchiveArrowDownOutline,
    mdiCalendarRange,
    mdiEyeOutline,
    mdiImageOutline,
    mdiTagOutline,
    mdiVideoOutline,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /** A smart album's rule as chips (FL-60), ported from `RuleChips` in `CollectionHeader.jsx`. */
  interface Props {
    rule: RuleDraft;
    people?: PersonResponseDto[];
    tags?: TagResponseDto[];
  }

  let { rule, people = [], tags = [] }: Props = $props();

  const formatDay = (value: string) =>
    formatDate(
      new Date(`${value}T00:00:00Z`),
      { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' },
      $locale ?? 'default',
    );

  const chips = $derived(
    ruleChips(
      rule,
      {
        people: new Map(people.map((person) => [person.id, person.name])),
        tags: new Map(tags.map((tag) => [tag.id, tag.value])),
      },
      formatDay,
    ),
  );

  const iconFor = (chip: RuleChip) =>
    ({
      person: mdiAccountOutline,
      tag: mdiTagOutline,
      date: mdiCalendarRange,
      media: rule.mediaType === 'video' ? mdiVideoOutline : mdiImageOutline,
      visual: mdiEyeOutline,
      archive: mdiArchiveArrowDownOutline,
    })[chip.icon];
</script>

{#if chips.length > 0}
  <ul class="chips" aria-label={$t('frameleaf_rules_chips_label')}>
    {#each chips as chip (chip.icon)}
      <li>
        <Icon icon={iconFor(chip)} size="15" />
        {$t(chip.key, { values: chip.values })}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 26px;
    padding: var(--fl-space-1) var(--fl-space-3) var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    font-size: var(--fl-font-small);
  }
  li :global(svg) {
    color: var(--fl-muted);
  }
</style>
