import {
  WorkflowTrigger,
  WorkflowType,
  type PluginMethodResponseDto,
  type PluginTemplateResponseDto,
} from '@frameleaf/sdk';
import {
  approvalGroups,
  automationParts,
  availableTemplates,
  blanksAnswered,
  changesLibraryPhotos,
  draftFromTemplate,
  filterTemplates,
  givesUpIn,
  locksPhotos,
  templateBlankLabel,
  templateKeyName,
  templateText,
  TemplateBlankError,
  automationShareUserIds,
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

it('knows an automation that locks photos, so it can ask for a PIN first (FL-2107)', () => {
  const locking = [...methods, method('assetLock', 'Lock it'), method('assetVisibility', 'Set visibility')];
  const step = (name: string, config = {}, enabled = true): WorkflowDraft => ({
    ...emptyDraft('AssetCreate'),
    steps: [{ method: `core#${name}`, config, enabled, extra: {}, storedSecrets: [] }],
  });
  expect(locksPhotos(step('assetLock'), locking)).toBe(true);
  expect(locksPhotos(step('assetVisibility', { visibility: 'locked' }), locking)).toBe(true);
  expect(locksPhotos(step('assetLock', { inverse: true }), locking)).toBe(false);
  expect(locksPhotos(step('assetLock', {}, false), locking)).toBe(false);
  expect(locksPhotos(step('assetVisibility', { visibility: 'archive' }), locking)).toBe(false);
  expect(locksPhotos(draftWith(['core#assetArchive']), locking)).toBe(false);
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

describe('automationSummary of a share (FL-2071)', () => {
  const withShare = [...methods, method('assetShare', 'Share with')];
  const share = (...userIds: string[]) => {
    const draft = draftWith(['core#assetShare']);
    draft.steps[0].config = { userIds };
    return draft;
  };
  const names = { a: 'Sam', b: 'Alex', c: 'Kim', d: 'Lee' };

  it('names the people it shares with', () => {
    expect(automationSummary(share('a'), withShare, format, 'en', names)).toContain('"names":"Sam"');
    expect(automationSummary(share('a', 'b'), withShare, format, 'en', names)).toContain('"names":"Sam and Alex"');
  });

  it('counts them when there are many, or a name is missing', () => {
    for (const [draft, count] of [
      [share('a', 'b', 'c', 'd'), 4],
      [share('a', 'gone'), 2],
      [share(), 0],
    ] as const) {
      const summary = automationSummary(draft, withShare, format, 'en', names);
      expect(summary).toContain('automation_summary_share_with_people');
      expect(summary).toContain(`"count":${count}`);
    }
  });

  it('reads a share that has no settings yet', () => {
    const draft = share();
    draft.steps[0].config = null;
    expect(automationSummary(draft, withShare, format, 'en')).toContain('"count":0');
  });

  it('asks only for the people of shares that are on', () => {
    const draft = share('a', 'b');
    expect(automationShareUserIds(draft, withShare)).toEqual(['a', 'b']);
    draft.steps[0].enabled = false;
    expect(automationShareUserIds(draft, withShare)).toEqual([]);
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

const template = (overrides: Partial<PluginTemplateResponseDto> = {}): PluginTemplateResponseDto => ({
  key: 'frameleaf-plugin-core#chat-images',
  title: 'Collect chat app images',
  description: 'File name starts with IMG-WA',
  trigger: WorkflowTrigger.AssetCreate,
  uiHints: [],
  categories: ['tidy'],
  steps: [{ method: 'core#assetArchive', config: {}, enabled: true }],
  ...overrides,
});

describe('templateKeyName', () => {
  it('names a core template by its name, with every other character run as one underscore', () => {
    expect(templateKeyName('frameleaf-plugin-core#videos-4k')).toBe('videos_4k');
    expect(templateKeyName('frameleaf-plugin-core#screenshots-smart-album')).toBe('screenshots_smart_album');
    expect(templateKeyName('frameleaf-plugin-core#Two  Words--#x')).toBe('two_words_x');
  });

  it('keeps another plugin in the name, so its templates never take the core words', () => {
    expect(templateKeyName('my.plugin#chat-images')).toBe('my_plugin_chat_images');
    expect(templateKeyName('chat-images')).toBe('chat_images');
  });
});

describe('templateText and templateBlankLabel', () => {
  const catalogue: Record<string, string> = {
    automation_template_chat_images_title: 'Chat pictures',
    automation_template_chat_images_about: 'From chat apps',
    automation_template_blank_home_tag_place: 'Where home is',
  };
  const $t = (key: string) => catalogue[key] ?? key;

  it('uses the translation keys when there are some, and the manifest words otherwise', () => {
    expect(templateText(template(), $t)).toEqual({ title: 'Chat pictures', description: 'From chat apps' });
    expect(templateText(template({ key: 'other#chat-images', title: 'T', description: 'D' }), $t)).toEqual({
      title: 'T',
      description: 'D',
    });
  });

  it('labels a blank from its key, else from the manifest', () => {
    const home = template({ key: 'frameleaf-plugin-core#home-tag' });
    expect(templateBlankLabel(home, { key: 'place', label: 'Your home place' }, $t)).toBe('Where home is');
    expect(templateBlankLabel(home, { key: 'tag', label: 'Tag to add' }, $t)).toBe('Tag to add');
  });
});

describe('filterTemplates', () => {
  const chat = template();
  const clips = template({
    key: 'frameleaf-plugin-core#short-clips',
    title: 'Archive accidental clips',
    description: 'Video shorter than 2 seconds',
    categories: ['video', 'tidy'],
  });
  const drone = template({
    key: 'frameleaf-plugin-core#drone',
    title: 'Drone footage',
    description: 'Camera make DJI',
    categories: ['video', 'travel'],
  });
  const legacy = template({
    key: 'frameleaf-plugin-core#old',
    title: 'Old one',
    description: 'No categories',
    categories: undefined,
  });
  const all = [chat, clips, drone, legacy];

  it('returns everything for all and an empty query', () => {
    expect(filterTemplates(all, 'all', '')).toEqual(all);
    expect(filterTemplates(all, 'all', ' '.repeat(3))).toEqual(all);
  });

  it('keeps one category', () => {
    expect(filterTemplates(all, 'video', '')).toEqual([clips, drone]);
    expect(filterTemplates(all, 'tidy', '')).toEqual([chat, clips]);
  });

  it('matches the title or the description, in any case', () => {
    expect(filterTemplates(all, 'all', 'ARCHIVE')).toEqual([clips]);
    expect(filterTemplates(all, 'all', 'dji')).toEqual([drone]);
  });

  it('applies both', () => {
    expect(filterTemplates(all, 'travel', 'archive')).toEqual([]);
    expect(filterTemplates(all, 'video', 'camera')).toEqual([drone]);
  });

  it('searches the words shown when given them', () => {
    expect(
      filterTemplates(all, 'all', 'bilder', (item) => ({
        title: item === chat ? 'Bilder' : item.title,
        description: '',
      })),
    ).toEqual([chat]);
  });
});

describe('availableTemplates', () => {
  const triggers = [{ trigger: WorkflowTrigger.AssetCreate }];

  it('leaves out a template whose action is not installed, or whose trigger the server does not offer', () => {
    const ready = template();
    const missingAction = template({ key: 'x#a', steps: [{ method: 'core#assetShare', config: {} }] });
    const versioned = template({ key: 'x#b', steps: [{ method: 'core@2#assetArchive', config: {} }] });
    const scheduled = template({ key: 'x#c', trigger: WorkflowTrigger.Schedule });
    expect(availableTemplates([ready, missingAction, versioned, scheduled], methods, triggers)).toEqual([
      ready,
      versioned,
    ]);
  });

  it('offers a template on a Frameleaf event the server lists', () => {
    const event = template({ key: 'x#d', trigger: 'CloudBackupFailed' as WorkflowTrigger });
    expect(availableTemplates([event], methods, triggers)).toEqual([]);
    expect(availableTemplates([event], methods, triggers, [{ trigger: 'CloudBackupFailed' }])).toEqual([event]);
  });
});

describe('draftFromTemplate', () => {
  const withBlanks = template({
    key: 'frameleaf-plugin-core#person-album',
    title: 'Person to album',
    trigger: WorkflowTrigger.AssetChanged,
    source: { filter: { rating: { eq: 5 } } },
    steps: [
      { method: 'core#assetArchive', config: { inverse: false } },
      { method: 'core#assetAddToAlbums', config: { albumIds: [] }, enabled: false },
    ],
    blanks: [
      { key: 'person', kind: 'person', label: 'Who', path: 'source.filter.personIds' },
      { key: 'album', kind: 'album', label: 'Album', path: 'steps.1.config.albumIds' },
    ],
  });

  it('builds a draft that is off, named after the template, with no blanks', () => {
    const draft = draftFromTemplate(template(), {});
    expect(draft).toMatchObject({
      name: 'Collect chat app images',
      description: 'File name starts with IMG-WA',
      trigger: 'AssetCreate',
      enabled: false,
      steps: [{ method: 'core#assetArchive', config: {}, enabled: true, extra: {}, storedSecrets: [] }],
    });
    expect(draft.source).toBeUndefined();
  });

  it('writes a person id in the photo conditions and an album id in a step, leaving the template as it was', () => {
    const draft = draftFromTemplate(withBlanks, { person: ['p1'], album: ['a1'] });
    expect(draft.source).toEqual({ filter: { rating: { eq: 5 }, personIds: ['p1'] } });
    expect(draft.steps[1]).toMatchObject({ config: { albumIds: ['a1'] }, enabled: false });
    expect(draft.steps[0].config).toEqual({ inverse: false });
    expect(withBlanks.source).toEqual({ filter: { rating: { eq: 5 } } });
    expect(withBlanks.steps[1].config).toEqual({ albumIds: [] });
  });

  it('creates the objects on the way, trims text, and keeps a schedule', () => {
    const home = template({
      trigger: WorkflowTrigger.Schedule,
      schedule: { cron: '0 9 * * 0' },
      blanks: [
        { key: 'place', kind: 'place', label: 'Place', path: 'source.filter.namedPlaceIds.any' },
        { key: 'url', kind: 'text', label: 'Address', path: 'steps.0.config.url' },
      ],
    });
    const draft = draftFromTemplate(home, { place: ['pl1'], url: '  https://example.test/hook ' });
    expect(draft.source).toEqual({ filter: { namedPlaceIds: { any: ['pl1'] } } });
    expect(draft.steps[0].config).toEqual({ url: 'https://example.test/hook' });
    expect(draft.schedule).toEqual({ cron: '0 9 * * 0' });
  });

  it('uses the words the person saw for the name', () => {
    expect(draftFromTemplate(template(), {}, { title: 'Bilder', description: 'Aus Chats' })).toMatchObject({
      name: 'Bilder',
      description: 'Aus Chats',
    });
  });

  it('refuses a blank left open, and a path that does not resolve', () => {
    expect(() => draftFromTemplate(withBlanks, { person: ['p1'] })).toThrow(TemplateBlankError);
    expect(() => draftFromTemplate(withBlanks, { person: [], album: ['a1'] })).toThrow(TemplateBlankError);
    const blank = (path: string) => template({ blanks: [{ key: 'x', kind: 'text', label: 'X', path }] });
    expect(() => draftFromTemplate(blank('steps.3.config.url'), { x: 'a' })).toThrow(TemplateBlankError);
    expect(() => draftFromTemplate(blank('steps.0.config.__proto__.x'), { x: 'a' })).toThrow(TemplateBlankError);
    expect(() => draftFromTemplate(blank('name'), { x: 'a' })).toThrow(TemplateBlankError);
    const inTheWay = template({
      source: { filter: { model: 'X-T5' } as never },
      blanks: [{ key: 'x', kind: 'text', label: 'X', path: 'source.filter.model.like' }],
    });
    expect(() => draftFromTemplate(inTheWay, { x: 'a' })).toThrow(TemplateBlankError);
  });

  it('records the template it was set up from', () => {
    expect(draftFromTemplate(template(), {}).extra).toEqual({ template: 'frameleaf-plugin-core#chat-images' });
  });

  it('builds an Advanced template from its tree, writing a step blank into the action at that position', () => {
    const share = { method: 'core#assetShare', config: { userIds: [] } };
    const archive = { method: 'core#assetArchive', config: { inverse: false } };
    const tree = [
      { kind: 'wait', config: { minutes: 60 }, paths: [] },
      {
        kind: 'split',
        paths: [
          { source: { filter: { isScreenshot: { eq: true } } }, steps: [archive] },
          { source: null, steps: [share] },
        ],
      },
    ];
    const advanced = template({
      steps: [archive, share],
      blanks: [{ key: 'with', kind: 'user', label: 'Who', path: 'steps.1.config.userIds' }],
      ...({ tree } as object),
    });
    const draft = draftFromTemplate(advanced, { with: ['u1'] });
    expect(draft.tree).toMatchObject([
      { kind: 'wait', config: { minutes: 60 }, paths: [] },
      {
        kind: 'split',
        paths: [
          { source: { filter: { isScreenshot: { eq: true } } }, steps: [{ method: 'core#assetArchive' }] },
          { source: null, steps: [{ method: 'core#assetShare', config: { userIds: ['u1'] } }] },
        ],
      },
    ]);
    expect(draft.steps.map(({ method }) => method)).toEqual(['core#assetArchive', 'core#assetShare']);
    expect(share.config).toEqual({ userIds: [] });
  });

  it('says whether every blank is answered', () => {
    expect(blanksAnswered(template(), {})).toBe(true);
    expect(blanksAnswered(withBlanks, { person: ['p1'] })).toBe(false);
    expect(blanksAnswered(withBlanks, { person: ['p1'], album: ['a1'] })).toBe(true);
    const text = template({
      blanks: [{ key: 'x', kind: 'text', label: 'X', path: 'steps.0.config.url' }],
    });
    expect(blanksAnswered(text, { x: ' '.repeat(3) })).toBe(false);
    expect(blanksAnswered(text, { x: 'X-T5' })).toBe(true);
  });
});

describe('changesLibraryPhotos (FL-1971)', () => {
  const withTrash = [...methods, method('assetTrash', 'Move to trash'), method('assetSetRating', 'Set rating')];

  it('counts moving to the Trash as a big change', () => {
    expect(changesLibraryPhotos(draftWith(['core#assetTrash']), withTrash)).toBe(true);
  });

  it('does not count a rating as one, nor a Trash step that is off', () => {
    expect(changesLibraryPhotos(draftWith(['core#assetSetRating']), withTrash)).toBe(false);
    const off = draftWith(['core#assetTrash']);
    off.steps[0].enabled = false;
    expect(changesLibraryPhotos(off, withTrash)).toBe(false);
  });
});

describe('photos waiting to be answered (FL-2017)', () => {
  const request = (workflowId: string, n: number, askedAt: string, answerBy: string) => ({
    id: `${workflowId}-${n}`,
    workflowId,
    workflowName: `server ${workflowId}`,
    assetId: `asset-${n}`,
    askedAt,
    answerBy,
  });

  it('groups by automation in list order, under the listed name, with the earliest deadline', () => {
    const groups = approvalGroups(
      [
        request('gone', 1, '2026-12-01T00:00:00.000Z', '2026-12-08T00:00:00.000Z'),
        request('b', 1, '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
        request('a', 1, '2026-12-04T00:00:00.000Z', '2026-12-11T00:00:00.000Z'),
        request('b', 2, '2026-12-02T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
      ],
      [
        { id: 'a', name: 'Ask before sharing' },
        { id: 'b', name: null },
      ],
    );
    expect(groups.map(({ id, name, requests, answerBy }) => [id, name, requests.length, answerBy])).toEqual([
      ['a', 'Ask before sharing', 1, '2026-12-11T00:00:00.000Z'],
      ['b', '', 2, '2026-12-04T00:00:00.000Z'],
      ['gone', 'server gone', 1, '2026-12-08T00:00:00.000Z'],
    ]);
    expect(approvalGroups([], [{ id: 'a', name: 'A' }])).toEqual([]);
  });

  it('gives up in hours under a day, and in days after that', () => {
    const now = Date.parse('2026-12-10T00:00:00.000Z');
    const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
    expect(givesUpIn(at(0.5), format, now)).toBe('automation_approvals_gives_up_soon');
    expect(givesUpIn(at(-2), format, now)).toBe('automation_approvals_gives_up_soon');
    expect(givesUpIn(at(1), format, now)).toBe('automation_approvals_gives_up_hours({"count":1})');
    expect(givesUpIn(at(23.5), format, now)).toBe('automation_approvals_gives_up_hours({"count":23})');
    expect(givesUpIn(at(30), format, now)).toBe('automation_approvals_gives_up_days({"count":1})');
    expect(givesUpIn(at(72), format, now)).toBe('automation_approvals_gives_up_days({"count":3})');
  });
});
