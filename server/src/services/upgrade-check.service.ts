import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { UpgradeCheckResponseDto, UpgradeCheckSummary } from 'src/dtos/upgrade-check.dto.js';
import { serverVersion } from 'src/constants.js';
import { OnEvent } from 'src/decorators.js';
import { AssetType, FrameleafWorker } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import {
  type LibraryFingerprint,
  SENTINEL_FILE,
  type SentinelRecord,
  type SentinelState,
  UPGRADE_FINGERPRINT_KEY,
  type UpgradeFingerprintState,
  buildLibraryFingerprint,
  compareLibraryFingerprints,
  parseSentinel,
  sentinelPath,
} from 'src/utils/library-fingerprint.js';
import { type StorageRoot, pathState, storageRoots } from 'src/utils/storage-reach.js';

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const isGone = (error: unknown) => errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR';

/** The latest check; none when the one for this version broke off, so an older "all is well" never stands in for it. */
const latestCheck = (state: UpgradeFingerprintState | null | undefined) =>
  state?.pending?.failed && state.latest?.state === 'ok' ? undefined : state?.latest;

/** The short form of the latest check, shared with "What needs your attention". */
export const upgradeCheckSummary = (state: UpgradeFingerprintState | null | undefined): UpgradeCheckSummary => {
  const latest = latestCheck(state);
  const checking = state?.pending?.toVersion === serverVersion.toString() && !state.pending.failed;
  if (!latest) {
    return { state: 'none', checking, reason: null, checkedAt: null, fromVersion: null, toVersion: null };
  }
  return {
    state: latest.state,
    checking,
    reason: latest.state === 'attention' ? 'upgrade-check-failed' : null,
    checkedAt: latest.checkedAt,
    fromVersion: latest.fromVersion,
    toVersion: latest.toVersion,
  };
};

/**
 * FL-954: the library check after each upgrade. `DatabaseService` keeps a fingerprint of the library
 * before the new version's migrations run; once the new version has started, this takes it again,
 * compares the two (`compareLibraryFingerprints`) and keeps the answer for `GET /admin/upgrade-check`.
 *
 * It also looks after the mount sentinels: a `.frameleaf-sentinel` file with a random id in each of
 * Frameleaf's own folders and each external library folder, written once the folder is in place and
 * has files. A sentinel that is gone after an upgrade means the drive is not mounted, which the check
 * says instead of reporting the photos on it as lost.
 */
@Injectable()
export class UpgradeCheckService extends BaseService {
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      // the check never stops a start
      this.logger.warn(`Could not check the library after starting: ${error}`);
      // nor is it said to be running until the next one
      await this.update((state) =>
        state.pending ? { ...state, pending: { ...state.pending, failed: true } } : state,
      ).catch((error: unknown) => this.logger.warn(`Could not note that the library check stopped: ${error}`));
    }
  }

  async getUpgradeCheck(): Promise<UpgradeCheckResponseDto> {
    const state = await this.read();
    const latest = latestCheck(state);
    return {
      ...upgradeCheckSummary(state),
      findings: latest?.findings ?? [],
      assetsBefore: latest?.assets.before ?? null,
      assetsAfter: latest?.assets.after ?? null,
      checked: latest
        ? {
            photos: latest.after.assets.byType[AssetType.Image] ?? 0,
            videos: latest.after.assets.byType[AssetType.Video] ?? 0,
            newestAt: latest.after.assets.newestAt,
            // a folder that could not be read was not looked at
            folders: [
              ...new Set(
                latest.after.roots
                  .filter(({ kind, state }) => kind === 'library' && state !== 'unknown')
                  .map(({ name }) => name),
              ),
            ],
          }
        : null,
      counts: latest?.tables ?? [],
    };
  }

  /**
   * FL-2032: "Check again". Takes the fingerprint again and compares it with the one from before the
   * upgrade, so a drive that is back, or photos that were put back, stop being reported. The sentinels
   * are only read.
   */
  async checkAgain(): Promise<UpgradeCheckResponseDto> {
    const stored = await this.read();
    // a check that broke off for this version left the library from just before it: nothing lost since is missed
    const brokeOff =
      stored?.pending?.failed && stored.pending.toVersion === serverVersion.toString() ? stored.pending : undefined;
    const before = brokeOff?.before ?? stored?.latest?.before;
    if (!stored || !before) {
      throw new BadRequestException('There is no check after an upgrade to repeat');
    }
    const current = storageRoots(await this.libraryRepository.getAll());
    // A drive replaced on purpose carries the sentinel a later start took up, and a library removed since
    // has no folder left to look for. A library added since is known by the sentinel it was given.
    const paths = new Set(current.map(({ path }) => path));
    const known = new Map<string, SentinelRecord>(
      [...before.roots, ...(stored.roots ?? [])].map((root) => [root.path, root]),
    );
    const recorded = known
      .values()
      .filter(({ path }) => paths.has(path))
      .toArray();
    const after = await this.capture(serverVersion.toString(), recorded, current);
    if (!after) {
      throw new ServiceUnavailableException('The library could not be counted just now');
    }
    await this.update((state) => {
      // a start that checked a newer upgrade in the meantime has the say
      if (state.latest?.before.capturedAt !== stored.latest?.before.capturedAt) {
        return state;
      }
      const { pending, ...rest } = state;
      return {
        ...rest,
        // the check that broke off is made now; one that is running, or waits for another version, stays
        ...(pending && !(brokeOff && pending.failed) && { pending }),
        latest: { ...compareLibraryFingerprints(before, after), before, after },
      };
    });
    return this.getUpgradeCheck();
  }

  /** Runs the check when a fingerprint for this version is waiting, then brings the sentinels up to date. */
  async run(): Promise<void> {
    const state = (await this.read()) ?? {};
    const libraries = await this.libraryRepository.getAll();
    const current = storageRoots(libraries);
    const toVersion = serverVersion.toString();
    let checked: UpgradeFingerprintState['latest'];

    if (state.pending?.toVersion === toVersion) {
      const { before } = state.pending;
      if (state.pending.failed) {
        await this.update((stored) =>
          // another worker may have finished it since
          stored.pending?.failed && stored.pending.toVersion === toVersion
            ? { ...stored, pending: { toVersion, before } }
            : stored,
        );
      }
      const after = await this.capture(toVersion, before.roots, current);
      if (after) {
        const result = compareLibraryFingerprints(before, after);
        checked = { ...result, before, after };
        if (result.state === 'ok') {
          this.logger.log(
            `Library check after upgrading from ${result.fromVersion} to ${result.toVersion}: everything is where it was`,
          );
        } else {
          const reasons = result.findings.map(({ reason, path }) => (path ? `${reason} (${path})` : reason));
          this.logger.warn(
            `Library check after upgrading from ${result.fromVersion} to ${result.toVersion} found: ${reasons.join(', ')}`,
          );
        }
      }
    }

    // On the start that ran the check, a sentinel that is away stays on record, so the finding holds.
    // A library marked read-only is a promise that Frameleaf writes nothing there, whatever the drive allows.
    const readOnly = new Set(
      storageRoots(libraries.filter((library) => library.readOnly))
        .filter(({ kind }) => kind === 'library')
        .map(({ path }) => path),
    );
    const roots = await this.ensureSentinels(state.roots ?? [], current, !checked, readOnly);
    // A fingerprint waiting for another version is of no use to this one, and is dropped with the rest.
    await this.update(({ latest: stored }) => {
      // without a check of its own, this start keeps what "Check again" may have found while it was looking
      const latest = checked ?? stored;
      return { roots, ...(latest && { latest }) };
    });
  }

  /** The API and the microservices worker both write the state: one at a time, each on what the other left. */
  private async update(change: (state: UpgradeFingerprintState) => UpgradeFingerprintState): Promise<void> {
    await this.systemMetadataRepository.withConfigTransaction(async (metadata) => {
      const state = (await metadata.get(UPGRADE_FINGERPRINT_KEY)) as UpgradeFingerprintState | null;
      await metadata.set(UPGRADE_FINGERPRINT_KEY, change(state ?? {}));
    });
  }

  private async read(): Promise<UpgradeFingerprintState | null> {
    return (await this.systemMetadataRepository.get(UPGRADE_FINGERPRINT_KEY)) as UpgradeFingerprintState | null;
  }

  /** The fingerprint now: the roots on record with their sentinels read again, then any root added since. */
  private async capture(
    version: string,
    recorded: SentinelRecord[],
    current: StorageRoot[],
  ): Promise<LibraryFingerprint | null> {
    const known = new Set(recorded.map(({ path }) => path));
    const roots: Array<SentinelRecord & { state: SentinelState }> = [];
    for (const { kind, name, path, sentinelId } of recorded) {
      const probe = current.find((root) => root.path === path)?.probe ?? path;
      roots.push({ kind, name, path, sentinelId, state: await this.sentinelState({ path, sentinelId }, probe) });
    }
    for (const root of current) {
      if (!known.has(root.path)) {
        // no sentinel on record: FL-520's signal, the mount file or the library folder being gone
        const reach = await pathState(this.storageRepository, root.probe);
        const state = reach === 'missing' ? 'missing' : reach === 'present' ? 'present' : 'unknown';
        roots.push({ kind: root.kind, name: root.name, path: root.path, sentinelId: null, state });
      }
    }
    const counts = await this.databaseRepository.getLibraryFingerprintCounts(roots.map(({ path }) => path));
    return counts ? buildLibraryFingerprint(version, new Date().toISOString(), counts, roots) : null;
  }

  private async readSentinel(root: string): Promise<{ id: string | null; state: 'read' | 'missing' | 'unknown' }> {
    try {
      const content = await this.storageRepository.readFile(sentinelPath(root));
      return { id: parseSentinel(content.toString('utf8')), state: 'read' };
    } catch (error) {
      return { id: null, state: isGone(error) ? 'missing' : 'unknown' };
    }
  }

  /** Whether a folder holds anything besides the sentinel; null when it cannot be told. */
  private async hasFiles(root: string): Promise<boolean | null> {
    try {
      const names = await this.storageRepository.readdir(root);
      return names.some((name) => name !== SENTINEL_FILE);
    } catch (error) {
      return isGone(error) ? false : null;
    }
  }

  private async sentinelState(
    { path, sentinelId }: Pick<SentinelRecord, 'path' | 'sentinelId'>,
    probe: string,
  ): Promise<SentinelState> {
    if (sentinelId) {
      const { id, state } = await this.readSentinel(path);
      if (state !== 'read') {
        return state;
      }
      return id === sentinelId ? 'present' : 'different';
    }
    // A folder no sentinel could be written to (a read-only share): in place while it is there with files in it.
    const reach = await pathState(this.storageRepository, probe);
    if (reach !== 'present') {
      return reach;
    }
    const files = await this.hasFiles(path);
    return files === null ? 'unknown' : files ? 'present' : 'missing';
  }

  /**
   * Records each root that is in place. A root gets its sentinel the first time it is reachable and has
   * files in it, so an empty mount point (the folder Docker leaves when a drive is not mounted) never
   * gets one. A root whose sentinel is away keeps its record, and with `adopt` takes the sentinel of
   * whatever is mounted there now once that has files: a drive that was replaced settles on a later
   * start, after the check has had its say. No sentinel is ever written into a folder in `readOnly` (a
   * read-only library): it is recorded without one, and told to be in place by its files.
   */
  private async ensureSentinels(
    recorded: SentinelRecord[],
    current: StorageRoot[],
    adopt: boolean,
    readOnly: Set<string>,
  ) {
    const byPath = new Map(recorded.map((root) => [root.path, root]));
    const next: SentinelRecord[] = [];
    for (const root of current) {
      const { kind, name, path } = root;
      const existing = byPath.get(path);
      if (existing) {
        const state = await this.sentinelState(existing, root.probe);
        if (state === 'present' || state === 'unknown' || !adopt) {
          next.push({ ...existing, kind, name });
          continue;
        }
      }
      const inPlace =
        (await pathState(this.storageRepository, root.probe)) === 'present' && (await this.hasFiles(path)) === true;
      if (!inPlace) {
        if (existing) {
          next.push({ ...existing, kind, name });
        }
        continue;
      }
      next.push({ kind, name, path, sentinelId: readOnly.has(path) ? null : await this.writeSentinel(path) });
    }
    return next;
  }

  /** The id of the sentinel in `root`: the one already there, or a new one. Null when none can be written. */
  private async writeSentinel(root: string): Promise<string | null> {
    const found = await this.readSentinel(root);
    if (found.id) {
      return found.id;
    }
    if (found.state !== 'missing') {
      return null;
    }
    const id = this.cryptoRepository.randomUUID();
    try {
      await this.storageRepository.createFile(sentinelPath(root), Buffer.from(`${id}\n`));
      return id;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        return (await this.readSentinel(root)).id;
      }
      this.logger.debug(`No mount sentinel could be written in ${root}: ${error}`);
      return null;
    }
  }
}
