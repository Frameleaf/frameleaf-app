import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { StudioProjectInventoryDto } from 'src/dtos/studio-inventory.dto.js';
import type {
  PublicationReceipt,
  PublishedImportReceipt,
  RawOptionalLineage,
} from 'src/utils/studio-import-publication.js';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  StudioImportImageSequenceCreateDto,
  StudioImportPublicationCancelDto,
  StudioImportPublicationDto,
  StudioImportPublicationPageDto,
  StudioImportPublicationQueryDto,
  StudioImportPublicationRegisterDto,
  StudioImportResumableCreateDto,
  StudioImportResumableDto,
  StudioProjectFontDto,
  StudioProjectImportDto,
} from 'src/dtos/studio-project-import.dto.js';
import { CacheControl, StorageFolder } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { StudioProjectImport, StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { StudioImportPublicationService } from 'src/services/studio-import-publication.service.js';
import { StudioProjectService } from 'src/services/studio-project.service.js';
import {
  assertOwnerRestoreFile,
  assertOwnerRestorePath,
  captureOwnerRestoreFile,
} from 'src/utils/cloud-backup-owner-path.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import {
  type StudioFontDescription,
  describeStudioFont,
  isStudioFontContentType,
  studioFontFormatOf,
} from 'src/utils/studio-font-file.js';
import {
  type ImageSequenceFormat,
  buildImageSequenceFfmpegArgs,
  isValidImageSequenceFrameRate,
  sniffImageSequenceFrame,
} from 'src/utils/studio-image-sequence.js';
import { bindProcessingProvenance, parseProcessingProvenance } from 'src/utils/studio-import-provenance.js';
import {
  STUDIO_IMPORT_CHUNK_MAX_BYTES,
  STUDIO_IMPORT_EDITOR_ORIGINAL_TYPE,
  STUDIO_IMPORT_FONT_MAX_BYTES,
  STUDIO_IMPORT_MAX_BYTES,
  STUDIO_IMPORT_RESUMABLE_DEFAULT_CHUNK_BYTES,
  STUDIO_IMPORT_RESUMABLE_MAX_BYTES,
  STUDIO_IMPORT_RESUMABLE_TTL_MS,
  STUDIO_IMPORT_TEXT_LIMITS,
  StudioImportRefusal,
  StudioImportType,
  isStudioUnlistedImport,
  scanStudioVector,
  sniffStudioImport,
  studioImportKind,
  validateStudioFontImport,
  validateStudioImportText,
} from 'src/utils/studio-imports.js';
import { studioProjectResourceUses } from 'src/utils/studio-inventory.js';
import { isManagedStudioImportPath } from 'src/utils/studio-managed-paths.js';
import { isStudioUuid } from 'src/utils/studio-resources.js';
import { parseStudioLottieDependencies } from 'src/utils/studio-vector-dependencies.js';
import { UUIDv7ParamDto } from 'src/validation.js';

const IMPORT_FOLDER = 'studio-imports';
/** An upload older than this in the incoming folder belongs to a request that never finished. */
const STUDIO_IMPORT_INCOMING_TTL_MS = 6 * 60 * 60 * 1000;
const INCOMING_FOLDER = 'incoming';
const RESUMABLE_FOLDER = 'resumable';
const execFileAsync = promisify(execFile);

/** Where an upload lands before it is checked: the uploader's own private exports folder. */
export const studioImportIncomingFolder = (ownerId: string) =>
  join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), IMPORT_FOLDER, INCOMING_FOLDER);

/** Where in-progress resumable upload session manifests live (FL-1624). */
export const studioImportResumableFolder = (ownerId: string) =>
  join(studioImportIncomingFolder(ownerId), RESUMABLE_FOLDER);

type ResumableImportSession = {
  uploadId: string;
  ownerId: string;
  projectId: string;
  importId: string;
  fileName: string;
  sizeBytes: number;
  receivedBytes: number;
  contentType?: string;
  publicationId?: string;
  processingProvenance?: string;
  stagedPath: string;
  /** The owner's storage reservation; absent on a session started before sessions were charged. */
  reservationId?: string;
  createdAt: string;
  expiresAt: string;
};

const toResumableDto = (session: ResumableImportSession): StudioImportResumableDto => ({
  uploadId: session.uploadId,
  projectId: session.projectId,
  importId: session.importId,
  fileName: session.fileName,
  sizeBytes: session.sizeBytes,
  receivedBytes: session.receivedBytes,
  chunkSizeBytes: STUDIO_IMPORT_RESUMABLE_DEFAULT_CHUNK_BYTES,
  expiresAt: session.expiresAt,
});

/**
 * A fresh scratch path in the incoming folder. Publication only accepts `<uuid>.upload` here, so
 * every file the server stages for `upload()` must take its name from this.
 */
export const studioImportStagePath = (ownerId: string) =>
  join(studioImportIncomingFolder(ownerId), `${randomUUID()}.upload`);

/** Where a checked import is kept for the life of its project. */
export const studioImportProjectFolder = (ownerId: string, projectId: string) =>
  join(StorageCore.getFolderLocation(StorageFolder.Exports, ownerId), IMPORT_FOLDER, projectId);

/**
 * The kind of an import listed among a project's files; fonts (FL-1562) and another editor's
 * original project file (FL-1542) are never listed there.
 */
const listedKind = (contentType: string): StudioProjectImportDto['kind'] => {
  const kind = studioImportKind(contentType);
  if (kind === 'font' || kind === 'original') {
    throw new Error('A font or an original project file is never listed among a project’s files');
  }
  return kind;
};

export const mapStudioProjectImport = (item: StudioProjectImport | PublishedImportReceipt): StudioProjectImportDto => ({
  id: item.id,
  kind: listedKind(item.contentType),
  contentType: item.contentType,
  fileName: item.fileName,
  sizeBytes: item.sizeBytes,
  checksum: item.checksum,
  externalReferences: item.externalReferences,
  createdAt: new Date(item.createdAt).toISOString(),
  ...(item.processingProvenance && { processingProvenance: item.processingProvenance }),
});

/** FL-1542: the stored type of another editor's project file; the extension only names the stored file. */
const editorOriginalType = (fileName: string): StudioImportType => {
  const extension = /\.([a-z\d]{1,12})$/i.exec(fileName)?.[1]?.toLowerCase();
  return {
    contentType: STUDIO_IMPORT_EDITOR_ORIGINAL_TYPE,
    kind: 'original',
    extension: extension ? `.${extension}` : '.project',
  };
};

/** Explicit projection: operational paths, identities and declarations never enter public receipts. */
export const mapStudioImportPublication = (item: PublicationReceipt): StudioImportPublicationDto => ({
  publicationId: item.publicationId,
  importId: item.importId,
  state: item.state,
  createdAt: item.createdAt,
  expiresAt: item.expiresAt,
  cleanupPending: item.cleanupPending,
  // A font's receipt, or an original project file's, names it by id only: the import DTO's kind is
  // the six kinds native clients decode.
  ...(item.imported &&
    !isStudioUnlistedImport(item.imported.contentType) && { imported: mapStudioProjectImport(item.imported) }),
});

/** What a font file said about itself, by checksum: the bytes behind a checksum never change. */
const fontDescriptions = new Map<string, StudioFontDescription>();
const FONT_DESCRIPTION_CACHE = 256;

const rememberFont = (checksum: string, description: StudioFontDescription) => {
  if (fontDescriptions.size >= FONT_DESCRIPTION_CACHE) {
    fontDescriptions.delete(fontDescriptions.keys().next().value!);
  }
  fontDescriptions.set(checksum, description);
};

export const mapStudioProjectFont = (
  item: Pick<StudioProjectImport, 'id' | 'contentType' | 'fileName' | 'sizeBytes' | 'checksum' | 'createdAt'>,
  description: StudioFontDescription,
): StudioProjectFontDto => ({
  id: item.id,
  family: description.family,
  subfamily: description.subfamily,
  weight: description.weight,
  style: description.style,
  format: studioFontFormatOf(item.contentType) ?? description.format,
  fileName: item.fileName,
  sizeBytes: item.sizeBytes,
  checksum: item.checksum,
  createdAt: new Date(item.createdAt).toISOString(),
});

/**
 * Files uploaded into a Studio project (FL-103 microphone recordings, FL-105 media import).
 *
 * Only the project's owner uploads, lists and reads them, the same person who holds the write
 * lease; a reviewer in a shared space never receives the graph, so never its files either. Every
 * other caller gets `404`, as for a project that does not exist. The bytes are the owner's personal
 * data and stay in the owner's private storage; renders and previews reach them only through the
 * FL-90 resolver, which declares them from here and issues its own revision-bound grants.
 */
@Injectable()
export class StudioProjectImportService {
  constructor(
    private logger: LoggingRepository,
    private projects: StudioProjectRepository,
    private storage: StorageRepository,
    private crypto: CryptoRepository,
    private users: UserRepository,
    private studio: StudioProjectService,
    private publications: StudioImportPublicationService,
  ) {
    this.logger.setContext(StudioProjectImportService.name);
  }

  async upload(
    auth: AuthDto,
    projectId: string,
    rawId: string | undefined,
    file: Express.Multer.File | undefined,
    reservationId?: string,
    options: RawOptionalLineage = {},
  ): Promise<StudioProjectImportDto> {
    const { stored } = await this.keep(auth, projectId, rawId, file, reservationId, options, 'file');
    return mapStudioProjectImport(stored);
  }

  /**
   * FL-1562: keep a TrueType, OpenType or WOFF2 font with the project. It goes through the same
   * checks, quota, publication and storage as any import, and is read whole first: a file that is
   * not one well-formed font is refused before anything is kept.
   */
  async uploadFont(
    auth: AuthDto,
    projectId: string,
    rawId: string | undefined,
    file: Express.Multer.File | undefined,
    reservationId?: string,
    options: RawOptionalLineage = {},
  ): Promise<StudioProjectFontDto> {
    const { stored, font } = await this.keep(auth, projectId, rawId, file, reservationId, options, 'font');
    return mapStudioProjectFont(stored, font!);
  }

  /**
   * FL-1542: keep the project file another editor wrote with the Studio project it was imported as,
   * so it can be imported again later. `path` is a file the caller staged with
   * {@link studioImportStagePath}; it is moved into the project's storage or removed. Counted
   * against the owner's storage like any kept file, never listed among the project's files, never
   * placed in a graph, and removed with the project. A retry with the same `importId` is answered
   * by the file already kept.
   */
  async keepEditorOriginal(
    auth: AuthDto,
    projectId: string,
    importId: string,
    file: { path: string; size: number; fileName: string },
  ): Promise<StudioProjectImport> {
    const { stored } = await this.keep(
      auth,
      projectId,
      importId,
      {
        path: file.path,
        size: file.size,
        originalname: file.fileName,
        mimetype: STUDIO_IMPORT_EDITOR_ORIGINAL_TYPE,
      } as Express.Multer.File,
      undefined,
      {},
      'original',
    );
    return stored;
  }

  /** FL-1542: the original project file kept with a project imported from another editor. */
  async getEditorOriginal(auth: AuthDto, projectId: string): Promise<StudioProjectImport | undefined> {
    const project = await this.requireOwnedProject(auth, projectId);
    return (await this.projects.listImports(project.id)).find(
      (item) => item.contentType === STUDIO_IMPORT_EDITOR_ORIGINAL_TYPE,
    );
  }

  private async keep(
    auth: AuthDto,
    projectId: string,
    rawId: string | undefined,
    file: Express.Multer.File | undefined,
    reservationId: string | undefined,
    options: RawOptionalLineage,
    expected: 'file' | 'font' | 'original',
    maxBytes: number = STUDIO_IMPORT_MAX_BYTES,
  ): Promise<{ stored: StudioProjectImport; font?: StudioFontDescription }> {
    let retentionStarted = false;
    let textLabel = 'The file';
    try {
      if (!file?.path) {
        throw new BadRequestException('Choose a file to import');
      }
      if (!isStudioUuid(rawId)) {
        throw new BadRequestException('The import needs the id the editor gave it');
      }
      // Postgres answers ids in lower case; the stored path and every retry use the same spelling.
      const id = rawId.toLowerCase();
      const project = await this.requireOwnedProject(auth, projectId);
      if (project.deletedAt || project.archivedAt) {
        throw new ConflictException('Restore this project before adding files to it');
      }
      if (file.size === 0) {
        throw new BadRequestException('The file is empty');
      }
      if (file.size > maxBytes) {
        throw new PayloadTooLargeException('The file is larger than a Studio import may be');
      }

      // Another editor's project is kept as it came (FL-1542); the import job has already read it.
      const type =
        expected === 'original'
          ? editorOriginalType(file.originalname)
          : sniffStudioImport(
              new Uint8Array(
                (
                  await this.storage.readFile(file.path, { buffer: Buffer.alloc(1024), position: 0, length: 1024 })
                ).subarray(0, Math.min(file.size, 1024)),
              ),
              file.mimetype,
            );
      if (expected !== 'original' && (type.kind === 'font') !== (expected === 'font')) {
        throw new BadRequestException(
          expected === 'font'
            ? 'Choose a .ttf, .otf or .woff2 font file'
            : 'A font is kept with POST /studio/projects/{id}/fonts, not as a project file',
        );
      }
      let font: StudioFontDescription | undefined;
      if (type.kind === 'font') {
        if (file.size > STUDIO_IMPORT_FONT_MAX_BYTES) {
          throw new PayloadTooLargeException(`A font may be at most ${STUDIO_IMPORT_FONT_MAX_BYTES / 1024 / 1024} MB`);
        }
        font = validateStudioFontImport(new Uint8Array(await this.storage.readFile(file.path)));
      }
      let externalReferences: number | null = null;
      // Graphics, caption files and LUTs are text: bounded, read whole and checked in full.
      const limit = STUDIO_IMPORT_TEXT_LIMITS[type.kind];
      if (limit) {
        textLabel = limit.label;
        if (file.size > limit.maxBytes) {
          throw new PayloadTooLargeException(`${limit.label} may be at most ${limit.maxBytes / 1024 / 1024} MB`);
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await this.storage.readFile(file.path));
        externalReferences = scanStudioVector(type, text) ?? null;
        validateStudioImportText(type, text);
        if (type.kind === 'vector' && type.contentType !== 'image/svg+xml') parseStudioLottieDependencies(text);
      }

      // A retry of an import already kept is answered by it; anything new counts against the quota.
      if (!(await this.projects.getImport(project.id, id))) {
        await this.assertQuota(project.ownerId, file.size);
      }

      const checksum = (await this.crypto.hashFile(file.path, 'sha256')).toString('hex');
      let provenance;
      try {
        if (options.processingProvenance !== undefined) {
          if (!isStudioUuid(options.publicationId)) throw new Error('provenance_publication_required');
          if (
            typeof options.processingProvenance !== 'string' ||
            Buffer.byteLength(options.processingProvenance, 'utf8') > 4096
          )
            throw new Error('invalid_provenance_part');
          provenance = parseProcessingProvenance(JSON.parse(options.processingProvenance));
        }
        if (options.publicationId !== undefined && !isStudioUuid(options.publicationId))
          throw new Error('invalid_publication_id');
      } catch {
        throw new BadRequestException('Invalid Studio import provenance or publication id');
      }
      const key = {
        ownerId: project.ownerId,
        projectId: project.id,
        importId: id,
        publicationId: typeof options.publicationId === 'string' ? options.publicationId.toLowerCase() : randomUUID(),
      };
      if (options.publicationId === undefined) {
        await this.publications.register(auth, project.id, key);
      } else {
        const receipt = await this.publications.getPublication(auth, key);
        if (!receipt) throw new ConflictException('publication_registration_required');
        if (receipt.state === 'aborted') throw new ConflictException('publication_aborted');
      }
      // After prepare starts, a lost acknowledgement may hide journal ownership of these bytes.
      retentionStarted = true;
      const stored = await this.publications.retain(auth, {
        key,
        incoming: file.path,
        reservationId,
        declaration: {
          contentType: type.contentType,
          extension: type.extension,
          checksum,
          sizeBytes: file.size,
          fileName: basename(file.originalname || `import${type.extension}`).slice(0, 255) || `import${type.extension}`,
          externalReferences,
          processingProvenance: provenance ? bindProcessingProvenance(provenance, checksum) : null,
        },
      });
      this.studio.forgetResolutions([project.id]);
      this.logger.log(`Studio project ${project.id} import ${stored.id} registered (${stored.contentType})`);
      if (font) {
        rememberFont(stored.checksum, font);
      }
      return { stored, font };
    } catch (error) {
      if (!retentionStarted) {
        if (file?.path) await this.storage.unlink(file.path);
        if (reservationId) await this.projects.deleteUpload(reservationId, auth.user.id);
      }
      if (error instanceof StudioImportRefusal) {
        throw new BadRequestException(error.message);
      }
      if ((error as { code?: unknown }).code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
        throw new BadRequestException(`${textLabel} must be UTF-8 text`);
      }
      throw error;
    }
  }

  async list(auth: AuthDto, projectId: string): Promise<StudioProjectImportDto[]> {
    const project = await this.requireOwnedProject(auth, projectId);
    return (await this.projects.listImports(project.id))
      .filter((item) => !isStudioUnlistedImport(item.contentType))
      .map((item) => mapStudioProjectImport(item));
  }

  /** FL-1562: the fonts kept with one of your projects, each described from its own bytes. */
  async listFonts(auth: AuthDto, projectId: string): Promise<StudioProjectFontDto[]> {
    const project = await this.requireOwnedProject(auth, projectId);
    return this.describeFonts(await this.projects.listImports(project.id));
  }

  private async describeFonts(items: StudioProjectImport[]): Promise<StudioProjectFontDto[]> {
    const fonts: StudioProjectFontDto[] = [];
    for (const item of items) {
      if (!isStudioFontContentType(item.contentType)) {
        continue;
      }
      let description = fontDescriptions.get(item.checksum);
      if (!description) {
        try {
          description = describeStudioFont(new Uint8Array(await this.storage.readFile(item.path)));
          rememberFont(item.checksum, description);
        } catch (error) {
          // A kept font that can no longer be read is left out, as the resolver will refuse it.
          this.logger.warn(`Studio project font ${item.id} could not be read: ${(error as Error).message}`);
          continue;
        }
      }
      fonts.push(mapStudioProjectFont(item, description));
    }
    return fonts;
  }

  async register(
    auth: AuthDto,
    projectId: string,
    body: StudioImportPublicationRegisterDto,
  ): Promise<StudioImportPublicationDto> {
    return mapStudioImportPublication(await this.publications.register(auth, projectId, body));
  }

  async discover(
    auth: AuthDto,
    projectId: string,
    query: StudioImportPublicationQueryDto,
  ): Promise<StudioImportPublicationPageDto> {
    const page = await this.publications.discover(auth, projectId, query.cursor, query.state);
    return { items: page.items.map((receipt) => mapStudioImportPublication(receipt)), nextCursor: page.nextCursor };
  }

  async getPublication(auth: AuthDto, projectId: string, publicationId: string): Promise<StudioImportPublicationDto> {
    const receipt = await this.publications.findPublication(auth, projectId, publicationId);
    if (!receipt) throw new NotFoundException('Studio import publication not found');
    return mapStudioImportPublication(receipt);
  }

  async cancel(
    auth: AuthDto,
    projectId: string,
    importId: string,
    publicationId: string,
  ): Promise<StudioImportPublicationCancelDto> {
    const result = await this.publications.cancel(auth, { ownerId: auth.user.id, projectId, importId, publicationId });
    return { status: result.status, receipt: mapStudioImportPublication(result.receipt) };
  }

  /* ------------------------------------------------------------------ */
  /* FL-1624: Resumable project-kept media uploads (> 2 GiB)             */
  /* ------------------------------------------------------------------ */

  private resumableSessionPath(ownerId: string, uploadId: string): string {
    if (!isStudioUuid(uploadId)) {
      throw new NotFoundException('Resumable upload session not found');
    }
    const folder = resolve(studioImportResumableFolder(ownerId));
    const target = resolve(folder, `${uploadId.toLowerCase()}.session.json`);
    if (!target.startsWith(`${folder}${sep}`)) {
      throw new NotFoundException('Resumable upload session not found');
    }
    return target;
  }

  private async readResumableSession(
    ownerId: string,
    projectId: string,
    uploadId: string,
  ): Promise<ResumableImportSession> {
    if (!isStudioUuid(uploadId)) {
      throw new NotFoundException('Resumable upload session not found');
    }
    let raw: string;
    try {
      raw = await fs.readFile(this.resumableSessionPath(ownerId, uploadId), 'utf8');
    } catch {
      throw new NotFoundException('Resumable upload session not found');
    }
    const session = JSON.parse(raw) as ResumableImportSession;
    if (session.ownerId !== ownerId || session.projectId !== projectId) {
      throw new NotFoundException('Resumable upload session not found');
    }
    if (Date.now() > new Date(session.expiresAt).getTime()) {
      await this.cleanupResumableSession(session);
      throw new NotFoundException('Resumable upload session has expired');
    }
    return session;
  }

  private async writeResumableSession(session: ResumableImportSession): Promise<void> {
    const folder = studioImportResumableFolder(session.ownerId);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const target = this.resumableSessionPath(session.ownerId, session.uploadId);
    const tmp = `${target}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(session), { mode: 0o600 });
    await fs.rename(tmp, target);
  }

  /** The reservation goes only with the bytes it pays for; otherwise publication or the sweep settles it. */
  private async cleanupResumableSession(session: ResumableImportSession, unlinkStage = true): Promise<void> {
    await fs.unlink(this.resumableSessionPath(session.ownerId, session.uploadId)).catch(() => {});
    if (unlinkStage) {
      await this.storage.unlinkIfExists(session.stagedPath);
      if (session.reservationId) {
        await this.projects.deleteUpload(session.reservationId, session.ownerId);
      }
    }
  }

  /** A client that starts an import again has given up on its earlier session, which must not stay charged. */
  private async discardResumableSessions(ownerId: string, projectId: string, importId: string): Promise<void> {
    const folder = studioImportResumableFolder(ownerId);
    for (const name of await fs.readdir(folder).catch(() => [] as string[])) {
      if (!name.endsWith('.session.json')) {
        continue;
      }
      let session: ResumableImportSession;
      try {
        session = JSON.parse(await fs.readFile(join(folder, name), 'utf8')) as ResumableImportSession;
      } catch {
        continue; // finished meanwhile, or unreadable: the sweep removes it
      }
      if (session.projectId === projectId && session.importId === importId) {
        await this.cleanupResumableSession(session);
      }
    }
  }

  async createResumableUpload(
    auth: AuthDto,
    projectId: string,
    dto: StudioImportResumableCreateDto,
  ): Promise<StudioImportResumableDto> {
    const project = await this.requireOwnedProject(auth, projectId);
    if (project.deletedAt || project.archivedAt) {
      throw new ConflictException('Restore this project before adding files to it');
    }
    if (dto.sizeBytes < 1 || dto.sizeBytes > STUDIO_IMPORT_RESUMABLE_MAX_BYTES) {
      throw new PayloadTooLargeException('The file is larger than a Studio resumable import may be');
    }
    const importId = dto.importId.toLowerCase();
    await this.discardResumableSessions(project.ownerId, project.id, importId);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + STUDIO_IMPORT_RESUMABLE_TTL_MS);
    const stagedPath = studioImportStagePath(project.ownerId);
    // The whole declared size is charged before a byte is staged, also for an import id already kept:
    // its bytes are staged all the same.
    const reservation = await this.projects.createUpload(
      {
        ownerId: project.ownerId,
        path: stagedPath,
        sizeBytes: dto.sizeBytes,
        digest: '',
        originalFileName: '',
        manifest: {},
        expiresAt,
      },
      'resumable',
    );
    const session: ResumableImportSession = {
      uploadId: randomUUID(),
      ownerId: project.ownerId,
      projectId: project.id,
      importId,
      fileName: basename(dto.fileName).slice(0, 255) || 'import',
      sizeBytes: dto.sizeBytes,
      receivedBytes: 0,
      ...(dto.contentType && { contentType: dto.contentType }),
      ...(dto.publicationId && { publicationId: dto.publicationId.toLowerCase() }),
      ...(dto.processingProvenance && { processingProvenance: dto.processingProvenance }),
      stagedPath,
      reservationId: reservation.id,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    try {
      await fs.mkdir(studioImportIncomingFolder(project.ownerId), { recursive: true, mode: 0o700 });
      const handle = await fs.open(stagedPath, 'wx', 0o600);
      await handle.close();
      await this.writeResumableSession(session);
    } catch (error) {
      await this.cleanupResumableSession(session);
      throw error;
    }
    return toResumableDto(session);
  }

  async getResumableUpload(auth: AuthDto, projectId: string, uploadId: string): Promise<StudioImportResumableDto> {
    const project = await this.requireOwnedProject(auth, projectId);
    const session = await this.readResumableSession(project.ownerId, project.id, uploadId);
    return toResumableDto(session);
  }

  async appendResumableChunk(
    auth: AuthDto,
    projectId: string,
    uploadId: string,
    offset: number,
    chunk: Buffer,
  ): Promise<StudioImportResumableDto> {
    const project = await this.requireOwnedProject(auth, projectId);
    const session = await this.readResumableSession(project.ownerId, project.id, uploadId);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new BadRequestException('Upload-Offset must be a non-negative integer');
    }
    if (chunk.length === 0) {
      throw new BadRequestException('Chunk body must not be empty');
    }
    if (chunk.length > STUDIO_IMPORT_CHUNK_MAX_BYTES) {
      throw new PayloadTooLargeException(
        `A resumable upload chunk may be at most ${STUDIO_IMPORT_CHUNK_MAX_BYTES / 1024 / 1024} MiB`,
      );
    }
    if (offset !== session.receivedBytes) {
      throw new ConflictException({
        message: `Expected Upload-Offset ${session.receivedBytes}`,
        expectedOffset: session.receivedBytes,
      });
    }
    if (offset + chunk.length > session.sizeBytes) {
      throw new PayloadTooLargeException('Uploaded chunks exceed declared file size');
    }
    const handle = await fs.open(session.stagedPath, 'r+');
    try {
      let written = 0;
      while (written < chunk.length) {
        const result = await handle.write(chunk, written, chunk.length - written, offset + written);
        written += result.bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    session.receivedBytes = offset + chunk.length;
    await this.writeResumableSession(session);
    return toResumableDto(session);
  }

  async completeResumableUpload(auth: AuthDto, projectId: string, uploadId: string): Promise<StudioProjectImportDto> {
    const project = await this.requireOwnedProject(auth, projectId);
    const session = await this.readResumableSession(project.ownerId, project.id, uploadId);
    if (session.receivedBytes !== session.sizeBytes) {
      throw new ConflictException(
        `Upload is incomplete (${session.receivedBytes} of ${session.sizeBytes} bytes received)`,
      );
    }
    const stat = await fs.stat(session.stagedPath).catch(() => null);
    if (!stat || stat.size !== session.sizeBytes) {
      throw new ConflictException('Staged upload size does not match declared file size');
    }
    const file = {
      path: session.stagedPath,
      size: session.sizeBytes,
      originalname: session.fileName,
      mimetype: session.contentType ?? 'application/octet-stream',
    } as Express.Multer.File;
    try {
      const { stored } = await this.keep(
        auth,
        projectId,
        session.importId,
        file,
        session.reservationId,
        {
          ...(session.publicationId && { publicationId: session.publicationId }),
          ...(session.processingProvenance && { processingProvenance: session.processingProvenance }),
        },
        'file',
        STUDIO_IMPORT_RESUMABLE_MAX_BYTES,
      );
      await this.cleanupResumableSession(session, false);
      return mapStudioProjectImport(stored);
    } catch (error) {
      await this.cleanupResumableSession(session, false);
      throw error;
    }
  }

  async abortResumableUpload(auth: AuthDto, projectId: string, uploadId: string): Promise<void> {
    const project = await this.requireOwnedProject(auth, projectId);
    const session = await this.readResumableSession(project.ownerId, project.id, uploadId);
    await this.cleanupResumableSession(session, true);
  }

  /* ------------------------------------------------------------------ */
  /* FL-1624: Assemble DPX/EXR/TIFF image-sequence clip at a frame rate  */
  /* ------------------------------------------------------------------ */

  async assembleImageSequence(
    auth: AuthDto,
    projectId: string,
    dto: StudioImportImageSequenceCreateDto,
  ): Promise<StudioProjectImportDto> {
    const project = await this.requireOwnedProject(auth, projectId);
    if (project.deletedAt || project.archivedAt) {
      throw new ConflictException('Restore this project before adding files to it');
    }
    if (!isValidImageSequenceFrameRate(dto.frameRate)) {
      throw new BadRequestException('Image-sequence frameRate must be a valid positive rational');
    }
    const sortedFrames = [...dto.frames].sort((a, b) => a.frameNumber - b.frameNumber);
    const seenNumbers = new Set<number>();
    const resolvedFrames: Array<{ frameNumber: number; path: string; format: ImageSequenceFormat; extension: string }> =
      [];
    let sequenceFormat: ImageSequenceFormat | null = null;

    for (const entry of sortedFrames) {
      if (seenNumbers.has(entry.frameNumber)) {
        throw new BadRequestException(`Duplicate frame number ${entry.frameNumber} in image sequence`);
      }
      seenNumbers.add(entry.frameNumber);
      const item = await this.projects.getImport(project.id, entry.importId.toLowerCase());
      if (!item) {
        throw new NotFoundException(`Image-sequence frame ${entry.importId} was not found in this project`);
      }
      const head = new Uint8Array(
        (await this.storage.readFile(item.path, { buffer: Buffer.alloc(16), position: 0, length: 16 })).subarray(0, 16),
      );
      const sniffed = sniffImageSequenceFrame(head);
      if (!sniffed) {
        throw new BadRequestException(`Frame ${entry.importId} is not a DPX, EXR or TIFF image`);
      }
      if (sequenceFormat && sniffed.format !== sequenceFormat) {
        throw new BadRequestException('All frames in an image-sequence clip must have the same format');
      }
      sequenceFormat = sniffed.format;
      resolvedFrames.push({
        frameNumber: entry.frameNumber,
        path: item.path,
        format: sniffed.format,
        extension: sniffed.extension,
      });
    }

    const workDir = await fs.mkdtemp(join(tmpdir(), 'frameleaf-imgseq-'));
    const incoming = studioImportIncomingFolder(project.ownerId);
    await fs.mkdir(incoming, { recursive: true, mode: 0o700 });
    const stagedPath = studioImportStagePath(project.ownerId);
    const assembledTemp = join(workDir, 'sequence.mov');
    try {
      const ext = resolvedFrames[0].extension;
      for (const [index, frame] of resolvedFrames.entries()) {
        const numbered = join(workDir, `frame_${String(index).padStart(6, '0')}${ext}`);
        await fs.symlink(frame.path, numbered);
      }
      const args = buildImageSequenceFfmpegArgs({
        inputPattern: join(workDir, `frame_%06d${ext}`),
        outputPath: assembledTemp,
        format: sequenceFormat!,
        frameRate: dto.frameRate,
        startNumber: 0,
      });
      await execFileAsync('ffmpeg', args, { timeout: 30 * 60_000 });
      await fs.copyFile(assembledTemp, stagedPath);
      const stat = await fs.stat(stagedPath);
      const cleanName = basename(dto.name).replace(/\.[^.]+$/, '') || 'image-sequence';
      const { stored } = await this.keep(
        auth,
        projectId,
        dto.id,
        {
          path: stagedPath,
          size: stat.size,
          originalname: `${cleanName}.mov`,
          mimetype: 'video/quicktime',
        } as Express.Multer.File,
        undefined,
        { ...(dto.publicationId && { publicationId: dto.publicationId }) },
        'file',
        STUDIO_IMPORT_RESUMABLE_MAX_BYTES,
      );
      return mapStudioProjectImport(stored);
    } catch (error) {
      await fs.unlink(stagedPath).catch(() => {});
      throw error;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * FL-348: what a project keeps and uses. The files kept with it, and the fonts, bundled LUTs and
   * models its head graph names, each with whether it may run on this server. Owner only, like the
   * kept files themselves.
   */
  async inventory(auth: AuthDto, projectId: string): Promise<StudioProjectInventoryDto> {
    const project = await this.requireOwnedProject(auth, projectId);
    const kept = await this.projects.listImports(project.id);
    const keptFiles = kept
      .filter((item) => !isStudioUnlistedImport(item.contentType))
      .map((item) => mapStudioProjectImport(item));
    const head =
      project.currentRevision > 0 ? await this.projects.getRevision(project.id, project.currentRevision) : undefined;
    const graph = (head?.envelope as { graph?: unknown } | undefined)?.graph ?? null;
    const keptFonts = await this.describeFonts(kept);
    const uses = studioProjectResourceUses(graph, undefined, new Set(keptFonts.map((font) => font.id)));
    return {
      projectId: project.id,
      revision: head ? project.currentRevision : 0,
      keptFiles,
      keptFonts,
      fonts: uses.filter((use) => use.kind === 'font'),
      luts: uses.filter((use) => use.kind === 'lut'),
      models: uses.filter((use) => use.kind === 'model'),
    };
  }

  async getFile(auth: AuthDto, projectId: string, importId: string): Promise<FileDownloadResponse> {
    const project = await this.requireOwnedProject(auth, projectId);
    const item = await this.projects.getImport(project.id, importId);
    if (!item) {
      throw new NotFoundException('Studio project import not found');
    }
    return new FileDownloadResponse({
      path: item.path,
      // An SVG is declared UTF-8, the only encoding its scan accepted.
      contentType: item.contentType === 'image/svg+xml' ? 'image/svg+xml; charset=utf-8' : item.contentType,
      // The bytes behind an id never change, so the browser may keep them for the session.
      cacheControl: CacheControl.PrivateWithCache,
      fileName: item.fileName,
    });
  }

  /**
   * Remove what outlives its project: the files of imports whose project was deleted for good, and
   * uploads left in the incoming folder by a request that failed before it was answered. Run by the
   * Studio lifecycle sweep.
   */
  async sweep(now: Date = new Date()): Promise<void> {
    const recovery = await this.publications.recover();
    if (recovery.deferred) this.logger.warn(`Deferred ${recovery.deferred} Studio publication cleanup attempts`);
    // Each registered path is guarded separately. Never remove an entire folder: it can hold
    // capture-pinned bytes or unknown files, and restored imports live outside studio-imports.
    for (const orphan of await this.projects.listOrphanImportProjects()) {
      try {
        await this.projects.deleteImports(orphan.projectId, orphan.ownerId, async (item) => {
          if (!isManagedStudioImportPath(item))
            throw new Error('Studio import cleanup path is not a declared managed file');
          // `true`: a duplicated project's files are hard links to the first project's
          await assertOwnerRestorePath([StorageCore.getBaseFolder(StorageFolder.Exports)], item.path, true);
          const evidence = await captureOwnerRestoreFile(
            item.path,
            async (path) => (await this.crypto.hashFile(path, 'sha256')).toString('hex'),
            true,
          );
          if (evidence.identity && (evidence.sha256 !== item.checksum || evidence.size !== BigInt(item.sizeBytes)))
            throw new Error('Studio import cleanup file identity changed');
          await assertOwnerRestoreFile(item.path, evidence.identity, false, true);
          await this.storage.unlink(item.path);
        });
      } catch (error) {
        this.logger.warn(`Could not remove the imports of deleted Studio project ${orphan.projectId}: ${error}`);
        continue;
      }
    }
    const exports = StorageCore.getBaseFolder(StorageFolder.Exports);
    for (const ownerId of await this.storage.readdir(exports).catch(() => [] as string[])) {
      if (!isStudioUuid(ownerId)) {
        continue;
      }
      const incoming = studioImportIncomingFolder(ownerId);
      for (const name of await this.storage.readdir(incoming).catch(() => [] as string[])) {
        const path = join(incoming, name);
        if (!name.endsWith('.upload') || !isStudioUuid(name.slice(0, -7))) continue;
        try {
          await this.releaseIncoming(ownerId, path, now);
        } catch (error) {
          this.logger.warn(`Deferred Studio incoming cleanup: ${error}`);
        }
      }
      const resumableDir = studioImportResumableFolder(ownerId);
      for (const name of await fs.readdir(resumableDir).catch(() => [] as string[])) {
        if (!name.endsWith('.session.json')) continue;
        const sessionPath = join(resumableDir, name);
        try {
          const session = JSON.parse(await fs.readFile(sessionPath, 'utf8')) as ResumableImportSession;
          if (now.getTime() > new Date(session.expiresAt).getTime()) {
            await this.cleanupResumableSession(session, true);
          }
        } catch {
          await fs.unlink(sessionPath).catch(() => {});
        }
      }
    }
  }

  /** Internal lifecycle entry point, also used by expired request reservation cleanup. */
  async releaseIncoming(ownerId: string, path: string, now: Date): Promise<boolean> {
    return this.publications.cleanupIncoming(
      ownerId,
      path,
      new Date(now.getTime() - STUDIO_IMPORT_INCOMING_TTL_MS),
      async (identity) => {
        await assertOwnerRestorePath([StorageCore.getBaseFolder(StorageFolder.Exports)], path);
        await assertOwnerRestoreFile(path, identity);
        await this.storage.unlink(path);
      },
    );
  }

  /** New imports count against the owner's storage quota with their library, when one is set. */
  private async assertQuota(ownerId: string, bytes: number) {
    const user = await this.users.get(ownerId, {});
    if (!user || user.quotaSizeInBytes === null || user.quotaSizeInBytes === undefined) {
      return;
    }
    const used = Number(user.quotaUsageInBytes) + (await this.projects.getImportBytes(ownerId));
    if (used + bytes > Number(user.quotaSizeInBytes)) {
      throw new PayloadTooLargeException('This file would take you over your storage quota');
    }
  }

  /**
   * The owner's own project. A shared link or someone who cannot see the project gets `404`, as for
   * a project that does not exist; a reviewer, who can see it, gets `403` (FL-112 ruling, 2026-09-30).
   */
  private async requireOwnedProject(auth: AuthDto, projectId: string) {
    if (auth.sharedLink || !UUIDv7ParamDto.schema.safeParse({ id: projectId }).success) {
      throw new NotFoundException('Studio project not found');
    }
    return this.studio.requireOwnedProject(auth, projectId, 'Only the owner can import into a Studio project');
  }
}
