import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { WorkflowIssueCode, WorkflowType } from 'src/enum.js';
import {
  type WorkflowDefinitionBlock,
  type WorkflowDefinitionDocument,
  type WorkflowDefinitionNode,
  type WorkflowDefinitionPath,
  type WorkflowDefinitionStep,
} from 'src/schema/tables/workflow-definition.table.js';
import { cameraName } from 'src/utils/analytics.js';
import {
  type WorkflowSchedule,
  WorkflowScheduleSchema,
  type WorkflowSource,
  WorkflowSourceSchema,
  nextWorkflowOccurrence,
} from 'src/utils/workflow-source.js';
import { isMethodCompatible, parseMethodString, triggerMap } from 'src/utils/workflow.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

export const isDefinitionBlock = (node: WorkflowDefinitionNode): node is WorkflowDefinitionBlock => 'kind' in node;

/**
 * Workflow definitions (FL-82), ported from the design template's `workflow-schema.mjs`.
 *
 * A definition is kept exactly as its owner wrote or imported it: unknown methods, their parameters
 * and fields this server does not use all survive. What can run is decided separately, by
 * `workflowIssues`, against the plugins installed and enabled right now; a definition with issues
 * can be stored paused but never enabled or executed.
 */

export const WORKFLOW_LIMITS = Object.freeze({ bytes: 256_000, steps: 100, depth: 24, nodes: 12_000 });

/** A method an enabled, installed plugin provides, with the parameter schema it declares. */
export type WorkflowMethodDefinition = {
  id: string;
  name: string;
  pluginName: string;
  types: WorkflowType[];
  schema: WorkflowParameterSchema | null;
};

export type WorkflowParameterSchema = {
  type?: string;
  title?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  array?: boolean;
  items?: WorkflowParameterSchema;
  required?: string[];
  properties?: Record<string, WorkflowParameterSchema>;
};

export type WorkflowIssue = { step?: number; code: WorkflowIssueCode; message: string };

// ---------------------------------------------------------------------------------------------------
// FL-1975: the tree of steps

/**
 * The block kinds this server runs: `split` is If / otherwise, `switch` is Choose a path, and (FL-1977)
 * `setVar` is Remember a value, `run` is Run another automation, `onError` is If a step fails, and
 * (FL-1976) `wait` is Wait, `ask` is Ask me first, `limit` is At most: a run stops at those three.
 */
export const WORKFLOW_BLOCK_KINDS = ['split', 'switch', 'setVar', 'run', 'onError', 'wait', 'ask', 'limit'] as const;
/** FL-1976: the blocks a run stops at, to carry on later. */
export const WORKFLOW_PAUSE_KINDS = ['wait', 'ask', 'limit'] as const;
export const pauseKind = (kind: string) => WORKFLOW_PAUSE_KINDS.find((candidate) => candidate === kind);
/** FL-1976: the longest Wait, a year, in minutes. */
export const WORKFLOW_MAX_WAIT_MINUTES = 525_600;
/** FL-1976: an If / otherwise with `config.on: "answer"` takes its first path when Ask me first was answered yes. */
export const isAnswerSplit = (block: WorkflowDefinitionBlock) =>
  block.kind === 'split' && block.config?.on === 'answer';

/** FL-1977: the most times If a step fails tries the step before it again. */
export const WORKFLOW_MAX_RETRIES = 5;
/** FL-1977: how deep a chain of Run another automation goes before it is refused. */
export const WORKFLOW_MAX_CHAIN = 5;

/** Every action of a tree, in the order they would run if every path were taken. */
export const workflowActions = (nodes: WorkflowDefinitionNode[]): WorkflowDefinitionStep[] =>
  nodes.flatMap((node) =>
    isDefinitionBlock(node) ? node.paths.flatMap((path) => workflowActions(path.steps)) : [node],
  );

/** Every block of a tree, outer blocks first. */
export const workflowBlocks = (nodes: WorkflowDefinitionNode[]): WorkflowDefinitionBlock[] =>
  nodes.flatMap((node) =>
    isDefinitionBlock(node) ? [node, ...node.paths.flatMap((path) => workflowBlocks(path.steps))] : [],
  );

/** FL-1975: a definition with a block opens in Advanced. */
export const needsAdvanced = (definition: Pick<WorkflowDefinitionDocument, 'steps'>) =>
  definition.steps.some((node) => isDefinitionBlock(node));

type MappedNode<T> =
  | T
  | (Omit<WorkflowDefinitionBlock, 'paths'> & {
      paths: Array<Omit<WorkflowDefinitionPath, 'steps'> & { steps: MappedNode<T>[] }>;
    });

/** The same tree with each action replaced by `map(action)`. */
export const mapWorkflowActions = <T>(
  nodes: WorkflowDefinitionNode[],
  map: (action: WorkflowDefinitionStep) => T,
): MappedNode<T>[] =>
  nodes.map((node) =>
    isDefinitionBlock(node)
      ? { ...node, paths: node.paths.map((path) => ({ ...path, steps: mapWorkflowActions(path.steps, map) })) }
      : map(node),
  );

export type WorkflowRunPath = Array<{ blockId: string; pathId: string | null }>;

/** FL-1977: what one photo does, in order: an action (with what to do if it fails), or a block. */
export type WorkflowPlanItem =
  | {
      type: 'action';
      step: WorkflowDefinitionStep;
      /** If a step fails: try again this many times, then run these and carry on. */
      onError?: { blockId: string; pathId: string | null; retries: number; items: WorkflowPlanItem[] };
    }
  | { type: 'block'; block: WorkflowDefinitionBlock };

/** An item still to run; `afterFailure` for one on the path of a step that failed. */
export type WorkflowPendingItem = { item: WorkflowPlanItem; afterFailure: boolean };

/** If / otherwise and Choose a path: the photo takes one of its paths, chosen as it gets there (FL-2008). */
export const isPathBlock = (block: WorkflowDefinitionBlock) => block.kind === 'split' || block.kind === 'switch';

/**
 * One list of steps as what a photo runs, in order. A block with paths is one item: the run puts the steps
 * of the path it takes in its place when it gets there.
 */
export const planWorkflowItems = (nodes: WorkflowDefinitionNode[]): WorkflowPlanItem[] => {
  const items: WorkflowPlanItem[] = [];
  for (const node of nodes) {
    if (!isDefinitionBlock(node)) {
      items.push({ type: 'action', step: node });
      continue;
    }
    if (node.kind !== 'onError') {
      items.push({ type: 'block', block: node });
      continue;
    }
    // guards the action just before it; one with no action there has nothing to guard
    const guarded = items.at(-1);
    const failed = node.paths[0];
    if (guarded?.type === 'action' && !guarded.onError) {
      guarded.onError = {
        blockId: node.id,
        pathId: failed?.id ?? null,
        retries: retriesOf(node),
        items: failed ? planWorkflowItems(failed.steps) : [],
      };
    }
  }
  return items;
};

/** The paths a run took so far, by block; null for a photo no path took. */
export type WorkflowTakenPaths = Map<string, string | null>;

/**
 * The path already taken at a block: null when no path took the photo, undefined when that is still to be
 * decided, as it is when the block no longer has the path (it was edited since).
 */
export const takenPath = (
  block: WorkflowDefinitionBlock,
  taken: WorkflowTakenPaths,
): WorkflowDefinitionPath | null | undefined => {
  const pathId = taken.get(block.id);
  return pathId === null ? null : block.paths.find((path) => path.id === pathId);
};

/**
 * Chooses the path of a block for the photo as it is now: the first whose condition `matches`; a path
 * without one takes every photo left, and a photo no path takes (null) goes straight on to the step after
 * the block. `answer` is what Ask me first was told (FL-1976).
 */
export const choosePath = async (
  block: WorkflowDefinitionBlock,
  matches: (source: WorkflowSource) => Promise<boolean>,
  answer?: string,
): Promise<WorkflowDefinitionPath | null> => {
  // only a yes takes the first path, whatever condition a file gave it
  if (isAnswerSplit(block)) return block.paths[answer === 'yes' ? 0 : 1] ?? null;
  for (const path of block.paths) {
    if (!path.source || (await matches(path.source))) return path;
  }
  return null;
};

/**
 * The failure paths around a block. A split around it is not told: its choice is recorded as the photo passes it,
 * so one with none was added while the photo waited, and its condition was never checked.
 */
const pathTo = (nodes: WorkflowDefinitionNode[], blockId: string): WorkflowRunPath | undefined => {
  for (const node of nodes) {
    if (!isDefinitionBlock(node)) continue;
    if (node.id === blockId) return [];
    for (const path of node.paths) {
      const rest = pathTo(path.steps, blockId);
      if (rest) return node.kind === 'onError' ? [{ blockId: node.id, pathId: path.id }, ...rest] : rest;
    }
  }
};

/**
 * Where a retry or a resumed run carries on: what it leaves out, what is still to run from the first item
 * `isStart` accepts, and the path that led there. Blocks on the way go down the path in `taken`; nothing is
 * found behind a block the photo had not reached. `blockId` names a block the run stopped at: the failure
 * paths around it count as taken.
 */
export const resumeWorkflowItems = (
  nodes: WorkflowDefinitionNode[],
  taken: WorkflowTakenPaths,
  isStart: (item: WorkflowPlanItem) => boolean,
  blockId?: string,
): { skipped: WorkflowPlanItem[]; pending: WorkflowPendingItem[]; path: WorkflowRunPath } | undefined => {
  const way = new Map([
    ...(blockId === undefined ? [] : (pathTo(nodes, blockId) ?? [])).map(
      (step) => [step.blockId, step.pathId] as const,
    ),
    ...taken,
  ]);
  const skipped: WorkflowPlanItem[] = [];
  const path: WorkflowRunPath = [];
  const pending = planWorkflowItems(nodes).map((item) => ({ item, afterFailure: false }));
  for (let next = pending[0]; next; next = pending[0]) {
    const { item, afterFailure } = next;
    if (isStart(item)) return { skipped, pending, path };
    pending.shift();
    skipped.push(item);
    if (item.type === 'block') {
      const chosen = isPathBlock(item.block) ? takenPath(item.block, way) : undefined;
      if (chosen === undefined) continue;
      path.push({ blockId: item.block.id, pathId: chosen?.id ?? null });
      pending.unshift(...planWorkflowItems(chosen?.steps ?? []).map((step) => ({ item: step, afterFailure })));
    } else if (item.onError && way.has(item.onError.blockId)) {
      path.push({ blockId: item.onError.blockId, pathId: item.onError.pathId });
      pending.unshift(...item.onError.items.map((step) => ({ item: step, afterFailure: true })));
    }
  }
};

/** FL-1976: when a Wait block lets the photo go on: after its minutes, or at its next time of day. */
export const waitResumeAt = (config: Record<string, unknown> | null | undefined, now: Date, timezone: string): Date => {
  const until = typeof config?.until === 'string' ? /^(\d{2}):(\d{2})$/.exec(config.until) : null;
  if (until) return nextWorkflowOccurrence({ cron: `${Number(until[2])} ${Number(until[1])} * * *` }, now, timezone);
  return new Date(now.getTime() + Number(config?.minutes ?? 0) * 60_000);
};

const retriesOf = (block: WorkflowDefinitionBlock) => {
  const retries = block.config?.retries;
  return typeof retries === 'number' && Number.isSafeInteger(retries)
    ? Math.min(Math.max(retries, 0), WORKFLOW_MAX_RETRIES)
    : 0;
};

// ---------------------------------------------------------------------------------------------------
// FL-1977: values a run remembers

/** The values every run has, read from the photo. `album` only when the photo was just added to one. */
export const WORKFLOW_BUILT_IN_VALUES = [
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
] as const;

const VALUE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const VALUE_USE = /{{\s*([A-Za-z][A-Za-z0-9_]*)\s*}}/g;

/** The names text uses as `{{name}}`, anywhere in a step's settings. */
export const valueNamesUsed = (value: unknown): string[] => {
  if (typeof value === 'string')
    return value
      .matchAll(VALUE_USE)
      .map((match) => match[1]!)
      .toArray();
  if (Array.isArray(value)) return value.flatMap((item) => valueNamesUsed(item));
  if (isPlainObject(value)) return Object.values(value).flatMap((item) => valueNamesUsed(item));
  return [];
};

/** Settings with each `{{name}}` the run knows replaced by its value; a name it does not know is left as written. */
export const fillValues = <T>(value: T, values: Record<string, string>): T => {
  if (typeof value === 'string') {
    return value.replaceAll(VALUE_USE, (written, name: string) =>
      Object.hasOwn(values, name) ? values[name]! : written,
    ) as T;
  }
  if (Array.isArray(value)) return value.map((item) => fillValues(item, values)) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillValues(item, values)])) as T;
  }
  return value;
};

type ValuePhoto = {
  localDateTime?: Date | string | null;
  exifInfo?: {
    city?: string | null;
    state?: string | null;
    country?: string | null;
    make?: string | null;
    model?: string | null;
  } | null;
};

/** The built-in values of one photo. Plugins run in UTC, and so does this: the date is the photo's own local date. */
export const builtInValues = (photo: ValuePhoto, people: string[], album?: string): Record<string, string> => {
  const taken = photo.localDateTime ? new Date(photo.localDateTime) : null;
  const iso = taken && !Number.isNaN(taken.getTime()) ? taken.toISOString() : '';
  const { city, state, country, make, model } = photo.exifInfo ?? {};
  // "Emma", "Emma and Noah", "Emma, Noah and Ada"
  const joined = people.length > 1 ? `${people.slice(0, -1).join(', ')} and ${people.at(-1)}` : (people[0] ?? '');
  return {
    date: iso.slice(0, 10),
    year: iso.slice(0, 4),
    month: iso.slice(5, 7),
    decade: iso ? `${iso.slice(0, 3)}0s` : '',
    place: city || state || country || '',
    city: city ?? '',
    country: country ?? '',
    people: joined,
    person: joined,
    camera: cameraName(make, model) ?? make ?? '',
    ...(album !== undefined && { album }),
  };
};

/** What is wrong with the blocks of a tree; an unknown kind is kept, but cannot run. */
const blockIssues = (definition: Pick<WorkflowDefinitionDocument, 'trigger' | 'steps'>): WorkflowIssue[] => {
  const blocks = workflowBlocks(definition.steps);
  if (blocks.length === 0) return [];
  const issues: WorkflowIssue[] = [];
  if (
    !Object.hasOwn(triggerMap, definition.trigger) ||
    !triggerMap[definition.trigger as WorkflowTrigger].includes(WorkflowType.AssetV1)
  ) {
    issues.push({
      code: WorkflowIssueCode.ConfigInvalid,
      message: 'Blocks only Advanced can show need a trigger about a photo.',
    });
  }
  for (const block of blocks) {
    if (!(WORKFLOW_BLOCK_KINDS as readonly string[]).includes(block.kind)) {
      issues.push({
        code: WorkflowIssueCode.MethodUnavailable,
        message: `This server cannot run the "${block.kind}" block. Its definition is retained.`,
      });
      continue;
    }
    if (isAnswerSplit(block)) {
      // the answer decides, not a condition on the photo
      if (block.paths.length !== 2 || block.paths[1]!.source) {
        issues.push({
          code: WorkflowIssueCode.ConfigInvalid,
          message: 'If / otherwise on "I said yes" needs a yes path and an otherwise path.',
        });
      }
      if (blocks.slice(0, blocks.indexOf(block)).every((other) => other.kind !== 'ask')) {
        issues.push({
          code: WorkflowIssueCode.ConfigInvalid,
          message: 'If / otherwise on "I said yes" needs an Ask me first block before it.',
        });
      }
      continue;
    }
    if (block.kind !== 'split' && block.kind !== 'switch') {
      const message = settingsIssue(block);
      if (message) issues.push({ code: WorkflowIssueCode.ConfigInvalid, message });
      continue;
    }
    const conditions = block.paths.map((path) => path.source);
    const lastIsOtherwise = conditions.length > 0 && !conditions.at(-1);
    const shapeOk =
      block.kind === 'split'
        ? conditions.length === 2 && !!conditions[0] && lastIsOtherwise
        : conditions.length >= 2 && conditions.slice(0, -1).every(Boolean);
    if (!shapeOk) {
      issues.push({
        code: WorkflowIssueCode.ConfigInvalid,
        message:
          block.kind === 'split'
            ? 'If / otherwise needs a condition and an otherwise path.'
            : 'Choose a path needs at least two paths, each with a condition except the last.',
      });
    }
    if (conditions.some((source) => source && !WorkflowSourceSchema.safeParse(source).success)) {
      issues.push({ code: WorkflowIssueCode.ConfigInvalid, message: 'A path condition is invalid.' });
    }
  }
  return issues;
};

/** FL-1977: what is wrong with the settings of a block that has them. */
const settingsIssue = (block: WorkflowDefinitionBlock): string | undefined => {
  const config = block.config ?? {};
  switch (block.kind) {
    case 'setVar': {
      if (typeof config.name !== 'string' || !VALUE_NAME.test(config.name)) {
        return 'Remember a value needs a name: letters and numbers, starting with a letter.';
      }
      if ((WORKFLOW_BUILT_IN_VALUES as readonly string[]).includes(config.name)) {
        return `Remember a value cannot be named "${config.name}": Frameleaf already fills that one in.`;
      }
      if (typeof config.value !== 'string' || config.value.length > 500) {
        return 'Remember a value needs a value of up to 500 characters.';
      }
      return;
    }
    case 'run': {
      return typeof config.workflowId === 'string' && config.workflowId
        ? undefined
        : 'Run another automation needs an automation to run.';
    }
    case 'wait': {
      const { minutes, until } = config;
      const timeOfDay = typeof until === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(until);
      const length =
        typeof minutes === 'number' &&
        Number.isSafeInteger(minutes) &&
        minutes >= 1 &&
        minutes <= WORKFLOW_MAX_WAIT_MINUTES;
      return (until === undefined ? length : timeOfDay && minutes === undefined)
        ? undefined
        : 'Wait needs a length of up to a year, or a time of day.';
    }
    case 'ask': {
      const { by, days, onTimeout } = config;
      return (by === undefined || ['notification', 'email', 'both'].includes(by as string)) &&
        (days === undefined || [1, 3, 7].includes(days as number)) &&
        (onTimeout === undefined || ['skip', 'continue'].includes(onTimeout as string))
        ? undefined
        : 'Ask me first needs a way to ask and 1, 3 or 7 days to wait for the answer.';
    }
    case 'limit': {
      const { count, per } = config;
      return typeof count === 'number' &&
        Number.isSafeInteger(count) &&
        count >= 1 &&
        count <= 100_000 &&
        (per === 'hour' || per === 'day')
        ? undefined
        : 'At most needs a number of photos an hour or a day.';
    }
    default: {
      // onError
      if (block.paths.length !== 1 || block.paths[0]!.source) {
        return 'If a step fails needs one path to run after the failure.';
      }
      const { retries } = config;
      return retries === undefined ||
        (typeof retries === 'number' &&
          Number.isSafeInteger(retries) &&
          retries >= 0 &&
          retries <= WORKFLOW_MAX_RETRIES)
        ? undefined
        : `If a step fails can try again up to ${WORKFLOW_MAX_RETRIES} times.`;
    }
  }
};

/**
 * FL-1977: a `{{name}}` nothing fills in. A name is known when Frameleaf fills it in or a Remember a
 * value block anywhere in the automation saves it. `{{album}}` needs the "added to an album" trigger.
 */
const valueIssues = (definition: Pick<WorkflowDefinitionDocument, 'trigger' | 'steps'>): WorkflowIssue[] => {
  const blocks = workflowBlocks(definition.steps);
  const known = new Set<string>(WORKFLOW_BUILT_IN_VALUES);
  if (definition.trigger !== 'AssetAddedToAlbum') known.delete('album');
  for (const block of blocks) {
    if (block.kind === 'setVar' && typeof block.config?.name === 'string') known.add(block.config.name);
  }
  // a workflow without blocks is left alone: text it sends (a web address, a message) may use {{ }} for its own ends
  if (blocks.length === 0) return [];
  const used = [
    ...workflowActions(definition.steps).flatMap((step) => valueNamesUsed(step.config)),
    ...blocks.flatMap((block) => (block.kind === 'setVar' ? valueNamesUsed(block.config?.value) : [])),
  ];
  const unknown = [...new Set(used.filter((name) => !known.has(name)))];
  return unknown.map((name) => ({
    code: WorkflowIssueCode.ConfigInvalid,
    message:
      name === 'album'
        ? '{{album}} is only filled in when the automation starts with "added to an album".'
        : `Nothing fills in {{${name}}}. Add a Remember a value block named "${name}", or remove it.`,
  }));
};

type JsonContainer = Record<string, unknown> | unknown[];

const isContainer = (value: unknown): value is JsonContainer => isPlainObject(value) || Array.isArray(value);
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** Refuses values that are not ordinary JSON, or that are too large or deep to store and edit. */
export const assertWorkflowJson = (value: unknown): void => {
  let nodes = 0;
  const check = (item: unknown, depth: number) => {
    if (++nodes > WORKFLOW_LIMITS.nodes || depth > WORKFLOW_LIMITS.depth) {
      throw new Error('This workflow is too large or deeply nested.');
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
          throw new Error('Workflow definitions cannot contain prototype keys.');
        }
        check(child, depth + 1);
      }
      return;
    }
    throw new Error('Workflow definitions must contain ordinary JSON values.');
  };
  check(value, 0);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > WORKFLOW_LIMITS.bytes) {
    throw new Error('Choose a workflow smaller than 256 KB.');
  }
};

export const isKnownTrigger = (trigger: string): trigger is WorkflowTrigger => Object.hasOwn(triggerMap, trigger);

export const resolveDefinitionMethod = (methods: WorkflowMethodDefinition[], method: string) => {
  const parsed = parseMethodString(method);
  if (!parsed) {
    return;
  }
  return methods.find((item) => item.pluginName === parsed.pluginName && item.name === parsed.methodName);
};

// ---------------------------------------------------------------------------------------------------
// Parameters

/** A required field another field can stand in for: "Add to albums" can name an album to find or create. */
const REQUIRED_FIELD_ALTERNATIVES: Record<string, string> = { albumIds: 'albumName' };

/**
 * FL-2242: the titles of the required fields an object config leaves without a value. A required list with
 * nothing in it, or required text left blank, is as missing as an absent key: "Add tags" with no tags
 * would otherwise save and run on every photo doing nothing.
 */
export function missingRequiredFields(schema: WorkflowParameterSchema, config: Record<string, unknown>): string[] {
  const blank = (key: string) => {
    const value = config[key];
    return (
      !Object.hasOwn(config, key) ||
      value === undefined ||
      value === null ||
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

/**
 * FL-2242: an installed action whose required fields are not filled in cannot be saved, on or off. A
 * step whose method is not installed is kept as it is, so it is not checked here.
 */
export function incompleteStepIssues(
  definition: Pick<WorkflowDefinitionDocument, 'steps'>,
  methods: WorkflowMethodDefinition[],
): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  for (const [index, step] of workflowActions(definition.steps).entries()) {
    const method = resolveDefinitionMethod(methods, step.method);
    if (!method) {
      continue;
    }
    const config = step.config ?? {};
    if (!isPlainObject(config)) {
      issues.push({
        step: index,
        code: WorkflowIssueCode.ConfigInvalid,
        message: `Step ${index + 1} must be an object.`,
      });
      continue;
    }
    const [field] = missingRequiredFields(method.schema ?? {}, config);
    if (field) {
      issues.push({
        step: index,
        code: WorkflowIssueCode.ConfigInvalid,
        message: `Step ${index + 1}: ${field} is required.`,
      });
    }
  }
  return issues;
}

export function validateStepConfig(schema: WorkflowParameterSchema, config: unknown, path = 'Parameters'): string[] {
  const errors: string[] = [];
  if (config === undefined) {
    return [`${path} are missing.`];
  }
  if (config === null && !schema.type && !schema.array && !schema.properties && !schema.enum) {
    return (schema.required ?? []).length > 0 ? [`${path} require configured values.`] : [];
  }
  if (schema.array || schema.type === 'array') {
    if (!Array.isArray(config)) {
      return [`${path} must be a list.`];
    }
    const child = schema.array ? { ...schema, array: false } : (schema.items ?? {});
    for (const [index, value] of config.entries()) {
      errors.push(...validateStepConfig(child, value, `${path} ${index + 1}`));
    }
    return errors;
  }
  if (schema.properties || schema.type === 'object') {
    if (!isPlainObject(config)) {
      return [`${path} must be an object.`];
    }
    for (const field of missingRequiredFields(schema, config)) {
      errors.push(`${path}: ${field} is required.`);
    }
    for (const [key, value] of Object.entries(config)) {
      const property = schema.properties?.[key];
      if (property) {
        errors.push(...validateStepConfig(property, value, `${path} / ${property.title ?? key}`));
      }
    }
    return errors;
  }
  if (schema.enum && !schema.enum.includes(config)) {
    errors.push(`${path} is not an available choice.`);
  }
  if (schema.type === 'string' && typeof config !== 'string') {
    errors.push(`${path} must be text.`);
  }
  if (schema.type === 'boolean' && typeof config !== 'boolean') {
    errors.push(`${path} must be on or off.`);
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (
      typeof config !== 'number' ||
      !Number.isFinite(config) ||
      (schema.type === 'integer' && !Number.isSafeInteger(config))
    ) {
      errors.push(`${path} must be a valid ${schema.type}.`);
    } else if (
      (schema.minimum !== undefined && config < schema.minimum) ||
      (schema.maximum !== undefined && config > schema.maximum)
    ) {
      errors.push(`${path} is outside the allowed range.`);
    }
  }
  return errors;
}

/**
 * Everything that stops a definition from running on this server. Every step counts, including a
 * disabled one, so turning a step on later never turns on something that cannot run.
 */
export function workflowIssues(
  definition: Pick<WorkflowDefinitionDocument, 'trigger' | 'steps' | 'source' | 'schedule'>,
  methods: WorkflowMethodDefinition[],
  // a run leaves a {{name}} nothing fills in as written, as it did before FL-1977; saving refuses it
  { values = true } = {},
): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const knownTrigger = isKnownTrigger(definition.trigger);
  if (!knownTrigger) {
    issues.push({
      code: WorkflowIssueCode.TriggerUnavailable,
      message: 'This trigger is unavailable.',
    });
  }
  if ((definition.trigger === 'Schedule' || definition.trigger === 'AssetChanged') && !definition.source) {
    issues.push({ code: WorkflowIssueCode.ConfigInvalid, message: 'Choose a source before enabling this workflow.' });
  }
  if (definition.trigger === 'Schedule' && !definition.schedule) {
    issues.push({
      code: WorkflowIssueCode.ConfigInvalid,
      message: 'Configure a schedule before enabling this workflow.',
    });
  }
  if (
    (definition.source && !WorkflowSourceSchema.safeParse(definition.source).success) ||
    (definition.schedule && !WorkflowScheduleSchema.safeParse(definition.schedule).success)
  ) {
    issues.push({ code: WorkflowIssueCode.ConfigInvalid, message: 'The workflow source or schedule is invalid.' });
  }
  issues.push(...blockIssues(definition), ...(values ? valueIssues(definition) : []));
  for (const [index, step] of workflowActions(definition.steps).entries()) {
    const label = `Step ${index + 1}`;
    const method = resolveDefinitionMethod(methods, step.method);
    if (!method) {
      issues.push({
        step: index,
        code: WorkflowIssueCode.MethodUnavailable,
        message: `${label}: this plugin method is unavailable. Its definition is retained.`,
      });
      continue;
    }
    if (knownTrigger && !isMethodCompatible(method, definition.trigger as WorkflowTrigger)) {
      issues.push({
        step: index,
        code: WorkflowIssueCode.MethodIncompatible,
        message: `${label}: this method cannot run for this trigger.`,
      });
    }
    const configErrors = validateStepConfig(method.schema ?? {}, step.config ?? {}, label);
    if (configErrors.length > 0) {
      issues.push({ step: index, code: WorkflowIssueCode.ConfigInvalid, message: configErrors[0]! });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------------
// Credentials

/** Parameter names whose text values are credentials: kept on the server, never read back. */
const CREDENTIAL_KEY =
  /^(headerValue|password|passphrase|token|accessToken|refreshToken|bearerToken|secret|generatedSecret|authorization|api[_-]?key|privateKey|clientSecret)$/i;

/** The key path of every non-empty credential value in a step's parameters. */
export function credentialPaths(value: unknown, path: string[] = []): string[][] {
  if (value === null || typeof value !== 'object') {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) => {
    const current = [...path, key];
    if (CREDENTIAL_KEY.test(key) && typeof child === 'string' && child.trim()) {
      return [current];
    }
    return credentialPaths(child, current);
  });
}

const readPath = (value: unknown, path: string[]): unknown => {
  let cursor = value;
  for (const key of path) {
    if (!isContainer(cursor) || !Object.hasOwn(cursor, key) || UNSAFE_KEYS.has(key)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
};

const hasPath = (value: unknown, path: string[]): boolean => {
  let cursor = value;
  for (const key of path) {
    if (!isContainer(cursor) || !Object.hasOwn(cursor, key)) {
      return false;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return true;
};

const writePath = (value: Record<string, unknown>, path: string[], next: unknown) => {
  if (path.some((key) => UNSAFE_KEYS.has(key))) {
    throw new Error('Workflow definitions cannot contain prototype keys.');
  }
  let cursor: Record<string, unknown> = value;
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(cursor, key) || !isContainer(cursor[key])) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const last = path.at(-1)!;
  if (next === undefined) {
    delete cursor[last];
  } else {
    cursor[last] = next;
  }
};

/** Parameters without their credential values, and where those values are kept. */
export function redactCredentials(config: Record<string, unknown> | null): {
  config: Record<string, unknown> | null;
  storedSecrets: string[];
} {
  if (!config) {
    return { config, storedSecrets: [] };
  }
  const paths = credentialPaths(config);
  if (paths.length === 0) {
    return { config, storedSecrets: [] };
  }
  const redacted = structuredClone(config);
  for (const path of paths) {
    writePath(redacted, path, undefined);
  }
  return { config: redacted, storedSecrets: paths.map((path) => path.join('.')) };
}

/**
 * A credential left out of an edited step keeps its stored value; one that is sent, even empty,
 * replaces it. The caller only passes the stored parameters of the same step with the same method.
 */
export function restoreCredentials(
  config: Record<string, unknown> | null,
  stored: Record<string, unknown> | null,
): Record<string, unknown> | null {
  assertWorkflowJson(config);
  assertWorkflowJson(stored);
  const paths = credentialPaths(stored);
  if (paths.length === 0) {
    return config;
  }
  if (
    paths.some((path) => !hasPath(config, path)) &&
    !isDeepStrictEqual(redactCredentials(config).config, redactCredentials(stored).config)
  ) {
    throw new Error('Re-enter stored credentials when changing the fields around them.');
  }
  const next = structuredClone(config ?? {});
  for (const path of paths) {
    if (!hasPath(next, path)) {
      writePath(next, path, readPath(stored, path));
    }
  }
  return next;
}

/**
 * A failure message fit for run history: shortened, and without the step's credentials.
 *
 * `secrets` is everything the failing step could have echoed back — its parameters and the extra
 * fields its definition carries (FL-82) — and every credential-named value anywhere in it is scrubbed.
 */
export function redactRunError(message: string, secrets: unknown, maxLength = 500): string {
  let result = message;
  for (const path of credentialPaths(secrets)) {
    const secret = readPath(secrets, path);
    if (typeof secret === 'string' && secret.length >= 4) {
      result = result.split(secret).join('[credential]');
    }
  }
  return result.length > maxLength ? `${result.slice(0, maxLength - 1)}…` : result;
}

// ---------------------------------------------------------------------------------------------------
// Documents

const KNOWN_STEP_KEYS = new Set(['id', 'method', 'config', 'enabled', 'extra']);
const KNOWN_WORKFLOW_KEYS = new Set(['id', 'trigger', 'name', 'description', 'enabled', 'logging', 'steps', 'extra']);

const withoutKnown = (extra: Record<string, unknown> | null | undefined, known: Set<string>) =>
  Object.fromEntries(Object.entries(extra ?? {}).filter(([key]) => !known.has(key)));

export type WorkflowDefinitionInput = {
  /** FL-1975: actions and blocks; given, it replaces `steps`. */
  tree?: unknown[] | null;
  layout?: unknown;
  source?: WorkflowSource | null;
  schedule?: WorkflowSchedule | null;
  trigger: string;
  extra?: Record<string, unknown> | null;
  steps: Array<{
    id?: string;
    method: string;
    config: Record<string, unknown> | null;
    enabled?: boolean;
    extra?: Record<string, unknown> | null;
  }>;
};

/** A stored definition from a request, keeping each step's id when it has a unique one. */
export function toDefinition(input: WorkflowDefinitionInput): WorkflowDefinitionDocument {
  const seen = new Set<string>();
  const counted = { steps: 0 };
  const steps = parseTree(input.tree ?? input.steps, seen, counted);
  const definition: WorkflowDefinitionDocument = {
    version: 2,
    ...(input.layout !== undefined && input.layout !== null && { layout: input.layout }),
    ...(input.source !== undefined && { source: JSON.parse(JSON.stringify(input.source)) }),
    ...(input.schedule !== undefined && { schedule: input.schedule }),
    trigger: input.trigger,
    extra: withoutKnown(input.extra, KNOWN_WORKFLOW_KEYS),
    steps,
  };
  assertWorkflowJson(definition);
  return definition;
}

const KNOWN_BLOCK_KEYS = new Set(['id', 'kind', 'name', 'config', 'paths', 'extra']);
const KNOWN_PATH_KEYS = new Set(['id', 'name', 'source', 'steps', 'extra']);

const textOrNull = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);

/** Fields of an imported block or path this server does not use, kept as additional fields. */
const blockExtra = (node: Record<string, unknown>, known: Set<string>) => ({
  ...withoutKnown(node, known),
  ...(isPlainObject(node.extra) ? withoutKnown(node.extra, known) : {}),
});

/** FL-1975: a tree of actions and blocks from a request; each id is kept when it is unique. */
function parseTree(nodes: unknown, seen: Set<string>, counted: { steps: number }): WorkflowDefinitionNode[] {
  if (!Array.isArray(nodes)) {
    throw new Error('Each list of steps must be a list.');
  }
  return nodes.map((node): WorkflowDefinitionNode => {
    if (!isPlainObject(node)) {
      throw new Error('Each step must be an object.');
    }
    if (++counted.steps > WORKFLOW_LIMITS.steps) {
      throw new Error('Choose a workflow with up to 100 ordered steps.');
    }
    const id = typeof node.id === 'string' && node.id && !seen.has(node.id) ? node.id : randomUUID();
    seen.add(id);
    if (typeof node.kind === 'string' && node.kind) {
      const paths = node.paths ?? [];
      if (!Array.isArray(paths)) {
        throw new Error('A block’s paths must be a list.');
      }
      return {
        id,
        kind: node.kind,
        name: textOrNull(node.name),
        ...(isPlainObject(node.config) && { config: node.config }),
        paths: paths.map((path): WorkflowDefinitionPath => {
          if (!isPlainObject(path)) {
            throw new Error('Each path must be an object.');
          }
          const pathId = typeof path.id === 'string' && path.id && !seen.has(path.id) ? path.id : randomUUID();
          seen.add(pathId);
          return {
            id: pathId,
            name: textOrNull(path.name),
            source: isPlainObject(path.source) ? (JSON.parse(JSON.stringify(path.source)) as WorkflowSource) : null,
            steps: parseTree(path.steps ?? [], seen, counted),
            extra: blockExtra(path, KNOWN_PATH_KEYS),
          };
        }),
        extra: blockExtra(node, KNOWN_BLOCK_KEYS),
      };
    }
    if (typeof node.method !== 'string' || !node.method) {
      throw new Error('Each step needs a method or a block kind.');
    }
    if (node.config !== undefined && node.config !== null && !isPlainObject(node.config)) {
      throw new Error('Step parameters must be an object.');
    }
    return {
      id,
      method: node.method,
      config: (node.config as Record<string, unknown> | null | undefined) ?? null,
      enabled: node.enabled === undefined ? true : node.enabled === true,
      extra: withoutKnown(isPlainObject(node.extra) ? node.extra : {}, KNOWN_STEP_KEYS),
    };
  });
}

/** The definition of a workflow stored before definitions were kept: its runnable steps, in order. */
export function definitionFromSteps(
  trigger: string,
  steps: Array<{ id: string; pluginName: string; methodName: string; config: unknown; enabled: boolean }>,
): WorkflowDefinitionDocument {
  return {
    version: 1,
    trigger,
    extra: {},
    steps: steps.map((step) => ({
      id: step.id,
      method: `${step.pluginName}#${step.methodName}`,
      config: (step.config as Record<string, unknown> | null) ?? null,
      enabled: step.enabled,
      extra: {},
    })),
  };
}
