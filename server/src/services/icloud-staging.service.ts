import { Injectable } from '@nestjs/common';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { ICloudConnection, ICloudResource, ICloudSyncRepository } from 'src/repositories/icloud-sync.repository.js';
import { ICloudTransportRepository, bundledICloudDirectory } from 'src/repositories/icloud-transport.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { getDiskUsageBigInt } from 'src/utils/disk-usage.js';
import { readAliasedEnv } from 'src/utils/env-aliases.js';
import { isWithinDirectory } from 'src/utils/icloud-sync.js';

/**
 * The server only needs to be able to write in a staging folder (owner decision, FL-1888). Its mode and owner are
 * not checked: a copy, restore or NAS permission reset that opens the folder up no longer stops the sync.
 */
export const ensureWritableStagingFolder = (path: string) =>
  access(path, constants.W_OK | constants.X_OK).catch(() => {
    throw new Error('staging_permissions_invalid');
  });

@Injectable()
export class ICloudStagingService {
  constructor(
    private repository: ICloudSyncRepository,
    private transport: ICloudTransportRepository,
    private libraries: LibraryRepository,
  ) {}

  /** The staging disk's free space when it was last read, and what downloads admitted since then take from it. */
  private space?: { at: number; available: Promise<bigint>; taken: bigint };
  /** Short-lived cache of the validated staging root so high-concurrency downloads/cleanups don't re-query libraries per file. */
  private verifiedRoot?: { key: string; root: string; at: number };

  /**
   * Whether `bytes` more fit on the staging disk above the watermark. Reading the disk starts a process, so it
   * is read when downloads start and each download admitted is counted off that reading. It is read again when
   * the downloads counted off reach half of what it showed (the other half is for what else fills the disk
   * meanwhile: thumbnails, video versions, uploads), when the count says the next one does not fit, or after an
   * hour. A disk that really is full is then read at most twice a minute.
   */
  private async fits(directory: string, bytes: number): Promise<boolean> {
    const watermark = BigInt(readAliasedEnv('FRAMELEAF_ICLOUD_FREE_SPACE_BYTES') ?? 1024 ** 3);
    const need = BigInt(bytes) + watermark;
    for (const reread of [false, true]) {
      const last = this.space;
      const age = last ? Date.now() - last.at : 0;
      if (!last || age > 3_600_000 || (reread && (last.taken > 0n || age > 30_000))) {
        this.space = {
          at: Date.now(),
          available: getDiskUsageBigInt(directory).then(({ available }) => available),
          taken: 0n,
        };
      }
      const space = this.space!;
      let available: bigint;
      try {
        available = await space.available;
      } catch (error) {
        // a failed reading is not kept for the next download
        if (this.space === space) {
          this.space = undefined;
        }
        throw error;
      }
      // past half of the reading the books are no longer trusted: the second pass reads the disk
      if (available - space.taken >= need && (reread || space.taken + BigInt(bytes) <= available / 2n)) {
        space.taken += BigInt(bytes);
        return true;
      }
    }
    return false;
  }

  async root(): Promise<string> {
    const configured = readAliasedEnv('FRAMELEAF_ICLOUD_STAGING_PATH');
    const mediaLocation = StorageCore.getMediaLocation();
    const key = `${configured ?? ''}\0${mediaLocation}`;
    const cached = this.verifiedRoot;
    if (cached && cached.key === key && Date.now() - cached.at < 30_000) {
      await ensureWritableStagingFolder(cached.root);
      return cached.root;
    }
    const root = configured ? resolve(configured) : join(bundledICloudDirectory(), 'staging');
    await mkdir(root, { recursive: true, mode: 0o700 });
    if ((await realpath(root)) !== root || !(await lstat(root).then((result) => result.isDirectory()))) {
      throw new Error('staging_symlink');
    }
    await ensureWritableStagingFolder(root);
    const roots = [
      // The default root is a private, server-owned folder inside the media location by design.
      ...(configured ? [mediaLocation] : []),
      ...(await this.libraries.getAll().then((result) => result.flatMap(({ importPaths }) => importPaths))),
    ];
    for (const path of roots) {
      const canonical = await realpath(path).catch(() => resolve(path));
      if (isWithinDirectory(canonical, root) || isWithinDirectory(root, canonical)) {
        throw new Error('staging_overlaps_library');
      }
    }
    this.verifiedRoot = { key, root, at: Date.now() };
    return root;
  }

  async download(
    connection: ICloudConnection,
    resource: ICloudResource,
    auditCheck?: () => Promise<boolean>,
  ): Promise<string> {
    const root = await this.root();
    const directory = join(root, resource.id);
    await mkdir(directory, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
    return this.downloadInto(connection, resource, directory, auditCheck);
  }

  private async downloadInto(
    connection: ICloudConnection,
    resource: ICloudResource,
    directory: string,
    auditCheck?: () => Promise<boolean>,
  ): Promise<string> {
    if (resource.auditRequestId && (!auditCheck || !(await auditCheck()))) {
      throw new Error('audit_authority_changed');
    }
    if ((await realpath(directory)) !== directory || !(await lstat(directory).then((result) => result.isDirectory()))) {
      throw new Error('staging_symlink');
    }
    await ensureWritableStagingFolder(directory);
    const target = join(directory, 'complete');
    if (resource.stagingPath && resource.stagingPath !== target) {
      throw new Error('staging_path_invalid');
    }
    if (
      await lstat(target)
        .then((stat) => stat.isFile() && !stat.isSymbolicLink())
        .catch(() => false)
    ) {
      return target;
    }
    if (!(await this.fits(directory, resource.expectedSize))) {
      throw new Error('staging_disk_full');
    }
    const temporary = join(directory, `${resource.leaseToken}.partial`);
    if (!(await this.repository.progress(resource, { status: 'staging', stagingPath: target }))) {
      throw new Error('lease_changed');
    }
    // Only the current resource lease may retire abandoned partials; complete is never included.
    const abandoned = await readdir(directory);
    if (abandoned.length > 32) {
      throw new Error('staging_requires_cleanup');
    }
    for (const name of abandoned) {
      if (/^[\da-f-]{36}\.partial$/.test(name) && name !== `${resource.leaseToken}.partial`) {
        await unlink(join(directory, name)).catch((error) => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        });
      }
    }
    const file = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    const controller = new AbortController();
    let checking: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (checking) {
        return;
      }
      // A query that failed says nothing about the connection or the lease: the next tick asks again. An audit
      // check that throws is its pause or cancel, which still stops the download.
      const unanswered = Symbol('unanswered');
      checking = (async () => {
        const current = await this.repository.get(connection.id).catch(() => unanswered);
        if (current === unanswered) {
          return;
        }
        if ((current as ICloudConnection | undefined)?.state !== 'connected' || (auditCheck && !(await auditCheck()))) {
          controller.abort();
          return;
        }
        if ((await this.repository.progress(resource, { status: 'staging' }).catch(() => unanswered)) === false) {
          controller.abort();
        }
      })()
        .catch(() => controller.abort())
        .finally(() => {
          checking = undefined;
        });
    }, 60_000);
    let received = 0;
    let staged = false;
    try {
      const response = await this.repository.useSession(connection.id, connection.ownerId, async (current) => {
        if (current.state !== 'connected') {
          throw new Error('connection_paused');
        }
        const session = await this.transport.decodeSession(current.id, current.encryptedSession);
        const response = await this.transport.download(
          {
            session,
            library: resource.library,
            recordId: resource.recordId,
            resourceKey: resource.resourceKey,
            expectedFingerprint: resource.fingerprint,
          },
          controller.signal,
        );
        // Most downloads hand the session back as it was; only a changed one is worth a write to the connection.
        const unchanged = JSON.stringify(response.session) === JSON.stringify(session);
        return {
          value: response,
          ...(!unchanged && { encryptedSession: await this.transport.encodeSession(current.id, response.session) }),
        };
      });
      if (response.fingerprint !== resource.fingerprint || response.size !== resource.expectedSize) {
        response.stream.destroy();
        throw new Error('source_identity_changed');
      }
      const bound = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          callback(received > resource.expectedSize ? new Error('source_size_mismatch') : null, chunk);
        },
      });
      await pipeline(response.stream, bound, file.createWriteStream({ autoClose: true, flush: true }), {
        signal: controller.signal,
      });
      if (received !== resource.expectedSize) {
        throw new Error('source_size_mismatch');
      }
      if ((auditCheck && !(await auditCheck())) || !(await this.repository.progress(resource, { status: 'staging' }))) {
        throw new Error('lease_changed');
      }
      await link(temporary, target);
      staged = true;
      const dir = await open(directory, 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      return target;
    } catch (error) {
      if (!staged) {
        // Nothing is staged, so the item gives its share of the staging budget back while it waits to be retried.
        await this.repository.progress(resource, { stagingPath: null }).catch(() => {});
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
      controller.abort();
      await checking;
      await file.close();
      await unlink(temporary).catch(() => {});
    }
  }

  async cleanup(resource: ICloudResource): Promise<void> {
    const root = await this.root();
    const expected = join(root, resource.id, 'complete');
    if (resource.stagingPath !== expected) {
      if (resource.auditRequestId) {
        throw new Error('audit_staging_path_invalid');
      }
      return;
    }
    const folder = await realpath(join(root, resource.id)).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    if (folder === undefined) {
      // already cleaned: a cleanup whose database write did not land is run again
      return;
    }
    if (folder !== join(root, resource.id)) {
      throw new Error('staging_symlink');
    }
    await unlink(expected).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    // The item's folder goes with its file: a large library would otherwise leave one empty folder per photo.
    await rmdir(join(root, resource.id)).catch(() => {});
  }
}
