// Server Backup: Manager's second job. It keeps an encrypted copy of chosen folders, runs on a schedule,
// and restores a file, a folder or everything. The work happens in a separate process
// (server-backup-worker.ts); this file owns the settings, the history and what the screens show.
import { DEFAULT_RETENTION, Repository, dirStore, escrowPassphraseProblem, find, listFolder, parseRecoveryCode, unwrapBucketKey, wrapBucketKey, type KeyEscrowBlob, readFile as readStored, recoveryCode, s3Store, type RetentionPolicy } from '@frameleaf/backup-core';
import { fork, type ChildProcess } from 'node:child_process';
import { hkdfSync, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CloudError } from './cloud-link.js';
import { Refusal } from './contracts.js';
import { realTargetSync, sameFiles } from './folders.js';
import { reasonOf, type CloudBackup, type Session } from './server-backup-cloud.js';
import { RECORD, sliceOf, type Job, type Message, type Outcome, type Progress, type Reply, type Role, type Target } from './server-backup-worker.js';
import type { Store } from './store.js';

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const Settings = z
  .object({
    folders: z.array(z.string().min(1).max(4096)).max(64),
    exclusions: z.array(z.string().min(1).max(200).regex(/^[^/\0]+\/?$/)).max(100),
    schedule: z.object({ time: Time, stop: Time.nullable() }).strict(),
    /**
     * The owner's time zone, sent by their browser. NAS containers usually have none, so without it "02:00"
     * would be 02:00 UTC. Missing in settings saved before it existed: the container's own time is used.
     */
    timeZone: z
      .string()
      .max(64)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      })
      .optional(),
    /** Megabits per second, or null for no limit. Applies once backups go to Frameleaf Cloud. */
    limitMbps: z.number().positive().max(10_000).nullable(),
    retention: z
      .object({ keepLast: z.number().int().min(1).max(100), keepDays: z.number().int().min(0).max(3650), keepMonthly: z.number().int().min(0).max(120) })
      .strict(),
  })
  .strict();
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = {
  folders: [],
  exclusions: ['*.tmp', 'cache/', 'Cache/', '.Trash-*/', 'node_modules/'],
  schedule: { time: '02:00', stop: null },
  limitMbps: null,
  retention: DEFAULT_RETENTION satisfies RetentionPolicy,
};

type RunKind = Job['kind'];
export interface Run {
  id: number;
  kind: RunKind;
  trigger: 'you' | 'schedule';
  state: 'running' | 'done' | 'failed' | 'stopped';
  startedAt: number;
  finishedAt: number | null;
  progress: Progress | null;
  outcome: Outcome | null;
  error: string | null;
}

interface Saved {
  on: boolean;
  settings: Settings;
  keySavedAt: number | null;
  sizes: Record<string, { files: number; bytes: number }>;
  snapshots: { key: string; time: string }[];
  /** The day (local, YYYY-MM-DD) the schedule last started a run, so it starts one a day. */
  scheduledOn: string | null;
  /** How many more nights the week's check may be started. Set by Sunday's scheduled backup, cleared when a check finishes. */
  checkOwed?: number;
  /** The `scheduledOn` the week's check was last started after, so it is tried once a night. */
  checkTriedAfter?: string | null;
  /** Stored files a check found damaged. The next backup notes them in storage and stores their pieces again. */
  damaged?: string[];
  /** `damaged` as the last check that got to the end left it: anything else there was found by a later one. */
  damagedAtCheck?: string[];
  /** `snapshots` is known to match storage. Before this was kept, backups cleared out stayed on the list. */
  tracked?: boolean;
  /** Backups the last check did not find. They leave the list once a newer backup is stored. */
  lost?: string[];
  /** Backups being cleared out. A run cut short may have removed them without saying so. */
  removing?: string[];
  /** Cloud was asked to delete everything stored, so storage found empty later is no loss. */
  purged?: boolean;
  /** Runs up to this one checked storage this Manager has since disconnected from. */
  checksAfter?: number;
}

const KEY = 'server-backup';
/** The longest gap between schedule checks that still counts as Manager having been running: covers a daylight-saving jump. */
const TICK_CATCH_UP = 2 * 3_600_000;
/** How long a check gets to end when a backup or restore needs its place. It only reads, so ending it hard loses nothing. */
const CHECK_YIELD = 10_000;
/** A week's check that is stopped or cut short is tried again after the next nights' backups, this many times in all. */
const CHECK_TRIES = 3;
/** A moment as the owner's wall clock shows it, in their time zone (or the container's when there is none). */
function wall(date: Date, timeZone?: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    clock: `${parts.hour}:${parts.minute}`,
    sunday: parts.weekday === 'Sun',
    /** The same wall-clock reading as if it were UTC: the difference to `date` is the zone's offset. */
    asUtc: Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute)),
  };
}
/**
 * Where a server's backups sit in its Cloud storage. It follows from the recovery key alone, so a
 * replacement server that is given the key finds them without being told anything else. It says nothing about the key.
 */
export function vaultOf(rootKey: string): string {
  const bytes = Buffer.from(hkdfSync('sha256', Buffer.from(rootKey, 'hex'), Buffer.alloc(0), 'frameleaf-server-backup vault', 16));
  // Shaped as a version 8 UUID (RFC 9562: a vendor's own scheme), which is what Cloud takes as a vault id.
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const within = (folder: string, other: string) => folder === other || folder.startsWith(other.endsWith(sep) ? other : other + sep);

export class ServerBackup {
  private child: ChildProcess | null = null;
  private current: Run | null = null;
  private stopping = false;
  /** True while a run is being set up with Cloud, before its worker exists. */
  private starting = false;
  /** A check being set up, so a backup that comes due meanwhile waits for it and then takes its place. */
  private opening: Promise<unknown> | null = null;
  /** Why Manager itself ended the run in flight, when it did. */
  private cause: string | null = null;
  private repository: Repository | null = null;
  /** For the speed shown while a backup runs. */
  private pace: { at: number; bytes: number; perSecond: number } | null = null;
  /** When the schedule was last checked, so a minute the timer skipped is not a day without a backup. */
  private lastTick: number | null = null;

  constructor(
    private store: Store,
    private options: {
      /** A folder to keep backups in, for tests and pre-release. When set, it is used and Cloud is not. */
      target: Target | null;
      /** This Manager's link to Frameleaf Cloud, where backups go. With neither, Server Backup stays hidden. */
      cloud?: CloudBackup | null;
      /** Whether Manager may read and restore this path: inside the folders mapped into it. */
      inside: (path: string) => boolean;
      /** Protected whatever the owner chooses: Manager's own recovery points. */
      always: string[] | (() => string[]);
      /** Where a copy of Manager's own settings database is written before each backup, so it is always protected. */
      managerState?: string | null | (() => string | null);
      /** The photo server's key folder (`<photo library>/frameleaf/identity`), when there is a photo server. */
      photoKeys?: () => string | null;
    },
  ) {
    store.db.exec('CREATE TABLE IF NOT EXISTS server_backup_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)');
    // A run cut short by a restart lost nothing it had stored; the next run carries on from there.
    for (const run of this.runs(50).filter((item) => item.state === 'running')) {
      this.saveRun({ ...run, state: 'stopped', finishedAt: Date.now(), error: 'manager_restarted' });
    }
  }

  private saved(): Saved {
    return this.store.get<Saved>(KEY) ?? { on: false, settings: DEFAULT_SETTINGS, keySavedAt: null, sizes: {}, snapshots: [], scheduledOn: null };
  }
  private save(change: Partial<Saved>) {
    this.store.set(KEY, { ...this.saved(), ...change });
  }

  runs(limit = 20): Run[] {
    const rows = this.store.db.prepare('SELECT id, value FROM server_backup_runs ORDER BY id DESC LIMIT ?').all(limit) as { id: number; value: string }[];
    return rows.map((row) => ({ ...(JSON.parse(row.value) as Omit<Run, 'id'>), id: row.id }));
  }
  private saveRun(run: Run) {
    const { id, ...value } = run;
    this.store.db.prepare('UPDATE server_backup_runs SET value=? WHERE id=?').run(JSON.stringify(value), id);
  }

  private keyFile() {
    return join(this.store.directory, 'server-backup.key');
  }
  /** The key that opens this server's backups. Made here once and kept only here. */
  private async rootKey(create: boolean): Promise<string> {
    const existing = await readFile(this.keyFile(), 'utf8').catch(() => null);
    if (existing) return existing.trim();
    if (!create) throw new Refusal('server_backup_key_missing');
    const key = randomBytes(32).toString('hex');
    await writeFile(this.keyFile(), key, { mode: 0o600, flag: 'wx' });
    await chmod(this.keyFile(), 0o600);
    return key;
  }

  private available() {
    if (!this.options.target && !this.options.cloud) throw new Refusal('server_backup_unavailable');
  }
  /** Where a run reads and writes, and what it holds in Cloud while it goes (nothing, for a folder). */
  private async place(kind: 'backup' | 'restore', rootKey: string, onLost?: () => void): Promise<{ target: Target; session: Session | null }> {
    this.available();
    if (this.options.target) return { target: this.options.target, session: null };
    const cloud = this.options.cloud!;
    if (!cloud.linked) throw new Refusal('server_backup_cloud_not_linked');
    const session = await cloud.begin(kind, vaultOf(rootKey), onLost);
    return { target: { kind: 'cloud', ...session.place, limitMbps: this.saved().settings.limitMbps }, session };
  }

  private alwaysPaths(): string[] {
    return typeof this.options.always === 'function' ? this.options.always() : this.options.always;
  }

  private managerStatePath(): string | null {
    const value = typeof this.options.managerState === 'function' ? this.options.managerState() : this.options.managerState;
    return value ?? null;
  }

  private insideApproved(folder: string): boolean {
    const normalized = resolve(folder);
    if (!this.options.inside(normalized)) return false;
    const real = realTargetSync(normalized);
    if (real !== normalized && !sameFiles(normalized, real) && !this.options.inside(real)) return false;
    return true;
  }

  /**
   * What every backup protects whatever the owner chooses. One that sits inside a chosen folder (the photo
   * library's keys, once the owner adds the whole library) is protected there already and is not added again.
   */
  private included(chosen: string[]): { path: string; role: Role }[] {
    const keys = this.options.photoKeys?.() ?? null;
    const managerState = this.managerStatePath();
    return [
      ...this.alwaysPaths().map((path) => ({ path, role: 'recovery' as const })),
      ...(managerState ? [{ path: managerState, role: 'manager' as const }] : []),
      ...(keys && this.insideApproved(keys) && existsSync(keys) ? [{ path: resolve(keys), role: 'photo-key' as const }] : []),
    ].filter((item) => item.role !== 'photo-key' || !chosen.some((folder) => within(item.path, folder)));
  }

  /** Every folder must be one Manager can read, and none may sit inside another: that would store files twice. */
  private checked(settings: Settings): Settings {
    const folders = [...new Set(settings.folders.map((folder) => resolve(folder)))];
    const realFolders = folders.map((folder) => realTargetSync(folder));
    const includedItems = this.included([]).map((item) => ({
      ...item,
      resolved: resolve(item.path),
      real: realTargetSync(item.path),
    }));
    const dataReal = process.env.MANAGER_DATA ? realTargetSync(process.env.MANAGER_DATA) : null;
    for (let i = 0; i < folders.length; i++) {
      const folder = folders[i];
      const real = realFolders[i];
      if (!this.insideApproved(folder)) throw new Refusal('server_backup_folder_outside', 409, folder);
      if (dataReal && (within(real, dataReal) || within(dataReal, real)))
        throw new Refusal('server_backup_folders_overlap', 409, folder);
      // Only the photo library's keys may sit inside a chosen folder (the library itself); they are then not added twice.
      const own = includedItems.filter(
        (item) =>
          within(folder, item.resolved) ||
          within(real, item.real) ||
          (item.role !== 'photo-key' && (within(item.resolved, folder) || within(item.real, real))),
      );
      const overlapsOther = folders.some(
        (other, j) =>
          j !== i &&
          (within(folder, other) || within(other, folder) || within(real, realFolders[j]) || within(realFolders[j], real)),
      );
      if (overlapsOther || own.length > 0) throw new Refusal('server_backup_folders_overlap', 409, folder);
    }
    return { ...settings, folders };
  }

  async turnOn(input: unknown) {
    this.available();
    const settings = this.checked(Settings.parse(input));
    if (settings.folders.length === 0) throw new Refusal('server_backup_no_folders');
    await this.rootKey(true);
    this.save({ on: true, settings });
  }
  setSettings(input: unknown) {
    this.save({ settings: this.checked(Settings.parse(input)) });
  }
  /** Shown during set-up, until the owner confirms it is saved. After that Manager asks for the password first. */
  async firstKey() {
    if (this.saved().keySavedAt !== null) throw new Refusal('server_backup_key_already_saved');
    this.available();
    return ServerBackup.shown(await this.rootKey(true));
  }
  async key() {
    return ServerBackup.shown(await this.rootKey(false));
  }
  /** The key as the owner sees and writes it down: the same `FLRK-` code the photo app's recovery kit uses. */
  private static shown(key: string) {
    return { code: recoveryCode(Buffer.from(key, 'hex')) };
  }
  /**
   * On a server that replaces another: the recovery key saved from the old one, so its backups open here.
   * Only before this Manager has a key of its own; a key in use is never swapped.
   */
  async adoptKey(input: unknown) {
    const text = z.string().max(200).parse(input);
    const bare = text.replaceAll(/\s/g, '');
    const key = /^[0-9a-f]{64}$/i.test(bare) ? bare.toLowerCase() : parseRecoveryCode(text)?.toString('hex');
    if (!key) throw new Refusal('server_backup_key_wrong');
    this.available();
    const existing = (await readFile(this.keyFile(), 'utf8').catch(() => null))?.trim();
    // This Manager's own key, back for its own older backups (after disconnecting and connecting again).
    if (existing === key) {
      this.repository = null;
      this.save({ keySavedAt: this.saved().keySavedAt ?? Date.now() });
      await this.refreshSnapshots();
      return;
    }
    if (existing) throw new Refusal('server_backup_key_exists');
    // Kept only once it has opened the backups it is for: a wrong key would otherwise be this server's key for good.
    // Nothing stored under this key's vault, or a store it does not open: either way it is not the key.
    const repository = await this.open(key).catch((error) => {
      if (error instanceof CloudError || (error instanceof Refusal && error.code !== 'server_backup_nothing_stored')) throw error;
      throw new Refusal('server_backup_key_wrong');
    });
    await writeFile(this.keyFile(), key, { mode: 0o600, flag: 'wx' });
    await chmod(this.keyFile(), 0o600);
    this.repository = repository;
    this.save({ keySavedAt: Date.now() });
    await this.refreshSnapshots();
  }
  confirmKeySaved() {
    this.save({ keySavedAt: Date.now() });
  }
  /** Backups stop. What is stored stays where it is and stays restorable. */
  turnOff() {
    if (this.child) throw this.busy();
    this.save({ on: false });
  }
  private busy() {
    return new Refusal(this.opening || this.current?.kind === 'verify' ? 'server_backup_checking' : 'server_backup_busy');
  }
  /**
   * Asks Frameleaf Cloud to delete everything stored for this server. Backups stop at once; what is stored stays
   * restorable through Cloud's 30-day hold, and the owner can keep it until then.
   */
  async deleteBackups() {
    if (this.child || this.starting) throw this.busy();
    if (!this.options.cloud?.linked) throw new Refusal('server_backup_cloud_not_linked');
    // Holds off any run, by hand or on schedule, while Cloud is asked; released if Cloud can't be reached.
    this.starting = true;
    try {
      const purge = await this.options.cloud.requestPurge();
      this.save({ on: false, purged: true });
      return purge;
    } finally {
      this.starting = false;
    }
  }
  /** The owner keeps the backups after all. Storage found empty from here on is a loss again. */
  async keepBackups() {
    if (!this.options.cloud?.linked) throw new Refusal('server_backup_cloud_not_linked');
    await this.options.cloud.cancelPurge();
    this.save({ purged: false });
  }

  /**
   * Keeps a copy of the recovery key in Frameleaf Cloud, locked with a passphrase here first: Cloud can't open it.
   * Off by default; the owner chooses it.
   */
  async keepKeyCopy(passphrase: string) {
    if (!this.options.cloud?.linked) throw new Refusal('server_backup_cloud_not_linked');
    if (escrowPassphraseProblem(passphrase)) throw new Refusal('server_backup_passphrase_short');
    await this.options.cloud.putKeyCopy(await wrapBucketKey(Buffer.from(await this.rootKey(false), 'hex'), passphrase));
  }
  async dropKeyCopy() {
    if (!this.options.cloud?.linked) throw new Refusal('server_backup_cloud_not_linked');
    await this.options.cloud.dropKeyCopy();
  }
  /** On a server that took another's backups over: the key from that server's locked copy, opened with its passphrase. */
  async adoptKeyCopy(passphrase: string) {
    if (!this.options.cloud?.linked) throw new Refusal('server_backup_cloud_not_linked');
    const blob = (await this.options.cloud.keyCopy()) as KeyEscrowBlob | null;
    if (!blob) throw new Refusal('server_backup_no_key_copy');
    const key = await unwrapBucketKey(blob, passphrase).catch(() => {
      throw new Refusal('server_backup_passphrase_wrong');
    });
    await this.adoptKey(key.toString('hex'));
  }

  /** Disconnects from Frameleaf Cloud: backups stop, and what this Manager knew of the stored ones is forgotten. The key stays. */
  async disconnect() {
    if (this.child || this.starting) throw this.busy();
    if (!this.options.cloud?.linked) throw new Refusal('server_backup_cloud_not_linked');
    // Holds off any run, by hand or on schedule, while Cloud is asked; released if Cloud can't be reached.
    this.starting = true;
    try {
      await this.options.cloud.unlink();
      this.repository = null;
      this.save({ on: false, snapshots: [], sizes: {}, damaged: [], damagedAtCheck: [], lost: [], removing: [], purged: false, checkOwed: 0, checksAfter: this.runs(1)[0]?.id ?? 0 });
    } finally {
      this.starting = false;
    }
  }

  private async launch(
    kind: RunKind,
    trigger: Run['trigger'],
    rootKey: string,
    work: (target: Target, session: Session | null) => Job,
    prepare?: () => Promise<void>,
  ): Promise<Run> {
    if (kind !== 'verify') await this.opening?.catch(() => undefined);
    // A check never holds up a backup or a restore: it ends, and the next one starts over.
    const yielding = kind !== 'verify' && this.current?.kind === 'verify';
    if ((this.child && !yielding) || this.starting) throw this.busy();
    this.starting = true;
    let session: Session | null = null;
    let settledRegistered = false;
    try {
      if (yielding) await this.endCheck();
      if (prepare) await prepare();
      // Cloud's lease is lost: stop at once, without the tidy ending a stop by hand gets.
      const placed = await this.place(kind === 'backup' ? 'backup' : 'restore', rootKey, () => {
        this.cause = 'cloud_lease_lost';
        this.child?.kill('SIGKILL');
      });
      session = placed.session;
      const job = work(placed.target, session);
      const value: Omit<Run, 'id'> = { kind, trigger, state: 'running', startedAt: Date.now(), finishedAt: null, progress: null, outcome: null, error: null };
      const { lastInsertRowid } = this.store.db.prepare('INSERT INTO server_backup_runs (value) VALUES (?)').run(JSON.stringify(value));
      const run: Run = { ...value, id: Number(lastInsertRowid) };
      // Built: the worker sits beside this file as JavaScript. Under tsx (tests) it is still TypeScript.
      const self = fileURLToPath(import.meta.url);
      const worker = self.replace(/server-backup\.(ts|js)$/, 'server-backup-worker.$1');
      const child = fork(worker, { execArgv: self.endsWith('.ts') ? ['--import', 'tsx'] : [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      this.child = child;
      this.current = run;
      this.stopping = false;
      this.cause = null;
      this.pace = null;
      let saved = 0;
      const settle = (change: Partial<Run>) => {
        if (this.current !== run) return;
        Object.assign(run, change, { finishedAt: Date.now() });
        this.saveRun(run);
        this.child = null;
        this.current = null;
        this.repository = null;
        const done = run.outcome?.kind === 'backup' ? run.outcome : null;
        void session?.end(
          kind === 'backup'
            ? { startedAt: run.startedAt, state: run.state === 'running' ? 'failed' : run.state, bytes: done?.storedBytes ?? 0, files: done?.files ?? 0, problems: done?.problems ?? 0, snapshot: done?.snapshot ?? null, error: run.error }
            : undefined,
        );
      };
      settledRegistered = true;
      const failure = (message: string): Partial<Run> =>
        this.cause ? { state: 'failed', error: this.cause } : this.stopping || message === 'stopped' ? { state: 'stopped' } : { state: 'failed', error: message };
      child.on('message', (message: Message) => {
        if (message.type === 'progress') {
          const now = Date.now();
          if (this.pace && now > this.pace.at) {
            const perSecond = ((message.progress.bytes - this.pace.bytes) / (now - this.pace.at)) * 1000;
            this.pace = { at: now, bytes: message.progress.bytes, perSecond: this.pace.perSecond ? this.pace.perSecond * 0.7 + perSecond * 0.3 : perSecond };
          } else this.pace ??= { at: now, bytes: message.progress.bytes, perSecond: 0 };
          run.progress = message.progress;
          // The page reads progress from memory; the journal only needs it now and then.
          if (now - saved > 5000) {
            saved = now;
            this.saveRun(run);
          }
        } else if (message.type === 'done') {
          if (message.outcome.kind === 'backup') {
            const { snapshot, time, sizes } = message.outcome;
            const { noted = [], removed = [], stored = [], fresh } = message.notes;
            const { snapshots, damaged = [], lost = [], removing = [], purged } = this.saved();
            const gone = new Set([...removed, ...lost, snapshot]);
            const known = fresh && purged ? [] : snapshots.filter(({ key }) => !gone.has(key));
            this.save({
              sizes,
              snapshots: [...known, { key: snapshot, time }],
              damaged: damaged.filter((pack) => !noted.includes(pack)),
              lost: [],
              tracked: this.saved().tracked || known.length === 0,
              removing: removing.filter((key) => !stored.includes(key) && known.some((item) => item.key === key)),
              purged: false,
            });
          } else if (message.outcome.kind === 'verify') {
            const { lost = [], stored } = message.notes;
            const { snapshots, damaged = [], removing = [] } = this.saved();
            this.save({
              checkOwed: 0,
              lost,
              damagedAtCheck: damaged,
              // One still stored was not cleared out after all, so it is missed again if it goes.
              ...(stored
                ? { tracked: true, snapshots: snapshots.filter(({ key }) => stored.includes(key) || lost.includes(key)), removing: removing.filter((key) => !stored.includes(key)) }
                : {}),
            });
          }
          settle({ state: 'done', outcome: message.outcome });
        } else if (message.type === 'damaged') {
          this.save({ damaged: [...new Set([...(this.saved().damaged ?? []), message.pack])] });
        } else if (message.type === 'removing') {
          this.save({ removing: [...new Set([...(this.saved().removing ?? []), message.snapshot])] });
        } else if (message.type === 'ask') {
          const { id, ask } = message;
          const reply = (answer: Omit<Reply, 'type' | 'id'>) => child.connected && child.send({ type: 'answer', id, ...answer } satisfies Reply);
          // Only a run on Cloud storage asks, and it always has a session.
          (ask.what === 'credentials' ? session!.credentials(ask.operation, ask.renew) : session!.record(ask.stored)).then(
            (value) => reply({ value }),
            (error: unknown) => reply({ error: ask.what === 'record' ? 'cloud_record_failed' : reasonOf(error) }),
          );
        } else settle(failure(message.message));
      });
      child.on('exit', () => settle(failure('worker_exited')));
      // A worker that could not start never exits, and an 'error' nobody listens for would end Manager mid-operation.
      child.on('error', () => {
        if (this.current !== run) return;
        settle(failure('worker_exited'));
        child.kill('SIGKILL');
      });
      child.send(job);
      return run;
    } catch (error) {
      if (session && !settledRegistered) {
        void session.end(
          kind === 'backup'
            ? { startedAt: Date.now(), state: 'failed', bytes: 0, files: 0, problems: 0, snapshot: null, error: 'worker_start_failed' }
            : undefined,
        );
      }
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async backUp(trigger: Run['trigger'] = 'you', now = new Date()): Promise<Run> {
    const saved = this.saved();
    if (!saved.on) throw new Refusal('server_backup_off');
    // ponytail: thinning old backups rides along once a week (Sunday's run); give it its own schedule if owners ask.
    const rootKey = await this.rootKey(false);
    const included = this.included(saved.settings.folders);
    return this.launch(
      'backup',
      trigger,
      rootKey,
      (target, session) => ({
        kind: 'backup',
        target,
        rootKey,
        folders: [...included.map((item) => item.path), ...saved.settings.folders],
        roles: Object.fromEntries(included.map((item) => [item.path, item.role])),
        exclusions: saved.settings.exclusions,
        retention: saved.settings.retention,
        prune: trigger === 'schedule' && wall(now, saved.settings.timeZone).sunday,
        ...(session?.sequence ? { sequence: session.sequence } : {}),
        // Read now: a check that has just given way may have found more.
        damaged: this.saved().damaged,
      }),
      () => this.saveManagerState(),
    );
  }

  /** Looks for anything missing or damaged in what is stored. It removes nothing, and gives way to a backup or a restore. */
  async check(trigger: Run['trigger'] = 'you', now = new Date()): Promise<Run> {
    const saved = this.saved();
    if (!saved.on) throw new Refusal('server_backup_off');
    if (saved.snapshots.length === 0) throw new Refusal('server_backup_nothing_stored');
    if (this.child || this.starting || this.opening) throw this.busy();
    const work = this.rootKey(false).then((rootKey) =>
      this.launch('verify', trigger, rootKey, (target, session) => {
        const { snapshots, damaged = [], removing = [], tracked } = this.saved();
        const known = snapshots.map(({ key }) => key).filter((key) => !removing.includes(key)).sort();
        // A list from before it was kept in step may name backups cleared out long ago: only the newest is sure to be stored.
        const expected = new Set(tracked ? known : known.slice(-1));
        // FL-1770: and the newest in Cloud's signed history, as when backups are opened.
        if (session?.newest && target.kind === 'cloud') expected.add(session.newest.objectKey.replace(target.prefix, ''));
        return { kind: 'verify', target, rootKey, slice: sliceOf(now), expected: [...expected], damaged };
      }),
    );
    this.opening = work;
    try {
      return await work;
    } finally {
      this.opening = null;
    }
  }
  private async endCheck() {
    const child = this.child;
    if (!child) return;
    const ended = new Promise<void>((done) => child.once('exit', () => done()));
    this.stop();
    const hard = setTimeout(() => child.kill('SIGKILL'), CHECK_YIELD);
    await ended;
    clearTimeout(hard);
  }

  /**
   * The old server's Server Backup settings, from the copy of Manager's database a whole-server restore
   * brought back. Offered only on a Manager that has not backed up yet: on any other, that file is its own.
   * Only what is safe to carry over is read: the backup settings and the automatic-updates choice.
   */
  restoredSettings() {
    const managerState = this.managerStatePath();
    const file = managerState && join(managerState, 'manager.sqlite');
    if (!file || !existsSync(file) || this.runs(100).some((run) => run.kind === 'backup')) return null;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const read = (key: string) => {
        const row = db!.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined;
        return row ? JSON.parse(row.value) : null;
      };
      const settings = Settings.safeParse((read(KEY) as Saved | null)?.settings);
      if (!settings.success) return null;
      const folders = settings.data.folders.map((path) => ({ path, reachable: this.insideApproved(path) && existsSync(path) }));
      return { settings: settings.data, folders, autoUpdate: typeof read('auto-update') === 'boolean' ? (read('auto-update') as boolean) : null };
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }
  /** Uses them: the folders this Manager can reach, the same schedule and keeping, and backups turned back on. */
  async applyRestoredSettings() {
    const restored = this.restoredSettings();
    if (!restored) throw new Refusal('server_backup_nothing_restored');
    const folders = restored.folders.filter((folder) => folder.reachable).map((folder) => folder.path);
    if (folders.length === 0) throw new Refusal('server_backup_no_folders');
    await this.turnOn({ ...restored.settings, folders });
    if (restored.autoUpdate !== null) this.store.set('auto-update', restored.autoUpdate);
    return { skipped: restored.folders.filter((folder) => !folder.reachable).map((folder) => folder.path) };
  }

  /** A consistent copy of Manager's settings database, written beside it and moved into place whole. */
  private async saveManagerState() {
    const folder = this.managerStatePath();
    if (!folder) return;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const copy = join(folder, 'manager.sqlite.part');
    await rm(copy, { force: true });
    this.store.db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    await chmod(copy, 0o600);
    await rename(copy, join(folder, 'manager.sqlite'));
  }

  async restore(input: unknown): Promise<Run> {
    const { snapshot, items, into } = z
      .object({
        snapshot: z.string().regex(/^s\/\d{12}-[0-9a-f]{16,64}$/),
        items: z.array(z.array(z.string().min(1).max(255).regex(/^[^/\0]+$/)).min(1).max(256)).min(1).max(500),
        into: z.string().min(1).max(4096).nullable(),
      })
      .strict()
      .parse(input);
    const forbidden = [
      process.env.MANAGER_DATA ? realTargetSync(process.env.MANAGER_DATA) : null,
      realTargetSync(this.store.directory),
    ].filter((dir): dir is string => !!dir);
    for (const item of items) {
      const place = into === null ? sep + item.join(sep) : resolve(into);
      if (item.includes('..') || item.includes('.') || !this.insideApproved(place)) throw new Refusal('server_backup_folder_outside', 409, place);
      const realPlace = realTargetSync(place);
      const target = into === null ? place : join(place, item.at(-1)!);
      const realTarget = realTargetSync(target);
      if (
        forbidden.some(
          (dir) =>
            within(realPlace, dir) ||
            within(realTarget, dir) ||
            within(dir, realTarget),
        )
      )
        throw new Refusal('server_backup_folder_outside', 409, place);
    }
    const rootKey = await this.rootKey(false);
    return this.launch('restore', 'you', rootKey, (target) => ({ kind: 'restore', target, rootKey, snapshot, items, into: into === null ? null : resolve(into), damaged: this.saved().damaged }));
  }

  stop() {
    if (!this.child) return;
    this.stopping = true;
    this.child.kill('SIGTERM');
  }

  /** Called every minute. Starts the day's backup at its time, and stops a scheduled one when its window closes. */
  async tick(now = new Date()): Promise<void> {
    const saved = this.saved();
    const previous = this.lastTick;
    this.lastTick = now.getTime();
    if (!saved.on || (!this.options.target && !this.options.cloud?.linked)) return;
    const { time, stop } = saved.settings.schedule;
    const here = wall(now, saved.settings.timeZone);
    // The timer drifts past whole minutes and daylight saving skips an hour: a time passed since the last tick counts.
    const gap = previous === null ? 0 : now.getTime() - previous;
    const before = gap > 0 && gap <= TICK_CATCH_UP ? wall(new Date(previous!), saved.settings.timeZone) : null;
    const reached = (at: string) =>
      here.clock === at ||
      (!!before && (before.day === here.day ? before.clock < at && at <= here.clock : at > before.clock || at <= here.clock));
    if (this.current?.trigger === 'schedule' && this.current.kind !== 'restore' && stop && reached(stop)) return this.stop();
    // FL-1770: Manager was not running at the time (a restart, an update, the server off): the first look after it
    // starts catches up today's backup, while its window is still open.
    const missed = previous === null && here.clock > time && (!stop || stop < time || here.clock < stop);
    if ((this.child && this.current?.kind !== 'verify') || !(reached(time) || missed)) return this.weeklyCheck(saved, here.clock, now);
    // A time passed just before midnight belongs to the day it was passed on.
    const day = before && before.day !== here.day && time > before.clock ? before.day : here.day;
    if (saved.scheduledOn === day) return this.weeklyCheck(saved, here.clock, now);
    // ponytail: the week's check and its thinning both hang on Sunday's scheduled backup; a server that is always off
    // on Sundays gets neither. Count from the last one instead if owners run into that.
    this.save({ scheduledOn: day, ...(here.sunday ? { checkOwed: CHECK_TRIES } : {}) });
    // A backup that could not even start is still part of the history, with its reason.
    await this.backUp('schedule', now).catch((error) => this.notStarted('backup', now, error));
  }
  private notStarted(kind: RunKind, now: Date, error: unknown) {
    const value: Omit<Run, 'id'> = { kind, trigger: 'schedule', state: 'failed', startedAt: now.getTime(), finishedAt: Date.now(), progress: null, outcome: null, error: reasonOf(error) };
    this.store.db.prepare('INSERT INTO server_backup_runs (value) VALUES (?)').run(JSON.stringify(value));
  }
  /**
   * The week's check, once Sunday's scheduled backup has ended. Outside the owner's hours it waits for the next
   * night's. One that is stopped, cut short or gives way to a backup is tried again after the next night's backup.
   */
  private async weeklyCheck({ checkOwed, checkTriedAfter, scheduledOn, snapshots, settings }: Saved, clock: string, now: Date): Promise<void> {
    if (!checkOwed || checkTriedAfter === scheduledOn || this.child || this.starting || this.opening || snapshots.length === 0) return;
    const { time, stop } = settings.schedule;
    if (stop && !(time < stop ? clock >= time && clock < stop : clock >= time || clock < stop)) return;
    this.save({ checkOwed: checkOwed - 1, checkTriedAfter: scheduledOn });
    await this.check('schedule', now).catch((error) => this.notStarted('verify', now, error));
  }
  /** The newest check that ended, and the newest that got to the end: a stopped one must not hide what that one found. */
  private lastChecks() {
    const { checksAfter: after = 0, damaged = [], damagedAtCheck = [] } = this.saved();
    const newest = (states: string) => {
      const row = this.store.db.prepare(`SELECT value FROM server_backup_runs WHERE id > ? AND json_extract(value, '$.kind')='verify' AND json_extract(value, '$.state') IN (${states}) ORDER BY id DESC LIMIT 1`).get(after) as { value: string } | undefined;
      if (!row) return null;
      const { state, finishedAt, outcome, error } = JSON.parse(row.value) as Run;
      return { state, at: finishedAt, outcome: outcome?.kind === 'verify' ? outcome : null, error };
    };
    const last = newest("'done','failed','stopped'");
    // New damage found by one that ended early, until a backup has stored those pieces again.
    return last && { ...last, complete: last.state === 'done' ? null : newest("'done'"), found: last.state !== 'done' && damaged.some((pack) => !damagedAtCheck.includes(pack)) };
  }

  private async opened(): Promise<Repository> {
    this.repository ??= await this.open(await this.rootKey(false));
    return this.repository;
  }
  /** Opens what `rootKey` protects, where this Manager keeps backups. */
  private async open(rootKey: string): Promise<Repository> {
    const { target, session } = await this.place('restore', rootKey);
    const store =
      target.kind === 'folder'
        ? dirStore(target.path)
        : s3Store({ endpoint: target.endpoint, region: target.region, bucket: target.bucket, prefix: target.prefix, credentials: (renew) => session!.credentials('restore', renew) });
    if ((await store.list('config')).length === 0) throw new Refusal('server_backup_nothing_stored');
    const repository = await Repository.open(store, { rootKey: Buffer.from(rootKey, 'hex') });
    // FL-1770: the newest backup in Cloud's signed history must still be stored. Retention never removes the
    // newest, so a missing one was dropped, and an older backup would be shown and restored as the latest.
    const newest = session?.newest;
    if (newest && target.kind === 'cloud' && !(await repository.listSnapshots()).some(({ key }) => target.prefix + key === newest.objectKey))
      throw new Refusal('server_backup_cloud_history_changed', 409);
    await repository.loadIndex(this.saved().damaged);
    return repository;
  }
  private async refreshSnapshots() {
    const repository = await this.opened();
    const snapshots: Saved['snapshots'] = [];
    for (const { key } of await repository.listSnapshots()) snapshots.push({ key, time: (await repository.readSnapshot(key)).time });
    this.save({ snapshots, tracked: true });
  }

  /**
   * What one backup protected, as it recorded itself: the folders, whose they are and their sizes. This is
   * what a replacement server offers back. Null for a backup from before backups kept this record.
   */
  async contents(input: unknown) {
    const { snapshot } = z.object({ snapshot: z.string().regex(/^s\/\d{12}-[0-9a-f]{16,64}$/) }).strict().parse(input);
    const repository = await this.opened();
    const entry = await find(repository, await repository.readSnapshot(snapshot), RECORD).catch(() => null);
    if (!entry || entry.type !== 'file' || entry.size > 1024 * 1024) return { folders: null };
    const parts: Buffer[] = [];
    for await (const part of readStored(repository, entry)) parts.push(part);
    const record = z
      .object({ folders: z.array(z.object({ path: z.string().min(1).max(4096), kind: z.enum(['manager', 'folder']), role: z.enum(['recovery', 'manager', 'photo-key']).optional(), files: z.number().int().nonnegative(), bytes: z.number().nonnegative() })).max(100) })
      .safeParse(JSON.parse(Buffer.concat(parts).toString('utf8')));
    // What the old server wrote decides nothing here: a folder is only offered back where this Manager may write.
    return { folders: record.success ? record.data.folders.map((folder) => ({ ...folder, reachable: this.options.inside(resolve(folder.path)) })) : null };
  }

  /** What a folder held in one backup. An empty path is the top. */
  async browse(input: unknown) {
    const { snapshot, path } = z
      .object({ snapshot: z.string().regex(/^s\/\d{12}-[0-9a-f]{16,64}$/), path: z.array(z.string().min(1).max(255)).max(256) })
      .strict()
      .parse(input);
    const repository = await this.opened();
    const entries = await listFolder(repository, await repository.readSnapshot(snapshot), path).catch(() => {
      throw new Refusal('server_backup_no_such_folder');
    });
    return {
      path,
      entries: entries
        .filter((entry) => entry.type !== 'symlink' && !(path.length === 0 && entry.name === RECORD[0]))
        .map((entry) => ({ name: entry.name, type: entry.type === 'dir' ? 'folder' : 'file', bytes: entry.size, modified: entry.mtime })),
    };
  }

  /** Everything the Server Backup screens show, or null when this Manager has nowhere to back up to. */
  view(now = new Date()) {
    if (!this.options.target && !this.options.cloud) return null;
    const saved = this.saved();
    const runs = this.runs();
    const lastBackup = runs.find((run) => run.kind === 'backup' && run.state !== 'running');
    const lastComplete = runs.find((run) => run.kind === 'backup' && run.state === 'done');
    const running = this.current;
    const progress = running?.progress;
    const perSecond = this.pace?.perSecond ?? 0;
    const [hours, minutes] = saved.settings.schedule.time.split(':').map(Number) as [number, number];
    const here = wall(now, saved.settings.timeZone);
    const offset = here.asUtc - Math.floor(now.getTime() / 60_000) * 60_000;
    const today = new Date(here.asUtc);
    let dueAt = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), hours, minutes) - offset;
    if (dueAt <= now.getTime() || saved.scheduledOn === here.day) dueAt += 86_400_000;
    const due = new Date(dueAt);
    return {
      state: saved.on ? 'on' : 'off',
      /** Null when backups go to a folder: there is nothing to connect. */
      cloud: this.options.target ? null : (this.options.cloud?.view() ?? null),
      settings: saved.settings,
      key: { saved: saved.keySavedAt !== null, savedAt: saved.keySavedAt },
      folders: [
        ...this.included(saved.settings.folders).map(({ path, role }) => ({ kind: 'manager', role, path, ...saved.sizes[path] })),
        ...saved.settings.folders.map((path) => ({ kind: 'folder', path, ...saved.sizes[path] })),
      ],
      running: running
        ? {
            kind: running.kind,
            trigger: running.trigger,
            startedAt: running.startedAt,
            files: progress?.files ?? 0,
            bytes: progress?.bytes ?? 0,
            totalBytes: progress?.totalBytes ?? 0,
            bytesPerSecond: Math.round(perSecond),
            // A check's steps differ too much in length to say when it ends.
            secondsLeft: running.kind !== 'verify' && progress && perSecond > 0 && progress.totalBytes > progress.bytes ? Math.round((progress.totalBytes - progress.bytes) / perSecond) : null,
          }
        : null,
      last: lastBackup ? { state: lastBackup.state, at: lastBackup.finishedAt ?? lastBackup.startedAt, error: lastBackup.error, completeAt: lastComplete?.finishedAt ?? null, problems: lastBackup.outcome?.kind === 'backup' ? lastBackup.outcome.problems : 0 } : null,
      check: this.lastChecks(),
      next: saved.on ? due.getTime() : null,
      runs: runs.map(({ id, kind, trigger, state, startedAt, finishedAt, outcome, error }) => ({ id, kind, trigger, state, startedAt, finishedAt, outcome, error })),
      snapshots: saved.snapshots.toSorted((a, b) => (a.key < b.key ? 1 : -1)),
    };
  }
}
