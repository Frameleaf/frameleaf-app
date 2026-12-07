<script lang="ts">
  /**
   * The actions inside the "Do this" card of the Automations editor (FL-1969, prototype Automations.jsx
   * `CardBuilder`): each action is a card with its settings, move and remove buttons, and "Add an action"
   * opens a searchable list of every installed method that is not a filter. Moving only reorders the
   * actions (a filter step keeps its place); a step is never rewritten except by editing its own settings,
   * so its switch, extra fields and stored credentials survive. A step whose method is not installed is
   * kept as it is, named only as "not available".
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import WorkflowParameter from '$lib/components/frameleaf/WorkflowParameter.svelte';
  import { automationParts, moveAction } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import {
    findMethod,
    isFilterMethod,
    methodSchema,
    schemaDefaults,
    type WorkflowDraft,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import type { PluginMethodResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronDown, mdiChevronUp, mdiClose, mdiFlashOutline, mdiPlus } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    draft,
    methods,
    problems = [],
    onChange,
  }: {
    draft: WorkflowDraft;
    methods: PluginMethodResponseDto[];
    /** The draft's problems; those at an installed action show under it. */
    problems?: WorkflowProblem[];
    onChange: (draft: WorkflowDraft) => void;
  } = $props();

  const uid = $props.id();
  let adding = $state(false);
  let query = $state('');
  let search = $state<HTMLInputElement>();

  const actions = $derived(automationParts(draft, methods).actions);
  const choices = $derived(
    methods
      .filter((method) => !isFilterMethod(method))
      .filter((method) => method.title.toLowerCase().includes(query.trim().toLowerCase())),
  );

  const toggleAdding = async () => {
    adding = !adding;
    query = '';
    if (adding) {
      await tick();
      search?.focus();
    }
  };

  const add = (method: PluginMethodResponseDto) => {
    adding = false;
    query = '';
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
      <li class="action">
        <div class="head">
          <span class="number" aria-hidden="true">{position + 1}</span>
          <Icon icon={mdiFlashOutline} size="18" aria-hidden />
          <span class="title">{method ? title : $t('automation_action_unavailable')}</span>
          <span class="grow"></span>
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

<button type="button" class="fl-control au-link" aria-pressed={adding} onclick={toggleAdding}>
  <Icon icon={mdiPlus} size="16" aria-hidden />
  {$t('automation_add_action')}
</button>

{#if adding}
  <div class="picker">
    <input
      bind:this={search}
      bind:value={query}
      type="search"
      aria-label={$t('automation_action_search')}
      placeholder={$t('automation_action_search')}
      aria-controls="{uid}-choices"
    />
    {#if choices.length > 0}
      <div id="{uid}-choices" class="choices" role="listbox" aria-label={$t('automation_add_action')}>
        {#each choices as method (method.key)}
          <button type="button" role="option" aria-selected="false" onclick={() => add(method)}>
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
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-height);
  }
  .grow {
    flex: 1;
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
    background: var(--fl-hover);
    font-size: var(--fl-font-micro);
    font-weight: 700;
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
    text-align: left;
    cursor: pointer;
  }
  .choices button:hover {
    border-color: var(--fl-accent);
  }
  /* the mock hides the move buttons on phones; the remove button stays */
  @media (max-width: 640px) {
    .move {
      display: none;
    }
  }
</style>
