<script lang="ts">
  /**
   * The settings of the block selected on the Advanced canvas (FL-1978, prototype Automations.jsx
   * `Inspector`). Each panel writes the block's own `config`, the server's contract: a wait's length, who
   * to ask, a saved value's name. An action shows its ordinary parameters. Start and Photos are the
   * editor's own (it passes them to the canvas), so they are not here.
   */
  import AutomationPathCondition from './AutomationPathCondition.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowParameter from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import {
    formatLimit,
    formatWait,
    parseLimit,
    parseWait,
    pathLabel,
    unitWords,
  } from '$lib/frameleaf/automation-canvas';
  import {
    addSwitchPath,
    hasOtherwisePath,
    removeSwitchPath,
    toggleSwitchOtherwise,
  } from '$lib/frameleaf/automation-tree';
  import '$lib/frameleaf/automations.css';
  import {
    findMethod,
    isDraftBlock,
    methodSchema,
    WORKFLOW_VALUE_MAX,
    type WorkflowDraftBlock,
    type WorkflowDraftNode,
    type WorkflowDraftPath,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import type { PluginMethodResponseDto, WorkflowSourceDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose, mdiPlus } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    node,
    title,
    methods,
    problems = [],
    values = [],
    others = [],
    timezone,
    loadFailed = false,
    retrying = false,
    onRetry,
    onChange,
  }: {
    node: WorkflowDraftNode;
    /** The block's name, as its heading says it. */
    title: string;
    methods: PluginMethodResponseDto[];
    /** The problems of this block alone. */
    problems?: WorkflowProblem[];
    /** The names this block can use as `{{name}}`. */
    values?: string[];
    /** The person's other automations, for Run another automation. */
    others?: ReadonlyArray<{ id: string; name: string | null }>;
    timezone: string | null;
    loadFailed?: boolean;
    retrying?: boolean;
    onRetry?: () => void;
    onChange: (node: WorkflowDraftNode) => void;
  } = $props();

  const block = $derived(isDraftBlock(node) ? node : undefined);
  const step = $derived(isDraftBlock(node) ? undefined : node);
  const config = $derived(block?.config ?? {});
  const method = $derived(step ? findMethod(methods, step.method) : undefined);
  const words = $derived(unitWords($t));

  /** Sets (or with `undefined`, removes) settings; a block left with none has no `config`. */
  const setConfig = (target: WorkflowDraftBlock, patch: Record<string, unknown>) => {
    const next = Object.fromEntries(
      Object.entries({ ...target.config, ...patch }).filter(([, value]) => value !== undefined),
    );
    const { config: _, ...rest } = target;
    return Object.keys(next).length > 0 ? { ...rest, config: next } : rest;
  };
  const setPath = (target: WorkflowDraftBlock, index: number, patch: Partial<WorkflowDraftPath>) => ({
    ...target,
    paths: target.paths.map((path, at) => (at === index ? { ...path, ...patch } : path)),
  });

  /** What is being typed into Wait or At most; null shows the stored settings as text. */
  let typed = $state<string | null>(null);
  const typeInto = (target: WorkflowDraftBlock, text: string) => {
    typed = text;
    const read = target.kind === 'wait' ? parseWait(text, words) : parseLimit(text, words);
    // text that cannot be read leaves the block without settings, which the editor reports as a problem
    const { config: _, ...rest } = target;
    onChange(read ? { ...rest, config: read } : { ...rest, config: {} });
  };

  /** The text field of an action a value goes into: the one last typed in, else the first. */
  let parameters = $state<HTMLElement>();
  let lastField: HTMLInputElement | HTMLTextAreaElement | undefined;
  const TEXT_FIELDS = 'input[type="text"], input:not([type]), textarea';
  const hasTextField = $derived.by(() => {
    void step?.config;
    return !!parameters?.querySelector(TEXT_FIELDS);
  });
  const insertValue = (name: string) => {
    const field =
      lastField && parameters?.contains(lastField)
        ? lastField
        : parameters?.querySelector<HTMLInputElement | HTMLTextAreaElement>(TEXT_FIELDS);
    if (!field) {
      return;
    }
    field.value = `${field.value} {{${name}}}`.trim();
    // the parameter editor listens for typing (a field) or a finished edit (a list)
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    field.focus();
  };
</script>

{#snippet valueChips(onPick: (name: string) => void)}
  <div class="vars" role="group" aria-label={$t('automation_canvas_insert_value')}>
    {#each values as name (name)}
      <button type="button" onclick={() => onPick(name)}>{`{{${name}}}`}</button>
    {/each}
  </div>
{/snippet}

{#each problems as problem, i (i)}
  <p class={problem.unavailable ? 'au-warning' : 'au-problem'}>{problem.message}</p>
{/each}

{#if step}
  <Toggle
    label={$t('automation_switch_named', { values: { name: title } })}
    checked={step.enabled}
    onLabel={$t('automation_on')}
    offLabel={$t('automation_off')}
    onChange={(enabled) => onChange({ ...step, enabled })}
  />
  {#if method && Object.keys(methodSchema(method).properties ?? {}).length > 0}
    <div
      class="parameters"
      bind:this={parameters}
      onfocusin={(event) => {
        if (event.target instanceof HTMLElement && event.target.matches(TEXT_FIELDS)) {
          lastField = event.target as HTMLInputElement | HTMLTextAreaElement;
        }
      }}
    >
      <WorkflowParameter
        schema={methodSchema(method)}
        value={step.config ?? {}}
        label={title}
        storedSecrets={step.storedSecrets}
        onChange={(next) => onChange({ ...step, config: next as Record<string, unknown> })}
      />
    </div>
    {#if hasTextField}
      {@render valueChips(insertValue)}
    {/if}
  {/if}
  <p class="au-muted">{$t('automation_canvas_action_help')}</p>
{:else if block?.kind === 'split'}
  {@const answer = config.on === 'answer'}
  <label>
    {$t('automation_path_if')}
    <select
      value={answer ? 'answer' : 'conditions'}
      onchange={(event) =>
        onChange(
          event.currentTarget.value === 'answer'
            ? // it then follows an Ask me first block: every photo I said yes to goes down Yes
              setPath(setConfig(block, { on: 'answer' }), 0, { source: { filter: {} } })
            : setConfig(block, { on: undefined }),
        )}
    >
      <option value="conditions">{$t('automation_split_on_conditions')}</option>
      <option value="answer">{$t('automation_split_on_answer')}</option>
    </select>
  </label>
  {#if !answer && block.paths[0]?.source}
    <AutomationPathCondition
      source={block.paths[0].source}
      {timezone}
      {loadFailed}
      {retrying}
      {onRetry}
      onChange={(source: WorkflowSourceDto) => onChange(setPath(block, 0, { source }))}
    />
  {/if}
  <p class="au-muted">{$t('automation_split_help')}</p>
{:else if block?.kind === 'switch'}
  <label>
    {$t('automation_switch_by')}
    <input
      type="text"
      maxlength={200}
      value={block.name ?? ''}
      oninput={(event) => onChange({ ...block, name: event.currentTarget.value || null })}
    />
  </label>
  <div class="cases">
    {#each block.paths as path, index (path.id ?? index)}
      <div class="case">
        <span class="number" aria-hidden="true">{index + 1}</span>
        <input
          type="text"
          maxlength={200}
          aria-label={$t('automation_path_number', { values: { number: index + 1 } })}
          placeholder={pathLabel(block, { ...path, name: null }, index, $t)}
          value={path.name ?? ''}
          oninput={(event) => onChange(setPath(block, index, { name: event.currentTarget.value || null }))}
        />
        {#if block.paths.length > 2}
          <IconButton
            label={$t('automation_path_remove', { values: { number: index + 1 } })}
            onclick={() => onChange(removeSwitchPath(block, index))}
          >
            <Icon icon={mdiClose} size="16" />
          </IconButton>
        {/if}
      </div>
      {#if path.source}
        <AutomationPathCondition
          source={path.source}
          {timezone}
          {loadFailed}
          {retrying}
          {onRetry}
          onChange={(source: WorkflowSourceDto) => onChange(setPath(block, index, { source }))}
        />
      {:else}
        <p class="au-muted">{$t('automation_path_otherwise_help')}</p>
      {/if}
    {/each}
    <button type="button" class="fl-control au-link" onclick={() => onChange(addSwitchPath(block))}>
      <Icon icon={mdiPlus} size="16" aria-hidden />
      {$t('automation_path_add')}
    </button>
    {#if !hasOtherwisePath(block)}
      <button type="button" class="fl-control au-link" onclick={() => onChange(toggleSwitchOtherwise(block))}>
        <Icon icon={mdiPlus} size="16" aria-hidden />
        {$t('automation_path_add_otherwise')}
      </button>
    {/if}
  </div>
{:else if block?.kind === 'wait'}
  <label>
    {$t('automation_block_wait')}
    <input
      type="text"
      value={typed ?? formatWait(config, $t, $locale ?? undefined)}
      oninput={(event) => typeInto(block, event.currentTarget.value)}
      onblur={() => (typed = parseWait(typed ?? '', words) ? null : typed)}
    />
  </label>
  <p class="au-muted">{$t('automation_wait_help')}</p>
{:else if block?.kind === 'ask'}
  <label>
    {$t('automation_ask_by')}
    <select
      value={['email', 'both'].includes(config.by as string) ? (config.by as string) : 'notification'}
      onchange={(event) => onChange(setConfig(block, { by: event.currentTarget.value }))}
    >
      <option value="notification">{$t('automation_ask_notification')}</option>
      <option value="email">{$t('automation_ask_email')}</option>
      <option value="both">{$t('automation_ask_both')}</option>
    </select>
  </label>
  <label>
    {$t('automation_ask_timeout')}
    <select
      value={String([1, 7].includes(config.days as number) ? config.days : 3)}
      onchange={(event) => onChange(setConfig(block, { days: Number(event.currentTarget.value) }))}
    >
      {#each [1, 3, 7] as days (days)}
        <option value={String(days)}>{$t('automation_wait_days', { values: { count: days } })}</option>
      {/each}
    </select>
  </label>
  <p class="au-muted">{$t('automation_ask_help')}</p>
{:else if block?.kind === 'limit'}
  <label>
    {$t('automation_block_limit')}
    <input
      type="text"
      value={typed ?? formatLimit(config, $t)}
      oninput={(event) => typeInto(block, event.currentTarget.value)}
      onblur={() => (typed = parseLimit(typed ?? '', words) ? null : typed)}
    />
  </label>
{:else if block?.kind === 'setVar'}
  {@const value = typeof config.value === 'string' ? config.value : ''}
  <label>
    {$t('automation_set_var_name')}
    <input
      type="text"
      maxlength={40}
      autocapitalize="off"
      spellcheck="false"
      value={typeof config.name === 'string' ? config.name : ''}
      oninput={(event) => onChange(setConfig(block, { name: event.currentTarget.value.trim() }))}
    />
  </label>
  <label>
    {$t('automation_set_var_value')}
    <input
      type="text"
      maxlength={WORKFLOW_VALUE_MAX}
      {value}
      oninput={(event) => onChange(setConfig(block, { value: event.currentTarget.value }))}
    />
  </label>
  {@render valueChips((name) =>
    onChange(setConfig(block, { value: `${value} {{${name}}}`.trim().slice(0, WORKFLOW_VALUE_MAX) })),
  )}
  <p class="au-muted">{$t('automation_set_var_help')}</p>
{:else if block?.kind === 'run'}
  {@const chosen = typeof config.workflowId === 'string' ? config.workflowId : ''}
  <label>
    {$t('automation_run_label')}
    <select value={chosen} onchange={(event) => onChange(setConfig(block, { workflowId: event.currentTarget.value }))}>
      <option value="">{$t('automation_run_choose')}</option>
      {#if chosen && others.every((other) => other.id !== chosen)}
        <option value={chosen}>{$t('automation_run_missing')}</option>
      {/if}
      {#each others as other (other.id)}
        <option value={other.id}>{other.name || $t('automation_new')}</option>
      {/each}
    </select>
  </label>
{:else if block?.kind === 'onError'}
  {@const retries = typeof config.retries === 'number' ? config.retries : 2}
  <label>
    {$t('automation_on_error_retries')}
    <select
      value={String(retries)}
      onchange={(event) => onChange(setConfig(block, { retries: Number(event.currentTarget.value) }))}
    >
      {#each [...new Set([0, 2, 5, retries])].sort((a, b) => a - b) as times (times)}
        <option value={String(times)}>
          {times === 0 ? $t('automation_on_error_none') : $t('automation_on_error_times', { values: { count: times } })}
        </option>
      {/each}
    </select>
  </label>
  <p class="au-muted">{$t('automation_on_error_help')}</p>
{/if}

<style>
  /* prototype automations.css `.au-inspector label`, `.au-vars`, `.au-cases`, on the app's tokens */
  label {
    display: grid;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  select,
  input[type='text'] {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-size);
  }
  select:focus-visible,
  input:focus-visible,
  .vars button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  p {
    margin: 0;
  }
  .parameters {
    display: grid;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  .vars {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-1);
  }
  .vars button {
    min-height: 28px;
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-canvas);
    color: var(--fl-ai);
    font: inherit;
    font-size: var(--fl-font-micro);
    cursor: pointer;
  }
  .vars button:hover {
    border-color: var(--fl-ai);
  }
  .cases {
    display: grid;
    gap: var(--fl-space-2);
  }
  .case {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .case input {
    flex: 1;
  }
  .number {
    display: grid;
    flex: none;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: var(--fl-font-micro);
    font-weight: 700;
  }
</style>
