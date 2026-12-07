<script lang="ts">
  /**
   * The "Which photos" and "Only if" cards of the Automations editor (FL-1969, prototype Automations.jsx
   * `CardBuilder`). Both read the one search filter of the draft as chips; a field listed in the draft's
   * "Only if" marker shows under Only if, every other field under Which photos. Old-style filter steps
   * show under Which photos by their title. Renders two list items for the editor's card list.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Chip from '$lib/components/frameleaf/Chip.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowAutomation from '$lib/components/frameleaf/WorkflowAutomation.svelte';
  import WorkflowParameter from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import { activeFilterFields, emptyDiscoveryQuery, ENRICHMENT_FIELD } from '$lib/components/discovery/query';
  import { automationParts, onlyIfKeys, withOnlyIfChange, type AutomationPart } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import { resolveEntityName } from '$lib/frameleaf/filter-entity-names';
  import {
    entityNameKey,
    FILTER_ENTITY_FALLBACK_KEYS,
    FILTER_ENTITY_FIELDS,
    filterEntityIds,
  } from '$lib/frameleaf/search-chips';
  import { describeFilterChips } from '$lib/frameleaf/search-filters';
  import {
    cloneJson,
    findMethod,
    methodSchema,
    type WorkflowDraft,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import { Field, type PluginMethodResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCompare, mdiFilterOutline, mdiPlus } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  let {
    draft,
    methods,
    problems,
    timezone,
    loadFailed = false,
    retrying = false,
    smartSearch = true,
    onRetry,
    onChange,
  }: {
    draft: WorkflowDraft;
    methods: PluginMethodResponseDto[];
    problems: WorkflowProblem[];
    /** The server's time zone once the automation settings have loaded; until then nothing can be added. */
    timezone: string | null;
    /** The automation settings could not be loaded; adding a condition waits for Try again. */
    loadFailed?: boolean;
    retrying?: boolean;
    /** FL-1970: whether the server can match photos by what they show (smart search is on). */
    smartSearch?: boolean;
    onRetry?: () => void;
    onChange: (draft: WorkflowDraft) => void;
  } = $props();

  const uid = $props.id();
  /** The card whose filter panel is open; a condition added there joins that card. */
  let editing = $state<'which' | 'onlyIf' | null>(null);
  let settingsOpen = $state<number | null>(null);
  let entityNames = $state<Record<string, string | null>>({});

  const queryOf = (value: WorkflowDraft) => ({
    ...emptyDiscoveryQuery(),
    filter: value.source?.filter ?? {},
    imageEnrichment: value.source?.imageEnrichment,
  });
  const conditions = $derived(automationParts(draft, methods).conditions);
  const onlyIf = $derived(onlyIfKeys(draft));
  const whichFields = $derived(activeFilterFields(queryOf(draft)).filter((field) => !onlyIf.includes(field)));
  const chips = $derived(
    describeFilterChips($t, queryOf(draft), {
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
  const rolling = $derived(draft.source?.rollingDates?.find((period) => period.field === 'takenAt'));
  const semantic = $derived(draft.source?.semantic);
  /** FL-1970: a "looks like" condition on a photo just added waits until Frameleaf has looked at the photo. */
  const runsWhenAdded = $derived(['AssetCreate', 'AssetMetadataExtraction'].includes(draft.trigger));

  /**
   * FL-1970: "Looks like…": the words are the condition. A new one gets the usual closeness, an edited one
   * keeps its own; clearing the words removes it. A similar-photo condition stays until it is removed or
   * words replace it. The words reach the draft after a pause in typing, so the preview is not asked at
   * every key.
   */
  const LOOKS_LIKE_MAX = 200;
  const LOOKS_LIKE_DISTANCE = 0.4;
  const LOOKS_LIKE_PAUSE_MS = 300;
  // svelte-ignore state_referenced_locally
  let looksLike = $state(draft.source?.semantic?.query ?? '');
  let looksLikeTimer: ReturnType<typeof setTimeout> | undefined;
  const applyLooksLike = () => {
    clearTimeout(looksLikeTimer);
    looksLikeTimer = undefined;
    const query = looksLike.trim().slice(0, LOOKS_LIKE_MAX);
    const current = draft.source?.semantic;
    if (query === (current?.query ?? '') || (!query && !current?.query)) {
      return;
    }
    const source = cloneJson(draft.source ?? { filter: {} });
    if (query) {
      source.semantic = {
        query,
        maxDistance: current?.query ? current.maxDistance : LOOKS_LIKE_DISTANCE,
      };
    } else {
      delete source.semantic;
    }
    onChange({ ...draft, source });
  };
  const typeLooksLike = (value: string) => {
    looksLike = value;
    clearTimeout(looksLikeTimer);
    looksLikeTimer = setTimeout(applyLooksLike, LOOKS_LIKE_PAUSE_MS);
  };
  // the field follows a change made elsewhere (the chip removed, another draft); typing is not undone
  $effect(() => {
    const query = semantic?.query ?? '';
    if (looksLikeTimer === undefined && untrack(() => looksLike.trim()) !== query) {
      looksLike = query;
    }
  });
  onDestroy(() => clearTimeout(looksLikeTimer));

  // a person, album or tag condition is named, never shown by its id
  $effect(() => {
    const groups = filterEntityIds(draft.source?.filter);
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

  /** A change to the search conditions keeps the "Only if" marker in step with the fields that are left. */
  const changeConditions = (next: WorkflowDraft) =>
    onChange(
      withOnlyIfChange(
        next,
        activeFilterFields(queryOf(draft)),
        activeFilterFields(queryOf(next)),
        editing === 'onlyIf',
      ),
    );

  const removeField = (field: string) => {
    const source = cloneJson(draft.source ?? { filter: {} });
    if (field === ENRICHMENT_FIELD) {
      delete source.imageEnrichment;
    } else {
      delete (source.filter as Record<string, unknown>)[field];
    }
    changeConditions({ ...draft, source });
  };

  const removeSource = (key: 'rollingDates' | 'semantic') => {
    const source = cloneJson(draft.source ?? { filter: {} });
    if (key === 'semantic') {
      delete source.semantic;
    } else {
      source.rollingDates = source.rollingDates?.filter((period) => period.field !== 'takenAt');
    }
    onChange({ ...draft, source });
  };

  /** "Only photos taken in the last N days": it replaces a fixed taken-on filter, as the old designer did. */
  const setRolling = (days?: number) => {
    const source = cloneJson(draft.source ?? { filter: {} });
    source.rollingDates = (source.rollingDates ?? []).filter((period) => period.field !== 'takenAt');
    if (days !== undefined) {
      delete (source.filter as Record<string, unknown>).takenAt;
      source.rollingDates.push({ field: Field.TakenAt, days });
    }
    changeConditions({ ...draft, source });
  };

  /** A filter step can be turned off and on again; it is kept, with its settings, while it is off. */
  const setStepEnabled = (index: number, enabled: boolean) =>
    onChange({ ...draft, steps: draft.steps.map((other, i) => (i === index ? { ...other, enabled } : other)) });

  const removeStep = (index: number) => {
    settingsOpen = null;
    onChange({ ...draft, steps: draft.steps.filter((_, other) => other !== index) });
  };
</script>

{#snippet conditionChips(fields: string[])}
  {#each chips.filter((chip) => fields.includes(chip.field)) as chip (chip.field)}
    <Chip
      label={chip.label}
      removeLabel={$t('automation_remove_condition', { values: { name: chip.label } })}
      onRemove={() => removeField(chip.field)}
    />
  {/each}
{/snippet}

{#snippet addCondition(card: 'which' | 'onlyIf')}
  {#if timezone}
    <div class="au-row spread">
      <button
        type="button"
        class="fl-control au-link"
        aria-pressed={editing === card}
        onclick={() => (editing = editing === card ? null : card)}
      >
        <Icon icon={mdiPlus} size="16" aria-hidden />
        {$t('automation_add_condition')}
      </button>
      {#if card === 'which'}<span class="au-muted">{$t('automation_filters_hint')}</span>{/if}
    </div>
    {#if editing === card}
      <WorkflowAutomation {draft} {timezone} part="filters" onChange={changeConditions} />
      {#if card === 'which'}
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
                // the field shows the number that is kept, even when the stored number does not change
                event.currentTarget.value = String(clamped);
                setRolling(clamped);
              }}
            />
            <span class="au-muted">{$t('automation_rolling_unit')}</span>
          {/if}
        </div>
        <div class="au-looks-like">
          <label for="{uid}-looks-like">{$t('automation_looks_like')}</label>
          <input
            id="{uid}-looks-like"
            type="text"
            class="au-text"
            maxlength={LOOKS_LIKE_MAX}
            placeholder={$t('automation_looks_like_placeholder')}
            disabled={!smartSearch}
            aria-describedby={smartSearch ? undefined : `${uid}-looks-like-off`}
            value={looksLike}
            oninput={(event) => typeLooksLike(event.currentTarget.value)}
            onchange={applyLooksLike}
          />
          {#if !smartSearch}
            <p id="{uid}-looks-like-off" class="au-muted">{$t('automation_looks_like_unavailable')}</p>
          {/if}
        </div>
      {/if}
    {/if}
  {:else if loadFailed && card === 'which'}
    <InlineError compact message={$t('automation_settings_failed')} {onRetry} {retrying} />
  {/if}
{/snippet}

{#snippet conditionStep({ index, step }: AutomationPart)}
  {@const method = findMethod(methods, step.method)}
  {@const title = method?.title ?? ''}
  <!-- a step that is off stays listed, dimmed, and its switch says "Off" in words -->
  <span class="au-row au-step" class:au-off={!step.enabled}>
    <span class="au-step-chip">
      <Chip
        label={title}
        selected={settingsOpen === index}
        removeLabel={$t('automation_remove_condition', { values: { name: title } })}
        onRemove={() => removeStep(index)}
      />
    </span>
    {#if method && Object.keys(methodSchema(method).properties ?? {}).length > 0}
      <Button
        pressed={settingsOpen === index}
        label={$t('automation_edit_condition', { values: { name: title } })}
        onclick={() => (settingsOpen = settingsOpen === index ? null : index)}>{$t('edit')}</Button
      >
    {/if}
    <Toggle
      label={$t('automation_switch_named', { values: { name: title } })}
      checked={step.enabled}
      onLabel={$t('automation_on')}
      offLabel={$t('automation_off')}
      onChange={(enabled) => setStepEnabled(index, enabled)}
    />
  </span>
  {#each problems.filter((problem) => problem.step === index) as problem, i (i)}
    <p class="au-problem">{problem.message}</p>
  {/each}
  {#if method && settingsOpen === index}
    <WorkflowParameter
      schema={methodSchema(method)}
      value={step.config ?? {}}
      label={title}
      storedSecrets={step.storedSecrets}
      onChange={(config) =>
        onChange({
          ...draft,
          steps: draft.steps.map((other, i) =>
            i === index ? { ...step, config: config as Record<string, unknown> } : other,
          ),
        })}
    />
  {/if}
{/snippet}

<li>
  <section class="au-card" aria-labelledby="{uid}-which">
    <h2 id="{uid}-which"><Icon icon={mdiFilterOutline} size="18" aria-hidden />{$t('automation_which_photos')}</h2>
    <div class="au-row">
      {#each conditions as condition (condition.index)}{@render conditionStep(condition)}{/each}
      {@render conditionChips(whichFields)}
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
      {#if conditions.length === 0 && whichFields.length === 0 && !rolling && !semantic}
        <Chip label={$t('automation_every_photo')} />
      {/if}
    </div>
    {#if semantic}
      {#if !smartSearch}
        <p class="au-warning">{$t('automation_looks_like_off_warning')}</p>
      {:else if runsWhenAdded}
        <p class="au-muted">{$t('automation_looks_like_added_help')}</p>
      {/if}
      <!-- how close a match must be, as the old designer let people set it -->
      <WorkflowAutomation {draft} timezone={timezone ?? ''} part="semantic" {onChange} />
    {/if}
    {@render addCondition('which')}
  </section>
</li>

<li>
  <section class="au-card" aria-labelledby="{uid}-only-if">
    <div class="au-row">
      <h2 id="{uid}-only-if"><Icon icon={mdiCompare} size="18" aria-hidden />{$t('automation_only_if')}</h2>
      <span class="au-muted">{$t('automation_optional')}</span>
    </div>
    {#if onlyIf.length > 0}<div class="au-row">{@render conditionChips(onlyIf)}</div>{/if}
    {@render addCondition('onlyIf')}
  </section>
</li>
