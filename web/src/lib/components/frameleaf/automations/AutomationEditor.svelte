<script lang="ts">
  /**
   * The Simple editor for one automation (FL-1969, prototype Automations.jsx `CardBuilder`): When, Which
   * photos, Only if and Do this as cards over one draft of the stored workflow. The draft keeps everything
   * it does not show (unknown steps, extra fields) and saves it unchanged. "Do this", the preview beside
   * the cards and Activity are filled by the caller.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Chip from '$lib/components/frameleaf/Chip.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowAutomation from '$lib/components/frameleaf/WorkflowAutomation.svelte';
  import WorkflowParameter from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import { activeFilterFields, emptyDiscoveryQuery, ENRICHMENT_FIELD } from '$lib/components/discovery/query';
  import {
    automationParts,
    automationTriggerLabel,
    onlyIfKeys,
    withOnlyIfChange,
    type AutomationPart,
  } from '$lib/frameleaf/automations';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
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
    draftToCreateDto,
    draftToUpdateDto,
    exportDraft,
    exportFileName,
    findMethod,
    methodSchema,
    workflowProblems,
    type WorkflowDraft,
  } from '$lib/frameleaf/workflows';
  import { pluginManager } from '$lib/managers/plugin-manager.svelte';
  import { downloadJson } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    createWorkflow,
    deleteWorkflow,
    getWorkflowCapabilities,
    updateWorkflow,
    type WorkflowCapabilitiesDto,
    type WorkflowResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArrowLeft,
    mdiCheckCircleOutline,
    mdiCompare,
    mdiDotsHorizontal,
    mdiFilterOutline,
    mdiPlayCircleOutline,
    mdiPlus,
  } from '@mdi/js';
  import { onMount, type Snippet } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  let {
    workflow,
    draft: initial,
    onSaved,
    onBack,
    actions,
    preview,
    activity,
  }: {
    /** The stored automation, or none for a new one. */
    workflow?: WorkflowResponseDto;
    draft: WorkflowDraft;
    onSaved: (workflow: WorkflowResponseDto) => void;
    onBack: () => void;
    /** The inside of the "Do this" card. */
    actions?: Snippet<[{ draft: WorkflowDraft; onChange: (draft: WorkflowDraft) => void }]>;
    /** Beside the cards. */
    preview?: Snippet<[{ draft: WorkflowDraft }]>;
    /** The Activity tab of a stored automation. */
    activity?: Snippet;
  } = $props();

  // svelte-ignore state_referenced_locally
  let draft = $state<WorkflowDraft>(cloneJson(initial));
  // svelte-ignore state_referenced_locally
  let saved = $state(JSON.stringify(initial));
  let tab = $state<'build' | 'activity'>('build');
  /** The card whose filter panel is open; a condition added there joins that card. */
  let editing = $state<'which' | 'onlyIf' | null>(null);
  let settingsOpen = $state<number | null>(null);
  let error = $state('');
  let saving = $state(false);
  let capabilities = $state<WorkflowCapabilitiesDto | null>(null);
  let entityNames = $state<Record<string, string | null>>({});
  const uid = $props.id();

  onMount(() => {
    let mounted = true;
    void Promise.resolve(getWorkflowCapabilities())
      .then((value) => mounted && (capabilities = value ?? null))
      .catch(() => {});
    return () => (mounted = false);
  });

  const methods = $derived(pluginManager.methods);
  const triggers = $derived(pluginManager.triggers);
  const eventTriggers = $derived(pluginManager.eventTriggers);
  const problems = $derived(workflowProblems(draft, methods, triggers, eventTriggers));
  const generalProblems = $derived(problems.filter((problem) => problem.step === undefined));
  const stepProblems = (index: number) => problems.filter((problem) => problem.step === index);
  const parts = $derived(automationParts(draft, methods));
  const actionProblems = $derived(parts.actions.flatMap(({ index }) => stepProblems(index)));
  const dirty = $derived(JSON.stringify(draft) !== saved);
  const isEvent = $derived(eventTriggers.some((item) => item.trigger === draft.trigger));
  const triggerChoices = $derived([...triggers, ...eventTriggers].map((item) => item.trigger as string));
  const showSchedule = $derived(!!capabilities && (draft.trigger === 'Schedule' || !!draft.schedule));

  const queryOf = (value: WorkflowDraft) => ({
    ...emptyDiscoveryQuery(),
    filter: value.source?.filter ?? {},
    imageEnrichment: value.source?.imageEnrichment,
  });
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

  const update = (next: WorkflowDraft) => {
    draft = next;
    error = '';
  };

  /** A change to the search conditions keeps the "Only if" marker in step with the fields that are left. */
  const changeConditions = (next: WorkflowDraft) =>
    update(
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
    update({ ...draft, source });
  };

  const removeStep = (index: number) => {
    settingsOpen = null;
    update({ ...draft, steps: draft.steps.filter((_, other) => other !== index) });
  };

  const chooseTrigger = (trigger: string) => {
    const event = eventTriggers.some((item) => item.trigger === trigger);
    update({
      ...draft,
      trigger,
      ...(['Schedule', 'AssetChanged'].includes(trigger) && { source: draft.source ?? { filter: {} } }),
      ...(trigger === 'Schedule' && { schedule: draft.schedule ?? { cron: '0 9 * * *' } }),
      // leaving "On a schedule" stops the schedule; an event has no photos to choose and no schedule
      ...(draft.trigger === 'Schedule' && trigger !== 'Schedule' && { schedule: null }),
      ...(event && { source: null, schedule: null }),
    });
  };

  const save = async () => {
    if (problems.length > 0 || saving) {
      return;
    }
    saving = true;
    try {
      const response = workflow
        ? await updateWorkflow({ id: workflow.id, workflowUpdateDto: draftToUpdateDto(draft) })
        : await createWorkflow({ workflowCreateDto: draftToCreateDto(draft) });
      saved = JSON.stringify(draft);
      onSaved(response);
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('automation_save_failed');
    } finally {
      saving = false;
    }
  };

  const back = async () => {
    const discard =
      !dirty ||
      (await confirmFrameleaf({
        title: $t('automation_discard_prompt'),
        confirmText: $t('frameleaf_workflows.discard_confirm'),
        cancelText: $t('frameleaf_workflows.discard_keep'),
        danger: true,
      }));
    if (discard) {
      onBack();
    }
  };

  const remove = async () => {
    if (!workflow) {
      return;
    }
    const confirmed = await confirmFrameleaf({
      title: $t('automation_delete_prompt'),
      confirmText: $t('automation_delete_confirm'),
      cancelText: $t('cancel'),
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    try {
      await deleteWorkflow({ id: workflow.id });
      onBack();
    } catch {
      error = $t('automation_delete_failed');
    }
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
  {#if capabilities}
    <div class="foot">
      <button
        type="button"
        class="fl-control link"
        aria-pressed={editing === card}
        onclick={() => (editing = editing === card ? null : card)}
      >
        <Icon icon={mdiPlus} size="16" aria-hidden />
        {$t('automation_add_condition')}
      </button>
      {#if card === 'which'}<span class="muted">{$t('automation_filters_hint')}</span>{/if}
    </div>
    {#if editing === card}
      <WorkflowAutomation {draft} timezone={capabilities.timezone} part="filters" onChange={changeConditions} />
    {/if}
  {/if}
{/snippet}

{#snippet conditionStep({ index, step }: AutomationPart)}
  {@const method = findMethod(methods, step.method)}
  {@const title = method?.title ?? ''}
  <span class="step">
    <Chip
      label={title}
      selected={settingsOpen === index}
      removeLabel={$t('automation_remove_condition', { values: { name: title } })}
      onRemove={() => removeStep(index)}
    />
    {#if method && Object.keys(methodSchema(method).properties ?? {}).length > 0}
      <Button
        variant="quiet"
        pressed={settingsOpen === index}
        label={$t('automation_edit_condition', { values: { name: title } })}
        onclick={() => (settingsOpen = settingsOpen === index ? null : index)}>{$t('edit')}</Button
      >
    {/if}
  </span>
  {#each stepProblems(index) as problem, i (i)}<p class="problem">{problem.message}</p>{/each}
  {#if method && settingsOpen === index}
    <WorkflowParameter
      schema={methodSchema(method)}
      value={step.config ?? {}}
      label={title}
      storedSecrets={step.storedSecrets}
      onChange={(config) =>
        update({
          ...draft,
          steps: draft.steps.map((other, i) =>
            i === index ? { ...step, config: config as Record<string, unknown> } : other,
          ),
        })}
    />
  {/if}
{/snippet}

<div class="automation-editor">
  <header class="head">
    <IconButton label={$t('automation_back')} variant="default" onclick={() => void back()}>
      <Icon icon={mdiArrowLeft} size="20" />
    </IconButton>
    <input
      class="name"
      aria-label={$t('automation_name')}
      placeholder={$t('automation_new')}
      maxlength={300}
      value={draft.name ?? ''}
      oninput={(event) => update({ ...draft, name: event.currentTarget.value || null })}
    />
    <span class="grow"></span>
    <Toggle
      label={$t('automation_switch')}
      checked={draft.enabled}
      onLabel={$t('automation_on')}
      offLabel={$t('automation_off')}
      disabled={!draft.enabled && problems.length > 0}
      onChange={(enabled) => update({ ...draft, enabled })}
    />
    <Menu label={$t('more')} align="end">
      {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" aria-hidden />{/snippet}
      <MenuItem onSelect={() => downloadJson(exportDraft(draft), exportFileName(draft.name))}>{$t('export')}</MenuItem>
      {#if workflow}<MenuItem onSelect={() => void remove()}>{$t('delete')}</MenuItem>{/if}
    </Menu>
    <Button variant="primary" disabled={problems.length > 0 || saving} onclick={() => void save()}>
      {$t('automation_save')}
    </Button>
  </header>

  {#if workflow}
    <div class="tabs" role="group" aria-label={$t('automation_tabs')}>
      <Button pressed={tab === 'build'} onclick={() => (tab = 'build')}>{$t('automation_tab_build')}</Button>
      <Button pressed={tab === 'activity'} onclick={() => (tab = 'activity')}>{$t('automation_tab_activity')}</Button>
    </div>
  {/if}

  {#if error}<p role="alert" class="problem">{error}</p>{/if}
  {#each generalProblems as problem, i (i)}<p class="problem">{problem.message}</p>{/each}

  {#if tab === 'activity'}
    {@render activity?.()}
  {:else}
    <div class="layout" class:with-preview={!!preview}>
      <ol class="stack">
        <li>
          <section class="card" aria-labelledby="{uid}-when">
            <h2 id="{uid}-when"><Icon icon={mdiPlayCircleOutline} size="18" aria-hidden />{$t('automation_when')}</h2>
            <select
              aria-label={$t('automation_when')}
              value={draft.trigger}
              onchange={(event) => chooseTrigger(event.currentTarget.value)}
            >
              {#if !triggerChoices.includes(draft.trigger)}
                <option value={draft.trigger}>{automationTriggerLabel(draft.trigger, $t)}</option>
              {/if}
              {#each triggerChoices as trigger (trigger)}
                <option value={trigger}>{automationTriggerLabel(trigger, $t)}</option>
              {/each}
            </select>
            {#if showSchedule && capabilities}
              <WorkflowAutomation
                {draft}
                timezone={capabilities.timezone}
                nextRunAt={dirty ? null : workflow?.nextRunAt}
                part="schedule"
                onChange={update}
              />
            {/if}
          </section>
        </li>

        {#if !isEvent}
          <li>
            <section class="card" aria-labelledby="{uid}-which">
              <h2 id="{uid}-which">
                <Icon icon={mdiFilterOutline} size="18" aria-hidden />{$t('automation_which_photos')}
              </h2>
              <div class="chips">
                {#each parts.conditions as condition (condition.index)}{@render conditionStep(condition)}{/each}
                {@render conditionChips(whichFields)}
                {#if rolling}
                  <Chip
                    label={$t('automation_taken_last_days', { values: { days: rolling.days } })}
                    removeLabel={$t('automation_remove_condition', {
                      values: { name: $t('automation_taken_last_days', { values: { days: rolling.days } }) },
                    })}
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
                {#if parts.conditions.length === 0 && whichFields.length === 0 && !rolling && !semantic}
                  <Chip label={$t('automation_every_photo')} />
                {/if}
              </div>
              {@render addCondition('which')}
            </section>
          </li>

          <li>
            <section class="card" aria-labelledby="{uid}-only-if">
              <div class="label-row">
                <h2 id="{uid}-only-if"><Icon icon={mdiCompare} size="18" aria-hidden />{$t('automation_only_if')}</h2>
                <span class="muted">{$t('automation_optional')}</span>
              </div>
              {#if onlyIf.length > 0}<div class="chips">{@render conditionChips(onlyIf)}</div>{/if}
              {@render addCondition('onlyIf')}
            </section>
          </li>
        {/if}

        <li>
          <section class="card" aria-labelledby="{uid}-do">
            <h2 id="{uid}-do"><Icon icon={mdiCheckCircleOutline} size="18" aria-hidden />{$t('automation_do_this')}</h2>
            {#each actionProblems as problem, i (i)}<p class="problem">{problem.message}</p>{/each}
            {@render actions?.({ draft, onChange: update })}
          </section>
        </li>
      </ol>
      {#if preview}<aside class="preview">{@render preview({ draft })}</aside>{/if}
    </div>
  {/if}
</div>

<style>
  /* prototype automations.css `.au-editor` and `.au-cards-layout`, on the app's tokens */
  .automation-editor {
    display: grid;
    gap: var(--fl-space-6);
    max-width: 1400px;
    margin: 0 auto;
    padding: var(--fl-space-6);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .grow {
    flex: 1;
  }
  .name {
    flex: 0 1 480px;
    min-width: 0;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-title);
    font-weight: 650;
  }
  .name:hover,
  .name:focus-visible {
    border-color: var(--fl-border);
  }
  .tabs {
    display: flex;
    gap: var(--fl-space-2);
  }
  .layout {
    display: grid;
    gap: var(--fl-space-6);
    align-items: start;
  }
  .layout.with-preview {
    grid-template-columns: minmax(0, 1fr) 340px;
  }
  .stack {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .card {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .label-row,
  .foot,
  .step {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .foot {
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .muted {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  select {
    width: 100%;
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: var(--fl-accent);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .link:hover,
  .link[aria-pressed='true'] {
    background: var(--fl-accent-soft);
  }
  .problem {
    margin: 0;
    color: var(--fl-danger-text);
    font-size: var(--fl-font-small);
  }
  .preview {
    position: sticky;
    top: 0;
  }
  .name:focus-visible,
  select:focus-visible,
  .link:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  @media (max-width: 900px) {
    .layout.with-preview {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 600px) {
    .automation-editor {
      gap: var(--fl-space-4);
      padding: var(--fl-space-4);
    }
  }
</style>
