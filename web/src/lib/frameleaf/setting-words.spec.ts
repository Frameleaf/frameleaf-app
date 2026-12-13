import { addMessages, init, t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { beforeAll, describe, expect, it } from 'vitest';
import en from '../../../../i18n/en.json';
import { describeChange, hasWords, PREFERENCE_WORDS, SERVER_WORDS, settingPage } from './setting-words';
import { PREFERENCE_LEAF_COVERAGE, SETTINGS_LEAF_COVERAGE } from './settings-coverage';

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
      }).label,
    ).toBe('Deleted photos skipped from');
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
    expect(describeChange($t(), 'server', { path: 'server.name', before: '', after: 'Home' }).before).toBe('Empty');
    expect(
      describeChange($t(), 'server', { path: 'library.scan.cronExpression', before: '0 0 * * *', after: '0 2 * * *' }),
    ).toMatchObject({ label: 'Schedule', before: 'A custom schedule', after: 'A custom schedule' });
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
    expect(settingPage('server', 'frameleafCloud.cloudBackup.enabled')?.section).toBe('cloud-backup');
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
    for (const words of [...Object.values(SERVER_WORDS), ...Object.values(PREFERENCE_WORDS)]) {
      expect(messages[words.label], words.label).toBeTypeOf('string');
      if (words.values && typeof words.values !== 'function') {
        for (const key of Object.values(words.values)) {
          expect(messages[key], key).toBeTypeOf('string');
        }
      }
    }
  });

  // The pages rebuilt in plain words so far have their own words. The numbers fall as the next
  // settings stories add their lines; a rise means a setting was added without words.
  it('counts the settings still described from their name', () => {
    const without = (kind: 'server' | 'preference', rows: typeof SETTINGS_LEAF_COVERAGE) =>
      rows.filter((row) => row.kind === 'control' && !row.pattern.includes('*') && !hasWords(kind, row.pattern)).length;
    expect({
      server: without('server', SETTINGS_LEAF_COVERAGE),
      preference: without('preference', PREFERENCE_LEAF_COVERAGE),
    }).toMatchInlineSnapshot(`
      {
        "preference": 7,
        "server": 163,
      }
    `);
  });
});
