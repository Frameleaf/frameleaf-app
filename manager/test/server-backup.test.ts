import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_SETTINGS, ServerBackup, type Run } from '../src/server-backup.js';
import { inSlice, skips, sliceOf, toRead } from '../src/server-backup-worker.js';
import { Store } from '../src/store.js';

let root: string;
let store: Store;
let service: ServerBackup;
const at = (...names: string[]) => join(root, ...names);
const parts = (path: string) => path.split(sep).filter(Boolean);
const settings = () => ({ ...DEFAULT_SETTINGS, folders: [at('server', 'documents'), at('server', 'appdata')] });
const make = (target = true) =>
  new ServerBackup(store, {
    target: target ? { kind: 'folder', path: at('repository') } : null,
    inside: (path) => path === at('server') || path.startsWith(at('server') + sep),
    always: [at('server', 'recovery')],
    managerState: at('server', 'manager-state'),
    photoKeys: () => at('server', 'photos', 'frameleaf', 'identity'),
  });

/** Waits for the run in flight and returns how it ended. */
async function finished(): Promise<Run> {
  for (let tries = 0; tries < 1500; tries++) {
    if (!service.view()?.running) return service.runs(1)[0]!;
    await sleep(20);
  }
  throw new Error('The run did not finish');
}
const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'manager-server-backup-')));
  await mkdir(at('server', 'documents', 'Tax'), { recursive: true });
  await mkdir(at('server', 'documents', 'cache'));
  await mkdir(at('server', 'appdata'));
  await mkdir(at('server', 'recovery'));
  await mkdir(at('server', 'photos', 'frameleaf', 'identity', 'cloud-backup-scratch'), { recursive: true });
  await writeFile(at('server', 'photos', 'frameleaf', 'identity', 'backup-key-1.pem'), 'the photo library key');
  await writeFile(at('server', 'photos', 'frameleaf', 'identity', 'cloud-backup-scratch', 'big.tmp'), 'rebuilt');
  await writeFile(at('server', 'photos', 'holiday.jpg'), 'a photo');
  await writeFile(at('server', 'documents', 'Tax', 'Return 2025.xlsx'), 'the numbers '.repeat(4000));
  await writeFile(at('server', 'documents', 'notes.txt'), 'remember the milk');
  await writeFile(at('server', 'documents', 'draft.tmp'), 'throwaway');
  await writeFile(at('server', 'documents', 'cache', 'thumb.bin'), 'rebuilt by the app');
  await writeFile(at('server', 'appdata', 'settings.json'), '{"theme":"dark"}');
  await writeFile(at('server', 'recovery', 'point'), 'database recovery point');
  store = new Store(at('state'));
  service = make();
});
after(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

test('patterns leave out files and folders by name', () => {
  const skip = skips(['*.tmp', 'cache/', '.Trash-*/']);
  assert.equal(skip('draft.tmp', false), true);
  assert.equal(skip('draft.tmp.txt', false), false);
  assert.equal(skip('cache', true), true);
  assert.equal(skip('cache', false), false);
  assert.equal(skip('.Trash-1000', true), true);
  assert.equal(skip('a+b(1).tmp', false), true);
});

test('Server Backup stays hidden until this Manager has somewhere to back up to', () => {
  assert.equal(make(false).view(), null);
  assert.equal(service.view()?.state, 'off');
});

test('turning it on needs folders Manager can read, none inside another', async () => {
  await assert.rejects(service.turnOn({ ...settings(), folders: [] }), refused('server_backup_no_folders'));
  await assert.rejects(service.turnOn({ ...settings(), folders: ['/etc'] }), refused('server_backup_folder_outside'));
  await assert.rejects(
    service.turnOn({ ...settings(), folders: [at('server', 'documents'), at('server', 'documents', 'Tax')] }),
    refused('server_backup_folders_overlap'),
  );
  await assert.rejects(service.turnOn({ ...settings(), folders: [at('server')] }), refused('server_backup_folders_overlap'));
  await assert.rejects(service.backUp(), refused('server_backup_off'));
  await service.turnOn(settings());
  assert.equal(service.view()?.state, 'on');
  assert.equal((await readFile(at('state', 'server-backup.key'), 'utf8')).length, 64);
});

test('a backup protects the chosen folders and Manager’s recovery points, and stores no names', async () => {
  await service.backUp();
  await assert.rejects(service.backUp(), refused('server_backup_busy'));
  const run = await finished();
  assert.equal(run.state, 'done');
  assert.ok(run.outcome?.kind === 'backup');
  // Return, notes, settings and the recovery point; the .tmp file and the cache folder are left out.
  // Also Manager's settings copy and the photo library's key (not its scratch space).
  assert.equal(run.outcome.files, 6);
  assert.equal(run.outcome.problems, 0);

  const view = service.view()!;
  assert.equal(view.snapshots.length, 1);
  assert.equal(view.last?.state, 'done');
  assert.equal(view.last?.problems, 0);
  assert.deepEqual(view.folders.map((folder) => [folder.kind, folder.files]), [['manager', 1], ['manager', 1], ['manager', 1], ['folder', 2], ['folder', 1]]);

  const stored = (await readdir(at('repository'), { recursive: true })).join('\n');
  assert.doesNotMatch(stored, /Return|notes|documents|settings/);
});

test('a second backup of unchanged folders stores nothing new', async () => {
  await service.backUp();
  const run = await finished();
  assert.ok(run.outcome?.kind === 'backup');
  // Only Manager's own settings copy changed (it records each run); none of the folders is stored again.
  assert.ok(run.outcome.storedBytes < 16 * 1024, String(run.outcome.storedBytes));
  assert.equal(service.view()!.snapshots.length, 2);
});

test('a backup can be browsed by folder, and a file put back where it was or somewhere else', async () => {
  const snapshot = service.view()!.snapshots[0]!.key;
  const documents = parts(at('server', 'documents'));
  const listed = await service.browse({ snapshot, path: documents });
  assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.type]), [['Tax', 'folder'], ['notes.txt', 'file']]);
  await assert.rejects(service.browse({ snapshot, path: ['nowhere'] }), refused('server_backup_no_such_folder'));

  // Somewhere else: the original is untouched.
  await mkdir(at('server', 'restored'));
  await service.restore({ snapshot, items: [[...documents, 'Tax']], into: at('server', 'restored') });
  assert.equal((await finished()).state, 'done');
  assert.equal(await readFile(at('server', 'restored', 'Tax', 'Return 2025.xlsx'), 'utf8'), 'the numbers '.repeat(4000));

  // Back where it was: the newer file in the way is kept under another name.
  await writeFile(at('server', 'documents', 'notes.txt'), 'newer words');
  await service.restore({ snapshot, items: [[...documents, 'notes.txt']], into: null });
  const run = await finished();
  assert.ok(run.outcome?.kind === 'restore');
  assert.equal(run.outcome.movedAside, 1);
  assert.equal(await readFile(at('server', 'documents', 'notes.txt'), 'utf8'), 'remember the milk');
  const kept = (await readdir(at('server', 'documents'))).find((name) => name.startsWith('notes.txt.before-restore-'));
  assert.equal(await readFile(at('server', 'documents', kept!), 'utf8'), 'newer words');

  await assert.rejects(service.restore({ snapshot, items: [[...documents, 'notes.txt']], into: '/etc' }), refused('server_backup_folder_outside'));
  await assert.rejects(service.restore({ snapshot, items: [['etc', 'passwd']], into: null }), refused('server_backup_folder_outside'));
});

test('a backup records what it protected, for a server that replaces this one', async () => {
  const snapshot = service.view()!.snapshots[0]!.key;
  const { folders } = await service.contents({ snapshot });
  assert.deepEqual(folders!.map((folder) => [folder.path, folder.kind, folder.role, folder.reachable]).sort(), [
    [at('server', 'appdata'), 'folder', undefined, true],
    [at('server', 'documents'), 'folder', undefined, true],
    [at('server', 'manager-state'), 'manager', 'manager', true],
    [at('server', 'photos', 'frameleaf', 'identity'), 'manager', 'photo-key', true],
    [at('server', 'recovery'), 'manager', 'recovery', true],
  ]);
  // Manager's own settings went in as a consistent copy of its database, and the photo library's keys without their scratch space.
  const keys = parts(at('server', 'photos', 'frameleaf', 'identity'));
  assert.deepEqual((await service.browse({ snapshot, path: keys })).entries.map((entry) => entry.name), ['backup-key-1.pem']);
  const state = (await service.browse({ snapshot, path: parts(at('server', 'manager-state')) })).entries;
  assert.deepEqual(state.map((entry) => entry.name), ['manager.sqlite']);
  assert.ok(state[0]!.bytes > 0);
  assert.ok(folders!.every((folder) => folder.files > 0 && folder.bytes > 0));
  // The record is not something to restore, so the browser does not show it.
  const top = await service.browse({ snapshot, path: [] });
  assert.ok(!top.entries.some((entry) => entry.name.startsWith('.frameleaf')));
});

test('choosing the whole photo library protects its keys there, not twice; a folder inside Manager’s own is refused', async () => {
  const keys = at('server', 'photos', 'frameleaf', 'identity');
  await assert.rejects(Promise.resolve().then(() => service.setSettings({ ...settings(), folders: [keys] })), refused('server_backup_folders_overlap'));
  service.setSettings({ ...settings(), folders: [...settings().folders, at('server', 'photos')] });
  const view = service.view()!;
  assert.ok(!view.folders.some((folder: { path: string }) => folder.path === keys));
  assert.ok(view.folders.some((folder: { path: string; kind: string }) => folder.path === at('server', 'photos') && folder.kind === 'folder'));
  service.setSettings(settings());
  assert.ok(service.view()!.folders.some((folder: { path: string }) => folder.path === keys));
});

test('a replacement Manager picks up the old one’s backup settings from the restored copy, and only those', async () => {
  // The copy every backup took of this Manager's database stands in for one a whole-server restore brought back.
  service.setSettings({ ...settings(), schedule: { time: '03:30', stop: null }, folders: [...settings().folders, at('server', 'gone')] });
  await mkdir(at('server', 'gone'));
  await service.backUp();
  await finished();
  await rm(at('server', 'gone'), { recursive: true });
  // This Manager has backed up: the copy is its own, and nothing is offered.
  assert.equal(service.restoredSettings(), null);

  const fresh = new Store(at('fresh-state'));
  const replacement = new ServerBackup(fresh, {
    target: { kind: 'folder', path: at('repository') },
    inside: (path) => path === at('server') || path.startsWith(at('server') + sep),
    always: [at('server', 'recovery')],
    managerState: at('server', 'manager-state'),
  });
  fresh.set('administrator', { name: 'new owner' });
  const offered = replacement.restoredSettings()!;
  assert.equal(offered.settings.schedule.time, '03:30');
  assert.deepEqual(offered.folders.find((folder) => folder.path === at('server', 'gone'))?.reachable, false);
  const { skipped } = await replacement.applyRestoredSettings();
  assert.deepEqual(skipped, [at('server', 'gone')]);
  const view = replacement.view()!;
  assert.deepEqual([view.state, view.settings.schedule.time, view.settings.folders], ['on', '03:30', settings().folders]);
  // Nothing else of the old Manager came across.
  assert.deepEqual(fresh.get('administrator'), { name: 'new owner' });
  fresh.close();
  service.setSettings(settings());
});

test('the schedule keeps the owner’s time zone, not the container’s', async () => {
  const zoned = new ServerBackup(new Store(at('zoned-state')), {
    target: { kind: 'folder', path: at('zoned-repository') },
    inside: (path) => path === at('server') || path.startsWith(at('server') + sep),
    always: [],
  });
  await zoned.turnOn({ ...settings(), schedule: { time: '02:00', stop: null }, timeZone: 'Asia/Tokyo' });
  // 02:00 in Tokyo (UTC+9, no daylight time) is 17:00 UTC the day before. 02:00 UTC is 11:00 there: nothing starts.
  await zoned.tick(new Date('2026-11-17T16:00:00Z'));
  await zoned.tick(new Date('2026-11-18T02:00:00Z'));
  assert.equal(zoned.view()!.running, null);
  assert.equal(zoned.view(new Date('2026-11-18T03:00:00Z'))!.next, Date.parse('2026-11-18T17:00:00Z'));
  await zoned.tick(new Date('2026-11-18T17:00:00Z'));
  assert.equal(zoned.view()!.running?.trigger, 'schedule');
  zoned.stop();
  await assert.rejects(Promise.resolve().then(() => zoned.setSettings({ ...settings(), timeZone: 'Not/AZone' })));
});

test('a scheduled minute the timer skipped still starts that day’s backup', async () => {
  const skipped = new ServerBackup(new Store(at('skipped-state')), {
    target: { kind: 'folder', path: at('skipped-repository') },
    inside: (path) => path === at('server') || path.startsWith(at('server') + sep),
    always: [],
  });
  await skipped.turnOn({ ...settings(), schedule: { time: '02:00', stop: null } });
  await skipped.tick(new Date(2026, 10, 19, 1, 59, 59));
  assert.equal(skipped.view()!.running, null);
  await skipped.tick(new Date(2026, 10, 19, 2, 1, 0));
  assert.equal(skipped.view()!.running?.trigger, 'schedule');
  skipped.stop();
});

test('a backup missed while Manager was not running is caught up when it starts, inside its window', async () => {
  const late = (name: string) =>
    new ServerBackup(new Store(at(`${name}-state`)), {
      target: { kind: 'folder', path: at(`${name}-repository`) },
      inside: (path) => path === at('server') || path.startsWith(at('server') + sep),
      always: [],
    });
  const caught = late('caught');
  await caught.turnOn({ ...settings(), schedule: { time: '02:00', stop: '06:00' } });
  await caught.tick(new Date(2026, 10, 19, 5, 0, 0));
  assert.equal(caught.view()!.running?.trigger, 'schedule');
  caught.stop();
  // After the window closed, the next day's run is the next one.
  const closed = late('closed');
  await closed.turnOn({ ...settings(), schedule: { time: '02:00', stop: '06:00' } });
  await closed.tick(new Date(2026, 10, 19, 7, 0, 0));
  assert.equal(closed.view()!.running, null);
  // Only when Manager starts: a running Manager that passed the time already decided.
  await closed.tick(new Date(2026, 10, 19, 7, 1, 0));
  assert.equal(closed.view()!.running, null);
});

test('the schedule starts one backup a day at its time', async () => {
  const two = new Date(2026, 10, 18, 2, 0, 30);
  await service.tick(new Date(2026, 10, 18, 1, 59, 0));
  assert.equal(service.view()!.running, null);
  await service.tick(two);
  assert.equal(service.view()!.running?.trigger, 'schedule');
  assert.equal((await finished()).state, 'done');
  await service.tick(two);
  assert.equal(service.view()!.running, null);
  assert.equal(new Date(service.view(two)!.next!).getDate(), 19);
});

test('a run cut short by a restart is recorded as stopped, and turning off keeps what is stored', async () => {
  store.db.prepare('INSERT INTO server_backup_runs (value) VALUES (?)').run(
    JSON.stringify({ kind: 'backup', trigger: 'you', state: 'running', startedAt: 1, finishedAt: null, progress: null, outcome: null, error: null }),
  );
  service = make();
  assert.deepEqual([service.runs(1)[0]!.state, service.runs(1)[0]!.error], ['stopped', 'manager_restarted']);
  service.turnOff();
  assert.equal(service.view()!.state, 'off');
  assert.equal(service.view()!.snapshots.length, 4);
});

// FL-2028: the check of what is stored.
/** A server of its own with one backup made, so what a test breaks stays with it. */
async function checkable(name: string, extra: Partial<typeof DEFAULT_SETTINGS> = {}) {
  const documents = at('server', name);
  await mkdir(documents, { recursive: true });
  await writeFile(join(documents, 'letter.txt'), `the ${name} letter `.repeat(5000));
  const state = new Store(at(`${name}-state`));
  const open = () =>
    new ServerBackup(state, {
      target: { kind: 'folder', path: at(`${name}-repository`) },
      inside: (path) => path.startsWith(documents),
      always: [],
    });
  const made = { backups: open(), documents, state, open, repository: at(`${name}-repository`) };
  await made.backups.turnOn({ ...DEFAULT_SETTINGS, folders: [documents], ...extra });
  await assert.rejects(made.backups.check(), refused('server_backup_nothing_stored'));
  await made.backups.backUp();
  await ended(made.backups);
  return made;
}
async function ended(backups: ServerBackup): Promise<Run> {
  for (let tries = 0; tries < 1500; tries++) {
    if (!backups.view()!.running) return backups.runs(1)[0]!;
    await sleep(20);
  }
  throw new Error('The run did not finish');
}
const packs = async (repository: string) => (await readdir(join(repository, 'p'))).map((pack) => join(repository, 'p', pack));
/** How many stored files a check at `when` reads back, leaving out those known to be damaged. */
const readBack = async (repository: string, when: Date, damaged: string[] = []) =>
  toRead((await readdir(join(repository, 'p'))).map((pack) => `p/${pack}`).filter((pack) => !damaged.includes(pack)), sliceOf(when)).size;
/** The week whose share a stored file is in. */
const weekOf = (pack: string) =>
  Array.from({ length: 52 }, (_, index) => new Date(sunday(3).getTime() + index * 7 * 86_400_000)).find((date) => inSlice(`p/${pack.split(sep).at(-1)}`, sliceOf(date)))!;
// 15 November 2026 is a Sunday.
const sunday = (hour: number, minute = 0) => new Date(2026, 10, 15, hour, minute, 0);
const monday = (hour: number, minute = 0) => new Date(2026, 10, 16, hour, minute, 0);

test('a year of weekly checks reads every stored file once', () => {
  const weeks = Array.from({ length: 52 }, (_, week) => sliceOf(new Date(sunday(3).getTime() + week * 7 * 86_400_000)));
  for (const pack of ['p/00000000ffff', 'p/ffffffff0000', 'p/0123456789ab'])
    assert.equal(weeks.filter((slice) => inSlice(pack, slice)).length, 1);
});

test('a check by hand is kept as its own result, removes nothing, and passes on sound backups', async () => {
  const { backups, repository } = await checkable('sound');
  assert.equal(backups.view()!.check, null);
  const before = (await readdir(repository, { recursive: true })).sort();
  await backups.check('you', sunday(3));
  assert.equal(backups.view()!.running?.kind, 'verify');
  await assert.rejects(backups.check(), refused('server_backup_checking'));
  const run = await ended(backups);
  assert.deepEqual([run.state, run.outcome], ['done', { kind: 'verify', snapshots: 1, missing: 0, damaged: 0, unsafe: 0, lost: 0, packsRead: await readBack(repository, sunday(3)), newest: true }]);
  assert.deepEqual((await readdir(repository, { recursive: true })).sort(), before);
  // Many backups later it is off the recent list, and still known.
  for (let index = 0; index < 25; index++) {
    const { id: _, ...value } = { ...run, kind: 'backup' as const, outcome: null };
    (backups as any).store.db.prepare('INSERT INTO server_backup_runs (value) VALUES (?)').run(JSON.stringify(value));
  }
  const view = backups.view()!;
  assert.ok(!view.runs.some((item) => item.kind === 'verify'));
  assert.deepEqual([view.check?.state, view.check?.outcome?.snapshots, view.check?.complete], ['done', 1, null]);
});

test('missing pieces are found, and the next backup stores them again', async () => {
  const { backups, repository } = await checkable('lost');
  for (const pack of await packs(repository)) await rm(pack);
  await backups.check();
  const found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.missing > 0);
  // A check that is cut short afterwards doesn't hide that.
  const { id: _, ...value } = { ...backups.runs(1)[0]!, state: 'stopped', outcome: null };
  (backups as any).store.db.prepare('INSERT INTO server_backup_runs (value) VALUES (?)').run(JSON.stringify(value));
  const { check } = backups.view()!;
  assert.deepEqual([check?.state, check?.complete?.outcome], ['stopped', found]);

  await backups.backUp();
  assert.equal((await ended(backups)).state, 'done');
  await backups.check('you', sunday(3));
  assert.deepEqual((await ended(backups)).outcome, { kind: 'verify', snapshots: 2, missing: 0, damaged: 0, unsafe: 0, lost: 0, packsRead: await readBack(repository, sunday(3)), newest: true });
});

test('damage a check could only read about is handed to the next backup, which stores those pieces again', async () => {
  const { backups, repository, state } = await checkable('worn');
  const [pack] = await packs(repository);
  const body = await readFile(pack!);
  body[5]! ^= 1;
  await writeFile(pack!, body);
  // The week whose share this file is in, and, as in Cloud, storage the check can only read: no note can be left there.
  const name = `p/${pack!.split(sep).at(-1)}`;
  const week = Array.from({ length: 52 }, (_, index) => new Date(sunday(3).getTime() + index * 7 * 86_400_000)).find((date) => inSlice(name, sliceOf(date)))!;
  await chmod(repository, 0o500);
  await backups.check('you', week);
  const found = (await ended(backups)).outcome;
  await chmod(repository, 0o700);
  assert.ok(found?.kind === 'verify' && found.unsafe > 0);
  assert.ok(!('unnoted' in found));
  assert.deepEqual(state.get<{ damaged: string[] }>('server-backup')!.damaged, [name]);
  await backups.backUp();
  const run = await ended(backups);
  assert.ok(run.outcome?.kind === 'backup' && run.outcome.storedBytes > 0);
  assert.deepEqual(state.get<{ damaged: string[] }>('server-backup')!.damaged, []);
  assert.equal((await readdir(join(repository, 'd'))).length, 1);
  await backups.check('you', week);
  assert.deepEqual((await ended(backups)).outcome, { kind: 'verify', snapshots: 2, missing: 0, damaged: 0, unsafe: 0, lost: 0, packsRead: await readBack(repository, week, [name]), newest: true });
});

test('damage a backup finds itself and can’t note down keeps the older backups, and is handed to the next one', { skip: process.getuid?.() === 0 }, async () => {
  const { backups, repository, state } = await checkable('scribble');
  for (const pack of await packs(repository)) {
    const body = await readFile(pack);
    body[20]! ^= 1;
    await writeFile(pack, body);
  }
  // Everything can be stored except a note of what is damaged.
  const notes = join(repository, 'd');
  await mkdir(notes, { recursive: true });
  await chmod(notes, 0o500);
  await backups.backUp('schedule', sunday(3));
  const first = await ended(backups);
  await chmod(notes, 0o700);
  assert.ok(first.outcome?.kind === 'backup' && first.outcome.notThinned);
  const kept = state.get<{ damaged: string[] }>('server-backup')!.damaged;
  assert.ok(kept.length > 0);

  await backups.backUp('schedule', sunday(3));
  const second = await ended(backups);
  assert.ok(second.outcome?.kind === 'backup' && !second.outcome.notThinned);
  assert.deepEqual(state.get<{ damaged: string[] }>('server-backup')!.damaged, []);
  assert.equal((await readdir(notes)).length, 1);
});

test('a damaged stored file and a damaged folder list are stored again by the next backup, which then restores', async () => {
  const { backups, documents, repository } = await checkable('both');
  await mkdir(join(documents, 'deep'));
  const photo = randomBytes(300_000);
  await writeFile(join(documents, 'deep', 'photo.bin'), photo);
  await backups.backUp();
  await ended(backups);
  const hurt = await packs(repository);
  for (const pack of hurt) {
    const body = await readFile(pack);
    // The first piece, and one in the middle: of the photo in one file, of the folder lists in another.
    for (const place of [20, Math.floor(body.length / 2)]) body[place]! ^= 1;
    await writeFile(pack, body);
  }
  for (const pack of hurt) {
    await backups.check('you', weekOf(pack));
    const found = (await ended(backups)).outcome;
    assert.ok(found?.kind === 'verify' && found.unsafe > 0 && !found.newest);
  }
  await backups.backUp();
  const made = (await ended(backups)).outcome;
  assert.ok(made?.kind === 'backup');

  const into = join(documents, 'restored');
  await mkdir(into);
  await backups.restore({ snapshot: made.snapshot, items: [parts(join(documents, 'deep')), parts(join(documents, 'letter.txt'))], into });
  assert.equal((await ended(backups)).state, 'done');
  assert.ok((await readFile(join(into, 'deep', 'photo.bin'))).equals(photo));
  assert.deepEqual(await readFile(join(into, 'letter.txt')), await readFile(join(documents, 'letter.txt')));
  // "Back up now, then check again" is true advice: the newest backup is complete now. The first one has a folder
  // list of its own, which no later backup can bring back, so that one is still reported.
  for (const pack of hurt) {
    await backups.check('you', weekOf(pack));
    const after = (await ended(backups)).outcome;
    assert.ok(after?.kind === 'verify' && after.newest && after.missing === 0);
  }
});

test('storage that can’t be read is a check that failed, never damage', { skip: process.getuid?.() === 0 }, async () => {
  const { backups, repository, state } = await checkable('unreachable');
  const stored = await packs(repository);
  for (const pack of stored) await chmod(pack, 0o000);
  await backups.check();
  const run = await ended(backups);
  for (const pack of stored) await chmod(pack, 0o600);
  assert.deepEqual([run.state, run.outcome], ['failed', null]);
  assert.deepEqual(state.get<{ damaged?: string[] }>('server-backup')!.damaged ?? [], []);
  await backups.check();
  assert.equal((await ended(backups)).state, 'done');
});

test('a check never passes while a stored backup, or all of them, is gone', async () => {
  const { backups, repository } = await checkable('vanished');
  await backups.backUp();
  await ended(backups);
  const snapshots = (await readdir(join(repository, 's'))).sort();
  await rm(join(repository, 's', snapshots[0]!));
  await backups.check();
  let found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.lost === 1 && found.snapshots === 1 && found.newest);
  await rm(join(repository, 's', snapshots[1]!));
  await backups.check();
  found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.lost === 2 && found.snapshots === 0 && !found.newest);
  await rm(join(repository, 'config'));
  await backups.check();
  found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.unopened === 'gone' && !found.newest);
});

test('a backup marked for clearing out that a check still finds is missed again when it goes', async () => {
  const { backups, repository, state } = await checkable('spared');
  await backups.backUp();
  await ended(backups);
  const saved = state.get<{ snapshots: { key: string }[] }>('server-backup')!;
  const first = saved.snapshots[0]!.key;
  // As a clearing out that failed leaves it.
  state.set('server-backup', { ...saved, removing: [first] });
  await backups.check();
  let found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.lost === 0);
  await rm(join(repository, first));
  await backups.check();
  found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.lost === 1);
});

test('a backup whose clearing out failed is missed when it goes before any check saw it', async () => {
  const { backups, repository, state } = await checkable('refused');
  const first = state.get<{ snapshots: { key: string }[] }>('server-backup')!.snapshots[0]!.key;
  await backups.backUp();
  const made = (await ended(backups)).outcome;
  assert.ok(made?.kind === 'backup');
  // The worker's own words for a run whose removal of the first backup was refused.
  await backups.backUp();
  const { child } = backups as unknown as { child: import('node:child_process').ChildProcess };
  child.emit('message', { type: 'removing', snapshot: first });
  assert.deepEqual(state.get<{ removing: string[] }>('server-backup')!.removing, [first]);
  child.emit('message', { type: 'done', outcome: { ...made, notThinned: true }, notes: { stored: [first, made.snapshot] } });
  const over = new Promise((done) => child.once('exit', done));
  child.kill('SIGKILL');
  await over;
  await rm(join(repository, first));
  await backups.check();
  const found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.lost === 1);
});

test('keeping the backups after all makes empty storage a loss again, once Cloud has agreed', async () => {
  const state = new Store(at('kept-state'));
  let agrees = false;
  const cancelPurge = async () => {
    if (!agrees) throw new Error('cloud_unreachable');
  };
  const backups = new ServerBackup(state, { target: null, cloud: { linked: true, cancelPurge } as never, inside: () => true, always: [] });
  state.set('server-backup', { on: false, settings: DEFAULT_SETTINGS, keySavedAt: null, sizes: {}, snapshots: [], scheduledOn: null, purged: true });
  const purged = () => state.get<{ purged: boolean }>('server-backup')!.purged;
  await assert.rejects(backups.keepBackups());
  assert.equal(purged(), true);
  agrees = true;
  await backups.keepBackups();
  assert.equal(purged(), false);
});

test('a check cut short counts as a finding only for damage the last complete one didn’t have', async () => {
  const { backups, state } = await checkable('later');
  await backups.check();
  const { id: _, ...value } = { ...(await ended(backups)), state: 'stopped', outcome: null };
  state.db.prepare('INSERT INTO server_backup_runs (value) VALUES (?)').run(JSON.stringify(value));
  const known = `p/${'1'.repeat(32)}`;
  const set = (change: object) => state.set('server-backup', { ...state.get<object>('server-backup')!, ...change });
  set({ damaged: [known], damagedAtCheck: [known] });
  assert.equal(backups.view()!.check?.found, false);
  set({ damaged: [known, `p/${'2'.repeat(32)}`] });
  assert.equal(backups.view()!.check?.found, true);
});

test('backups an older Manager cleared out but kept on its list are no loss', async () => {
  const { backups, state } = await checkable('upgraded');
  const { tracked: _, ...before } = state.get<{ tracked?: boolean; snapshots: { key: string; time: string }[] }>('server-backup')!;
  const real = before.snapshots;
  state.set('server-backup', { ...before, snapshots: [{ key: 's/000000000000-0123456789abcdef', time: '2026-01-01T02:00:00.000Z' }, ...real] });
  await backups.check();
  const found = (await ended(backups)).outcome;
  assert.ok(found?.kind === 'verify' && found.lost === 0 && found.newest);
  assert.deepEqual(backups.view()!.snapshots, real);
});

test('a check doesn’t pass while damage found earlier waits for a backup', async () => {
  const { backups, repository } = await checkable('waiting');
  const [pack, other] = await packs(repository);
  const body = await readFile(pack!);
  body[20]! ^= 1;
  await writeFile(pack!, body);
  await backups.check('you', weekOf(pack!));
  await ended(backups);
  // A week that reads another file says nothing new, and still doesn't pass.
  await backups.check('you', weekOf(other!));
  const waiting = (await ended(backups)).outcome;
  assert.ok(waiting?.kind === 'verify' && waiting.unsafe > 0 && !waiting.newest);
  await backups.backUp();
  await ended(backups);
  await backups.check('you', weekOf(other!));
  const mended = (await ended(backups)).outcome;
  assert.ok(mended?.kind === 'verify' && mended.unsafe === 0 && mended.newest);
});

test('the week’s check follows Sunday’s backup, once, also across a restart', async () => {
  const { backups, open } = await checkable('weekly');
  await backups.tick(sunday(1, 59));
  await backups.tick(sunday(2));
  assert.equal(backups.view()!.running?.kind, 'backup');
  // It never overlaps the backup it follows.
  await backups.tick(sunday(2, 1));
  assert.equal(backups.view()!.running?.kind, 'backup');
  await ended(backups);
  const restarted = open();
  await restarted.tick(sunday(2, 30));
  assert.deepEqual([restarted.view()!.running?.kind, restarted.view()!.running?.trigger], ['verify', 'schedule']);
  assert.equal((await ended(restarted)).state, 'done');
  await restarted.tick(sunday(2, 31));
  assert.equal(restarted.view()!.running, null);
  // Monday's backup brings no check.
  await restarted.tick(monday(2));
  assert.equal((await ended(restarted)).kind, 'backup');
  await restarted.tick(monday(2, 5));
  assert.equal(restarted.view()!.running, null);
});

test('a check keeps to the owner’s hours: one that would start after them waits for the next night', async () => {
  const { backups } = await checkable('hours', { schedule: { time: '02:00', stop: '05:00' } });
  await backups.tick(sunday(1, 59));
  await backups.tick(sunday(2));
  await ended(backups);
  await backups.tick(sunday(5));
  await backups.tick(sunday(12));
  assert.equal(backups.view()!.running, null);
  await backups.tick(monday(1, 59));
  await backups.tick(monday(2));
  assert.equal((await ended(backups)).kind, 'backup');
  await backups.tick(monday(2, 30));
  assert.equal(backups.view()!.running?.kind, 'verify');
  // And one still going when they end is stopped.
  await backups.tick(monday(4, 59));
  await backups.tick(monday(5));
  const run = await ended(backups);
  assert.equal(run.kind, 'verify');
  assert.ok(['stopped', 'done'].includes(run.state));
});

test('a check gives way to a backup that is due, and can be stopped', async () => {
  const { backups, repository } = await checkable('yields');
  const kinds = () => backups.runs(2).map((run) => [run.kind, run.state]);
  const stored = (await packs(repository)).length;
  // Due while the check is still being set up: the backup waits for that, then takes its place.
  const opening = backups.check();
  await backups.tick(monday(1, 59));
  await backups.tick(monday(2));
  await opening;
  assert.equal(backups.view()!.running?.kind, 'backup');
  assert.equal((await ended(backups)).state, 'done');
  assert.deepEqual(kinds(), [['backup', 'done'], ['verify', 'stopped']]);

  // By hand too.
  await backups.check();
  await backups.backUp();
  await ended(backups);
  assert.deepEqual(kinds(), [['backup', 'done'], ['verify', 'stopped']]);
  assert.ok((await packs(repository)).length >= stored);

  await backups.check();
  backups.stop();
  const run = await ended(backups);
  assert.deepEqual([run.kind, run.state], ['verify', 'stopped']);
  assert.equal(backups.view()!.check?.state, 'stopped');
});

test('a week’s check that can’t start says so in the history', async () => {
  const { backups, state } = await checkable('unstarted');
  state.set('server-backup', { ...state.get<object>('server-backup')!, checkOwed: 1 });
  await rm(at('unstarted-state', 'server-backup.key'));
  await backups.tick(monday(1));
  const run = backups.runs(1)[0]!;
  assert.deepEqual([run.kind, run.trigger, run.state, run.error], ['verify', 'schedule', 'failed', 'server_backup_key_missing']);
});

test('restore refuses to write into MANAGER_DATA or its stack directory even when inside approved roots', async () => {
  const snapshot = service.view()!.snapshots[0]!.key;
  const documents = parts(at('server', 'documents'));
  const managerData = at('server', 'manager-data');
  await mkdir(join(managerData, 'stack'), { recursive: true });
  const previous = process.env.MANAGER_DATA;
  process.env.MANAGER_DATA = managerData;
  try {
    await assert.rejects(
      service.restore({ snapshot, items: [[...documents, 'notes.txt']], into: managerData }),
      refused('server_backup_folder_outside'),
    );
    await assert.rejects(
      service.restore({ snapshot, items: [[...documents, 'notes.txt']], into: join(managerData, 'stack') }),
      refused('server_backup_folder_outside'),
    );
    await assert.rejects(
      service.restore({ snapshot, items: [[...parts(managerData), 'manager.sqlite']], into: null }),
      refused('server_backup_folder_outside'),
    );
    await assert.rejects(
      service.restore({ snapshot, items: [['backup', 'manager-data']], into: at('server') }),
      refused('server_backup_folder_outside'),
    );
    await assert.rejects(
      service.restore({ snapshot, items: [parts(at('server'))], into: null }),
      refused('server_backup_folder_outside'),
    );
  } finally {
    if (previous === undefined) delete process.env.MANAGER_DATA;
    else process.env.MANAGER_DATA = previous;
  }
});
