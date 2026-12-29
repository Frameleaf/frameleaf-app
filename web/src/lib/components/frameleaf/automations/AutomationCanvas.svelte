<script lang="ts">
  /**
   * The Advanced view of the Automations editor (FL-1978, prototype Automations.jsx `CanvasBuilder`): the
   * Blocks palette, the canvas of blocks and wires, and the settings of the selected block. The canvas is
   * a view of the draft's tree, laid out by `layoutCanvas`; every edit goes back to the draft. Start and
   * Photos belong to the editor, which passes their settings in as snippets.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import AutomationBlockInspector from './AutomationBlockInspector.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import {
    actionDetail,
    actionTitle,
    ADVANCED_BLOCK_ICONS,
    advancedBlockLabel,
    blockDetail,
    canvasPositions,
    createBlock,
    insertNode,
    isBranchBlock,
    keyOfNode,
    layoutCanvas,
    newActionStep,
    NODE_H,
    NODE_W,
    pathLabel,
    PHOTOS_ID,
    removeNode,
    replaceNode,
    START_ID,
    testRunCounts,
    testRunDto,
    valueNames,
    wirePath,
    withCanvasPosition,
    withoutCanvasPosition,
    type CanvasNode,
    type TestRunCounts,
  } from '$lib/frameleaf/automation-canvas';
  import { buildActionIndexMap, MAX_TREE_UI_DEPTH } from '$lib/frameleaf/automation-tree';
  import { automationConditionCount, automationTriggerLabel } from '$lib/frameleaf/automations';
  import '$lib/frameleaf/automations.css';
  import { newRequestKey } from '$lib/frameleaf/request-key';
  import { LOOKS_LIKE_FALLBACK_DISTANCE } from '$lib/frameleaf/workflow-source';
  import {
    countTreeNodes,
    draftNodes,
    findMethod,
    isDraftBlock,
    isFilterMethod,
    withDraftTree,
    WORKFLOW_BLOCK_KINDS,
    WORKFLOW_LIMITS,
    type WorkflowBlockKind,
    type WorkflowDraft,
    type WorkflowDraftNode,
    type WorkflowProblem,
  } from '$lib/frameleaf/workflows';
  import { handleError } from '$lib/utils/handle-error';
  import { testRunWorkflow, type PluginMethodResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiClose,
    mdiDeleteOutline,
    mdiFilterOutline,
    mdiFlashOutline,
    mdiMagnify,
    mdiMagnifyMinusOutline,
    mdiMagnifyPlusOutline,
    mdiPlayCircleOutline,
    mdiPlus,
    mdiSourceBranch,
  } from '@mdi/js';
  import { onMount, type Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';

  let {
    draft,
    methods,
    problems = [],
    photos = true,
    allowBlocks = true,
    workflowId,
    others = [],
    timezone,
    loadFailed = false,
    retrying = false,
    onRetry,
    start,
    photosPanel,
    onChange,
  }: {
    draft: WorkflowDraft;
    methods: PluginMethodResponseDto[];
    problems?: WorkflowProblem[];
    /** Whether the automation chooses photos; one an event starts has no Photos block. */
    photos?: boolean;
    /** Blocks need a trigger about a photo; the server refuses them for a Frameleaf event. */
    allowBlocks?: boolean;
    /** The stored automation, so a test run checks it with its stored credentials. */
    workflowId?: string;
    /** The person's other automations, for Run another automation. */
    others?: ReadonlyArray<{ id: string; name: string | null }>;
    timezone: string | null;
    loadFailed?: boolean;
    retrying?: boolean;
    onRetry?: () => void;
    /** The settings of the Start block: what starts the automation. */
    start?: Snippet;
    /** The settings of the Photos block: Which photos, Only if and how many match. */
    photosPanel?: Snippet;
    onChange: (draft: WorkflowDraft) => void;
  } = $props();

  const DEBOUNCE_MS = 400;

  // a new automation whose "Looks like…" words still wait for their closeness opens on them: the Photos panel fetches it
  // svelte-ignore state_referenced_locally
  let selected = $state<string | null>(
    !workflowId && photos && draft.source?.semantic?.maxDistance === LOOKS_LIKE_FALLBACK_DISTANCE ? PHOTOS_ID : null,
  );
  /** Where Add block puts a block when the selected one has paths: on one of them, or after it. */
  let addTo = $state<number | 'after'>(0);
  let zoom = $state(1);
  let testing = $state(false);
  let counts = $state<TestRunCounts | null>(null);
  let paletteQuery = $state('');
  let paletteOpen = $state(false);
  let canvas = $state<HTMLDivElement>();
  /** A drag under way: how far the block has moved since the pointer went down. */
  let dragging = $state<{ id: string; dx: number; dy: number } | null>(null);
  let pointer: { id: string; x: number; y: number } | null = null;

  const tree = $derived(draftNodes(draft));
  const isFilter = (step: { method: string }) => isFilterMethod(findMethod(methods, step.method));
  /** Where blocks were dragged to (the definition's layout); the rest are laid out automatically. */
  const saved = $derived(canvasPositions(draft.layout));
  const settled = $derived(
    layoutCanvas(tree, {
      photos,
      isFilter,
      pathLabel: (block, path, index) => pathLabel(block, path, index, $t),
      positions: saved,
    }),
  );
  /** The layout with the block being dragged where the pointer has it. */
  const graph = $derived.by(() => {
    const moving = dragging;
    if (!moving) {
      return settled;
    }
    const nodes = settled.nodes.map((node) =>
      node.id === moving.id ? { ...node, x: node.x + moving.dx, y: node.y + moving.dy } : node,
    );
    return { ...settled, nodes };
  });
  const byId = $derived(new Map(graph.nodes.map((node) => [node.id, node])));
  const blocks = $derived(graph.nodes.filter((node) => node.kind !== 'end'));
  /** Where an empty path stops with nothing after it. */
  const ends = $derived(
    graph.nodes.filter((node) => node.kind === 'end' && graph.edges.every((edge) => edge.from !== node.id)),
  );
  const current = $derived(selected === null ? undefined : byId.get(selected));
  const actionIndices = $derived(buildActionIndexMap(tree));
  const atLimit = $derived(countTreeNodes(tree) >= WORKFLOW_LIMITS.steps);
  const currentBranch = $derived(
    current?.node && isDraftBlock(current.node) && isBranchBlock(current.node) ? current.node : undefined,
  );
  const target = $derived(currentBranch && addTo !== 'after' && addTo < currentBranch.paths.length ? addTo : undefined);
  /** A block with paths goes no deeper than the editor can show. */
  const canBranch = $derived((current?.depth ?? 0) + (target === undefined ? 0 : 1) < MAX_TREE_UI_DEPTH);

  const problemsOf = (node: WorkflowDraftNode | undefined) => {
    if (!node) {
      return [];
    }
    if (isDraftBlock(node)) {
      return node.id ? problems.filter((problem) => problem.blockId === node.id) : [];
    }
    const index = actionIndices.get(node);
    return problems.filter((problem) => problem.step !== undefined && problem.step === index);
  };

  const text = (item: CanvasNode) => {
    if (item.id === START_ID) {
      return {
        kind: $t('automation_canvas_start'),
        title: automationTriggerLabel(draft.trigger, $t),
        detail: '',
        icon: mdiPlayCircleOutline,
      };
    }
    if (item.id === PHOTOS_ID) {
      const conditions = automationConditionCount(draft, methods);
      return {
        kind: $t('automation_canvas_group_photos'),
        title: $t('automation_which_photos'),
        detail:
          conditions === 0
            ? $t('automation_every_photo')
            : $t('automation_canvas_conditions', { values: { count: conditions } }),
        icon: mdiFilterOutline,
      };
    }
    const node = item.node!;
    if (isDraftBlock(node)) {
      return {
        kind: item.kind === 'branch' ? $t('automation_canvas_group_logic') : $t('automation_canvas_control'),
        title: advancedBlockLabel(node.kind, $t),
        detail: blockDetail(node, $t, { locale: $locale ?? undefined, others }),
        icon: ADVANCED_BLOCK_ICONS[node.kind as WorkflowBlockKind] ?? mdiSourceBranch,
      };
    }
    return {
      kind: item.kind === 'filter' ? $t('automation_canvas_group_photos') : $t('automation_canvas_action'),
      title: actionTitle(node, methods, $t),
      detail: actionDetail(node, findMethod(methods, node.method)),
      icon: item.kind === 'filter' ? mdiFilterOutline : mdiFlashOutline,
    };
  };

  const select = (id: string | null) => {
    if (id !== selected) {
      selected = id;
      addTo = 0;
    }
  };

  const update = (next: WorkflowDraftNode[]) => onChange(withDraftTree(draft, next));

  /** Adds after the selected block, or at the end when none is selected, and selects what was added. */
  const add = (node: WorkflowDraftNode) => {
    const next = insertNode(tree, current ? current.id : null, node, target);
    update(next);
    selected = keyOfNode(next, node) ?? null;
    addTo = 0;
    paletteOpen = false;
  };

  const remove = (id: string) => {
    onChange(withoutCanvasPosition(withDraftTree(draft, removeNode(tree, id)), id));
    selected = null;
  };

  // ---- the palette

  const query = $derived(paletteQuery.trim().toLowerCase());
  const matches = (label: string) => !query || label.toLowerCase().includes(query);
  const logic = $derived(
    allowBlocks
      ? WORKFLOW_BLOCK_KINDS.map((kind) => ({ kind, label: advancedBlockLabel(kind, $t) })).filter(({ label }) =>
          matches(label),
        )
      : [],
  );
  const filters = $derived(methods.filter((method) => isFilterMethod(method) && matches(method.title)));
  const actions = $derived(methods.filter((method) => !isFilterMethod(method) && matches(method.title)));
  const branches = (kind: WorkflowBlockKind) => ['split', 'switch', 'onError'].includes(kind);

  // ---- zoom

  const fit = () => {
    if (!canvas?.clientWidth || !canvas.clientHeight) {
      return;
    }
    const scale = Math.min(canvas.clientWidth / graph.width, canvas.clientHeight / graph.height);
    zoom = Math.min(1, Math.max(0.7, Number(scale.toFixed(2))));
  };
  onMount(fit);

  // ---- dragging

  const onPointerDown = (event: PointerEvent, id: string) => {
    select(id);
    pointer = { id, x: event.clientX, y: event.clientY };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!pointer) {
      return;
    }
    const dx = (event.clientX - pointer.x) / zoom;
    const dy = (event.clientY - pointer.y) / zoom;
    if (!dragging && Math.abs(dx) + Math.abs(dy) < 3) {
      return;
    }
    dragging = { id: pointer.id, dx, dy };
  };
  const onPointerUp = () => {
    pointer = null;
    const moved = dragging;
    dragging = null;
    if (!moved) {
      return;
    }
    const at = settled.nodes.find((node) => node.id === moved.id);
    if (!at) {
      return;
    }
    const point = { x: at.x + moved.dx, y: at.y + moved.dy };
    // A position is saved under the block's id. An action the server has not stored has none yet, so it
    // is given one; without one its position would belong to its place in the tree, not to the block.
    if (at.node && !at.node.id) {
      const id = newRequestKey();
      const next = withDraftTree(draft, replaceNode(tree, moved.id, { ...at.node, id }));
      onChange(withCanvasPosition(next, id, point));
      selected = id;
      return;
    }
    onChange(withCanvasPosition(draft, moved.id, point));
  };

  // ---- the test run

  /** What a test run sends; a string, so the run only repeats when what it counts has changed. */
  const testBody = $derived.by(() => {
    if (!testing) {
      return '';
    }
    const plain = $state.snapshot(draft) as WorkflowDraft;
    return JSON.stringify(testRunDto(plain, draftNodes(plain), workflowId));
  });
  let generation = 0;
  let ran = false;
  $effect(() => {
    if (!testBody) {
      counts = null;
      ran = false;
      return;
    }
    // the last run counted another version of the automation
    counts = null;
    const dto = JSON.parse(testBody);
    const mine = ++generation;
    const run = async () => {
      try {
        const response = await testRunWorkflow({ workflowPreviewDto: dto });
        if (mine === generation) {
          counts = testRunCounts(response);
        }
      } catch (error) {
        if (mine === generation) {
          testing = false;
          handleError(error, $t('automation_canvas_test_failed'));
        }
      }
    };
    // the first run starts at once; an edit while it shows waits for the typing to stop
    const timer = setTimeout(() => void run(), ran ? DEBOUNCE_MS : 0);
    ran = true;
    return () => {
      clearTimeout(timer);
      generation++;
    };
  });

  /** "1,204", or "up to 1,204" when an earlier step can stop a photo. */
  const amount = (count: number, upTo: boolean) =>
    upTo ? $t('automation_canvas_up_to', { values: { count } }) : count.toLocaleString($locale ?? undefined);
  const reached = (id: string) => {
    if (!counts) {
      return undefined;
    }
    if (id === START_ID || id === PHOTOS_ID) {
      return { reached: counts.count, upTo: false };
    }
    return counts.nodes.get(id);
  };
  const wireCount = (edge: { to: string; path?: string }) => {
    if (!counts) {
      return undefined;
    }
    const path = edge.path === undefined ? undefined : counts.paths.get(edge.path);
    if (path) {
      return amount(path.count, path.upTo);
    }
    // where paths join again, how many came along each is not known: the block shows the total
    const joined = graph.edges.filter((other) => other.to === edge.to).length > 1;
    const to = edge.path === undefined && !joined ? reached(edge.to) : undefined;
    return to ? amount(to.reached, to.upTo) : undefined;
  };
</script>

<div class="au-canvas-layout">
  <aside class="au-palette" class:open={paletteOpen} aria-label={$t('automation_canvas_blocks')}>
    <div class="au-palette-head">
      <h2>{$headingName($t('automation_canvas_blocks'))}</h2>
      <span class="au-palette-close">
        <IconButton label={$t('automation_canvas_blocks_close')} onclick={() => (paletteOpen = false)}>
          <Icon icon={mdiClose} size="16" />
        </IconButton>
      </span>
    </div>
    <label class="au-search">
      <Icon icon={mdiMagnify} size="16" aria-hidden />
      <input
        type="search"
        aria-label={$t('automation_canvas_find')}
        placeholder={$t('automation_canvas_find')}
        bind:value={paletteQuery}
      />
    </label>
    <p class="au-muted">{$t('automation_canvas_adds_after')}</p>
    {#if logic.length > 0}
      <h3>{$headingName($t('automation_canvas_group_logic'))}</h3>
      {#each logic as item (item.kind)}
        <button
          type="button"
          class="au-block {branches(item.kind) ? 'branch' : 'control'}"
          disabled={atLimit || (branches(item.kind) && !canBranch)}
          onclick={() => add(createBlock(item.kind))}
        >
          <Icon icon={ADVANCED_BLOCK_ICONS[item.kind]} size="18" aria-hidden />
          {item.label}
        </button>
      {/each}
    {/if}
    {#if filters.length > 0}
      <h3>{$headingName($t('automation_canvas_group_photos'))}</h3>
      {#each filters as method (method.key)}
        <button type="button" class="au-block filter" disabled={atLimit} onclick={() => add(newActionStep(method))}>
          <Icon icon={mdiFilterOutline} size="18" aria-hidden />
          {method.title}
        </button>
      {/each}
    {/if}
    {#if actions.length > 0}
      <h3>{$headingName($t('automation_canvas_group_do'))}</h3>
      {#each actions as method (method.key)}
        <button type="button" class="au-block action" disabled={atLimit} onclick={() => add(newActionStep(method))}>
          <Icon icon={mdiFlashOutline} size="18" aria-hidden />
          {method.title}
        </button>
      {/each}
    {/if}
  </aside>

  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="au-canvas"
    bind:this={canvas}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointerleave={onPointerUp}
    onclick={(event) => {
      if (event.target === event.currentTarget) {
        select(null);
      }
    }}
  >
    <div class="au-world" style:width="{graph.width}px" style:height="{graph.height}px" style:transform="scale({zoom})">
      <svg class="au-wires" class:testing={!!counts} width={graph.width} height={graph.height} aria-hidden="true">
        {#each graph.edges as edge (`${edge.from}>${edge.to}>${edge.path ?? ''}`)}
          {@const from = byId.get(edge.from)}
          {@const to = byId.get(edge.to)}
          {#if from && to}
            {@const wire = wirePath(from, to)}
            {@const label = [edge.label, wireCount(edge)].filter(Boolean).join(' · ')}
            <g>
              <path d={wire.d} />
              {#if label}<text x={wire.x2 - 12} y={wire.y2 - 10} text-anchor="end">{label}</text>{/if}
            </g>
          {/if}
        {/each}
      </svg>
      {#each ends as end (end.id)}
        <span class="au-end" style:left="{end.x}px" style:top="{end.y}px" aria-hidden="true"></span>
      {/each}
      {#each blocks as item (item.id)}
        {@const shown = text(item)}
        {@const count = reached(item.id)}
        <div
          class="au-node {item.kind}"
          class:selected={selected === item.id}
          class:problem={problemsOf(item.node).some((problem) => !problem.unavailable)}
          class:off={item.node && !isDraftBlock(item.node) && !item.node.enabled}
          style:left="{item.x}px"
          style:top="{item.y}px"
          style:width="{NODE_W}px"
          style:height="{NODE_H}px"
          role="button"
          tabindex="0"
          aria-pressed={selected === item.id}
          aria-label="{shown.kind}: {shown.title}{shown.detail ? `, ${shown.detail}` : ''}"
          onpointerdown={(event) => onPointerDown(event, item.id)}
          onclick={() => select(item.id)}
          onkeydown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              select(item.id);
            }
          }}
        >
          <span class="au-port in" aria-hidden="true"></span>
          <span class="au-node-icon"><Icon icon={shown.icon} size="20" aria-hidden /></span>
          <span class="au-node-text">
            <small>{shown.kind}</small>
            <strong>{shown.title}</strong>
            {#if shown.detail}<span>{shown.detail}</span>{/if}
          </span>
          {#if count}<span class="au-node-count">{amount(count.reached, count.upTo)}</span>{/if}
          <span class="au-port out" aria-hidden="true"></span>
        </div>
      {/each}
    </div>
    <div class="au-canvas-tools" role="toolbar" aria-label={$t('automation_canvas_toolbar')}>
      <button type="button" class="au-palette-open" onclick={() => (paletteOpen = true)}>
        <Icon icon={mdiPlus} size="20" aria-hidden />
        {$t('automation_canvas_add_block')}
      </button>
      <button
        type="button"
        class="au-zoom"
        aria-label={$t('zoom_out')}
        onclick={() => (zoom = Math.max(0.4, Number((zoom - 0.1).toFixed(2))))}
      >
        <Icon icon={mdiMagnifyMinusOutline} size="20" aria-hidden />
      </button>
      <span>{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        class="au-zoom"
        aria-label={$t('zoom_in')}
        onclick={() => (zoom = Math.min(1.4, Number((zoom + 0.1).toFixed(2))))}
      >
        <Icon icon={mdiMagnifyPlusOutline} size="20" aria-hidden />
      </button>
      <button type="button" onclick={fit}>{$t('automation_canvas_fit')}</button>
      <button type="button" class="au-test" aria-pressed={testing} onclick={() => (testing = !testing)}>
        <Icon icon={mdiPlayCircleOutline} size="20" aria-hidden />
        {testing ? $t('automation_canvas_test_hide') : $t('automation_canvas_test_run')}
      </button>
      {#if counts}
        <span class="au-test-note" role="status">
          {$t('automation_canvas_test_note', { values: { count: counts.count } })}
        </span>
      {/if}
    </div>
  </div>

  {#if current}
    {@const shown = text(current)}
    {@const count = reached(current.id)}
    <aside class="au-inspector" aria-label={$t('automation_canvas_selected')}>
      <h2>
        <Icon icon={shown.icon} size="20" aria-hidden />
        <span>{shown.title}</span>
        <IconButton label={$t('close')} onclick={() => select(null)}>
          <Icon icon={mdiClose} size="16" />
        </IconButton>
      </h2>
      {#key current.id}
        {#if current.id === START_ID}
          {@render start?.()}
        {:else if current.id === PHOTOS_ID}
          {@render photosPanel?.()}
        {:else if current.node}
          <AutomationBlockInspector
            node={current.node}
            title={shown.title}
            {methods}
            problems={problemsOf(current.node)}
            values={valueNames(tree, current.id, draft.trigger)}
            {others}
            {timezone}
            {loadFailed}
            {retrying}
            {onRetry}
            onChange={(next) => update(replaceNode(tree, current.id, next))}
          />
        {/if}
      {/key}
      {#if currentBranch && currentBranch.paths.length > 0}
        <label class="au-add-to">
          {$t('automation_canvas_add_to')}
          <select
            value={String(addTo)}
            onchange={(event) => {
              const value = event.currentTarget.value;
              addTo = value === 'after' ? 'after' : Number(value);
            }}
          >
            {#each currentBranch.paths as path, index (path.id ?? index)}
              <option value={String(index)}>{pathLabel(currentBranch, path, index, $t)}</option>
            {/each}
            <option value="after">{$t('automation_canvas_add_after')}</option>
          </select>
        </label>
      {/if}
      {#if count}
        <p class="au-muted">
          {$t(count.upTo ? 'automation_canvas_test_reached_up_to' : 'automation_canvas_test_reached', {
            values: { count: count.reached },
          })}
        </p>
      {/if}
      {#if current.node}
        <span class="au-remove">
          <Button onclick={() => remove(current.id)}>
            <Icon icon={mdiDeleteOutline} size="18" aria-hidden />
            {$t('automation_canvas_remove_block')}
          </Button>
        </span>
      {/if}
    </aside>
  {:else}
    <p class="au-hint">{$t('automation_canvas_hint')}</p>
  {/if}
</div>

<style>
  /* prototype automations.css "Option B: canvas" and "Advanced: palette, tools, test run", on the app's tokens */
  .au-canvas-layout {
    position: relative;
    display: grid;
    grid-template-columns: 232px minmax(0, 1fr);
    gap: 0;
    height: calc(100vh - 220px);
    min-height: 520px;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .au-palette,
  .au-inspector {
    display: grid;
    align-content: start;
    gap: var(--fl-space-2);
    overflow: auto;
    padding: var(--fl-space-4);
  }
  .au-palette {
    border-inline-end: 1px solid var(--fl-border);
  }
  .au-inspector {
    position: absolute;
    top: var(--fl-space-4);
    inset-inline-end: var(--fl-space-4);
    z-index: 2;
    gap: var(--fl-space-3);
    width: 300px;
    max-height: calc(100% - 2 * var(--fl-space-4));
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
  }
  .au-hint {
    position: absolute;
    inset-inline-end: var(--fl-space-4);
    bottom: var(--fl-space-4);
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-panel);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .au-palette h2,
  .au-inspector h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-1);
    font-size: var(--fl-font-size);
  }
  .au-inspector h2 span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .au-palette-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .au-palette-head h2 {
    margin: 0;
  }
  .au-palette-close {
    display: none;
  }
  .au-palette h3 {
    margin: var(--fl-space-3) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .au-palette p,
  .au-inspector p {
    margin: 0;
  }
  .au-search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-muted);
  }
  .au-search:focus-within {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .au-search input {
    width: 100%;
    min-width: 0;
    min-height: 0;
    padding: 0;
    border: 0;
    outline: none;
    background: none;
    color: var(--fl-text);
    font: inherit;
  }
  .au-block {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-inline-start: 3px solid var(--kind);
    border-radius: var(--fl-radius-sm);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    text-align: start;
    cursor: pointer;
  }
  .au-block:hover:not(:disabled) {
    border-color: var(--kind);
  }
  .au-block:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .au-block:focus-visible,
  .au-canvas-tools button:focus-visible,
  .au-add-to select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .trigger {
    --kind: var(--fl-blue);
  }
  .filter {
    --kind: var(--fl-accent);
  }
  .branch {
    --kind: var(--fl-warning);
  }
  .control {
    --kind: var(--fl-teal);
  }
  .action {
    --kind: var(--fl-ai);
  }

  .au-canvas {
    position: relative;
    overflow: auto;
    background-color: var(--fl-canvas);
    background-image: radial-gradient(circle, var(--fl-border-strong) 1px, transparent 1.2px);
    background-size: 20px 20px;
  }
  .au-world {
    position: absolute;
    inset: 0 auto auto 0;
    translate: 40px 48px;
    transform-origin: 0 0;
    pointer-events: none;
  }
  .au-wires {
    position: absolute;
    top: 0;
    left: 0;
    overflow: visible;
  }
  .au-wires path {
    fill: none;
    stroke: var(--fl-border-strong);
    stroke-width: 2;
  }
  .au-wires text {
    fill: var(--fl-muted);
    font-size: 13px;
    font-weight: 600;
  }
  .au-wires.testing path {
    stroke: var(--fl-accent);
    stroke-width: 2.5;
  }
  .au-wires.testing text {
    fill: var(--fl-accent);
  }
  /* where an empty path stops: a port with nothing wired to it yet */
  .au-end {
    position: absolute;
    width: 10px;
    height: 10px;
    translate: -5px -5px;
    border: 2px solid var(--fl-border-strong);
    border-radius: 50%;
    background: var(--fl-panel);
  }
  .au-node {
    position: absolute;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    box-sizing: border-box;
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-top: 3px solid var(--kind);
    border-radius: var(--fl-radius);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    cursor: grab;
    pointer-events: auto;
    touch-action: none;
    user-select: none;
  }
  .au-node:active {
    cursor: grabbing;
  }
  .au-node.selected {
    outline: 2px solid var(--kind);
    outline-offset: 2px;
  }
  .au-node:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: 2px;
  }
  /* a block with a problem that stops a save; its settings say what is wrong */
  .au-node.problem {
    border-inline-color: var(--fl-danger);
    border-bottom-color: var(--fl-danger);
  }
  .au-node.off .au-node-icon,
  .au-node.off .au-node-text {
    opacity: 0.6;
  }
  .au-node-icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: var(--fl-radius-sm);
    background: color-mix(in srgb, var(--kind) 18%, transparent);
    color: var(--kind);
  }
  .au-node-text {
    display: grid;
    min-width: 0;
    line-height: 1.25;
  }
  .au-node-text small {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .au-node-text strong,
  .au-node-text span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .au-node-text span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .au-port {
    position: absolute;
    top: 50%;
    width: 10px;
    height: 10px;
    translate: 0 -5px;
    border: 2px solid var(--kind);
    border-radius: 50%;
    background: var(--fl-panel);
  }
  .au-port.in {
    left: -6px;
  }
  .au-port.out {
    right: -6px;
  }
  .au-node.trigger .au-port.in {
    display: none;
  }
  .au-node-count {
    position: absolute;
    top: -12px;
    right: var(--fl-space-2);
    padding: 1px var(--fl-space-2); /* fl-tokens-allow: the mock's 1px above and below the count */
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-size: var(--fl-font-micro);
    font-weight: 700;
  }

  .au-canvas-tools {
    position: sticky;
    top: calc(100% - 60px);
    left: var(--fl-space-4);
    z-index: 1;
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    width: fit-content;
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    font-size: var(--fl-font-small);
  }
  .au-canvas-tools button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-1);
    min-width: 36px;
    height: 36px;
    padding: 0 var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: none;
    color: var(--fl-text);
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
  }
  .au-canvas-tools button:hover {
    background: var(--fl-raised);
  }
  .au-canvas-tools > span {
    min-width: 44px;
    text-align: center;
  }
  .au-canvas-tools .au-test {
    margin-inline-start: var(--fl-space-2);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
    font-weight: 600;
  }
  .au-canvas-tools .au-test[aria-pressed='true'] {
    background: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .au-canvas-tools .au-palette-open {
    display: none;
  }
  .au-canvas-tools .au-test-note {
    padding: 0 var(--fl-space-3);
    color: var(--fl-accent);
    font-weight: 600;
    white-space: nowrap;
  }
  .au-add-to {
    display: grid;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .au-add-to select {
    width: 100%;
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-size);
  }
  .au-remove {
    justify-self: start;
  }

  @media (max-width: 900px) {
    .au-canvas-layout {
      grid-template-columns: minmax(0, 1fr);
    }
    /* the palette becomes a sheet that Add block opens */
    .au-palette {
      position: absolute;
      inset: 0 auto 0 0;
      z-index: 3;
      display: none;
      width: min(300px, 85%);
      border-inline-end: 1px solid var(--fl-border);
      background: var(--fl-panel);
      box-shadow: var(--fl-shadow-3);
    }
    .au-palette.open {
      display: grid;
    }
    .au-palette-close {
      display: grid;
    }
    .au-canvas-tools .au-palette-open {
      display: inline-flex;
    }
    .au-hint,
    .au-canvas-tools .au-test-note {
      display: none;
    }
  }
  @media (max-width: 640px) {
    /* keep the canvas toolbar above the phone tab bar */
    .au-canvas-layout {
      height: calc(100dvh - 380px);
      min-height: 360px;
    }
    .au-inspector {
      inset-inline-start: var(--fl-space-4);
      width: auto;
    }
    .au-canvas-tools > span,
    .au-canvas-tools .au-zoom {
      display: none;
    }
  }
</style>
