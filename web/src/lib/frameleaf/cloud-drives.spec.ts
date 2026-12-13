import { TakeoutPhase, TakeoutState } from '@frameleaf/sdk';
import {
  cloudDriveUrl,
  driveChoice,
  connectProblem,
  DRIVE_SOURCES,
  driveIdentity,
  isDriveId,
  isPlainHttp,
  LATER_SOURCES,
  needsAttention,
  rootName,
  runProblem,
  runProgress,
  runScreen,
  webdavDisplayName,
} from '$lib/frameleaf/cloud-drives';
import { driveConnection, driveRun } from '@test-data/frameleaf/cloud-drives';

describe('cloud drives (FL-1016)', () => {
  it('knows the four kinds of drive and keeps what is planned for later in one list', () => {
    expect(Object.keys(DRIVE_SOURCES)).toEqual(['webdav', 'dropbox', 'onedrive', 'google-drive']);
    expect(isDriveId('dropbox')).toBe(true);
    expect(isDriveId('fake')).toBe(false);
    expect(LATER_SOURCES.map((source) => source.id)).toEqual(['flickr', 'smugmug', 'chats']);
  });

  it('addresses one drive, its run and its step', () => {
    expect(cloudDriveUrl({ source: 'dropbox', step: 'connect' })).toBe(
      '/user-settings?area=backup&section=cloud-drive&source=dropbox&step=connect',
    );
    expect(cloudDriveUrl({ source: 'webdav', connection: 'c1', run: 'r1', albums: false })).toBe(
      '/user-settings?area=backup&section=cloud-drive&source=webdav&connection=c1&run=r1&albums=off',
    );
  });

  it('names a WebDAV connection as the server names one made by signing in, and reads both back', () => {
    const name = webdavDisplayName(true, 'taylor', 'https://cloud.example.test/remote.php');
    expect(name).toBe('Nextcloud (taylor on cloud.example.test)');
    expect(driveIdentity({ displayName: name })).toEqual({
      label: 'Nextcloud',
      account: 'taylor on cloud.example.test',
      nextcloud: true,
    });
    // A character of two halves is kept whole or left out, never cut through.
    for (const address of ['https://cloud.example.test', 'https://clouds.example.test']) {
      const cut = webdavDisplayName(true, '😀'.repeat(95), address);
      expect(() => encodeURIComponent(cut)).not.toThrow();
      expect(cut.length).toBeLessThanOrEqual(200);
    }
    const long = webdavDisplayName(true, 'x'.repeat(190), 'https://cloud.example.test');
    expect(long.length).toBeLessThanOrEqual(200);
    expect(driveIdentity({ displayName: long }).nextcloud).toBe(true);
    expect(driveIdentity({ displayName: long }).account).toMatch(/x on cloud\.example\.test$/);
    expect(driveIdentity({ displayName: 'Dropbox (taylor@example.test)' }).account).toBe('taylor@example.test');
    expect(driveIdentity({ displayName: 'My drive' })).toEqual({ label: '', account: 'My drive', nextcloud: false });
  });

  it('tells the whole drive, the photos outside any folder and chosen folders apart', () => {
    expect(driveChoice([])).toEqual({ whole: true, loose: true, folders: [] });
    expect(driveChoice(['Photos', ''])).toEqual({ whole: true, loose: true, folders: [] });
    expect(driveChoice(['.'])).toEqual({ whole: false, loose: true, folders: [] });
    expect(driveChoice(['Photos', '.'])).toEqual({ whole: false, loose: true, folders: ['Photos'] });
    expect(driveChoice(['Photos'])).toEqual({ whole: false, loose: false, folders: ['Photos'] });
  });

  it('calls a folder by the last part of its path', () => {
    expect(rootName('Photos/Italy 2023')).toBe('Italy 2023');
    expect(rootName('abc123', new Map([['abc123', 'Scans']]))).toBe('Scans');
  });

  it('puts a run on the screen its real state calls for', () => {
    expect(runScreen(driveRun({ state: TakeoutState.Scanning, phase: TakeoutPhase.Scanning }))).toBe('checking');
    expect(runScreen(driveRun())).toBe('review');
    expect(runScreen(driveRun({ state: TakeoutState.Paused, phase: TakeoutPhase.Importing }))).toBe('importing');
    expect(runScreen(driveRun({ state: TakeoutState.Completed, phase: TakeoutPhase.Completed }))).toBe('done');
    expect(runScreen(driveRun({ state: TakeoutState.Cancelled, phase: TakeoutPhase.Importing }))).toBe('stopped');
  });

  it('takes the person back to a run that is at work, waiting for them or stopped part-way', () => {
    expect(needsAttention(driveRun({ counts: { ready: 1 } }))).toBe(true);
    expect(needsAttention(driveRun({ counts: { ready: 0 } }))).toBe(false);
    expect(needsAttention(driveRun({ state: TakeoutState.Importing, phase: TakeoutPhase.Importing }))).toBe(true);
    expect(needsAttention(driveRun({ state: TakeoutState.Failed, phase: TakeoutPhase.Importing }))).toBe(true);
    expect(needsAttention(driveRun({ state: TakeoutState.Completed, phase: TakeoutPhase.Completed }))).toBe(false);
  });

  it('says why a run stopped only as far as the server does', () => {
    const failed = (errorCode: string) =>
      driveRun({ state: TakeoutState.Failed, phase: TakeoutPhase.Importing, errorCode });
    expect(runProblem(driveRun(), driveConnection())).toBeUndefined();
    expect(runProblem(failed('import_connection_sign_in_required'), driveConnection())).toBe('sign-in');
    expect(runProblem(failed('other'), driveConnection({ status: 'sign_in_required' }))).toBe('sign-in');
    expect(runProblem(failed('takeout_no_space'), driveConnection())).toBe('space');
    expect(runProblem(failed('import_connection_source_failed'), driveConnection())).toBe('source');
  });

  it('counts what is in against what the run set out to bring', () => {
    expect(runProgress(driveRun({ counts: { imported: 2000, matched: 140, items: 6930 } }))).toEqual({
      done: 2140,
      total: 6930,
    });
  });

  it('tells the connect errors the mock shows from the server’s words', () => {
    expect(connectProblem('The server refused this sign-in. Sign in again.')).toBe('refused');
    expect(connectProblem('The server could not be reached')).toBe('unreachable');
    expect(connectProblem('The server did not answer in time')).toBe('unreachable');
    expect(connectProblem('This is a private address. Allow private addresses to connect to it.')).toBe('private');
    expect(connectProblem('Something else')).toBe('other');
    expect(isPlainHttp(' http://nas.local/dav')).toBe(true);
    // The server reads this one as http too.
    expect(isPlainHttp('http:/192.168.1.2/dav')).toBe(true);
    expect(isPlainHttp('nas.local')).toBe(false);
    expect(isPlainHttp('https://cloud.example.test')).toBe(false);
  });
});
