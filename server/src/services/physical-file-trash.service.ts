import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { extname } from 'node:path';
import type {
  PhysicalFileTrashEntry,
  PhysicalFileTrashInput,
  PhysicalFileTrashResult,
} from 'src/repositories/physical-file-trash.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { Asset } from 'src/database.js';
import { OnEvent } from 'src/decorators.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  FileTrashEmptyResponseDto,
  FileTrashItemResponseDto,
  FileTrashListQueryDto,
  FileTrashResponseDto,
  FileTrashRestoreResponseDto,
} from 'src/dtos/physical-file-trash.dto.js';
import {
  AssetLockReason,
  AssetVisibility,
  ChecksumAlgorithm,
  FrameleafWorker,
  JobName,
  StorageFolder,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { IdenticalFilesService } from 'src/services/identical-files.service.js';
import { isAssetChecksumConstraint } from 'src/utils/database.js';
import { libraryHoldsFile, moveFileWithin, storedCopyChecks, verifyStoredCopy } from 'src/utils/file-trash.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { getLockedOwnerId } from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';

/**
 * Library Care → Unused files (universal storage, spec §3.5; "file trash" until FL-416). Originals reach it
 * through the reference-counted delete (`deleteUnreferencedPath` with `trash`) and leave only through the
 * server owner: restored into their last owner's library, or deleted permanently. FL-416: the server owner
 * (the first administrator, `utils/server-owner`) is the only one who may list, restore or empty it.
 */
/** Files read per page while Unused files is emptied. */
const EMPTY_BATCH = 200;

@Injectable()
export class PhysicalFileTrashService extends BaseService {
  @Inject(IdenticalFilesService) private identicalFiles!: IdenticalFilesService;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    return this.recoverMoves();
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup' })
  async recoverMoves() {
    try {
      const deferred = await this.physicalFileTrashRepository.recoverMoves((from, to) => this.move(from, to));
      if (deferred) this.logger.warn(`${deferred} interrupted file trash moves need review; all copies retained`);
    } catch (error) {
      this.logger.warn(`File trash recovery deferred: ${error}`);
    }
  }

  /**
   * Moves one unreferenced original into the file trash, for callers that release originals themselves
   * (the universal storage migration). Nothing changes while anything references the path.
   */
  trashOriginal(input: PhysicalFileTrashInput): Promise<PhysicalFileTrashResult> {
    return this.physicalFileTrashRepository.trash(input, (from, to) => this.move(from, to));
  }

  async list(auth: AuthDto, { page, size }: FileTrashListQueryDto): Promise<FileTrashResponseDto> {
    await this.requireServerOwner(auth);
    const { items, total, totalBytes } = await this.physicalFileTrashRepository.list({
      skip: (page - 1) * size,
      take: size,
      lockedOwnerId: getLockedOwnerId(auth),
    });
    const ownerIds = [...new Set(items.map(({ lastOwnerId }) => lastOwnerId).filter((id): id is string => !!id))];
    const names = new Map<string, string>();
    for (const ownerId of ownerIds) {
      const owner = await this.userRepository.get(ownerId, { withDeleted: false });
      if (owner) {
        names.set(ownerId, owner.name);
      }
    }
    return { items: items.map((entry) => this.toResponse(entry, names)), total, totalBytes: Number(totalBytes) };
  }

  private requireVisible(
    auth: AuthDto,
    entry: PhysicalFileTrashEntry | undefined,
  ): asserts entry is PhysicalFileTrashEntry {
    if (!entry || (entry.wasLocked !== false && getLockedOwnerId(auth) !== entry.lastOwnerId)) {
      throw new NotFoundException('File not found in Unused files');
    }
  }

  /**
   * Puts a trashed original back in its last owner's library. The spare copy of a merge between people that
   * can still be undone goes back to its own photo, which that person never lost: the merge is undone
   * (FL-2091). Anything else is re-imported as a new asset; metadata is read from the file again. Refused when that account is unknown or gone, and when its library already holds the
   * same content (the file then goes back to the trash).
   */
  async restore(auth: AuthDto, id: string): Promise<FileTrashRestoreResponseDto> {
    await this.requireServerOwner(auth);
    const entry = await this.physicalFileTrashRepository.getById(id);
    this.requireVisible(auth, entry);
    if (!entry.lastOwnerId) {
      throw new BadRequestException('The library this file was last in is not known');
    }
    const owner = await this.userRepository.get(entry.lastOwnerId, { withDeleted: false });
    if (!owner) {
      throw new BadRequestException('The account this file was last in no longer exists');
    }

    const mergedAssetId = await this.identicalFiles.restoreEntry(entry.id);
    if (mergedAssetId) {
      return { assetId: mergedAssetId };
    }

    const extension = extname(entry.originalFileName) || extname(entry.path);
    const assetId = this.cryptoRepository.randomUUID();
    const target = StorageCore.getNestedPath(StorageFolder.Upload, owner.id, `${assetId}${extension}`);
    const expected = { checksum: entry.checksum, sizeInBytes: entry.sizeInBytes };
    const checks = storedCopyChecks(this.storageRepository, this.cryptoRepository, expected, (path) =>
      this.logger.warn(`Restored ${assetId} keeps its own file: the stored copy at ${path} holds other bytes`),
    );
    const proof = await this.physicalFileRepository.proveStoredCopy(assetId, expected, checks.verify);
    let stat!: Awaited<ReturnType<typeof this.storageRepository.stat>>;
    let asset: Asset | undefined;
    let linked = false;
    try {
      const restored = await this.physicalFileTrashRepository.untrash(
        id,
        target,
        async (from, to) => {
          await this.move(from, to);
          try {
            stat = await this.storageRepository.stat(to);
          } catch (error) {
            try {
              await this.move(to, from);
            } catch (compensationError) {
              this.logger.error('File-trash inspection failed', error);
              this.logger.error('File-trash move-back failed', compensationError);
              throw new AggregateError(
                [error, compensationError],
                `File-trash inspection failed and the file could not be moved back from ${to} to ${from}`,
                { cause: compensationError },
              );
            }
            throw error;
          }
        },
        async (trx, current) => {
          this.requireVisible(auth, current);
          asset = await this.assetRepository.create(
            {
              id: assetId,
              ownerId: owner.id,
              libraryId: null,
              checksum: entry.checksum,
              checksumAlgorithm:
                entry.checksum.length === 32 ? ChecksumAlgorithm.sha256File : ChecksumAlgorithm.sha1File,
              originalPath: target,
              fileCreatedAt: stat.mtime,
              fileModifiedAt: stat.mtime,
              localDateTime: stat.mtime,
              type: mimeTypes.assetType(target),
              isFavorite: false,
              duration: null,
              visibility: AssetVisibility.Timeline,
              livePhotoVideoId: null,
              originalFileName: entry.originalFileName,
            },
            current.wasLocked === false ? undefined : { reason: AssetLockReason.Marked, lockedBy: owner.id },
            trx,
            'recovered',
          );
          await this.assetRepository.upsertExif(
            {
              exif: { assetId: asset.id, fileSizeInByte: entry.sizeInBytes },
              lockedPropertiesBehavior: 'override',
            },
            trx,
          );
          const stored = await this.physicalFileRepository.linkUploadedOriginal(asset.id, expected, checks, {
            transaction: trx,
            proof,
          });
          linked = stored?.linked === true;
        },
      );
      if (!restored || !asset) {
        throw new NotFoundException('File not found in Unused files');
      }
    } catch (error) {
      if (isAssetChecksumConstraint(error)) {
        throw libraryHoldsFile();
      }
      throw error;
    }
    if (linked) {
      // A concurrent upload owns the retained copy; this unreferenced extra can be removed.
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [target] } });
    }

    await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: asset.id, source: 'upload' } });
    await this.eventRepository.emit('AssetCreate', {
      asset,
      file: {
        uuid: asset.id,
        checksum: entry.checksum,
        originalPath: target,
        originalName: entry.originalFileName,
        size: entry.sizeInBytes,
      },
    });
    this.logger.log(`Restored ${entry.originalFileName} from the file trash as asset ${asset.id}`);
    return { assetId: asset.id };
  }

  /** Deletes a trashed original from disk for good. The only way an original leaves disk. */
  async purge(auth: AuthDto, id: string): Promise<void> {
    await this.requireServerOwner(auth);
    this.requireVisible(auth, await this.physicalFileTrashRepository.getById(id));
    const entry = await this.physicalFileTrashRepository.purge(
      id,
      (path, current) => {
        this.requireVisible(auth, current);
        return this.storageRepository.unlink(path);
      },
      { verifyKept: (paths, current) => this.hasHealthyKeptCopy(paths, current) },
    );
    if (!entry) {
      throw new NotFoundException('File not found in Unused files');
    }
    this.logger.log(`Permanently deleted ${entry.originalFileName} (${entry.sizeInBytes} bytes) from the file trash`);
  }

  /**
   * FL-416: "Empty Unused files". Deletes every file the owner can see in it from the drive for good, newest
   * first, and answers how many went and the space that came back. A file that cannot be deleted stays and
   * is passed over, so one stuck file never stops the rest.
   */
  async empty(auth: AuthDto): Promise<FileTrashEmptyResponseDto> {
    await this.requireServerOwner(auth);
    const lockedOwnerId = getLockedOwnerId(auth);
    let files = 0;
    let bytes = 0;
    let kept = 0;
    for (;;) {
      const { items } = await this.physicalFileTrashRepository.list({ skip: kept, take: EMPTY_BATCH, lockedOwnerId });
      if (items.length === 0) {
        break;
      }
      for (const item of items) {
        try {
          const entry = await this.physicalFileTrashRepository.purge(
            item.id,
            (path, current) => {
              this.requireVisible(auth, current);
              return this.storageRepository.unlink(path);
            },
            { verifyKept: (paths, current) => this.hasHealthyKeptCopy(paths, current) },
          );
          if (entry) {
            files++;
            bytes += Number(entry.sizeInBytes);
          }
        } catch (error) {
          kept++;
          this.logger.warn(`Unused files: ${item.originalFileName} was kept, it could not be deleted: ${error}`);
        }
      }
    }
    this.logger.log(`Emptied Unused files: ${files} files, ${bytes} bytes deleted permanently`);
    return { files, bytes, kept };
  }

  /**
   * FL-2160: proves at least one surviving kept file on disk still holds `entry`'s bytes before
   * permanently deleting a backup copy from Unused files. Sealed Locked files cannot be verified
   * without decrypting, so a Locked header alone is never accepted as proof.
   */
  private async hasHealthyKeptCopy(paths: string[], entry: PhysicalFileTrashEntry): Promise<boolean> {
    const expected = { checksum: entry.checksum, sizeInBytes: Number(entry.sizeInBytes) };
    for (const path of paths) {
      if (await isLockedPath(path)) {
        continue;
      }
      if (await verifyStoredCopy(this.storageRepository, this.cryptoRepository, path, expected)) {
        return true;
      }
    }
    return false;
  }

  private move(from: string, to: string) {
    return moveFileWithin(this.storageRepository, from, to);
  }

  private toResponse(entry: PhysicalFileTrashEntry, names: Map<string, string>): FileTrashItemResponseDto {
    return {
      id: entry.id,
      originalFileName: entry.originalFileName,
      sizeInBytes: Number(entry.sizeInBytes),
      checksum: Buffer.from(entry.checksum).toString('hex'),
      lastOwnerId: entry.lastOwnerId,
      lastOwnerName: entry.lastOwnerId ? (names.get(entry.lastOwnerId) ?? null) : null,
      lastAssetId: entry.lastAssetId,
      trashedAt: new Date(entry.trashedAt).toISOString(),
    };
  }
}
