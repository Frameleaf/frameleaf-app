<script lang="ts">
  /**
   * The Simple editor for one automation (FL-1969, prototype Automations.jsx `CardBuilder`): When, Which
   * photos, Only if and Do this as cards over one draft of the stored workflow. The draft keeps everything
   * it does not show (unknown steps, extra fields) and saves it unchanged. The preview beside the cards
   * and the Activity tab are part of the editor.
   */
  import AutomationActions from './AutomationActions.svelte';
  import AutomationActivity from './AutomationActivity.svelte';
  import AutomationConditions from './AutomationConditions.svelte';
  import AutomationPreview from './AutomationPreview.svelte';
  import AutomationTreeEditor from './AutomationTreeEditor.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowAutomation from '$lib/components/frameleaf/WorkflowAutomation.svelte';
  import { buildActionIndexMap, reconcileSavedDraftIds } from '$lib/frameleaf/automation-tree';
  import { automationTriggerLabel, libraryRunConfirmation } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import {
    cloneJson,
    countTreeNodes,
    draftActions,
    draftFromWorkflow,
    draftHasBlocks,
    draftNodes,
    draftToCreateDto,
    draftToUpdateDto,
    exportDraft,
    exportFileName,
    findMethod,
    withDraftTree,
    workflowProblems,
    type WorkflowDraft,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { pluginManager } from '$lib/managers/plugin-manager.svelte';
  import { downloadJson } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    createWorkflow,
    deleteWorkflow,
    getWorkflowCapabilities,
    runWorkflow,
    updateWorkflow,
    type WorkflowCapabilitiesDto,
    type WorkflowResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiCheckCircleOutline, mdiDotsHorizontal, mdiPlayCircleOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    workflow,
    draft: initial,
    unsaved = false,
    onSaved,
    onBack,
    onDeleted,
    onDirtyChange,
  }: {
    /** The stored automation, or none for a new one. */
    workflow?: WorkflowResponseDto;
    draft: WorkflowDraft;
    /** The draft is not stored yet (an imported file), so it starts with unsaved changes. */
    unsaved?: boolean;
    onSaved: (workflow: WorkflowResponseDto) => void;
    onBack: () => void;
    /** After a delete; without it the editor goes back. */
    onDeleted?: () => void;
    /** Whether there are unsaved changes, each time that changes, so the page can guard leaving. */
    onDirtyChange?: (dirty: boolean) => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let draft = $state<WorkflowDraft>(cloneJson(initial));
  // svelte-ignore state_referenced_locally
  let saved = $state(unsaved ? '' : JSON.stringify(initial));
  /** The stored automation; a new one becomes stored at its first save, so the next save updates it. */
  // svelte-ignore state_referenced_locally
  let stored = $state(workflow);
  let tab = $state<'build' | 'activity'>('build');
  /** FL-1975: Simple card view vs Advanced branching editor; definitions with blocks open in Advanced. */
  // svelte-ignore state_referenced_locally
  let mode = $state<'simple' | 'advanced'>(workflow?.needsAdvanced || draftHasBlocks(initial) ? 'advanced' : 'simple');
  let error = $state('');
  let saving = $state(false);
  /** "Saved", after a save, until the next change. */
  let justSaved = $state(false);
  /** The preview's "Also run on photos already in my library", and how many photos it counted. */
  let backfill = $state(false);
  let match = $state<{ count: number; partial: boolean } | null>(null);
  /** FL-1970: the closeness the preview suggests for the draft's typed words. */
  let suggestion = $state<{ query: string; suggested?: number; loosest?: number } | null>(null);
  let checking = $state(false);
  let capabilities = $state<WorkflowCapabilitiesDto | null>(null);
  let capabilitiesFailed = $state(false);
  let capabilitiesLoading = $state(false);
  const uid = $props.id();

  /** The server's automation settings (its time zone, whether it filters); conditions and schedules need them. */
  let mounted = true;
  const loadCapabilities = async () => {
    capabilitiesLoading = true;
    capabilitiesFailed = false;
    try {
      const value = await getWorkflowCapabilities();
      if (mounted) {
        capabilities = value ?? null;
        capabilitiesFailed = !value;
      }
    } catch {
      if (mounted) {
        capabilitiesFailed = true;
      }
    } finally {
      capabilitiesLoading = false;
    }
  };
  onMount(() => {
    void loadCapabilities();
    return () => (mounted = false);
  });

  const methods = $derived(pluginManager.methods);
  const triggers = $derived(pluginManager.triggers);
  const eventTriggers = $derived(pluginManager.eventTriggers);
  const problems = $derived(workflowProblems(draft, methods, triggers, eventTriggers));
  const nodes = $derived(draftNodes(draft));
  const actions = $derived(draftActions(draft));
  const hasBlocks = $derived(draftHasBlocks(draft));
  const actionIndices = $derived(buildActionIndexMap(nodes));
  const totalNodes = $derived(countTreeNodes(nodes));
  /**
   * A step whose method is not installed (or an unknown block kind) is kept and saved as it is (the
   * server marks the automation as needing attention), so it warns where listed and does not stop a save.
   */
  const unavailable = (problem: WorkflowProblem) =>
    !!problem.unavailable || (problem.step !== undefined && !findMethod(methods, actions[problem.step]?.method ?? ''));
  const blocking = $derived(problems.filter((problem) => !unavailable(problem)));
  const generalProblems = $derived(
    problems.filter((problem) => problem.step === undefined && problem.blockId === undefined),
  );
  const dirty = $derived(JSON.stringify(draft) !== saved);
  $effect(() => onDirtyChange?.(dirty));
  const isEvent = $derived(eventTriggers.some((item) => item.trigger === draft.trigger));
  const triggerChoices = $derived([...triggers, ...eventTriggers].map((item) => item.trigger as string));
  const scheduled = $derived(draft.trigger === 'Schedule' || !!draft.schedule);
  // an automation with blocks cannot be edited in Simple
  $effect(() => {
    if (hasBlocks && mode !== 'advanced') {
      mode = 'advanced';
    }
  });

  const update = (next: WorkflowDraft) => {
    draft = next;
    error = '';
    justSaved = false;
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

  /**
   * FL-1970: on or off, a saved automation can run once on the library; one that is off stays off. One an
   * event starts has no photos to run on, and one with a problem that stops a save is not offered. A step
   * that is not installed does not stop a save, but the server refuses to run it, so it is not offered either.
   */
  const missingMethod = $derived(
    actions.some((step) => !findMethod(methods, step.method)) || problems.some((problem) => !!problem.unavailable),
  );
  const libraryRunHidden = $derived(isEvent || blocking.length > 0 || missingMethod);
  const runsOnLibrary = $derived(backfill && !libraryRunHidden);
  // the checkbox is hidden then; it must not come back ticked
  $effect(() => {
    if (backfill && libraryRunHidden) {
      backfill = false;
    }
  });
  /** FL-1970: whether the server can match photos by what they show; unknown counts as yes, the server decides. */
  const smartSearch = $derived.by(() => {
    try {
      return featureFlagsManager.value.smartSearch;
    } catch {
      return true;
    }
  });

  const save = async () => {
    if (blocking.length > 0 || saving) {
      return;
    }
    // the server refuses to save an automation that is on while a step cannot run; say what to do instead
    if (draft.enabled && problems.some((problem) => unavailable(problem))) {
      error = $t('automation_attention_turn_off');
      justSaved = false;
      return;
    }
    // held from the click, so a second click cannot open a second confirmation
    saving = true;
    const run = runsOnLibrary;
    try {
      // a run on the library is confirmed before anything is saved or run; the count is quoted only while
      // it is the preview of this very draft (`match`)
      if (run && !(await confirmFrameleaf(libraryRunConfirmation(draft, methods, $t, match)))) {
        return;
      }
      // what is saved is the draft as it is now; an edit made while saving stays unsaved
      const sentDraft = draft;
      const sent = JSON.stringify(sentDraft);
      const response = stored
        ? await updateWorkflow({
            id: stored.id,
            workflowUpdateDto: draftToUpdateDto(sentDraft, { sendTree: stored.needsAdvanced }),
          })
        : await createWorkflow({ workflowCreateDto: draftToCreateDto(sentDraft) });
      // the stored copy has the server's step ids; the next save must send them, or every step would be
      // stored again as a new one and lose what the server keeps by id (its stored credentials)
      const fresh = draftFromWorkflow(response);
      if (JSON.stringify(draft) === sent) {
        draft = fresh;
      } else {
        // edited while saving: the edits stay unsaved, and the steps that were saved get their ids
        draft = reconcileSavedDraftIds(draft, fresh, sentDraft);
      }
      saved = JSON.stringify(fresh);
      stored = response;
      error = '';
      justSaved = true;
      onSaved(response);
      if (run) {
        await runOnLibrary(response.id);
      }
    } catch (error_) {
      justSaved = false;
      error = getServerErrorMessage(error_) ?? $t('automation_save_failed');
    } finally {
      saving = false;
    }
  };

  /** Once, after a save: the checkbox is for this save only, so it is unticked either way. */
  const runOnLibrary = async (id: string) => {
    backfill = false;
    try {
      await runWorkflow({ id });
    } catch {
      error = $t('automation_backfill_failed');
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
    if (!stored) {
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
      await deleteWorkflow({ id: stored.id });
      (onDeleted ?? onBack)();
    } catch {
      error = $t('automation_delete_failed');
    }
  };
</script>

<div class="automation-editor">
  <header class="head">
    <IconButton label={$t('automation_back')} variant="default" onclick={() => void back()}>
      <Icon icon={mdiArrowLeft} size="20" />
    </IconButton>
    <div class="titles">
      <input
        class="name"
        aria-label={$t('automation_name')}
        placeholder={$t('automation_new')}
        maxlength={300}
        value={draft.name ?? ''}
        oninput={(event) => update({ ...draft, name: event.currentTarget.value || null })}
      />
      <input
        class="description"
        aria-label={$t('automation_description')}
        placeholder={$t('automation_description_placeholder')}
        maxlength={2000}
        value={draft.description ?? ''}
        oninput={(event) => update({ ...draft, description: event.currentTarget.value || null })}
      />
    </div>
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
      {#if stored}<MenuItem onSelect={() => void remove()}>{$t('delete')}</MenuItem>{/if}
    </Menu>
    <Button variant="primary" disabled={blocking.length > 0 || saving} onclick={() => void save()}>
      {$t('automation_save')}
    </Button>
  </header>

  <div class="toolbar">
    {#if stored}
      <div class="tabs" role="group" aria-label={$t('automation_tabs')}>
        <Button pressed={tab === 'build'} onclick={() => (tab = 'build')}>{$t('automation_tab_build')}</Button>
        <Button pressed={tab === 'activity'} onclick={() => (tab = 'activity')}>{$t('automation_tab_activity')}</Button>
      </div>
    {/if}
    {#if tab === 'build'}
      <div class="mode-switch" role="group" aria-label={$t('automation_editor_mode')}>
        <Button pressed={mode === 'simple'} disabled={hasBlocks} onclick={() => (mode = 'simple')}>
          {$t('automation_mode_simple')}
        </Button>
        <Button pressed={mode === 'advanced'} onclick={() => (mode = 'advanced')}>
          {$t('automation_mode_advanced')}
        </Button>
      </div>
      {#if hasBlocks}
        <span class="au-muted">{$t('automation_mode_simple_locked')}</span>
      {/if}
    {/if}
  </div>

  {#if error}<p role="alert" class="au-problem">{error}</p>{/if}
  {#if justSaved}<p role="status" class="au-muted">{$t('automation_saved')}</p>{/if}
  {#each generalProblems as problem, i (i)}<p class="au-problem">{problem.message}</p>{/each}

  {#if tab === 'activity'}
    {#if stored}<AutomationActivity workflow={stored} {dirty} />{/if}
  {:else}
    <div class="layout">
      <ol class="stack">
        <li>
          <section class="au-card" aria-labelledby="{uid}-when">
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
            {#if scheduled && capabilities}
              <WorkflowAutomation
                {draft}
                timezone={capabilities.timezone}
                nextRunAt={dirty ? null : stored?.nextRunAt}
                part="schedule"
                onChange={update}
              />
            {:else if scheduled && capabilitiesFailed}
              <InlineError
                compact
                message={$t('automation_settings_failed')}
                onRetry={loadCapabilities}
                retrying={capabilitiesLoading}
              />
            {/if}
            {#if draft.schedule && draft.trigger !== 'Schedule'}
              <Button onclick={() => update({ ...draft, schedule: null })}>{$t('automation_remove_schedule')}</Button>
            {/if}
          </section>
        </li>

        {#if !isEvent}
          <AutomationConditions
            {draft}
            {methods}
            {problems}
            timezone={capabilities?.timezone ?? null}
            loadFailed={capabilitiesFailed}
            retrying={capabilitiesLoading}
            {smartSearch}
            {suggestion}
            {checking}
            adoptStoredWords={!workflow}
            onRetry={loadCapabilities}
            onChange={update}
          />
        {/if}

        <li>
          <section class="au-card" aria-labelledby="{uid}-do">
            <h2 id="{uid}-do"><Icon icon={mdiCheckCircleOutline} size="18" aria-hidden />{$t('automation_do_this')}</h2>
            {#if mode === 'advanced'}
              <AutomationTreeEditor
                {nodes}
                {methods}
                {problems}
                {actionIndices}
                {totalNodes}
                allowBlocks={!isEvent}
                timezone={capabilities?.timezone ?? null}
                loadFailed={capabilitiesFailed}
                retrying={capabilitiesLoading}
                onRetry={loadCapabilities}
                onChange={(nextNodes) => update(withDraftTree(draft, nextNodes))}
              />
            {:else}
              <AutomationActions {draft} {methods} {problems} onChange={update} />
            {/if}
          </section>
        </li>
      </ol>
      <aside class="preview">
        <AutomationPreview
          {draft}
          {methods}
          workflowId={stored?.id}
          paused={blocking.length > 0 || isEvent}
          backfillHidden={libraryRunHidden}
          oneTime={!draft.enabled}
          bind:backfill
          bind:match
          bind:suggestion
          bind:checking
        />
      </aside>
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
  .titles {
    display: grid;
    flex: 0 1 480px;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .name,
  .description {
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
  .description {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
  }
  .name:hover,
  .name:focus-visible,
  .description:hover,
  .description:focus-visible {
    border-color: var(--fl-border);
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .tabs,
  .mode-switch {
    display: flex;
    gap: var(--fl-space-2);
  }
  .layout {
    display: grid;
    gap: var(--fl-space-6);
    align-items: start;
    grid-template-columns: minmax(0, 1fr) 340px;
  }
  .stack {
    display: grid;
    gap: var(--fl-space-6);
    margin: 0;
    padding: 0;
    list-style: none;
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
  /* a button is as wide as its words, not the card */
  .au-card > :global(button) {
    justify-self: start;
  }
  .preview {
    position: sticky;
    top: 0;
  }
  .name:focus-visible,
  .description:focus-visible,
  select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  @media (max-width: 900px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 600px) {
    /* the phone gutter is 16px; cards and sections stay 24px apart */
    .automation-editor {
      padding: var(--fl-space-4);
    }
  }
</style>
