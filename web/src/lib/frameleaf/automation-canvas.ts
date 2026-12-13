import type { PluginMethodResponseDto, WorkflowPreviewDto } from '@frameleaf/sdk';
import {
  mdiAccountQuestionOutline,
  mdiAlertOutline,
  mdiCallSplit,
  mdiCodeBraces,
  mdiPlayBoxMultipleOutline,
  mdiSourceBranch,
  mdiSpeedometerSlow,
  mdiTimerSandEmpty,
} from '@mdi/js';
import type { MessageFormatter } from 'svelte-i18n';
import { createNodeId, createSplitBlock, createSwitchBlock } from '$lib/frameleaf/automation-tree';
import { formatTime } from '$lib/frameleaf/date-format';
import {
  draftToCreateDto,
  findMethod,
  isCredentialKey,
  isDraftBlock,
  methodSchema,
  orderedProperties,
  schemaDefaults,
  WORKFLOW_BUILT_IN_VALUES,
  WORKFLOW_LIMIT_MAX,
  WORKFLOW_WAIT_MAX_MINUTES,
  type WorkflowBlockKind,
  type WorkflowDraft,
  type WorkflowDraftBlock,
  type WorkflowDraftNode,
  type WorkflowDraftPath,
  type WorkflowDraftStep,
} from '$lib/frameleaf/workflows';

/**
 * The Advanced canvas (FL-1978, prototype Automations.jsx `CanvasBuilder`) as pure helpers. The canvas is
 * a view of the draft's tree, never a second model: `layoutCanvas` lays the tree out as blocks and wires,
 * and every edit (`insertNode`, `removeNode`, `replaceNode`) returns a new tree for the draft.
 */

type Translate = (key: string, options?: { values?: Record<string, unknown> }) => string;
/** The app's own translator, or a plain one a test passes in. */
export type CanvasTranslator = Translate | MessageFormatter;
const plain = ($t: CanvasTranslator): Translate => $t as unknown as Translate;

// prototype automations-data.mjs `COL`, `ROW` and Automations.jsx `NODE_W`, `NODE_H`
export const COL = 240;
export const ROW = 112;
export const NODE_W = 200;
export const NODE_H = 72;

export const START_ID = 'start';
export const PHOTOS_ID = 'photos';

/** The blocks only Advanced can show, with the mock's icons (automations-data.mjs `advancedBlocks`). */
export const ADVANCED_BLOCK_ICONS: Record<WorkflowBlockKind, string> = {
  split: mdiCallSplit,
  switch: mdiSourceBranch,
  wait: mdiTimerSandEmpty,
  ask: mdiAccountQuestionOutline,
  limit: mdiSpeedometerSlow,
  setVar: mdiCodeBraces,
  run: mdiPlayBoxMultipleOutline,
  onError: mdiAlertOutline,
};

export const advancedBlockLabel = (kind: string, translator: CanvasTranslator): string => {
  const $t = plain(translator);
  switch (kind) {
    case 'split': {
      return $t('automation_block_split');
    }
    case 'switch': {
      return $t('automation_block_switch');
    }
    case 'wait': {
      return $t('automation_block_wait');
    }
    case 'ask': {
      return $t('automation_block_ask');
    }
    case 'limit': {
      return $t('automation_block_limit');
    }
    case 'setVar': {
      return $t('automation_block_set_var');
    }
    case 'run': {
      return $t('automation_block_run');
    }
    case 'onError': {
      return $t('automation_block_on_error');
    }
    default: {
      return $t('automation_block_unknown', { values: { kind } });
    }
  }
};

// ---------------------------------------------------------------------------------------------------
// Keys: every block on the canvas needs a name

/**
 * A node's own id, or where it is in the tree when it has none yet (an action the server has not stored).
 * `trail` is `index`, or `index.path.index…` inside a block.
 */
export const nodeKey = (node: { id?: string }, trail: string) => node.id || `at:${trail}`;
export const pathKey = (path: { id?: string }, trail: string, index: number) => path.id || `at:${trail}/${index}`;

/** A block whose paths fan out on the canvas. */
export const isBranchBlock = (block: WorkflowDraftBlock) =>
  ['split', 'switch', 'onError'].includes(block.kind) || block.paths.length > 0;

export type CanvasPoint = { x: number; y: number };
export type CanvasPositions = Record<string, CanvasPoint>;

/**
 * Where blocks were dragged to: the definition's `layout`, `{ [block id]: { x, y } }`, written only when
 * someone drags. Anything else stored there is not a position and is left alone.
 */
export const canvasPositions = (layout: unknown): CanvasPositions => {
  const positions: CanvasPositions = {};
  if (layout && typeof layout === 'object' && !Array.isArray(layout)) {
    for (const [id, value] of Object.entries(layout as Record<string, Partial<CanvasPoint> | null>)) {
      if (value && Number.isFinite(value.x) && Number.isFinite(value.y)) {
        positions[id] = { x: value.x as number, y: value.y as number };
      }
    }
  }
  return positions;
};

const layoutObject = (layout: unknown) =>
  layout && typeof layout === 'object' && !Array.isArray(layout) ? (layout as Record<string, unknown>) : {};

/** The draft with a block's dragged position saved in its layout. */
export const withCanvasPosition = (draft: WorkflowDraft, id: string, point: CanvasPoint): WorkflowDraft => ({
  ...draft,
  layout: { ...layoutObject(draft.layout), [id]: { x: Math.round(point.x), y: Math.round(point.y) } },
});

/** The draft without a saved position for a block that is gone. */
export const withoutCanvasPosition = (draft: WorkflowDraft, id: string): WorkflowDraft => {
  if (!Object.hasOwn(layoutObject(draft.layout), id)) {
    return draft;
  }
  const { [id]: _, ...layout } = layoutObject(draft.layout);
  return { ...draft, layout };
};

// ---------------------------------------------------------------------------------------------------
// Layout

export type CanvasKind = 'trigger' | 'filter' | 'branch' | 'control' | 'action' | 'end';
export type CanvasNode = {
  id: string;
  kind: CanvasKind;
  /** Top-left corner; for an `end` (where an empty path stops) the point itself. */
  x: number;
  y: number;
  /** The draft node; none for Start, Photos and an end. */
  node?: WorkflowDraftNode;
  /** How many blocks with paths the node is inside. */
  depth: number;
};
export type CanvasEdge = { from: string; to: string; label?: string; /** The path this wire is. */ path?: string };
export type CanvasGraph = { nodes: CanvasNode[]; edges: CanvasEdge[]; width: number; height: number };

export type CanvasLayoutOptions = {
  /** Whether the Photos block (Which photos, Only if) is shown; an automation an event starts has none. */
  photos: boolean;
  isFilter: (step: WorkflowDraftStep) => boolean;
  pathLabel: (block: WorkflowDraftBlock, path: WorkflowDraftPath, index: number) => string;
  /** Where blocks were dragged to, by block id; a block without one is laid out automatically. */
  positions?: CanvasPositions;
};

/**
 * The tree as blocks and wires, left to right (prototype `templateGraph`): Start, Photos, then each step.
 * A block with paths fans them out downwards, one row each, and the step after it joins them again. An
 * empty path keeps its row and stops at an `end` point, so its wire and name stay visible.
 */
export function layoutCanvas(tree: readonly WorkflowDraftNode[], options: CanvasLayoutOptions): CanvasGraph {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const push = (node: Omit<CanvasNode, 'x' | 'y'>, col: number, row: number) => {
    const point = node.kind === 'end';
    const dragged = point ? undefined : options.positions?.[node.id];
    nodes.push({
      ...node,
      x: dragged?.x ?? col * COL + (point ? NODE_W / 2 : 0),
      y: dragged?.y ?? row * ROW + (point ? NODE_H / 2 : 0),
    });
  };

  type End = { id: string; label?: string; path?: string };
  const place = (
    steps: readonly WorkflowDraftNode[],
    col: number,
    row: number,
    froms: End[],
    prefix: string,
    depth: number,
  ) => {
    let ends = froms;
    let height = 1;
    for (const [index, step] of steps.entries()) {
      const trail = `${prefix}${index}`;
      const id = nodeKey(step, trail);
      const branches = isDraftBlock(step) && isBranchBlock(step);
      const kind: CanvasKind = isDraftBlock(step)
        ? branches
          ? 'branch'
          : 'control'
        : options.isFilter(step)
          ? 'filter'
          : 'action';
      push({ id, kind, node: step, depth }, col, row);
      for (const from of ends) {
        edges.push({ from: from.id, to: id, label: from.label, path: from.path });
      }
      col += 1;
      if (!isDraftBlock(step) || !branches) {
        ends = [{ id }];
        continue;
      }
      let used = 0;
      let maxCol = col;
      const joined: End[] = [];
      for (const [position, path] of step.paths.entries()) {
        const key = pathKey(path, trail, position);
        const label = options.pathLabel(step, path, position);
        if (path.steps.length === 0) {
          const end = `end:${key}`;
          push({ id: end, kind: 'end', depth }, col, row + used);
          edges.push({ from: id, to: end, label, path: key });
          joined.push({ id: end });
          maxCol = Math.max(maxCol, col + 1);
          used += 1;
          continue;
        }
        const result = place(
          path.steps,
          col,
          row + used,
          [{ id, label, path: key }],
          `${trail}.${position}.`,
          depth + 1,
        );
        used += result.height;
        maxCol = Math.max(maxCol, result.col);
        joined.push(...result.ends);
      }
      if (step.kind === 'onError') {
        // a step that did not fail carries straight on
        joined.push({ id });
      }
      height = Math.max(height, used || 1);
      col = maxCol;
      ends = joined;
    }
    return { ends, height, col };
  };

  push({ id: START_ID, kind: 'trigger', depth: 0 }, 0, 0);
  if (options.photos) {
    push({ id: PHOTOS_ID, kind: 'filter', depth: 0 }, 1, 0);
    edges.push({ from: START_ID, to: PHOTOS_ID });
  }
  place(tree, options.photos ? 2 : 1, 0, [{ id: options.photos ? PHOTOS_ID : START_ID }], '', 0);
  return {
    nodes,
    edges,
    width: Math.max(...nodes.map((node) => node.x)) + NODE_W + 96,
    height: Math.max(...nodes.map((node) => node.y)) + NODE_H + 120,
  };
}

/** Where a wire leaves a block and where it arrives (prototype `CanvasBuilder`'s bezier). */
export function wirePath(from: CanvasNode, to: CanvasNode) {
  const x1 = from.kind === 'end' ? from.x : from.x + NODE_W;
  const y1 = from.kind === 'end' ? from.y : from.y + NODE_H / 2;
  const x2 = to.x;
  const y2 = to.kind === 'end' ? to.y : to.y + NODE_H / 2;
  const mid = Math.max(40, (x2 - x1) / 2);
  return { d: `M${x1},${y1} C${x1 + mid},${y1} ${x2 - mid},${y2} ${x2},${y2}`, x2, y2 };
}

// ---------------------------------------------------------------------------------------------------
// Edits

type Found = { node: WorkflowDraftNode; key: string; depth: number };

/** Every node of the tree in the order a photo could meet them, with its key. */
export function walkTree(tree: readonly WorkflowDraftNode[], prefix = '', depth = 0): Found[] {
  return tree.flatMap((node, index) => {
    const trail = `${prefix}${index}`;
    const found: Found = { node, key: nodeKey(node, trail), depth };
    return isDraftBlock(node)
      ? [found, ...node.paths.flatMap((path, position) => walkTree(path.steps, `${trail}.${position}.`, depth + 1))]
      : [found];
  });
}

export const findNode = (tree: readonly WorkflowDraftNode[], key: string) =>
  walkTree(tree).find((found) => found.key === key);

/** The tree with the list that holds `key` replaced by `edit(list, index)`; undefined when nothing has that key. */
function editTree(
  tree: readonly WorkflowDraftNode[],
  key: string,
  edit: (list: WorkflowDraftNode[], index: number) => WorkflowDraftNode[],
  prefix = '',
): WorkflowDraftNode[] | undefined {
  for (const [index, node] of tree.entries()) {
    const trail = `${prefix}${index}`;
    if (nodeKey(node, trail) === key) {
      return edit([...tree], index);
    }
    if (!isDraftBlock(node)) {
      continue;
    }
    for (const [position, path] of node.paths.entries()) {
      const steps = editTree(path.steps, key, edit, `${trail}.${position}.`);
      if (steps) {
        const paths = node.paths.map((other, at) => (at === position ? { ...other, steps } : other));
        return tree.map((other, at) => (at === index ? { ...node, paths } : other));
      }
    }
  }
  return undefined;
}

/**
 * Adds `node` after the block `after`: at the very start for Start or Photos, at the end for nothing
 * selected. With `path`, it goes first on that path of the block `after` instead.
 */
export function insertNode(
  tree: readonly WorkflowDraftNode[],
  after: string | null,
  node: WorkflowDraftNode,
  path?: number,
): WorkflowDraftNode[] {
  if (after === START_ID || after === PHOTOS_ID) {
    return [node, ...tree];
  }
  const edited =
    after === null
      ? undefined
      : editTree(tree, after, (list, index) => {
          const target = list[index];
          if (path !== undefined && isDraftBlock(target) && path < target.paths.length) {
            list[index] = {
              ...target,
              paths: target.paths.map((other, at) =>
                at === path ? { ...other, steps: [node, ...other.steps] } : other,
              ),
            };
          } else {
            list.splice(index + 1, 0, node);
          }
          return list;
        });
  return edited ?? [...tree, node];
}

/** Removes a block; one with paths takes its paths, and everything on them, with it. */
export const removeNode = (tree: readonly WorkflowDraftNode[], key: string): WorkflowDraftNode[] =>
  editTree(tree, key, (list, index) => list.filter((_, at) => at !== index)) ?? [...tree];

export const replaceNode = (
  tree: readonly WorkflowDraftNode[],
  key: string,
  next: WorkflowDraftNode,
): WorkflowDraftNode[] =>
  editTree(tree, key, (list, index) => {
    list[index] = next;
    return list;
  }) ?? [...tree];

/** The key of a node that is in the tree, found by the object itself (a new action has no id yet). */
export const keyOfNode = (tree: readonly WorkflowDraftNode[], node: WorkflowDraftNode) =>
  walkTree(tree).find((found) => found.node === node)?.key;

export const newActionStep = (method: PluginMethodResponseDto): WorkflowDraftStep => ({
  method: method.key,
  config: schemaDefaults(methodSchema(method)) as Record<string, unknown>,
  enabled: true,
  extra: {},
  storedSecrets: [],
});

/** A new block of one of the eight kinds, with the settings the mock starts it with. */
export function createBlock(kind: WorkflowBlockKind): WorkflowDraftBlock {
  const plainBlock = (config: Record<string, unknown>): WorkflowDraftBlock => ({
    id: createNodeId(),
    kind,
    name: null,
    config,
    paths: [],
    extra: {},
  });
  switch (kind) {
    case 'split': {
      return createSplitBlock();
    }
    case 'switch': {
      return createSwitchBlock();
    }
    case 'wait': {
      return plainBlock({ minutes: 1440 });
    }
    case 'ask': {
      return plainBlock({ by: 'notification', days: 3 });
    }
    case 'limit': {
      return plainBlock({ count: 50, per: 'hour' });
    }
    case 'setVar': {
      return plainBlock({ name: '', value: '' });
    }
    case 'run': {
      return plainBlock({ workflowId: '' });
    }
    case 'onError': {
      return {
        ...plainBlock({ retries: 2 }),
        // the server's contract: exactly one path, named "Failed", that takes every photo
        paths: [{ id: createNodeId(), name: 'Failed', source: null, steps: [], extra: {} }],
      };
    }
  }
}

/** The kinds of block in the tree that only Advanced can show, each once, in the order they appear. */
export const advancedKinds = (tree: readonly WorkflowDraftNode[]): string[] => [
  ...new Set(walkTree(tree).flatMap(({ node }) => (isDraftBlock(node) ? [node.kind] : []))),
];

/** "a split and a wait": why an automation opens in Advanced (prototype `advancedReason`). */
export function advancedReason(kinds: readonly string[], translator: CanvasTranslator, locale?: string): string {
  const $t = plain(translator);
  const name = (kind: string) => {
    switch (kind) {
      case 'split': {
        return $t('automation_reason_split');
      }
      case 'switch': {
        return $t('automation_reason_switch');
      }
      case 'wait': {
        return $t('automation_reason_wait');
      }
      case 'ask': {
        return $t('automation_reason_ask');
      }
      case 'limit': {
        return $t('automation_reason_limit');
      }
      case 'setVar': {
        return $t('automation_reason_set_var');
      }
      case 'run': {
        return $t('automation_reason_run');
      }
      case 'onError': {
        return $t('automation_reason_on_error');
      }
      default: {
        return $t('automation_reason_other');
      }
    }
  };
  const names = [...new Set(kinds.map((kind) => name(kind)))];
  // British English leaves out the comma before "and", as the mock does
  const language = !locale || /^en(?:[-_]|$)/i.test(locale) ? 'en-GB' : locale.replace('_', '-');
  try {
    return new Intl.ListFormat(language, { type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

// ---------------------------------------------------------------------------------------------------
// Values a run remembers

/**
 * The names a block can use as `{{name}}`: the values every photo has, then the names Remember a value
 * blocks before `key` save. `{{album}}` is only filled in when the automation starts with "added to an album".
 */
export function valueNames(tree: readonly WorkflowDraftNode[], key: string, trigger: string): string[] {
  // the mock's order first, then the rest of what the server fills in
  const first = ['person', 'place', 'city', 'country', 'date', 'year', 'month', 'camera'];
  const firstSet = new Set(first);
  const builtIn = [...first, ...WORKFLOW_BUILT_IN_VALUES.filter((name) => !firstSet.has(name))].filter(
    (name) => name !== 'album' || trigger === 'AssetAddedToAlbum',
  );
  const saved: string[] = [];
  for (const found of walkTree(tree)) {
    if (found.key === key) {
      break;
    }
    const name = isDraftBlock(found.node) && found.node.kind === 'setVar' ? found.node.config?.name : undefined;
    if (typeof name === 'string' && name && !builtIn.includes(name) && !saved.includes(name)) {
      saved.push(name);
    }
  }
  return [...builtIn, ...saved];
}

// ---------------------------------------------------------------------------------------------------
// Wait and At most: one text field each

export type UnitWords = { minutes: string[]; hours: string[]; days: string[]; weeks: string[]; until: string[] };

/** English is always understood, whatever language the app is in. */
export const ENGLISH_WORDS: UnitWords = {
  minutes: ['minute', 'minutes', 'min', 'mins', 'm'],
  hours: ['hour', 'hours', 'hr', 'hrs', 'h'],
  days: ['day', 'days', 'd'],
  weeks: ['week', 'weeks', 'wk', 'wks', 'w'],
  until: ['until', 'till', 'at'],
};

/** The words of the app's language for each unit, with English as well. */
export function unitWords(translator: CanvasTranslator): UnitWords {
  const $t = plain(translator);
  const words = (key: string, text: string, english: string[]) => [
    ...new Set([
      // a missing translation comes back as the key itself
      ...(text === key ? [] : text.split(',').map((word) => word.trim().toLowerCase())).filter(Boolean),
      ...english,
    ]),
  ];
  return {
    minutes: words('automation_words_minutes', $t('automation_words_minutes'), ENGLISH_WORDS.minutes),
    hours: words('automation_words_hours', $t('automation_words_hours'), ENGLISH_WORDS.hours),
    days: words('automation_words_days', $t('automation_words_days'), ENGLISH_WORDS.days),
    weeks: words('automation_words_weeks', $t('automation_words_weeks'), ENGLISH_WORDS.weeks),
    until: words('automation_words_until', $t('automation_words_until'), ENGLISH_WORDS.until),
  };
}

export type WaitConfig = { minutes: number } | { until: string };
export type LimitConfig = { count: number; per: 'hour' | 'day' };

/** "6:00 pm", "18:00", "18.00" or "6 pm" as 24-hour `HH:mm`. */
function parseTime(text: string): string | undefined {
  const match = /^(\d{1,2})(?:\s*[:.h]\s*(\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)?$/i.exec(text.trim());
  if (!match) {
    return undefined;
  }
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const half = match[3]?.[0].toLowerCase();
  if (half) {
    if (hour < 1 || hour > 12) {
      return undefined;
    }
    hour = (hour % 12) + (half === 'p' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) {
    return undefined;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** A length ("7 days") or a time ("until 6:00 pm") as the Wait block's settings; undefined when it cannot be read. */
export function parseWait(text: string, words: UnitWords = ENGLISH_WORDS): WaitConfig | undefined {
  const typed = text.trim().toLowerCase().replaceAll(/\s+/g, ' ');
  // the longest that fits: "bis um 18:00" starts with "bis" too
  const fits = words.until.filter((word) => typed.startsWith(`${word} `));
  const until = fits.find((word) => fits.every((other) => other.length <= word.length));
  if (until || /[:]|[ap]\.?\s?m\.?$/.test(typed)) {
    const time = parseTime(until ? typed.slice(until.length) : typed);
    return time ? { until: time } : undefined;
  }
  // a long count comes back with the separators it was shown with: "1,001 minutes", "1.001 Minuten"
  const match = /^(\d{1,7}|\d{1,3}(?:[.,\s\u{2019}']\d{3})+) ?(\p{L}+)\.?$/u.exec(typed);
  if (!match) {
    return undefined;
  }
  const each = words.minutes.includes(match[2])
    ? 1
    : words.hours.includes(match[2])
      ? 60
      : words.days.includes(match[2])
        ? 1440
        : words.weeks.includes(match[2])
          ? 10_080
          : undefined;
  const minutes = each === undefined ? undefined : Number(match[1].replaceAll(/\D/g, '')) * each;
  return minutes !== undefined && minutes >= 1 && minutes <= WORKFLOW_WAIT_MAX_MINUTES ? { minutes } : undefined;
}

/** A Wait block's `HH:mm` in the person's own time format. */
const formatClock = (time: string, locale?: string) => {
  const [hour, minute] = time.split(':').map(Number);
  return formatTime(new Date(2000, 0, 1, hour, minute), undefined, locale?.replace('_', '-'));
};

/** The Wait block's settings as the text its field shows; empty when there is nothing to show. */
export function formatWait(config: Record<string, unknown> | undefined, translator: CanvasTranslator, locale?: string) {
  const $t = plain(translator);
  if (typeof config?.until === 'string' && /^\d{2}:\d{2}$/.test(config.until)) {
    return $t('automation_wait_until', { values: { time: formatClock(config.until, locale) } });
  }
  const minutes = config?.minutes;
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1) {
    return '';
  }
  if (minutes % 10_080 === 0) {
    return $t('automation_wait_weeks', { values: { count: minutes / 10_080 } });
  }
  if (minutes % 1440 === 0) {
    return $t('automation_wait_days', { values: { count: minutes / 1440 } });
  }
  if (minutes % 60 === 0) {
    return $t('automation_wait_hours', { values: { count: minutes / 60 } });
  }
  return $t('automation_wait_minutes', { values: { count: minutes } });
}

/** "200 photos an hour" as the At most block's settings; undefined when it cannot be read. */
export function parseLimit(text: string, words: UnitWords = ENGLISH_WORDS): LimitConfig | undefined {
  const typed = text.trim().toLowerCase();
  const digits = /^\D*(\d[\d.,\s\u{2019}']*)/u.exec(typed)?.[1].replaceAll(/\D/g, '');
  const tokens = typed.split(/[^\p{L}]+/u).filter(Boolean);
  const per = tokens.some((token) => words.hours.includes(token))
    ? 'hour'
    : tokens.some((token) => words.days.includes(token))
      ? 'day'
      : undefined;
  const count = digits ? Number(digits) : undefined;
  return count !== undefined && per && count >= 1 && count <= WORKFLOW_LIMIT_MAX ? { count, per } : undefined;
}

export function formatLimit(config: Record<string, unknown> | undefined, translator: CanvasTranslator) {
  const $t = plain(translator);
  const count = config?.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
    return '';
  }
  return config?.per === 'day'
    ? $t('automation_limit_day', { values: { count } })
    : $t('automation_limit_hour', { values: { count } });
}

// ---------------------------------------------------------------------------------------------------
// What a block says on the canvas

/** The first thing typed into an action (an album name, a message), as the line under its title. */
export function actionDetail(step: WorkflowDraftStep, method: PluginMethodResponseDto | undefined): string {
  for (const [key, property] of orderedProperties(methodSchema(method))) {
    const value = step.config?.[key];
    if (typeof value === 'string' && value && !isCredentialKey(key) && !property.enum && !property.uiHint?.type) {
      return value;
    }
  }
  return '';
}

export function blockDetail(
  block: WorkflowDraftBlock,
  translator: CanvasTranslator,
  options: { locale?: string; others?: ReadonlyArray<{ id: string; name: string | null }> } = {},
): string {
  const $t = plain(translator);
  const config = block.config ?? {};
  switch (block.kind) {
    case 'split': {
      return config.on === 'answer' ? $t('automation_split_on_answer') : (block.name ?? '');
    }
    case 'wait': {
      return formatWait(config, translator, options.locale);
    }
    case 'ask': {
      return config.by === 'email'
        ? $t('automation_ask_email')
        : config.by === 'both'
          ? $t('automation_ask_both')
          : $t('automation_ask_notification');
    }
    case 'limit': {
      return formatLimit(config, translator);
    }
    case 'setVar': {
      return typeof config.name === 'string' && config.name ? `{{${config.name}}}` : '';
    }
    case 'run': {
      const other = options.others?.find((item) => item.id === config.workflowId);
      return other ? other.name || $t('automation_new') : '';
    }
    case 'onError': {
      return typeof config.retries === 'number' && config.retries > 0
        ? $t('automation_on_error_times', { values: { count: config.retries } })
        : $t('automation_on_error_none');
    }
    default: {
      return block.name ?? '';
    }
  }
}

/** The name on a path's wire: Yes / No, a path's own name, or Failed. */
export function pathLabel(
  block: WorkflowDraftBlock,
  path: WorkflowDraftPath,
  index: number,
  translator: CanvasTranslator,
): string {
  const $t = plain(translator);
  if (block.kind === 'split') {
    return index === 0 ? $t('yes') : $t('no');
  }
  if (block.kind === 'onError') {
    return $t('automation_path_failed');
  }
  if (path.name) {
    return path.name;
  }
  return path.source === null && index === block.paths.length - 1
    ? $t('automation_path_otherwise')
    : $t('automation_path_number', { values: { number: index + 1 } });
}

// ---------------------------------------------------------------------------------------------------
// Test run

const keyedTree = (tree: readonly WorkflowDraftNode[], prefix = ''): WorkflowDraftNode[] =>
  tree.map((node, index) => {
    const trail = `${prefix}${index}`;
    if (!isDraftBlock(node)) {
      return { ...node, id: nodeKey(node, trail) };
    }
    return {
      ...node,
      id: nodeKey(node, trail),
      paths: node.paths.map((path, position) => ({
        ...path,
        id: pathKey(path, trail, position),
        steps: keyedTree(path.steps, `${trail}.${position}.`),
      })),
    };
  });

/**
 * What a test run sends: the draft as the preview sends it, as a tree in which every action, block and
 * path carries its canvas key as its id, so the counts that come back find their block.
 */
export function testRunDto(draft: WorkflowDraft, tree: readonly WorkflowDraftNode[], workflowId?: string) {
  // the tree replaces `steps`, whose ids must be the server's own; where a block sits on the canvas
  // changes nothing a test run counts, so the layout stays behind
  const { steps: _, ...dto } = draftToCreateDto(
    { ...draft, layout: undefined, steps: [], tree: keyedTree(tree) },
    { sendTree: true },
  );
  return { ...dto, ...(workflowId && { workflowId }) } as WorkflowPreviewDto;
}

export type TestRunNode = { reached: number; upTo: boolean; wouldWait: boolean };
export type TestRunCounts = {
  count: number;
  nodes: Map<string, TestRunNode>;
  paths: Map<string, { count: number; upTo: boolean }>;
};

/** The server's answer by block and by path. */
export function testRunCounts(response: {
  count: number;
  nodes: Array<{
    id: string;
    reached: number;
    upTo: boolean;
    wouldWait: boolean;
    paths: Array<{ id: string; count: number }>;
  }>;
}): TestRunCounts {
  const nodes = new Map<string, TestRunNode>();
  const paths = new Map<string, { count: number; upTo: boolean }>();
  for (const node of response.nodes) {
    nodes.set(node.id, { reached: node.reached, upTo: node.upTo, wouldWait: node.wouldWait });
    for (const path of node.paths) {
      paths.set(path.id, { count: path.count, upTo: node.upTo });
    }
  }
  return { count: response.count, nodes, paths };
}

export const actionTitle = (
  step: WorkflowDraftStep,
  methods: PluginMethodResponseDto[],
  translator: CanvasTranslator,
): string => findMethod(methods, step.method)?.title ?? plain(translator)('automation_action_unavailable');
