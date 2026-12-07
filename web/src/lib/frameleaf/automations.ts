import type { PluginMethodResponseDto } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { activeFilterFields, emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { findMethod, isFilterMethod, type WorkflowDraft, type WorkflowDraftStep } from '$lib/frameleaf/workflows';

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
  for (const [index, step] of draft.steps.entries()) {
    (isFilterMethod(findMethod(methods, step.method)) ? parts.conditions : parts.actions).push({ index, step });
  }
  return parts;
}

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

/** One sentence: when it happens, how many conditions apply, and what it does. Steps that are off are left out. */
export function automationSummary(
  draft: WorkflowDraft,
  methods: PluginMethodResponseDto[],
  translator: Translator,
  locale?: string,
): string {
  const $t = plain(translator);
  const actions = automationParts(draft, methods).actions.filter(({ step }) => step.enabled);
  const conditions = automationConditionCount(draft, methods);
  const label = triggerLabel(draft.trigger, $t);
  const titles = actions.map(({ step }) => {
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
    clauses.push($t('automation_summary_no_actions'));
  } else if (titles.length === 1) {
    clauses.push(titles[0]);
  } else {
    clauses.push(`${titles.slice(0, -1).join(', ')} ${$t('automation_summary_and')} ${titles.at(-1)}`);
  }
  return `${clauses.join(', ')}.`;
}

const LIBRARY_CHANGING_ACTIONS = new Set(['assetLock', 'assetVisibility', 'assetArchive']);

/** Whether a step that is on hides, locks or archives photos; running it on the library changes them. */
export function changesLibraryPhotos(draft: WorkflowDraft, methods: PluginMethodResponseDto[]): boolean {
  return automationParts(draft, methods).actions.some(
    ({ step }) => step.enabled && LIBRARY_CHANGING_ACTIONS.has(findMethod(methods, step.method)?.name ?? ''),
  );
}

/**
 * The Automations page's address parameters for an old Workflows address: the automation it opened
 * (`workflowId`), or a new one copied from a search or an album, with the same values.
 */
export function automationParamsFromWorkflows(search: Pick<URLSearchParams, 'get'>, id = search.get('workflowId')) {
  const workflowQuery = search.get('workflowQuery') || undefined;
  const workflowAlbum = search.get('workflowAlbum') || undefined;
  return {
    automation: id || (workflowQuery || workflowAlbum ? 'new' : undefined),
    workflowQuery,
    workflowName: search.get('workflowName') || undefined,
    workflowAlbum,
  };
}
