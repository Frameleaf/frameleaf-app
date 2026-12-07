import { WorkflowType, type PluginMethodResponseDto } from '@frameleaf/sdk';
import {
  automationParts,
  automationSummary,
  automationTriggerLabel,
  moveAction,
  onlyIfKeys,
  setOnlyIfKeys,
  withOnlyIfChange,
} from '$lib/frameleaf/automations';
import { draftFromDocument, draftToDocument, emptyDraft, type WorkflowDraft } from '$lib/frameleaf/workflows';

const method = (name: string, title: string, uiHints: string[] = []): PluginMethodResponseDto => ({
  key: `core#${name}`,
  name,
  title,
  description: '',
  types: [WorkflowType.AssetV1],
  frameleafEvents: false,
  uiHints,
  hostFunctions: false,
  allowedHosts: [],
});

const methods = [
  method('assetFileFilter', 'Filter by file', ['Filter']),
  method('assetArchive', 'Archive it'),
  method('assetFavorite', 'Mark it as a favourite'),
  method('assetAddToAlbums', 'Add it to an album'),
];

const draftWith = (keys: string[], trigger = 'AssetCreate'): WorkflowDraft => ({
  ...emptyDraft(trigger),
  steps: keys.map((method) => ({ method, config: {}, enabled: true, extra: {}, storedSecrets: [] })),
});

const legacyDocument = {
  name: 'Legacy',
  trigger: 'AssetCreate',
  note: 'keep me',
  steps: [
    { method: 'core#assetFileFilter', config: { types: ['IMAGE'] }, note: 'step extra' },
    { method: 'core#assetArchive', config: {}, enabled: false },
    { method: 'gone#thing', config: { a: 1 } },
  ],
};

// a stand-in for svelte-i18n's formatter: known trigger labels, otherwise the key and its values
const format = (key: string, options?: { values?: Record<string, unknown> }) => {
  const labels: Record<string, string> = {
    automation_trigger_AssetCreate: 'A photo or video is added',
    automation_trigger_Schedule: 'On a schedule',
    automation_trigger_other: 'Something else happens',
  };
  const label = labels[key];
  if (label) {
    return label;
  }
  return options?.values ? `${key}(${JSON.stringify(options.values)})` : key;
};

describe('automationParts', () => {
  it('splits filter steps from actions and keeps their positions', () => {
    const draft = draftWith(['core#assetFileFilter', 'core#assetArchive', 'core#assetAddToAlbums']);
    const parts = automationParts(draft, methods);
    expect(parts.conditions.map((c) => c.index)).toEqual([0]);
    expect(parts.actions.map((a) => a.index)).toEqual([1, 2]);
  });

  it('treats a step whose method is not installed as an action', () => {
    expect(automationParts(draftWith(['gone#thing']), methods).actions).toHaveLength(1);
  });
});

describe('moveAction', () => {
  it('reorders actions and leaves conditions where they were', () => {
    const draft = draftWith(['core#assetFileFilter', 'core#assetArchive', 'core#assetFavorite']);
    expect(moveAction(draft, methods, 0, 1).steps.map((s) => s.method)).toEqual([
      'core#assetFileFilter',
      'core#assetFavorite',
      'core#assetArchive',
    ]);
  });

  it('keeps a condition between two actions in place', () => {
    const draft = draftWith(['core#assetArchive', 'core#assetFileFilter', 'core#assetFavorite']);
    expect(moveAction(draft, methods, 0, 1).steps.map((s) => s.method)).toEqual([
      'core#assetFavorite',
      'core#assetFileFilter',
      'core#assetArchive',
    ]);
  });

  it('returns the draft unchanged for an out-of-range move', () => {
    const draft = draftWith(['core#assetArchive']);
    expect(moveAction(draft, methods, 0, 5)).toBe(draft);
  });
});

describe('only if keys', () => {
  it('a draft that is opened and not changed converts back to the same document', () => {
    const draft = draftFromDocument(legacyDocument);
    expect(draftToDocument(setOnlyIfKeys(draft, onlyIfKeys(draft)))).toEqual(draftToDocument(draft));
  });

  it('remembers which conditions sit under Only if', () => {
    expect(onlyIfKeys(setOnlyIfKeys(emptyDraft(), ['rating', 'isScreenshot']))).toEqual(['rating', 'isScreenshot']);
  });

  it('removes extra.automations when the list is emptied, and keeps other extra fields', () => {
    const draft = { ...emptyDraft(), extra: { other: 1 } };
    const cleared = setOnlyIfKeys(setOnlyIfKeys(draft, ['rating']), []);
    expect(cleared.extra).toEqual({ other: 1 });
  });
});

describe('automationSummary', () => {
  it('names the trigger, the conditions and the actions', () => {
    const draft = draftWith([
      'core#assetFileFilter',
      'core#assetFileFilter',
      'core#assetAddToAlbums',
      'core#assetFavorite',
    ]);
    const summary = automationSummary(draft, methods, format);
    expect(summary).toContain('"trigger":"a photo or video is added"');
    expect(summary).toContain('"count":2');
    expect(summary).toContain('add it to an album');
    expect(summary).toContain('mark it as a favourite');
    expect(summary).toContain('automation_summary_and');
  });

  it('says there is nothing to do when there are no actions', () => {
    expect(automationSummary(emptyDraft(), methods, format)).toContain('automation_summary_no_actions');
  });

  it('never shows the code of a method that is not installed', () => {
    const summary = automationSummary(draftWith(['gone#thing']), methods, format);
    expect(summary).toContain('automation_summary_unavailable_action');
    expect(summary).not.toContain('gone#thing');
  });

  it('never shows the code of a trigger that has no label', () => {
    const summary = automationSummary(draftWith(['core#assetArchive'], 'SomethingNew'), methods, format);
    expect(summary).toContain('automation_summary_when_generic');
    expect(summary).not.toContain('SomethingNew');
  });
});

describe('automationSummary counts every condition', () => {
  it('counts search conditions, a last-N-days rule and a "looks like" search with the filter steps', () => {
    const draft: WorkflowDraft = {
      ...draftWith(['core#assetFileFilter', 'core#assetArchive']),
      source: {
        filter: { rating: { gte: 4 }, isFavorite: { eq: true }, city: {} } as never,
        rollingDates: [{ field: 'takenAt' as never, days: 30 }],
        semantic: { query: 'dog', maxDistance: 0.4 },
      },
      extra: { automations: { onlyIf: ['isFavorite'] } },
    };
    // one step + two filled-in search fields (the empty one does not count) + the days rule + the search
    expect(automationSummary(draft, methods, format)).toContain('"count":5');
  });

  it('counts conditions that come only from the search filter', () => {
    const draft: WorkflowDraft = {
      ...draftWith(['core#assetArchive']),
      source: { filter: { rating: { gte: 4 } } as never },
    };
    expect(automationSummary(draft, methods, format)).toContain('"count":1');
  });
});

describe('automationSummary leaves out steps that are off', () => {
  it('neither counts a filter step that is off nor names an action that is off', () => {
    const draft = draftWith(['core#assetFileFilter', 'core#assetArchive', 'core#assetFavorite']);
    draft.steps[0].enabled = false;
    draft.steps[1].enabled = false;
    const summary = automationSummary(draft, methods, format);
    expect(summary).not.toContain('automation_summary_matches');
    expect(summary).not.toContain('archive it');
    expect(summary).toContain('mark it as a favourite');
  });
});

describe('automationSummary in German', () => {
  it('keeps the capital letter that German nouns need', () => {
    const summary = automationSummary(draftWith(['core#assetArchive']), methods, format, 'de');
    expect(summary).toContain('"trigger":"A photo or video is added"');
    expect(summary).toContain('Archive it');
    expect(automationSummary(draftWith(['core#assetArchive']), methods, format, 'en')).toContain('archive it');
  });
});

describe('automationTriggerLabel', () => {
  it('names a trigger in plain words', () => {
    expect(automationTriggerLabel('AssetCreate', format)).toBe('A photo or video is added');
  });

  it('names a trigger it has no words for generically, never by its code', () => {
    expect(automationTriggerLabel('SomethingNew', format)).toBe('Something else happens');
  });
});

describe('automationSummary on a schedule', () => {
  it('starts with the schedule rather than "When"', () => {
    const summary = automationSummary(draftWith(['core#assetArchive'], 'Schedule'), methods, format);
    expect(summary.startsWith('On a schedule, ')).toBe(true);
  });
});

describe('withOnlyIfChange', () => {
  const draft = setOnlyIfKeys(emptyDraft(), ['isFavorite']);

  it('puts a condition added from Only if under Only if', () => {
    const next = withOnlyIfChange(draft, ['isFavorite'], ['isFavorite', 'rating'], true);
    expect(onlyIfKeys(next)).toEqual(['isFavorite', 'rating']);
  });

  it('leaves a condition added from Which photos under Which photos', () => {
    const next = withOnlyIfChange(draft, ['isFavorite'], ['isFavorite', 'rating'], false);
    expect(onlyIfKeys(next)).toEqual(['isFavorite']);
  });

  it('forgets a condition that was removed, and drops the marker with the last one', () => {
    const next = withOnlyIfChange(draft, ['isFavorite', 'rating'], ['rating'], false);
    expect(onlyIfKeys(next)).toEqual([]);
    expect(next.extra).toEqual({});
  });
});
