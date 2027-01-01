/**
 * Files kept with a Studio project rather than the library (FL-103 microphone takes, FL-105 media
 * import): the host side of `POST/GET /studio/projects/:id/imports`.
 *
 * The editor gives each imported file its own media id and places clips by it; the server keeps
 * the file under that id, owner-only, and its resolver treats a media id the project declares as
 * that import. The host never trusts the editor's name or type: the server reads both from the
 * bytes, and a refusal (a script in an SVG, a file it cannot place) comes back as an error.
 */
import {
  getStudioProjectFonts,
  getStudioProjectImports,
  importStudioProjectFont,
  registerStudioImportPublication,
  getStudioImportPublications,
  cancelStudioImportPublication,
  type StudioImportPublicationDto,
  importStudioProjectFile,
  StudioProjectImportKind,
  type StudioProjectFontDto,
  type StudioProjectImportDto,
} from '@frameleaf/sdk';
import { getStudioProjectImportUrl } from '$lib/utils';
import type {
  StudioProjectFontRef,
  StudioProjectFontUpload,
  StudioProjectImportRef,
  StudioProjectImportUpload,
  StudioPublicationReceipt,
} from './host-contract';
import type { RetentionApi } from './import-retention';

/** Freecut reads a Lottie animation by its own type; the server records the JSON it read. */
const editorMimeType = (dto: StudioProjectImportDto) =>
  dto.kind === 'vector' && dto.contentType === 'application/json' ? 'application/lottie+json' : dto.contentType;

export const toStudioProjectImport = (projectId: string, dto: StudioProjectImportDto): StudioProjectImportRef => ({
  id: dto.id,
  kind: dto.kind as StudioProjectImportRef['kind'],
  name: dto.fileName,
  mimeType: editorMimeType(dto),
  sizeBytes: dto.sizeBytes,
  checksum: dto.checksum,
  url: getStudioProjectImportUrl(projectId, dto.id),
  ...(dto.processingProvenance && { processingProvenance: dto.processingProvenance }),
});

/**
 * What the editor's media bin can place. A caption file or a LUT kept with the project is not bin
 * media: the editor would list it as a clip it cannot read, so it is not offered as one.
 */
const binKinds = new Set<StudioProjectImportDto['kind']>([
  StudioProjectImportKind.Audio,
  StudioProjectImportKind.Image,
  StudioProjectImportKind.Video,
  StudioProjectImportKind.Vector,
]);

export const isStudioBinImport = (dto: StudioProjectImportDto) => binKinds.has(dto.kind);

/**
 * What the editor is given: bin media, and LUTs kept with the project (FL-1558), which a colour
 * effect reads by id and the editor keeps out of the bin. Caption files are not given.
 */
export const isStudioEditorImport = (dto: StudioProjectImportDto) =>
  isStudioBinImport(dto) || dto.kind === StudioProjectImportKind.Lut;

/**
 * FL-1562: a font kept with the project, for the editor to read by id when a title's family is
 * listed in the project's `metadata.fonts`. It is never bin media.
 */
export const toStudioProjectFont = (projectId: string, dto: StudioProjectFontDto): StudioProjectImportRef => ({
  id: dto.id,
  kind: 'font',
  name: dto.fileName,
  mimeType: `font/${dto.format}`,
  sizeBytes: dto.sizeBytes,
  checksum: dto.checksum,
  url: getStudioProjectImportUrl(projectId, dto.id),
});

export const loadStudioProjectImports = async (
  projectId: string,
  signal?: AbortSignal,
): Promise<StudioProjectImportRef[]> => {
  const options = signal ? { signal } : undefined;
  const [imports, fonts] = await Promise.all([
    getStudioProjectImports({ id: projectId }, options),
    getStudioProjectFonts({ id: projectId }, options),
  ]);
  return [
    ...imports
      .filter((dto: StudioProjectImportDto) => isStudioEditorImport(dto))
      .map((dto: StudioProjectImportDto) => toStudioProjectImport(projectId, dto)),
    ...fonts.map((dto: StudioProjectFontDto) => toStudioProjectFont(projectId, dto)),
  ];
};

/** Files above 2 GiB switch automatically to the resumable chunked import protocol (FL-1624). */
export const STUDIO_IMPORT_DIRECT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const RESUMABLE_MAX_RETRIES = 3;

type ResumableSessionResponse = {
  uploadId: string;
  receivedBytes: number;
  chunkSizeBytes: number;
};

/**
 * FL-1624: upload a project-kept media file (especially > 2 GiB) using the resumable chunked
 * endpoints with automatic offset recovery on transient network failures.
 */
export const uploadStudioProjectImportResumable = async (
  projectId: string,
  upload: StudioProjectImportUpload,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<StudioProjectImportRef> => {
  const base = `/api/studio/projects/${encodeURIComponent(projectId)}/imports/resumable`;
  const createRes = await fetchImpl(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    signal,
    body: JSON.stringify({
      importId: upload.id,
      fileName: upload.fileName,
      sizeBytes: upload.file.size,
      ...(upload.file.type && { contentType: upload.file.type }),
      ...(upload.publicationId !== undefined && { publicationId: upload.publicationId }),
      ...(upload.processingProvenance !== undefined && {
        processingProvenance: JSON.stringify(upload.processingProvenance),
      }),
    }),
  });
  if (!createRes.ok) {
    throw new Error(`Could not start resumable import (${createRes.status})`);
  }
  const session = (await createRes.json()) as ResumableSessionResponse;
  const sessionUrl = `${base}/${encodeURIComponent(session.uploadId)}`;
  let offset = session.receivedBytes;
  const chunkSize = Math.max(1, session.chunkSizeBytes);

  while (offset < upload.file.size) {
    const end = Math.min(upload.file.size, offset + chunkSize);
    const slice = upload.file.slice(offset, end);
    let sent = false;
    let lastError: unknown;
    for (let attempt = 0; attempt <= RESUMABLE_MAX_RETRIES; attempt++) {
      try {
        const patchRes = await fetchImpl(sessionUrl, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Upload-Offset': String(offset),
          },
          credentials: 'include',
          signal,
          body: slice,
        });
        if (patchRes.status === 409) {
          const expected = Number(patchRes.headers.get('Upload-Offset'));
          if (Number.isSafeInteger(expected) && expected >= 0) {
            offset = expected;
            sent = true;
            break;
          }
        }
        if (!patchRes.ok) {
          throw new Error(`Resumable import chunk failed (${patchRes.status})`);
        }
        const updated = (await patchRes.json()) as ResumableSessionResponse;
        offset = updated.receivedBytes;
        sent = true;
        break;
      } catch (error) {
        lastError = error;
        if (signal?.aborted || attempt === RESUMABLE_MAX_RETRIES) {
          break;
        }
        const statusRes = await fetchImpl(sessionUrl, { method: 'GET', credentials: 'include', signal }).catch(
          () => null,
        );
        if (statusRes?.ok) {
          const current = (await statusRes.json()) as ResumableSessionResponse;
          offset = current.receivedBytes;
          break;
        }
      }
    }
    if (!sent && lastError) {
      // Nothing resumes this session, and until it is gone its full size counts against the quota.
      await fetchImpl(sessionUrl, { method: 'DELETE', credentials: 'include', keepalive: true }).catch(() => null);
      throw lastError;
    }
  }

  const completeRes = await fetchImpl(`${sessionUrl}/complete`, {
    method: 'POST',
    credentials: 'include',
    signal,
  });
  if (!completeRes.ok) {
    throw new Error(`Could not complete resumable import (${completeRes.status})`);
  }
  const dto = (await completeRes.json()) as StudioProjectImportDto;
  return toStudioProjectImport(projectId, dto);
};

export const uploadStudioProjectImport = async (
  projectId: string,
  upload: StudioProjectImportUpload,
  signal?: AbortSignal,
): Promise<StudioProjectImportRef> => {
  if (upload.file.size > STUDIO_IMPORT_DIRECT_MAX_BYTES) {
    return uploadStudioProjectImportResumable(projectId, upload, signal);
  }
  const file = new File([upload.file], upload.fileName, { type: upload.file.type });
  const dto = await importStudioProjectFile(
    {
      id: projectId,
      studioProjectImportCreateDto: {
        id: upload.id,
        file,
        ...(upload.publicationId !== undefined && { publicationId: upload.publicationId }),
        ...(upload.processingProvenance !== undefined && {
          processingProvenance: JSON.stringify(upload.processingProvenance),
        }),
      },
    },
    signal ? { signal } : undefined,
  );
  return toStudioProjectImport(projectId, dto);
};

/**
 * FL-1562: keep a font file added in the title inspector with the project. The server reads the
 * family, weight and style from the bytes; they come back with the reference the editor reads the
 * file by, for it to list the face in `metadata.fonts`.
 */
export const uploadStudioProjectFont = async (
  projectId: string,
  upload: StudioProjectFontUpload,
  signal?: AbortSignal,
): Promise<StudioProjectFontRef> => {
  const file = new File([upload.file], upload.fileName, { type: upload.file.type });
  const dto = await importStudioProjectFont(
    { id: projectId, studioProjectFontCreateDto: { id: upload.id, file } },
    signal ? { signal } : undefined,
  );
  return {
    ...toStudioProjectFont(projectId, dto),
    kind: 'font',
    family: dto.family,
    weight: dto.weight,
    style: dto.style,
  };
};

/** Pick the public receipt fields; never forward a server row or filesystem declaration. */
export const toStudioPublicationReceipt = (
  projectId: string,
  dto: StudioImportPublicationDto,
): StudioPublicationReceipt => {
  if (dto.imported && (dto.state !== 'published' || dto.imported.id !== dto.importId)) {
    throw new Error('receipt_binding_changed');
  }
  return {
    publicationId: dto.publicationId,
    importId: dto.importId,
    state: dto.state,
    createdAt: dto.createdAt,
    expiresAt: dto.expiresAt,
    cleanupPending: dto.cleanupPending,
    ...(dto.imported &&
      isStudioBinImport(dto.imported) && { imported: toStudioProjectImport(projectId, dto.imported) }),
  };
};

/** SDK transport belongs to the host; the frame receives only public structured results. */
export const createStudioRetentionApi = (signal: AbortSignal): RetentionApi => ({
  register: async (projectId, importId, publicationId) =>
    toStudioPublicationReceipt(
      projectId,
      await registerStudioImportPublication(
        { id: projectId, studioImportPublicationRegisterDto: { importId, publicationId } },
        { signal },
      ),
    ),
  upload: (projectId, upload) => uploadStudioProjectImport(projectId, upload, signal),
  discover: async (projectId, cursor) => {
    const page = await getStudioImportPublications(
      { id: projectId, ...(cursor !== undefined && { cursor }) },
      { signal },
    );
    if (page.items.length > 100) {
      throw new Error('invalid_receipt_page');
    }
    return {
      items: page.items.map((dto: StudioImportPublicationDto) => toStudioPublicationReceipt(projectId, dto)),
      nextCursor: page.nextCursor,
    };
  },
  cancel: async (projectId, importId, publicationId) => {
    const result = await cancelStudioImportPublication({ id: projectId, importId, publicationId }, { signal });
    if (result.receipt.importId !== importId || result.receipt.publicationId !== publicationId) {
      throw new Error('receipt_binding_changed');
    }
    return { status: result.status, receipt: toStudioPublicationReceipt(projectId, result.receipt) };
  },
});
