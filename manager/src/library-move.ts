import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve, relative } from 'node:path';
import { Refusal, digest, type Installation, type Mount, type Operation } from './contracts.js';
import { command, overlap, type Docker } from './docker.js';
import { inside, overlaps, sameFiles } from './folders.js';
import { folderSize } from './folder-size.js';
import { ownControllers, toHost } from './host-paths.js';
import { atomicJson } from './files.js';
import type { Store } from './store.js';
import type { Fencing } from './fencing.js';
import { filesystemMounts, type PostgresStorage, type FilesystemMount } from './postgres-storage.js';
import {
  FOLDER_MARKER,
  THUMBNAIL_TARGET,
  assertMountSources,
  assertMounts,
  folderExists,
  libraryMounts,
  seedThumbnailMarker,
  thumbnailFolder,
  thumbnailMount,
  withThumbnails,
} from './mounts.js';

/**
 * FL-1323: what a move copies. `media` is the library folder (Library Move, FL-360); `thumbs` is the thumbnails
 * folder, wherever it is now (the library's own `thumbs` folder or a folder of its own, FL-1320). Both share the
 * server pause, the isolated copy helper, the checks and the recovery below; only the folder and the switch differ.
 */
export type MoveKind = 'media' | 'thumbs';
export const MOVE_OPERATION: Record<MoveKind, 'move-library' | 'move-thumbnails'> = {
  media: 'move-library',
  thumbs: 'move-thumbnails',
};
export const isMoveOperation = (kind: string) => kind === 'move-library' || kind === 'move-thumbnails';

type Review = {
  available: boolean;
  id: string;
  /** Absent on reviews made before FL-1323: a library move. */
  kind?: MoveKind;
  /** The folder copied, on the host. Absent on reviews made before FL-1323: the library folder. */
  source?: string;
  expires: number;
  current: Installation;
  root: string;
  sourceIdentity: string;
  rootIdentity: string;
  files: number;
  bytes: number;
  /** FL-1784: thumbnails go in `root` itself, the folder the administrator picked, not in a folder made inside it. */
  exact?: boolean;
  /** FL-1784: `root` is the folder the thumbnails are in now, reached by another path. Nothing is copied. */
  same?: boolean;
  /** FL-1784: with `same`, thumbnails the current path shows that `root` does not (they are on another drive). */
  missingFiles?: number;
  /**
   * FL-2152: start fresh. Thumbnails aren't copied: they are made again from the photos (the caller queues that once
   * Frameleaf is up). FL-2191: the folder also holds files that can't be made again (developed versions brought back,
   * restorations, creator pictures); those are copied and checked before the switch, as any move's files are, and are
   * what `files` and `bytes` count. Thumbnails only; the old folder is kept as it is.
   */
  fresh?: boolean;
};
/**
 * FL-1784: whether `chosen` and `current` are one folder reached two ways (an Unraid share and the pool behind it, a
 * link, a second mapping). Tested, not guessed from the paths: a file made in `chosen` shows up in `current`. It is
 * made in `chosen` because a share shows every drive's files, while a write through the share may land on another drive.
 */
export async function sameFolder(chosen: string, current: string): Promise<boolean> {
  const name = `.frameleaf-same-folder-${randomUUID()}`;
  await writeFile(join(chosen, name), '', { flag: 'wx' }).catch(() => {
    throw new Refusal('storage_permissions', 409, chosen);
  });
  try {
    return await stat(join(current, name)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
  } finally {
    await rm(join(chosen, name), { force: true });
  }
}
type Step = <T>(name: string, action: () => Promise<T>) => Promise<T>;
export type ServerPauseStatus = {
  paused: boolean;
  operationId: string | null;
  drained: boolean;
  activeJobs: number;
  writesInFlight: number;
};
/**
 * The Frameleaf server's library move pause (FL-360): uploads, changes and every job queue pause,
 * durably across restarts, until resumed or until the pause's lease runs out.
 */
export interface ServerPause {
  pause(operationId: string): Promise<ServerPauseStatus>;
  /** Also renews the pause when `operationId` holds it. */
  status(operationId?: string): Promise<ServerPauseStatus>;
  resume(operationId: string): Promise<unknown>;
}
export type DrainTiming = { timeoutMs: number; intervalMs: number };
const DRAIN: DrainTiming = { timeoutMs: 30 * 60_000, intervalMs: 2000 };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The existing operation lock owns the copy, mapping commit and conservative write-start intent. */
/** The folder a move copies into, so writers there are named before the copy starts. */
const destinationMount = (source: string): Mount => ({ type: 'bind', source, target: '', readOnly: false });
export class LibraryMove {
  private stopping = new Set<string>();
  /** The same-folder test, replaceable where a test can't reach one folder by two real paths. */
  static same = sameFolder;
  constructor(
    private store: Store,
    private docker: Docker,
    private fencing: Fencing,
    private storage: PostgresStorage,
    private directory: string,
    public backups: string,
    private execute: typeof command = command,
    private server?: ServerPause,
    private drain: DrainTiming = DRAIN,
    /** Photos whose thumbnails can't be made again, so a fresh start brings them too. */
    private unmakeable: () => Promise<string[]> = async () => [],
  ) {}

  private current(): Installation {
    const installation = this.store.get<Installation>('installation');
    if (!installation) throw new Refusal('no_installation');
    // FL-1320: a thumbnail mount on its own drive stays where it is; only the library folder moves.
    const library = libraryMounts(installation.mounts);
    if (library.length !== 1 || library[0] !== installation.mounts[0] || library[0].type !== 'bind' || library[0].readOnly)
      throw new Refusal('unsupported_media_mappings');
    assertMounts(installation.mounts);
    return installation;
  }
  /** Folders the destination must stay outside: the library, a thumbnail folder, the database, Manager and backups. */
  private reserved(current: Installation): string[] {
    const thumbnails = thumbnailMount(current.mounts);
    return [current.mounts[0].source, ...(thumbnails ? [thumbnails.source] : []), current.databaseRoot, this.directory, this.backups];
  }
  private paths(current: Installation, root: string, review: Pick<Review, 'kind' | 'exact'> = {}): void {
    const clash = (p: string) => overlap(root, p) || overlaps(root, p);
    if (review.kind === 'thumbs' && review.exact) {
      // FL-1784: thumbnails go where the administrator says, a pool path into the photos share included. Refused
      // only where it would damage something else: the database, Manager, backups, or the photos folder as a whole.
      const library = current.mounts[0].source;
      // Where thumbnails are now, by any path to it: a folder inside it, or around it, would be copied into itself.
      // The folder itself by another path is the same-folder case, and is left to that test.
      const now = thumbnailFolder(current.mounts);
      if ([current.databaseRoot, this.directory, this.backups].some(clash) || inside(library, root) || (now && now !== root && clash(now) && !sameFiles(root, now)))
        throw new Refusal('media_move_overlap');
      // By its own path a folder inside the library is the library's; only `thumbs` there is the thumbnails' home.
      if (overlap(root, library)) throw new Refusal('thumbnail_folder_inside_library', 409, root);
      return;
    }
    // On Unraid /mnt/cache/photo is the same files as /mnt/user/photo: a pool path into the library is the library.
    if (this.reserved(current).some(clash)) throw new Refusal('media_move_overlap');
  }
  private async identity(path: string): Promise<string> {
    const data = await stat(path);
    if (!data.isDirectory() || (await realpath(path)) !== path) throw new Refusal('media_mount_changed');
    return digest({ dev: data.dev, ino: data.ino });
  }
  static backing(path: string, mounts: FilesystemMount[]): { device: string; path: string } {
    const mount = mounts
      .filter((m) => path === m.target || path.startsWith(m.target === '/' ? '/' : m.target + '/'))
      .sort((a, b) => b.target.length - a.target.length)[0];
    if (!mount) throw new Refusal('host_mount_information_required');
    return {
      device: mount.device,
      path: resolve(mount.root, relative(mount.target, path)),
    };
  }
  private async physicalPaths(current: Installation, root: string, source = current.mounts[0].source, review: Pick<Review, 'kind' | 'exact'> = {}): Promise<void> {
    const mounts = filesystemMounts(await readFile('/run/frameleaf-host/mountinfo', 'utf8'));
    const location = (path: string) => LibraryMove.backing(toHost(path), mounts);
    const destination = location(root);
    if (review.kind === 'thumbs' && review.exact) {
      // The same rule as `paths`, on the drives themselves: a folder inside the photos folder is allowed, the whole of it is not.
      const library = location(current.mounts[0].source);
      const whole = library.device === destination.device && (library.path === destination.path || library.path.startsWith(`${destination.path.replace(/\/$/, '')}/`));
      const others = [current.databaseRoot, this.directory, this.backups].map(location);
      // On the drive itself, the thumbnails folder may be the destination (the same folder) but never contain it or sit in it.
      const now = location(source);
      const nested = now.device === destination.device && now.path !== destination.path && overlap(now.path, destination.path);
      if (whole || nested || others.some((other) => other.device === destination.device && overlap(other.path, destination.path))) throw new Refusal('media_move_overlap');
      return;
    }
    if (
      this.reserved(current)
        .map(location)
        .some((source) => source.device === destination.device && overlap(source.path, destination.path))
    )
      throw new Refusal('media_move_overlap');
  }
  /** The folder a review copies. */
  private static source(review: Pick<Review, 'source' | 'current'>): string {
    return review.source ?? review.current.mounts[0].source;
  }
  private state(id: string): string {
    return join(this.directory, 'media-moves', id);
  }
  private async cancelled(operation: Operation): Promise<boolean> {
    const marker = await stat(join(this.state(String(operation.input.reviewId)), 'cancel')).catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      },
    );
    return this.stopping.has(operation.id) || !!marker;
  }
  private async helper(
    action: 'measure' | 'freeze' | 'copy' | 'verify',
    review: Review,
    destination: string,
  ): Promise<{ files: number; bytes: number }> {
    const controllers = ownControllers(await this.docker.inventory(), this.directory);
    if (controllers.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(controllers[0].Image))
      throw new Refusal('manager_copy_image_unverified');
    const name = `frameleaf-media-${review.id}-${action}`;
    let prior: any = null;
    try {
      prior = JSON.parse(await this.execute('docker', ['inspect', name]))[0];
    } catch (error) {
      if (!(error instanceof Refusal) || error.code !== 'docker_operation_failed') throw error;
    }
    if (prior) {
      if (prior.Config?.Labels?.['app.frameleaf.move'] !== review.id || prior.Image !== controllers[0].Image)
        throw new Refusal('media_copy_container_changed');
      if (prior.State.Running) throw new Refusal('media_copy_still_running');
      await this.execute('docker', ['rm', prior.Id]);
    }
    await mkdir(this.state(review.id), { recursive: true, mode: 0o700 });
    // `--mount` is a CSV: a comma in any of these paths would be parsed as another field (review L6).
    for (const path of [LibraryMove.source(review), destination, this.state(review.id)])
      if (/[,\n\0]/.test(path))
        throw new Refusal(
          'media_path_unsupported_character',
          409,
          `${path} contains a comma or control character, which cannot be passed to Docker. Rename the folder, then review the move again.`,
        );
    let result: string | undefined;
    let failure: unknown;
    try {
      result = await this.execute(
        'docker',
        [
          'run',
          '--name',
          name,
          '--pull',
          'never',
          '--label',
          `app.frameleaf.move=${review.id}`,
          '--network',
          'none',
          '--read-only',
          '--memory',
          '512m',
          '--cpus',
          '2',
          '--pids-limit',
          '64',
          '--security-opt',
          'no-new-privileges',
          '--cap-drop',
          'ALL',
          '--cap-add',
          'CHOWN',
          '--cap-add',
          'DAC_OVERRIDE',
          '--cap-add',
          'FOWNER',
          '--mount',
          `type=bind,source=${LibraryMove.source(review)},target=/source,readonly`,
          '--mount',
          `type=bind,source=${destination},target=/destination${action === 'copy' ? '' : ',readonly'}`,
          '--mount',
          `type=bind,source=${this.state(review.id)},target=/state`,
          '--entrypoint',
          'node',
          controllers[0].Image,
          '/app/manager/media-copy.cjs',
          action,
        ],
        { timeout: 86_400_000 },
      );
    } catch (error) {
      failure = error;
    }
    // Cleanup never replaces the copy's own failure, whether the run failed or its receipt reports one.
    let values: any;
    if (result !== undefined) {
      try {
        values = JSON.parse(result);
      } catch {
        failure = new Refusal('invalid_media_copy_receipt');
      }
      if (
        values &&
        [
          'unsupported_media_entry',
          'media_source_changed',
          'media_copy_mismatch',
          'media_move_cancelled',
          'media_copy_failed',
        ].includes(values.error)
      )
        failure = new Refusal(values.error);
    }
    const failed = result === undefined || failure !== undefined;
    let owned: any = null;
    try {
      owned = JSON.parse(await this.execute('docker', ['inspect', name]))[0];
    } catch (error) {
      // A run that never started leaves no container; after a run, inspection must succeed.
      throw failed ? failure : error;
    }
    if (owned) {
      if (owned.Config?.Labels?.['app.frameleaf.move'] !== review.id || owned.Image !== controllers[0].Image)
        throw failed ? failure : new Refusal('media_copy_container_changed');
      if (!owned.State.Running) {
        try {
          await this.execute('docker', ['rm', owned.Id]);
        } catch (error) {
          throw failed ? failure : error;
        }
      }
    }
    if (failed) throw failure;
    if (
      !Number.isSafeInteger(values.files) ||
      values.files < 0 ||
      !Number.isSafeInteger(values.bytes) ||
      values.bytes < 0
    )
      throw new Refusal('invalid_media_copy_receipt');
    return values;
  }
  async review(root: string, kind: MoveKind = 'media', exact = false, fresh = false): Promise<Review> {
    const current = this.current();
    exact &&= kind === 'thumbs';
    // FL-2152: originals can't be made again, so only thumbnails start fresh.
    fresh &&= kind === 'thumbs';
    // A picked folder that isn't empty (often the copy a failed move kept) is left as it is: starting fresh makes a
    // folder of Manager's own inside it, as for a saved root, so new thumbnails are never mixed with other files.
    if (fresh && exact && (await readdir(root).catch(() => [])).length) exact = false;
    this.paths(current, root, { kind, exact });
    await assertMountSources(current.mounts);
    // Thumbnails are copied from wherever they are now; a library that has none yet has nothing to move.
    const source = kind === 'thumbs' ? thumbnailFolder(current.mounts) : current.mounts[0].source;
    if (!source || (kind === 'thumbs' && !(await folderExists(source)))) throw new Refusal('thumbnail_folder_missing');
    // FL-1784: a folder picked for thumbnails may be on a network share; the review says so.
    await this.storage.validate(root, 0, undefined, exact);
    await this.storage.validate(current.mounts[0].source, 0, current.id);
    if (exact && root === source) throw new Refusal('thumbnails_already_in_folder', 409, root);
    await this.physicalPaths(current, root, source, { kind, exact });
    await this.fencing.warnMediaWriters([...current.mounts, destinationMount(root)], current);
    const same = exact && !fresh && (await LibraryMove.same(root, source));
    // A folder with other files in it is never mixed with thumbnails: the copy is checked against an empty one.
    if (exact && !same && (await readdir(root)).length) throw new Refusal('thumbnail_folder_not_empty', 409, root);
    const review: Review = {
      available: await this.pauseAvailable(),
      id: randomUUID(),
      kind,
      source,
      expires: Date.now() + 900_000,
      current,
      root,
      sourceIdentity: await this.identity(source),
      rootIdentity: await this.identity(root),
      files: 0,
      bytes: 0,
      ...(exact && { exact }),
      ...(fresh && { fresh }),
    };
    if (fresh) await this.keepUnmakeable(review.id);
    if (same) {
      // Nothing to copy. What the current path shows and this one doesn't is on another drive.
      const [here, now] = [await folderSize(root), await folderSize(source)];
      Object.assign(review, { same, files: here?.files ?? 0, missingFiles: Math.max(0, (now?.files ?? 0) - (here?.files ?? 0)) });
    } else {
      const size = await this.helper('measure', review, root);
      await this.storage.validate(root, size.bytes, undefined, exact);
      Object.assign(review, size);
    }
    this.store.set(`media-move:${review.id}`, review);
    return review;
  }
  /** The helper leaves thumbnails, but for these photos', out of every step of a fresh start while this file is beside its manifest. */
  private async keepUnmakeable(id: string): Promise<void> {
    const ids = await this.unmakeable();
    await mkdir(this.state(id), { recursive: true, mode: 0o700 });
    await writeFile(join(this.state(id), 'start-fresh'), ids.join('\n'), { mode: 0o600 });
  }
  /**
   * The photos whose thumbnails can't be made again, read again now that Frameleaf is paused: one may have gone to the
   * trash, or lost its original, since the review. The copy step checks the space for what is then frozen.
   */
  private async refreshUnmakeable(operation: Operation, review: Review): Promise<void> {
    if (await this.serverRunning(review.current)) {
      try {
        await this.keepUnmakeable(review.id);
        const status = await this.server!.status(operation.id);
        if (!status.paused || status.operationId !== operation.id) throw new Refusal('media_quiescence_lost');
      } catch (error) {
        await this.resumeServer(operation, review.current);
        throw error;
      }
      operation.receipts['move-keep-refreshed'] = true;
      this.store.save(operation);
    } else if (!operation.receipts['move-keep-refreshed'])
      // Stopped by someone since the review, so it can't be asked: every thumbnail is copied too.
      await rm(join(this.state(review.id), 'start-fresh'), { force: true });
  }
  private requireQuiescence(): void {
    // The server must offer the FL-360 pause; without it nothing is stopped or moved.
    if (!this.server) throw new Refusal('media_quiescence_unavailable');
  }
  private async pauseAvailable(): Promise<boolean> {
    if (!this.server) return false;
    try {
      const status = await this.server.status();
      return !status.paused;
    } catch {
      return false;
    }
  }
  private async serverRunning(current: Installation): Promise<boolean> {
    return (await this.docker.inventory()).some(
      (c) =>
        c.Config.Labels?.['app.frameleaf.manager'] === current.id &&
        c.Config.Labels?.['com.docker.compose.service'] === 'frameleaf-server' &&
        c.State.Running,
    );
  }
  /**
   * Pause uploads, changes and job queues on the running server and wait until nothing is in flight.
   * A stack that is already stopped (a retried step) has nothing left to drain. Any failure lifts
   * the pause again before it is reported, so a refused move leaves the server working.
   */
  private async quiesce(operation: Operation, current: Installation): Promise<void> {
    if (!(await this.serverRunning(current))) return;
    if (!this.server) throw new Refusal('media_quiescence_unavailable');
    const deadline = Date.now() + this.drain.timeoutMs;
    try {
      let status = await this.server.pause(operation.id);
      while (!status.drained) {
        if (await this.cancelled(operation)) throw new Refusal('media_move_cancelled');
        if (Date.now() >= deadline) throw new Refusal('media_quiescence_timeout');
        await delay(this.drain.intervalMs);
        status = await this.server.status(operation.id);
        if (!status.paused || status.operationId !== operation.id) throw new Refusal('media_quiescence_lost');
      }
    } catch (error) {
      await this.resumeServer(operation, current);
      throw error instanceof Refusal ? error : new Refusal('media_quiescence_unavailable');
    }
  }
  /** Lift the pause once the server answers again; the server's own lease lifts it if this cannot. */
  private async resumeServer(
    operation: Operation,
    current: Installation,
    waitForStart = false,
  ): Promise<boolean> {
    if (!this.server) return false;
    const deadline = Date.now() + Math.min(this.drain.timeoutMs, 30_000);
    for (;;) {
      const running = await this.serverRunning(current).catch(() => false);
      if (!running && !waitForStart) return false;
      if (running) {
        try {
          await this.server.resume(operation.id);
          operation.receipts['move-server-resumed'] = true;
          this.store.save(operation);
          return true;
        } catch {
          /* the server is still starting or unreachable */
        }
      }
      if (Date.now() >= deadline) return false;
      await delay(this.drain.intervalMs);
    }
  }
  start(id: string, key: string, kind: MoveKind = 'media'): { operation: Operation; created: boolean } {
    const prior = this.store.request(MOVE_OPERATION[kind], key, { reviewId: id });
    if (prior) return { operation: prior, created: false };
    const review = this.store.get<Review>(`media-move:${id}`);
    if (
      !review ||
      (review.kind ?? 'media') !== kind ||
      review.expires < Date.now() ||
      digest(review.current) !== digest(this.current())
    )
      throw new Refusal('review_expired');
    this.requireQuiescence();
    return this.store.start(MOVE_OPERATION[kind], key, { reviewId: id });
  }
  /**
   * FL-1323: the stack's compose.json with thumbnails in `destination`. Where thumbnails already have a folder of
   * their own its source changes; otherwise their mapping is added straight after the library's, as renderCompose
   * writes it. Compose strings carry `$` doubled (renderCompose).
   */
  static thumbnailConfiguration(compose: any, current: Installation, destination: string): any {
    const updated = structuredClone(compose);
    const volumes = updated.services?.['frameleaf-server']?.volumes;
    const escape = (path: string) => path.replaceAll('$', '$$$$');
    const own = thumbnailMount(current.mounts);
    const library = current.mounts[0];
    const find = (mount: Mount) =>
      volumes?.filter(
        (m: any) =>
          m.type === 'bind' && m.source === escape(mount.source) && m.target === mount.target && m.read_only === mount.readOnly,
      ) ?? [];
    if (own) {
      const mapping = find(own);
      if (mapping.length !== 1) throw new Refusal('media_mapping_changed');
      mapping[0].source = escape(destination);
      return updated;
    }
    const mapping = find(library);
    if (mapping.length !== 1 || volumes.some((m: any) => m.target === THUMBNAIL_TARGET)) throw new Refusal('media_mapping_changed');
    volumes.splice(volumes.indexOf(mapping[0]) + 1, 0, {
      type: 'bind',
      source: escape(destination),
      target: THUMBNAIL_TARGET,
      read_only: false,
      bind: { create_host_path: false },
    });
    return updated;
  }
  static configuration(compose: any, mount: Mount, destination: string): any {
    const updated = structuredClone(compose);
    const volumes = updated.services?.['frameleaf-server']?.volumes;
    // Compose strings carry `$` doubled (renderCompose); a bare one would be read as a variable.
    const escape = (path: string) => path.replaceAll('$', '$$$$');
    const mapping = volumes?.filter(
      (m: any) =>
        m.type === 'bind' && m.source === escape(mount.source) && m.target === mount.target && m.read_only === mount.readOnly,
    );
    if (mapping?.length !== 1) throw new Refusal('media_mapping_changed');
    mapping[0].source = escape(destination);
    return updated;
  }
  async run(
    operation: Operation,
    step: Step,
    checkpoint: () => Promise<string>,
    status: () => Promise<unknown>,
  ): Promise<void> {
    const review = this.store.get<Review>(`media-move:${operation.input.reviewId}`);
    if (!review) throw new Refusal('review_missing');
    if (operation.receipts['move-recovery-intent']) return this.recover(operation);
    if (await this.cancelled(operation)) throw new Refusal('media_move_cancelled');
    const current = review.current;
    const kind = review.kind ?? 'media';
    const source = LibraryMove.source(review);
    this.paths(current, review.root, review);
    await this.physicalPaths(current, review.root, source, review);
    if (
      (await this.identity(source)) !== review.sourceIdentity ||
      (await this.identity(review.root)) !== review.rootIdentity
    )
      throw new Refusal('media_mount_changed');
    // FL-1784: thumbnails in the folder the administrator picked; otherwise a folder of Manager's own inside it.
    const destination = review.exact
      ? review.root
      : join(review.root, `frameleaf-${current.id}-${kind === 'thumbs' ? 'thumbnails' : 'media'}-${operation.id}`);
    const same = !!review.same;
    // The same folder copies nothing, only the mapping changes. Nor does a fresh start an earlier Manager already
    // switched: it copied nothing, and Frameleaf may be writing to the new folder by now.
    const copies = !same && !(review.fresh && operation.completed.includes('move-switch') && !operation.completed.includes('move-copy'));
    await step('move-stop-writers', async () => {
      if (digest(this.current()) !== digest(current)) throw new Refusal('installation_changed');
      await this.storage.validate(review.root, review.bytes, undefined, !!review.exact);
      await assertMountSources(current.mounts);
      await this.fencing.warnMediaWriters([...current.mounts, destinationMount(review.root)], current);
      await this.quiesce(operation, current);
      if (review.fresh && copies) await this.refreshUnmakeable(operation, review);
      const writers = (await this.docker.inventory()).filter(
        (c) => c.Config.Labels?.['app.frameleaf.manager'] === current.id,
      );
      operation.receipts['move-writer-policies'] ??= writers.map((c) => ({
        service: c.Config.Labels['com.docker.compose.service'],
        restart: c.HostConfig.RestartPolicy,
      }));
      this.store.save(operation);
      await this.fencing.stopInstallation(current);
      return true;
    });
    await step('move-checkpoint', async () => {
      await this.fencing.stopInstallation(current);
      // Thumbnails leave the database as it is: only the stack's settings are kept to return to.
      if (kind === 'media') await this.docker.compose(join(this.directory, 'stack'), current.project, 'up', ['database']);
      return checkpoint();
    });
    await step('move-fence-stack', async () => {
      await this.fencing.stopInstallation(current);
      return true;
    });
    if (!operation.receipts['move-writes-intent']) {
      await this.fencing.verifyInstallation(current);
      await this.fencing.warnMediaWriters([...current.mounts, destinationMount(review.root)], current);
    }
    // The folder already holds these thumbnails: nothing is frozen, copied or compared, only the mapping changes.
    const frozen = !copies ? { bytes: 0 } : await step('move-freeze', () => this.helper('freeze', review, review.root));
    if (copies) await step('move-copy', async () => {
      await this.storage.validate(review.root, frozen.bytes, undefined, !!review.exact);
      if (await this.cancelled(operation)) throw new Refusal('media_move_cancelled');
      const owned = operation.receipts['move-destination'] as { path: string; identity: string } | undefined;
      if (review.exact) {
        // The picked folder is used as it is. It was empty at review; only this move's own copy may be in it now.
        if (!owned && (await readdir(destination)).length) throw new Refusal('thumbnail_folder_not_empty', 409, destination);
      } else
      try {
        await mkdir(destination, { mode: 0o700 });
      } catch (error: any) {
        if (error.code !== 'EEXIST') throw error;
        if (!owned || owned.path !== destination || owned.identity !== (await this.identity(destination)))
          throw new Refusal('media_destination_unverified');
      }
      if ((await realpath(destination)) !== destination) throw new Refusal('media_mount_changed');
      operation.receipts['move-destination'] = {
        path: destination,
        identity: await this.identity(destination),
      };
      this.store.save(operation);
      return this.helper('copy', review, destination);
    });
    if (copies) await step('move-verify', () => this.helper('verify', review, destination));
    // A library move changes only the library mount; a thumbnail mount (and its drive) is kept as it is. A
    // thumbnail move changes only the thumbnail mount, so the photos folder is never touched.
    const next = {
      ...current,
      mounts:
        kind === 'thumbs'
          ? withThumbnails(current.mounts, destination)
          : current.mounts.map((mount, index) => (index === 0 ? { ...mount, source: destination } : mount)),
    };
    await step('move-switch', async () => {
      if (await this.cancelled(operation)) throw new Refusal('media_move_cancelled');
      if (copies) await this.helper('verify', review, destination);
      if (
        (await this.identity(source)) !== review.sourceIdentity ||
        (await this.identity(review.root)) !== review.rootIdentity
      )
        throw new Refusal('media_mount_changed');
      await this.fencing.verifyInstallation(current);
      await this.physicalPaths(current, review.root, source, review);

      await this.storage.validate(destination, 0, current.id, !!review.exact);
      const existing = this.store.get<Installation>('installation');
      if (digest(existing) !== digest(current) && digest(existing) !== digest(next))
        throw new Refusal('installation_changed');
      const path = join(this.directory, 'stack', 'compose.json');
      const original = JSON.parse(
        await readFile(join(this.directory, 'checkpoints', operation.id, 'compose.json'), 'utf8'),
      );
      await atomicJson(
        path,
        kind === 'thumbs'
          ? LibraryMove.thumbnailConfiguration(original, current, destination)
          : LibraryMove.configuration(original, current.mounts[0], destination),
      );
      this.store.set('installation', next);
      // The original copy is kept as it was, for the photos and for thumbnails alike. Where the folder is the same
      // one reached another way there is no second copy, and nothing is recorded as one.
      if (!same) this.store.set(`retained-${kind === 'thumbs' ? 'thumbnails' : 'media'}:${operation.id}`, {
        source,
        destination,
        installation: current,
      });
      return next;
    });
    await step('move-start', async () => {
      if ((await this.cancelled(operation)) && !operation.receipts['move-writes-intent'])
        throw new Refusal('media_move_cancelled');
      await this.fencing.warnMediaWriters([...current.mounts, ...next.mounts], next);
      await this.physicalPaths(current, review.root, source, review);
      if ((await this.cancelled(operation)) && !operation.receipts['move-writes-intent'])
        throw new Refusal('media_move_cancelled');
      // The copy carries the server's folder marker when the old folder had one; a folder that never had one (no
      // thumbnail made yet) gets it here, as for any thumbnail folder Manager has chosen and checked.
      if (kind === 'thumbs') await seedThumbnailMarker(destination);
      // Starting may have succeeded before a lost response. A rollback must never discard new writes.
      operation.receipts['move-writes-intent'] = true;
      this.store.save(operation);
      await this.docker.compose(join(this.directory, 'stack'), current.project, 'up');
      try {
        return await this.checkStarted(operation, current, review, destination, copies, status);
      } finally {
        // Succeeded or not, the library now runs from the new folder: uploads and jobs resume.
        await this.resumeServer(operation, current);
      }
    });
  }
  private async checkStarted(
    operation: Operation,
    current: Installation,
    review: Review,
    destination: string,
    copied: boolean,
    status: () => Promise<unknown>,
  ) {
    await this.restorePolicies(operation, current);
    const server = (await this.docker.inventory()).find(
      (c) =>
        c.Config.Labels?.['app.frameleaf.manager'] === current.id &&
        c.Config.Labels?.['com.docker.compose.service'] === 'frameleaf-server',
    );
    const moved = (review.kind ?? 'media') === 'thumbs';
    // What the server must run with: the library folder (moved or not) and the thumbnail folder (moved or kept).
    const librarySource = moved ? current.mounts[0].source : destination;
    const thumbnails = moved ? { source: destination, target: THUMBNAIL_TARGET } : thumbnailMount(current.mounts);
    if (
      !server?.State.Running ||
      !server.Mounts.some(
        (m) => m.Type === 'bind' && m.Source === librarySource && m.Destination === current.mounts[0].target && m.RW,
      ) ||
      (thumbnails &&
        !server.Mounts.some(
          (m) => m.Type === 'bind' && m.Source === thumbnails.source && m.Destination === thumbnails.target && m.RW,
        ))
    )
      throw new Refusal('media_mapping_changed');
    if (server.State.Health?.Status !== 'healthy') throw new Refusal('media_move_health_unverified');
    if (!copied) {
      // Nothing was copied, so there is no manifest to read back: the mapping and the library's own check stand.
      const library = (await status()) as { verificationPassed?: boolean; phase?: string };
      if (!library.verificationPassed || library.phase === 'needs-attention') throw new Refusal('media_move_library_needs_attention');
      return { accessChecked: 0, library };
    }
    // Required here: only this Docker step has the helper's file beside it.
    const { manifestLines } = createRequire(import.meta.url)('../media-copy.cjs') as {
      manifestLines(manifest: string): AsyncGenerator<string>;
    };
    // With thumbnails on their own drive the server reads /data/thumbs from there, not from the copied folder.
    // A thumbnail move's manifest is the thumbnails folder itself, read back at /data/thumbs.
    type Entry = { path: string; directory: boolean; sha256?: string; link?: string };
    const files: Entry[] = [];
    let upload: Entry | undefined, thumbnail: Entry | undefined;
    for await (const line of manifestLines(join(this.state(review.id), 'manifest.json'))) {
      const entry = JSON.parse(line) as Entry;
      if (entry.directory || entry.link !== undefined || (!moved && thumbnails && (entry.path === 'thumbs' || entry.path.startsWith('thumbs/')))) continue;
      // FL-2066: the server rewrites its marker in every storage folder at start, so it no longer matches the copy.
      if (basename(entry.path) === FOLDER_MARKER) continue;
      if (files.length < 64) files.push(entry);
      if (/(^|\/)upload\//.test(entry.path)) upload ??= entry;
      if (/(^|\/)thumbs\//.test(entry.path)) thumbnail ??= entry;
    }
    const chosen = [
      ...new Map(
        [upload, thumbnail, ...files].filter((entry): entry is Entry => !!entry).map((entry) => [entry.path, entry]),
      ).values(),
    ].slice(0, 64);
    const script = `const fs=require('node:fs/promises'),{createHash}=require('node:crypto'),{join,resolve}=require('node:path');(async()=>{const root=process.argv[1];await fs.access(root);for(const e of JSON.parse(process.argv[2])){const p=join(root,e.path);if(!p.startsWith(root+'/')||await fs.realpath(p)!==p)throw Error();const h=createHash('sha256');const f=await fs.open(p,'r');try{if(!(await f.stat()).isFile())throw Error();for await(const b of f.createReadStream({autoClose:false}))h.update(b);}finally{await f.close();}if(h.digest('hex')!==e.sha256)throw Error();}process.stdout.write('true');})().catch(()=>process.exit(1));`;
    const root = moved ? THUMBNAIL_TARGET : current.mounts[0].target;
    if ((await this.docker.node(server.Id, script, [root, JSON.stringify(chosen)])) !== 'true')
      throw new Refusal('media_move_access_unverified');
    const library = (await status()) as { verificationPassed?: boolean; phase?: string };
    if (!library.verificationPassed || library.phase === 'needs-attention')
      throw new Refusal('media_move_library_needs_attention');
    return { accessChecked: chosen.length, library };
  }
  async stop(operation: Operation): Promise<void> {
    if (operation.receipts['move-writes-intent']) throw new Refusal('media_move_reverse_required');
    this.stopping.add(operation.id);
    await mkdir(this.state(String(operation.input.reviewId)), {
      recursive: true,
      mode: 0o700,
    });
    await atomicJson(join(this.state(String(operation.input.reviewId)), 'cancel'), { stopped: true });
  }
  async recover(operation: Operation): Promise<void> {
    if (operation.receipts['move-writes-intent']) throw new Refusal('media_move_reverse_required');
    operation.receipts['move-recovery-intent'] = true;
    this.store.save(operation);
    const review = this.store.get<Review>(`media-move:${operation.input.reviewId}`);
    if (!review) throw new Refusal('review_missing');
    // Refuse recovery until the actual owned copier has exited; do not race it with restart.
    for (const c of await this.docker.inventory())
      if (c.Config.Labels?.['app.frameleaf.move'] === review.id && c.State.Running)
        throw new Refusal('media_copy_still_running');
    const original = JSON.parse(
      await readFile(join(this.directory, 'checkpoints', operation.id, 'compose.json'), 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' || operation.completed.includes('move-checkpoint')) throw error;
          if (digest(this.current()) !== digest(review.current)) throw new Refusal('installation_changed');
          return readFile(join(this.directory, 'stack', 'compose.json'), 'utf8');
        },
      ),
    );
    // The original folder must still be the one reviewed: it is what Frameleaf starts on again.
    if ((await this.identity(LibraryMove.source(review))) !== review.sourceIdentity)
      throw new Refusal('media_mount_changed');
    if (!operation.receipts['move-recovery-writes-intent'] && operation.completed.includes('move-freeze'))
      await this.helper('freeze', review, review.root);
    await this.fencing.warnMediaWriters(review.current.mounts, review.current);
    await atomicJson(join(this.directory, 'stack', 'compose.json'), original);
    this.store.set('installation', review.current);
    operation.receipts['move-recovery-writes-intent'] = true;
    this.store.save(operation);
    await this.docker.compose(join(this.directory, 'stack'), review.current.project, 'up');
    await this.restorePolicies(operation, review.current);
    await this.resumeServer(operation, review.current, true);
    operation.receipts['cancelled'] = 'media_move_cancelled_original_retained';
  }
  private async restorePolicies(operation: Operation, current: Installation): Promise<void> {
    const containers = await this.docker.inventory();
    for (const writer of (operation.receipts['move-writer-policies'] ?? []) as any[]) {
      const container = containers.find(
        (c) =>
          c.Config.Labels?.['app.frameleaf.manager'] === current.id &&
          c.Config.Labels?.['com.docker.compose.service'] === writer.service,
      );
      if (!container) throw new Refusal('managed_container_changed');
      const policy = writer.restart;
      await this.docker.restartPolicy(
        container.Id,
        policy.Name === 'on-failure' && policy.MaximumRetryCount
          ? `on-failure:${policy.MaximumRetryCount}`
          : policy.Name,
      );
    }
  }
}
