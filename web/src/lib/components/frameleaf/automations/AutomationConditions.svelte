<script lang="ts">
  /**
   * The "Which photos" and "Only if" cards of the Automations editor (FL-1969, prototype Automations.jsx
   * `CardBuilder`). Both read the one search filter of the draft as chips; a field listed in the draft's
   * "Only if" marker shows under Only if, every other field under Which photos. Old-style filter steps
   * show under Which photos by their title. Renders two list items for the editor's card list.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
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
  import { describeFilterChips } from '$lib/frameleaf/search-filter-chips';
  import { LOOKS_LIKE_FALLBACK_DISTANCE } from '$lib/frameleaf/workflow-source';
  import {
    cloneJson,
    draftNodes,
    findMethod,
    isDraftBlock,
    methodSchema,
    withDraftTree,
    type WorkflowDraft,
    type WorkflowDraftNode,
    type WorkflowDraftStep,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import { Field, type PluginMethodResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCompare, mdiFilterOutline, mdiPlus } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    draft,
    methods,
    problems,
    timezone,
    loadFailed = false,
    retrying = false,
    smartSearch = true,
    suggestion = null,
    checking = false,
    adoptStoredWords = false,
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
    /** FL-1970: the closeness the preview suggests for typed words, with the words it was asked for. */
    suggestion?: { query: string; suggested?: number; loosest?: number } | null;
    /** FL-1970: the preview is asking the server now. */
    checking?: boolean;
    /**
     * FL-1970: the draft is not stored yet (a search saved as an automation, an imported file): typed words
     * still at the fallback closeness take the suggestion. A stored automation keeps its closeness.
     */
    adoptStoredWords?: boolean;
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
  /** FL-2025: so does one on what Frameleaf finds in the photo (`workflowAnalyses` on the server). */
  const ANALYSED_FIELDS = new Set([
    'personIds',
    'personCategoryIds',
    'hasPeople',
    'ocr',
    'text',
    'technicalScore',
    'petIds',
    'landmarkIds',
    'color',
    'hasTransparency',
  ]);
  const waitsForAnalysis = $derived.by(() => {
    const filter = draft.source?.filter;
    return [filter ?? {}, ...(filter?.or ?? [])].some((branch) =>
      Object.keys(branch).some((field) => ANALYSED_FIELDS.has(field)),
    );
  });

  /**
   * FL-1970: "Looks like…": the words are the condition. New or changed words start at the strict
   * fallback closeness, and take the library's suggestion when the preview brings it; so do the words of
   * a draft not stored yet that is still at the fallback (a search saved as an automation). A closeness
   * set by hand is kept. Clearing the words removes the condition. A similar-photo condition stays until
   * it is removed or words replace it. The words reach the draft after a pause in typing, so the preview
   * is not asked at every key.
   */
  const LOOKS_LIKE_MAX = 200;
  const LOOKS_LIKE_PAUSE_MS = 300;
  // svelte-ignore state_referenced_locally
  let looksLike = $state(draft.source?.semantic?.query ?? '');
  let looksLikeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The words that take the next suggestion for them; none once it came, or the closeness was set by hand. */
  // svelte-ignore state_referenced_locally
  let adoptFor = $state<string | null>(
    adoptStoredWords && draft.source?.semantic?.maxDistance === LOOKS_LIKE_FALLBACK_DISTANCE
      ? (draft.source.semantic.query ?? null)
      : null,
  );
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
      source.semantic = { query, maxDistance: LOOKS_LIKE_FALLBACK_DISTANCE };
    } else {
      delete source.semantic;
    }
    adoptFor = query || null;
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

  const setCloseness = (maxDistance: number) => {
    adoptFor = null;
    const source = cloneJson(draft.source ?? { filter: {} });
    if (source.semantic) {
      source.semantic.maxDistance = maxDistance;
      onChange({ ...draft, source });
    }
  };
  /** The suggestion for the words in the draft now; one for words since changed is not theirs. */
  const suggested = $derived(semantic?.query && suggestion?.query === semantic.query ? suggestion : null);
  const awaitingSuggestion = $derived(!!adoptFor && adoptFor === semantic?.query && checking);
  const nothingLooksLike = $derived(!!suggested && suggested.suggested === undefined);
  // the words waiting for a suggestion take it once, whatever it says
  $effect(() => {
    if (adoptFor && suggested && suggested.query === adoptFor) {
      const value = suggested.suggested;
      untrack(() => {
        // a suggestion that is the closeness already there changes nothing, so it does not mark the draft unsaved
        if (value === undefined || value === draft.source?.semantic?.maxDistance) {
          adoptFor = null;
        } else {
          setCloseness(value);
        }
      });
    }
  });
  /**
   * "How close a match must be": from a little under the suggestion to as far as nonsense gets. Without a
   * suggestion (a similar photo, or nothing found yet) it spans 0 to 1. It always reaches the stored value.
   * ponytail: the span under the suggestion mirrors the one above it, 0.05 when they meet.
   */
  const closeness = $derived.by(() => {
    const value = semantic?.maxDistance ?? 0;
    let min = 0;
    let max = 1;
    if (suggested?.suggested !== undefined) {
      const loosest = suggested.loosest === undefined ? undefined : Math.max(suggested.loosest, suggested.suggested);
      const span = loosest !== undefined && loosest > suggested.suggested ? loosest - suggested.suggested : 0.05;
      min = suggested.suggested - span;
      // never looser than nonsense words get, even when the suggestion is already that far
      max = loosest ?? suggested.suggested + span;
    }
    const low = Math.max(0, Math.min(min, value));
    const high = Math.min(2, Math.max(max, value));
    return { min: low, max: high, step: (high - low) / 100 || 0.01 };
  });
  /** Where the closeness sits, said in words: the end it is nearer. */
  const closenessText = $derived(
    (semantic?.maxDistance ?? 0) - closeness.min <= (closeness.max - closeness.min) / 2
      ? $t('automation_closeness_closer')
      : $t('automation_closeness_looser'),
  );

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

  /** Update or remove one action step by its flattened action index, keeping tree and steps in sync. */
  const mapActionAt = (
    targetIndex: number,
    transform: (step: WorkflowDraftStep) => WorkflowDraftStep | null,
  ): WorkflowDraft => {
    let cursor = 0;
    const walk = (nodes: readonly WorkflowDraftNode[]): WorkflowDraftNode[] => {
      const next: WorkflowDraftNode[] = [];
      for (const node of nodes) {
        if (isDraftBlock(node)) {
          next.push({
            ...node,
            paths: node.paths.map((path) => ({ ...path, steps: walk(path.steps) })),
          });
        } else {
          const current = cursor++;
          if (current === targetIndex) {
            const replacement = transform(node);
            if (replacement) {
              next.push(replacement);
            }
          } else {
            next.push(node);
          }
        }
      }
      return next;
    };
    return withDraftTree(draft, walk(draftNodes(draft)));
  };

  /** A filter step can be turned off and on again; it is kept, with its settings, while it is off. */
  const setStepEnabled = (index: number, enabled: boolean) =>
    onChange(mapActionAt(index, (step) => ({ ...step, enabled })));

  const removeStep = (index: number) => {
    settingsOpen = null;
    onChange(mapActionAt(index, () => null));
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
        onChange(mapActionAt(index, (current) => ({ ...current, config: config as Record<string, unknown> })))}
    />
  {/if}
{/snippet}

<li>
  <section class="au-card" aria-labelledby="{uid}-which">
    <h2 id="{uid}-which">
      <Icon icon={mdiFilterOutline} size="18" aria-hidden />{$headingName($t('automation_which_photos'))}
    </h2>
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
    {#if runsWhenAdded && waitsForAnalysis && !semantic}
      <p class="au-muted">{$t('automation_looks_like_added_help')}</p>
    {/if}
    <!-- FL-1970: "Looks like…" is always in view, with what it says and its closeness grouped under it -->
    <div class="au-looks-like">
      <label for="{uid}-looks-like">{$t('automation_looks_like')}</label>
      <input
        id="{uid}-looks-like"
        type="text"
        class="au-text"
        maxlength={LOOKS_LIKE_MAX}
        placeholder={$t('automation_looks_like_placeholder')}
        disabled={!smartSearch}
        aria-describedby={[
          !smartSearch && `${uid}-looks-like-off`,
          smartSearch && nothingLooksLike && `${uid}-looks-like-nothing`,
        ]
          .filter(Boolean)
          .join(' ') || undefined}
        value={looksLike}
        oninput={(event) => typeLooksLike(event.currentTarget.value)}
        onchange={applyLooksLike}
      />
      {#if !smartSearch}
        <p id="{uid}-looks-like-off" class="au-muted">{$t('automation_looks_like_unavailable')}</p>
      {/if}
      {#if semantic}
        {#if !smartSearch}
          <p class="au-warning">{$t('automation_looks_like_off_warning')}</p>
        {:else if runsWhenAdded}
          <p class="au-muted">{$t('automation_looks_like_added_help')}</p>
        {/if}
        {#if smartSearch && awaitingSuggestion}
          <p class="au-muted" role="status">{$t('automation_looks_like_checking')}</p>
        {:else if smartSearch && nothingLooksLike}
          <p id="{uid}-looks-like-nothing" class="au-warning">{$t('automation_looks_like_nothing')}</p>
        {/if}
        <div class="au-closeness">
          <label for="{uid}-closeness">{$t('automation_closeness')}</label>
          <input
            id="{uid}-closeness"
            type="range"
            min={closeness.min}
            max={closeness.max}
            step={closeness.step}
            value={semantic.maxDistance}
            aria-valuetext={closenessText}
            aria-describedby="{uid}-closeness-ends {uid}-closeness-help"
            onchange={(event) => setCloseness(Number(event.currentTarget.value))}
          />
          <div id="{uid}-closeness-ends" class="au-row spread au-muted">
            <span>{$t('automation_closeness_closer')}</span>
            <span>{$t('automation_closeness_looser')}</span>
          </div>
          <p id="{uid}-closeness-help" class="au-muted">{$t('automation_closeness_help')}</p>
        </div>
      {/if}
    </div>
    {@render addCondition('which')}
  </section>
</li>

<li>
  <section class="au-card" aria-labelledby="{uid}-only-if">
    <div class="au-row">
      <h2 id="{uid}-only-if">
        <Icon icon={mdiCompare} size="18" aria-hidden />{$headingName($t('automation_only_if'))}
      </h2>
      <span class="au-muted">{$t('automation_optional')}</span>
    </div>
    {#if onlyIf.length > 0}<div class="au-row">{@render conditionChips(onlyIf)}</div>{/if}
    {@render addCondition('onlyIf')}
  </section>
</li>
