<script lang="ts">
  /**
   * The actions inside the "Do this" card of the Automations editor (FL-1969, prototype Automations.jsx
   * `CardBuilder`): each action is a card with its settings, move and remove buttons, and "Add an action"
   * opens a searchable list of every installed method that is not a filter. Moving only reorders the
   * actions (a filter step keeps its place); a step is never rewritten except by editing its own settings,
   * so its switch, extra fields and stored credentials survive. A step whose method is not installed is
   * kept as it is, named only as "not available". Each action has its own on/off switch; one that is off
   * stays in place, dimmed, with "Off" beside its switch.
   *
   * FL-1978: under the actions the list offers the blocks only Advanced can show; picking one adds it and
   * the automation opens in Advanced.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowParameter from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import { ADVANCED_BLOCK_ICONS, advancedBlockLabel } from '$lib/frameleaf/automation-canvas';
  import { automationParts, moveAction } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import {
    findMethod,
    isFilterMethod,
    methodSchema,
    schemaDefaults,
    WORKFLOW_BLOCK_KINDS,
    type WorkflowBlockKind,
    type WorkflowDraft,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import type { PluginMethodResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronDown, mdiChevronUp, mdiClose, mdiFlashOutline, mdiLockOutline, mdiPlus } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    draft,
    methods,
    problems = [],
    onAdvancedBlock,
    onChange,
  }: {
    draft: WorkflowDraft;
    methods: PluginMethodResponseDto[];
    /** The draft's problems; those at an installed action show under it. */
    problems?: WorkflowProblem[];
    /** Adds a block only Advanced can show; without it (an automation an event starts) none is offered. */
    onAdvancedBlock?: (kind: WorkflowBlockKind) => void;
    onChange: (draft: WorkflowDraft) => void;
  } = $props();

  const uid = $props.id();
  let adding = $state(false);
  let query = $state('');
  let search = $state<HTMLInputElement>();
  let addButton = $state<HTMLButtonElement>();

  const actions = $derived(automationParts(draft, methods).actions);
  const choices = $derived(
    methods
      .filter((method) => !isFilterMethod(method))
      .filter((method) => method.title.toLowerCase().includes(query.trim().toLowerCase())),
  );

  const advanced = $derived(
    onAdvancedBlock
      ? WORKFLOW_BLOCK_KINDS.map((kind) => ({ kind, label: advancedBlockLabel(kind, $t) })).filter(({ label }) =>
          label.toLowerCase().includes(query.trim().toLowerCase()),
        )
      : [],
  );

  /** The list opens with the cursor in its search field. */
  const openPicker = async () => {
    adding = true;
    query = '';
    await tick();
    search?.focus();
  };

  /** Closing the list, by a pick or by Escape, puts the cursor back on "Add an action". */
  const closePicker = async () => {
    adding = false;
    query = '';
    await tick();
    addButton?.focus();
  };

  const add = (method: PluginMethodResponseDto) => {
    void closePicker();
    onChange({
      ...draft,
      steps: [
        ...draft.steps,
        {
          method: method.key,
          config: schemaDefaults(methodSchema(method)) as Record<string, unknown>,
          enabled: true,
          extra: {},
          storedSecrets: [],
        },
      ],
    });
  };

  const setEnabled = (index: number, enabled: boolean) =>
    onChange({ ...draft, steps: draft.steps.map((step, other) => (other === index ? { ...step, enabled } : step)) });

  const remove = (index: number) => onChange({ ...draft, steps: draft.steps.filter((_, other) => other !== index) });

  const setConfig = (index: number, config: unknown) =>
    onChange({
      ...draft,
      steps: draft.steps.map((step, other) =>
        other === index ? { ...step, config: config as Record<string, unknown> } : step,
      ),
    });
</script>

{#if actions.length > 0}
  <ol class="actions">
    {#each actions as { index, step }, position (index)}
      {@const method = findMethod(methods, step.method)}
      {@const title = method?.title ?? $t('automation_summary_unavailable_action')}
      <li class="action" class:au-off={!step.enabled}>
        <div class="head">
          <span class="number" aria-hidden="true">{position + 1}</span>
          <Icon icon={mdiFlashOutline} size="18" aria-hidden />
          <span class="title">{method ? title : $t('automation_action_unavailable')}</span>
          <span class="grow"></span>
          <Toggle
            label={$t('automation_switch_named', { values: { name: title } })}
            checked={step.enabled}
            onLabel={$t('automation_on')}
            offLabel={$t('automation_off')}
            onChange={(enabled) => setEnabled(index, enabled)}
          />
          {#if method}
            <span class="move">
              <IconButton
                label={$t('automation_action_move_up', { values: { name: title } })}
                disabled={position === 0}
                onclick={() => onChange(moveAction(draft, methods, position, position - 1))}
              >
                <Icon icon={mdiChevronUp} size="18" />
              </IconButton>
              <IconButton
                label={$t('automation_action_move_down', { values: { name: title } })}
                disabled={position === actions.length - 1}
                onclick={() => onChange(moveAction(draft, methods, position, position + 1))}
              >
                <Icon icon={mdiChevronDown} size="18" />
              </IconButton>
            </span>
          {/if}
          {#if method}
            <IconButton
              label={$t('automation_action_remove', { values: { name: title } })}
              onclick={() => remove(index)}
            >
              <Icon icon={mdiClose} size="18" />
            </IconButton>
          {:else}
            <Button
              variant="quiet"
              label={$t('automation_action_remove', { values: { name: title } })}
              onclick={() => remove(index)}>{$t('automation_action_remove_short')}</Button
            >
          {/if}
        </div>
        {#if method}
          {#each problems.filter((problem) => problem.step === index) as problem, i (i)}
            <p class="au-problem">{problem.message}</p>
          {/each}
          {#if Object.keys(methodSchema(method).properties ?? {}).length > 0}
            <WorkflowParameter
              schema={methodSchema(method)}
              value={step.config ?? {}}
              label={title}
              storedSecrets={step.storedSecrets}
              onChange={(config) => setConfig(index, config)}
            />
          {/if}
        {/if}
      </li>
    {/each}
  </ol>
{/if}

<button
  bind:this={addButton}
  type="button"
  class="fl-control au-link"
  aria-pressed={adding}
  onclick={() => void (adding ? closePicker() : openPicker())}
>
  <Icon icon={mdiPlus} size="16" aria-hidden />
  <span id="{uid}-add">{$t('automation_add_action')}</span>
</button>

{#if adding}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="picker"
    onkeydown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        void closePicker();
      }
    }}
  >
    <input
      bind:this={search}
      bind:value={query}
      type="search"
      aria-label={$t('automation_action_search')}
      placeholder={$t('automation_action_search')}
    />
    {#if choices.length > 0}
      <div class="choices" role="group" aria-labelledby="{uid}-add">
        {#each choices as method (method.key)}
          <button type="button" onclick={() => add(method)}>
            <Icon icon={mdiFlashOutline} size="18" aria-hidden />
            {method.title}
          </button>
        {/each}
      </div>
    {:else}
      <p class="au-muted">{$t('automation_action_none')}</p>
    {/if}
    {#if advanced.length > 0}
      <p class="note" id="{uid}-advanced">
        <Icon icon={mdiLockOutline} size="14" aria-hidden />
        {$t('automation_picker_advanced_note')}
      </p>
      <div class="choices advanced" role="group" aria-labelledby="{uid}-advanced">
        {#each advanced as block (block.kind)}
          <button
            type="button"
            onclick={() => {
              adding = false;
              query = '';
              onAdvancedBlock?.(block.kind);
            }}
          >
            <Icon icon={ADVANCED_BLOCK_ICONS[block.kind]} size="18" aria-hidden />
            {block.label}
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .actions {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .action {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
  }
  .head {
    display: flex;
    /* the title gives way; the switch and Remove stay on its line, on a phone too */
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-height);
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .title {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .number {
    display: grid;
    place-items: center;
    flex: none;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--fl-raised);
    font-size: var(--fl-font-micro);
    font-weight: 700;
  }
  .action.au-off {
    background: transparent;
  }
  .action.au-off > :not(.head),
  .action.au-off .title,
  .action.au-off .number {
    opacity: 0.6;
  }
  .move {
    display: inline-flex;
    gap: var(--fl-space-2);
  }
  .picker {
    display: grid;
    gap: var(--fl-space-3);
  }
  input {
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
  }
  input:focus-visible,
  .choices button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .choices {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
    gap: var(--fl-space-2);
  }
  .choices button {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .choices button:hover {
    border-color: var(--fl-accent);
  }
  /* prototype automations.css `.au-picker-note` and `.au-picker.advanced` */
  .note {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .choices.advanced button {
    border-style: dashed;
    color: var(--fl-muted);
  }
  .choices.advanced button:hover {
    border-color: var(--fl-ai);
    color: var(--fl-text);
  }
  /* the mock hides the move buttons on phones; the remove button stays */
  @media (max-width: 640px) {
    .move {
      display: none;
    }
  }
</style>
