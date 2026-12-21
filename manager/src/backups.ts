import { mkdir, readFile, writeFile, readdir, stat, rename, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Docker, command } from './docker.js';
import { Refusal, type Source, type Backup } from './contracts.js';

// Read only the selected source's backup directory. Native backup names carry creation time in
// the source container's timezone; mtime is corroboration, never the backup's asserted age.
// A matching original administrator UUID and creation timestamp binds the SQL to this library.
export const BACKUP_INDEX = String.raw`
const fs=require('node:fs'),p=require('node:path'),z=require('node:zlib'),c=require('node:crypto');
const {pipeline}=require('node:stream/promises'),{Writable}=require('node:stream');
(async()=>{const root=process.argv[1],identity=JSON.parse(process.argv[2]),out=[];if(!fs.existsSync(root)||!identity){process.stdout.write('[]');return;}
if(fs.lstatSync(root).isSymbolicLink()||fs.realpathSync(root)!==p.resolve(root))throw Error();
for(const name of fs.readdirSync(root)){const match=/^immich-db-backup-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})-v[\w.-]+-pg[\w.-]+\.sql\.gz$/.exec(name);if(!match)continue;
const takenAt=new Date(Number(match[1]),Number(match[2])-1,Number(match[3]),Number(match[4]),Number(match[5]),Number(match[6])).getTime();
const path=p.join(root,name),s=fs.lstatSync(path),age=Date.now()-takenAt;
if(!s.isFile()||!Number.isFinite(takenAt)||age<0||age>86400000||s.mtimeMs<takenAt-1000||s.mtimeMs>Date.now())continue;
try{let tail=Buffer.alloc(0),pending='',columns=null,matched=false;const tables=new Set(),hash=c.createHash('sha256');
function line(value){const copy=/^COPY public\.("?\w+"?) \((.+)\) FROM stdin;$/.exec(value);
if(copy){const table=copy[1].replaceAll('"','');tables.add(table);columns=table==='user'?copy[2].split(', ').map(v=>v.replaceAll('"','')):null;return;}
if(value==='\\.'){columns=null;return;}
if(columns){const row=value.split('\t'),id=row[columns.indexOf('id')],created=row[columns.indexOf('createdAt')];
if(id===identity.id&&Number.isFinite(Date.parse(created))&&Math.abs(Date.parse(created)-Number(identity.createdAt))<1)matched=true;}}
const input=fs.createReadStream(path,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW});input.on('data',v=>hash.update(v));
await pipeline(input,z.createGunzip(),new Writable({write(v,e,next){try{tail=Buffer.concat([tail,v]).subarray(-4096);pending+=v.toString('utf8');
let at;while((at=pending.indexOf('\n'))>=0){line(pending.slice(0,at));pending=pending.slice(at+1);}if(pending.length>64*1024*1024)throw Error();next();}catch(error){next(error);}}}));
const after=fs.lstatSync(path);if(s.ino!==after.ino||s.size!==after.size||s.mtimeMs!==after.mtimeMs)continue;
if(matched&&['user','asset','album'].every(t=>tables.has(t))&&/-- PostgreSQL database (?:cluster )?dump complete/.test(tail.toString()))out.push({name,takenAt,sha256:hash.digest('hex'),verified:true});
}catch{}}
process.stdout.write(JSON.stringify(out));})().catch(()=>process.exit(1));`;
export async function sourceBackups(docker: Docker, source: Source): Promise<Backup[]> {
  const media =
    source.environment.FRAMELEAF_MEDIA_LOCATION ??
    source.environment.IMMICH_MEDIA_LOCATION ??
    (source.mounts.some((m) => m.target === '/data') ? '/data' : '/usr/src/app/upload');
  const identity = await docker.sql(
    source.database,
    `SELECT row_to_json(identity) FROM (SELECT id, floor(extract(epoch FROM "createdAt") * 1000)::bigint AS "createdAt"
    FROM public.user WHERE "isAdmin"=true ORDER BY "createdAt", id LIMIT 1) identity;`,
  );
  if (!identity.trim()) return [];
  const backups = JSON.parse(await docker.node(source.app, BACKUP_INDEX, [join(media, 'backups'), identity.trim()]));
  return backups.map((b: Omit<Backup, 'source' | 'database'>) => ({
    ...b,
    source: source.id,
    database: source.postgres.identity,
  }));
}
/** How a restic lock is told apart from one a live restic still holds. */
export type LockOwner = {
  /** This machine's name, when a process id recorded with it is one this process can look up. */
  host: string | null;
  /** When this container started; nothing from before that still runs. Absent where restic can outlive Manager. */
  started?: number;
  /** Docker confirms that this host name was one of its own containers and that it no longer runs. */
  ended?: (host: string) => Promise<boolean>;
};
/** Docker: the container id Docker uses as the host name names one Manager container; any other name could be shared. */
export function containerLockOwner(ended: LockOwner['ended'], host = hostname()): LockOwner {
  return { host: containerHost(host) ? host : null, started: performance.timeOrigin, ended };
}
export const containerHost = (name: string) => /^[a-f0-9]{12}$/.test(name);
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};
/** restic refreshes a lock every few minutes and itself treats one this old as abandoned. */
const LOCK_EXPIRY = 30 * 60_000;
export class Backups {
  constructor(
    private repository: string,
    private readonly keyFile: string | (() => Promise<string>),
    private execute: typeof command = command,
    private readonly lockOwner: LockOwner = { host: hostname() },
  ) {
    if (typeof keyFile === 'function') {
      const supplied = execute;
      this.execute = async (binary, args, options = {}) => {
        if (options.input !== undefined || options.inputFile !== undefined)
          throw new Refusal('backup_password_input_conflict');
        return supplied(binary, args, { ...options, input: (await this.recoveryKey()) + '\n' });
      };
    }
  }
  /** ponytail: one restic write at a time per repository, so a prune's exclusive lock never fails a backup or restore. */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const start = () => this.clearAbandonedLocks().then(work);
    const run = this.queue.then(start, start);
    this.queue = run.catch(() => undefined);
    return run;
  }
  /**
   * A restic that was killed (Manager updated, the host rebooted) leaves its lock file, which restic never ignores
   * by itself: every later backup or prune would fail. Runs inside the queue, so no restic of this Manager is live.
   * Only locks nothing can still hold are removed. Never throws: restic reports a lock that stays.
   */
  private async clearAbandonedLocks(): Promise<void> {
    const folder = join(this.repository, 'locks');
    for (const id of await readdir(folder).catch(() => [] as string[])) {
      if (!/^[a-f0-9]{64}$/.test(id)) continue;
      try {
        const lock = JSON.parse(await this.execute('restic', this.args(['cat', 'lock', id, '--no-lock'])));
        if (!(await this.abandoned(lock, (await stat(join(folder, id))).mtimeMs))) continue;
        await rm(join(folder, id), { force: true });
        console.warn(`manager: removed the backup repository lock an interrupted restic left (${lock.hostname}, ${lock.time})`);
      } catch (error) {
        console.error(`manager: could not check a backup repository lock: ${error instanceof Refusal ? error.code : ((error as NodeJS.ErrnoException).code ?? error)}`);
      }
    }
  }
  private async abandoned(lock: { time?: unknown; hostname?: unknown; pid?: unknown }, modified: number): Promise<boolean> {
    const time = Date.parse(String(lock.time));
    if (Number.isNaN(time) || typeof lock.hostname !== 'string') return false;
    // Both its own clock and the drive's say nothing refreshed it: one clock alone may be wrong.
    if (Date.now() - Math.max(time, modified) > LOCK_EXPIRY) return true;
    const { host, started, ended } = this.lockOwner;
    if (lock.hostname !== host) return !!ended && containerHost(lock.hostname) && (await ended(lock.hostname));
    if (started !== undefined && time < started) return true;
    return Number.isSafeInteger(lock.pid) && (lock.pid as number) > 0 && !running(lock.pid as number);
  }
  private args(args: string[]): string[] {
    const password = typeof this.keyFile === 'string' ? ['--password-file', this.keyFile] : [];
    return ['--repo', this.repository, ...password, '--json', ...args];
  }
  async unlock(key: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Refusal('invalid_recovery_key');
    if (typeof this.keyFile !== 'string') throw new Refusal('backup_key_requires_secure_persistence');
    const temporary = `${this.keyFile}.${randomUUID()}`;
    await writeFile(temporary, key, { mode: 0o600, flag: 'wx' });
    try {
      await this.execute('restic', ['--repo', this.repository, '--password-file', temporary, 'cat', 'config', '--no-lock']);
      await rename(temporary, this.keyFile);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  /** Setup chose where backups live, before the first one exists. */
  relocate(repository: string): void {
    this.repository = repository;
  }
  initialize(): Promise<void> {
    return this.serial(() => this.open());
  }
  private async open(): Promise<void> {
    if (typeof this.keyFile === 'function') await this.recoveryKey();
    await mkdir(this.repository, { recursive: true, mode: 0o700 });
    const files = await readdir(this.repository);
    if (files.length && !files.includes('config')) throw new Refusal('backup_destination_not_empty');
    if (typeof this.keyFile === 'string') {
      try {
        await stat(this.keyFile);
      } catch {
        if (files.length) throw new Refusal('recovery_key_required');
        await writeFile(this.keyFile, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
      }
    }
    if (!files.length) await this.execute('restic', this.args(['init']));
    await this.execute('restic', this.args(['cat', 'config']));
  }
  snapshot(checkpointDirectory: string, operationId: string): Promise<string> {
    return this.serial(() => this.takeSnapshot(checkpointDirectory, operationId));
  }
  private async takeSnapshot(checkpointDirectory: string, operationId: string): Promise<string> {
    // The caller constructs this database/config-only directory. Never accept a list of user paths.
    const permitted = new Set(['database.dump', 'recovery.json', 'compose.json', 'application-settings.json']);
    for (const file of await readdir(checkpointDirectory))
      if (!permitted.has(file) || !(await stat(join(checkpointDirectory, file))).isFile())
        throw new Refusal('invalid_database_checkpoint');
    const recovery = JSON.parse(await readFile(join(checkpointDirectory, 'recovery.json'), 'utf8'));
    const format = recovery?.databaseFormat;
    if (!['frameleaf-canonical', 'immich-source'].includes(format))
      throw new Refusal('unknown_checkpoint_database_format');
    const existing = JSON.parse(
      await this.execute('restic', this.args(['snapshots', '--tag', `frameleaf-manager-database,${operationId}`])),
    );
    if (existing.length > 1) throw new Refusal('ambiguous_operation_backup');
    if (existing.length === 1) {
      if (
        !/^[a-f0-9]{64}$/.test(existing[0].id) ||
        existing[0].paths?.length !== 1 ||
        existing[0].paths[0] !== checkpointDirectory ||
        !existing[0].tags?.includes(format) ||
        existing[0].tags?.includes(format === 'frameleaf-canonical' ? 'immich-source' : 'frameleaf-canonical')
      )
        throw new Refusal('invalid_operation_backup');
      await this.execute('restic', this.args(['check', '--read-data']), { timeout: 7_200_000 });
      return existing[0].id;
    }
    const output = await this.execute(
      'restic',
      this.args(['backup', '--tag', 'frameleaf-manager-database', '--tag', operationId, '--tag', format, '.']),
      { cwd: checkpointDirectory, timeout: 7_200_000 },
    );
    const summary = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((line) => line.message_type === 'summary');
    if (!summary?.snapshot_id || !/^[a-f0-9]{64}$/.test(summary.snapshot_id)) throw new Refusal('backup_incomplete');
    await this.execute('restic', this.args(['check', '--read-data']), { timeout: 7_200_000 });
    return summary.snapshot_id;
  }
  async list(): Promise<{ id: string; time: string; paths: string[] }[]> {
    const snapshots = JSON.parse(
      // --no-lock: listing must not wait for, or fail on, a prune holding the exclusive lock.
      await this.execute('restic', this.args(['snapshots', '--no-lock', '--tag', 'frameleaf-manager-database,frameleaf-canonical'])),
    );
    return snapshots
      .filter(
        (s: any) =>
          s.tags?.includes('frameleaf-manager-database') &&
          s.tags.includes('frameleaf-canonical') &&
          !s.tags.includes('immich-source'),
      )
      .map((s: any) => ({ id: s.id, time: s.time, paths: s.paths }))
      .sort((a: { time: string }, b: { time: string }) => Date.parse(b.time) - Date.parse(a.time));
  }
  async status() {
    const exists = async (file: string) =>
      stat(file)
        .then(() => true)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
    const configured = await exists(join(this.repository, 'config'));
    const keyAvailable = typeof this.keyFile === 'string' ? await exists(this.keyFile) : Boolean(await this.recoveryKey()),
      unlocked = configured && keyAvailable;
    return {
      configured,
      unlocked,
      keyAvailable,
      snapshots: unlocked ? (await this.list()).map(({ id, time }) => ({ id, time })) : [],
    };
  }
  restore(snapshot: string, emptyDirectory: string): Promise<void> {
    return this.serial(() => this.restoreSnapshot(snapshot, emptyDirectory));
  }
  /** FL-1732: forgets these recovery points and frees the space they alone used. Only listed recovery points are accepted. */
  forget(ids: string[]): Promise<void> {
    return this.serial(async () => {
      const known = new Set((await this.list()).map((s) => s.id));
      if (!ids.length || ids.some((id) => !/^[a-f0-9]{64}$/.test(id) || !known.has(id))) throw new Refusal('unknown_snapshot');
      await this.execute('restic', this.args(['forget', '--prune', ...ids]), { timeout: 7_200_000 });
    });
  }
  private async restoreSnapshot(snapshot: string, emptyDirectory: string): Promise<void> {
    const entry = (await this.list()).find((s) => s.id === snapshot);
    const paths = entry?.paths;
    if (
      !/^[a-f0-9]{64}$/.test(snapshot) ||
      !Array.isArray(paths) ||
      paths.length !== 1 ||
      typeof paths[0] !== 'string' ||
      paths[0].length > 4096 ||
      /[\0\r\n]/.test(paths[0]) ||
      !(posix.isAbsolute(paths[0]) || win32.isAbsolute(paths[0]))
    )
      throw new Refusal('unknown_snapshot');
    await mkdir(emptyDirectory, { mode: 0o700 });
    await this.execute(
      'restic',
      // backup('.') stores checkpoint files at the snapshot root. paths[] is source metadata,
      // not a subtree in that snapshot; selecting it makes otherwise valid recovery fail.
      this.args(['restore', snapshot, '--target', emptyDirectory, '--verify']),
      { timeout: 7_200_000 },
    );
  }
  async recoveryKey(): Promise<string> {
    if (typeof this.keyFile === 'function') {
      const key = await this.keyFile();
      if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Refusal('invalid_recovery_key');
      return key;
    }
    return readFile(this.keyFile, 'utf8');
  }
}
