import {
  importStudioProjectFile,
  importStudioProjectFont,
  StudioProjectFontFormat,
  StudioProjectFontStyle,
  StudioProjectImportKind,
  getStudioProjectFonts,
  getStudioProjectImports,
  registerStudioImportPublication,
  getStudioImportPublications,
  cancelStudioImportPublication,
} from '@frameleaf/sdk';
import {
  isStudioBinImport,
  isStudioEditorImport,
  createStudioRetentionApi,
  toStudioPublicationReceipt,
  loadStudioProjectImports,
  toStudioProjectImport,
  uploadStudioProjectFont,
  uploadStudioProjectImport,
  uploadStudioProjectImportResumable,
} from '$lib/frameleaf/studio/project-imports';

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  importStudioProjectFile: vi.fn(),
  importStudioProjectFont: vi.fn(),
  getStudioProjectImports: vi.fn(),
  getStudioProjectFonts: vi.fn(async () => []),
  registerStudioImportPublication: vi.fn(),
  getStudioImportPublications: vi.fn(),
  cancelStudioImportPublication: vi.fn(),
}));

describe('Studio project imports (FL-103 / FL-105)', () => {
  const dto = {
    id: '4b0f4b2e-5d3a-4c55-9e0e-6b9f4c7d8e01',
    kind: StudioProjectImportKind.Audio,
    contentType: 'audio/webm',
    fileName: 'Voiceover 1.webm',
    sizeBytes: 1024,
    checksum: 'a'.repeat(64),
    externalReferences: null,
    createdAt: '2026-09-29T00:00:00.000Z',
  };

  it('offers a kept file to the editor under its media id, read through the owner-only file route', () => {
    const ref = toStudioProjectImport('0198a1c2-0000-7000-8000-0000000000aa', dto);
    expect(ref).toEqual({
      id: dto.id,
      kind: 'audio',
      name: 'Voiceover 1.webm',
      mimeType: 'audio/webm',
      sizeBytes: 1024,
      checksum: dto.checksum,
      url: `/api/studio/projects/0198a1c2-0000-7000-8000-0000000000aa/imports/${dto.id}/file`,
    });
  });

  it('gives a Lottie animation the type the editor reads it by', () => {
    const lottie = { ...dto, kind: StudioProjectImportKind.Vector, contentType: 'application/json' };
    expect(toStudioProjectImport('p', lottie).mimeType).toBe('application/lottie+json');
    const svg = { ...dto, kind: StudioProjectImportKind.Vector, contentType: 'image/svg+xml' };
    expect(toStudioProjectImport('p', svg).mimeType).toBe('image/svg+xml');
  });

  it('does not offer a kept caption file or LUT to the media bin (FL-105)', () => {
    expect(isStudioBinImport(dto)).toBe(true);
    expect(isStudioBinImport({ ...dto, kind: StudioProjectImportKind.Vector })).toBe(true);
    expect(isStudioBinImport({ ...dto, kind: StudioProjectImportKind.Captions, contentType: 'text/vtt' })).toBe(false);
    expect(isStudioBinImport({ ...dto, kind: StudioProjectImportKind.Lut, contentType: 'text/x-cube-lut' })).toBe(
      false,
    );
  });

  it('gives the editor a kept LUT, which a colour effect names by id, but not a caption file (FL-1558)', () => {
    const lut = { ...dto, kind: StudioProjectImportKind.Lut, contentType: 'text/x-cube-lut' };
    expect(isStudioEditorImport(lut)).toBe(true);
    expect(toStudioProjectImport('p', lut)).toMatchObject({ kind: 'lut', mimeType: 'text/x-cube-lut' });
    expect(isStudioEditorImport(dto)).toBe(true);
    expect(isStudioEditorImport({ ...dto, kind: StudioProjectImportKind.Captions, contentType: 'text/vtt' })).toBe(
      false,
    );
  });
});

it('preserves canonical retained provenance and omits it on legacy imports', () => {
  const processingProvenance = {
    version: 1 as const,
    family: 'anime4k' as const,
    evidence: 'client-reported' as const,
    variant: 'animation' as const,
    source: { namespace: 'freecut-media' as const, id: 'take', projectId: '0198a1c2-0000-7000-8000-0000000000aa' },
    input: { width: 640, height: 360 },
    output: { width: 1280, height: 720, fps: 30, frameCount: 30, codec: 'avc1' },
    outputSha256: 'ab'.repeat(32),
  };
  const dto = {
    id: 'take',
    kind: StudioProjectImportKind.Video,
    contentType: 'video/mp4',
    fileName: 'out.mp4',
    sizeBytes: 4,
    checksum: processingProvenance.outputSha256,
    externalReferences: null,
    createdAt: '2026-10-11T00:00:00Z',
  };
  expect(toStudioProjectImport('p', { ...dto, processingProvenance }).processingProvenance).toEqual(
    processingProvenance,
  );
  expect(Object.hasOwn(toStudioProjectImport('p', dto), 'processingProvenance')).toBe(false);
});

it('encodes host upload provenance exactly once and keeps legacy fields absent', async () => {
  const provenance = {
    version: 1 as const,
    family: 'anime4k' as const,
    evidence: 'client-reported' as const,
    variant: 'animation' as const,
    source: { namespace: 'freecut-media' as const, id: 'take', projectId: 'project' },
    input: { width: 640, height: 360 },
    output: { width: 1280, height: 720, fps: 30, frameCount: 30, codec: 'avc1' },
  };
  vi.mocked(importStudioProjectFile).mockResolvedValue({
    id: 'take',
    kind: StudioProjectImportKind.Video,
    contentType: 'video/mp4',
    fileName: 'out.mp4',
    sizeBytes: 4,
    checksum: 'ab'.repeat(32),
    externalReferences: null,
    createdAt: '2026-10-11T00:00:00Z',
  });
  const upload = { id: 'take', fileName: 'out.mp4', file: new Blob(['test'], { type: 'video/mp4' }) };
  await uploadStudioProjectImport('project', {
    ...upload,
    publicationId: 'publication',
    processingProvenance: provenance,
  });
  expect(importStudioProjectFile).toHaveBeenLastCalledWith(
    {
      id: 'project',
      studioProjectImportCreateDto: {
        id: 'take',
        file: expect.any(File),
        publicationId: 'publication',
        processingProvenance: JSON.stringify(provenance),
      },
    },
    undefined,
  );
  await uploadStudioProjectImport('project', upload);
  expect(importStudioProjectFile).toHaveBeenLastCalledWith(
    {
      id: 'project',
      studioProjectImportCreateDto: { id: 'take', file: expect.any(File) },
    },
    undefined,
  );
});

const retentionProject = '0198a1c2-0000-7000-8000-0000000000aa';
const retentionDto = {
  id: '4b0f4b2e-5d3a-4c55-9e0e-6b9f4c7d8e01',
  kind: StudioProjectImportKind.Video,
  contentType: 'video/mp4',
  fileName: 'out.mp4',
  sizeBytes: 4,
  checksum: 'ab'.repeat(32),
  externalReferences: null,
  createdAt: new Date(0).toISOString(),
};
const receiptDto = {
  importId: retentionDto.id,
  publicationId: '4b0f4b2e-5d3a-4c55-9e0e-6b9f4c7d8e02',
  state: 'published' as const,
  createdAt: new Date(0).toISOString(),
  expiresAt: new Date(21_600_000).toISOString(),
  cleanupPending: true,
  imported: retentionDto,
};

it('maps only public receipt fields and canonical original-project URLs', () => {
  const dto = {
    ...receiptDto,
    stagedPath: '/private/stage',
    declaration: { path: '/private/file' },
    imported: { ...retentionDto, targetPath: '/private/file' },
  };
  const mapped = toStudioPublicationReceipt(retentionProject, dto);
  expect(mapped).toEqual({ ...receiptDto, imported: toStudioProjectImport(retentionProject, retentionDto) });
  expect(JSON.stringify(mapped)).not.toContain('/private/');
  expect(() =>
    toStudioPublicationReceipt(retentionProject, { ...receiptDto, imported: { ...retentionDto, id: 'foreign' } }),
  ).toThrow('receipt_binding_changed');
  expect(() => toStudioPublicationReceipt(retentionProject, { ...receiptDto, state: 'preparing' })).toThrow(
    'receipt_binding_changed',
  );
});

it('binds SDK register/discover/cancel to one host project and cancellable request without local discovery IDs', async () => {
  vi.mocked(registerStudioImportPublication).mockResolvedValueOnce(receiptDto);
  vi.mocked(getStudioImportPublications).mockResolvedValueOnce({ items: [receiptDto], nextCursor: 'server_cursor' });
  vi.mocked(getStudioImportPublications).mockResolvedValueOnce({ items: [], nextCursor: null });
  vi.mocked(cancelStudioImportPublication).mockResolvedValueOnce({ status: 'already-published', receipt: receiptDto });
  const controller = new AbortController();
  const api = createStudioRetentionApi(controller.signal);
  expect(await api.register(retentionProject, retentionDto.id, receiptDto.publicationId)).toEqual(
    toStudioPublicationReceipt(retentionProject, receiptDto),
  );
  expect(registerStudioImportPublication).toHaveBeenLastCalledWith(
    {
      id: retentionProject,
      studioImportPublicationRegisterDto: { importId: retentionDto.id, publicationId: receiptDto.publicationId },
    },
    { signal: controller.signal },
  );
  const first = await api.discover(retentionProject);
  expect(getStudioImportPublications).toHaveBeenLastCalledWith({ id: retentionProject }, { signal: controller.signal });
  await api.discover(retentionProject, first.nextCursor!);
  expect(getStudioImportPublications).toHaveBeenLastCalledWith(
    { id: retentionProject, cursor: 'server_cursor' },
    { signal: controller.signal },
  );
  expect((await api.cancel(retentionProject, retentionDto.id, receiptDto.publicationId)).status).toBe(
    'already-published',
  );
  expect(cancelStudioImportPublication).toHaveBeenLastCalledWith(
    { id: retentionProject, importId: retentionDto.id, publicationId: receiptDto.publicationId },
    { signal: controller.signal },
  );
});

it('reloads every canonical import independently of an unavailable receipt page', async () => {
  const files = Array.from({ length: 101 }, (_, i) => ({
    ...retentionDto,
    id: `4b0f4b2e-5d3a-4c55-9e0e-${String(i).padStart(12, '0')}`,
  }));
  vi.mocked(getStudioProjectImports).mockResolvedValueOnce(files);
  vi.mocked(getStudioImportPublications).mockRejectedValueOnce(new Error('unavailable'));
  const controller = new AbortController();
  const api = createStudioRetentionApi(controller.signal);
  await expect(api.discover(retentionProject)).rejects.toThrow('unavailable');
  const loaded = await loadStudioProjectImports(retentionProject, controller.signal);
  expect(loaded).toHaveLength(101);
  expect(new Set(loaded.map((item) => item.id)).size).toBe(101);
});

it('hands the editor the fonts kept with the project, by id and never as bin media (FL-1562)', async () => {
  const font = {
    id: '4b0f4b2e-5d3a-4c55-9e0e-6b9f4c7d8e09',
    family: 'Brand Sans',
    subfamily: 'Bold',
    weight: 700,
    style: StudioProjectFontStyle.Normal,
    format: StudioProjectFontFormat.Woff2,
    fileName: 'Brand-Bold.woff2',
    sizeBytes: 40_000,
    checksum: 'c'.repeat(64),
    createdAt: '2026-11-15T00:00:00.000Z',
  };
  vi.mocked(getStudioProjectImports).mockResolvedValueOnce([]);
  vi.mocked(getStudioProjectFonts).mockResolvedValueOnce([font]);
  const controller = new AbortController();
  expect(await loadStudioProjectImports(retentionProject, controller.signal)).toEqual([
    {
      id: font.id,
      kind: 'font',
      name: 'Brand-Bold.woff2',
      mimeType: 'font/woff2',
      sizeBytes: 40_000,
      checksum: font.checksum,
      url: expect.stringContaining(`/studio/projects/${retentionProject}/imports/${font.id}/file`),
    },
  ]);
  expect(getStudioProjectFonts).toHaveBeenLastCalledWith({ id: retentionProject }, { signal: controller.signal });
});

it('keeps an added font with the project and answers the face the server read (FL-1562)', async () => {
  const project = '5c1f5c3f-6e4b-4d66-8f1f-7c0a5d8e9f12';
  const font = {
    id: '9d2a7c1e-3b4f-4a6d-8e5c-1f2a3b4c5d6e',
    family: 'Brandon Grotesque',
    subfamily: 'Bold Italic',
    weight: 700,
    style: StudioProjectFontStyle.Italic,
    format: StudioProjectFontFormat.Otf,
    fileName: 'Brandon-BoldItalic.otf',
    sizeBytes: 52_000,
    checksum: 'd'.repeat(64),
    createdAt: '2026-11-26T00:00:00.000Z',
  };
  vi.mocked(importStudioProjectFont).mockResolvedValueOnce(font);
  const controller = new AbortController();
  const kept = await uploadStudioProjectFont(
    project,
    { id: font.id, fileName: font.fileName, file: new Blob(['OTTO'], { type: 'font/otf' }) },
    controller.signal,
  );
  expect(kept).toEqual({
    id: font.id,
    kind: 'font',
    name: 'Brandon-BoldItalic.otf',
    mimeType: 'font/otf',
    sizeBytes: 52_000,
    checksum: font.checksum,
    url: expect.stringContaining(`/studio/projects/${project}/imports/${font.id}/file`),
    family: 'Brandon Grotesque',
    weight: 700,
    style: 'italic',
  });
  const [request, options] = vi.mocked(importStudioProjectFont).mock.calls.at(-1)!;
  expect(request.id).toBe(project);
  expect(request.studioProjectFontCreateDto.id).toBe(font.id);
  expect((request.studioProjectFontCreateDto.file as File).name).toBe('Brandon-BoldItalic.otf');
  expect(options).toEqual({ signal: controller.signal });
});

it('discards a resumable upload it gives up on, so the server frees its storage', async () => {
  const controller = new AbortController();
  const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return Response.json({ uploadId: 'session', receivedBytes: 0, chunkSizeBytes: 4 }, { status: 201 });
    }
    if (init?.method === 'PATCH') {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    }
    return new Response(null, { status: 204 });
  });
  await expect(
    uploadStudioProjectImportResumable(
      'project',
      { id: 'import', file: new Blob(['12345678']), fileName: 'clip.mov' },
      controller.signal,
      fetchImpl as unknown as typeof fetch,
    ),
  ).rejects.toThrow('Aborted');
  const [url, init] = fetchImpl.mock.calls.at(-1)!;
  expect(url).toBe('/api/studio/projects/project/imports/resumable/session');
  expect(init).toMatchObject({ method: 'DELETE' });
  expect(init?.signal).toBeUndefined();
});
