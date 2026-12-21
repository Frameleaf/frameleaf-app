import {
  AssetVisibility,
  type PluginMethodResponseDto,
  type PluginTemplateBlankDto,
  type PluginTemplateResponseDto,
  type WorkflowApprovalResponseDto,
  type WorkflowEventTriggerResponseDto,
  type WorkflowTriggerResponseDto,
} from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { activeFilterFields, emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { ensureLockedPin } from '$lib/frameleaf/locked-access';
import {
  cloneJson,
  draftActions,
  draftHasBlocks,
  draftNodes,
  emptyDraft,
  findMethod,
  flattenWorkflowActions,
  isDraftBlock,
  isFilterMethod,
  nodesHaveBlocks,
  parseResponseTree,
  type WorkflowDraft,
  type WorkflowDraftNode,
  type WorkflowDraftStep,
} from '$lib/frameleaf/workflows';

/**
 * Reads a workflow draft as an automation: When (the trigger), Which photos (filter steps) and Do this
 * (every other step). The draft stays the one source of truth; these helpers never change what a
 * draft means, they only look at it and reorder it.
 */

export type AutomationPart = { index: number; step: WorkflowDraftStep };
export type AutomationParts = { conditions: AutomationPart[]; actions: AutomationPart[] };

type Translate = (key: string, options?: { values?: Record<string, unknown> }) => string;
/** The app's own translator, or a plain one a test passes in. */
type Translator = Translate | MessageFormatter;
// the app's translator is typed to its known keys; these helpers also build keys (one per trigger)
const plain = ($t: Translator): Translate => $t as unknown as Translate;

/** Filter steps are conditions; any other step, including one whose method is not installed, is an action. */
export function automationParts(draft: WorkflowDraft, methods: PluginMethodResponseDto[]): AutomationParts {
  const parts: AutomationParts = { conditions: [], actions: [] };
  for (const [index, step] of draftActions(draft).entries()) {
    (isFilterMethod(findMethod(methods, step.method)) ? parts.conditions : parts.actions).push({ index, step });
  }
  return parts;
}

/** FL-2119: whether a draft does anything: an action anywhere in it, or a block that runs another automation. */
export const automationDoesSomething = (draft: WorkflowDraft, methods: PluginMethodResponseDto[]): boolean => {
  const runsAnother = (nodes: readonly WorkflowDraftNode[]): boolean =>
    nodes.some(
      (node) => isDraftBlock(node) && (node.kind === 'run' || node.paths.some((path) => runsAnother(path.steps))),
    );
  return automationParts(draft, methods).actions.length > 0 || runsAnother(draftNodes(draft));
};

/** Moves one action to another action position; conditions keep their positions in the step list. */
export function moveAction(
  draft: WorkflowDraft,
  methods: PluginMethodResponseDto[],
  from: number,
  to: number,
): WorkflowDraft {
  const { actions } = automationParts(draft, methods);
  if (from === to || from < 0 || to < 0 || from >= actions.length || to >= actions.length) {
    return draft;
  }
  const reordered = actions.map((action) => action.step);
  const [moved] = reordered.splice(from, 1);
  reordered.splice(to, 0, moved);
  const steps = [...draft.steps];
  for (const [position, action] of actions.entries()) {
    steps[action.index] = reordered[position];
  }
  return { ...draft, steps };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The search-filter fields shown under "Only if" instead of "Which photos". */
export function onlyIfKeys(draft: WorkflowDraft): string[] {
  const automations = draft.extra.automations;
  const keys = isRecord(automations) ? automations.onlyIf : undefined;
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
}

/** Stores the "Only if" fields; an empty list removes `extra.automations` so an untouched draft round-trips. */
export function setOnlyIfKeys(draft: WorkflowDraft, keys: string[]): WorkflowDraft {
  const { automations, ...rest } = draft.extra;
  if (keys.length === 0) {
    const { onlyIf: _, ...others } = isRecord(automations) ? automations : {};
    return {
      ...draft,
      extra: Object.keys(others).length > 0 ? { ...rest, automations: others } : rest,
    };
  }
  return {
    ...draft,
    extra: { ...rest, automations: { ...(isRecord(automations) && automations), onlyIf: [...keys] } },
  };
}

/**
 * After the search conditions change: a field added while "Only if" was being edited joins it, and a
 * field that is gone leaves it, so removing the last "Only if" condition drops the marker too.
 * `before` and `after` are the active filter fields either side of the change.
 */
export function withOnlyIfChange(
  draft: WorkflowDraft,
  before: string[],
  after: string[],
  addedToOnlyIf: boolean,
): WorkflowDraft {
  const keys = onlyIfKeys(draft).filter((key) => after.includes(key));
  if (addedToOnlyIf) {
    keys.push(...after.filter((key) => !before.includes(key) && !keys.includes(key)));
  }
  return setOnlyIfKeys(draft, keys);
}

const triggerLabel = (trigger: string, $t: Translate): string | undefined => {
  const key = `automation_trigger_${trigger}`;
  const label = $t(key);
  return label === key ? undefined : label;
};

/** What starts an automation, in plain words; a trigger with no words reads "Something else happens". */
export const automationTriggerLabel = (trigger: string, translator: Translator): string => {
  const $t = plain(translator);
  return triggerLabel(trigger, $t) ?? $t('automation_trigger_other');
};

/**
 * How many conditions choose the photos: filter steps that are on, the search conditions (Which photos
 * and Only if alike), each "in the last N days" rule and a "looks like" search.
 */
export function automationConditionCount(draft: WorkflowDraft, methods: PluginMethodResponseDto[]): number {
  const steps = automationParts(draft, methods).conditions.filter(({ step }) => step.enabled).length;
  const source = draft.source;
  if (!source) {
    return steps;
  }
  const fields = activeFilterFields({
    ...emptyDiscoveryQuery(),
    filter: source.filter ?? {},
    imageEnrichment: source.imageEnrichment,
  }).length;
  return steps + fields + (source.rollingDates?.length ?? 0) + (source.semantic ? 1 : 0);
}

/** A noun keeps its capital in German; elsewhere a title mid-sentence starts in lower case. */
const lowerFirst = (text: string, locale?: string) =>
  locale && /^de(?:[-_]|$)/i.test(locale) ? text : text.charAt(0).toLowerCase() + text.slice(1);

/** The people a "Share with" step shares with; undefined for any other step. */
const shareUserIds = (step: WorkflowDraftStep, methods: PluginMethodResponseDto[]): string[] | undefined => {
  if (findMethod(methods, step.method)?.name !== 'assetShare') {
    return;
  }
  const ids = step.config?.userIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
};

/** Everyone the summary names; resolve them and hand the names to `automationSummary`. */
export const automationShareUserIds = (draft: WorkflowDraft, methods: PluginMethodResponseDto[]): string[] =>
  draftActions(draft).flatMap((step) => (step.enabled ? (shareUserIds(step, methods) ?? []) : []));

/** More people than this are counted, not named, so the sentence stays short. */
const NAMED_PEOPLE = 3;

/**
 * One sentence: when it happens, how many conditions apply, and what it does. Steps that are off are left out.
 * `userNames` names the people a share goes to (FL-2071); without every name it says how many.
 */
export function automationSummary(
  draft: WorkflowDraft,
  methods: PluginMethodResponseDto[],
  translator: Translator,
  locale?: string,
  userNames: Readonly<Record<string, string>> = {},
): string {
  const $t = plain(translator);
  const actions = automationParts(draft, methods).actions.filter(({ step }) => step.enabled);
  const conditions = automationConditionCount(draft, methods);
  const label = triggerLabel(draft.trigger, $t);
  const titles = actions.map(({ step }) => {
    const people = shareUserIds(step, methods);
    if (people) {
      const names = people.map((id) => userNames[id]).filter(Boolean);
      return names.length > 0 && names.length === people.length && names.length <= NAMED_PEOPLE
        ? $t('automation_summary_share_with', {
            values: { names: new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(names) },
          })
        : $t('automation_summary_share_with_people', { values: { count: people.length } });
    }
    const title = findMethod(methods, step.method)?.title;
    return title ? lowerFirst(title, locale) : $t('automation_summary_unavailable_action');
  });

  const clauses = [
    // "On a schedule" already says when; every other trigger reads "When a photo or video is added"
    draft.trigger === 'Schedule' && label
      ? label
      : label
        ? $t('automation_summary_when', { values: { trigger: lowerFirst(label, locale) } })
        : $t('automation_summary_when_generic'),
  ];
  if (conditions > 0) {
    clauses.push($t('automation_summary_matches', { values: { count: conditions } }));
  }
  if (titles.length === 0) {
    clauses.push($t(draftHasBlocks(draft) ? 'automation_summary_branches' : 'automation_summary_no_actions'));
  } else if (titles.length === 1) {
    clauses.push(titles[0]);
  } else {
    clauses.push(`${titles.slice(0, -1).join(', ')} ${$t('automation_summary_and')} ${titles.at(-1)}`);
  }
  return `${clauses.join(', ')}.`;
}

/** Whether a step that is on puts photos in Locked, at the top level or inside a branch. */
export function locksPhotos(draft: WorkflowDraft, methods: PluginMethodResponseDto[]): boolean {
  return automationParts(draft, methods).actions.some(({ step }) => {
    if (!step.enabled) {
      return false;
    }
    const name = findMethod(methods, step.method)?.name;
    return (
      (name === 'assetLock' && step.config?.inverse !== true) ||
      (name === 'assetVisibility' && step.config?.visibility === AssetVisibility.Locked)
    );
  });
}

/**
 * FL-2107: an automation that locks photos asks for a PIN before it is turned on or run, when the account has
 * none. False when the person cancels: it must not start.
 */
export const automationHasPin = async (draft: WorkflowDraft, methods: PluginMethodResponseDto[]): Promise<boolean> =>
  !locksPhotos(draft, methods) || (await ensureLockedPin());

// FL-1971: moving to the Trash is a big change too (it is never a permanent delete)
const LIBRARY_CHANGING_ACTIONS = new Set(['assetLock', 'assetVisibility', 'assetArchive', 'assetTrash']);

/** Whether a step that is on hides, locks, archives or trashes photos; running it on the library changes them. */
export function changesLibraryPhotos(draft: WorkflowDraft, methods: PluginMethodResponseDto[]): boolean {
  return automationParts(draft, methods).actions.some(
    ({ step }) => step.enabled && LIBRARY_CHANGING_ACTIONS.has(findMethod(methods, step.method)?.name ?? ''),
  );
}

/**
 * FL-1970: the question asked before every run on the library ("Run once on my library", from the list, the
 * editor and Activity). It says what will happen, with the number of photos when the preview of this very
 * draft knows it; the button is the danger one only when the run hides, locks or archives photos.
 */
export function libraryRunConfirmation(
  draft: WorkflowDraft,
  methods: PluginMethodResponseDto[],
  translator: Translator,
  match?: { count: number; partial: boolean } | null,
): { title: string; prompt: string; confirmText: string; cancelText: string; danger: boolean } {
  const $t = plain(translator);
  const danger = changesLibraryPhotos(draft, methods);
  const count = match ? { values: { count: match.count } } : undefined;
  let title = $t('automation_run_once_confirm_title');
  if (danger) {
    title = match
      ? $t(match.partial ? 'automation_backfill_change_at_least' : 'automation_backfill_change', count)
      : $t('automation_backfill_change_unknown');
  }
  const runs = match
    ? $t(match.partial ? 'automation_run_once_confirm_prompt_at_least' : 'automation_run_once_confirm_prompt', count)
    : $t('automation_run_once_confirm_prompt_unknown');
  return {
    title,
    prompt: draft.enabled ? runs : `${runs} ${$t('automation_run_once_confirm_stays_off')}`,
    confirmText: $t('automation_backfill_confirm'),
    cancelText: $t('cancel'),
    danger,
  };
}

// ---------------------------------------------------------------------------------------------------
// Templates (FL-1970)

/**
 * The gallery's category tabs, in the prototype's order (automations-data.mjs `categories`); `all` first.
 * The server sends categories as plain text: one not listed here gets no tab, and its template shows under All.
 */
export const TEMPLATE_CATEGORIES = [
  'all',
  'tidy',
  'people',
  'sharing',
  'documents',
  'travel',
  'video',
  'memories',
  'work',
  'safety',
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

/** The plugin whose templates are named on their own in translation keys. */
const CORE_PLUGIN = 'frameleaf-plugin-core';

/**
 * The part of a translation key that names a template. A template key is `<plugin>#<name>`; the core
 * plugin's templates go by their name alone, any other plugin's by plugin and name, so another
 * plugin's template of the same name never takes the core one's words. Lower case, with every run of
 * other characters (`-`, `#`, `.`, spaces…) as one `_`: `frameleaf-plugin-core#videos-4k` → `videos_4k`.
 */
export function templateKeyName(key: string): string {
  const hash = key.indexOf('#');
  const plugin = hash === -1 ? '' : key.slice(0, hash);
  const name = hash === -1 ? key : key.slice(hash + 1);
  return (plugin === CORE_PLUGIN || !plugin ? name : `${plugin}_${name}`)
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '');
}

/** A translated message, or undefined when the catalogue has none (svelte-i18n gives the key back). */
const translated = ($t: Translate, key: string) => {
  const text = $t(key);
  return text === key ? undefined : text;
};

/**
 * A template's title and description in the person's language: `automation_template_<name>_title`
 * and `_about`, else the manifest's own words (a third-party template has no keys). Not `_description`: shared code
 * builds keys with that ending, which would put every template's text in the messages each page loads.
 */
export function templateText(
  template: Pick<PluginTemplateResponseDto, 'key' | 'title' | 'description'>,
  translator: Translator,
): { title: string; description: string } {
  const $t = plain(translator);
  const name = templateKeyName(template.key);
  return {
    title: translated($t, `automation_template_${name}_title`) ?? template.title,
    description: translated($t, `automation_template_${name}_about`) ?? template.description,
  };
}

/** What a blank asks, in the person's language: `automation_template_blank_<name>_<blank key>`, else the manifest's label. */
export function templateBlankLabel(
  template: Pick<PluginTemplateResponseDto, 'key'>,
  blank: Pick<PluginTemplateBlankDto, 'key' | 'label'>,
  translator: Translator,
): string {
  const $t = plain(translator);
  const name = `${templateKeyName(template.key)}_${templateKeyName(blank.key)}`;
  return translated($t, `automation_template_blank_${name}`) ?? blank.label;
}

/**
 * The templates in a category whose title or description holds what was typed (any case). `all`
 * matches every template; `text` gives the words the gallery shows, which are the ones searched.
 */
export function filterTemplates(
  templates: PluginTemplateResponseDto[],
  category: string,
  query: string,
  text: (template: PluginTemplateResponseDto) => { title: string; description: string } = (template) => template,
): PluginTemplateResponseDto[] {
  const wanted = query.trim().toLocaleLowerCase();
  return templates.filter((template) => {
    if (category !== 'all' && !(template.categories as string[] | undefined)?.includes(category)) {
      return false;
    }
    if (!wanted) {
      return true;
    }
    const { title, description } = text(template);
    return `${title}\n${description}`.toLocaleLowerCase().includes(wanted);
  });
}

/**
 * The templates this server can run: its trigger is one the server offers, and every step's action
 * is installed. Any other template is left out of the gallery rather than offered and refused.
 */
export function availableTemplates(
  templates: PluginTemplateResponseDto[],
  methods: PluginMethodResponseDto[],
  triggers: Pick<WorkflowTriggerResponseDto, 'trigger'>[],
  eventTriggers: Pick<WorkflowEventTriggerResponseDto, 'trigger'>[] = [],
): PluginTemplateResponseDto[] {
  const offered = new Set<string>([...triggers, ...eventTriggers].map(({ trigger }) => trigger));
  return templates.filter(
    (template) =>
      offered.has(template.trigger) && template.steps.every((step) => findMethod(methods, step.method) !== undefined),
  );
}

/** The blank kinds answered with a list of ids. */
const ID_BLANK_KINDS = ['person', 'album', 'tag', 'place', 'user', 'space', 'preset', 'board'] as const;
const ID_KINDS = new Set<string>(ID_BLANK_KINDS);
export type BlankInputKind = (typeof ID_BLANK_KINDS)[number] | 'text';

/** How a blank is asked: its own picker for a kind the app knows; any other kind, a later one included, as text. */
export const blankInputKind = (kind: string): BlankInputKind =>
  ID_KINDS.has(kind) ? (kind as BlankInputKind) : 'text';

/** Whether a blank has an answer: at least one id for a person, album, tag or place; text that is not empty. */
export function blankAnswered(blank: Pick<PluginTemplateBlankDto, 'kind'>, value: unknown): boolean {
  if (ID_KINDS.has(blank.kind)) {
    return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string' && id.length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0;
}

/** Whether every blank of a template is answered; every blank is required (FL-1970 contract). */
export const blanksAnswered = (template: Pick<PluginTemplateResponseDto, 'blanks'>, answers: Record<string, unknown>) =>
  (template.blanks ?? []).every((blank) => blankAnswered(blank, answers[blank.key]));

/** Why a template could not be filled in; the gallery says the template cannot be set up. */
export class TemplateBlankError extends Error {}

/** The same rule as the server's `PLUGIN_TEMPLATE_BLANK_PATH`: photo conditions or a step's settings, plain names only. */
const BLANK_PATH = /^(source\.filter|steps\.(0|[1-9]\d{0,2})\.config)(\.[A-Za-z][A-Za-z0-9]*)+$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Writes one answer at a blank's dotted path into the draft: `source.filter.<condition>…` or
 * `steps.<index>.config.<setting>…`. Objects missing on the way are created (a template with no
 * `source` gets one); a step that does not exist, or a value in the way that is not an object, is a
 * path that does not resolve and is refused rather than written somewhere else.
 */
function writeBlank(draft: WorkflowDraft, path: string, value: unknown) {
  if (!BLANK_PATH.test(path)) {
    throw new TemplateBlankError(`Unsupported blank path: ${path}`);
  }
  const [root, ...rest] = path.split('.');
  let cursor: Record<string, unknown>;
  let keys: string[];
  if (root === 'source') {
    draft.source ??= { filter: {} };
    cursor = draft.source as unknown as Record<string, unknown>;
    keys = rest;
  } else {
    const step = draft.steps[Number(rest[0])];
    if (!step) {
      throw new TemplateBlankError(`No step for blank path: ${path}`);
    }
    step.config ??= {};
    cursor = step.config;
    keys = rest.slice(2);
  }
  for (const key of keys.slice(0, -1)) {
    if (cursor[key] === undefined || cursor[key] === null) {
      cursor[key] = {};
    }
    const next = cursor[key];
    if (!isObject(next)) {
      throw new TemplateBlankError(`Blank path does not resolve: ${path}`);
    }
    cursor = next;
  }
  cursor[keys.at(-1)!] = value;
}

/** FL-1979: the template an automation was set up from (its key), so suggestions leave it out. */
export const TEMPLATE_EXTRA_KEY = 'template';

/**
 * A new automation from a template: off, named after it, with its photos, schedule and steps (or, for an
 * Advanced template, its tree of actions and blocks), and each blank's answer written where the blank says
 * (ids as a list, text trimmed). A blank's `steps.<index>` is the action at that position in the tree.
 * Every blank must be answered: a template with one left open could match every photo, so it is refused.
 * `text` is the title and description the person saw. The template's key is kept in `extra.template`.
 */
export function draftFromTemplate(
  template: PluginTemplateResponseDto,
  answers: Record<string, unknown>,
  text: { title: string; description: string } = template,
): WorkflowDraft {
  const tree = template.tree?.length ? parseResponseTree(cloneJson(template.tree)) : undefined;
  const draft: WorkflowDraft = {
    ...emptyDraft(template.trigger),
    name: text.title,
    description: text.description,
    extra: { [TEMPLATE_EXTRA_KEY]: template.key },
    ...(template.source && { source: cloneJson(template.source) }),
    ...(template.schedule && { schedule: cloneJson(template.schedule) }),
    // the tree's own action objects, so an answer written into a step lands in the tree too
    steps: tree
      ? flattenWorkflowActions(tree)
      : template.steps.map((step) => ({
          method: step.method,
          config: cloneJson(step.config),
          enabled: step.enabled !== false,
          extra: {},
          storedSecrets: [],
        })),
    ...(tree && nodesHaveBlocks(tree) && { tree }),
  };
  for (const blank of template.blanks ?? []) {
    const value = answers[blank.key];
    if (!blankAnswered(blank, value)) {
      throw new TemplateBlankError(`Blank not answered: ${blank.key}`);
    }
    writeBlank(draft, blank.path, ID_KINDS.has(blank.kind) ? [...(value as string[])] : (value as string).trim());
  }
  return draft;
}

/** FL-2017: one automation's photos waiting at an Ask me first block. */
export type ApprovalGroup = {
  id: string;
  name: string;
  requests: WorkflowApprovalResponseDto[];
  /** The earliest deadline: the first photo the automation gives up on. */
  answerBy: string;
};

/**
 * FL-2017 (prototype `approvalGroups`): requests grouped by automation, in the order "Your automations"
 * lists them and under the name it shows; one the list does not have comes last, under the server's name.
 */
export function approvalGroups(
  requests: WorkflowApprovalResponseDto[],
  order: ReadonlyArray<{ id: string; name: string | null }>,
): ApprovalGroup[] {
  const groups = new Map<string, ApprovalGroup>();
  for (const request of requests) {
    const group = groups.get(request.workflowId);
    if (!group) {
      const listed = order.find((item) => item.id === request.workflowId);
      groups.set(request.workflowId, {
        id: request.workflowId,
        name: listed ? (listed.name ?? '') : request.workflowName,
        requests: [request],
        answerBy: request.answerBy,
      });
      continue;
    }
    group.requests.push(request);
    // blocks can wait for different times, so it is not always the oldest request's (ISO times sort as text)
    if (request.answerBy < group.answerBy) {
      group.answerBy = request.answerBy;
    }
  }
  const rank = (id: string) => {
    const index = order.findIndex((item) => item.id === id);
    return index === -1 ? order.length : index;
  };
  return [...groups.values()].sort((a, b) => rank(a.id) - rank(b.id));
}

/** FL-2017 (prototype `givesUpIn`): "gives up in 3 days"; under a day counts hours, otherwise the nearest day. */
export function givesUpIn(answerBy: string, $t: Translator, now = Date.now()): string {
  const hours = (Date.parse(answerBy) - now) / 3_600_000;
  if (!(hours >= 1)) {
    return plain($t)('automation_approvals_gives_up_soon');
  }
  if (hours < 24) {
    return plain($t)('automation_approvals_gives_up_hours', { values: { count: Math.floor(hours) } });
  }
  return plain($t)('automation_approvals_gives_up_days', { values: { count: Math.round(hours / 24) } });
}
