import { addMessages, init, t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import en from '../../../../i18n/en.json';
import { formatDateTime } from './date-format';
import { describeChange, hasWords, PREFERENCE_WORDS, SERVER_WORDS, settingPage } from './setting-words';
import { areaForPersonalSection, areaForSection, backupPageFor, resolveSettingsSection } from './settings-areas';
import { PREFERENCE_LEAF_COVERAGE, SETTINGS_LEAF_COVERAGE } from './settings-coverage';
import { SETTINGS_SEARCH_WORDS } from './settings-search-words';

describe('setting words (FL-368)', () => {
  beforeAll(async () => {
    addMessages('en', en);
    await init({ fallbackLocale: 'en', initialLocale: 'en' });
  });
  const $t = () => get(t);

  it('names "Don’t upload photos I deleted in Frameleaf again" in the account history, on Phones (FL-1625)', () => {
    expect(
      describeChange($t(), 'preference', { path: 'backup.skipDeleted.enabled', before: false, after: true }),
    ).toMatchObject({
      label: 'Don’t upload photos I deleted in Frameleaf again',
      said: 'Don’t upload photos I deleted in Frameleaf again turned on',
      page: { area: 'utilities', section: 'phones' },
    });
    expect(
      describeChange($t(), 'preference', {
        path: 'backup.skipDeleted.since',
        before: null,
        after: '2026-12-10T08:00:00.000Z',
      }),
    ).toMatchObject({
      label: 'Deleted photos skipped from',
      before: 'Not set',
      after: formatDateTime('2026-12-10T08:00:00.000Z'),
    });
  });

  it('says a moment, a number of days, a size and a choice in words, never as stored (FL-2124)', () => {
    const said = (kind: 'server' | 'preference', path: string, before: unknown, after: unknown) =>
      describeChange($t(), kind, { path, before, after }).said;
    expect(said('preference', 'trash.reuploadUntil', null, '2026-12-11T23:05:42.123Z')).not.toMatch(/T23|null|Empty/);
    // a name is shown as it was typed, whatever it looks like
    expect(said('server', 'server.name', 'Home', '2026-12-11T23:05:42.123Z')).toContain('2026-12-11T23:05:42.123Z');
    expect(said('server', 'sharedLinks.defaultExpiryDays', null, 30)).toBe(
      'New links expire after, for everyone: Never → 30 days',
    );
    expect(said('server', 'user.newUserStorageQuota', 50, 200)).toMatch(/: 50 GB → 200 GB$/);
    expect(said('server', 'user.newUserStorageQuota', null, 200)).toMatch(/: No limit → 200 GB$/);
    expect(said('server', 'user.newUserStorageQuota', null, 1000)).toMatch(/: No limit → 1 TB$/);
    // "Nowhere" and "First available" are kept as `local` too, so it is not called a computer at home
    expect(said('server', 'frameleafCloud.cloudMl.routing.upscale', 'cloud', 'local')).toMatch(
      /: Frameleaf Cloud → Not set to Frameleaf Cloud$/,
    );
    expect(said('preference', 'sharedLinks.defaultExpiryDays', null, 30)).toMatch(/: This server’s default → 30 days$/);
    expect(said('server', 'newVersionCheck.channel', 'stable', 'releaseCandidate')).toMatch(
      /: Off \(recommended\) → On$/,
    );
    expect(said('server', 'ffmpeg.acceptedVideoCodecs', ['h264'], ['h264', 'hevc'])).toMatch(
      /: H\.264 → H\.264, HEVC$/,
    );
    expect(said('server', 'nightlyTasks.weeklyDay', 0, 3)).toMatch(/: Sunday → Wednesday$/);
    expect(said('preference', 'notifications.locale', 'en', 'fr')).toMatch(/: English → Français$/);
    expect(said('preference', 'display.dateFormat', 'auto', 'dmy')).toMatch(/→ 01\/11\/2026$/);
    expect(said('preference', 'duplicates.keepRules', [], ['raw', 'newest'])).not.toMatch(/raw,|newest$/);
  });

  it('has words for every choice a setting can hold (FL-2124)', () => {
    const contract: Record<string, { enum?: unknown[]; itemEnum?: unknown[] }> = JSON.parse(
      readFileSync('src/lib/frameleaf/settings-coverage.contract.snap', 'utf8'),
    );
    // Nobody sets these: the server writes them, or keeps them fixed.
    const unset = new Set([
      'ffmpeg.softwareFallback',
      'frameleafCloud.cloudMl.faces.enabled',
      'frameleafCloud.remoteAccess.customHostname.status',
    ]);
    const raw = Object.entries(contract).flatMap(([name, { enum: choices, itemEnum }]) => {
      const kind = name.startsWith('preferences.') ? 'preference' : 'server';
      const path = name.replace(/^preferences\./, '');
      const values = unset.has(path) ? [] : [...(choices ?? []), ...(itemEnum ?? []).map((item) => [item])];
      return values
        .filter((value) => describeChange($t(), kind, { path, before: null, after: value }).after === String(value))
        .map((value) => `${name}: ${String(value)}`);
    });
    expect(raw).toEqual([]);
  });

  it('says a switch as turned on or off, under the label on its page', () => {
    expect(describeChange($t(), 'preference', { path: 'ratings.enabled', before: false, after: true })).toMatchObject({
      label: 'Star ratings',
      before: 'Off',
      after: 'On',
      said: 'Star ratings turned on',
      page: { area: 'preferences', section: 'feature' },
    });
    expect(describeChange($t(), 'server', { path: 'map.enabled', before: true, after: false }).said).toBe(
      'Show photos on a map turned off',
    );
    expect(
      describeChange($t(), 'server', { path: 'nightlyTasks.reprocessUnfinished', before: false, after: true }).label,
    ).toBe("Finish anything that didn't process");
    // OPS-08: the Folder layout switch read "Enabled"
    expect(describeChange($t(), 'server', { path: 'storageTemplate.enabled', before: false, after: true }).label).toBe(
      'Sort originals into folders',
    );
  });

  it('names the retired copy-check switch as one, so turning it off never reads as a broken promise (FL-1333)', () => {
    // the server checks every copy whatever this stored value says; only Folder layout shows the promise
    const change = describeChange($t(), 'server', {
      path: 'storageTemplate.hashVerificationEnabled',
      before: true,
      after: false,
    });
    expect(change).toMatchObject({
      label: 'Old copy-check switch (no longer used)',
      said: 'Old copy-check switch (no longer used) turned off',
      page: { section: 'storage-template' },
    });
    expect(change.label).not.toBe($t()('frameleaf_folders_copy_check_title'));
    expect(change.said).not.toMatch(/hash|checksum/i);
  });

  it('says a choice in the words of its options, and a number with its unit', () => {
    expect(describeChange($t(), 'server', { path: 'logging.level', before: 'log', after: 'debug' }).said).toBe(
      'How much to record: Normal activity → Detail for finding a fault',
    );
    expect(
      // D5: decimal GB; a size saved in binary bytes before D5 reads as what it is
      describeChange($t(), 'preference', { path: 'download.archiveSize', before: 4 * 1024 ** 3, after: 10 * 1000 ** 3 })
        .said,
    ).toBe('Split big downloads into files of: 4.29 GB → 10 GB');
    expect(describeChange($t(), 'preference', { path: 'memories.duration', before: 5, after: 8 }).after).toBe(
      '8 seconds',
    );
  });

  it('never shows a secret, an empty value as nothing, or a schedule as its expression', () => {
    const password = describeChange($t(), 'server', {
      path: 'notifications.smtp.transport.password',
      before: '',
      after: 'hunter2',
    });
    expect(password).toMatchObject({ label: 'Password', before: 'Not set', after: 'Saved (never shown)' });
    expect(describeChange($t(), 'server', { path: 'server.name', before: '', after: 'Home' }).before).toBe('Not set');
    expect(
      describeChange($t(), 'server', { path: 'library.scan.cronExpression', before: '0 0 * * *', after: '0 2 * * *' }),
    ).toMatchObject({ label: 'Schedule', before: 'A custom schedule', after: 'A custom schedule' });
  });

  it('says saved searches by name, never as an object (FL-2513)', () => {
    const change = (before: unknown) =>
      describeChange($t(), 'preference', { path: 'search.savedSearches', before, after: null } as never);
    expect(change([{ id: '1', name: 'Dogs' }, { name: 'Snow' }])).toMatchObject({
      before: 'Dogs, Snow',
      after: 'Not set',
    });
    expect(change([{ id: '1' }, { id: '2' }]).before).toBe('2 items');
  });

  it('says the server time zone, the welcome format and the email look in their own words (FL-426)', () => {
    expect(
      describeChange($t(), 'server', { path: 'server.timeZone', before: '', after: 'America/Edmonton' }).said,
    ).toBe('Time zone: Same as this computer → America/Edmonton');
    expect(
      describeChange($t(), 'server', { path: 'server.loginPageMessageFormat', before: 'plain', after: 'html' }).said,
    ).toBe('Welcome message is: Plain text → Web formatting');
    expect(
      describeChange($t(), 'server', { path: 'templates.email.showBranding', before: true, after: false }).said,
    ).toBe('Show the Frameleaf name and logo turned off');
    expect(
      describeChange($t(), 'server', { path: 'templates.email.invitationFirstLine', before: '', after: 'Hi' }).before,
    ).toBe('Standard wording');
  });

  it('names the page a setting lives on, with moved settings on their new page', () => {
    expect(settingPage('server', 'newVersionCheck.enabled')).toEqual({ area: 'server', section: 'version-check' });
    expect(settingPage('server', 'server.publicUsers')).toEqual({ area: 'users', section: 'accounts' });
    expect(settingPage('server', 'server.userVisibility')).toEqual({ area: 'users', section: 'accounts' });
    expect(settingPage('server', 'server.accountRequests')).toEqual({ area: 'users', section: 'accounts' });
    expect(settingPage('preference', 'emailNotifications.albumInvite')).toEqual({
      area: 'notifications',
      section: 'email-preferences',
    });
  });

  it('says Deleted items, Storage and Sign in with Frameleaf in their own words, on their own pages', () => {
    expect(describeChange($t(), 'server', { path: 'trash.days', before: 30, after: 60 })).toMatchObject({
      said: 'Keep deleted photos for: 30 days → 60 days',
      page: { area: 'storage', section: 'trash' },
    });
    expect(describeChange($t(), 'server', { path: 'user.deleteDelay', before: 7, after: 14 }).said).toBe(
      'Keep a deleted account for: 7 days → 14 days',
    );
    expect(describeChange($t(), 'server', { path: 'storageWarning.percent', before: 90, after: 80 }).said).toBe(
      'Warn me when the disk is nearly full: 90% → 80%',
    );
    expect(
      describeChange($t(), 'server', { path: 'frameleafCloud.signIn.showOnLocalLogin', before: false, after: true }),
    ).toMatchObject({
      said: 'Offer it at home too turned on',
      page: { area: 'security', section: 'frameleaf-signin' },
    });
  });

  it('files each Frameleaf Cloud group and Space for new people under the page that shows it', () => {
    expect(settingPage('server', 'frameleafCloud.remoteAccess.publicUrl')).toEqual({
      area: 'cloud',
      section: 'cloud-remote',
    });
    expect(settingPage('server', 'frameleafCloud.cloudBackup.enabled')).toEqual({ area: 'backups', section: 'cloud' });
    expect(settingPage('server', 'frameleafCloud.cloudMl.enabled')?.section).toBe('cloud-processing');
    for (const path of [
      'user.newUserStorageQuota',
      'oauth.defaultStorageQuota',
      'frameleafCloud.signIn.invitedStorageQuota',
    ]) {
      expect(settingPage('server', path), path).toEqual({ area: 'users', section: 'accounts' });
    }
  });

  it('has a string for every label and option in the table', () => {
    const messages = en as Record<string, unknown>;
    // A dotted key ("admin.oauth_auto_register") names a nested message, as svelte-i18n reads it.
    const message = (key: string) => {
      if (Object.hasOwn(messages, key)) {
        return messages[key];
      }
      let at: unknown = messages;
      for (const part of key.split('.')) {
        at = (at as Record<string, unknown> | undefined)?.[part];
      }
      return at;
    };
    for (const words of [...Object.values(SERVER_WORDS), ...Object.values(PREFERENCE_WORDS)]) {
      expect(message(words.label), words.label).toBeTypeOf('string');
      if (words.values && typeof words.values !== 'function') {
        for (const key of Object.values(words.values)) {
          expect(messages[key], key).toBeTypeOf('string');
        }
      }
    }
  });

  // The pages rebuilt in plain words so far have their own words. The numbers fall as the next
  // settings stories add their lines; a rise means a setting was added without words.
  it('names the sign-in settings in the review as their page does, never by key (FL-2298)', () => {
    const label = (path: string) => describeChange($t(), 'server', { path, before: '', after: 'x' }).label;
    expect(label('oauth.issuerUrl')).toBe(en.frameleaf_signin_issuer_url);
    expect(label('oauth.endSessionEndpoint')).toBe(en.frameleaf_signin_end_session);
    expect(label('oauth.accountManagementUrl')).toBe(en.admin.oauth_account_management_url);
    expect(label('oauth.clientId')).toBe(en.frameleaf_signin_client_id_label);
    expect(describeChange($t(), 'server', { path: 'oauth.enabled', before: false, after: true }).label).toBe(
      en.frameleaf_signin_provider,
    );
  });

  it('counts the settings still described from their name', () => {
    const without = (kind: 'server' | 'preference', rows: typeof SETTINGS_LEAF_COVERAGE) =>
      rows.filter((row) => row.kind === 'control' && !row.pattern.includes('*') && !hasWords(kind, row.pattern)).length;
    expect({
      server: without('server', SETTINGS_LEAF_COVERAGE),
      preference: without('preference', PREFERENCE_LEAF_COVERAGE),
    }).toMatchInlineSnapshot(`
      {
        "preference": 6,
        "server": 128,
      }
    `);
  });
});

/**
 * FL-2124: "Open this setting" opens the page that holds the control. Which page draws which file is
 * read from the source (each page's component and everything it imports), and which file holds each
 * control from the coverage table, so a setting that moves without its link fails here.
 */
describe('the page each Change history entry opens (FL-2124)', () => {
  const FRAMELEAF = 'src/lib/components/frameleaf';
  const ROUTES = 'src/routes/(user)/user-settings';
  const read = (file: string) => readFileSync(file, 'utf8');
  const resolveImport = (from: string, specifier: string) => {
    const base = specifier.startsWith('$lib/')
      ? resolve('src/lib', specifier.slice(5))
      : specifier.startsWith('$routes/')
        ? resolve('src/routes', specifier.slice(8))
        : specifier.startsWith('.')
          ? resolve(dirname(from), specifier)
          : undefined;
    return base
      ? [base, `${base}.ts`, `${base}/index.ts`].find((file) => /\.(ts|svelte)$/.test(file) && existsSync(file))
      : undefined;
  };
  /** The file of every page, by `<area>/<section>`, or `<area>/` for an area's landing page. */
  const pageFiles = () => {
    const files = new Map<string, string[]>();
    const add = (page: string, from: string, specifier: string) => {
      const file = resolveImport(from, specifier);
      expect(file, `${page}: ${specifier}`).toBeDefined();
      files.set(page, [...(files.get(page) ?? []), file!]);
    };
    const system = `${ROUTES}/SystemSettings.svelte`;
    const loaders = new Map(
      [...read(system).matchAll(/const ((?:load|import)\w+) = \(\) =>\s*import\('([^']+)'\)/g)].map((match) => [
        match[1],
        match[2],
      ]),
    );
    for (const [, loader, key] of read(system).matchAll(/load: ((?:load|import)\w+),[\S\s]*?key: '([^']+)'/g)) {
      add(`${areaForSection(key)}/${key}`, system, loaders.get(loader)!);
    }
    for (const list of [`${ROUTES}/UserSettingsList.svelte`, `${ROUTES}/sections/SectionBody.svelte`]) {
      for (const [, key, specifier] of read(list).matchAll(/^\s+'?([\w-]+)'?: \(\) =>\s*import\('([^']+)'\)/gm)) {
        // "cloud-processing" is a page in both: the server's is in SectionBody, the account's in the list
        const [personal, server] = [areaForPersonalSection(key), areaForSection(key)];
        const area = list.endsWith('SectionBody.svelte') ? (server ?? personal) : (personal ?? server);
        add(`${area}/${key}`, list, specifier);
      }
    }
    const host = `${FRAMELEAF}/settings/SettingsHost.svelte`;
    for (const [, area, specifier] of read(host).matchAll(/(\w+): \(\) => import\('([^']+Landing\.svelte)'\)/g)) {
      add(`${area}/`, host, specifier);
    }
    add('backups/schedule', host, `$lib/components/frameleaf/backup/BackupSchedule.svelte`);
    add('backups/local', host, `$lib/components/frameleaf/backup/BackupLocalPage.svelte`);
    add('backups/cloud', host, `$lib/components/frameleaf/cloud/CloudBackupSection.svelte`);
    add('processing/computers', `${ROUTES}/sections/SectionBody.svelte`, './ComputersSection.svelte');
    add('utilities/phones', host, `$lib/components/frameleaf/settings/utilities/Phones.svelte`);
    return files;
  };
  const drawnBy = (roots: string[]) => {
    const seen = new Set<string>();
    const queue = [...roots];
    for (let file = queue.pop(); file; file = queue.pop()) {
      if (seen.has(file)) {
        continue;
      }
      seen.add(file);
      for (const [, specifier] of read(file).matchAll(/(?:from|import\()\s*'([^']+)'/g)) {
        const next = resolveImport(file, specifier);
        if (next) {
          queue.push(next);
        }
      }
    }
    return seen;
  };

  // FL-2110: choosing a search result opens the page at the setting, which takes that name on the page.
  it('draws every setting Settings search names', () => {
    const files = pageFiles();
    const missing: string[] = [];
    for (const [key, list] of Object.entries(SETTINGS_SEARCH_WORDS)) {
      const section = key.split('/').at(-1)!;
      const backups: Record<string, string> = {
        backup: 'backups/schedule',
        backups: 'backups/local',
        'cloud-backup': 'backups/cloud',
      };
      // A few pages are drawn by the list of sections itself, with no loader of their own.
      const addresses = key.includes('/')
        ? [key]
        : (backups[section] ??
          [areaForSection(section), areaForPersonalSection(section)].map((area) => `${area}/${section}`));
      const pages = [addresses].flat().flatMap((address) => files.get(address) ?? []);
      // An area's own first page, which Settings opens without a section.
      const first: Record<string, string> = {
        'overview/': 'overview/Overview.svelte',
        'storage/': 'storage/StorageLanding.svelte',
      };
      if (key.endsWith('/')) {
        expect(first[key], key).toBeDefined();
        pages.push(resolve(`src/lib/components/frameleaf/settings/${first[key]}`));
      }
      const roots = pages.length > 0 ? pages : [resolve(`${ROUTES}/UserSettingsList.svelte`)];
      const source = [...drawnBy(roots)]
        .filter((file) => !file.endsWith('-words.ts'))
        .map((file) => read(file))
        .join('\n');
      for (const { name } of list) {
        // written out, or its last word filled in: `frameleaf_prefs_tools_${tool.id}`
        const drawn = name && (source.includes(`'${name}'`) || source.includes(`\`${name.replace(/[^_]+$/, '')}\${`));
        if (name && !drawn) {
          missing.push(`${key}: ${name}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('is the page that holds the setting, for every setting', () => {
    const drawn = new Map([...pageFiles()].map(([page, files]) => [page, drawnBy(files)]));
    const wrong: string[] = [];
    const none: string[] = [];
    for (const [kind, rows] of [
      ['server', SETTINGS_LEAF_COVERAGE],
      ['preference', PREFERENCE_LEAF_COVERAGE],
    ] as const) {
      for (const row of rows) {
        if (!['control', 'credential', 'resource-action'].includes(row.kind)) {
          continue;
        }
        const page = settingPage(kind, row.pattern);
        if (!page) {
          none.push(`${kind}: ${row.pattern}`);
          continue;
        }
        const key = `${page.area}/${page.section ?? ''}`;
        // the address opens that page, not the area's first one
        const opens =
          page.area === 'backups'
            ? backupPageFor('backups', undefined, { section: page.section })
            : page.area === 'utilities'
              ? page.section
              : resolveSettingsSection(page.area, { section: page.section });
        if (opens !== page.section || !drawn.get(key)?.has(resolve(row.file))) {
          wrong.push(`${kind}: ${row.pattern} opens ${page.area}/${page.section ?? ''} but is in ${row.file}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    // Choices made over the photos or on a person's page in Users: there is no settings page to open.
    expect(none).toMatchInlineSnapshot(`
      [
        "preference: cast.adminDisabled",
        "preference: memories.autoMovies",
        "preference: albums.cleanupBannerDismissed",
        "preference: albums.pinned",
        "preference: albums.pinnedCustomOrder",
        "preference: purchase.hideBuyButtonUntil",
        "preference: autoStack.ask",
        "preference: libraryView.archived",
        "preference: libraryView.badges",
        "preference: libraryView.browseNames",
        "preference: libraryView.browseTime",
        "preference: libraryView.cover",
        "preference: libraryView.crop",
        "preference: libraryView.favorites",
        "preference: libraryView.groupBy",
        "preference: libraryView.highlights",
        "preference: libraryView.partnerPhotos",
        "preference: libraryView.quickFilterButtons",
        "preference: libraryView.ratings",
        "preference: libraryView.scrubber",
        "preference: libraryView.stacksTogether",
        "preference: libraryView.timelineNames",
        "preference: libraryView.timelineTime",
        "preference: libraryView.workTime",
        "preference: look.design",
        "preference: look.view",
        "preference: look.used",
        "preference: savedSearches",
      ]
    `);
  });
});
