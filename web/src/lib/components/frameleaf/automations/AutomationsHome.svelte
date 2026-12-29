<script lang="ts">
  /**
   * The Automations page (FL-1969, prototype Automations.jsx `Home`): a person's automations, each with
   * what it does, whether it is on, and a switch; a new one, an import, or a template; and the Simple
   * editor in place of the list for the one that is open. The open automation is in the address
   * (`?automation=<id>`, or `new`), so a link or the browser's Back opens and closes it.
   *
   * A template (FL-1970) opens as an unsaved new automation that is off, like an import: nothing is
   * made until the person saves. One with blanks asks for them first; Cancel makes nothing. A suggested
   * template (FL-1979) opens the same way.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import AutomationApprovals from './AutomationApprovals.svelte';
  import AutomationBlanks from './AutomationBlanks.svelte';
  import AutomationEditor from './AutomationEditor.svelte';
  import AutomationSuggestions from './AutomationSuggestions.svelte';
  import AutomationTemplates from './AutomationTemplates.svelte';
  import AutomationViewSwitch from './AutomationViewSwitch.svelte';
  import { beforeNavigate, goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import { parseDiscoveryQueryText } from '$lib/components/discovery/query';
  import {
    approvalGroups,
    automationShareUserIds,
    automationSummary,
    availableTemplates,
    automationHasPin,
    libraryRunConfirmation,
    draftFromTemplate,
    templateText,
  } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { resolveWorkflowReferences } from '$lib/frameleaf/workflow-references';
  import { workflowFromSearch } from '$lib/frameleaf/workflow-source';
  import {
    draftActions,
    draftFromWorkflow,
    emptyDraft,
    exportDocument,
    exportFileName,
    importWorkflowFile,
    workflowIssueMessage,
    workflowProblems,
    type WorkflowDraft,
  } from '$lib/frameleaf/workflows';
  import { pluginManager } from '$lib/managers/plugin-manager.svelte';
  import { Route } from '$lib/route';
  import { automationsView } from '$lib/stores/preferences.store';
  import { downloadJson } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    deleteWorkflow,
    getWorkflowApprovals,
    getWorkflowForShare,
    getWorkflowWaiting,
    runWorkflow,
    searchWorkflows,
    updateWorkflow,
    type PluginTemplateResponseDto,
    type WorkflowApprovalResponseDto,
    type WorkflowResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiDotsHorizontal, mdiPlus, mdiRobotOutline } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    automation,
    template,
    workflowQuery,
    workflowName,
    workflowAlbum,
  }: {
    /** The open automation's id, or `new`; none shows the list. */
    automation?: string;
    /** With `new`: the template to start from. */
    template?: string;
    /** With `new`: a search (as JSON) to copy into the automation, and its name. */
    workflowQuery?: string;
    workflowName?: string;
    /** With `new`: an album the automation adds matching photos to. */
    workflowAlbum?: string;
  } = $props();

  let workflows = $state<WorkflowResponseDto[]>([]);
  let loaded = $state(false);
  let loadFailed = $state(false);
  /** The open automation; an imported one or one from a template starts with unsaved changes, so leaving it asks first. */
  let editing = $state<{ workflow?: WorkflowResponseDto; draft: WorkflowDraft; imported?: boolean } | null>(null);
  /** The template whose blanks are being asked for. */
  let asking = $state<PluginTemplateResponseDto | null>(null);
  /** The templates this server can run; the rest are left out of the gallery. */
  const templates = $derived(
    availableTemplates(
      pluginManager.templates,
      pluginManager.methods,
      pluginManager.triggers,
      pluginManager.eventTriggers,
    ),
  );
  /** The `automation` address parameter the page shows now; a different one coming in opens or closes. */
  let shown: string | undefined;
  let notice = $state('');
  let error = $state('');
  /** Whether the open automation has unsaved changes (the editor reports it). */
  let dirty = $state(false);

  /** FL-2017: photos waiting at an Ask me first block, and how many photos wait in each automation. */
  let approvals = $state<WorkflowApprovalResponseDto[]>([]);
  let waiting = $state<Record<string, number>>({});
  const groups = $derived(approvalGroups(approvals, workflows));

  /** What waits is extra: what cannot be read is left out, and the page shows the automations without it. */
  const orNone = async <T,>(read: () => Promise<T>, none: T): Promise<T> => {
    try {
      return (await read()) ?? none;
    } catch {
      return none;
    }
  };
  let approvalsRead = 0;
  /** The newest read of each automation's count, so an older one that comes late is dropped. */
  const countReads = new Map<string, number>();
  /** Read again each time the list shows, so a save that cancelled waiting photos is counted. */
  const loadWaiting = async (list: WorkflowResponseDto[]) => {
    const mine = ++approvalsRead;
    for (const { id } of list) {
      countReads.set(id, mine);
    }
    const [requests, counts] = await Promise.all([
      orNone(() => getWorkflowApprovals(), undefined),
      // ponytail: one request per automation; the ceiling is a person with a few hundred automations
      Promise.all(list.map((item) => orNone(async () => (await getWorkflowWaiting({ id: item.id })).count, undefined))),
    ]);
    // what could not be read stays as it was; a read from before an answer would bring that photo back
    if (requests && mine === approvalsRead) {
      approvals = requests;
    }
    for (const [i, item] of list.entries()) {
      if (countReads.get(item.id) === mine) {
        waiting[item.id] = counts[i] ?? waiting[item.id] ?? 0;
      }
    }
  };

  const load = async () => {
    loadFailed = false;
    loaded = false;
    try {
      const [list] = await Promise.all([searchWorkflows({}), pluginManager.ready()]);
      workflows = list;
      void loadWaiting(list);
    } catch {
      loadFailed = true;
    } finally {
      loaded = true;
    }
  };
  onMount(() => void load());

  /** Who the automations share with, by id, for their summaries. */
  let userNames = $state<Record<string, string>>({});
  $effect(() => {
    const ids = workflows.flatMap((workflow) =>
      automationShareUserIds(draftFromWorkflow(workflow), pluginManager.methods),
    );
    if (ids.length > 0) {
      void resolveWorkflowReferences('UserId', ids).then((people) => {
        userNames = Object.fromEntries(people.map(({ id, label }) => [id, label]));
      });
    }
  });

  /**
   * Answered photos leave the list at once, and the requests are read again: the server hands out a hundred at
   * a time. A photo of an automation that is on carries on within a minute, so it is taken off the count here;
   * one of an automation that is off still waits after its answer, so that count is read again.
   */
  const onAnswered = (ids: string[]) => {
    const answered = approvals.filter(({ id }) => ids.includes(id)).map(({ workflowId }) => workflowId);
    approvals = approvals.filter((item) => !ids.includes(item.id));
    for (const { id, enabled } of workflows) {
      if (enabled) {
        const gone = answered.filter((workflowId) => workflowId === id).length;
        waiting[id] = Math.max(0, (waiting[id] ?? 0) - gone);
      }
    }
    void loadWaiting(workflows.filter(({ id, enabled }) => !enabled && answered.includes(id)));
  };

  /** Kit 3 refuses `noScroll`/`keepFocus` (and deprecates `replaceState`); `reset: false` keeps scroll and focus. */
  const navigate = (params?: Parameters<typeof Route.automations>[0], replace = false) =>
    void goto(Route.automations(params), { replace, reset: false });

  /** A template's draft with its blanks answered; undefined (and said) when the template cannot be filled in. */
  const templateDraft = (chosen: PluginTemplateResponseDto, answers: Record<string, unknown>) => {
    try {
      return draftFromTemplate(chosen, answers, templateText(chosen, $t));
    } catch {
      error = $t('automation_template_unusable');
      return undefined;
    }
  };

  /** A new automation from the address: a copied search or album, or a blank one. */
  const newDraft = (): WorkflowDraft | undefined => {
    if (!workflowQuery && !workflowAlbum) {
      return emptyDraft();
    }
    const parsed = workflowQuery ? parseDiscoveryQueryText(workflowQuery) : undefined;
    if (parsed && !parsed.ok) {
      return undefined;
    }
    try {
      // FL-2119: an album alone has no search to copy, so it starts as a new automation does: when a photo is added
      const draft = parsed
        ? workflowFromSearch(parsed.query, workflowName)
        : { ...emptyDraft(), name: workflowName || null };
      if (workflowAlbum) {
        draft.steps.push({
          method: 'frameleaf-plugin-core#assetAddToAlbums',
          config: { albumIds: [workflowAlbum] },
          enabled: true,
          extra: {},
          storedSecrets: [],
        });
      }
      return draft;
    } catch {
      return undefined;
    }
  };

  /** Shows what the address asks for, once the list is there. */
  const show = (wanted: string | undefined) => {
    shown = wanted;
    error = '';
    asking = null;
    if (!wanted) {
      if (editing) {
        void loadWaiting(workflows);
      }
      editing = null;
      return;
    }
    if (wanted === 'new') {
      // only a template the gallery offers opens from the address
      const chosen = template ? templates.find((item) => item.key === template) : undefined;
      if (template && !chosen) {
        error = $t('automation_template_unusable');
      } else if (chosen) {
        editing = null;
        if (chosen.blanks?.length) {
          // the blanks come first, over the list; Cancel goes back to the list
          asking = chosen;
          return;
        }
        const draft = templateDraft(chosen, {});
        if (draft) {
          editing = { draft, imported: true };
          return;
        }
      } else {
        const draft = newDraft();
        if (draft) {
          editing = { draft };
          return;
        }
        error = $t('errors.something_went_wrong');
      }
    } else {
      const workflow = workflows.find((item) => item.id === wanted);
      if (workflow) {
        editing = { workflow, draft: draftFromWorkflow(workflow) };
        return;
      }
      error = $t('automation_not_found');
    }
    editing = null;
    shown = undefined;
    // the address goes back to the list, which is already shown (`shown` matches it), so the error stays
    navigate(undefined, true);
  };

  $effect(() => {
    const wanted = automation;
    if (!loaded || loadFailed) {
      return;
    }
    untrack(() => {
      if (wanted !== shown) {
        show(wanted);
      }
    });
  });

  const open = (workflow?: WorkflowResponseDto) => {
    notice = '';
    error = '';
    shown = workflow?.id ?? 'new';
    editing = { workflow, draft: workflow ? draftFromWorkflow(workflow) : emptyDraft() };
    navigate({ automation: shown });
  };

  /** A chosen template: its blanks first when it has any, otherwise straight to the editor, unsaved and off. */
  const chooseTemplate = (chosen: PluginTemplateResponseDto) => {
    notice = '';
    error = '';
    if (chosen.blanks?.length) {
      asking = chosen;
      return;
    }
    openTemplate(chosen, {});
  };

  const openTemplate = (chosen: PluginTemplateResponseDto, answers: Record<string, unknown>) => {
    const draft = templateDraft(chosen, answers);
    if (!draft) {
      return;
    }
    editing = { draft, imported: true };
    if (shown !== 'new' || template !== chosen.key) {
      shown = 'new';
      navigate({ automation: 'new', template: chosen.key });
    }
  };

  /** The blanks were answered: the editor opens on the filled-in draft. */
  const continueTemplate = (answers: Record<string, unknown>) => {
    const chosen = asking;
    asking = null;
    if (chosen) {
      openTemplate(chosen, answers);
    }
  };

  /** Cancel makes nothing; an address that asked for the template goes back to the list. */
  const cancelTemplate = () => {
    asking = null;
    if (shown === 'new') {
      shown = undefined;
      navigate(undefined, true);
    }
  };

  const close = () => {
    // the editor's own Back has already asked about unsaved changes
    dirty = false;
    editing = null;
    shown = undefined;
    navigate();
    void loadWaiting(workflows);
  };

  const onSaved = (response: WorkflowResponseDto) => {
    const exists = workflows.some((item) => item.id === response.id);
    workflows = exists
      ? workflows.map((item) => (item.id === response.id ? response : item))
      : [response, ...workflows];
    // the editor says it saved; nothing is left to say on the list afterwards
    // a new automation's first save gives it an id; the address follows, without another history entry
    if (shown !== response.id) {
      shown = response.id;
      navigate({ automation: response.id }, true);
    }
  };

  /**
   * The deleted automation leaves the list in place; the list is not loaded again. It leaves before `close`
   * reads the waiting counts again, so nothing is asked about an automation that is gone (FL-2245).
   */
  const onDeleted = () => {
    // the open automation's id; one made in this visit has it from its first save
    const id = shown;
    workflows = workflows.filter((item) => item.id !== id);
    approvals = approvals.filter((item) => item.workflowId !== id);
    close();
    notice = $t('automation_deleted');
  };

  /**
   * Leaving the open automation with unsaved changes by any other way (the browser's Back, a link)
   * asks once; keeping the changes stays in the editor. The page's own address change for a just-saved
   * automation is not leaving it.
   */
  beforeNavigate(({ cancel, to, type }) => {
    if (!editing || !dirty || !to || type === 'leave') {
      return;
    }
    if (to.url.pathname === Route.automations() && (to.url.searchParams.get('automation') ?? undefined) === shown) {
      return;
    }
    cancel();
    void confirmLeave(to.url);
  });

  const confirmLeave = async (destination: URL) => {
    const discard = await confirmFrameleaf({
      title: $t('automation_discard_prompt'),
      confirmText: $t('frameleaf_workflows.discard_confirm'),
      cancelText: $t('frameleaf_workflows.discard_keep'),
      danger: true,
    });
    if (discard) {
      dirty = false;
      // the app's router only goes to its own pages; another site is a full page load
      if (destination.origin === location.origin) {
        await goto(destination);
      } else {
        location.assign(destination.href);
      }
    }
  };

  // closing or reloading the tab gets the browser's own warning
  const warnBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
  $effect(() => {
    if (!editing || !dirty) {
      return;
    }
    addEventListener('beforeunload', warnBeforeUnload);
    return () => removeEventListener('beforeunload', warnBeforeUnload);
  });

  const toggle = async (workflow: WorkflowResponseDto, enabled: boolean) => {
    error = '';
    notice = '';
    try {
      if (enabled && !(await automationHasPin(draftFromWorkflow(workflow), pluginManager.methods))) {
        workflow.enabled = false;
        return;
      }
      const response = await updateWorkflow({ id: workflow.id, workflowUpdateDto: { enabled } });
      workflows = workflows.map((item) => (item.id === response.id ? response : item));
      notice = response.enabled ? $t('automation_turned_on_toast') : $t('automation_paused_toast');
    } catch (error_) {
      // the switch already moved; it goes back to what the server still has
      workflow.enabled = !enabled;
      error = getServerErrorMessage(error_) ?? $t('automation_toggle_failed');
    }
  };

  /** FL-1970: an automation that starts on a Frameleaf event has no photos to run on. */
  const runsOnEvent = (workflow: WorkflowResponseDto) =>
    pluginManager.eventTriggers.some((item) => item.trigger === draftFromWorkflow(workflow).trigger);

  /**
   * FL-1970: "Run once on my library", on or off: the saved automation runs once on the photos that match
   * now and stays as it is. It is always confirmed first, as in the editor (`libraryRunConfirmation`).
   */
  let running = false;
  const runOnce = async (workflow: WorkflowResponseDto) => {
    if (running) {
      return;
    }
    running = true;
    error = '';
    notice = '';
    try {
      if (
        !(await automationHasPin(draftFromWorkflow(workflow), pluginManager.methods)) ||
        !(await confirmFrameleaf(libraryRunConfirmation(draftFromWorkflow(workflow), pluginManager.methods, $t)))
      ) {
        return;
      }
      await runWorkflow({ id: workflow.id });
      notice = $t('automation_run_once_started', { values: { name: workflow.name || $t('automation_new') } });
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('automation_run_once_failed');
    } finally {
      running = false;
    }
  };

  /** FL-2119: a copy opens as an import does: off and not stored until it is saved, and without stored passwords. */
  const duplicate = async (workflow: WorkflowResponseDto) => {
    error = '';
    notice = '';
    try {
      const text = JSON.stringify(exportDocument(await getWorkflowForShare({ id: workflow.id })));
      const draft = importWorkflowFile(text, 0);
      const name = $t('frameleaf_studio_copy_name', { values: { name: workflow.name || $t('automation_new') } });
      editing = { draft: { ...draft, name: name.slice(0, 300), logging: workflow.logging }, imported: true };
      shown = 'new';
      navigate({ automation: 'new' });
      // the server never hands out a stored password, so the copy has none
      if (draftActions(draftFromWorkflow(workflow)).some((step) => step.storedSecrets.length > 0)) {
        toastManager.warning($t('automation_duplicate_secrets'));
      }
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('automation_duplicate_failed');
    }
  };

  /** FL-2119: the same question as in the editor; the row leaves the list in place. */
  const remove = async (workflow: WorkflowResponseDto) => {
    error = '';
    notice = '';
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
      workflows = workflows.filter((item) => item.id !== workflow.id);
      approvals = approvals.filter((item) => item.workflowId !== workflow.id);
      notice = $t('automation_deleted');
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('automation_delete_failed');
    }
  };

  const exportWorkflow = async (workflow: WorkflowResponseDto) => {
    error = '';
    try {
      downloadJson(exportDocument(await getWorkflowForShare({ id: workflow.id })), exportFileName(workflow.name));
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('automation_export_failed');
    }
  };

  let importInput = $state<HTMLInputElement>();
  const importFile = async (event: Event & { currentTarget: HTMLInputElement }) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) {
      return;
    }
    error = '';
    notice = '';
    try {
      // an imported automation arrives off; it is saved only when the person saves it, and until
      // then it is an unsaved new automation in the address and in the leaving guard
      editing = { draft: importWorkflowFile(await file.text(), file.size), imported: true };
      shown = 'new';
      navigate({ automation: 'new' });
    } catch (error_) {
      error = (error_ as Error).message;
    }
  };

  const issueReason = (workflow: WorkflowResponseDto) =>
    workflowIssueMessage(
      workflow.issues[0],
      workflowProblems(
        draftFromWorkflow(workflow),
        pluginManager.methods,
        pluginManager.triggers,
        pluginManager.eventTriggers,
      ),
    );
</script>

<input
  bind:this={importInput}
  type="file"
  accept="application/json,.json"
  hidden
  data-testid="automation-import-input"
  onchange={(event) => void importFile(event)}
/>

{#if editing}
  {#key editing}
    <AutomationEditor
      workflow={editing.workflow}
      draft={editing.draft}
      unsaved={editing.imported}
      others={workflows
        .filter((item) => item.id !== editing?.workflow?.id)
        .map((item) => ({ id: item.id, name: item.name }))}
      {onSaved}
      onBack={close}
      {onDeleted}
      onDirtyChange={(value) => (dirty = value)}
    />
  {/key}
{:else}
  <div class="automations fl2-page">
    <header class="head fl2-head">
      <div>
        <h1 class="fl-type-display">{$headingName($t('automation_title'))}</h1>
        <p>{$t('automation_intro')}</p>
      </div>
      <div class="head-actions">
        <AutomationViewSwitch
          view={$automationsView}
          label={$t('automation_view_home')}
          onChange={(view) => automationsView.set(view)}
        />
        <Button variant="primary" onclick={() => open()}>
          <Icon icon={mdiPlus} size="16" aria-hidden />
          {$t('automation_new')}
        </Button>
        <Menu label={$t('more')} align="end">
          {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" aria-hidden />{/snippet}
          <MenuItem onSelect={() => importInput?.click()}>{$headingName($t('automation_import'))}</MenuItem>
        </Menu>
      </div>
    </header>

    {#if error}<p role="alert" class="au-problem">{error}</p>{/if}
    {#if notice}<p role="status" class="au-muted">{notice}</p>{/if}

    {#if loaded && templates.length > 0}
      <AutomationSuggestions {templates} onChoose={chooseTemplate} />
    {/if}

    {#if groups.length > 0}
      <AutomationApprovals {groups} {onAnswered} />
    {/if}

    <section aria-labelledby="automations-yours">
      <h2 id="automations-yours">{$headingName($t('automation_yours'))}</h2>
      {#if !loaded}
        <ListSkeleton rows={3} />
      {:else if loadFailed}
        <InlineError compact message={$t('automation_load_failed')} onRetry={() => load()} />
      {:else if workflows.length === 0}
        <EmptyRow
          icon={mdiRobotOutline}
          title={$t('automation_empty_title')}
          message={$t('automation_empty_body')}
          action={{ label: $t('automation_new'), onClick: () => open() }}
        />
      {:else}
        <ul class="yours">
          {#each workflows as workflow (workflow.id)}
            {@const name = workflow.name || $t('automation_new')}
            {@const count = waiting[workflow.id] ?? 0}
            <li>
              <span class="icon" aria-hidden="true"><Icon icon={mdiRobotOutline} size="20" /></span>
              <button type="button" class="open" onclick={() => open(workflow)}>
                <strong>
                  {name}
                  {#if workflow.needsAdvanced}<span class="pill">{$t('automation_mode_advanced')}</span>{/if}
                  {#if count > 0}
                    <span class="pill quiet">{$t('automation_waiting_pill', { values: { count } })}</span>
                  {/if}
                </strong>
                <span class="au-muted">
                  {automationSummary(
                    draftFromWorkflow(workflow),
                    pluginManager.methods,
                    $t,
                    $locale ?? undefined,
                    userNames,
                  )}
                </span>
                <!-- On or off is the switch's to say; a line only appears for photos held while off, or something to fix -->
                {#if !workflow.enabled && count > 0}
                  <span class="au-muted">{$t('automation_waiting_held', { values: { count } })}</span>
                {/if}
                {#if workflow.issues.length > 0}
                  <span class="au-warning">{$t('automation_attention')} · {issueReason(workflow)}</span>
                {/if}
              </button>
              <Toggle
                label={$t('automation_switch_named', { values: { name } })}
                bind:checked={workflow.enabled}
                onLabel={$t('automation_on')}
                offLabel={$t('automation_off')}
                disabled={!workflow.enabled && workflow.issues.length > 0}
                onChange={(enabled) => void toggle(workflow, enabled)}
              />
              <Menu label={$t('automation_more_named', { values: { name } })} align="end">
                {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" aria-hidden />{/snippet}
                {#if !runsOnEvent(workflow) && workflow.issues.length === 0}
                  <MenuItem onSelect={() => void runOnce(workflow)}>{$headingName($t('automation_run_once'))}</MenuItem>
                {/if}
                <MenuItem onSelect={() => void duplicate(workflow)}>{$headingName($t('automation_duplicate'))}</MenuItem
                >
                <MenuItem onSelect={() => void exportWorkflow(workflow)}>{$headingName($t('export'))}</MenuItem>
                <MenuItem onSelect={() => void remove(workflow)}>{$headingName($t('delete'))}</MenuItem>
              </Menu>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if loaded && templates.length > 0}
      <AutomationTemplates {templates} onChoose={chooseTemplate} />
    {/if}
  </div>
{/if}

{#if asking}
  {#key asking}
    <AutomationBlanks
      template={asking}
      title={templateText(asking, $t).title}
      onContinue={continueTemplate}
      onCancel={cancelTemplate}
    />
  {/key}
{/if}

<style>
  /* prototype automations.css `.au-home`, `.au-head` and `.au-yours`, on the app's tokens */
  .automations {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-8);
    max-width: 1180px;
    margin: 0 auto;
    padding: var(--fl-space-6);
    color: var(--fl-text);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--fl-space-4);
  }
  h1 {
    margin: 0 0 var(--fl-space-2);
  }
  .head p {
    max-width: 60ch;
    margin: 0;
    color: var(--fl-muted);
  }
  .head-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
  }
  h2 {
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-headline);
  }
  .automations > p {
    margin: 0;
  }
  .yours {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .yours li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
  }
  .yours li + li {
    border-top: 1px solid var(--fl-border);
  }
  .icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .open {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .open {
    flex: 1;
  }
  .open:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .open strong {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  /* prototype automations.css `.au-pill.ai`: an automation only Advanced can show */
  .pill {
    display: inline-flex;
    align-items: center;
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-ai-soft);
    color: var(--fl-ai);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    vertical-align: middle;
  }
  /* prototype `.au-pill.quiet`: photos waiting in the automation */
  .pill.quiet {
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  @media (max-width: 640px) {
    .automations {
      gap: var(--fl-space-6);
      padding: var(--fl-space-4);
    }
    .head {
      flex-direction: column;
      align-items: stretch;
    }
    .head-actions {
      justify-content: space-between;
    }
    .icon {
      display: none;
    }
  }
</style>
