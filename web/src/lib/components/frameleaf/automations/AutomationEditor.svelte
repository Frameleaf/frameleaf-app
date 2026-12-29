<script lang="ts">
  /**
   * The editor for one automation (prototype Automations.jsx `Editor`), over one draft of the stored
   * workflow. Simple (FL-1969, `CardBuilder`): When, Which photos, Only if and Do this as cards, with the
   * preview beside them. Advanced (FL-1978, `CanvasBuilder`): the same draft as blocks on a canvas, which
   * can also show the blocks Simple cannot. An automation that uses one of those always opens in Advanced.
   * The draft keeps everything a view does not show (unknown steps, extra fields) and saves it unchanged.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import AutomationActions from './AutomationActions.svelte';
  import AutomationActivity from './AutomationActivity.svelte';
  import AutomationCanvas from './AutomationCanvas.svelte';
  import AutomationConditions from './AutomationConditions.svelte';
  import AutomationPreview from './AutomationPreview.svelte';
  import AutomationViewSwitch from './AutomationViewSwitch.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowAutomation from '$lib/components/frameleaf/WorkflowAutomation.svelte';
  import { advancedKinds, advancedReason, createBlock } from '$lib/frameleaf/automation-canvas';
  import { reconcileSavedDraftIds } from '$lib/frameleaf/automation-tree';
  import {
    automationDoesSomething,
    automationHasPin,
    automationTriggerLabel,
    libraryRunConfirmation,
  } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import {
    cloneJson,
    draftActions,
    draftFromWorkflow,
    draftNodes,
    draftToCreateDto,
    draftToUpdateDto,
    exportDraft,
    exportFileName,
    findMethod,
    withDraftTree,
    workflowProblems,
    type WorkflowBlockKind,
    type WorkflowDraft,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { pluginManager } from '$lib/managers/plugin-manager.svelte';
  import { automationsView } from '$lib/stores/preferences.store';
  import { downloadJson } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    cancelWorkflowWaiting,
    createWorkflow,
    deleteWorkflow,
    getWorkflowCapabilities,
    getWorkflowWaiting,
    runWorkflow,
    updateWorkflow,
    type WorkflowCapabilitiesDto,
    type WorkflowResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiArrowLeft,
    mdiCheckCircleOutline,
    mdiDotsHorizontal,
    mdiInformationOutline,
    mdiPauseCircleOutline,
    mdiPlayCircleOutline,
  } from '@mdi/js';
  import { onMount, tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    workflow,
    draft: initial,
    unsaved = false,
    others = [],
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
    /** The person's other automations, for a Run another automation block. */
    others?: ReadonlyArray<{ id: string; name: string | null }>;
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
  /** A view picked in this editor; being forced into Advanced does not change the remembered choice. */
  let localView = $state<'simple' | 'advanced' | null>(null);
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
  /** FL-2017: photos stopped in the stored automation (at a Wait, Ask me first or At most block). */
  let waiting = $state(0);
  /** "N photos are waiting in this automation", asked before a save. */
  let askWaiting = $state(false);
  const loadWaiting = async (id: string) => {
    try {
      const count = (await getWorkflowWaiting({ id })).count;
      if (mounted) {
        waiting = count;
      }
    } catch {
      // ponytail: the last count stands (none at first); the ceiling is a save that does not ask when no count could load
    }
  };
  onMount(() => {
    void loadCapabilities();
    if (workflow) {
      void loadWaiting(workflow.id);
    }
    return () => (mounted = false);
  });

  const methods = $derived(pluginManager.methods);
  const triggers = $derived(pluginManager.triggers);
  const eventTriggers = $derived(pluginManager.eventTriggers);
  const problems = $derived(workflowProblems(draft, methods, triggers, eventTriggers));
  const nodes = $derived(draftNodes(draft));
  const actions = $derived(draftActions(draft));
  /** FL-1978: the blocks only Advanced can show that the draft uses; any of them opens it in Advanced. */
  const kinds = $derived(advancedKinds(nodes));
  const forced = $derived(kinds.length > 0);
  const view = $derived(forced ? 'advanced' : (localView ?? $automationsView));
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

  /** FL-2119: an automation needs a name and something to do; said where each is missing once Save was asked for. */
  let checked = $state(false);
  let nameInput = $state<HTMLInputElement>();
  let missingAction = $state<HTMLElement>();
  const needsName = $derived(!draft.name?.trim());
  const needsAction = $derived(!automationDoesSomething(draft, methods));
  $effect(() => onDirtyChange?.(dirty));
  const isEvent = $derived(eventTriggers.some((item) => item.trigger === draft.trigger));
  const triggerChoices = $derived([...triggers, ...eventTriggers].map((item) => item.trigger as string));
  const scheduled = $derived(draft.trigger === 'Schedule' || !!draft.schedule);

  const update = (next: WorkflowDraft) => {
    draft = next;
    error = '';
    justSaved = false;
    // a count is only quoted for the draft it was counted for; the preview counts again when it is showing
    match = null;
  };

  /** The view picked here is the one automations open in from now on. */
  const switchTo = (value: 'simple' | 'advanced') => {
    localView = value;
    automationsView.set(value);
  };

  /** Simple's action list offers the blocks only Advanced can show: one is added, and the automation opens there. */
  const addAdvancedBlock = (kind: WorkflowBlockKind) => {
    update(withDraftTree(draft, [...nodes, createBlock(kind)]));
    localView = 'advanced';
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

  /**
   * `waitingAnswer`: what happens to the photos waiting in the automation, once asked (FL-2017). Waiting
   * photos carry on with the changes, or are cancelled after the save; closing the question saves nothing.
   */
  const save = async (waitingAnswer?: 'keep' | 'cancel') => {
    askWaiting = false;
    if (blocking.length > 0 || saving) {
      return;
    }
    if (needsName || needsAction) {
      checked = true;
      justSaved = false;
      tab = 'build';
      await tick();
      (needsName ? nameInput : missingAction)?.focus();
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
    if (stored && !waitingAnswer) {
      // photos may have stopped in it since the editor opened
      await loadWaiting(stored.id);
      // left meanwhile: the edit was discarded
      if (!mounted) {
        return;
      }
      if (waiting > 0) {
        saving = false;
        askWaiting = true;
        return;
      }
    }
    const run = runsOnLibrary;
    try {
      if ((draft.enabled || run) && !(await automationHasPin(draft, methods))) {
        return;
      }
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
      if (waitingAnswer) {
        await settleWaiting(response.id, waitingAnswer);
      }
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

  const settleWaiting = async (id: string, answer: 'keep' | 'cancel') => {
    const count = waiting;
    if (answer === 'keep') {
      toastManager.primary($t('automation_waiting_kept_toast', { values: { count } }));
      return;
    }
    try {
      await cancelWorkflowWaiting({ id });
      waiting = 0;
      toastManager.primary($t('automation_waiting_cancelled_toast', { values: { count } }));
    } catch {
      error = $t('automation_waiting_cancel_failed');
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

<div class="automation-editor fl2-page">
  <header class="head">
    <IconButton label={$t('automation_back')} variant="default" onclick={() => void back()}>
      <Icon icon={mdiArrowLeft} size="20" />
    </IconButton>
    <div class="titles">
      <input
        bind:this={nameInput}
        class="name fl-large-input"
        aria-invalid={checked && needsName}
        aria-describedby={checked && needsName ? `${uid}-name-missing` : undefined}
        aria-label={$t('automation_name')}
        placeholder={$t('automation_new')}
        maxlength={300}
        value={draft.name ?? ''}
        oninput={(event) => update({ ...draft, name: event.currentTarget.value || null })}
      />
      {#if checked && needsName}
        <p id="{uid}-name-missing" role="alert" class="au-problem">{$t('automation_name_missing')}</p>
      {/if}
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
    <AutomationViewSwitch {view} locked={forced} onChange={switchTo} />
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
      <MenuItem onSelect={() => downloadJson(exportDraft(draft), exportFileName(draft.name))}
        >{$headingName($t('export'))}</MenuItem
      >
      {#if stored}<MenuItem onSelect={() => void remove()}>{$headingName($t('delete'))}</MenuItem>{/if}
    </Menu>
    <Button variant="primary" disabled={blocking.length > 0 || saving} onclick={() => void save()}>
      {$t('automation_save')}
    </Button>
    {#if !draft.enabled && waiting > 0}
      <p class="held" role="note">
        <Icon icon={mdiPauseCircleOutline} size="16" aria-hidden />
        {$t('automation_waiting_held', { values: { count: waiting } })}
      </p>
    {/if}
  </header>

  <Dialog
    bind:open={askWaiting}
    title={$t('automation_waiting_save_title', { values: { count: waiting } })}
    closeLabel={$t('close')}
  >
    <div class="waiting-body">
      <p>{$t('automation_waiting_save_body')}</p>
      <p class="au-muted">{$t('automation_waiting_save_cancel_help')}</p>
    </div>
    {#snippet actions()}
      <Button onclick={() => void save('cancel')}>{$t('automation_waiting_cancel')}</Button>
      <Button variant="primary" initialFocus onclick={() => void save('keep')}>{$t('automation_waiting_keep')}</Button>
    {/snippet}
  </Dialog>

  {#if stored}
    <div class="tabs" role="group" aria-label={$t('automation_tabs')}>
      <Button pressed={tab === 'build'} onclick={() => (tab = 'build')}>{$t('automation_tab_build')}</Button>
      <Button pressed={tab === 'activity'} onclick={() => (tab = 'activity')}>{$t('automation_tab_activity')}</Button>
    </div>
  {/if}

  {#if error}<p role="alert" class="au-problem">{error}</p>{/if}
  {#if justSaved}<p role="status" class="au-muted">{$t('automation_saved')}</p>{/if}
  {#each generalProblems as problem, i (i)}<p class="au-problem">{problem.message}</p>{/each}

  {#if forced && tab === 'build'}
    <p class="forced" role="note">
      <Icon icon={mdiInformationOutline} size="18" aria-hidden />
      <span>
        {$t(kinds.length > 1 ? 'automation_forced_many' : 'automation_forced_one', {
          values: { reason: advancedReason(kinds, $t, $locale ?? undefined) },
        })}
      </span>
    </p>
  {/if}

  {#snippet actionMissing()}
    {#if checked && needsAction}
      <p bind:this={missingAction} tabindex="-1" role="alert" class="au-problem">{$t('automation_action_missing')}</p>
    {/if}
  {/snippet}

  {#snippet triggerSelect(label?: string)}
    <select aria-label={label} value={draft.trigger} onchange={(event) => chooseTrigger(event.currentTarget.value)}>
      {#if !triggerChoices.includes(draft.trigger)}
        <option value={draft.trigger}>{automationTriggerLabel(draft.trigger, $t)}</option>
      {/if}
      {#each triggerChoices as trigger (trigger)}
        <option value={trigger}>{automationTriggerLabel(trigger, $t)}</option>
      {/each}
    </select>
  {/snippet}

  {#snippet scheduleFields()}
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
  {/snippet}

  {#snippet conditions()}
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
  {/snippet}

  {#snippet preview()}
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
  {/snippet}

  {#if tab === 'activity'}
    {#if stored}<AutomationActivity workflow={stored} {dirty} />{/if}
  {:else if view === 'advanced'}
    {@render actionMissing()}
    <AutomationCanvas
      {draft}
      {methods}
      {problems}
      photos={!isEvent}
      allowBlocks={!isEvent}
      workflowId={stored?.id}
      others={others.filter((item) => item.id !== stored?.id)}
      timezone={capabilities?.timezone ?? null}
      loadFailed={capabilitiesFailed}
      retrying={capabilitiesLoading}
      onRetry={loadCapabilities}
      onChange={update}
    >
      {#snippet start()}
        <div class="panel">
          <label class="field">
            {$t('automation_canvas_start_when')}
            {@render triggerSelect()}
          </label>
          {@render scheduleFields()}
        </div>
      {/snippet}
      {#snippet photosPanel()}
        <div class="panel">
          <p class="au-muted">{$t('automation_canvas_filter_help')}</p>
          <ol class="stack">{@render conditions()}</ol>
          {@render preview()}
        </div>
      {/snippet}
    </AutomationCanvas>
  {:else}
    <div class="layout">
      <ol class="stack">
        <li>
          <section class="au-card" aria-labelledby="{uid}-when">
            <h2 id="{uid}-when">
              <Icon icon={mdiPlayCircleOutline} size="18" aria-hidden />{$headingName($t('automation_when'))}
            </h2>
            {@render triggerSelect($t('automation_when'))}
            {@render scheduleFields()}
          </section>
        </li>

        {#if !isEvent}{@render conditions()}{/if}

        <li>
          <section class="au-card" aria-labelledby="{uid}-do">
            <h2 id="{uid}-do">
              <Icon icon={mdiCheckCircleOutline} size="18" aria-hidden />{$headingName($t('automation_do_this'))}
            </h2>
            {@render actionMissing()}
            <AutomationActions
              {draft}
              {methods}
              {problems}
              onAdvancedBlock={isEvent ? undefined : addAdvancedBlock}
              onChange={update}
            />
          </section>
        </li>
      </ol>
      <aside class="preview">{@render preview()}</aside>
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
  /* prototype automations.css `.au-held`: under the switch, on a line of its own */
  .held {
    display: flex;
    flex-basis: 100%;
    align-items: center;
    justify-content: flex-end;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .held :global(svg) {
    flex: none;
  }
  .waiting-body {
    display: grid;
    gap: var(--fl-space-3);
    max-width: 28rem;
  }
  .waiting-body p {
    margin: 0;
    line-height: 1.5;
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
  .tabs {
    display: flex;
    gap: var(--fl-space-2);
  }
  /* prototype automations.css `.au-forced` */
  .forced {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius);
    background: color-mix(in srgb, var(--fl-teal), transparent 86%);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .forced :global(svg) {
    flex: none;
    margin-top: var(--fl-space-half);
    color: var(--fl-teal);
  }
  /* Start and Photos in the canvas's settings panel: the same fields, without the cards around them */
  .panel {
    display: grid;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  .panel p {
    margin: 0;
  }
  .panel .stack {
    gap: var(--fl-space-4);
  }
  .panel :global(.au-card),
  .panel :global(section.preview) {
    padding: 0;
    border: 0;
    background: none;
  }
  .field {
    display: grid;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .panel > :global(button) {
    justify-self: start;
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
    .held {
      align-items: flex-start;
      justify-content: flex-start;
    }
  }
</style>
