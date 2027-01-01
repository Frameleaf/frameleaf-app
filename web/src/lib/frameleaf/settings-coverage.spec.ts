import { LookView } from '@frameleaf/sdk';
import { parse } from 'svelte/compiler';
import { describe, expect, it } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pageAt, SETTINGS_PAGES, settingsGroups, type SettingsPageId } from './look2-settings-pages';
import { settingPage } from './setting-words';
import { DIRECT_SECTION, SETTINGS_AREAS, type SettingsAreaId } from './settings-areas';
import { PREFERENCE_LEAF_COVERAGE, SETTINGS_LEAF_COVERAGE, type SettingsLeafCoverage } from './settings-coverage';
import { SECRET_CONFIG_PATHS, SECTION_CONFIG_KEYS, SERVER_MANAGED_CONFIG_PATHS } from './system-config-draft';

/**
 * FL-71 settings coverage gate. Every administrator setting (each leaf of `AdminConfigDto`) and
 * every personal preference (each leaf of `UserPreferencesUpdateDto`) in the generated OpenAPI
 * contract must be accounted for by a control on a settings page, a credential dialog, a locked
 * policy row, a server-managed value kept out of the draft, a resource action or an explicit
 * API-only preference awaiting client adoption. A new leaf without a row, a stale row, a row whose
 * evidence left its file, a setting group without a page and a changed bound, enum or secret all
 * fail here instead of quietly losing source coverage.
 */

type Schema = {
  $ref?: string;
  allOf?: Schema[];
  type?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  format?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  nullable?: boolean;
};

const root = resolve(process.cwd(), '..');
const spec = JSON.parse(readFileSync(resolve(root, 'open-api/frameleaf-openapi.json'), 'utf8')) as {
  components: { schemas: Record<string, Schema> };
};
const schemas = spec.components.schemas;

const resolveSchema = (schema: Schema): Schema => {
  if (schema.$ref) {
    return resolveSchema(schemas[schema.$ref.split('/').at(-1)!]);
  }
  if (schema.allOf?.length === 1) {
    return resolveSchema(schema.allOf[0]);
  }
  return schema;
};

const leavesOf = (name: string) => {
  const leaves = new Map<string, Schema>();
  const walk = (schema: Schema, path: string[]) => {
    const resolved = resolveSchema(schema);
    if (resolved.type === 'object' && resolved.properties) {
      for (const [key, child] of Object.entries(resolved.properties)) {
        walk(child, [...path, key]);
      }
      return;
    }
    leaves.set(path.join('.'), resolved);
  };
  walk(schemas[name], []);
  return leaves;
};

const matches = (pattern: string, path: string) => {
  const a = pattern.split('.');
  const b = path.split('.');
  return a.length === b.length && a.every((part, index) => part === '*' || part === b[index]);
};

const sources = new Map<string, string>();
const source = (file: string) => {
  if (!sources.has(file)) {
    sources.set(file, readFileSync(resolve(process.cwd(), file), 'utf8'));
  }
  return sources.get(file)!;
};

/** A leaf's contract as the server declares it: what a control must respect. */
const contractOf = (schema: Schema) => {
  const item = schema.items ? resolveSchema(schema.items) : undefined;
  return {
    type: schema.type ?? 'unknown',
    ...(schema.format && { format: schema.format }),
    ...(schema.enum && { enum: schema.enum }),
    ...(item?.enum && { itemEnum: item.enum }),
    ...(schema.minimum !== undefined && { minimum: schema.minimum }),
    ...(schema.maximum !== undefined && { maximum: schema.maximum }),
    ...(schema.nullable && { nullable: true }),
  };
};

const sorted = (values: Iterable<string>) => [...values].sort((a, b) => a.localeCompare(b));

const checkCoverage = (leaves: Map<string, Schema>, coverage: readonly SettingsLeafCoverage[]) => {
  const paths = Array.from(leaves.keys());
  const rowsFor = (path: string) => coverage.filter((row) => matches(row.pattern, path));
  return {
    unmatched: paths.filter((path) => rowsFor(path).length === 0),
    doubled: paths.filter((path) => rowsFor(path).length > 1),
    stale: coverage.filter((row) => paths.every((path) => !matches(row.pattern, path))).map((row) => row.pattern),
    missingEvidence: coverage.filter((row) => !source(row.file).includes(row.evidence)),
  };
};

const adminLeaves = leavesOf('AdminConfigDto');
const preferenceLeaves = leavesOf('UserPreferencesUpdateDto');

describe('settings coverage (FL-71)', () => {
  it('places every administrator setting on a page, exactly once, with its control still there', () => {
    expect(adminLeaves.size).toBeGreaterThan(200);
    expect(checkCoverage(adminLeaves, SETTINGS_LEAF_COVERAGE)).toEqual({
      unmatched: [],
      doubled: [],
      stale: [],
      missingEvidence: [],
    });
  });

  it('accounts for every personal preference, exactly once, with its source evidence still there', () => {
    expect(checkCoverage(preferenceLeaves, PREFERENCE_LEAF_COVERAGE)).toEqual({
      unmatched: [],
      doubled: [],
      stale: [],
      missingEvidence: [],
    });
  });

  it('gives every editable settings group a page, and every page a place in an area', () => {
    const groups = new Set(
      [...adminLeaves.keys()]
        .filter((path) => !SERVER_MANAGED_CONFIG_PATHS.has(path))
        .map((path) => path.split('.', 1)[0]),
    );
    const sectionOf = (group: string) =>
      Object.entries(SECTION_CONFIG_KEYS).find(([, keys]) => (keys as readonly string[]).includes(group))?.[0];
    expect([...groups].filter((group) => !sectionOf(group))).toEqual([]);

    const placed = new Set(SETTINGS_AREAS.flatMap((area) => [...area.sections, ...(area.personal ?? [])]));
    expect(Object.keys(SECTION_CONFIG_KEYS).filter((section) => !placed.has(section))).toEqual([]);
  });

  it('keeps credentials write-only and server-managed values out of the forms', () => {
    const credentialRows = SETTINGS_LEAF_COVERAGE.filter((row) => row.kind === 'credential');
    expect(sorted(credentialRows.map((row) => row.pattern))).toEqual(sorted(SECRET_CONFIG_PATHS));
    // a credential is only ever a CredentialRow, never a bound field
    const boundCredentials = credentialRows.filter((row) =>
      source(row.file).includes(`bind:value={configToEdit.${row.pattern}}`),
    );
    expect(boundCredentials).toEqual([]);

    // the draft keeps server-managed values and credential flags out
    const managed = SETTINGS_LEAF_COVERAGE.filter((row) => row.kind === 'server-managed').map((row) => row.pattern);
    expect(sorted(managed)).toEqual(
      sorted([...SERVER_MANAGED_CONFIG_PATHS].filter((path) => !path.endsWith('Configured'))),
    );

    const states = SETTINGS_LEAF_COVERAGE.filter((row) => row.kind === 'credential-state');
    expect(states.filter((row) => !row.pattern.endsWith('Configured'))).toEqual([]);
  });

  it('matches the reviewed bounds, choices and types of every setting', async () => {
    // Changing a bound, an enum or a type on the server changes what a control must allow: this
    // snapshot fails until the settings pages are checked against the new contract and it is updated.
    const contract = Object.fromEntries(
      [...adminLeaves, ...[...preferenceLeaves].map(([path, schema]) => [`preferences.${path}`, schema] as const)]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, schema]) => [path, contractOf(schema)]),
    );
    await expect(JSON.stringify(contract, null, 2) + '\n').toMatchFileSnapshot('./settings-coverage.contract.snap');
  });
});

/**
 * FL-2492: the same settings in every look. The classic Settings, and Frameleaf 2.0's Everyday and Advanced views,
 * draw the same pages through the same components, so a setting can only go missing in three ways: its page is not
 * in 2.0's list, its control is drawn only in one look or view, or a style hides it. Each fails here. That every
 * page then opens, and is found by search, in both views is rendered in `SettingsHost.look2.spec.ts`.
 */
describe('settings in Frameleaf 2.0', () => {
  const everyArea = new Set<SettingsAreaId>(SETTINGS_AREAS.map(({ id }) => id));
  const listed = (view: LookView) =>
    new Set(settingsGroups(view, everyArea, true).flatMap(({ pages }) => pages.map(({ id }) => id)));
  const everyday = listed(LookView.Everyday);
  const advanced = listed(LookView.Advanced);
  const kindOf = (path: string, rows: readonly SettingsLeafCoverage[]) =>
    rows.find((row) => matches(row.pattern, path))!;
  /** Values nobody edits have no control to lose. */
  const EDITED = new Set(['control', 'credential', 'policy', 'resource-action']);
  const settings = [
    ...[...adminLeaves.keys()].map((path) => ['server', path, kindOf(path, SETTINGS_LEAF_COVERAGE)] as const),
    ...[...preferenceLeaves.keys()].map(
      (path) => ['preference', path, kindOf(path, PREFERENCE_LEAF_COVERAGE)] as const,
    ),
  ].filter(({ 2: row }) => EDITED.has(row.kind));

  it('gives every page of the classic Settings a page in 2.0, and lists every page in Advanced', () => {
    const lost = SETTINGS_AREAS.flatMap(({ id, sections, personal = [] }) =>
      [undefined, ...sections, ...personal]
        .filter((section) => !pageAt(id, section))
        .map((section) => `${id}/${section ?? ''}`),
    );
    expect(lost).toEqual([]);

    const all = SETTINGS_PAGES.map(({ id }) => id).filter((id) => id !== 'home');
    expect(all.filter((id) => !advanced.has(id))).toEqual([]);
    // Everyday is a shorter list of the same pages, never one with a page of its own.
    expect([...everyday].filter((id) => !advanced.has(id))).toEqual([]);
  });

  it('shows each kind of account the areas it has today, and no others', () => {
    // A child is a member here: the server says nothing more about them to Settings.
    const own = new Set<SettingsAreaId>(['backup', 'care', 'sharing', 'preferences', 'privacy', 'notifications']);
    for (const area of ['utilities', 'history'] as const) {
      own.add(area);
    }
    const pages = (view: LookView) =>
      settingsGroups(view, own, false).flatMap(({ pages }) => pages.map(({ id }) => id));
    expect(pages(LookView.Everyday)).toEqual(['look', 'signIn', 'notifications', 'import', 'sharing']);
    const inAdvanced: SettingsPageId[] = [
      'look',
      'signIn',
      'notifications',
      'history',
      'import',
      'care',
      'automations',
      'sharing',
    ];
    expect(pages(LookView.Advanced)).toEqual(inAdvanced);
    // Nothing a member may open is left out of their Advanced list.
    const theirs = SETTINGS_AREAS.filter(({ id }) => own.has(id)).flatMap(({ id, personal = [] }) =>
      [undefined, ...personal].map((section) => pageAt(id, section)!.id),
    );
    expect([...new Set(theirs)].filter((id) => !inAdvanced.includes(id))).toEqual([]);
  });

  it('places every setting on a page of 2.0, in both views, as reviewed', async () => {
    const lines: string[] = [];
    const lost: string[] = [];
    for (const [kind, path, row] of settings) {
      const place = settingPage(kind, path);
      const name = kind === 'server' ? path : `preferences.${path}`;
      if (!place) {
        // Set where it is used (the library's View menu, a dialog), not in Settings, in either look.
        lines.push(`${name} | in ${row.file.split('/').at(-1)} | - | -`);
        continue;
      }
      const page = pageAt(place.area, place.section);
      if (!page || !advanced.has(page.id)) {
        lost.push(name);
        continue;
      }
      const classic = `${place.area}${place.section ? `/${place.section}` : ''}`;
      lines.push(`${name} | ${classic} | ${page.id} | ${everyday.has(page.id) ? 'listed' : 'link and search'}`);
    }
    expect(lost).toEqual([]);
    // Setting | its classic page | its 2.0 page, always listed in Advanced | how Everyday reaches that page
    await expect(lines.sort().join('\n') + '\n').toMatchFileSnapshot('./settings-coverage.look2.snap');
  });

  const SETTINGS_SOURCES = [
    'src/routes/(user)/user-settings/**/*.svelte',
    'src/routes/admin/system-settings/**/*.svelte',
    'src/lib/components/frameleaf/{settings,cloud,backup,access,jobs,computers,households,frames,analytics,album-cleanup}/**/*.svelte',
    'src/lib/components/frameleaf/look2/{Settings,BackgroundWork,Tools}*.svelte',
    'src/lib/components/frameleaf/{JobsManager,LibrariesManager,MemorySettings,AccountPreferencesEditor}.svelte',
  ];

  /**
   * Every place in Settings that draws something for only one look or view, and how the other reaches what it holds.
   * Add a line only after checking that no setting is lost; a branch that is gone must leave the list too.
   */
  const REVIEWED: Record<string, string> = {
    'BackgroundWorkEveryday.svelte | !simple':
      'inside the 2.0 choices: how much runs at once and each task, which are in Advanced; the classic look has rows of its own',
    'BackgroundWorkList.svelte | !everyday': 'Advanced draws the same tasks closer together',
    'BackgroundWorkList.svelte | everyday || row.tasks.length === 0': 'Advanced lists the tasks of a feature instead',
    'ComputersSection.svelte | !look.isAdvanced':
      'Each computer stands before the finer choices; Advanced draws it after who does what (WhereWorkRuns `first`)',
    'ComputersSection.svelte | look.isV2': "2.0 follows the app's view; the page's own switch is the classic one",
    "ComputersSection.svelte | view === 'advanced' && !look.isAdvanced": 'the way back from ?view=advanced',
    "ComputersSection.svelte | view === 'everyday' || look.isAdvanced": 'Advanced draws the everyday part as well',
    "ComputersSection.svelte | view === 'everyday'":
      'the grid of who does what; Advanced draws it too, as part=both, with the rest under the same Save. In Everyday the rest opens with ?view=advanced (search, links to one setting), and "Show less" leads back',
    'FeatureSettings.svelte | shell':
      'Tools and Sidebar places every page the classic switches hide (look-layout.spec)',
    'JobsAdvancedList.svelte | !simple': 'the 2.0 page has a search of its own above the list',
    'JobsManager.svelte | !look.isV2': "2.0 follows the app's view; the page's own switch is the classic one",
    'JobsManager.svelte | look.isV2 && !selectedName': 'the 2.0 page draws the same tasks',
    "JobsManager.svelte | view === 'advanced'": 'Everyday opens it from search, with ?view=advanced',
    "JobsManager.svelte | view === 'everyday'": 'a summary of the tasks Advanced lists one by one',
    "LibraryAnalytics.svelte | !look.isV2 || notice === 'unknown' || notice === 'stale'":
      '2.0 leaves out the word "Live" alone; when the library was read stands beside it in both looks',
    'LibraryAnalytics.svelte | look.isV2 && countedLastNight(report)':
      'one sentence more, before the same date and time',
    "LockedEncryptionPage.svelte | view === 'advanced'": "a step of that page, not the app's view",
    'OvernightSchedule.svelte | !look.isV2': '2.0 links to where a step is set up from its own row',
    'OvernightSchedule.svelte | look.isV2': 'the night as a line, with the same settings below it (FL-2541)',
    'Overview.svelte | !pages && look.isV2': 'Advanced draws the checks and the drive as a picture (FL-2540)',
    'Overview.svelte | !pages': 'Everyday draws the same checks and figures in the closed group below its pages',
    'PageHeading.svelte | !look.isV2': 'the way back stands below the title',
    'PageHeading.svelte | look.isV2': 'the way back stands above the title',
    'SettingsHost.svelte | !two': 'the classic sidebar, bar, titles and way back',
    'SettingsHost.svelte | backToArea && !ownHeading && !two': 'the classic way back',
    'SettingsHost.svelte | two': 'the 2.0 sidebar and titles',
    'SettingsHost.svelte | two && !isHome && !ownHeading && (householdsPage || framesPage)': 'the 2.0 way back',
    'SettingsHost.svelte | two && !isHome && !ownHeading && goesBack && (selected || pagePlace?.area !== area)':
      'the 2.0 way back',
    'SettingsHost.svelte | two && alsoHere.length > 0': "links to pages another area's classic page lists",
    'SettingsHost.svelte | two && isHome && !isAdmin': "a member's list of pages; the classic Settings opens the first",
    'BackgroundWorkList.svelte | parts.query && !everyday ?':
      "Everyday's short list stays whole while Advanced's is searched",
    'ComputersSection.svelte | look.isAdvanced ?': 'the attribute below',
    'ComputersSection.svelte | look.isV2 ?': 'one draft for both views in 2.0, two in the classic look',
    'ComputersSection.svelte | part=everyday': 'the grid of who does what; part=both holds it too',
    "ComputersSection.svelte | part=look.isAdvanced ? 'both' : 'advanced'":
      'Advanced has the grid and the finer choices; ?view=advanced in Everyday the finer choices, as the classic Advanced',
    "ComputersSection.svelte | view === 'advanced' ?": "the classic switch's own hint",
    'FeatureSettings.svelte | shell ?': 'where the row leads',
    "JobsManager.svelte | look.isV2 && owner === 'all' ?": '2.0 reads the activity summary for its heading',
    'JobsManager.svelte | look.isV2 && spokenWords ?': 'whether spoken words are paused, from the same summary',
    "JobsManager.svelte | page.url.searchParams.has('queue') || look.isAdvanced || page.url.searchParams.get('view') === 'advanced' ?":
      'which view the page opens in',
    "JobsManager.svelte | view === 'advanced' ?": "the classic switch's own hint",
    "LockedEncryptionPage.svelte | view === 'advanced' ?": "a step of that page, not the app's view",
    'Overview.svelte | pages && !failed && (attention || !loading)':
      'the closed group that holds what Advanced lists openly',
    'OvernightSchedule.svelte | look.isV2 ?': 'the link to Background Work, listed on its own in the classic look',
    'Overview.svelte | look.isV2 && !pages ?': 'what the picture says after an item is dismissed',
    'Overview.svelte | look.isV2 ?': 'the same months, written as names in 2.0',
    'PreferencesLanding.svelte | look.isV2 ?': '"Look and Tools": Everyday is the name of a view in 2.0',
    "RenderWorkersSection.svelte | part === 'all'": 'drawn in parts by ComputersSection in every look',
    "RenderWorkersSection.svelte | part === 'all' || part === 'helpers' ?":
      'drawn in parts by ComputersSection in every look',
    "RenderWorkersSection.svelte | part === 'helpers'": 'in the closed technical group of Each computer, in every look',
    "RenderWorkersSection.svelte | part === 'history'": "at the foot of Computers' advanced part, in every look",
    "RenderWorkersSection.svelte | part === 'limits'": 'between the finer choices and Connections, in every look',
    'RotationSuggestions.svelte | look.isAdvanced': 'shows AI confidence pill only in Advanced view',
    'SettingsHost.svelte | !narrow': 'the "Viewing" choice in the open sidebar',
    'SettingsHost.svelte | two && narrow': 'the "Viewing" choice above the page, when the sidebar is icons',
    'SettingsHost.svelte | isAdmin && isAdvanced ?': 'the title of the first page',
    'SettingsHost.svelte | isHome && !isAdmin': "a member's first page has its own title",
    'SettingsHost.svelte | isHome ?': "a page's key, or its title",
    'SettingsHost.svelte | look.isV2 ?': 'the parts loaded for 2.0 alone',
    'SettingsHost.svelte | two && !isAdvanced ?': 'Everyday hands its list of pages to the Overview',
    'SettingsHost.svelte | two && !isHome && !householdsPage && !framesPage && pagePlace?.area === area && (!selectedKey || DIRECT_SECTION[area] === selectedKey) ?':
      "links to pages another area's classic page lists",
    'SettingsHost.svelte | two && !isHome ?': "the page of 2.0's list the address belongs to",
    "SettingsHost.svelte | two && selectedKey === 'computers' ?": 'scrolls to the top when ?view changes',
    'SettingsHost.svelte | two ?': 'which list marks unsaved pages',
    'SettingsNav.svelte | !small': 'icons alone while folded, each with its name as its label',
    'SettingsNav.svelte | small ?': "the fold button's label and arrow",
    'SettingsNav.svelte | canNarrow': 'only Advanced on a wide page folds',
    'SettingsNav.svelte | isAdmin && look.isAdvanced ?': 'the name of the first row',
    'QueuesSection.svelte | look.isV2 ?': 'Computers and Work, laid out by ServerWork from the same tasks (FL-2542)',
    "SectionBody.svelte | section.admin && section.key === 'computers' && look.isV2":
      'the classic Computers page is part of Computers and Work in 2.0',
    'ServerWork.svelte | !everyday':
      'the tasks one by one, the finer choices and the rules for every computer are in Advanced; Everyday links to it by search',
    'ServerWork.svelte | !everyday || computer.desktops.length === 0':
      "a Frameleaf Desktop's other connections are in Advanced",
    "ServerWork.svelte | addresses.length > 0 && destinations && (!everyday || computer.place !== 'server')":
      "this server's own address is in Advanced",
    'ServerWork.svelte | computer && !everyday': "the cloud's own connection is in Advanced",
    'ServerWork.svelte | everyday ?': 'Everyday has the picture alone, Advanced also every task',
    "ServerWork.svelte | studio.length > 0 && (!everyday || computer.place !== 'server')":
      "this server's own Studio worker is in Advanced",
    "SystemSettings.svelte | look.isV2 && (key === 'computers' || key === 'queues') ?": "the page's name in 2.0",
    'WorkPanel.svelte | !everyday && tasks.length > 0': 'the tasks one by one are in Advanced',
    "WhereWorkRuns.svelte | part !== 'advanced'": 'the grid; ComputersSection draws it in both views',
    "WhereWorkRuns.svelte | part !== 'both'": 'both parts share one Save bar at the foot',
    "WhereWorkRuns.svelte | part === 'advanced' || part === 'both'": 'the finer choices',
    "WhereWorkRuns.svelte | part === 'all'": 'nobody asks for the whole page as one any more',
    "WhereWorkRuns.svelte | part === 'both'": 'the shared Save bar',
    "YourSignInLanding.svelte | view === 'advanced' ?": "a state of Locked encryption, not the app's view",
    'SettingsPages.svelte | !look.isAdvanced': 'the link from Everyday to all settings',
  };

  /** The names a condition on the look or the view goes by in these files. */
  const LOOKS =
    /\blook\.(?!night)|\b(shell|two|simple|everyday|narrow|small|canNarrow|isHome|isAdvanced)\b(?!\.)|!pages\b|\bpages &&|\bview === '(everyday|advanced)'|\bpart [!=]== '/;

  it('draws nothing in only one look or view unless it was reviewed', () => {
    const files = SETTINGS_SOURCES.flatMap((pattern) => globSync(pattern));
    expect(files.length).toBeGreaterThan(100);
    for (const { file } of [...SETTINGS_LEAF_COVERAGE, ...PREFERENCE_LEAF_COVERAGE]) {
      if (/\/(settings|user-settings|system-settings|cloud|backup|access|jobs|computers)\//.test(file)) {
        expect(!file.endsWith('.svelte') || files.includes(file), `${file} is searched`).toBe(true);
      }
    }
    const found = new Set<string>();
    const readsLook = new Set<string>();
    for (const file of files) {
      const text = source(file);
      const name = file.split('/').at(-1)!;
      if (/\blook\.(isV2|isAdvanced|view|shell|design)\b/.test(text)) {
        readsLook.add(name);
      }
      const visit = (node: unknown) => {
        if (Array.isArray(node)) {
          for (const item of node) {
            visit(item);
          }
        } else if (node && typeof node === 'object') {
          const {
            type,
            test,
            name: attribute,
            value,
          } = node as {
            type?: string;
            name?: string;
            test?: { start: number; end: number };
            value?: true | { start: number; end: number }[] | { expression?: { start: number; end: number } };
          };
          const words = ({ start, end }: { start: number; end: number }) =>
            text.slice(start, end).replaceAll(/\s+/g, ' ');
          if ((type === 'IfBlock' || type === 'ConditionalExpression') && test && LOOKS.test(words(test))) {
            found.add(`${name} | ${words(test)}${type === 'IfBlock' ? '' : ' ?'}`);
          }
          // WhereWorkRuns draws the part it is asked for, so its own tests are on the caller's word.
          if (type === 'Attribute' && attribute === 'part' && value && value !== true) {
            const part = Array.isArray(value) ? words(value[0]) : words(value.expression!);
            if (LOOKS.test(part)) {
              found.add(`${name} | part=${part}`);
            }
          }
          for (const [key, value] of Object.entries(node)) {
            if (key !== 'parent') {
              visit(value);
            }
          }
        }
      };
      const { fragment, instance } = parse(text, { modern: true });
      visit(fragment);
      visit(instance);
    }
    expect([...found].sort()).toEqual(Object.keys(REVIEWED).sort());
    // A page that asks for the look in any other way (a variable, a class, a filter) is looked at here first.
    expect([...readsLook].sort()).toEqual([
      'Advanced.svelte',
      'ComputersSection.svelte',
      'FeatureSettings.svelte',
      'JobsManager.svelte',
      'LibraryAnalytics.svelte',
      'OvernightSchedule.svelte',
      'Overview.svelte',
      'PageHeading.svelte',
      'PreferencesLanding.svelte',
      'QueuesSection.svelte',
      'RotationSuggestions.svelte',
      'SectionBody.svelte',
      'SettingsHost.svelte',
      'SettingsNav.svelte',
      'SettingsPages.svelte',
      'SystemSettings.svelte',
      'ToolsLayout.svelte',
    ]);
  });

  /** Areas whose own first page 2.0 lists nowhere: what it says, and where 2.0 says it. */
  const UNLISTED_FIRST_PAGES: Record<string, string> = {
    utilities: 'a list of tools, each of which belongs to Import and Export or to Library Care',
    maintenance: 'whether maintenance is on: said on its row under Server and Updates (SettingsAlso.svelte)',
    trash: 'the place beside the library, not a settings page',
  };

  it('lists the first page of every area, with the status on it, unless it was reviewed', () => {
    const missing = SETTINGS_AREAS.filter(({ id }) =>
      SETTINGS_PAGES.every(({ area, section }) => area !== id || (section && section !== DIRECT_SECTION[id])),
    ).map(({ id }) => id);
    expect(missing.sort()).toEqual(Object.keys(UNLISTED_FIRST_PAGES).sort());
  });

  it('lets the sidebar scroll, and narrow, over the classic rules', () => {
    // SettingsHost's own rules are scoped to its elements or weaker than the 2.0 width.
    const css = readFileSync(resolve(process.cwd(), 'src/lib/frameleaf/look2-settings.css'), 'utf8');
    expect(css).toMatch(/&\.cc-collapsed \.cc-nav \{\s*width: 64px;/);
    const list = /\.fl2-set-nav \{([^}]*)\}/.exec(css)![1];
    expect(list).toContain('min-height: 0;');
    expect(list).toContain('overflow-y: auto;');
  });

  it('hides nothing of a settings page by its styles', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/lib/frameleaf/look2-settings.css'), 'utf8').replaceAll(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const hidden = [...css.matchAll(/([^{};]+)\{[^{}]*(?:display:\s*none|visibility:\s*hidden)/g)].map(([, selector]) =>
      selector.trim(),
    );
    // The bar that held the search and the "Viewing" choice, which have places of their own, and a line above
    // a title that leads nowhere.
    expect(hidden).toEqual(['.cc-context-bar', '.cc-overline:not(:has(button, a))']);
  });
});
