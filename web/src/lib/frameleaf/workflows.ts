import type {
  PluginMethodResponseDto,
  WorkflowIssueDto,
  WorkflowCreateDto,
  WorkflowResponseDto,
  WorkflowShareResponseDto,
  WorkflowSourceDto,
  WorkflowScheduleDto,
  WorkflowStepDto,
  WorkflowEventTriggerResponseDto,
  WorkflowTriggerResponseDto,
  WorkflowUpdateDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';

/**
 * Workflows (FL-82), ported from the design template's `workflow-schema.mjs`.
 *
 * The editor edits a draft of the complete definition. Fields this app does not use, steps whose
 * plugin method is not installed and their parameters all stay in the draft and go back to the
 * server unchanged; the server stores them and refuses to enable or run what cannot run. Checks here
 * mirror the server's so the editor can say what is wrong before saving — the server decides.
 */

export const WORKFLOW_LIMITS = Object.freeze({
  bytes: 256_000,
  fileBytes: 100_000,
  steps: 100,
  depth: 24,
  nodes: 12_000,
});

export type WorkflowParameterSchema = {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  /** FL-1971: the words shown for each choice, in the order of `enum`. */
  enumTitles?: string[];
  minimum?: number;
  maximum?: number;
  precision?: number;
  array?: boolean;
  items?: WorkflowParameterSchema;
  required?: string[];
  properties?: Record<string, WorkflowParameterSchema>;
  uiHint?: { type?: string; order?: number };
  /** FL-1973: most items a list holds; 1 for a single choice such as one preset. */
  maxItems?: number;
};

/** FL-1978: the blocks only Advanced can show, in the order the mock lists them. */
export type WorkflowBlockKind = 'split' | 'switch' | 'wait' | 'ask' | 'limit' | 'setVar' | 'run' | 'onError';
export const WORKFLOW_BLOCK_KINDS: readonly WorkflowBlockKind[] = [
  'split',
  'switch',
  'wait',
  'ask',
  'limit',
  'setVar',
  'run',
  'onError',
];

/** FL-1977: the values every photo has; a Remember a value block cannot take one of these names. */
export const WORKFLOW_BUILT_IN_VALUES: readonly string[] = [
  'date',
  'year',
  'month',
  'decade',
  'place',
  'city',
  'country',
  'people',
  'person',
  'camera',
  'album',
];
/** A Remember a value name: letters and digits, starting with a letter. */
export const WORKFLOW_VALUE_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
export const WORKFLOW_VALUE_MAX = 500;
export const WORKFLOW_WAIT_MAX_MINUTES = 525_600;
export const WORKFLOW_LIMIT_MAX = 100_000;

export type WorkflowDraftStep = {
  /** The server's step id; keeps a stored credential that the draft leaves out. */
  id?: string;
  method: string;
  config: Record<string, unknown> | null;
  enabled: boolean;
  extra: Record<string, unknown>;
  /** Parameter paths with a stored credential the server does not return. */
  storedSecrets: string[];
};

export type WorkflowDraftPath = {
  id?: string;
  name: string | null;
  source: WorkflowSourceDto | null;
  steps: WorkflowDraftNode[];
  extra: Record<string, unknown>;
};

export type WorkflowDraftBlock = {
  id?: string;
  kind: string;
  name: string | null;
  /** FL-1977: the block's own settings (a wait's length, a saved value's name); the server's contract. */
  config?: Record<string, unknown>;
  paths: WorkflowDraftPath[];
  extra: Record<string, unknown>;
};

export type WorkflowDraftNode = WorkflowDraftStep | WorkflowDraftBlock;

export const isDraftBlock = (node: WorkflowDraftNode): node is WorkflowDraftBlock => 'kind' in node;

export type WorkflowDraft = {
  source?: WorkflowSourceDto | null;
  schedule?: WorkflowScheduleDto | null;
  name: string | null;
  description: string | null;
  trigger: string;
  enabled: boolean;
  logging: boolean;
  extra: Record<string, unknown>;
  steps: WorkflowDraftStep[];
  /** FL-1975: present whenever the definition contains at least one block (If / otherwise or Choose a path). */
  tree?: WorkflowDraftNode[];
  /** FL-1975: optional Advanced editor layout metadata, kept unchanged through round-trips. */
  layout?: unknown;
};

export type WorkflowProblem = { step?: number; blockId?: string; unavailable?: boolean; message: string };

/** The ordered top-level nodes of a draft: its tree when it has blocks, else its flat steps. */
export const draftNodes = (draft: Pick<WorkflowDraft, 'steps' | 'tree'>): WorkflowDraftNode[] =>
  draft.tree ?? draft.steps;

/** Every action step in DFS pre-order, matching the server's `workflowActions`. */
export const flattenWorkflowActions = (nodes: readonly WorkflowDraftNode[]): WorkflowDraftStep[] =>
  nodes.flatMap((node) =>
    isDraftBlock(node) ? node.paths.flatMap((path) => flattenWorkflowActions(path.steps)) : [node],
  );

/** Every action step in a draft, in DFS pre-order. */
export const draftActions = (draft: Pick<WorkflowDraft, 'steps' | 'tree'>): WorkflowDraftStep[] =>
  draft.tree ? flattenWorkflowActions(draft.tree) : draft.steps;

/** Whether a tree (or draft) contains any block and therefore requires Advanced to edit. */
export const nodesHaveBlocks = (nodes: readonly WorkflowDraftNode[]): boolean =>
  nodes.some((node) => isDraftBlock(node));
export const draftHasBlocks = (draft: Pick<WorkflowDraft, 'steps' | 'tree'>): boolean =>
  nodesHaveBlocks(draftNodes(draft));

/** Total actions + blocks in a tree, matching the server's 100-step limit counter. */
export const countTreeNodes = (nodes: readonly WorkflowDraftNode[]): number =>
  nodes.reduce(
    (total, node) =>
      total + 1 + (isDraftBlock(node) ? node.paths.reduce((sum, path) => sum + countTreeNodes(path.steps), 0) : 0),
    0,
  );

/** Replaces the draft's tree; drops `tree` when no blocks remain so flat drafts stay canonical. */
export function withDraftTree(draft: WorkflowDraft, nodes: WorkflowDraftNode[]): WorkflowDraft {
  if (nodesHaveBlocks(nodes)) {
    return { ...draft, tree: nodes, steps: flattenWorkflowActions(nodes) };
  }
  const { tree: _, ...rest } = draft;
  return { ...rest, steps: nodes as WorkflowDraftStep[] };
}

/** First-party issue codes translate; local schema validation retains the actionable field detail. */
export function workflowIssueMessage(issue: WorkflowIssueDto, localProblems: readonly WorkflowProblem[] = []): string {
  const translate = get(t);
  const step = translate('frameleaf_workflows.validation_step', { values: { number: (issue.step ?? 0) + 1 } });
  switch (issue.code) {
    case 'trigger_unavailable': {
      return translate('frameleaf_workflows.validation_trigger_unavailable');
    }
    case 'method_unavailable': {
      if (issue.step === undefined && issue.message) {
        return issue.message;
      }
      return translate('frameleaf_workflows.validation_method_unavailable', { values: { step } });
    }
    case 'method_incompatible': {
      return translate('frameleaf_workflows.validation_method_trigger', { values: { step } });
    }
    case 'config_invalid': {
      const local = localProblems.find((problem) => problem.step === issue.step)?.message;
      if (local) {
        return local;
      }
      // For a step the server names the field at fault ("Step 3 / Album name must be text."): a
      // general sentence would hide it. It stays in the server's English until both sides share a rule.
      if (issue.step !== undefined && issue.message) {
        return issue.message;
      }
      return translate(
        issue.step === undefined
          ? 'frameleaf_workflows.validation_config'
          : 'frameleaf_workflows.validation_step_config',
        { values: { step } },
      );
    }
    default: {
      return issue.message;
    }
  }
}

const KNOWN_WORKFLOW_KEYS = new Set([
  'source',
  'schedule',
  'nextRunAt',
  'id',
  'ownerId',
  'trigger',
  'name',
  'description',
  'enabled',
  'logging',
  'steps',
  'tree',
  'layout',
  'needsAdvanced',
  'extra',
]);
const KNOWN_STEP_KEYS = new Set(['id', 'method', 'config', 'enabled', 'extra', 'storedSecrets']);
const KNOWN_BLOCK_KEYS = new Set(['id', 'kind', 'name', 'config', 'paths', 'extra']);
const KNOWN_PATH_KEYS = new Set(['id', 'name', 'source', 'steps', 'extra']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** A copy of a JSON value; unlike `structuredClone` it also copies reactive state proxies. */
// eslint-disable-next-line unicorn/prefer-structured-clone -- structuredClone throws on Svelte state proxies
export const cloneJson = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

const split = (value: Record<string, unknown>, known: Set<string>) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)));

// ---------------------------------------------------------------------------------------------------
// Parsing, import and export

const isRawBlock = (node: Record<string, unknown>) => Object.hasOwn(node, 'kind');

const textOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const isWorkflowSourceShape = (value: unknown): value is WorkflowSourceDto =>
  isPlainObject(value) &&
  isPlainObject(value.filter) &&
  Object.keys(value).every((key) => ['filter', 'semantic', 'rollingDates', 'imageEnrichment'].includes(key)) &&
  (value.rollingDates === undefined ||
    (Array.isArray(value.rollingDates) &&
      value.rollingDates.every(
        (item) => isPlainObject(item) && typeof item.field === 'string' && typeof item.days === 'number',
      )));

function validateRawNodes(nodes: unknown[], counted: { count: number }) {
  for (const node of nodes) {
    if (!isPlainObject(node)) {
      throw new Error(get(t)('frameleaf_workflows.validation_method_required'));
    }
    if (++counted.count > WORKFLOW_LIMITS.steps) {
      throw new Error(get(t)('frameleaf_workflows.validation_definition_shape'));
    }
    if (isRawBlock(node)) {
      if (typeof node.kind !== 'string' || !node.kind.trim()) {
        throw new Error(get(t)('frameleaf_workflows.validation_definition_shape'));
      }
      if (node.name !== undefined && node.name !== null && typeof node.name !== 'string') {
        throw new Error(get(t)('frameleaf_workflows.validation_field_text', { values: { field: 'name' } }));
      }
      if (!Array.isArray(node.paths)) {
        throw new TypeError(get(t)('frameleaf_workflows.validation_definition_shape'));
      }
      for (const path of node.paths) {
        if (!isPlainObject(path) || !Array.isArray(path.steps)) {
          throw new Error(get(t)('frameleaf_workflows.validation_definition_shape'));
        }
        if (path.name !== undefined && path.name !== null && typeof path.name !== 'string') {
          throw new Error(get(t)('frameleaf_workflows.validation_field_text', { values: { field: 'name' } }));
        }
        if (path.source !== undefined && path.source !== null && !isPlainObject(path.source)) {
          throw new Error(get(t)('frameleaf_workflows.validation_definition_shape'));
        }
        validateRawNodes(path.steps, counted);
      }
      continue;
    }
    if (typeof node.method !== 'string' || !node.method.trim()) {
      throw new Error(get(t)('frameleaf_workflows.validation_method_required'));
    }
    if (node.config !== undefined && node.config !== null && !isPlainObject(node.config)) {
      throw new Error(get(t)('frameleaf_workflows.validation_parameters_object'));
    }
    if (node.enabled !== undefined && typeof node.enabled !== 'boolean') {
      throw new Error(get(t)('frameleaf_workflows.validation_step_enabled_boolean'));
    }
  }
}

/**
 * A workflow definition from text or a parsed value: ordinary JSON, within the size limits, with a
 * trigger and ordered steps (or a FL-1975 tree) that each name a method or block. Unknown fields are kept.
 */
export function parseWorkflowDefinition(
  raw: unknown,
): Record<string, unknown> & { trigger: string; steps: unknown[]; tree?: unknown[] } {
  if (typeof raw === 'string' && raw.length > WORKFLOW_LIMITS.bytes) {
    throw new Error(get(t)('frameleaf_workflows.validation_definition_size'));
  }
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(get(t)('frameleaf_workflows.validation_json_syntax'));
    }
  }
  let nodes = 0;
  const check = (item: unknown, depth: number) => {
    if (++nodes > WORKFLOW_LIMITS.nodes || depth > WORKFLOW_LIMITS.depth) {
      throw new Error(get(t)('frameleaf_workflows.validation_definition_complexity'));
    }
    if (item === null || typeof item === 'string' || typeof item === 'boolean') {
      return;
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) {
        check(child, depth + 1);
      }
      return;
    }
    if (isPlainObject(item)) {
      for (const [key, child] of Object.entries(item)) {
        if (UNSAFE_KEYS.has(key)) {
          throw new Error(get(t)('frameleaf_workflows.validation_definition_prototype'));
        }
        check(child, depth + 1);
      }
      return;
    }
    throw new Error(get(t)('frameleaf_workflows.validation_definition_json'));
  };
  check(value, 0);
  const hasSteps = isPlainObject(value) && Array.isArray(value.steps);
  const hasTree = isPlainObject(value) && Array.isArray(value.tree);
  if (
    !isPlainObject(value) ||
    typeof value.trigger !== 'string' ||
    !value.trigger ||
    (!hasSteps && !hasTree) ||
    (value.tree !== undefined && value.tree !== null && !Array.isArray(value.tree))
  ) {
    throw new Error(get(t)('frameleaf_workflows.validation_definition_shape'));
  }
  for (const key of ['name', 'description'] as const) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') {
      throw new Error(get(t)('frameleaf_workflows.validation_field_text', { values: { field: key } }));
    }
  }
  for (const key of ['enabled', 'logging'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      throw new Error(get(t)('frameleaf_workflows.validation_field_boolean', { values: { field: key } }));
    }
  }
  const sourceNodes = (hasTree ? value.tree : value.steps) as unknown[];
  validateRawNodes(sourceNodes, { count: 0 });
  if (JSON.stringify(value).length > WORKFLOW_LIMITS.bytes) {
    throw new Error(get(t)('frameleaf_workflows.validation_definition_size'));
  }
  const cloned = cloneJson(value) as Record<string, unknown> & { trigger: string; steps: unknown[]; tree?: unknown[] };
  if (!Array.isArray(cloned.steps)) {
    cloned.steps = [];
  }
  return cloned;
}

/** A draft from a complete definition document, keeping every field this app does not use. */
export function draftFromDocument(raw: unknown, previous?: WorkflowDraft): WorkflowDraft {
  const value = parseWorkflowDefinition(raw);
  const hasSource = value.source === null || isWorkflowSourceShape(value.source);
  const hasSchedule =
    value.schedule === null ||
    (isPlainObject(value.schedule) &&
      typeof value.schedule.cron === 'string' &&
      Object.keys(value.schedule).every((key) => key === 'cron'));
  const previousActions = previous ? draftActions(previous) : [];
  const previousById = new Map(previousActions.filter((step) => step.id).map((step) => [step.id, step]));
  const signedWebhooks = new Set(
    [...previousById.values()]
      .filter((step) => step.method.endsWith('#webhook') && step.storedSecrets.includes('secret'))
      .map((step) => step.id),
  );
  const signedStepMessage = get(t)('frameleaf_workflows.validation_signed_step');
  const seenIds = new Set<string>();

  const parseNodes = (rawNodes: Record<string, unknown>[]): WorkflowDraftNode[] =>
    rawNodes.map((node) => {
      if (isRawBlock(node)) {
        const blockId = typeof node.id === 'string' && node.id.trim() ? node.id : undefined;
        return {
          ...(blockId && { id: blockId }),
          kind: (node.kind as string).trim(),
          name: textOrNull(node.name),
          ...(isPlainObject(node.config) && { config: cloneJson(node.config) }),
          paths: (node.paths as Record<string, unknown>[]).map((path) => {
            const pathId = typeof path.id === 'string' && path.id.trim() ? path.id : undefined;
            return {
              ...(pathId && { id: pathId }),
              name: textOrNull(path.name),
              source: isPlainObject(path.source) ? (cloneJson(path.source) as WorkflowSourceDto) : null,
              steps: parseNodes(path.steps as Record<string, unknown>[]),
              extra: { ...(isPlainObject(path.extra) && path.extra), ...split(path, KNOWN_PATH_KEYS) },
            };
          }),
          extra: { ...(isPlainObject(node.extra) && node.extra), ...split(node, KNOWN_BLOCK_KEYS) },
        };
      }
      const id = typeof node.id === 'string' ? node.id : undefined;
      const before = id && !seenIds.has(id) ? previousById.get(id) : undefined;
      const signedWebhook = id && signedWebhooks.has(id);
      if (signedWebhook && (!before || before.method !== node.method)) {
        throw new Error(signedStepMessage);
      }
      if (id) {
        seenIds.add(id);
      }
      // The server uses the signed webhook's ID to require explicit credential replacement or removal when fields change.
      const same =
        before &&
        before.method === node.method &&
        (signedWebhook ||
          JSON.stringify(withoutCredentials(before.config)) ===
            JSON.stringify(withoutCredentials(node.config ?? null)));
      return {
        id: same ? before.id : undefined,
        method: node.method as string,
        config: (node.config as Record<string, unknown> | null | undefined) ?? null,
        enabled: node.enabled !== false,
        extra: { ...(isPlainObject(node.extra) && node.extra), ...split(node, KNOWN_STEP_KEYS) },
        storedSecrets: same ? before.storedSecrets : [],
      };
    });

  const parsedNodes = parseNodes((Array.isArray(value.tree) ? value.tree : value.steps) as Record<string, unknown>[]);
  if ([...signedWebhooks].some((id) => id && !seenIds.has(id))) {
    throw new Error(signedStepMessage);
  }
  const hasBlocks = nodesHaveBlocks(parsedNodes);
  return {
    name: (value.name as string | null | undefined) ?? null,
    ...(hasSource && { source: value.source as WorkflowSourceDto | null }),
    ...(hasSchedule && { schedule: value.schedule as WorkflowScheduleDto | null }),
    ...(value.layout !== undefined && { layout: cloneJson(value.layout) }),
    description: (value.description as string | null | undefined) ?? null,
    trigger: value.trigger,
    enabled: value.enabled === true,
    logging: value.logging !== false,
    extra: {
      ...(isPlainObject(value.extra) && value.extra),
      ...split(value, KNOWN_WORKFLOW_KEYS),
      ...(value.source !== undefined && !hasSource && { source: value.source }),
      ...(value.schedule !== undefined && !hasSchedule && { schedule: value.schedule }),
    },
    steps: hasBlocks ? flattenWorkflowActions(parsedNodes) : (parsedNodes as WorkflowDraftStep[]),
    ...(hasBlocks && { tree: parsedNodes }),
  };
}

const serializeTreeForDocument = (nodes: readonly WorkflowDraftNode[], portable = false): Record<string, unknown>[] =>
  nodes.map((node) => {
    const extra = portable ? (withoutCredentials(node.extra) as Record<string, unknown>) : node.extra;
    if (isDraftBlock(node)) {
      return {
        ...extra,
        ...(node.id && { id: node.id }),
        kind: node.kind,
        ...(node.name !== null && { name: node.name }),
        ...(node.config && { config: portable ? withoutCredentials(node.config) : cloneJson(node.config) }),
        paths: node.paths.map((path) => ({
          ...(portable ? (withoutCredentials(path.extra) as Record<string, unknown>) : path.extra),
          ...(path.id && { id: path.id }),
          ...(path.name !== null && { name: path.name }),
          source: path.source ? cloneJson(path.source) : null,
          steps: serializeTreeForDocument(path.steps, portable),
        })),
      };
    }
    return {
      ...extra,
      ...(!portable && node.id && { id: node.id }),
      method: node.method,
      config: portable ? withoutCredentials(node.config) : node.config,
      ...(!node.enabled && { enabled: false }),
    };
  });

const serializeTreeForDto = (nodes: readonly WorkflowDraftNode[]): Record<string, unknown>[] =>
  nodes.map((node) => {
    if (isDraftBlock(node)) {
      return {
        ...(node.id && { id: node.id }),
        kind: node.kind,
        name: node.name,
        ...(node.config && { config: cloneJson(node.config) }),
        paths: node.paths.map((path) => ({
          ...(path.id && { id: path.id }),
          name: path.name,
          source: path.source ? cloneJson(path.source) : null,
          steps: serializeTreeForDto(path.steps),
          extra: cloneJson(path.extra),
        })),
        extra: cloneJson(node.extra),
      };
    }
    return toStepDto(node);
  });

/** The complete definition as one document: additional fields inline, as they were imported. */
export function draftToDocument(draft: WorkflowDraft): Record<string, unknown> {
  const actions = draftActions(draft);
  return {
    ...draft.extra,
    ...((draft.source !== undefined || draft.schedule !== undefined) && {
      extra: {
        ...(draft.source !== undefined &&
          draft.extra.source !== undefined && { source: cloneJson(draft.extra.source) }),
        ...(draft.schedule !== undefined &&
          draft.extra.schedule !== undefined && { schedule: cloneJson(draft.extra.schedule) }),
      },
    }),
    ...(draft.source !== undefined && { source: cloneJson(draft.source) }),
    ...(draft.schedule !== undefined && { schedule: cloneJson(draft.schedule) }),
    ...(draft.layout !== undefined && { layout: cloneJson(draft.layout) }),
    name: draft.name,
    description: draft.description,
    trigger: draft.trigger,
    enabled: draft.enabled,
    logging: draft.logging,
    steps: actions.map((step) => ({
      ...step.extra,
      ...(step.id && { id: step.id }),
      method: step.method,
      config: step.config,
      ...(!step.enabled && { enabled: false }),
    })),
    ...(draftHasBlocks(draft) && { tree: serializeTreeForDocument(draftNodes(draft)) }),
  };
}

const withoutCredentials = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => withoutCredentials(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => !(isCredentialKey(key) && typeof child === 'string'))
      .map(([key, child]) => [key, withoutCredentials(child)]),
  );
};

/** The draft as a portable file: paused, with any credential typed into it left out. */
export function exportDraft(draft: WorkflowDraft): Record<string, unknown> {
  const { enabled: _, ...document } = draftToDocument(draft);
  delete document.tree;
  return {
    ...document,
    steps: (document.steps as Record<string, unknown>[]).map(({ id: _, ...step }) => ({
      ...step,
      config: withoutCredentials(step.config),
    })),
    ...(draftHasBlocks(draft) && { tree: serializeTreeForDocument(draftNodes(draft), true) }),
  };
}

const exportShareTreeNodes = (nodes: Record<string, unknown>[]): Record<string, unknown>[] =>
  nodes.map((node) => {
    const extra = isPlainObject(node.extra)
      ? (withoutCredentials(cloneJson(node.extra)) as Record<string, unknown>)
      : {};
    if (isRawBlock(node)) {
      const paths = Array.isArray(node.paths) ? (node.paths as Record<string, unknown>[]) : [];
      return {
        ...extra,
        ...(typeof node.id === 'string' && { id: node.id }),
        kind: node.kind,
        ...(typeof node.name === 'string' && node.name.trim() && { name: node.name }),
        ...(isPlainObject(node.config) && { config: withoutCredentials(cloneJson(node.config)) }),
        paths: paths.map((path) => ({
          ...(isPlainObject(path.extra) && (withoutCredentials(cloneJson(path.extra)) as Record<string, unknown>)),
          ...(typeof path.id === 'string' && { id: path.id }),
          ...(typeof path.name === 'string' && path.name.trim() && { name: path.name }),
          source: isPlainObject(path.source) ? cloneJson(path.source) : null,
          steps: Array.isArray(path.steps) ? exportShareTreeNodes(path.steps as Record<string, unknown>[]) : [],
        })),
      };
    }
    return {
      ...extra,
      method: node.method,
      config: withoutCredentials(cloneJson(node.config ?? null)),
      ...(node.enabled === false && { enabled: false }),
    };
  });

/** The portable file for a stored workflow: no ids, no stored credentials, every additional field. */
export function exportDocument(share: WorkflowShareResponseDto): Record<string, unknown> {
  return {
    ...share.extra,
    ...((share.source !== undefined || share.schedule !== undefined) && {
      extra: {
        ...(share.source !== undefined &&
          share.extra.source !== undefined && { source: cloneJson(share.extra.source) }),
        ...(share.schedule !== undefined &&
          share.extra.schedule !== undefined && { schedule: cloneJson(share.extra.schedule) }),
      },
    }),
    ...(share.source !== undefined && { source: cloneJson(share.source) }),
    ...(share.schedule !== undefined && { schedule: cloneJson(share.schedule) }),
    ...(share.layout !== undefined && { layout: cloneJson(share.layout) }),
    name: share.name,
    description: share.description,
    trigger: share.trigger,
    steps: share.steps.map((step) => ({
      ...step.extra,
      method: step.method,
      config: step.config,
      ...(step.enabled === false && { enabled: false }),
    })),
    ...(Array.isArray(share.tree) && share.tree.length > 0 && { tree: exportShareTreeNodes(share.tree) }),
  };
}

export const parseResponseTree = (nodes: Record<string, unknown>[]): WorkflowDraftNode[] =>
  nodes.map((node) => {
    if (isRawBlock(node)) {
      const paths = Array.isArray(node.paths) ? (node.paths as Record<string, unknown>[]) : [];
      return {
        ...(typeof node.id === 'string' && { id: node.id }),
        kind: String(node.kind),
        name: textOrNull(node.name),
        ...(isPlainObject(node.config) && { config: cloneJson(node.config) }),
        paths: paths.map((path) => ({
          ...(typeof path.id === 'string' && { id: path.id }),
          name: textOrNull(path.name),
          source: isPlainObject(path.source) ? (cloneJson(path.source) as WorkflowSourceDto) : null,
          steps: Array.isArray(path.steps) ? parseResponseTree(path.steps as Record<string, unknown>[]) : [],
          extra: isPlainObject(path.extra) ? cloneJson(path.extra) : {},
        })),
        extra: isPlainObject(node.extra) ? cloneJson(node.extra) : {},
      };
    }
    return {
      ...(typeof node.id === 'string' && { id: node.id }),
      method: String(node.method),
      config: isPlainObject(node.config) ? cloneJson(node.config) : null,
      enabled: node.enabled !== false,
      extra: isPlainObject(node.extra) ? cloneJson(node.extra) : {},
      storedSecrets: Array.isArray(node.storedSecrets)
        ? node.storedSecrets.filter((item): item is string => typeof item === 'string')
        : [],
    };
  });

export function draftFromWorkflow(workflow: WorkflowResponseDto): WorkflowDraft {
  const tree = Array.isArray(workflow.tree) && workflow.tree.length > 0 ? parseResponseTree(workflow.tree) : undefined;
  const hasBlocks = tree !== undefined && nodesHaveBlocks(tree);
  return {
    name: workflow.name,
    ...(workflow.source !== undefined && { source: cloneJson(workflow.source) }),
    ...(workflow.schedule !== undefined && { schedule: cloneJson(workflow.schedule) }),
    ...(workflow.layout !== undefined && { layout: cloneJson(workflow.layout) }),
    description: workflow.description,
    trigger: workflow.trigger,
    enabled: workflow.enabled,
    logging: workflow.logging,
    extra: cloneJson(workflow.extra),
    steps: hasBlocks
      ? flattenWorkflowActions(tree)
      : workflow.steps.map((step) => ({
          id: step.id,
          method: step.method,
          config: cloneJson(step.config),
          enabled: step.enabled,
          extra: cloneJson(step.extra),
          storedSecrets: step.storedSecrets,
        })),
    ...(hasBlocks && { tree }),
  };
}

export const emptyDraft = (trigger = 'AssetCreate'): WorkflowDraft => ({
  name: null,
  description: null,
  trigger,
  enabled: false,
  logging: true,
  extra: {},
  steps: [],
});

const toStepDto = (step: WorkflowDraftStep): WorkflowStepDto => ({
  ...(step.id && { id: step.id }),
  method: step.method,
  config: step.config,
  enabled: step.enabled,
  extra: step.extra,
});

export const draftToCreateDto = (draft: WorkflowDraft, options?: { sendTree?: boolean }): WorkflowCreateDto => {
  const hasBlocks = draftHasBlocks(draft);
  const actions = draftActions(draft);
  return {
    ...(draft.source !== undefined && { source: cloneJson(draft.source) }),
    ...(draft.schedule !== undefined && { schedule: cloneJson(draft.schedule) }),
    ...(draft.layout !== undefined && { layout: cloneJson(draft.layout) }),
    name: draft.name,
    description: draft.description,
    trigger: draft.trigger,
    enabled: draft.enabled,
    logging: draft.logging,
    extra: draft.extra,
    steps: actions.map((step) => toStepDto(step)),
    ...((hasBlocks || options?.sendTree) && { tree: serializeTreeForDto(draftNodes(draft)) }),
  };
};

export const draftToUpdateDto = (draft: WorkflowDraft, options?: { sendTree?: boolean }): WorkflowUpdateDto =>
  draftToCreateDto(draft, options);

/** A workflow file chosen for import, as a paused draft. */
export function importWorkflowFile(text: string, size: number): WorkflowDraft {
  if (size > WORKFLOW_LIMITS.fileBytes) {
    throw new Error(get(t)('frameleaf_workflows.validation_file_size'));
  }
  return { ...draftFromDocument(text), enabled: false };
}

// ---------------------------------------------------------------------------------------------------
// Schemas and parameters

export const methodSchema = (method: PluginMethodResponseDto | undefined): WorkflowParameterSchema =>
  (method?.schema as WorkflowParameterSchema | undefined) ?? {};

export const isObjectSchema = (schema: WorkflowParameterSchema) =>
  !schema.array && schema.type !== 'array' && (!!schema.properties || schema.type === 'object');

export const isArraySchema = (schema: WorkflowParameterSchema) => !!schema.array || schema.type === 'array';

export function schemaDefaults(schema: WorkflowParameterSchema): unknown {
  if (Object.hasOwn(schema, 'default')) {
    return cloneJson(schema.default);
  }
  if (isArraySchema(schema)) {
    return [];
  }
  if (schema.properties || schema.type === 'object') {
    return Object.fromEntries(
      Object.entries(schema.properties ?? {})
        .filter(([key, property]) => (schema.required ?? []).includes(key) || Object.hasOwn(property, 'default'))
        .map(([key, property]) => [key, schemaDefaults(property)]),
    );
  }
  if (schema.enum) {
    return schema.enum[0];
  }
  if (schema.type === 'boolean') {
    return false;
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    return schema.minimum ?? 0;
  }
  return '';
}

/** Properties in the order the plugin asks for, then as declared. */
export const orderedProperties = (schema: WorkflowParameterSchema) =>
  [...Object.entries(schema.properties ?? {})].sort(
    ([, a], [, b]) => (a.uiHint?.order ?? 99) - (b.uiHint?.order ?? 99),
  );

/** A required field another field can stand in for: "Add to albums" can name an album to find or create. */
const REQUIRED_FIELD_ALTERNATIVES: Record<string, string> = { albumIds: 'albumName' };

/**
 * FL-2242: the titles of the required fields an object config leaves without a value, as the server
 * counts them. A required list with nothing in it, or required text left blank, is as missing as an
 * absent key: "Add tags" with no tags would otherwise save and run on every photo doing nothing.
 */
export function missingRequiredFields(schema: WorkflowParameterSchema, config: Record<string, unknown>): string[] {
  const blank = (key: string) => {
    const value = config[key];
    return (
      !Object.hasOwn(config, key) ||
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === 'string' && value.trim() === '' && !schema.properties?.[key]?.enum?.includes(value))
    );
  };
  return (schema.required ?? [])
    .filter((key) => {
      const alternative = REQUIRED_FIELD_ALTERNATIVES[key];
      const filledInstead = !!alternative && Object.hasOwn(schema.properties ?? {}, alternative) && !blank(alternative);
      return blank(key) && !filledInstead;
    })
    .map((key) => schema.properties?.[key]?.title ?? key);
}

export function validateStepConfig(
  schema: WorkflowParameterSchema,
  config: unknown,
  path = get(t)('frameleaf_workflows.parameters'),
): string[] {
  if (config === undefined) {
    return [get(t)('frameleaf_workflows.validation_missing', { values: { path } })];
  }
  if (config === null) {
    return (schema.required ?? []).length > 0
      ? [get(t)('frameleaf_workflows.validation_required_values', { values: { path } })]
      : [];
  }
  if (isArraySchema(schema)) {
    if (!Array.isArray(config)) {
      return [get(t)('frameleaf_workflows.validation_list', { values: { path } })];
    }
    const child = schema.array ? { ...schema, array: false } : (schema.items ?? {});
    return config.flatMap((value, index) => validateStepConfig(child, value, `${path} ${index + 1}`));
  }
  if (schema.properties || schema.type === 'object') {
    if (!isPlainObject(config)) {
      return [get(t)('frameleaf_workflows.validation_object', { values: { path } })];
    }
    const errors = missingRequiredFields(schema, config).map((field) =>
      get(t)('frameleaf_workflows.validation_required', { values: { path, field } }),
    );
    for (const [key, value] of Object.entries(config)) {
      const property = schema.properties?.[key];
      if (property) {
        errors.push(...validateStepConfig(property, value, `${path} / ${property.title ?? key}`));
      }
    }
    return errors;
  }
  const errors: string[] = [];
  if (schema.enum && !schema.enum.includes(config)) {
    errors.push(get(t)('frameleaf_workflows.validation_choice', { values: { path } }));
  }
  if (schema.type === 'string' && typeof config !== 'string') {
    errors.push(get(t)('frameleaf_workflows.validation_text', { values: { path } }));
  }
  if (schema.type === 'boolean' && typeof config !== 'boolean') {
    errors.push(get(t)('frameleaf_workflows.validation_boolean', { values: { path } }));
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (
      typeof config !== 'number' ||
      !Number.isFinite(config) ||
      (schema.type === 'integer' && !Number.isSafeInteger(config))
    ) {
      errors.push(
        get(t)('frameleaf_workflows.validation_number', {
          values: {
            path,
            type: get(t)(
              schema.type === 'integer' ? 'frameleaf_workflows.type_integer' : 'frameleaf_workflows.type_number',
            ),
          },
        }),
      );
    } else if (
      (schema.minimum !== undefined && config < schema.minimum) ||
      (schema.maximum !== undefined && config > schema.maximum)
    ) {
      errors.push(get(t)('frameleaf_workflows.validation_range', { values: { path } }));
    }
  }
  return errors;
}

/** Credential parameter names: the server keeps their values and never returns them. */
export const isCredentialKey = (key: string) =>
  /^(headerValue|password|token|secret|authorization|apiKey|clientSecret)$/i.test(key);

/** Sets (or with `undefined`, removes) one parameter, keeping every other field of the step. */
export function updateWorkflowParameter(config: unknown, path: string[], value: unknown): Record<string, unknown> {
  if (path.length === 0 || path.some((key) => ['__proto__', 'prototype', 'constructor'].includes(key))) {
    throw new Error('Unsupported parameter path.');
  }
  const next = cloneJson(isPlainObject(config) ? config : {});
  let cursor: Record<string, unknown> = next;
  for (const key of path.slice(0, -1)) {
    if (!isPlainObject(cursor[key])) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const last = path.at(-1)!;
  if (value === undefined) {
    delete cursor[last];
  } else {
    cursor[last] = value;
  }
  return next;
}

// ---------------------------------------------------------------------------------------------------
// What can run

const parseMethod = (method: string) => /^([^@#\s]+)(?:@[^#\s]*)?#([^@#\s]+)$/.exec(method);

/** The installed method a step names, with or without a version. */
export function findMethod(methods: PluginMethodResponseDto[], method: string) {
  const match = parseMethod(method);
  return match ? methods.find((item) => item.key === `${match[1]}#${match[2]}`) : undefined;
}

const collectBlocks = (nodes: readonly WorkflowDraftNode[]): WorkflowDraftBlock[] =>
  nodes.flatMap((node) =>
    isDraftBlock(node) ? [node, ...node.paths.flatMap((path) => collectBlocks(path.steps))] : [],
  );

/** The blocks that come straight after an action in their own list (If a step fails guards that action). */
const blocksAfterAnAction = (nodes: readonly WorkflowDraftNode[], found = new Set<WorkflowDraftBlock>()) => {
  for (const [index, node] of nodes.entries()) {
    if (!isDraftBlock(node)) {
      continue;
    }
    const before = nodes[index - 1];
    if (before && !isDraftBlock(before)) {
      found.add(node);
    }
    for (const path of node.paths) {
      blocksAfterAnAction(path.steps, found);
    }
  }
  return found;
};

const isWholeNumber = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** FL-1978: what is wrong with the settings of a block that has them; mirrors the server's check. */
function blockSettingsProblem(block: WorkflowDraftBlock, afterAction: boolean): string | undefined {
  const config = block.config ?? {};
  switch (block.kind) {
    case 'wait': {
      const ok =
        config.until === undefined
          ? isWholeNumber(config.minutes, 1, WORKFLOW_WAIT_MAX_MINUTES)
          : config.minutes === undefined &&
            typeof config.until === 'string' &&
            /^([01]\d|2[0-3]):[0-5]\d$/.test(config.until);
      return ok ? undefined : get(t)('automation_wait_problem');
    }
    case 'ask': {
      const { by, days, onTimeout } = config;
      const ok =
        (by === undefined || ['notification', 'email', 'both'].includes(by as string)) &&
        (days === undefined || [1, 3, 7].includes(days as number)) &&
        (onTimeout === undefined || ['skip', 'continue'].includes(onTimeout as string));
      return ok ? undefined : get(t)('automation_problem_ask');
    }
    case 'limit': {
      const ok = isWholeNumber(config.count, 1, WORKFLOW_LIMIT_MAX) && ['hour', 'day'].includes(config.per as string);
      return ok ? undefined : get(t)('automation_limit_problem');
    }
    case 'setVar': {
      if (typeof config.name !== 'string' || !WORKFLOW_VALUE_NAME.test(config.name)) {
        return get(t)('automation_problem_set_var_name');
      }
      if (WORKFLOW_BUILT_IN_VALUES.includes(config.name)) {
        return get(t)('automation_problem_set_var_builtin', { values: { name: config.name } });
      }
      return typeof config.value === 'string' && config.value.length <= WORKFLOW_VALUE_MAX
        ? undefined
        : get(t)('automation_problem_set_var_value');
    }
    case 'run': {
      return typeof config.workflowId === 'string' && config.workflowId ? undefined : get(t)('automation_problem_run');
    }
    case 'onError': {
      if (block.paths.length !== 1 || block.paths[0].source) {
        return get(t)('automation_problem_on_error_shape');
      }
      if (config.retries !== undefined && !isWholeNumber(config.retries, 0, 5)) {
        return get(t)('automation_problem_on_error_retries');
      }
      return afterAction ? undefined : get(t)('automation_problem_on_error_place');
    }
    default: {
      return undefined;
    }
  }
}

/** What stops a draft from running with the installed methods and triggers; every step and block counts. */
export function workflowProblems(
  draft: Pick<WorkflowDraft, 'trigger' | 'steps' | 'tree' | 'source' | 'schedule'> &
    Partial<Pick<WorkflowDraft, 'enabled'>>,
  methods: PluginMethodResponseDto[],
  triggers: WorkflowTriggerResponseDto[],
  eventTriggers: WorkflowEventTriggerResponseDto[] = [],
): WorkflowProblem[] {
  const problems: WorkflowProblem[] = [];
  const trigger = triggers.find((item) => item.trigger === draft.trigger);
  // FL-819: a Frameleaf event feeds only a step that sends it on, the webhook
  const event = eventTriggers.some((item) => item.trigger === draft.trigger);
  if (!trigger && !event) {
    problems.push({ message: get(t)('frameleaf_workflows.validation_trigger_unavailable') });
  }
  if (
    trigger &&
    (['Schedule', 'AssetChanged'].includes(draft.trigger) || draft.schedule) &&
    !isPlainObject(draft.source?.filter)
  ) {
    problems.push({ message: get(t)('frameleaf_workflows.validation_filter_required') });
  }
  if (trigger && draft.trigger === 'Schedule' && !draft.schedule) {
    problems.push({ message: get(t)('frameleaf_workflows.validation_schedule_required') });
  }
  const nodes = draftNodes(draft);
  if (countTreeNodes(nodes) > WORKFLOW_LIMITS.steps) {
    problems.push({ message: get(t)('frameleaf_workflows.validation_definition_shape') });
  }
  const blocks = collectBlocks(nodes);
  const unsupportedActions = new Set<WorkflowDraftStep>();
  if (blocks.length > 0) {
    const supportsPhotos = !!trigger && trigger.types.includes('AssetV1' as (typeof trigger.types)[number]);
    if (!supportsPhotos) {
      problems.push({ message: get(t)('automation_problem_blocks_need_photo_trigger') });
    }
    const afterAction = blocksAfterAnAction(nodes);
    for (const block of blocks) {
      if (!WORKFLOW_BLOCK_KINDS.includes(block.kind as WorkflowBlockKind)) {
        problems.push({
          blockId: block.id,
          unavailable: true,
          message: get(t)('automation_problem_block_unavailable', { values: { kind: block.kind } }),
        });
        for (const path of block.paths) {
          for (const action of flattenWorkflowActions(path.steps)) {
            unsupportedActions.add(action);
          }
        }
        continue;
      }
      const settings = blockSettingsProblem(block, afterAction.has(block));
      if (settings) {
        problems.push({ blockId: block.id, message: settings });
        continue;
      }
      if (!['split', 'switch'].includes(block.kind)) {
        continue;
      }
      if (block.kind === 'split') {
        if (block.paths.length !== 2 || !block.paths[0].source || block.paths[1].source !== null) {
          problems.push({ blockId: block.id, message: get(t)('automation_problem_split_shape') });
          continue;
        }
        if (
          block.config?.on === 'answer' &&
          blocks.slice(0, blocks.indexOf(block)).every(({ kind }) => kind !== 'ask')
        ) {
          problems.push({ blockId: block.id, message: get(t)('automation_problem_split_answer') });
          continue;
        }
      } else if (
        block.kind === 'switch' &&
        (block.paths.length < 2 || block.paths.slice(0, -1).some((path) => !path.source))
      ) {
        problems.push({ blockId: block.id, message: get(t)('automation_problem_switch_shape') });
        continue;
      }
      for (const path of block.paths) {
        if (path.source !== null && !isWorkflowSourceShape(path.source)) {
          problems.push({ blockId: block.id, message: get(t)('automation_problem_path_source') });
          break;
        }
      }
    }
  }
  for (const [index, step] of draftActions(draft).entries()) {
    // Hidden actions inside unsupported blocks are preserved opaquely on paused saves.
    if (!draft.enabled && unsupportedActions.has(step)) {
      continue;
    }
    const label = get(t)('frameleaf_workflows.validation_step', { values: { number: index + 1 } });
    const method = findMethod(methods, step.method);
    if (!method) {
      problems.push({
        step: index,
        message: get(t)('frameleaf_workflows.validation_method_unavailable', { values: { step: label } }),
      });
      continue;
    }
    if (trigger && method.types.every((type) => !trigger.types.includes(type))) {
      problems.push({
        step: index,
        message: get(t)('frameleaf_workflows.validation_method_trigger', { values: { step: label } }),
      });
    }
    if (event && !method.frameleafEvents) {
      problems.push({
        step: index,
        message: get(t)('frameleaf_workflows.validation_event_method', { values: { step: label } }),
      });
    }
    // a stored credential is on the server even though the draft does not hold it
    let config: unknown = step.config ?? {};
    for (const path of step.storedSecrets) {
      const keys = path.split('.');
      if (!hasPath(config, keys)) {
        config = updateWorkflowParameter(config, keys, '•');
      }
    }
    const [first] = validateStepConfig(methodSchema(method), config, label);
    if (first) {
      problems.push({ step: index, message: first });
    }
  }
  return problems;
}

export type WorkflowPreviewStep = {
  index: number;
  method: string;
  /** The installed method's title, when the step names one. */
  title?: string;
  result: 'validated' | 'disabled';
};

/**
 * "Check and preview" (FL-82): a dry run built on the client from the plugin method schemas, as the
 * prototype's `previewWorkflow` (utilities-data.mjs) does. It only succeeds for a definition with no
 * problems and says, step by step, what a run would do. Nothing is executed and no webhook is sent;
 * running still needs the server's workflow service (owner decision FL-146: client-side dry run).
 */
export function previewWorkflow(
  draft: Pick<WorkflowDraft, 'trigger' | 'steps' | 'tree' | 'source' | 'schedule'>,
  methods: PluginMethodResponseDto[],
  triggers: WorkflowTriggerResponseDto[],
  eventTriggers: WorkflowEventTriggerResponseDto[] = [],
): { problems: WorkflowProblem[]; steps: WorkflowPreviewStep[] } {
  const problems = workflowProblems(draft, methods, triggers, eventTriggers);
  if (problems.length > 0) {
    return { problems, steps: [] };
  }
  return {
    problems,
    steps: draftActions(draft).map((step, index) => ({
      index,
      method: step.method,
      title: findMethod(methods, step.method)?.title,
      result: step.enabled ? 'validated' : 'disabled',
    })),
  };
}

const hasPath = (value: unknown, path: string[]) => {
  let cursor = value;
  for (const key of path) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, key)) {
      return false;
    }
    cursor = cursor[key];
  }
  return true;
};

export const isFilterMethod = (method: PluginMethodResponseDto | undefined) => !!method?.uiHints.includes('Filter');

/** The file name of an exported workflow. */
export const exportFileName = (name: string | null) =>
  `${
    (name ?? '')
      .trim()
      .replaceAll(/[^\w -]+/g, '')
      .replaceAll(/\s+/g, '-')
      .toLowerCase() || 'frameleaf-workflow'
  }.json`;
