import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { constants } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import type { Readable } from 'node:stream';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  FoundFileDetailResponseDto,
  FoundFileLeftoverListDto,
  FoundFileLeftoverListResponseDto,
  FoundFileListDto,
  FoundFileListResponseDto,
  FoundFileResponseDto,
  FoundFilesArchiveDto,
  FoundFilesDeleteLeftoversDto,
  FoundFilesDeleteLeftoversResponseDto,
  FoundFilesDeleteSpareDto,
  FoundFilesDeleteSpareResponseDto,
  FoundFilesResolveDto,
  FoundFilesResolveResponseDto,
  FoundFilesSummaryResponseDto,
} from 'src/dtos/found-file.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { FoundFileStep } from 'src/schema/tables/found-file.table.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { AssetFileType, AssetStatus, CacheControl, FrameleafWorker, JobName, StorageFolder } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import {
  type FoundFile,
  type FoundFileListed,
  type FoundFileOutcome,
  type FoundFileRead,
  type FoundFileReason,
  FoundFileRepository,
  type FoundFileWrite,
  isLeftAsDeleted,
} from 'src/repositories/found-file.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { MediaHealthService, type UntrackedPlacement } from 'src/services/media-health.service.js';
import { MediaIntegrityService } from 'src/services/media-integrity.service.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { fileIdentity, moveFileWithin } from 'src/utils/file-trash.js';
import { FileDownloadResponse, nextArchiveName } from 'src/utils/file.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { isAmongCopies, madeFile, mayBeOriginalAmongCopies } from 'src/utils/made-file.js';
import { isPathWithin } from 'src/utils/media-health-roots.js';
import { getErrorMessage } from 'src/utils/media-health.js';
import { mimeTypes } from 'src/utils/mime-types.js';

type Owner = {
  id: string;
  quotaSizeInBytes: number | null;
  quotaUsageInBytes: number;
  folders: string[];
  deletedAt: Date | null;
};

/** What sorting one file came to: its outcome, or `skipped` when it was left for the next check. */
type Sorted = 'back' | 'added' | 'spare' | 'needs' | 'left' | 'skipped';

const OUTCOME: Record<
  Exclude<UntrackedPlacement['outcome'], 'no-match'>,
  { outcome: Exclude<Sorted, 'skipped'>; reason: FoundFileReason | null }
> = {
  back: { outcome: 'back', reason: null },
  added: { outcome: 'added', reason: null },
  spare: { outcome: 'spare', reason: null },
  // FL-2458: a person decided about this photo when they deleted it; they can still have the file sorted again
  'was-deleted': { outcome: 'left', reason: null },
  'no-owner': { outcome: 'needs', reason: 'no-owner' },
  'over-limit': { outcome: 'needs', reason: 'over-limit' },
  'wont-open': { outcome: 'needs', reason: 'wont-open' },
};

/**
 * FL-2458: the account a sorted file belongs to: the one whose photo it matched, else the account it was
 * sorted for. An administrator is not shown another account's picture because it was in their folder.
 */
const ownerOf = (placement: UntrackedPlacement, sortedFor: string | null): string | null =>
  ('ownerId' in placement ? placement.ownerId : undefined) ?? sortedFor;

/** What is remembered of a file that was placed, for an Undo to go by. */
const placedAs = (
  file: Omit<FoundFileWrite, 'outcome' | 'reason' | 'assetId' | 'previousPath' | 'steps'>,
  placement: Exclude<UntrackedPlacement, { outcome: 'no-match' }>,
  steps: FoundFileStep[],
): FoundFileWrite => {
  const previousPath = placement.outcome === 'back' ? placement.previousPath : null;
  return {
    ...file,
    ownerId: ownerOf(placement, file.ownerId ?? null),
    ...OUTCOME[placement.outcome],
    assetId: 'assetId' in placement ? (placement.assetId ?? null) : null,
    previousPath,
    steps: [
      ...steps,
      { step: placement.outcome, at: new Date().toISOString(), ...(previousPath && { facts: { previousPath } }) },
    ],
  };
};

/** How many files one request decides or deletes; the caller asks again with the cursor it is given. */
const DECIDE_BATCH = 50;
const DELETE_BATCH = 25;

/**
 * FL-1579: how many `photo.xmp` names one question to the database carries (it tries each with every
 * ending), and the endings a photo or video has, as cameras write them: lower case and upper case.
 */
const STEM_BATCH = 200;
const ASSET_ENDINGS = [...Object.keys(mimeTypes.image), ...Object.keys(mimeTypes.video)].flatMap((ending) => [
  ending,
  ending.toUpperCase(),
]);

/**
 * FL-1579: the files that won't open, sent as one archive.
 * ponytail: the list is gathered before the first byte is sent, a page at a time, and stops at this
 * many files; a group larger than that is downloaded in part. Stream the pages if one ever is.
 */
const ARCHIVE_PAGE = 500;
const ARCHIVE_LIMIT = 5000;

const now = () => new Date().toISOString();

/** An account's own folders: its uploads, its sorted originals, its previews and its playback copies. */
export const accountFolders = (user: { id: string; storageLabel: string | null }): string[] => [
  StorageCore.getLibraryFolder(user),
  ...[StorageFolder.Upload, StorageFolder.Thumbnails, StorageFolder.EncodedVideo].map((folder) =>
    StorageCore.getFolderLocation(folder, user.id),
  ),
];

/** The account whose folder a file is in, if any. */
export const ownerOfFolder = <T extends { folders: string[] }>(owners: T[], path: string): T | undefined =>
  owners.find(({ folders }) => folders.some((folder) => isPathWithin(folder, path)));

/**
 * FL-2458: whether a file is recorded as the file of another account than the one it is sorted for, if any.
 * It is then only ever matched, and without a match its row stays as it is, so its recorded account is never
 * lost: once that account deletes its photo, adding the file for another account, or recording it as
 * nobody's, would show others its picture.
 */
const isAnothers = (recorded: string | null, sortedFor: { id: string } | undefined): boolean =>
  !!recorded && recorded !== sortedFor?.id;

/**
 * FL-1532: photos found on the drive that no library lists are put back by themselves.
 *
 * The stray-file check hands over what it found. Each photo or video among it is read once, and the
 * file's digests are remembered for the size and modified time it had, so a file that has not changed
 * is never read again. From its contents the file is one of: the original of a photo that went missing
 * (it goes back under that photo, whichever account's it is), a photo no library has (it is added to the
 * library of the account whose folder it is in), a second copy of a photo that is already there (left
 * where it is), or one a person has to decide about (a folder no account owns, a file that cannot be
 * read, an account that has no room for it). One its account permanently deleted is left alone. Nothing is moved, renamed or deleted. FL-2458: a file among the
 * previews and playback copies is only compared with the photos there are; it is never added.
 *
 * FL-1537: files Frameleaf makes itself are tidied instead: a preview whose photo is gone is cleared,
 * and an XMP file beside an original of the same name is joined to that photo. A person can look at
 * what was done, undo it, and decide about the files that wait.
 */
@Injectable()
export class FoundFilesService {
  constructor(
    private logger: LoggingRepository,
    private foundFileRepository: FoundFileRepository,
    private mediaHealthService: MediaHealthService,
    private cryptoRepository: CryptoRepository,
    private storageRepository: StorageRepository,
    private userRepository: UserRepository,
    private assetRepository: AssetRepository,
    private physicalFileRepository: PhysicalFileRepository,
    private jobRepository: JobRepository,
    private integrityRepository: IntegrityRepository,
    private mediaIntegrityService: MediaIntegrityService,
  ) {
    this.logger.setContext(FoundFilesService.name);
  }

  @OnEvent({ name: 'IntegrityUntrackedFound', workers: [FrameleafWorker.Microservices] })
  async onUntrackedFound({ paths, placed, manual, fullScan }: ArgOf<'IntegrityUntrackedFound'>): Promise<void> {
    const roots = [StorageFolder.Upload, StorageFolder.Library].map((folder) => StorageCore.getBaseFolder(folder));
    const originals = paths.filter(
      (path) =>
        mimeTypes.isAsset(path) && (roots.some((root) => isPathWithin(root, path)) || mayBeOriginalAmongCopies(path)),
    );
    const settings = await this.mediaHealthService.careSettings();
    try {
      await this.tidy(paths, roots, placed, settings.clearGonePreviews);
    } catch (error) {
      // tidying is a courtesy: when it fails, the files are listed as they were before
      executionSignal()?.throwIfAborted();
      this.logger.warn(`Could not tidy previews and XMP files: ${getErrorMessage(error)}`);
    }
    if (originals.length === 0) {
      return;
    }
    const owners = await this.owners();
    const known = new Map((await this.foundFileRepository.getByPaths(originals)).map((file) => [file.path, file]));
    /** What this pass already added to each account, which its storage limit has to leave room for. */
    const added = new Map<string, number>();
    const by = fullScan ? undefined : manual ? 'check-now' : 'schedule';
    const counts: Record<Sorted, number> = { back: 0, added: 0, spare: 0, needs: 0, left: 0, skipped: 0 };
    for (const path of originals) {
      try {
        const outcome = await this.sort(path, known.get(path), owners, added, settings.putBackFoundFiles, by);
        counts[outcome]++;
        if (outcome === 'back' || outcome === 'added') {
          placed.push(path);
        }
      } catch (error) {
        // a check that was stopped stops here too; any other failure is this file's alone
        executionSignal()?.throwIfAborted();
        counts.skipped++;
        this.logger.warn(`Could not sort found file ${path}: ${getErrorMessage(error)}`);
      }
    }
    if (fullScan) {
      // a file check does this itself, once every listener is done
      await this.integrityRepository.deleteUntrackedByPaths(placed);
    }
    this.logger.log(
      `Sorted ${originals.length} found file(s): ${counts.back} put back, ${counts.added} added, ` +
        `${counts.spare} spare, ${counts.needs} waiting for a person, ` +
        `${counts.left} left alone, ${counts.skipped} left for the next check`,
    );
  }

  private async owners(): Promise<Owner[]> {
    // FL-2466 / FL-2463: include accounts being deleted so files in their folders are never recorded as nobody's
    const users = await this.userRepository.getList({ withDeleted: true });
    return users.map((user) => ({
      id: user.id,
      quotaSizeInBytes: user.quotaSizeInBytes,
      quotaUsageInBytes: user.quotaUsageInBytes,
      folders: accountFolders(user),
      deletedAt: user.deletedAt ?? null,
    }));
  }

  /**
   * FL-2458: the account a file is recorded as belonging to. A file that waits for a person and whose account
   * is gone for good counts as having none, or nobody could ever decide about it.
   */
  private async recordedOwner(file: FoundFile | undefined, owners: Owner[]): Promise<string | null> {
    if (!file?.ownerId || file.outcome !== 'needs' || owners.some(({ id }) => id === file.ownerId)) {
      return file?.ownerId ?? null;
    }
    // an account that is only marked as deleted can still come back
    return (await this.userRepository.get(file.ownerId, { withDeleted: true })) ? file.ownerId : null;
  }

  private async sort(
    path: string,
    known: FoundFileRead | undefined,
    owners: Owner[],
    added: Map<string, number>,
    putBack: boolean,
    by: 'check-now' | 'schedule' | undefined,
  ): Promise<Sorted> {
    if (await isLockedPath(path)) {
      // FL-721: a sealed Locked file is never brought back as a new photo of its ciphertext
      return 'skipped';
    }
    const settled = await this.mediaHealthService.settledUntrackedFile(path);
    if (!settled) {
      return 'skipped';
    }
    const at = () => new Date().toISOString();
    /** What a fix that put this file back meanwhile wrote stays, and so does what a person decided meanwhile. */
    const record = async (row: FoundFileWrite, sorted: Sorted): Promise<Sorted> => {
      if (await this.foundFileRepository.upsertSorted(row, known)) {
        return sorted;
      }
      const [current] = await this.foundFileRepository.getByPaths([path]);
      return current?.outcome === 'back' ? 'back' : 'skipped';
    };
    const unchanged =
      !!known &&
      Number(known.sizeInBytes) === settled.size &&
      new Date(known.modifiedAt).getTime() === settled.mtime.getTime();
    const leftAsDeleted = !!known && isLeftAsDeleted(known);
    if (unchanged && known.outcome === 'left' && !leftAsDeleted) {
      // FL-1537: a person undid what was done with this file, or left it; it is not offered again
      return 'skipped';
    }
    // FL-1534: a search for a missing original read this file already; it is sorted now, from what it read
    const readBySearch = unchanged && known.outcome === 'read';
    const steps: FoundFileStep[] =
      unchanged && !readBySearch
        ? [...known.steps]
        : [
            // FL-2054: which check found it, so its story does not call a Check now, or a full scan, the nightly check
            { step: 'found', at: at(), ...(by && { facts: { by } }) },
            ...(readBySearch
              ? [{ step: 'read', at: new Date(known.sortedAt).toISOString(), outcome: 'ok' } satisfies FoundFileStep]
              : []),
          ];
    const amongCopies = isAmongCopies(path);
    const owner = ownerOfFolder(owners, path);
    if (owner?.deletedAt) {
      // FL-2466 / FL-2463: never record a file in a deleting account's folder as nobody's or add it
      return 'skipped';
    }
    const recorded = await this.recordedOwner(known, owners);
    const about = { path, sizeInBytes: settled.size, modifiedAt: settled.mtime, ownerId: owner?.id ?? null };

    let digests: Awaited<ReturnType<CryptoRepository['hashFileDigests']>>;
    if (unchanged) {
      if (!known.sha1 || !known.sha256) {
        // it could not be read, and it is the same file: reading it again gives the same answer
        return 'needs';
      }
      digests = { sha1: known.sha1, sha256: known.sha256, sizeInBytes: settled.size };
    } else {
      try {
        digests = await this.cryptoRepository.hashFileDigests(path);
      } catch (error) {
        executionSignal()?.throwIfAborted();
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          return 'skipped';
        }
        if (amongCopies || isAnothers(recorded, owner)) {
          // nothing to compare; nor does anything say another account's row is not about these contents
          return 'skipped';
        }
        return record(
          {
            ...about,
            sha1: null,
            sha256: null,
            outcome: 'needs',
            reason: 'wont-open' satisfies FoundFileReason,
            assetId: null,
            previousPath: null,
            steps: [...steps, { step: 'read', at: at(), outcome: 'failed', facts: { error: code ?? 'unreadable' } }],
          },
          'needs',
        );
      }
      // the digests speak for the file only if it is still the same file, unchanged, that was read
      const after = await fileIdentity(this.storageRepository, path);
      if (!after || after.key !== settled.key || digests.sizeInBytes !== settled.size) {
        return 'skipped';
      }
      steps.push({ step: 'read', at: at(), outcome: 'ok' });
    }

    // what was recorded speaks for these contents, also when only the file's modified time changed since
    const matchOnly = amongCopies || (!!known?.sha256?.equals(digests.sha256) && isAnothers(recorded, owner));
    const wasDeleted = leftAsDeleted && !!known.sha256?.equals(digests.sha256);
    const placed = (placement: Exclude<UntrackedPlacement, { outcome: 'no-match' }>) =>
      placedAs({ ...about, sha1: digests.sha1, sha256: digests.sha256 }, placement, steps);
    const place = (options: Parameters<MediaHealthService['placeUntrackedFile']>[5]) =>
      this.mediaHealthService.placeUntrackedFile(
        owner ?? null,
        path,
        settled.mtime,
        digests,
        owner ? (added.get(owner.id) ?? 0) : 0,
        { ...options, ...(wasDeleted && { wasDeleted }) },
      );
    /** The row stays as it is, for the file as it is now. */
    const keep = async (): Promise<Sorted> => {
      if (!unchanged && amongCopies) {
        // remembered as only read, so the next check compares it without reading it again
        await this.foundFileRepository.remember({
          path,
          sizeInBytes: settled.size,
          modifiedAt: settled.mtime,
          sha1: digests.sha1,
          sha256: digests.sha256,
        });
      } else if (!unchanged) {
        await this.foundFileRepository.keepAsModified({ path, sha256: digests.sha256, modifiedAt: settled.mtime });
      }
      return known?.outcome === 'needs' ? 'needs' : 'skipped';
    };
    if (!putBack && matchOnly) {
      // FL-2458: whose it is is recorded already, or it is not listed at all
      return keep();
    }
    // FL-2458: the same file that would not open does not open now: it is not decoded again at every check
    const wontOpen = unchanged && known.reason === ('wont-open' satisfies FoundFileReason);
    // FL-2458: with putting back switched off the file is only compared, to learn whose photo it is
    const placement = await place(
      putBack
        ? {
            checkOpens: true,
            onBack: (back, trx) => this.foundFileRepository.upsertSorted(placed(back), known, trx),
            ...(unchanged && { remembered: true }),
            ...((matchOnly || wontOpen) && { matchOnly: true }),
          }
        : { compareOnly: true },
    );
    const ownerId = ownerOf(placement, about.ownerId);
    if (wasDeleted && placement.outcome === 'spare' && ownerId !== known.ownerId) {
      // FL-2458: another account has the photo too, but the file stays the account's that deleted it
      return keep();
    }
    if (!putBack && placement.outcome !== 'was-deleted') {
      if (unchanged && !readBySearch) {
        if (ownerId !== about.ownerId && ownerId !== known.ownerId) {
          return record({ ...this.remembered(known), ownerId }, known.outcome === 'needs' ? 'needs' : 'skipped');
        }
        return keep();
      }
      // FL-1537: switched off, so the file is read and remembered, and waits to be asked
      return record(
        {
          ...about,
          ownerId,
          sha1: digests.sha1,
          sha256: digests.sha256,
          outcome: 'needs',
          reason: 'asked' satisfies FoundFileReason,
          assetId: null,
          previousPath: null,
          steps,
        },
        'needs',
      );
    }

    if (placement.outcome === 'no-match') {
      return keep();
    }
    if (placement.outcome === 'back') {
      // recorded with the restore (`onBack`)
      return 'back';
    }
    if (placement.outcome === 'added' && owner) {
      added.set(owner.id, (added.get(owner.id) ?? 0) + digests.sizeInBytes);
    }
    const { outcome, reason } = OUTCOME[placement.outcome];
    if (unchanged && known.outcome === outcome && known.reason === reason && known.ownerId === ownerId) {
      // the same file with the same answer: nothing new to remember
      return outcome;
    }
    return record(placed(placement), outcome);
  }

  /**
   * FL-1537: the files Frameleaf makes itself, among what the check found. A preview or playback copy
   * whose photo is gone is deleted; an XMP file beside an original of the same name becomes that photo's.
   * Neither is a finding. One file's failure is its own.
   */
  private async tidy(paths: string[], originalRoots: string[], placed: string[], clearPreviews: boolean) {
    // a face picture is named after a person, not a photo, so it is left alone
    const previews = clearPreviews
      ? paths.flatMap((path) => {
          const made = madeFile(path);
          return made?.kind === 'photo' ? [{ path, id: made.id }] : [];
        })
      : [];
    const sidecars = paths.filter(
      (path) => path.toLowerCase().endsWith('.xmp') && originalRoots.some((root) => isPathWithin(root, path)),
    );
    if (previews.length === 0 && sidecars.length === 0) {
      return;
    }
    let cleared = 0;
    let joined = 0;
    const tidied = async (path: string, reason: FoundFileReason, size: number, mtime: Date, assetId: string) => {
      await this.foundFileRepository.upsert({
        path,
        sizeInBytes: size,
        modifiedAt: mtime,
        sha1: null,
        sha256: null,
        outcome: 'tidied',
        reason,
        ownerId: null,
        assetId,
        previousPath: null,
        steps: [{ step: reason === 'preview' ? 'cleared' : 'joined', at: now() }],
      });
      placed.push(path);
    };

    const present = await this.foundFileRepository.existingAssetIds(previews.map(({ id }) => id));
    for (const { path, id } of previews) {
      if (present.has(id)) {
        continue;
      }
      try {
        // a preview written moments ago may be of a photo that is still arriving
        const settled = await this.mediaHealthService.settledUntrackedFile(path);
        if (!settled) {
          continue;
        }
        await this.physicalFileRepository.deleteUnreferencedPath(path, () => this.storageRepository.unlink(path));
        if (await this.storageRepository.checkFileExists(path)) {
          continue;
        }
        await tidied(path, 'preview', settled.size, settled.mtime, id);
        cleared++;
      } catch (error) {
        executionSignal()?.throwIfAborted();
        this.logger.warn(`Could not clear the preview ${path}: ${getErrorMessage(error)}`);
      }
    }

    const joinedPaths = new Set<string>();
    const join = async (asset: { id: string }, path: string) => {
      try {
        if (await isLockedPath(path)) {
          return;
        }
        const settled = await this.mediaHealthService.settledUntrackedFile(path);
        if (!settled) {
          return;
        }
        await this.assetRepository.upsertFile({ assetId: asset.id, type: AssetFileType.Sidecar, path });
        await this.jobRepository.queue({ name: JobName.SidecarCheck, data: { id: asset.id } });
        await tidied(path, 'sidecar', settled.size, settled.mtime, asset.id);
        joinedPaths.add(path);
        joined++;
      } catch (error) {
        executionSignal()?.throwIfAborted();
        this.logger.warn(`Could not join the XMP file ${path} to its photo: ${getErrorMessage(error)}`);
      }
    };

    // `photo.jpg.xmp` beside `photo.jpg`, the name Frameleaf and Immich write
    const beside = new Map(sidecars.map((path) => [path.slice(0, -'.xmp'.length), path]));
    const taken = new Set<string>();
    for (const asset of await this.foundFileRepository.assetsWithoutSidecar(beside.keys().toArray())) {
      taken.add(asset.originalPath);
      await join(asset, beside.get(asset.originalPath)!);
    }

    // FL-1579: `photo.xmp` beside `photo.jpg`, the name other programs write. It says nothing of the
    // photo's ending, so it is joined only when exactly one photo in the folder has that name and has no
    // XMP file of its own; with two (`photo.jpg` and `photo.mov`) nobody can say whose it is.
    const stems = beside
      .keys()
      .filter((stem) => !taken.has(stem) && !mimeTypes.isAsset(stem))
      .toArray();
    for (let index = 0; index < stems.length; index += STEM_BATCH) {
      const named = Map.groupBy(
        await this.foundFileRepository.assetsNamed(stems.slice(index, index + STEM_BATCH), ASSET_ENDINGS),
        ({ stem }) => stem,
      );
      for (const [stem, assets] of named) {
        if (assets.length === 1 && !assets[0].hasSidecar) {
          await join(assets[0], beside.get(stem)!);
        }
      }
    }

    // FL-2468: XMP files that were not joined may be unmatched leftovers (no photo of that name in any
    // library, Trash and missing included, or beside them on the drive). They wait for one Remove all.
    const remainingSidecars = sidecars.filter((path) => !joinedPaths.has(path));
    const leftovers = await this.recordLeftoverSidecars(remainingSidecars);
    if (cleared > 0 || joined > 0 || leftovers > 0) {
      this.logger.log(
        `Tidied ${cleared} preview(s) of photos that are gone, joined ${joined} XMP file(s), and recorded ${leftovers} leftover XMP file(s)`,
      );
    }
  }

  /**
   * FL-2468: inspect XMP files that were not joined to an active sidecar-less photo.
   * Unmatched means no photo of that name in the library (Trash and missing included) or beside it on the drive.
   */
  private async recordLeftoverSidecars(sidecars: string[]): Promise<number> {
    if (sidecars.length === 0) {
      return 0;
    }
    const exactStems: string[] = [];
    const bareStems: string[] = [];
    for (const path of sidecars) {
      const stem = path.slice(0, -'.xmp'.length);
      if (mimeTypes.isAsset(stem)) {
        exactStems.push(stem);
      } else {
        bareStems.push(stem);
      }
    }
    const inLibrary = new Set<string>(await this.foundFileRepository.anyAssetsAtPaths(exactStems));
    for (let index = 0; index < bareStems.length; index += STEM_BATCH) {
      for (const stem of await this.foundFileRepository.anyAssetsNamed(
        bareStems.slice(index, index + STEM_BATCH),
        ASSET_ENDINGS,
      )) {
        inLibrary.add(stem);
      }
    }

    const dirCache = new Map<string, string[] | null>();
    const unmatched: string[] = [];
    const matchedNow: string[] = [];
    for (const path of sidecars) {
      const stem = path.slice(0, -'.xmp'.length);
      if (inLibrary.has(stem)) {
        matchedNow.push(path);
        continue;
      }
      const onDisk = await this.hasPhotoBesideOnDisk(path, dirCache);
      if (onDisk === true) {
        matchedNow.push(path);
      } else if (onDisk === false) {
        unmatched.push(path);
      }
      // onDisk === null means the directory could not be read: fail closed and do not record as leftover
    }

    if (matchedNow.length > 0) {
      await this.foundFileRepository.deleteByPaths(matchedNow, 'leftover');
    }
    if (unmatched.length === 0) {
      return 0;
    }

    const [allUsers, existing] = await Promise.all([
      this.userRepository.getList({ withDeleted: true }),
      this.foundFileRepository.getByPaths(unmatched),
    ]);
    const folderOwners = allUsers.map((user) => ({ id: user.id, folders: accountFolders(user) }));
    const known = new Map(existing.map((file) => [file.path, file]));
    let recorded = 0;
    for (const path of unmatched) {
      try {
        if (await isLockedPath(path)) {
          continue;
        }
        const settled = await this.mediaHealthService.settledUntrackedFile(path);
        if (!settled) {
          continue;
        }
        const ownerId = ownerOfFolder(folderOwners, path)?.id ?? null;
        const prev = known.get(path);
        if (
          prev &&
          prev.outcome === 'leftover' &&
          prev.ownerId === ownerId &&
          Number(prev.sizeInBytes) === settled.size &&
          new Date(prev.modifiedAt).getTime() === settled.mtime.getTime()
        ) {
          continue;
        }
        await this.foundFileRepository.upsert({
          path,
          sizeInBytes: settled.size,
          modifiedAt: settled.mtime,
          sha1: null,
          sha256: null,
          outcome: 'leftover',
          reason: null,
          ownerId,
          assetId: null,
          previousPath: null,
          steps: [{ step: 'found', at: now() }],
        });
        recorded++;
      } catch (error) {
        executionSignal()?.throwIfAborted();
        this.logger.warn(`Could not record leftover XMP file ${path}: ${getErrorMessage(error)}`);
      }
    }
    return recorded;
  }

  /**
   * FL-2468: whether any photo/video of the matching name sits beside `xmpPath` on the drive.
   * Returns `null` when the folder cannot be read so callers fail closed and keep the file.
   */
  private async hasPhotoBesideOnDisk(xmpPath: string, dirCache: Map<string, string[] | null>): Promise<boolean | null> {
    const dir = dirname(xmpPath);
    let entries = dirCache.get(dir);
    if (entries === undefined) {
      try {
        entries = await this.storageRepository.readdir(dir);
      } catch {
        entries = null;
      }
      dirCache.set(dir, entries);
    }
    if (entries === null) {
      return null;
    }
    const stemPath = xmpPath.slice(0, -'.xmp'.length);
    const stemName = basename(stemPath);
    if (mimeTypes.isAsset(stemPath)) {
      return entries.includes(stemName);
    }
    return entries.some((entry) => {
      if (!mimeTypes.isAsset(entry)) {
        return false;
      }
      const ext = extname(entry);
      return ext.length > 0 && entry.slice(0, -ext.length) === stemName;
    });
  }

  /** FL-2468: whether any photo of the matching name exists in the library (Trash and missing included). */
  private async hasLibraryPhotoForSidecar(xmpPath: string): Promise<boolean> {
    const stem = xmpPath.slice(0, -'.xmp'.length);
    if (mimeTypes.isAsset(stem)) {
      return (await this.foundFileRepository.anyAssetsAtPaths([stem])).has(stem);
    }
    return (await this.foundFileRepository.anyAssetsNamed([stem], ASSET_ENDINGS)).has(stem);
  }

  /** FL-1537: how many found files each outcome holds, and the groups that wait for a decision. */
  async getSummary(): Promise<FoundFilesSummaryResponseDto> {
    const counts = await this.foundFileRepository.counts();
    const of = (outcome: FoundFileOutcome, reason?: FoundFileReason) =>
      counts.filter((row) => row.outcome === outcome && (!reason || row.reason === reason));
    const total = (rows: typeof counts, key: 'count' | 'sizeInBytes' = 'count') =>
      rows.reduce((sum, row) => sum + row[key], 0);
    const groups = await this.foundFileRepository.needsGroups();
    return {
      back: total(of('back')),
      added: total(of('added')),
      spare: total(of('spare')),
      spareSizeInBytes: total(of('spare'), 'sizeInBytes'),
      needs: total(of('needs')),
      left: total(of('left')),
      leftovers: total(of('leftover')),
      leftoverSizeInBytes: total(of('leftover'), 'sizeInBytes'),
      tidied: {
        previews: total(of('tidied', 'preview')),
        previewSizeInBytes: total(of('tidied', 'preview'), 'sizeInBytes'),
        sidecars: total(of('tidied', 'sidecar')),
      },
      groups: groups.map((group) => ({ ...group, reason: group.reason as FoundFilesSummaryGroupReason })),
    };
  }

  async list(auth: AuthDto, dto: FoundFileListDto): Promise<FoundFileListResponseDto> {
    const size = dto.size ?? 100;
    const files = await this.foundFileRepository.list({ ...dto, size });
    return {
      items: files.map((file) => this.map(auth, file)),
      nextCursor: files.length === size ? files.at(-1)!.id : null,
    };
  }

  async listLeftovers(auth: AuthDto, dto: FoundFileLeftoverListDto): Promise<FoundFileLeftoverListResponseDto> {
    const size = dto.size ?? 100;
    const files = await this.foundFileRepository.list({ outcome: 'leftover', cursor: dto.cursor, size });
    return {
      items: files.map((file) => ({
        id: file.id,
        fileName: basename(file.path),
        path: file.path,
        sizeInBytes: Number(file.sizeInBytes),
        ownerId: file.effectiveOwnerId,
        viewable: this.viewable(auth, file),
        modifiedAt: new Date(file.modifiedAt).toISOString(),
        sortedAt: new Date(file.sortedAt).toISOString(),
      })),
      nextCursor: files.length === size ? files.at(-1)!.id : null,
    };
  }

  async get(auth: AuthDto, id: string): Promise<FoundFileDetailResponseDto> {
    const file = await this.find(id);
    if (this.viewable(auth, file)) {
      return { ...this.map(auth, file), previousPath: file.previousPath, steps: file.steps };
    }
    // FL-2458: where another account's photo was names that account's folder and file
    const steps = file.steps.map((step) => {
      const { previousPath: _previousPath, ...facts } = step.facts ?? {};
      return step.facts ? { ...step, facts } : step;
    });
    return { ...this.map(auth, file), previousPath: null, steps };
  }

  /** The file itself, for its picture. Another account's file is never sent to an administrator. */
  async getFile(auth: AuthDto, id: string): Promise<FileDownloadResponse> {
    const file = await this.find(id);
    this.requireViewable(auth, file);
    return new FileDownloadResponse({
      path: file.path,
      fileName: basename(file.path),
      contentType: mimeTypes.lookup(file.path),
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  /**
   * Undo what was done by itself. A file that went back under a missing photo: the photo points where
   * it did before, and is missing again. A file that was added: the photo leaves the library. Either
   * way the file stays on the drive, untouched, and is not sorted again while it is the same file.
   * FL-2458: refused while another photo uses the same file (the identical-files check stored it once).
   * FL-2054: a photo's file the storage template has moved since is left where it is now; the file's row
   * moves with it, and the answer names that place.
   */
  async undo(auth: AuthDto, id: string): Promise<FoundFileDetailResponseDto> {
    const file = await this.find(id);
    this.requireViewable(auth, file);
    /** FL-1579: where the file is now, when the photo it became was moved to its dated folder since. */
    let movedTo: string | undefined;
    /** How the file is remembered from now on: left alone, where it is. */
    let left: FoundFileWrite = {
      ...this.remembered(file),
      outcome: 'left',
      reason: null,
      steps: [...file.steps, { step: 'undone', at: now(), facts: { was: file.outcome } }],
    };
    if (file.outcome === 'back' && file.assetId && file.previousPath) {
      if (await this.foundFileRepository.hasActiveSamePhotoConfirmation?.(file.id)) {
        throw new BadRequestException(
          'Undo this match from Same Photo? so the photo’s prior checksum and decision are restored together',
        );
      }
      const asset = await this.assetRepository.getById(file.assetId);
      if (asset?.isLocked) {
        // FL-721: its file may be sealed by now, and is its owner's to decide about
        throw new BadRequestException('This photo is Locked now, so putting its file back cannot be undone from here');
      }
      if (asset && (await this.isMovedSince(file, asset))) {
        movedTo = asset.originalPath;
      }
      const foundPath = movedTo ?? file.path;
      // FL-2458: when the file was moved to the very place the photo pointed to before, the photo points to where
      // the file was found: nothing is there, so it is missing again
      const previousPath = movedTo === file.previousPath ? file.path : file.previousPath;
      if (movedTo) {
        left = await this.leftAt({ ...file, previousPath }, movedTo);
      }
      const { id: foundId, assetId } = file;
      // FL-2458: together, or a photo that is missing again could neither be put back nor undone
      const reverted = await this.foundFileRepository.transaction(async (trx) => {
        if (!(await this.physicalFileRepository.revertRestoredOriginal({ assetId, foundPath, previousPath }, trx))) {
          return false;
        }
        await this.foundFileRepository.upsert(left, trx);
        if (movedTo) {
          await this.foundFileRepository.delete(foundId, trx);
        }
        return true;
      });
      if (!reverted) {
        if (asset?.originalPath === foundPath) {
          await this.refuseWhileShared(auth, assetId);
        }
        throw new BadRequestException('The photo has changed since this file was put back');
      }
    } else if (file.outcome === 'added' && file.assetId) {
      const asset = await this.assetRepository.getById(file.assetId);
      if (asset?.isLocked) {
        // FL-721: its file may be sealed by now; taking it out would leave only what nobody can open
        throw new BadRequestException('This photo is Locked now and cannot be taken out of the library from here');
      }
      if (asset) {
        // FL-2458: the file is another photo's too, so it is not one to leave alone on the drive
        await this.refuseWhileShared(auth, asset.id);
      }
      if (asset && asset.originalPath !== file.path) {
        // the photo's file was moved to its dated folder since: that is the file to leave alone now
        movedTo = asset.originalPath;
        left = await this.leftAt(file, movedTo);
        await this.foundFileRepository.upsert(left);
      }
      if (asset) {
        // out of the library for good, and its file is kept: only what Frameleaf made from it goes
        await this.assetRepository.updateAll([asset.id], { deletedAt: new Date(), status: AssetStatus.Deleted });
        await this.jobRepository.queue({ name: JobName.AssetDelete, data: { id: asset.id, deleteOnDisk: false } });
      }
      // FL-2054: a file that is no longer where it was found has no row there: one file, one row, and the count
      // stays right. A second row for the old path would be a file nobody can sort again.
      await (movedTo ? this.foundFileRepository.delete(file.id) : this.foundFileRepository.upsert(left));
    } else {
      throw new BadRequestException('Nothing was done with this file that can be undone');
    }
    // the answer is the file that is left on the drive, which is the one that can be sorted again
    const [moved] = movedTo ? await this.foundFileRepository.getByPaths([movedTo]) : [];
    return this.get(auth, moved?.id ?? id);
  }

  /** FL-2465: says why, and which photo it is only when it is one of the person's own that they can see. */
  private async refuseWhileShared(auth: AuthDto, assetId: string): Promise<void> {
    if (await this.physicalFileRepository.isOriginalShared(assetId)) {
      const usedBy = await this.physicalFileRepository.getOwnOriginalSharer(auth, assetId);
      throw new ConflictException({
        message: 'Another photo uses the same file',
        code: 'original_shared',
        ...(usedBy && { usedBy }),
      });
    }
  }

  /**
   * FL-2458: whether the photo's file is the found file, moved since: nothing is where it was found, and the
   * photo's file is there with the contents it had. Any other file is not the one that was put back.
   */
  private async isMovedSince(file: FoundFile, asset: { originalPath: string; checksum: Buffer }): Promise<boolean> {
    return (
      asset.originalPath !== file.path &&
      [file.sha1, file.sha256].some((digest) => digest?.equals(asset.checksum)) &&
      !(await this.storageRepository.checkFileExists(file.path)) &&
      (await this.storageRepository.checkFileExists(asset.originalPath))
    );
  }

  /** How the file is remembered when it is left alone at `path`, where it was moved to since it was found. */
  private async leftAt(file: FoundFile, path: string): Promise<FoundFileWrite> {
    const stat = await this.storageRepository.stat(path);
    return {
      ...this.remembered(file),
      path,
      sizeInBytes: stat.size,
      modifiedAt: stat.mtime,
      outcome: 'left',
      steps: [
        ...file.steps,
        { step: 'undone', at: now(), facts: { was: file.outcome, foundAt: file.path, movedTo: path } },
      ],
    };
  }

  /**
   * FL-1579: sort a file that was left alone again, at a person's word. It is placed as a file found
   * for the first time would be, from the contents that were read: back under a photo that is missing,
   * added as a new photo, a spare copy, or waiting. Asked for by hand, so it does not wait for the
   * switch that puts found photos back by themselves.
   */
  async sortAgain(auth: AuthDto, id: string): Promise<FoundFileDetailResponseDto> {
    const file = await this.find(id);
    this.requireViewable(auth, file);
    if (file.outcome !== 'left') {
      throw new BadRequestException('Only a file that was left alone can be sorted again');
    }
    const settled = await this.unchanged(file);
    if (!settled || !file.sha1 || !file.sha256 || (await isLockedPath(file.path))) {
      // a file that changed is a new file to the nightly check, which sorts it by itself
      throw new BadRequestException('The file has changed or is gone since it was read');
    }
    const was = file.assetId ? await this.assetRepository.getById(file.assetId) : undefined;
    if (was?.status === AssetStatus.Deleted) {
      // taken out a moment ago and not gone yet: sorted now, the file would be called a copy of it
      throw new BadRequestException('The photo this file was is still leaving the library. Try again in a moment');
    }
    const owners = await this.owners();
    const folderOwner = ownerOfFolder(owners, file.path);
    if (folderOwner?.deletedAt) {
      throw new BadRequestException('This account is being deleted');
    }
    const owner = folderOwner ?? (file.ownerId ? await this.userRepository.get(file.ownerId, {}) : undefined);
    const again = (placement: Exclude<UntrackedPlacement, { outcome: 'no-match' }>) =>
      placedAs({ ...this.remembered(file), ownerId: owner?.id ?? file.ownerId }, placement, [
        ...file.steps,
        { step: 'again', at: now() },
      ]);
    const placement = await this.mediaHealthService.placeUntrackedFile(
      owner ?? null,
      file.path,
      settled.mtime,
      { sha1: file.sha1, sha256: file.sha256, sizeInBytes: settled.size },
      0,
      {
        byPerson: true,
        remembered: true,
        checkOpens: true,
        onBack: (back, trx) => this.foundFileRepository.upsertSorted(again(back), file, trx),
        ...((isAmongCopies(file.path) || isAnothers(file.ownerId, owner)) && {
          matchOnly: true,
        }),
      },
    );
    if (placement.outcome === 'no-match') {
      return this.get(auth, id);
    }
    const { outcome } = OUTCOME[placement.outcome];
    if (placement.outcome !== 'back' && !(await this.foundFileRepository.upsertSorted(again(placement), file))) {
      return this.get(auth, id);
    }
    if (outcome === 'back' || outcome === 'added') {
      await this.integrityRepository.deleteUntrackedByPaths([file.path]);
    }
    return this.get(auth, id);
  }

  /**
   * FL-2466: add one file that was Left Alone directly to its owner's library as a new photo, skipping
   * matching with missing or damaged photos. Refused when the file changed, is Locked, is already a photo's
   * file, has the same contents as a photo in that library, won't open, or exceeds storage quota.
   */
  async addToLibrary(auth: AuthDto, id: string): Promise<FoundFileDetailResponseDto> {
    const file = await this.find(id);
    this.requireViewable(auth, file);
    if (file.outcome !== 'left') {
      throw new BadRequestException('Only a file that was left alone can be added to the library');
    }
    if (isAmongCopies(file.path)) {
      throw new BadRequestException('A file in the previews or playback copies folder cannot be added as a photo');
    }
    const settled = await this.unchanged(file);
    if (!settled || !file.sha1 || !file.sha256 || (await isLockedPath(file.path))) {
      throw new BadRequestException('The file has changed or is gone since it was read');
    }
    const was = file.assetId ? await this.assetRepository.getById(file.assetId) : undefined;
    if (was?.status === AssetStatus.Deleted) {
      throw new BadRequestException('The photo this file was is still leaving the library. Try again in a moment');
    }
    const owners = await this.owners();
    const folderOwner = ownerOfFolder(owners, file.path);
    if (folderOwner?.deletedAt) {
      throw new BadRequestException('This account is being deleted');
    }
    const owner = folderOwner ?? (file.ownerId ? await this.userRepository.get(file.ownerId, {}) : undefined);
    if (!owner || isAnothers(file.ownerId, owner)) {
      throw new BadRequestException('This file does not belong to an account');
    }
    if ((await this.integrityRepository.getTrackedPaths([file.path])).length > 0) {
      throw new ConflictException('This file is already a photo in the library');
    }
    const result = await this.mediaHealthService.addUntrackedFile(owner, file.path, settled.mtime, {
      sha1: file.sha1,
      sha256: file.sha256,
      sizeInBytes: settled.size,
    });
    switch (result.outcome) {
      case 'changed': {
        throw new BadRequestException('The file has changed or is gone since it was read');
      }
      case 'locked': {
        throw new ConflictException('This file belongs to a Locked photo');
      }
      case 'already-tracked': {
        throw new ConflictException('This file is already a photo in the library');
      }
      case 'duplicate': {
        throw new ConflictException('A photo with the same contents is already in this library');
      }
      case 'wont-open': {
        throw new BadRequestException('This file will not open as a photo or video');
      }
      case 'over-limit': {
        throw new ConflictException('This account does not have enough storage for this file');
      }
      case 'added': {
        await this.foundFileRepository.upsert({
          ...this.remembered(file),
          ownerId: owner.id,
          outcome: 'added',
          reason: null,
          assetId: result.assetId,
          previousPath: null,
          steps: [...file.steps, { step: 'added', at: now() }],
        });
        await this.integrityRepository.deleteUntrackedByPaths([file.path]);
        return this.get(auth, id);
      }
    }
  }

  /**
   * FL-1579: the files that won't open, as they are, in one archive: a group's (an account's, or a
   * folder's that no account uses), or all of them. Only files the person asking may see are sent, so
   * another account's are left out, as are files that cannot be read at all and sealed Locked files.
   */
  async downloadWontOpen(auth: AuthDto, dto: FoundFilesArchiveDto): Promise<Readable> {
    const names = new Map<string, number>();
    const entries: { path: string; name: string }[] = [];
    let cursor: string | undefined;
    do {
      const files = await this.foundFileRepository.list({
        outcome: 'needs',
        reason: 'wont-open',
        folder: dto.folder,
        ownerId: dto.ownerId,
        cursor,
        size: ARCHIVE_PAGE,
      });
      for (const file of files) {
        if (
          entries.length < ARCHIVE_LIMIT &&
          this.viewable(auth, file) &&
          (await this.storageRepository.checkFileExists(file.path, constants.R_OK)) &&
          !(await isLockedPath(file.path))
        ) {
          entries.push({ path: file.path, name: nextArchiveName(names, basename(file.path)) });
        }
      }
      cursor = files.length === ARCHIVE_PAGE && entries.length < ARCHIVE_LIMIT ? files.at(-1)!.id : undefined;
    } while (cursor);
    if (entries.length === 0) {
      throw new NotFoundException('None of these files can be downloaded');
    }
    const zip = this.storageRepository.createZipStream();
    for (const { path, name } of entries) {
      zip.addFile(path, name);
    }
    void zip.finalize().catch((error: Error) => zip.stream.destroy(error));
    return zip.stream;
  }

  /**
   * One decision for a group of files that wait: the account a folder's files go to, adding over an
   * account's storage limit this once, or sorting what was held back while putting back was off. A
   * batch per call; the caller asks again with `nextCursor` until it is null.
   */
  async resolve(dto: FoundFilesResolveDto): Promise<FoundFilesResolveResponseDto> {
    if (dto.reason === 'no-owner' && (!dto.ownerId || !dto.folder)) {
      throw new BadRequestException('Choose the folder and the account its photos go to');
    }
    const files = await this.foundFileRepository.list({
      outcome: 'needs',
      reason: dto.reason,
      folder: dto.reason === 'no-owner' ? dto.folder : undefined,
      ownerId: dto.reason === 'no-owner' ? undefined : dto.ownerId,
      cursor: dto.cursor,
      size: DECIDE_BATCH,
    });
    const owners = await this.owners();
    const users = new Map(owners.map((user) => [user.id, user]));
    if (dto.reason === 'no-owner' && (!users.has(dto.ownerId!) || users.get(dto.ownerId!)!.deletedAt)) {
      throw new BadRequestException('That account is not on this server');
    }
    const result = { back: 0, added: 0, spare: 0, waiting: 0, skipped: 0 };
    const added = new Map<string, number>();
    for (const file of files) {
      try {
        const recorded = await this.recordedOwner(file, owners);
        const folderOwner = ownerOfFolder(owners, file.path);
        const ownerId = dto.reason === 'no-owner' ? dto.ownerId! : (recorded ?? folderOwner?.id);
        const owner = ownerId ? users.get(ownerId) : undefined;
        if (folderOwner?.deletedAt || owner?.deletedAt) {
          result.skipped++;
          continue;
        }
        const settled = await this.unchanged(file);
        if (!settled || !file.sha1 || !file.sha256 || (await isLockedPath(file.path))) {
          result.skipped++;
          continue;
        }
        const decided = (placement: Exclude<UntrackedPlacement, { outcome: 'no-match' }>) =>
          placedAs({ ...this.remembered(file), ownerId: owner?.id ?? recorded }, placement, [
            ...file.steps,
            { step: 'decided', at: now(), facts: { decision: dto.reason } },
          ]);
        const placement = await this.mediaHealthService.placeUntrackedFile(
          owner ?? null,
          file.path,
          settled.mtime,
          { sha1: file.sha1, sha256: file.sha256, sizeInBytes: settled.size },
          owner ? (added.get(owner.id) ?? 0) : 0,
          {
            byPerson: true,
            remembered: true,
            onBack: (back, trx) => this.foundFileRepository.upsertSorted(decided(back), file, trx),
            // the decision was about the recorded account's limit, not that of another the file goes to
            ignoreQuota: dto.reason === 'over-limit' && recorded === owner?.id,
            checkOpens: true,
            // with no-owner a person picked the account the file goes to
            ...((isAmongCopies(file.path) ||
              (dto.reason !== 'no-owner' && isAnothers(recorded, folderOwner ?? owner))) && { matchOnly: true }),
          },
        );
        if (placement.outcome === 'no-match') {
          result.waiting++;
          continue;
        }
        const { outcome, reason } = OUTCOME[placement.outcome];
        if (outcome === 'needs' && reason === file.reason) {
          result.waiting++;
          continue;
        }
        if (placement.outcome === 'added' && owner) {
          added.set(owner.id, (added.get(owner.id) ?? 0) + settled.size);
        }
        if (placement.outcome !== 'back' && !(await this.foundFileRepository.upsertSorted(decided(placement), file))) {
          result.skipped++;
          continue;
        }
        if (outcome === 'back' || outcome === 'added') {
          await this.integrityRepository.deleteUntrackedByPaths([file.path]);
        }
        result[outcome === 'needs' || outcome === 'left' ? 'waiting' : outcome]++;
      } catch (error) {
        result.skipped++;
        this.logger.warn(`Could not sort found file ${file.path}: ${getErrorMessage(error)}`);
      }
    }
    return { ...result, nextCursor: files.length === DECIDE_BATCH ? files.at(-1)!.id : null };
  }

  /**
   * Delete spare copies. Each is deleted only after the photo it copies is shown to be in a library,
   * with the same contents, and to open; the copy itself must be the file that was read. A copy that
   * fails any of that is kept.
   */
  async deleteSpares(dto: FoundFilesDeleteSpareDto): Promise<FoundFilesDeleteSpareResponseDto> {
    const files = dto.ids
      ? (await Promise.all(dto.ids.map((id) => this.foundFileRepository.get(id)))).filter(
          (file): file is FoundFileListed => file?.outcome === 'spare',
        )
      : await this.foundFileRepository.list({ outcome: 'spare', cursor: dto.cursor, size: DELETE_BATCH });
    const result = { deleted: 0, freedBytes: 0, kept: 0 };
    for (const file of files) {
      try {
        if (await this.deleteSpare(file)) {
          result.deleted++;
          result.freedBytes += Number(file.sizeInBytes);
        } else {
          result.kept++;
        }
      } catch (error) {
        result.kept++;
        this.logger.warn(`Kept the spare copy ${file.path}: ${getErrorMessage(error)}`);
      }
    }
    return { ...result, nextCursor: !dto.ids && files.length === DELETE_BATCH ? files.at(-1)!.id : null };
  }

  private async deleteSpare(file: FoundFile): Promise<boolean> {
    const settled = await this.unchanged(file);
    if (!settled || !file.sha1 || !file.sha256 || (await isLockedPath(file.path))) {
      return false;
    }
    if ((await this.integrityRepository.getTrackedPaths([file.path])).length > 0) {
      // something uses this very file now: it is no spare
      return false;
    }
    const expected = { sha1: file.sha1, sha256: file.sha256, sizeInBytes: settled.size };
    const copies = await this.assetRepository.getByChecksumsForAnyOwner([file.sha1, file.sha256]);
    let kept = false;
    for (const asset of copies) {
      if (asset.deletedAt || asset.status !== AssetStatus.Active || asset.originalPath === file.path) {
        continue;
      }
      const check = await this.mediaIntegrityService.validate({
        path: asset.originalPath,
        originalFileName: basename(asset.originalPath),
        type: mimeTypes.assetType(asset.originalPath),
        expected,
        deep: true,
      });
      if (check.status === 'healthy') {
        kept = true;
        break;
      }
    }
    if (!kept) {
      return false;
    }
    await this.physicalFileRepository.deleteUnreferencedPath(
      file.path,
      () => this.storageRepository.unlink(file.path),
      {
        trash: { move: (from, to) => moveFileWithin(this.storageRepository, from, to) },
      },
    );
    if (await this.storageRepository.checkFileExists(file.path)) {
      return false;
    }
    await this.foundFileRepository.delete(file.id);
    await this.integrityRepository.deleteUntrackedByPaths([file.path]);
    return true;
  }

  /**
   * FL-2468: download the signed-in person's own (and unowned) leftover XMP files in one archive.
   * Another account's files and sealed Locked files are always left out.
   */
  async downloadLeftovers(auth: AuthDto): Promise<Readable> {
    const names = new Map<string, number>();
    const entries: { path: string; name: string }[] = [];
    let cursor: string | undefined;
    do {
      const files = await this.foundFileRepository.list({
        outcome: 'leftover',
        cursor,
        size: ARCHIVE_PAGE,
      });
      for (const file of files) {
        if (
          entries.length < ARCHIVE_LIMIT &&
          this.viewable(auth, file) &&
          mimeTypes.isSidecar(file.path) &&
          (await this.storageRepository.checkFileExists(file.path, constants.R_OK)) &&
          !(await isLockedPath(file.path))
        ) {
          entries.push({ path: file.path, name: nextArchiveName(names, basename(file.path)) });
        }
      }
      cursor = files.length === ARCHIVE_PAGE && entries.length < ARCHIVE_LIMIT ? files.at(-1)!.id : undefined;
    } while (cursor);
    if (entries.length === 0) {
      throw new NotFoundException('None of these files can be downloaded');
    }
    const zip = this.storageRepository.createZipStream();
    for (const { path, name } of entries) {
      zip.addFile(path, name);
    }
    void zip.finalize().catch((error: Error) => zip.stream.destroy(error));
    return zip.stream;
  }

  /**
   * FL-2468: remove unmatched XMP files from the drive. Every file is rechecked at that moment:
   * nothing other than an unmatched XMP file (no photo of that name in the library, Trash and missing
   * included, or beside it on the drive) is ever removed by it.
   */
  async deleteLeftovers(dto: FoundFilesDeleteLeftoversDto): Promise<FoundFilesDeleteLeftoversResponseDto> {
    const files = await this.foundFileRepository.list({
      outcome: 'leftover',
      cursor: dto.cursor,
      size: DELETE_BATCH,
    });
    const originalRoots = [StorageFolder.Upload, StorageFolder.Library].map((folder) =>
      StorageCore.getBaseFolder(folder),
    );
    const dirCache = new Map<string, string[] | null>();
    const result = { deleted: 0, freedBytes: 0, kept: 0 };
    for (const file of files) {
      try {
        if (await this.deleteLeftover(file, originalRoots, dirCache)) {
          result.deleted++;
          result.freedBytes += Number(file.sizeInBytes);
        } else {
          result.kept++;
        }
      } catch (error) {
        result.kept++;
        this.logger.warn(`Kept the leftover file ${file.path}: ${getErrorMessage(error)}`);
      }
    }
    return { ...result, nextCursor: files.length === DELETE_BATCH ? files.at(-1)!.id : null };
  }

  private async deleteLeftover(
    file: FoundFile,
    originalRoots: string[],
    dirCache: Map<string, string[] | null>,
  ): Promise<boolean> {
    // Nothing other than an unmatched XMP file in the managed upload/library roots is ever removed here.
    if (
      file.outcome !== 'leftover' ||
      !mimeTypes.isSidecar(file.path) ||
      mimeTypes.isAsset(file.path) ||
      !originalRoots.some((root) => isPathWithin(root, file.path))
    ) {
      return false;
    }
    if (await isLockedPath(file.path)) {
      return false;
    }
    const settled = await this.unchanged(file);
    if (!settled) {
      return false;
    }
    if ((await this.integrityRepository.getTrackedPaths([file.path])).length > 0) {
      return false;
    }
    if (await this.hasLibraryPhotoForSidecar(file.path)) {
      return false;
    }
    // Fail closed: if a photo is beside it on disk OR the directory cannot be read, keep the file.
    if ((await this.hasPhotoBesideOnDisk(file.path, dirCache)) !== false) {
      return false;
    }
    await this.physicalFileRepository.deleteUnreferencedPath(file.path, () => this.storageRepository.unlink(file.path));
    if (await this.storageRepository.checkFileExists(file.path)) {
      return false;
    }
    await this.foundFileRepository.delete(file.id);
    await this.integrityRepository.deleteUntrackedByPaths([file.path]);
    return true;
  }

  /** The file as it is now, when it is still the file that was read; null when it changed or went. */
  private async unchanged(file: FoundFile) {
    const settled = await this.mediaHealthService.settledUntrackedFile(file.path);
    return settled &&
      settled.size === Number(file.sizeInBytes) &&
      settled.mtime.getTime() === new Date(file.modifiedAt).getTime()
      ? settled
      : null;
  }

  /** What is known about the file, to write back with a change. */
  private remembered(file: FoundFile) {
    const {
      id: _id,
      sortedAt: _sortedAt,
      effectiveOwnerId: _owner,
      revision: _revision,
      ...known
    } = file as FoundFileListed & FoundFileRead;
    return known;
  }

  private async find(id: string): Promise<FoundFileListed> {
    const file = await this.foundFileRepository.get(id);
    if (!file || file.outcome === 'tidied' || file.outcome === 'read') {
      throw new NotFoundException('Found file not found');
    }
    return file;
  }

  /** A file is its account's to see: its folder's account, else its photo's. One with neither is anyone's. */
  private viewable(auth: AuthDto, file: FoundFileListed): boolean {
    return !file.effectiveOwnerId || file.effectiveOwnerId === auth.user.id;
  }

  private requireViewable(auth: AuthDto, file: FoundFileListed): void {
    if (!this.viewable(auth, file)) {
      throw new ForbiddenException('This file belongs to another account');
    }
  }

  private map(auth: AuthDto, file: FoundFileListed): FoundFileResponseDto {
    return {
      id: file.id,
      fileName: basename(file.path),
      path: file.path,
      sizeInBytes: Number(file.sizeInBytes),
      outcome: file.outcome as FoundFileResponseDto['outcome'],
      reason: file.reason as FoundFileResponseDto['reason'],
      ownerId: file.effectiveOwnerId,
      assetId: file.assetId,
      viewable: this.viewable(auth, file),
      modifiedAt: new Date(file.modifiedAt).toISOString(),
      sortedAt: new Date(file.sortedAt).toISOString(),
    };
  }
}

type FoundFilesSummaryGroupReason = FoundFilesSummaryResponseDto['groups'][number]['reason'];
