import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { type Transaction, sql } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import type { Readable } from 'node:stream';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { MediaDownloadedFile } from 'src/repositories/media-downloader.repository.js';
import type { DB } from 'src/schema/index.js';
import type { UploadFile } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { LivePhotoUploadCommitDto } from 'src/dtos/asset-upload-resource.dto.js';
import { ConnectUploadCommitDto } from 'src/dtos/connect-media.dto.js';
import { AssetVisibility, FrameleafWorker, JobName, LibraryScope, Permission, StorageFolder } from 'src/enum.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import {
  type AssetUploadResource,
  AssetUploadResourceRepository,
} from 'src/repositories/asset-upload-resource.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CaptureRepository } from 'src/repositories/capture.repository.js';
import { ConnectMediaRepository, type DisplacedOriginal } from 'src/repositories/connect-media.repository.js';
import { ICloudIdentityRepository } from 'src/repositories/icloud-identity.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaDownloadError } from 'src/repositories/media-downloader.repository.js';
import { type MediaImportAuthority, MediaImportRepository } from 'src/repositories/media-import.repository.js';
import { PhotoSourceRepository } from 'src/repositories/photo-source.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { identityMatchingEnabled } from 'src/services/icloud-identity.service.js';
import { requireAccess, requireUploadAccess } from 'src/utils/access.js';
import {
  ASSET_COMPANION_KINDS,
  type AssetCompanionFile,
  type AssetCompanionKind,
  type ReceivedCompanion,
} from 'src/utils/asset-companion.js';
import {
  ASSET_UPLOAD_LIMITS,
  UploadSourceIdentity,
  activeUploadExpiry,
  assembleAssetUploadParts,
  parseAssetUploadHeaders,
  writeAssetUploadPart,
} from 'src/utils/asset-upload-resource.js';
import { captureActor } from 'src/utils/capture.js';
import { moveFileWithin } from 'src/utils/file-trash.js';
import { parseCloudIdentifier } from 'src/utils/icloud-identity.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { validateXmp } from 'src/utils/xmp-sidecar.js';

type UploadAdmissionCheck = (tx?: Transaction<DB>) => Promise<void>;

export type NativeAssetUploadResult = { id: string; status: AssetMediaStatus; sha256: string };

@Injectable()
export class AssetUploadResourceService {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;

  constructor(
    private uploads: AssetUploadResourceRepository,
    private media: AssetMediaService,
    private assets: AssetRepository,
    private access: AccessRepository,
    private storage: StorageRepository,
    private physical: PhysicalFileRepository,
    private logger: LoggingRepository,
    private rateLimits: RateLimitRepository,
    private identities: ICloudIdentityRepository,
    private sources: PhotoSourceRepository,
    private captures: CaptureRepository,
    private mediaImports: MediaImportRepository,
    private connectMedia: ConnectMediaRepository = undefined!,
    private jobs: JobRepository = undefined!,
  ) {}

  async limits() {
    let available: number;
    try {
      ({ available } = await this.storage.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Upload)));
    } catch {
      throw new ServiceUnavailableException('Upload storage unavailable');
    }
    // Parts remain until assembly is durable, so the complete file needs a second copy.
    // ponytail: this is a capacity snapshot; add reservations if competing writers need guarantees.
    const maxSize = Math.min(ASSET_UPLOAD_LIMITS.maxSize, Math.max(0, Math.floor(available / 2)));
    return { ...ASSET_UPLOAD_LIMITS, maxSize, maxAppendSize: Math.min(ASSET_UPLOAD_LIMITS.maxAppendSize, maxSize) };
  }

  private folder(id: string) {
    const base = resolve(StorageCore.getBaseFolder(StorageFolder.Upload), '.resumable');
    const target = resolve(base, id);
    if (!target.startsWith(`${base}${sep}`)) {
      throw new BadRequestException('Invalid upload identifier');
    }
    return target;
  }

  private async owner(auth: AuthDto) {
    requireUploadAccess(auth);
    if (auth.sharedLink) {
      throw new NotFoundException('Upload unavailable');
    }
    await requireAccess(this.access, { auth, permission: Permission.AssetUpload, ids: [auth.user.id] });
    return auth.user.id;
  }

  private async sourceAdmission(
    auth: AuthDto,
    resource: Pick<AssetUploadResource, 'metadata' | 'expectedChecksum' | 'expectedSize'>,
    tx?: Transaction<DB>,
  ) {
    if (resource.metadata.publication === 'connect') {
      await this.connectMedia.assertUpload(auth, resource, tx);
      return;
    }
    if (resource.metadata.publication === 'media-import') throw new NotFoundException('Upload unavailable');
    if (resource.metadata.publication === 'capture') {
      if (resource.metadata.captureActor !== captureActor(auth)) throw new NotFoundException('Capture unavailable');
      await this.captures.assertActor(auth, tx, Permission.CaptureCreate, true);
      return;
    }
    const binding = resource.metadata.sourceIdentity;
    if (binding?.kind !== 'folder') return;
    if (!auth.session || auth.apiKey || auth.sharedLink || auth.system)
      throw new NotFoundException('Photo source unavailable');
    await this.sources.assertUpload(
      { ownerId: auth.user.id, sessionId: auth.session.id },
      binding,
      resource.expectedChecksum,
      resource.expectedSize ?? undefined,
      tx,
    );
  }

  private file(resource: AssetUploadResource): UploadFile {
    if (!resource.finalPath || !resource.verifiedChecksum || !resource.legacyChecksum) {
      throw new ConflictException('Upload is not verified');
    }
    return {
      uuid: resource.id,
      originalPath: resource.finalPath,
      originalName: resource.metadata.filename!,
      size: resource.offset,
      checksum: resource.verifiedChecksum,
      legacyChecksum: resource.legacyChecksum,
    };
  }

  private metadata(resource: AssetUploadResource) {
    return {
      ...resource.metadata,
      fileCreatedAt: new Date(resource.metadata.fileCreatedAt),
      fileModifiedAt: new Date(resource.metadata.fileModifiedAt),
    };
  }

  async create(
    auth: AuthDto,
    headers: IncomingHttpHeaders,
    input: Readable,
    resume: (resource: AssetUploadResource) => void,
    mode: 'asset' | 'capture' = 'asset',
  ) {
    const ownerId = await this.owner(auth);
    const parsed = parseAssetUploadHeaders(headers);
    if ((mode === 'capture') !== (parsed.metadata.publication === 'capture')) {
      throw new BadRequestException('Upload publication mode does not match');
    }
    if (mode === 'capture') parsed.metadata.captureActor = captureActor(auth);
    const limits = await this.limits();
    if (limits.maxSize === 0 || (parsed.size !== undefined && parsed.size > limits.maxSize)) {
      throw new HttpException('Insufficient upload storage', 507);
    }
    const id = mode === 'capture' ? parsed.metadata.captureId! : randomUUID();
    this.media.canUploadFile({
      auth,
      fieldName: UploadFieldName.ASSET_DATA,
      file: {
        uuid: id,
        checksum: parsed.checksum,
        originalPath: parsed.metadata.filename!,
        originalName: parsed.metadata.filename!,
        size: parsed.size ?? 0,
      },
      body: { ...parsed.metadata },
    });
    await this.sourceAdmission(auth, {
      metadata: parsed.metadata,
      expectedChecksum: parsed.checksum,
      expectedSize: parsed.size ?? null,
    });
    await this.refuseClaimedItem(ownerId, parsed.metadata.sourceIdentity);
    // FL-813: an item its owner deleted and asked not to have uploaded again is refused before any bytes
    if (this.honoursSkipList(parsed.metadata)) await this.media.refuseDeletedByOwner(auth, [parsed.checksum]);
    if (parsed.metadata.visibility === AssetVisibility.Locked) {
      if (!this.media.mayLockExisting(auth, parsed.metadata)) parsed.metadata.mayLockExisting = false;
      await this.media.requireMayLockDuplicates(auth, parsed.metadata, [parsed.checksum]);
    }
    // The committed resource exists before its URI is sent, including on an interrupted POST.
    if (mode === 'capture') await this.captures.assertNotCancelled(auth, id);
    const resource = await this.uploads.create(id, ownerId, { ...parsed, maxSize: limits.maxSize });
    resume(resource);
    return this.receive(auth, resource.id, input, 0, parsed.complete, parsed.size);
  }

  async attachUploadSidecar(auth: AuthDto, id: string, data: Buffer): Promise<void> {
    const owner = await this.owner(auth);
    validateXmp(data);
    await this.withStreamAdmission(auth, id, async (check) => {
      await this.uploads.locked(id, owner, async (tx, resource) => {
        await check(tx);
        if (resource.state !== 'receiving' || resource.offset !== 0 || resource.metadata.publication) {
          throw new ConflictException('Attach the XMP sidecar before sending the photo parts');
        }
        const directory = this.folder(id);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = join(directory, `${randomUUID()}.xmp`);
        try {
          await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
          await rename(temporary, this.sidecarPath(id));
        } finally {
          await rm(temporary, { force: true });
        }
      });
    });
  }

  private sidecarPath(id: string) {
    return join(this.folder(id), 'metadata.xmp');
  }

  /**
   * FL-1036: an iPhone photo's Photos adjustment data (AAE) and, when the photo sent is the rendered edit, its
   * unedited original. Attached like the XMP sidecar, before the photo parts, and recorded when it is published.
   */
  async attachUploadCompanions(
    auth: AuthDto,
    id: string,
    files: Partial<Record<AssetCompanionKind, ReceivedCompanion>>,
  ): Promise<void> {
    const attached = ASSET_COMPANION_KINDS.flatMap((kind) => (files[kind] ? [{ kind, ...files[kind] }] : []));
    try {
      const owner = await this.owner(auth);
      if (attached.length === 0) throw new BadRequestException('No companion file was sent');
      if (attached.some((file) => file.size === 0)) throw new BadRequestException('A companion file is empty');
      await this.withStreamAdmission(auth, id, async (check) => {
        await this.uploads.locked(id, owner, async (tx, resource) => {
          await check(tx);
          this.requireCompanionsAccepted(resource);
          const { quotaSizeInBytes, quotaUsageInBytes } = auth.user;
          const size = Number(resource.expectedSize ?? 0) + (files['ios-unadjusted']?.size ?? 0);
          if (files['ios-unadjusted'] && quotaSizeInBytes !== null && quotaUsageInBytes + size > quotaSizeInBytes) {
            throw new BadRequestException('Quota has been exceeded!');
          }
          const directory = this.folder(id);
          const existing = await readdir(directory);
          for (const file of attached) {
            const name = this.companionName(file.kind, file.originalname);
            // a second attach replaces the first, whatever extension it had
            for (const old of existing) {
              if (old !== name && this.isCompanionName(file.kind, old)) {
                const oldPath = resolve(directory, old);
                if (oldPath.startsWith(`${directory}${sep}`)) {
                  await rm(oldPath, { force: true });
                }
              }
            }
            const destination = resolve(directory, name);
            if (!destination.startsWith(`${directory}${sep}`)) {
              throw new BadRequestException('Invalid companion file name');
            }
            await rename(file.path, destination);
          }
        });
      });
    } finally {
      for (const { path } of attached) await rm(path, { force: true });
    }
  }

  /** FL-1036: where an upload's companions are received, once it is the caller's and still takes them. */
  async companionFolder(auth: AuthDto, id: string, length: number): Promise<string> {
    this.requireCompanionsAccepted(await this.head(auth, id));
    const { available } = await this.storage.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Upload));
    if (length > available) throw new HttpException('Insufficient upload storage', 507);
    const folder = this.folder(id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  private requireCompanionsAccepted({ state, offset, metadata }: AssetUploadResource) {
    // either half of a Live Photo takes its own
    const live = metadata.publication === 'live-photo';
    if (state !== (live ? 'pair-receiving' : 'receiving') || offset !== 0 || (metadata.publication && !live)) {
      throw new ConflictException('Attach companion files before sending the photo parts');
    }
  }

  private companionName(kind: AssetCompanionKind, originalName?: string) {
    const extension = kind === 'ios-adjustment' ? '.aae' : extname(originalName ?? '').toLowerCase();
    return `companion-${kind}${/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ''}`;
  }

  private isCompanionName(kind: AssetCompanionKind, name: string) {
    return name === `companion-${kind}` || name.startsWith(`companion-${kind}.`);
  }

  /** The companion files attached to an upload, with their size and SHA-256. */
  private async companionFiles(id: string): Promise<AssetCompanionFile[]> {
    const folder = this.folder(id);
    const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const files: AssetCompanionFile[] = [];
    for (const kind of ASSET_COMPANION_KINDS) {
      const name = names.find((entry) => this.isCompanionName(kind, entry));
      if (!name) continue;
      const path = resolve(folder, name);
      if (!path.startsWith(`${folder}${sep}`)) continue;
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(path)) {
        hash.update(chunk as Buffer);
        size += (chunk as Buffer).length;
      }
      files.push({ kind, path, checksum: hash.digest(), size });
    }
    return files;
  }

  async head(auth: AuthDto, id: string) {
    const row = await this.uploads.get(id, await this.owner(auth));
    await this.sourceAdmission(auth, row);
    return row.metadata.publication === 'live-photo'
      ? { ...row, ingested: await this.uploads.livePhotoPairIngested(row) }
      : row;
  }

  async captureResource(auth: AuthDto, id: string) {
    const row = await this.uploads.get(id, await this.owner(auth));
    if (row.metadata.publication !== 'capture' || row.metadata.captureId !== id)
      throw new NotFoundException('Capture unavailable');
    await this.sourceAdmission(auth, row);
    return row;
  }

  async commitCapture<T>(
    auth: AuthDto,
    id: string,
    sha256: string,
    commit: (
      tx: Transaction<DB>,
      publish: () => Promise<{ id: string; status: 'created' | 'duplicate' }>,
    ) => Promise<T>,
  ): Promise<T> {
    const resource = await this.captureResource(auth, id);
    if (resource.expectedChecksum.toString('hex') !== sha256) throw new ConflictException('Capture file changed');
    return this.withStreamAdmission(auth, id, async (check) => {
      const verified = await this.finalize(auth, id, check);
      if (!['verified', 'published'].includes(verified.state))
        throw new ConflictException('Capture upload is not ready');
      const prepared =
        verified.state === 'verified'
          ? await this.media.prepareUploadAsset(auth, this.metadata(verified), this.file(verified))
          : undefined;
      // FL-1472: a capture of a photo whose original is lost or damaged puts it back, as any upload does. Admission
      // is checked again first, as an upload's is, so a capture cancelled meanwhile changes no photo.
      if (prepared) {
        await check();
        await this.captures.assertNotCancelled(auth, id);
        await this.sourceAdmission(auth, verified);
      }
      const restored = prepared
        ? await this.media.restoreLostOriginal(auth, this.metadata(verified), this.file(verified))
        : undefined;
      const result = await this.uploads.locked(id, auth.user.id, async (tx, current) => {
        await check(tx);
        await this.sourceAdmission(auth, current, tx);
        let published = current;
        return commit(tx, async () => {
          if (published.state !== 'published') {
            if (published.state !== 'verified' || !prepared) throw new ConflictException('Capture upload is not ready');
            published = restored
              ? await this.uploads.publishRestored(tx, published, restored.id, restored.visible)
              : await this.uploads.publish(tx, published, prepared);
          }
          if (!published.resultAssetId || !published.resultStatus)
            throw new ConflictException('Capture upload was not published');
          return {
            id: published.resultAssetId,
            status: current.state === 'published' ? 'duplicate' : published.resultStatus,
          };
        });
      });
      // Existing ingestion/expiry recovery owns jobs and byte cleanup after the complete receipt transaction commits.
      await this.finalize(auth, id, check);
      return result;
    });
  }

  async commitConnect(auth: AuthDto, id: string, dto: ConnectUploadCommitDto) {
    return this.withStreamAdmission(auth, id, async (check) => {
      const row = await this.finalize(auth, id, check);
      const currentAuth = await this.connectMedia.assertUpload(auth, row);
      if (row.metadata.connect?.requestId !== dto.requestId || row.expectedChecksum.toString('hex') !== dto.sha256) {
        throw new ConflictException('Connect operation unavailable');
      }
      let prepared: Awaited<ReturnType<AssetMediaService['prepareUploadAsset']>> | undefined;
      if (row.state === 'verified') {
        const head = await this.storage.readFile(row.finalPath!, { buffer: Buffer.alloc(32), length: 32 });
        const valid =
          row.contentType === 'image/jpeg'
            ? head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
            : row.contentType === 'image/png'
              ? head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
              : row.contentType === 'application/pdf'
                ? head.subarray(0, 5).toString() === '%PDF-'
                : row.contentType === 'video/mp4' && head.subarray(4, 8).toString() === 'ftyp';
        if (!valid) throw new BadRequestException('Upload content does not match its media type');
        // FL-813: the owner may have deleted this item, and asked not to get it back, while its bytes arrived.
        await this.refuseDeleted(currentAuth, [row]);
        prepared = await this.media.prepareUploadAsset(currentAuth, this.metadata(row), this.file(row));
      }
      const result = await this.uploads.locked(id, auth.user.id, async (tx, resource) => {
        await check(tx);
        const receipt = await this.connectMedia.commit(
          tx,
          auth,
          resource,
          dto,
          async () => {
            if (!prepared) throw new ConflictException('Connect upload is not ready');
            return this.uploads.publish(tx, resource, prepared);
          },
          (original) => this.trashDisplacedOriginal(tx, original),
        );
        // saved with the receipt: a retry that finds the receipt never comes back here
        const copies = await publicationTransaction.run(tx, () => this.media.uploadSpaceCopyJobs(receipt.assetId));
        await this.jobs.queueAllInTransaction(tx, copies);
        return receipt;
      });
      await this.finalize(auth, id, check);
      return result;
    });
  }

  /** A replaced original goes to Unused files, where the server owner can restore it, queued with the swap itself. */
  private async trashDisplacedOriginal(tx: Transaction<DB>, { physicalFileId, checksum, ...file }: DisplacedOriginal) {
    const next =
      physicalFileId && (await publicationTransaction.run(tx, () => this.physical.electNextCanonical(physicalFileId)));
    if (next) {
      await this.jobs.queueInTransaction(tx, {
        name: JobName.StorageTemplateMigrationSingle,
        data: { id: next.assetId },
      });
    }
    await this.jobs.queueInTransaction(tx, {
      name: JobName.FileDelete,
      data: { files: [file.path], original: { ...file, checksum: checksum.toString('hex') } },
    });
  }

  /** The durable worker grant owns this path; browser capture continues to require its real actor. */
  async importMedia(
    authority: MediaImportAuthority,
    // The file alone: its captions and chapters are kept by the import after the asset exists.
    downloaded: Omit<MediaDownloadedFile, 'captions' | 'chapters'>,
    capturedAt: Date,
  ) {
    const { user } = await this.mediaImports.assertAuthority(authority);
    const auth: AuthDto = { user, system: true };
    const check: UploadAdmissionCheck = async (tx) => {
      await this.mediaImports.assertAuthority(authority, tx);
    };
    const id = await this.mediaImports.uploadId(authority, downloaded);
    const limits = await this.limits();
    if (downloaded.size > limits.maxSize) throw new HttpException('Insufficient upload storage', 507);
    const createdAt = downloaded.entry.publishedAt ? new Date(downloaded.entry.publishedAt) : capturedAt;
    const metadata = {
      publication: 'media-import' as const,
      mediaImportItemId: authority.itemId!,
      filename: downloaded.filename,
      fileCreatedAt: createdAt,
      fileModifiedAt: createdAt,
      deviceAssetId: authority.itemId!,
      deviceId: 'media-import',
      libraryScope: LibraryScope.Design,
    };
    try {
      this.media.canUploadFile({
        auth,
        fieldName: UploadFieldName.ASSET_DATA,
        body: metadata,
        file: {
          uuid: id,
          originalPath: downloaded.path,
          originalName: downloaded.filename,
          size: downloaded.size,
          checksum: Buffer.from(downloaded.sha256, 'hex'),
        },
      });
    } catch (error) {
      // A file type Library cannot keep (audio-only, for example) fails this item; later items still run.
      if (error instanceof BadRequestException) throw new MediaDownloadError('unsupported');
      throw error;
    }
    let resource = await this.uploads.create(id, user.id, {
      metadata,
      checksum: Buffer.from(downloaded.sha256, 'hex'),
      contentType: downloaded.mimeType,
      size: downloaded.size,
      maxSize: limits.maxSize,
    });
    while (resource.state === 'receiving') {
      await check();
      const end = Math.min(downloaded.size, resource.offset + resource.maxAppendSize);
      const input = createReadStream(downloaded.path, { start: resource.offset, end: end - 1 });
      try {
        await this.receiveAdmitted(auth, id, input, resource.offset, end === downloaded.size, downloaded.size, check);
      } finally {
        input.destroy();
      }
      resource = await this.uploads.get(id, user.id);
    }
    const verified = await this.finalize(auth, id, check);
    if (!['verified', 'published'].includes(verified.state)) throw new ConflictException('Media file is not verified');
    const prepared =
      verified.state === 'verified'
        ? await this.media.prepareUploadAsset(auth, this.metadata(verified), this.file(verified))
        : undefined;
    // FL-1472: a download of a photo whose original is lost or damaged puts it back, as any upload does. The import's
    // authority is checked again first, as an upload's admission is, so a suppressed item changes no photo.
    if (prepared) {
      await check();
    }
    const restored = prepared
      ? await this.media.restoreLostOriginal(auth, this.metadata(verified), this.file(verified))
      : undefined;
    const assetId = await this.uploads.locked(id, user.id, async (tx, current) => {
      await check(tx);
      return this.mediaImports.publish(tx, authority, async () => {
        const published =
          current.state === 'published'
            ? current
            : restored
              ? await this.uploads.publishRestored(tx, current, restored.id, restored.visible)
              : await this.uploads.publish(tx, current, prepared!);
        return { id: published.resultAssetId!, status: published.resultStatus! };
      });
    });
    // an import may bring the photo back from the Trash
    await this.assets.resendSharedDetails([assetId]);
    await this.finalize(auth, id, check);
    return assetId;
  }

  async append(auth: AuthDto, id: string, headers: IncomingHttpHeaders, input: Readable) {
    await this.owner(auth);
    if (
      headers['upload-draft-interop-version'] !== '9' ||
      headers['content-type'] !== 'application/partial-upload' ||
      (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
      headers['asset-metadata']
    ) {
      throw new BadRequestException('Unsupported upload append headers');
    }
    const offset = headers['upload-offset'];
    const complete = headers['upload-complete'];
    const length = headers['upload-length'];
    if (
      typeof offset !== 'string' ||
      !/^(0|[1-9][0-9]*)$/.test(offset) ||
      !Number.isSafeInteger(Number(offset)) ||
      (complete !== '?0' && complete !== '?1') ||
      (length !== undefined &&
        (typeof length !== 'string' || !/^[1-9][0-9]*$/.test(length) || !Number.isSafeInteger(Number(length))))
    ) {
      throw new BadRequestException('Invalid upload offset, completion or length');
    }
    const current = await this.head(auth, id);
    if (
      headers['repr-digest'] !== undefined &&
      headers['repr-digest'] !== `sha-256=:${current.expectedChecksum.toString('base64')}:`
    ) {
      throw new BadRequestException('Upload digest cannot change');
    }
    return this.receive(
      auth,
      id,
      input,
      Number(offset),
      complete === '?1',
      length === undefined ? undefined : Number(length),
    );
  }

  private async withStreamAdmission<T>(
    auth: AuthDto,
    id: string,
    operation: (check: UploadAdmissionCheck) => Promise<T>,
    part?: { offset: number },
  ) {
    const key = part ? `${id}:${part.offset}` : id;
    await this.owner(auth);
    const resource = await this.uploads.get(id, auth.user.id);
    await this.sourceAdmission(auth, resource);
    if (resource.metadata.publication === 'capture')
      await this.captures.assertNotCancelled(auth, resource.metadata.captureId!);
    const token = randomUUID();
    let acquired: boolean;
    try {
      if (part) {
        const claim = await this.rateLimits.claimUploadPartStream(
          id,
          part.offset,
          token,
          ASSET_UPLOAD_LIMITS.maxParallelParts,
        );
        if (claim === 'full') throw new HttpException('Too many parts in flight', 429);
        acquired = claim === 'claimed';
      } else {
        acquired = await this.rateLimits.claimUploadStream(key, token);
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Upload admission unavailable');
    }
    if (!acquired) {
      throw new ConflictException('Upload has an active request');
    }
    const check: UploadAdmissionCheck = async (tx) => {
      await this.sourceAdmission(auth, resource, tx);
      if (resource.metadata.publication === 'capture')
        await this.captures.assertNotCancelled(auth, resource.metadata.captureId!, tx);
      let current: boolean;
      try {
        current = await this.rateLimits.isUploadStreamCurrent(key, token);
      } catch {
        throw new ServiceUnavailableException('Upload admission unavailable');
      }
      if (!current) {
        throw new ConflictException('Upload admission expired');
      }
    };
    try {
      return await operation(check);
    } finally {
      await this.rateLimits
        .releaseUploadStream(key, token)
        .catch(() => this.logger.warn(`Upload ${key} admission release failed; expiry retains its bound`));
    }
  }

  private receive(auth: AuthDto, id: string, input: Readable, offset: number, complete: boolean, length?: number) {
    return this.withStreamAdmission(auth, id, (check) =>
      this.receiveAdmitted(auth, id, input, offset, complete, length, check),
    );
  }

  private async receiveAdmitted(
    auth: AuthDto,
    id: string,
    input: Readable,
    offset: number,
    complete: boolean,
    length: number | undefined,
    check: UploadAdmissionCheck,
  ) {
    const timeout = setTimeout(() => input.destroy(new Error('Upload part timed out')), 10 * 60 * 1000);
    try {
      const initial = await this.uploads.get(id, auth.user.id);
      if (
        ['finalizing', 'pair-finalizing', 'verified', 'pair-verified', 'published'].includes(initial.state) &&
        complete &&
        initial.offset === offset
      ) {
        if (length !== undefined && length !== initial.expectedSize) {
          throw new BadRequestException('Upload length cannot change');
        }
        const empty = await writeAssetUploadPart(this.folder(id), input, 0, check);
        await rm(empty.path, { force: true });
        if (empty.interrupted) {
          return { resource: initial };
        }
        return this.resolveResult(auth, id, check);
      }

      const validate = (row: AssetUploadResource) => {
        if (row.offset !== offset) {
          throw new ConflictException({
            message: 'Upload offset does not match',
            expectedOffset: row.offset,
            providedOffset: offset,
            type: 'https://iana.org/assignments/http-problem-types#mismatching-upload-offset',
          });
        }
        if (row.state !== (row.metadata.publication === 'live-photo' ? 'pair-receiving' : 'receiving')) {
          throw new ConflictException('Upload is no longer accepting bytes');
        }
        if (
          length !== undefined &&
          (length < row.offset || length > row.maxSize || (row.expectedSize !== null && length !== row.expectedSize))
        ) {
          throw new BadRequestException('Upload length cannot change');
        }
      };
      validate(initial);
      const expectedSize = initial.expectedSize ?? length ?? null;
      if (expectedSize !== null) {
        const { available } = await this.storage.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Upload));
        if (expectedSize * 2 - offset > available) {
          throw new HttpException('Insufficient upload storage', 507);
        }
      }
      const part = await writeAssetUploadPart(
        this.folder(id),
        input,
        Math.min(
          initial.maxAppendSize,
          initial.maxSize - offset,
          expectedSize === null ? initial.maxSize : expectedSize - offset,
        ),
        initial.metadata.sourceIdentity?.kind === 'folder' ? check : undefined,
      );
      // An attempt owns only this unique scratch file until the manifest transaction commits.
      await check();
      let superseded: string[] = [];
      const resource = await this.uploads.locked(id, auth.user.id, async (tx, row) => {
        await check(tx);
        validate(row);
        if (row.expectedSize !== initial.expectedSize) {
          throw new ConflictException('Upload length changed during append');
        }
        // FL-1270: a sequential append (the Relay direct channel, an older app) supersedes parallel parts at or past
        // its offset, so the upload continues sequentially and the acknowledged offset stays exactly offset + size,
        // which strict clients require. Those bytes are sent again; the final SHA-256 still checks the whole file.
        superseded = part.size > 0 ? await this.supersedeParts(tx, id, offset) : [];
        if (part.size > 0) {
          await tx
            .insertInto('asset_upload_part')
            .values({ resourceId: id, path: part.path, offset, size: part.size })
            .execute();
        }
        const newOffset = offset + part.size;
        const finalizing =
          complete && !part.interrupted && newOffset > 0 && (expectedSize === null || newOffset === expectedSize);
        return tx
          .updateTable('asset_upload_resource')
          .set({
            offset: newOffset,
            expectedSize: expectedSize ?? (finalizing ? newOffset : null),
            ...(part.size > 0 ? { expiresAt: activeUploadExpiry() } : {}),
            state:
              row.metadata.publication === 'live-photo'
                ? finalizing
                  ? 'pair-finalizing'
                  : 'pair-receiving'
                : finalizing
                  ? 'finalizing'
                  : 'receiving',
          })
          .where('id', '=', id)
          .where('expiresAt', '>', new Date())
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      // The superseded parts left the manifest in that commit; their files are now unreferenced.
      // A failed removal never fails the committed append; the sweep removes unreferenced files later.
      for (const path of superseded) {
        await rm(path, { force: true }).catch((error: unknown) =>
          this.logger.warn(`Upload ${id} superseded part ${path} remains for the sweep: ${String(error)}`),
        );
      }
      // Do not unlink a potentially committed part on a lost commit response. Recovery sweeps scratch.
      if (part.size === 0) {
        await rm(part.path, { force: true });
      }
      if (part.interrupted) {
        return { resource };
      }
      if (complete && ['receiving', 'pair-receiving'].includes(resource.state)) {
        throw new BadRequestException('Completed upload length does not match');
      }
      if (['finalizing', 'pair-finalizing'].includes(resource.state)) {
        return this.resolveResult(auth, id, check);
      }
      return { resource };
    } catch (error) {
      if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
        throw new HttpException('Insufficient upload storage', 507);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Drops the parallel parts at or past `offset` from the manifest and returns their files. */
  private async supersedeParts(tx: Transaction<DB>, id: string, offset: number) {
    const rows = await tx
      .deleteFrom('asset_upload_part')
      .where('resourceId', '=', id)
      .where('offset', '>=', offset)
      .returning('path')
      .execute();
    return rows.map(({ path }) => path);
  }

  /** FL-1268: the received byte ranges, so a client resuming a parallel upload sends only what is missing. */
  async parts(auth: AuthDto, id: string) {
    const resource = await this.head(auth, id);
    const parts = await this.uploads.parts(undefined, id);
    return { resource, parts: parts.map(({ offset, size }) => ({ offset: Number(offset), size: Number(size) })) };
  }

  /**
   * FL-1268: one part of a parallel upload, at any offset, alongside up to `maxParallelParts` others.
   * A part is all or nothing: an interrupted part is discarded and sent again. `offset` on the resource stays
   * the contiguous received prefix, and the part that completes the file finalizes it like the last PATCH.
   */
  async putPart(auth: AuthDto, id: string, headers: IncomingHttpHeaders, input: Readable) {
    await this.owner(auth);
    const offsetHeader = headers['upload-offset'];
    const lengthHeader = headers['content-length'];
    if (
      headers['content-type'] !== 'application/octet-stream' ||
      (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
      typeof offsetHeader !== 'string' ||
      !/^(0|[1-9][0-9]*)$/.test(offsetHeader) ||
      !Number.isSafeInteger(Number(offsetHeader)) ||
      typeof lengthHeader !== 'string' ||
      !/^[1-9][0-9]*$/.test(lengthHeader) ||
      !Number.isSafeInteger(Number(lengthHeader))
    ) {
      throw new BadRequestException('A part needs Upload-Offset, Content-Length and application/octet-stream');
    }
    const offset = Number(offsetHeader);
    const length = Number(lengthHeader);
    const initial = await this.head(auth, id);
    const receiving = (row: AssetUploadResource) => {
      if (row.state !== (row.metadata.publication === 'live-photo' ? 'pair-receiving' : 'receiving')) {
        throw new ConflictException('Upload is no longer accepting bytes');
      }
      if (row.expectedSize === null) {
        throw new BadRequestException('Parallel parts need Upload-Length at creation');
      }
      if (length > row.maxAppendSize || offset + length > row.expectedSize) {
        throw new BadRequestException('Part is outside the upload');
      }
      return row.expectedSize;
    };
    const expectedSize = receiving(initial);
    return this.withStreamAdmission(
      auth,
      id,
      async (check) => {
        const timeout = setTimeout(() => input.destroy(new Error('Upload part timed out')), 10 * 60 * 1000);
        let part: Awaited<ReturnType<typeof writeAssetUploadPart>> | undefined;
        let attempted = false;
        // True once the manifest callback returned: only then can a failure (the COMMIT) leave its outcome unknown.
        let returned = false;
        try {
          const { available } = await this.storage.checkDiskUsage(StorageCore.getBaseFolder(StorageFolder.Upload));
          if (expectedSize * 2 - Number(initial.offset) > available) {
            throw new HttpException('Insufficient upload storage', 507);
          }
          part = await writeAssetUploadPart(
            this.folder(id),
            input,
            length,
            initial.metadata.sourceIdentity?.kind === 'folder' ? check : undefined,
          );
          if (part.interrupted || part.size !== length) {
            throw new BadRequestException('Part was incomplete; send it again');
          }
          await check();
          const written = part;
          attempted = true;
          const outcome = await this.lockedRetrying(id, auth.user.id, async (tx, row) => {
            await check(tx);
            receiving(row);
            const overlapping = await tx
              .selectFrom('asset_upload_part')
              .select(['offset', 'size'])
              .where('resourceId', '=', id)
              .where('offset', '<', offset + length)
              .where(sql<boolean>`"offset" + "size" > ${offset}`)
              .execute();
            if (overlapping.some((other) => Number(other.offset) !== offset || Number(other.size) !== length)) {
              throw new ConflictException('Part overlaps a different received part');
            }
            if (overlapping.length > 0) {
              returned = true;
              return { resource: row, repeated: true };
            }
            await tx
              .insertInto('asset_upload_part')
              .values({ resourceId: id, path: written.path, offset, size: length })
              .execute();
            let contiguous = Number(row.offset);
            for (const next of await this.uploads.parts(tx, id)) {
              if (Number(next.offset) === contiguous) contiguous += Number(next.size);
            }
            const finalizing = contiguous === row.expectedSize;
            const live = row.metadata.publication === 'live-photo';
            const resource = await tx
              .updateTable('asset_upload_resource')
              .set({
                offset: contiguous,
                expiresAt: activeUploadExpiry(),
                state: finalizing ? (live ? 'pair-finalizing' : 'finalizing') : live ? 'pair-receiving' : 'receiving',
              })
              .where('id', '=', id)
              .where('expiresAt', '>', new Date())
              .returningAll()
              .executeTakeFirstOrThrow();
            returned = true;
            return { resource, repeated: false };
          });
          if (outcome.repeated) {
            await rm(written.path, { force: true });
          }
          return outcome.resource;
        } catch (error) {
          if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
            throw new HttpException('Insufficient upload storage', 507);
          }
          throw error;
        } finally {
          clearTimeout(timeout);
          // Once the manifest commit was attempted, a lost response may hide a committed part: the sweep owns it.
          // A callback that threw rolled its transaction back, so its part is certainly not in the manifest.
          if (part && (!attempted || !returned)) {
            await rm(part.path, { force: true });
          }
        }
      },
      { offset },
    ).then(async (resource) => {
      if (!['finalizing', 'pair-finalizing'].includes(resource.state)) {
        return { resource };
      }
      try {
        return await this.result(auth, id);
      } catch (error) {
        // Another request is finalizing it; GET :id/result reports the outcome.
        if (error instanceof ConflictException) return { resource };
        throw error;
      }
    });
  }

  /** Parts finishing together contend for the resource lock; the manifest transaction is short, so wait for it. */
  private async lockedRetrying<T>(
    id: string,
    ownerId: string,
    callback: (tx: Transaction<DB>, resource: AssetUploadResource) => Promise<T>,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.uploads.locked(id, ownerId, callback);
      } catch (error) {
        const busy = error instanceof ConflictException && error.message === 'Upload has an active request';
        if (!busy || attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  private async sweepFolder(id: string, check: UploadAdmissionCheck) {
    const folder = this.folder(id);
    const files = await readdir(folder).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    for (const name of files) {
      await check();
      const path = join(folder, name);
      // a registered original is somebody's photo, even when nothing names it now: it is trashed, never unlinked
      await this.physical.deleteUnreferencedPath(path, () => this.storage.unlink(path), {
        trash: { move: (from, to) => moveFileWithin(this.storage, from, to) },
      });
    }
    await rmdir(folder).catch((error: unknown) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
        throw error;
      }
    });
  }

  private async finalize(auth: AuthDto, id: string, check: UploadAdmissionCheck) {
    let row = await this.uploads.get(id, auth.user.id);
    if (['finalizing', 'pair-finalizing'].includes(row.state)) {
      const initial = row;
      const parts = await this.uploads.parts(undefined, id);
      let verified;
      try {
        verified = await assembleAssetUploadParts(
          this.folder(id),
          parts.map((part) => ({ path: part.path, size: part.size, offset: part.offset, interrupted: false })),
          initial.offset,
          initial.expectedChecksum,
          mimeTypes.uploadExtension(initial.metadata.filename!),
        );
      } catch (error) {
        if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException)?.code ?? '')) {
          throw new HttpException('Insufficient upload storage', 507);
        }
        if (error instanceof BadRequestException) {
          await check();
          const rejected = await this.uploads.locked(id, auth.user.id, async (tx, current) => {
            if (current.state !== initial.state || current.offset !== initial.offset) {
              return false;
            }
            await tx.updateTable('asset_upload_resource').set({ state: 'rejected' }).where('id', '=', id).execute();
            return true;
          });
          if (rejected) {
            await this.sweepFolder(id, check).catch((cleanupError: unknown) =>
              this.logger.warn(`Rejected upload ${id} cleanup remains pending: ${String(cleanupError)}`),
            );
          }
        }
        throw error;
      }
      await this.storage.utimes(verified.path, new Date(), new Date(initial.metadata.fileModifiedAt));
      await check();
      row = await this.uploads.locked(id, auth.user.id, async (tx, current) => {
        await check(tx);
        if (current.state !== initial.state) {
          return current;
        }
        if (current.offset !== initial.offset || !current.expectedChecksum.equals(initial.expectedChecksum)) {
          throw new ConflictException('Upload changed during verification');
        }
        return tx
          .updateTable('asset_upload_resource')
          .set({
            state: current.metadata.publication === 'live-photo' ? 'pair-verified' : 'verified',
            finalPath: verified.path,
            verifiedChecksum: verified.sha256,
            legacyChecksum: verified.sha1,
          })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
      });
    }
    if (row.state === 'rejected') {
      throw new BadRequestException('Upload representation was rejected');
    }
    if (row.state === 'verified' && ['capture', 'media-import', 'connect'].includes(row.metadata.publication ?? ''))
      return row;
    if (row.state === 'verified' && row.metadata.publication !== 'live-photo') {
      await check();
      await this.refuseDeleted(auth, [row]);
      await this.refuseUnlockable(auth, [row]);
      const prepared = await this.media.prepareUploadAsset(auth, this.metadata(row), this.file(row));
      // Media health: the bytes of a photo whose original is gone go back under that photo (an
      // iCloud edit render is bound to its own asset and is never a repair).
      const source = row.metadata.sourceIdentity;
      const restored =
        source?.kind === 'icloud' && source.role === 'edit-render'
          ? undefined
          : await this.media.restoreLostOriginal(auth, this.metadata(row), this.file(row));
      // FL-1852: a photo put back is complete once published, so it is locked first; `ingest` locks what a copy matched
      if (restored && row.metadata.visibility === AssetVisibility.Locked)
        await this.media.lockExistingCopy(auth, row.metadata, restored.id, this.lockedOnce(row));
      // FL-1036: companions go on whichever asset results (new, duplicate, edit-bound or put back), before the sweep
      const companions = await this.companionFiles(id);
      row = await this.uploads.locked(id, auth.user.id, async (tx, current) => {
        await check(tx);
        if (current.state === 'published') {
          return current;
        }
        const sidecar = this.sidecarPath(id);
        const sidecarExists = await stat(sidecar)
          .then((entry) => entry.isFile())
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          });
        return restored
          ? this.uploads.publishRestored(tx, current, restored.id, restored.visible, companions)
          : this.uploads.publish(
              tx,
              current,
              prepared,
              sidecarExists || companions.length > 0
                ? {
                    ...(sidecarExists ? { sidecarPath: sidecar } : {}),
                    ...(companions.length > 0 ? { companions } : {}),
                  }
                : undefined,
            );
      });
      // FL-1036: a photo already here may be Locked and encrypted, which its new companions are not yet
      if (companions.length > 0 && row.resultAssetId && (restored || row.resultStatus === AssetMediaStatus.DUPLICATE))
        await this.media.sealCompanions(row.resultAssetId);
    }
    if (
      row.state === 'published' &&
      (row.metadata.publication === 'media-import' ||
        (row.metadata.sourceIdentity?.kind === 'icloud' && row.metadata.sourceIdentity.role === 'edit-render'))
    ) {
      await this.uploads.enqueueLocalEffects();
    }
    if (row.state === 'published' && !row.ingested) {
      await this.ingest(auth, row);
    }
    const current = await this.uploads.get(id, auth.user.id);
    if (current.state === 'published' && current.ingested) {
      // the asset exists whatever happens here, so a record that cannot be written now (a database
      // handoff, say) must not fail the request; without it the lookup still finds the bytes by digest
      await this.recordSourceIdentity(auth.user.id, current).catch((error) =>
        this.logger.warn(`Upload ${id} iCloud identity was not recorded: ${String(error)}`),
      );
      // Acknowledged parts and duplicate candidates are no longer needed; live asset references stay.
      await check();
      await this.sweepFolder(id, check);
    }
    return current;
  }

  /** FL-1852: an upload into Locked locks the copies the library already holds. */
  private async lockMatchedCopies(auth: AuthDto, row: AssetUploadResource) {
    if (row.metadata.visibility === AssetVisibility.Locked)
      await this.media.lockUploadedDuplicates(
        auth,
        row.metadata,
        [row.verifiedChecksum!, row.legacyChecksum!],
        this.lockedOnce(row),
      );
  }

  private lockedOnce(row: AssetUploadResource) {
    return {
      // what this upload created is Locked from the start, and its owner's to unlock
      done: [
        ...(row.metadata.lockedCopies ?? []),
        ...(row.resultStatus === AssetMediaStatus.CREATED ? [row.resultAssetId!] : []),
      ],
      record: (tx: Transaction<DB>, ids: string[]) => this.uploads.recordLockedCopies(tx, row.id, ids),
    };
  }

  /**
   * FL-1852: checked before anything is put back or published. A refused upload is cancelled, so its work is never
   * done later by recovery.
   */
  private async refuseUnlockable(auth: AuthDto, rows: AssetUploadResource[]) {
    try {
      for (const row of rows) {
        if (row.metadata.visibility === AssetVisibility.Locked)
          await this.media.requireMayLockDuplicates(auth, row.metadata, [row.verifiedChecksum!, row.legacyChecksum!]);
      }
    } catch (error) {
      if (error instanceof ForbiddenException) await this.cancelRefused(auth, rows);
      throw error;
    }
  }

  private async cancelRefused(auth: AuthDto, rows: AssetUploadResource[]) {
    for (const { id } of rows) {
      await this.uploads.locked(id, auth.user.id, async (tx, current) => {
        if (current.state !== 'published') {
          await tx
            .updateTable('asset_upload_resource')
            .set({ state: 'cancelled', expiresAt: new Date() })
            .where('id', '=', id)
            .execute();
        }
      });
    }
  }

  /**
   * FL-296: an upload naming an iCloud item that another path (the sync, or another device) holds the
   * claim on is refused before any bytes are accepted; one carrying the claim goes ahead. The
   * identifier is only a hint: one the server cannot read, identity matching switched off, or a claim
   * check that cannot be made never stops a backup (the bytes are still de-duplicated by digest).
   */
  private async refuseClaimedItem(ownerId: string, source: UploadSourceIdentity | undefined) {
    if (source?.kind !== 'icloud') {
      return;
    }
    if (source.deviceKey && !(await this.identities.ownsDevice(ownerId, source.deviceKey))) {
      throw new BadRequestException('The device key is not one of your backup devices');
    }
    const parsed = identityMatchingEnabled() ? parseCloudIdentifier(source.cloudIdentifier) : null;
    if (!parsed) {
      return;
    }
    let claims: Awaited<ReturnType<ICloudIdentityRepository['claims']>>;
    try {
      claims = await this.identities.claims(ownerId, [parsed.cplAssetRecordName]);
    } catch (error) {
      this.logger.warn(`iCloud claims could not be read; the upload goes ahead: ${String(error)}`);
      return;
    }
    const [claim] = claims;
    if (claim && claim.id !== source.claimId) {
      throw new ConflictException('icloud_claimed');
    }
  }

  /**
   * FL-813: the skip list is for what phones, computers and apps upload. A capture and a Boards media
   * download are their owner's own new save, and keep their own rules.
   */
  private honoursSkipList(metadata: Pick<AssetUploadResource['metadata'], 'publication'>) {
    return !['capture', 'media-import'].includes(metadata.publication ?? '');
  }

  /**
   * FL-813: checked again at publication, with the verified digests: the item may have been deleted, or the
   * option turned on, while its bytes were arriving, and an item stored before SHA-256 is known by its SHA-1.
   * A refused upload is cancelled, so its bytes are swept like any cancelled upload's.
   */
  private async refuseDeleted(auth: AuthDto, rows: AssetUploadResource[]) {
    if (rows.some((row) => !this.honoursSkipList(row.metadata))) {
      return;
    }
    try {
      await this.media.refuseDeletedByOwner(
        auth,
        rows.flatMap((row) => [row.verifiedChecksum, row.legacyChecksum]),
      );
    } catch (error) {
      if (error instanceof ConflictException) await this.cancelRefused(auth, rows);
      throw error;
    }
  }

  /**
   * FL-296: once the digest checked out and the asset exists, record which iCloud item it is and give
   * the claim back. Idempotent, so a repeated result request changes nothing.
   */
  private async recordSourceIdentity(ownerId: string, row: AssetUploadResource) {
    const source = row.metadata.sourceIdentity;
    if (source?.kind !== 'icloud') return;
    const parsed = identityMatchingEnabled() && parseCloudIdentifier(source.cloudIdentifier);
    if (!source || !parsed || !row.resultAssetId || !row.verifiedChecksum) {
      return;
    }
    await this.identities.recordDevice({
      ownerId,
      assetId: row.resultAssetId,
      parsed,
      cloudIdentifier: source.cloudIdentifier,
      role: source.role,
      editVersion: source.editVersion ?? '',
      sha256: row.verifiedChecksum,
      claimId: source.claimId ?? null,
      deviceKey: source.deviceKey ?? null,
      metadata: {
        originalFilename: row.metadata.filename,
        creationDate: new Date(row.metadata.fileCreatedAt).toISOString(),
      },
    });
  }

  private async ingest(auth: AuthDto, row: AssetUploadResource) {
    if (row.resultStatus === AssetMediaStatus.DUPLICATE) {
      // the row stays uningested, and is tried again, until its copies are locked
      try {
        await this.lockMatchedCopies(auth, row);
      } catch (error) {
        if (error instanceof ForbiddenException) await this.uploads.endPublished(row.id, auth.user.id);
        throw error;
      }
      await this.uploads.completeDuplicate(row.id, auth.user.id);
      return;
    }
    const token = randomUUID();
    const claimed = await this.uploads.claimIngestion(row.id, auth.user.id, token);
    if (!claimed) {
      return;
    }
    const check = async () => {
      await this.uploads.checkIngestion(row.id, auth.user.id, token);
    };
    await check();
    // a copy stored under its SHA-1 did not keep this from being created
    await this.lockMatchedCopies(auth, claimed).catch((error: unknown) => {
      if (!(error instanceof ForbiddenException)) throw error;
      this.logger.warn(`Upload ${row.id} may not lock a copy that appeared while it was published`);
    });
    const asset = await this.assets.getById(claimed.resultAssetId!);
    if (!asset) {
      throw new NotFoundException('Upload result unavailable');
    }
    await this.media.finishUploadAsset(auth, this.metadata(claimed), this.file(claimed), asset, undefined, {
      preparedFile: true,
      quotaCharged: true,
      ingestion: { resourceId: row.id, ownerId: auth.user.id, token },
      checkIngestion: check,
    });
    await this.uploads.completeIngestion(row.id, auth.user.id, token);
  }

  async result(
    auth: AuthDto,
    id: string,
  ): Promise<{ resource: AssetUploadResource; result?: NativeAssetUploadResult }> {
    return this.withStreamAdmission(auth, id, (check) => this.resolveResult(auth, id, check));
  }

  private async resolveResult(
    auth: AuthDto,
    id: string,
    check: UploadAdmissionCheck,
  ): Promise<{ resource: AssetUploadResource; result?: NativeAssetUploadResult }> {
    const resource = await this.finalize(auth, id, check);
    if (
      resource.state !== 'published' ||
      !resource.ingested ||
      (resource.metadata.publication === 'live-photo' && !(await this.uploads.livePhotoPairIngested(resource)))
    ) {
      return { resource: resource.metadata.publication === 'live-photo' ? { ...resource, ingested: false } : resource };
    }
    const visible = await this.media.getUploadAssetIdByChecksum(auth, resource.verifiedChecksum!.toString('hex'));
    // FL-1472: a put-back Library care still has queued is proven by the photo's id, not its bytes
    const shown =
      visible?.id === resource.resultAssetId ||
      (resource.resultStatus === AssetMediaStatus.CREATED &&
        !!resource.resultAssetId &&
        (await this.media.canSeeUploadResult(auth, resource.resultAssetId)));
    return {
      resource,
      result: {
        id: shown ? resource.resultAssetId! : '00000000-0000-0000-0000-000000000000',
        status: resource.resultStatus as AssetMediaStatus,
        sha256: resource.verifiedChecksum!.toString('hex'),
      },
    };
  }

  async commitLivePhoto(auth: AuthDto, dto: LivePhotoUploadCommitDto) {
    await this.owner(auth);
    const { stillResourceId, videoResourceId } = dto;
    if (stillResourceId === videoResourceId) {
      throw new BadRequestException('Distinct resources are required');
    }
    const ids = [stillResourceId, videoResourceId].sort();
    // Acquire the existing short-lived admissions in the same order as the database locks.
    return this.withStreamAdmission(auth, ids[0], (checkFirst) =>
      this.withStreamAdmission(auth, ids[1], async (checkSecond) => {
        const check: UploadAdmissionCheck = async (tx) => {
          await checkFirst(tx);
          await checkSecond(tx);
        };
        for (const id of ids) {
          const current = await this.uploads.get(id, auth.user.id);
          if (current.metadata.publication !== 'live-photo') {
            throw new ConflictException('Both resources must declare Live Photo publication');
          }
        }
        const still = await this.finalize(auth, stillResourceId, check);
        const video = await this.finalize(auth, videoResourceId, check);
        let prepared: Parameters<AssetUploadResourceRepository['publishLivePhoto']>[3];
        if (
          still.state === 'pair-verified' &&
          video.state === 'pair-verified' &&
          still.metadata.publication === 'live-photo' &&
          video.metadata.publication === 'live-photo'
        ) {
          await this.refuseDeleted(auth, [still, video]);
          await this.refuseUnlockable(auth, [still, video]);
          prepared = {
            still: {
              ...(await this.media.prepareUploadAsset(auth, this.metadata(still), this.file(still))),
              companions: await this.companionFiles(stillResourceId),
            },
            video: {
              ...(await this.media.prepareUploadAsset(auth, this.metadata(video), this.file(video))),
              companions: await this.companionFiles(videoResourceId),
            },
          };
        }
        await check();
        const pair = await this.uploads.lockedMany(ids, auth.user.id, async (tx, current) => {
          await check(tx);
          return this.uploads.publishLivePhoto(
            tx,
            current.find((row) => row.id === stillResourceId)!,
            current.find((row) => row.id === videoResourceId)!,
            prepared,
          );
        });
        for (const row of [pair.video, pair.still]) {
          if (!row.ingested) {
            await this.ingest(auth, row);
          }
        }
        const stillOutcome = await this.resolveResult(auth, stillResourceId, check);
        const videoOutcome = await this.resolveResult(auth, videoResourceId, check);
        return stillOutcome.result && videoOutcome.result
          ? { still: stillOutcome.result, video: videoOutcome.result }
          : undefined;
      }),
    );
  }

  async cancel(auth: AuthDto, id: string) {
    await this.owner(auth);
    await this.uploads.locked(id, auth.user.id, async (tx, row) => {
      await this.sourceAdmission(auth, row, tx);
      if (row.state === 'published') {
        throw new ConflictException('A published asset cannot be cancelled through its upload resource');
      }
      await tx
        .updateTable('asset_upload_resource')
        .set({ state: 'cancelled', expiresAt: new Date() })
        .where('id', '=', id)
        .execute();
    });
    await this.sweepFolder(id, async () => {});
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.timer ??= setInterval(() => this.tick(), 30_000);
    this.tick();
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.active;
  }

  tick() {
    if (this.active) {
      return;
    }
    this.active = this.recover()
      .catch((error) => this.logger.warn(`Upload recovery failed: ${String(error)}`))
      .finally(() => {
        this.active = undefined;
      });
  }

  private async recover() {
    for (const row of await this.uploads.recoverable()) {
      if (!row.ownerId) {
        continue;
      }
      const user = await this.uploads.owner(row.ownerId);
      if (!user) {
        continue;
      }
      try {
        if (row.state === 'published') {
          if (
            row.metadata.publication === 'media-import' ||
            (row.metadata.sourceIdentity?.kind === 'icloud' && row.metadata.sourceIdentity.role === 'edit-render')
          )
            await this.uploads.enqueueLocalEffects();
          await this.ingest({ user }, row);
        } else if (
          row.metadata.sourceIdentity?.kind !== 'folder' &&
          !['capture', 'media-import', 'connect'].includes(row.metadata.publication ?? '')
        ) {
          // Folder publication resumes through the desktop's live photo session, never a background actor.
          await this.withStreamAdmission({ user }, row.id, (check) => this.finalize({ user }, row.id, check));
        }
      } catch (error) {
        this.logger.warn(`Upload ${row.id} remains pending: ${String(error)}`);
      }
    }
    for (const row of await this.uploads.cleanupCandidates()) {
      // The repository rechecks current owner/result references before denying a terminal resource.
      await this.uploads.cleanup(row.id, () => this.sweepFolder(row.id, () => Promise.resolve()));
    }
  }
}
