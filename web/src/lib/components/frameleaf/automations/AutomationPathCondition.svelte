<script lang="ts">
  /**
   * Condition editor for one branch path inside an Advanced automation block (FL-1975).
   * Reuses the same `WorkflowSourceDto` filter panel, chips and rolling-date controls as the top-level
   * "Which photos" card.
   */
  import Chip from '$lib/components/frameleaf/Chip.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import WorkflowAutomation from '$lib/components/frameleaf/WorkflowAutomation.svelte';
  import { activeFilterFields, emptyDiscoveryQuery, ENRICHMENT_FIELD } from '$lib/components/discovery/query';
  import '$lib/frameleaf/automations.css';
  import { resolveEntityName } from '$lib/frameleaf/filter-entity-names';
  import {
    entityNameKey,
    FILTER_ENTITY_FALLBACK_KEYS,
    FILTER_ENTITY_FIELDS,
    filterEntityIds,
  } from '$lib/frameleaf/search-chips';
  import { describeFilterChips } from '$lib/frameleaf/search-filter-chips';
  import { cloneJson, emptyDraft, isWorkflowSourceShape, type WorkflowDraft } from '$lib/frameleaf/workflows';
  import { Field, type WorkflowSourceDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiPlus } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    source,
    timezone,
    loadFailed = false,
    retrying = false,
    onRetry,
    onChange,
  }: {
    source: WorkflowSourceDto;
    timezone: string | null;
    loadFailed?: boolean;
    retrying?: boolean;
    onRetry?: () => void;
    onChange: (source: WorkflowSourceDto) => void;
  } = $props();

  let editing = $state(false);
  let entityNames = $state<Record<string, string | null>>({});

  const query = $derived({
    ...emptyDiscoveryQuery(),
    filter: source.filter ?? {},
    imageEnrichment: source.imageEnrichment,
  });
  const fields = $derived(activeFilterFields(query));
  const chips = $derived(
    describeFilterChips($t, query, {
      locale: $locale ?? undefined,
      nameFor: (field, id) => {
        const kind = FILTER_ENTITY_FIELDS[field];
        const key = entityNameKey(field, id);
        if (!kind || !Object.hasOwn(entityNames, key)) {
          return kind ? '…' : undefined;
        }
        return entityNames[key] ?? $t(FILTER_ENTITY_FALLBACK_KEYS[kind]);
      },
    }),
  );
  const sourceValid = $derived(isWorkflowSourceShape(source));
  const rolling = $derived(
    Array.isArray(source.rollingDates) ? source.rollingDates.find((period) => period.field === 'takenAt') : undefined,
  );
  const semantic = $derived(source.semantic);

  /** Adapter draft so `WorkflowAutomation` (`part="filters"`) edits this path's `source` directly. */
  const filterDraft = $derived<WorkflowDraft>({ ...emptyDraft(), source });

  $effect(() => {
    const groups = filterEntityIds(source.filter);
    let cancelled = false;
    void Promise.all(
      groups.flatMap(({ field, kind, ids }) =>
        ids.map(async (id) => [entityNameKey(field, id), await resolveEntityName(kind, id)] as const),
      ),
    )
      .then((entries) => {
        if (!cancelled && entries.length > 0) {
          entityNames = { ...entityNames, ...Object.fromEntries(entries) };
        }
      })
      .catch(() => {});
    return () => (cancelled = true);
  });

  const removeField = (field: string) => {
    const next = cloneJson(source);
    if (field === ENRICHMENT_FIELD) {
      delete next.imageEnrichment;
    } else {
      delete (next.filter as Record<string, unknown>)[field];
    }
    onChange(next);
  };

  const removeSource = (key: 'rollingDates' | 'semantic') => {
    const next = cloneJson(source);
    if (key === 'semantic') {
      delete next.semantic;
    } else {
      next.rollingDates = Array.isArray(next.rollingDates)
        ? next.rollingDates.filter((period) => period.field !== 'takenAt')
        : [];
    }
    onChange(next);
  };

  const setRolling = (days?: number) => {
    const next = cloneJson(source);
    next.rollingDates = Array.isArray(next.rollingDates)
      ? next.rollingDates.filter((period) => period.field !== 'takenAt')
      : [];
    if (days !== undefined) {
      delete (next.filter as Record<string, unknown>).takenAt;
      next.rollingDates.push({ field: Field.TakenAt, days });
    }
    onChange(next);
  };
</script>

<div class="path-condition">
  <div class="au-row">
    {#each chips.filter((chip) => fields.includes(chip.field)) as chip (chip.field)}
      <Chip
        label={chip.label}
        removeLabel={$t('automation_remove_condition', { values: { name: chip.label } })}
        onRemove={() => removeField(chip.field)}
      />
    {/each}
    {#if rolling}
      {@const label = $t('automation_taken_last_days', { values: { days: rolling.days } })}
      <Chip
        {label}
        removeLabel={$t('automation_remove_condition', { values: { name: label } })}
        onRemove={() => removeSource('rollingDates')}
      />
    {/if}
    {#if semantic}
      {@const label = semantic.query
        ? $t('automation_matches_words', { values: { words: semantic.query } })
        : $t('frameleaf_workflows.similar_photo')}
      <Chip
        {label}
        removeLabel={$t('automation_remove_condition', { values: { name: label } })}
        onRemove={() => removeSource('semantic')}
      />
    {/if}
    {#if !sourceValid}
      <p class="au-problem">{$t('automation_problem_path_source')}</p>
    {:else if fields.length === 0 && !rolling && !semantic}
      <Chip label={$t('automation_every_photo')} />
    {/if}
  </div>

  {#if timezone}
    <button type="button" class="fl-control au-link" aria-pressed={editing} onclick={() => (editing = !editing)}>
      <Icon icon={mdiPlus} size="16" aria-hidden />
      {$t('automation_add_condition')}
    </button>
    {#if editing}
      <WorkflowAutomation
        draft={filterDraft}
        {timezone}
        part="filters"
        onChange={(next) => onChange(next.source ?? { filter: {} })}
      />
      <div class="au-row au-rolling">
        <label class="au-row">
          <input
            type="checkbox"
            checked={!!rolling}
            onchange={(event) => setRolling(event.currentTarget.checked ? 30 : undefined)}
          />
          {$t('automation_rolling_capture')}
        </label>
        {#if rolling}
          <input
            type="number"
            class="au-days"
            min="1"
            max="36500"
            aria-label={$t('automation_rolling_days')}
            value={rolling.days}
            onchange={(event) => {
              const days = Math.trunc(Number(event.currentTarget.value));
              const clamped = Math.min(36_500, Math.max(1, Number.isFinite(days) && days > 0 ? days : 30));
              event.currentTarget.value = String(clamped);
              setRolling(clamped);
            }}
          />
          <span class="au-muted">{$t('automation_rolling_unit')}</span>
        {/if}
      </div>
    {/if}
  {:else if loadFailed}
    <InlineError compact message={$t('automation_settings_failed')} {onRetry} {retrying} />
  {/if}
</div>

<style>
  .path-condition {
    display: grid;
    gap: var(--fl-space-2);
  }
</style>
