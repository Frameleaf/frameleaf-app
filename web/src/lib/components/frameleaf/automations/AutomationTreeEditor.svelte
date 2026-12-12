<script lang="ts">
  /**
   * Recursive tree editor for Advanced automations (FL-1975): actions, `split` ("If / otherwise")
   * blocks, and `switch` ("Choose a path") blocks. Renders cleanly at the root of the "Do this"
   * card and recursively inside every branch path.
   */
  import AutomationPathCondition from './AutomationPathCondition.svelte';
  import AutomationTreeEditor from './AutomationTreeEditor.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import WorkflowParameter from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import {
    addSwitchPath,
    createSplitBlock,
    createSwitchBlock,
    hasOtherwisePath,
    MAX_TREE_UI_DEPTH,
    moveListItem,
    moveSwitchPath,
    removeSwitchPath,
    toggleSwitchOtherwise,
  } from '$lib/frameleaf/automation-tree';
  import '$lib/frameleaf/automations.css';
  import {
    findMethod,
    isDraftBlock,
    isFilterMethod,
    methodSchema,
    schemaDefaults,
    WORKFLOW_LIMITS,
    type WorkflowDraftBlock,
    type WorkflowDraftNode,
    type WorkflowDraftPath,
    type WorkflowDraftStep,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import type { PluginMethodResponseDto, WorkflowSourceDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCallSplit,
    mdiChevronDown,
    mdiChevronUp,
    mdiClose,
    mdiFlashOutline,
    mdiPlus,
    mdiSourceBranch,
  } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    nodes,
    methods,
    problems = [],
    actionIndices,
    totalNodes,
    allowBlocks = true,
    depth = 0,
    timezone,
    loadFailed = false,
    retrying = false,
    onRetry,
    onChange,
  }: {
    nodes: WorkflowDraftNode[];
    methods: PluginMethodResponseDto[];
    problems?: WorkflowProblem[];
    /** Maps each action step object in the tree to its flat DFS pre-order index. */
    actionIndices: Map<WorkflowDraftStep, number>;
    /** Total actions + blocks across the whole tree (for the 100-node limit). */
    totalNodes: number;
    /** Blocks require a photo trigger; Frameleaf event triggers cannot branch. */
    allowBlocks?: boolean;
    /** Nesting depth (0 at root). */
    depth?: number;
    timezone: string | null;
    loadFailed?: boolean;
    retrying?: boolean;
    onRetry?: () => void;
    onChange: (nodes: WorkflowDraftNode[]) => void;
  } = $props();

  const uid = $props.id();
  let adding = $state(false);
  let query = $state('');
  let search = $state<HTMLInputElement>();
  let addButton = $state<HTMLButtonElement>();

  const choices = $derived(
    methods
      .filter((method) => !isFilterMethod(method))
      .filter((method) => method.title.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const atLimit = $derived(totalNodes >= WORKFLOW_LIMITS.steps);
  const canAddBlock = $derived(allowBlocks && depth < MAX_TREE_UI_DEPTH && !atLimit);

  const openPicker = async () => {
    adding = true;
    query = '';
    await tick();
    search?.focus();
  };

  const closePicker = async () => {
    adding = false;
    query = '';
    await tick();
    addButton?.focus();
  };

  const addAction = (method: PluginMethodResponseDto) => {
    void closePicker();
    onChange([
      ...nodes,
      {
        method: method.key,
        config: schemaDefaults(methodSchema(method)) as Record<string, unknown>,
        enabled: true,
        extra: {},
        storedSecrets: [],
      },
    ]);
  };

  const addBlock = (kind: 'split' | 'switch') => {
    onChange([...nodes, kind === 'split' ? createSplitBlock() : createSwitchBlock()]);
  };

  const replaceNode = (index: number, next: WorkflowDraftNode) =>
    onChange(nodes.map((node, other) => (other === index ? next : node)));

  const removeNode = (index: number) => onChange(nodes.filter((_, other) => other !== index));

  const moveNode = (from: number, to: number) => onChange(moveListItem(nodes, from, to));

  const updatePath = (
    blockIndex: number,
    block: WorkflowDraftBlock,
    pathIndex: number,
    patch: Partial<WorkflowDraftPath>,
  ) => {
    replaceNode(blockIndex, {
      ...block,
      paths: block.paths.map((path, index) => (index === pathIndex ? { ...path, ...patch } : path)),
    });
  };

  const pathProblems = (block: WorkflowDraftBlock) =>
    block.id ? problems.filter((problem) => problem.blockId === block.id) : [];

  const isOtherwisePath = (block: WorkflowDraftBlock, path: WorkflowDraftPath, pathIndex: number) =>
    path.source === null && pathIndex === block.paths.length - 1;

  const isVisibleAction = (node: WorkflowDraftNode) =>
    isDraftBlock(node) || !isFilterMethod(findMethod(methods, node.method));
</script>

{#if nodes.some((node) => isVisibleAction(node))}
  <ol class="tree-nodes">
    {#each nodes as node, position (isDraftBlock(node) ? (node.id ?? `block-${position}`) : (node.id ?? `step-${position}`))}
      {#if isDraftBlock(node)}
        {@const block = node}
        {@const blockTitle =
          block.kind === 'split'
            ? $t('automation_block_split')
            : block.kind === 'switch'
              ? $t('automation_block_switch')
              : $t('automation_block_unknown', { values: { kind: block.kind } })}
        {@const blockErrors = pathProblems(block)}
        <li class="block-card" class:unknown-block={block.kind !== 'split' && block.kind !== 'switch'}>
          <div class="head">
            <span class="block-badge">
              <Icon icon={block.kind === 'switch' ? mdiCallSplit : mdiSourceBranch} size="16" aria-hidden />
              {blockTitle}
            </span>
            {#if block.kind === 'split' || block.kind === 'switch'}
              <input
                type="text"
                class="block-name"
                maxlength={200}
                aria-label={$t('automation_block_name')}
                placeholder={$t('automation_block_name_placeholder')}
                value={block.name ?? ''}
                oninput={(event) => replaceNode(position, { ...block, name: event.currentTarget.value.trim() || null })}
              />
            {/if}
            <span class="grow"></span>
            <span class="move">
              <IconButton
                label={$t('automation_action_move_up', { values: { name: blockTitle } })}
                disabled={position === 0}
                onclick={() => moveNode(position, position - 1)}
              >
                <Icon icon={mdiChevronUp} size="18" />
              </IconButton>
              <IconButton
                label={$t('automation_action_move_down', { values: { name: blockTitle } })}
                disabled={position === nodes.length - 1}
                onclick={() => moveNode(position, position + 1)}
              >
                <Icon icon={mdiChevronDown} size="18" />
              </IconButton>
            </span>
            <IconButton
              label={$t('automation_block_remove', { values: { name: blockTitle } })}
              onclick={() => removeNode(position)}
            >
              <Icon icon={mdiClose} size="18" />
            </IconButton>
          </div>

          {#each blockErrors as problem, i (i)}
            <p class={problem.unavailable ? 'au-warning' : 'au-problem'}>{problem.message}</p>
          {/each}

          {#if block.kind === 'split' || block.kind === 'switch'}
            <div class="paths">
              {#each block.paths as path, pathIndex (path.id ?? `path-${pathIndex}`)}
                {@const otherwise = isOtherwisePath(block, path, pathIndex)}
                {@const conditionalCount = hasOtherwisePath(block) ? block.paths.length - 1 : block.paths.length}
                <div class="path-lane" class:otherwise>
                  <div class="path-head">
                    {#if block.kind === 'split'}
                      <span class="path-label">
                        {otherwise ? $t('automation_path_otherwise') : $t('automation_path_if')}
                      </span>
                    {:else if otherwise}
                      <span class="path-label">{$t('automation_path_otherwise')}</span>
                    {:else}
                      <input
                        type="text"
                        class="path-name"
                        maxlength={200}
                        aria-label={$t('automation_path_name', { values: { number: pathIndex + 1 } })}
                        placeholder={$t('automation_path_number', { values: { number: pathIndex + 1 } })}
                        value={path.name ?? ''}
                        oninput={(event) =>
                          updatePath(position, block, pathIndex, { name: event.currentTarget.value.trim() || null })}
                      />
                    {/if}
                    <span class="grow"></span>
                    {#if block.kind === 'switch' && !otherwise}
                      <span class="move">
                        <IconButton
                          label={$t('automation_path_move_up', { values: { number: pathIndex + 1 } })}
                          disabled={pathIndex === 0}
                          onclick={() => replaceNode(position, moveSwitchPath(block, pathIndex, pathIndex - 1))}
                        >
                          <Icon icon={mdiChevronUp} size="16" />
                        </IconButton>
                        <IconButton
                          label={$t('automation_path_move_down', { values: { number: pathIndex + 1 } })}
                          disabled={pathIndex >= conditionalCount - 1}
                          onclick={() => replaceNode(position, moveSwitchPath(block, pathIndex, pathIndex + 1))}
                        >
                          <Icon icon={mdiChevronDown} size="16" />
                        </IconButton>
                      </span>
                    {/if}
                    {#if block.kind === 'switch' && block.paths.length > 2}
                      <IconButton
                        label={otherwise
                          ? $t('automation_path_remove_otherwise')
                          : $t('automation_path_remove', { values: { number: pathIndex + 1 } })}
                        onclick={() => replaceNode(position, removeSwitchPath(block, pathIndex))}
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
                      onChange={(source: WorkflowSourceDto) => updatePath(position, block, pathIndex, { source })}
                    />
                  {:else}
                    <p class="au-muted">{$t('automation_path_otherwise_help')}</p>
                  {/if}

                  <div class="path-steps">
                    <AutomationTreeEditor
                      nodes={path.steps}
                      {methods}
                      {problems}
                      {actionIndices}
                      {totalNodes}
                      {allowBlocks}
                      depth={depth + 1}
                      {timezone}
                      {loadFailed}
                      {retrying}
                      {onRetry}
                      onChange={(steps) => updatePath(position, block, pathIndex, { steps })}
                    />
                  </div>
                </div>
              {/each}
            </div>

            {#if block.kind === 'switch'}
              <div class="au-row">
                <button
                  type="button"
                  class="fl-control au-link"
                  onclick={() => replaceNode(position, addSwitchPath(block))}
                >
                  <Icon icon={mdiPlus} size="16" aria-hidden />
                  {$t('automation_path_add')}
                </button>
                {#if !hasOtherwisePath(block)}
                  <button
                    type="button"
                    class="fl-control au-link"
                    onclick={() => replaceNode(position, toggleSwitchOtherwise(block))}
                  >
                    <Icon icon={mdiPlus} size="16" aria-hidden />
                    {$t('automation_path_add_otherwise')}
                  </button>
                {/if}
              </div>
            {/if}
          {/if}
        </li>
      {:else if isVisibleAction(node)}
        {@const step = node}
        {@const flatIndex = actionIndices.get(step) ?? -1}
        {@const method = findMethod(methods, step.method)}
        {@const title = method?.title ?? $t('automation_summary_unavailable_action')}
        <li class="action" class:au-off={!step.enabled}>
          <div class="head">
            <span class="number" aria-hidden="true">{flatIndex + 1}</span>
            <Icon icon={mdiFlashOutline} size="18" aria-hidden />
            <span class="title">{method ? title : $t('automation_action_unavailable')}</span>
            <span class="grow"></span>
            <Toggle
              label={$t('automation_switch_named', { values: { name: title } })}
              checked={step.enabled}
              onLabel={$t('automation_on')}
              offLabel={$t('automation_off')}
              onChange={(enabled) => replaceNode(position, { ...step, enabled })}
            />
            {#if method}
              <span class="move">
                <IconButton
                  label={$t('automation_action_move_up', { values: { name: title } })}
                  disabled={position === 0}
                  onclick={() => moveNode(position, position - 1)}
                >
                  <Icon icon={mdiChevronUp} size="18" />
                </IconButton>
                <IconButton
                  label={$t('automation_action_move_down', { values: { name: title } })}
                  disabled={position === nodes.length - 1}
                  onclick={() => moveNode(position, position + 1)}
                >
                  <Icon icon={mdiChevronDown} size="18" />
                </IconButton>
              </span>
            {/if}
            {#if method}
              <IconButton
                label={$t('automation_action_remove', { values: { name: title } })}
                onclick={() => removeNode(position)}
              >
                <Icon icon={mdiClose} size="18" />
              </IconButton>
            {:else}
              <Button
                variant="quiet"
                label={$t('automation_action_remove', { values: { name: title } })}
                onclick={() => removeNode(position)}
              >
                {$t('automation_action_remove_short')}
              </Button>
            {/if}
          </div>
          {#if method}
            {#each problems.filter((problem) => problem.step === flatIndex) as problem, i (i)}
              <p class="au-problem">{problem.message}</p>
            {/each}
            {#if Object.keys(methodSchema(method).properties ?? {}).length > 0}
              <WorkflowParameter
                schema={methodSchema(method)}
                value={step.config ?? {}}
                label={title}
                storedSecrets={step.storedSecrets}
                onChange={(config) => replaceNode(position, { ...step, config: config as Record<string, unknown> })}
              />
            {/if}
          {/if}
        </li>
      {/if}
    {/each}
  </ol>
{/if}

<div class="au-row add-bar">
  <button
    bind:this={addButton}
    type="button"
    class="fl-control au-link"
    disabled={atLimit}
    aria-pressed={adding}
    onclick={() => void (adding ? closePicker() : openPicker())}
  >
    <Icon icon={mdiPlus} size="16" aria-hidden />
    <span id="{uid}-add">{$t('automation_add_action')}</span>
  </button>

  {#if canAddBlock}
    <button type="button" class="fl-control au-link" onclick={() => addBlock('split')}>
      <Icon icon={mdiSourceBranch} size="16" aria-hidden />
      {$t('automation_add_split')}
    </button>
    <button type="button" class="fl-control au-link" onclick={() => addBlock('switch')}>
      <Icon icon={mdiCallSplit} size="16" aria-hidden />
      {$t('automation_add_switch')}
    </button>
  {/if}
</div>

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
          <button type="button" onclick={() => addAction(method)}>
            <Icon icon={mdiFlashOutline} size="18" aria-hidden />
            {method.title}
          </button>
        {/each}
      </div>
    {:else}
      <p class="au-muted">{$t('automation_action_none')}</p>
    {/if}
  </div>
{/if}

<style>
  .tree-nodes {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .action,
  .block-card {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
  }
  .block-card {
    border-color: var(--fl-border-strong, var(--fl-border));
    background: var(--fl-raised);
  }
  .block-card.unknown-block {
    border-style: dashed;
  }
  .head,
  .path-head {
    display: flex;
    flex-wrap: wrap;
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
  .block-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
    font-size: var(--fl-font-micro);
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }
  .block-name,
  .path-name {
    min-width: 140px;
    flex: 0 1 260px;
    height: var(--fl-control-height);
    padding: 0 var(--fl-space-2);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .block-name:hover,
  .block-name:focus-visible,
  .path-name:hover,
  .path-name:focus-visible {
    border-color: var(--fl-border);
    background: var(--fl-canvas);
  }
  .paths {
    display: grid;
    gap: var(--fl-space-3);
  }
  .path-lane {
    display: grid;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-inline-start: 3px solid var(--fl-accent);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
  }
  .path-lane.otherwise {
    border-inline-start-color: var(--fl-muted);
  }
  .path-label {
    font-size: var(--fl-font-small);
    font-weight: 650;
    color: var(--fl-text);
  }
  .path-lane p {
    margin: 0;
  }
  .path-steps {
    display: grid;
    gap: var(--fl-space-2);
    padding-top: var(--fl-space-1);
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
  .add-bar {
    gap: var(--fl-space-3);
  }
  .picker {
    display: grid;
    gap: var(--fl-space-3);
  }
  .picker input {
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
  }
  .picker input:focus-visible,
  .choices button:focus-visible,
  .block-name:focus-visible,
  .path-name:focus-visible {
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
  @media (max-width: 640px) {
    .move {
      display: none;
    }
  }
</style>
