import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import type { ClsService } from 'nestjs-cls';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { StudioRecord, WorkflowRow } from 'src/repositories/photography-workflow.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { PhotographyWatermarkSchema } from 'src/dtos/photography-rendition.dto.js';
import {
  PhotographyGalleryDto,
  PhotographyGalleryPasswordRequiredDto,
  PhotographyPreviewSessionResponseDto,
  PhotographyPublicSiteDto,
  PhotographySiteSaveDto,
  PhotographyWorkflowDto,
  PhotographyWorkflowListDto,
} from 'src/dtos/photography-workflow.dto.js';
import { JobName, JobStatus } from 'src/enum.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { PhotographySiteService } from 'src/services/photography-site.service.js';
import { PhotographyWorkflowService } from 'src/services/photography-workflow.service.js';
import * as configUtils from 'src/utils/config.js';
import { preparePhotographyLogo, renderPhotographyRendition } from 'src/utils/photography-rendition.js';
import { defaultPhotographySite } from 'src/utils/photography-site.js';

vi.mock('src/repositories/job.repository.js', () => ({ JobRepository: class {} }));
vi.mock('src/services/album.service.js', () => ({ AlbumService: class {} }));
vi.mock('src/repositories/storage.repository.js', () => ({ StorageRepository: class {} }));
vi.mock('src/repositories/asset-develop.repository.js', () => ({ AssetDevelopRepository: class {} }));
vi.mock('src/repositories/crypto.repository.js', () => ({ CryptoRepository: class {} }));
vi.mock('src/repositories/photography-workspace.repository.js', () => ({ PhotographyWorkspaceRepository: class {} }));
vi.mock('src/repositories/photography-workflow.repository.js', () => ({ PhotographyWorkflowRepository: class {} }));

/** The client preview's reserved recipient id (a v4-shaped UUID no random recipient takes). */
const PREVIEW_ID = '00000000-0000-4000-8000-000000000000';

/** What the application's exception filter writes for an error thrown by the service. */
const respond = (error: Error) => {
  const res = { headersSent: false, header: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), json: vi.fn() };
  const logger = { setContext: vi.fn(), debug: vi.fn(), error: vi.fn() };
  new GlobalExceptionFilter(
    logger as unknown as LoggingRepository,
    { getId: () => 'request' } as ClsService,
  ).handleError({ complete: true } as Request, res as unknown as Response, error);
  return { res, body: res.json.mock.calls[0]?.[0] as Record<string, any> };
};
const folders: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
  folders.length = 0;
});
async function setup(brand?: unknown) {
  const ownerId = randomUUID(),
    shootId = randomUUID(),
    albumId = randomUUID(),
    assetId = randomUUID();
  const folder = await mkdtemp(path.join(os.tmpdir(), 'photography-flow-'));
  folders.push(folder);
  const source = path.join(folder, 'source.jpg');
  await sharp({ create: { width: 800, height: 600, channels: 3, background: '#667788' } })
    .jpeg()
    .toFile(source);
  vi.spyOn(StorageCore, 'getFolderLocation').mockReturnValue(folder);
  let row: WorkflowRow | undefined;
  let visible = true;
  // the studio record as photography_studio_site stores it: website, presets, site photo copies, inquiries
  let studio = { revision: null as string | null, record: { site: null, presets: [] } as StudioRecord };
  const asset = {
    id: assetId,
    ownerId,
    stackId: null,
    autoStackId: null as string | null,
    checksum: Buffer.alloc(32, 1),
    originalFileName: 'DSC_001.CR3',
    originalPath: '/must-never-use-original.CR3',
    fileCreatedAt: new Date('2026-10-01'),
    dateTimeOriginal: new Date('2026-10-01'),
    make: 'Camera',
    model: 'Model',
    rating: null,
    isOffline: false,
  };
  const repository = {
    studioPresets: vi.fn(() =>
      Promise.resolve({ revision: studio.revision, presets: structuredClone(studio.record.presets) }),
    ),
    studioRecord: vi.fn(() => Promise.resolve(structuredClone(studio))),
    // like the repository: `expected` undefined is a write that keeps the revision (FL-702)
    mutateStudio: vi.fn(
      async (_owner: string, expected: string | null | undefined, change: (record: StudioRecord) => unknown) => {
        if (expected !== undefined && expected !== studio.revision) throw new ConflictException();
        const record = structuredClone(studio.record);
        const result = await change(record);
        studio = { revision: expected === undefined && studio.revision ? studio.revision : randomUUID(), record };
        return { revision: studio.revision!, record, result };
      },
    ),
    pinnedStudioPreset: vi.fn((_tx: unknown, _owner: string, expected: string, id: string) => {
      if (expected !== studio.revision) throw new ConflictException();
      const preset = studio.record.presets.find((preset) => preset.id === id);
      if (!preset) throw new ForbiddenException();
      return Promise.resolve(structuredClone(preset));
    }),
    site: vi.fn(() =>
      Promise.resolve(studio.record.site ? { revision: studio.revision!, value: studio.record.site } : undefined),
    ),
    siteOwnerBySlug: vi.fn((slug: string) => Promise.resolve(studio.record.site?.slug === slug ? ownerId : undefined)),
    studioOwner: vi.fn(() => Promise.resolve({ email: 'studio@example.com', name: 'Studio' })),
    assetDescriptions: vi.fn(() => Promise.resolve(new Map([[assetId, 'Jamie by the lake']]))),
    studioLive: vi.fn(() => (visible ? Promise.resolve() : Promise.reject(new ForbiddenException()))),
    get: vi.fn((id: string) => Promise.resolve(id === shootId && row ? structuredClone(row) : undefined)),
    ownerName: vi.fn(() => Promise.resolve('Jamie Reid')),
    live: vi.fn(() => {
      if (!visible) return Promise.reject(new ForbiddenException());
      return Promise.resolve();
    }),
    assets: vi.fn(() => Promise.resolve(visible ? [asset] : [])),
    proofSource: vi.fn(() => Promise.resolve({ path: source })),
    logo: vi.fn(() => Promise.resolve([])),
    eligibleRevisions: vi.fn((_row: unknown, ids: string[]) => Promise.resolve(new Set(visible ? ids : []))),
    paymentOrder: vi.fn(() => Promise.resolve(row ? structuredClone(row) : undefined)),
    list: vi.fn(() => Promise.resolve([] as Record<string, unknown>[])),
    // like the repository: rewrites only the stored sessions and keeps the revision
    mutateSessions: vi.fn(
      (
        _id: string,
        ownerId: string,
        albumId: string,
        change: (sessions: WorkflowRow['value']['sessions']) => WorkflowRow['value']['sessions'],
      ) => {
        if (!row || row.ownerId !== ownerId || row.albumId !== albumId) return Promise.reject(new ForbiddenException());
        try {
          row.value.sessions = change(structuredClone(row.value.sessions));
        } catch (error) {
          return Promise.reject(error as Error);
        }
        return Promise.resolve();
      },
    ),
    mutate: vi.fn(
      async (
        id: string,
        ownerId: string,
        albumId: string,
        expected: string | null | undefined,
        initial: WorkflowRow['value'],
        change: (v: WorkflowRow['value']) => unknown,
      ) => {
        if (expected !== undefined && (row?.revision ?? null) !== expected) throw new ConflictException();
        const value = structuredClone(row?.value ?? initial);
        const result = await change(value);
        row = { id, ownerId, albumId, revision: randomUUID(), value };
        return { row: structuredClone(row), result };
      },
    ),
    // like the repository (FL-423): writes the workflow and keeps the owner's revision
    mutateKeepingRevision: vi.fn(
      async (
        id: string,
        ownerId: string,
        albumId: string,
        expected: string | null | undefined,
        initial: WorkflowRow['value'],
        change: (v: WorkflowRow['value']) => unknown,
      ) => {
        if (expected !== undefined && (row?.revision ?? null) !== expected) throw new ConflictException();
        const value = structuredClone(row?.value ?? initial);
        const result = await change(value);
        row = { id, ownerId, albumId, revision: row?.revision ?? randomUUID(), value };
        return { row: structuredClone(row), result };
      },
    ),
  };
  const workspace = {
    get: vi.fn(() => Promise.resolve({ value: { shoots: [{ id: shootId, albumId, name: 'Portrait' }], brand } })),
  };
  const albums = {
    get: vi.fn(() => Promise.resolve({ albumUsers: [{ user: { id: ownerId } }], kind: 'album', isSmart: false })),
  };
  const revisionId = randomUUID();
  const revision = {
    id: revisionId,
    ownerId,
    assetId,
    status: AssetDevelopRevisionStatus.Rendered,
    masterPath: source,
    sourceChecksum: Buffer.alloc(32, 1),
  };
  const revisions = { get: vi.fn((id: string) => Promise.resolve(id === revisionId ? revision : undefined)) };
  const crypto = {
    hashBcrypt: vi.fn(() => Promise.resolve('hashed')),
    compareBcrypt: vi.fn((password) => Promise.resolve(password === 'correct-password')),
  };
  const jobs = { queue: vi.fn(async () => {}) };
  const storage = {
    createZipStream: vi.fn(() => ({ stream: { destroy: vi.fn() }, addFile: vi.fn(), finalize: async () => {} })),
  };
  const payments = {
    onPayment: vi.fn(),
    ready: vi.fn(() => Promise.resolve(false)),
    publicUrl: vi.fn(() => Promise.resolve('https://photos.example')),
    checkout: vi.fn(() =>
      Promise.resolve({
        id: 'cs_test_connect',
        url: 'https://checkout.stripe.com/c/pay/cs_test_connect',
        expiresAt: '',
      }),
    ),
  };
  const service = new PhotographyWorkflowService(
    repository as never,
    workspace as never,
    albums as never,
    revisions as never,
    crypto as never,
    jobs as never,
    storage as never,
    payments as never,
  );
  const notifications = { create: vi.fn(() => Promise.resolve({ id: randomUUID(), createdAt: new Date() })) };
  const email = { renderEmail: vi.fn(() => Promise.resolve({ html: '<p>x</p>', text: 'x' })) };
  const config = { server: { externalDomain: 'https://photos.example' }, templates: { email: { showBranding: true } } };
  vi.spyOn(configUtils, 'getConfig').mockResolvedValue(config as never);
  const siteService = new PhotographySiteService(
    repository as never,
    workspace as never,
    service,
    email as never,
    jobs as never,
    notifications as never,
    { clientSend: vi.fn() } as never,
    { getEnv: () => ({ basePath: '' }) } as never,
    {} as never,
    { setContext: vi.fn(), warn: vi.fn() } as never,
    { reportStudioSite: vi.fn().mockResolvedValue({ site: null, problem: null }), studioSiteStatus: vi.fn() } as never,
  );
  const auth = { user: { id: ownerId, name: 'Studio' }, session: { hasElevatedPermission: true } } as AuthDto;
  const initial = await service.intake(auth, shootId, { expectedRevision: null });
  const captureId = initial.captures[0].id;
  async function invitation(canDownload = true, password: string | null = null) {
    const result = await service.createRecipient(auth, shootId, {
      expectedRevision: row!.revision,
      name: 'Client',
      password,
      expiresAt: null,
      canProof: true,
      canDownload,
      captureIds: null,
    });
    const session = await service.session(shootId, {
      token: result.invitation.token,
      ...(password && { password }),
    });
    return { ...session, token: result.invitation.token };
  }
  async function published() {
    await service.publish(auth, shootId, { expectedRevision: row!.revision, scope: 'all-eligible' });
    expect(await service.render({ id: shootId })).toBe(JobStatus.Success);
  }
  async function selected(session: string) {
    await service.choices(shootId, session, {
      expectedRevision: row!.revision,
      captureIds: [captureId],
      notes: [{ captureId, text: 'Natural colours' }],
    });
    await service.submit(shootId, session, { expectedRevision: row!.revision });
    return row!.value.rounds.at(-1)!;
  }
  return {
    payments,
    service,
    siteService,
    notifications,
    email,
    studio: () => studio,
    auth,
    shootId,
    ownerId,
    captureId,
    assetId,
    asset,
    revisionId,
    source,
    repository,
    workspace,
    revisions,
    albums,
    storage,
    jobs,
    crypto,
    invitation,
    published,
    selected,
    row: () => row!,
    setVisible: (value: boolean) => {
      visible = value;
    },
  };
}

describe('photography workflow integration boundaries', () => {
  it('gives a new proof gallery a link that lasts 30 days from today (approved design, 2026-11-04)', async () => {
    const s = await setup();
    const expiresAt = Date.parse(s.row().value.config.expiresAt!);
    expect(expiresAt - Date.now()).toBeGreaterThan(29.9 * 86_400_000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(30 * 86_400_000);
  });
  it('tells the client when to pay and when the photographs are ready, and nothing else about the package', async () => {
    const s = await setup();
    Object.assign(s.row().value.config, {
      paymentTiming: 'before-editing',
      turnaroundDays: 21,
      bundles: [{ count: 10, price: 15_000 }],
    });
    await s.published();
    const { session } = await s.invitation();
    const gallery = await s.service.gallery(s.shootId, session);
    expect(gallery.pricing).toEqual({
      currency: 'CAD',
      includedCount: 0,
      additionalPrice: 0,
      collectionPrice: null,
      bundles: [{ count: 10, price: 15_000 }],
      terms: '',
      selectionDeadline: null,
      selectionLimit: null,
      paymentTiming: 'before-editing',
      turnaroundDays: 21,
    });
    expect(PhotographyGalleryDto.schema.safeParse(gallery).success).toBe(true);
  });
  it('leaves both out of a gallery published before clients could read them, until the studio publishes it again', async () => {
    const s = await setup();
    await s.published();
    // as a gallery published by an earlier version is stored
    delete s.row().value.publication!.tellsTerms;
    delete s.row().value.published!.tellsTerms;
    const { session } = await s.invitation();
    const told = async () => {
      const gallery = await s.service.gallery(s.shootId, session);
      expect(PhotographyGalleryDto.schema.safeParse(gallery).success).toBe(true);
      return Object.keys(gallery.pricing).filter((key) => ['paymentTiming', 'turnaroundDays'].includes(key));
    };
    expect(await told()).toEqual([]);

    // its files are prepared again, as after an approval or a payment: the studio still has not published anything
    const before = s.row().value.published!.generationId;
    await s.service.retry(s.auth, s.shootId, { expectedRevision: s.row().revision });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    expect(s.row().value.published!.generationId).not.toBe(before);
    expect(await told()).toEqual([]);

    await s.published();
    expect(await told()).toEqual(['paymentTiming', 'turnaroundDays']);
    // and preparing that one again keeps them
    await s.service.retry(s.auth, s.shootId, { expectedRevision: s.row().revision });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    expect(await told()).toEqual(['paymentTiming', 'turnaroundDays']);
  });
  it("holds a client to the studio's selection limit and shows it, with the welcome, in the gallery", async () => {
    const s = await setup();
    s.row().value.config.maxSelections = 1;
    s.row().value.config.welcomeMessage = 'Take your time.';
    await s.published();
    const { session } = await s.invitation();
    const gallery = await s.service.gallery(s.shootId, session);
    expect(gallery.pricing.selectionLimit).toBe(1);
    expect(gallery.welcomeMessage).toBe('Take your time.');
    // within the limit the choice saves; a second photograph goes over it
    await s.service.choices(s.shootId, session, {
      expectedRevision: s.row().revision,
      captureIds: [s.captureId],
      notes: [],
    });
    await expect(
      s.service.choices(s.shootId, session, {
        expectedRevision: s.row().revision,
        captureIds: [s.captureId, randomUUID()],
        notes: [],
      }),
    ).rejects.toThrow('Choose at most 1 photographs');
  });
  it('publishes only the photographs the studio kept when proofs are "selected captures only"', async () => {
    const s = await setup();
    s.row().value.config.proofCollection = 'selected';
    // the only photo is unrated now, so there is nothing to publish, whatever rating the capture was taken in with
    s.row().value.captures[0].rating = 4;
    await expect(
      s.service.publish(s.auth, s.shootId, { expectedRevision: s.row().revision, scope: 'all-eligible' }),
    ).rejects.toThrow('No eligible photographs');
    // rated after intake: the photo's rating now is the one that counts
    s.row().value.captures[0].rating = null;
    Object.assign(s.asset, { rating: 4 });
    await s.service.publish(s.auth, s.shootId, { expectedRevision: s.row().revision, scope: 'all-eligible' });
    expect(s.row().value.publication?.total).toBe(1);
  });
  it('emails an invitation only when the server can send it, and keeps where it went', async () => {
    const s = await setup();
    vi.spyOn(configUtils, 'getConfig').mockResolvedValue({
      server: { externalDomain: 'https://photos.example' },
      notifications: { smtp: { enabled: true } },
      templates: { email: { showBranding: true } },
    } as never);
    const result = await s.service.createRecipient(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      name: 'Jamie',
      password: null,
      email: 'jamie@example.com',
      expiresAt: null,
      canProof: true,
      canDownload: false,
      captureIds: null,
    });
    expect(result.workflow.recipients.at(-1)?.email).toBe('jamie@example.com');
    const sent = await s.siteService.emailInvitation(s.auth, {
      workflowId: s.shootId,
      token: result.invitation.token,
      email: 'jamie@example.com',
      recipientName: 'Jamie',
      galleryTitle: 'Portrait',
      expiresAt: null,
    });
    expect(sent).toBe(true);
    expect(s.email.renderEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          link: `https://photos.example/photography/gallery/${s.shootId}#invitation=${result.invitation.token}`,
        }),
      }),
    );
    expect(s.jobs.queue).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ to: 'jamie@example.com' }) }),
    );
    // without email set up, nothing is queued and the studio copies the link instead
    vi.spyOn(configUtils, 'getConfig').mockResolvedValue({
      server: { externalDomain: 'https://photos.example' },
      notifications: { smtp: { enabled: false } },
      templates: { email: { showBranding: true } },
    } as never);
    s.jobs.queue.mockClear();
    expect(
      await s.siteService.emailInvitation(s.auth, {
        workflowId: s.shootId,
        token: result.invitation.token,
        email: 'jamie@example.com',
        recipientName: 'Jamie',
        galleryTitle: 'Portrait',
        expiresAt: null,
      }),
    ).toBe(false);
    expect(s.jobs.queue).not.toHaveBeenCalled();
  });
  it("opens a new gallery with the prototype's split cover and keeps a saved gallery's own cover", async () => {
    const s = await setup();
    expect(s.row().value.config.presentation.coverTreatment).toBe('split');

    s.row().value.config.presentation.coverTreatment = 'quiet';
    const saved = await s.service.get(s.auth, s.shootId);
    expect(saved.config.presentation.coverTreatment).toBe('quiet');
  });
  it('persists stable captures on intake retries, rejects stale revisions and strips elevated access', async () => {
    const s = await setup();
    const first = s.row();
    await s.service.intake(s.auth, s.shootId, { expectedRevision: first.revision });
    expect(s.row().value.captures.map((c) => [c.id, c.number])).toEqual(
      first.value.captures.map((c) => [c.id, c.number]),
    );
    await expect(s.service.intake(s.auth, s.shootId, { expectedRevision: first.revision })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(s.albums.get).toHaveBeenCalledWith(
      expect.objectContaining({ session: expect.objectContaining({ hasElevatedPermission: false }) }),
      expect.any(String),
    );
    await expect(s.service.get({ ...s.auth, apiKey: {} } as AuthDto, s.shootId)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('keeps primary capture identity when explicitly expanding a RAW/JPEG pair', async () => {
    const s = await setup();
    const other = { ...s.asset, id: randomUUID(), originalFileName: 'DSC_001.JPG', autoStackId: 'same-pair' };
    s.repository.assets.mockResolvedValue([{ ...s.asset, autoStackId: 'same-pair' }, other]);
    await s.service.intake(s.auth, s.shootId, { expectedRevision: s.row().revision });
    expect(s.row().value.captures).toHaveLength(1);
    expect(s.row().value.captures[0].assetIds).toHaveLength(2);
    await s.service.intake(s.auth, s.shootId, { expectedRevision: s.row().revision, expandCaptureIds: [s.captureId] });
    expect(s.row().value.captures).toHaveLength(2);
    expect(s.row().value.captures.find((capture) => capture.assetId === s.assetId)?.id).toBe(s.captureId);
    expect(new Set(s.row().value.captures.map((capture) => capture.number)).size).toBe(2);
  });
  it('burns protected pixel sizes, keeps draft presentation unpublished and rejects missing source processing', async () => {
    const s = await setup();
    const client = await s.invitation(false);
    await s.published();
    const file = await s.service.file(s.shootId, client.session, s.captureId, 'preview');
    const pixels = await readFile(file.path);
    expect(pixels.equals(await readFile(s.source))).toBe(false);
    const meta = await sharp(pixels).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(PhotographyGalleryDto.schema.safeParse(await s.service.gallery(s.shootId, client.session)).success).toBe(
      true,
    );
    expect(PhotographyWorkflowDto.schema.safeParse(await s.service.get(s.auth, s.shootId)).success).toBe(true);
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, title: 'Draft only' },
    });
    expect((await s.service.gallery(s.shootId, client.session)).title).toBe('Portrait');
    s.repository.proofSource.mockResolvedValue(undefined as never);
    await s.service.publish(s.auth, s.shootId, { expectedRevision: s.row().revision, scope: 'all-eligible' });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Failed);
    expect(s.row().value.publication?.failedCaptureId).toBe(s.captureId);
    expect(s.row().value.captures[0].processing).toBe('failed');
    expect((await s.service.file(s.shootId, client.session, s.captureId, 'preview')).path).toBe(file.path);
  });
  it('records decisions, pins final revisions and checks download/ZIP rights again after revocation', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    const round = await s.selected(client.session);
    // FL-819: the owner's workflows hear of it; the message names no client, note or photograph
    expect(s.jobs.queue).toHaveBeenCalledWith({
      name: JobName.WorkflowEventDispatch,
      data: {
        event: {
          trigger: WorkflowTrigger.ClientsGalleryApproved,
          ownerId: s.ownerId,
          deliveryId: `clients-gallery:${s.shootId}:${round.id}`,
          occurredAt: round.createdAt,
          subject: { kind: 'clients-gallery', id: s.shootId, name: expect.any(String) },
          detail: { chosen: 1, round: 1 },
        },
      },
    });
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    const order = s.row().value.orders[0];
    await expect(s.service.file(s.shootId, client.session, s.captureId, 'download')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await s.service.accept(s.shootId, client.session, order.id, { expectedRevision: s.row().revision });
    await expect(s.service.file(s.shootId, client.session, s.captureId, 'download')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const final = await s.service.file(s.shootId, client.session, s.captureId, 'download');
    expect(final.path).not.toBe(s.source);
    await rm(final.path);
    await expect(s.service.zip(s.shootId, client.session, { captureIds: [s.captureId] })).rejects.toThrow(
      'unavailable',
    );
    await s.service.retry(s.auth, s.shootId, { expectedRevision: s.row().revision });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    expect((await s.service.file(s.shootId, client.session, s.captureId, 'download')).path).not.toBe(final.path);
    await s.service.recordDelivery(s.shootId, client.session, s.captureId);
    await s.service.recordDelivery(s.shootId, client.session, s.captureId);
    expect(s.row().value.receipts.filter((receipt) => receipt.action === 'delivered')).toHaveLength(1);
    expect(s.row().value.captures[0].state).toBe('delivered');
    const zip = await s.service.zip(s.shootId, client.session, { captureIds: [s.captureId] });
    await s.service.updateRecipient(s.auth, s.shootId, client.recipientId, {
      expectedRevision: s.row().revision,
      revoked: true,
      expiresAt: null,
      canProof: true,
      canDownload: true,
      captureIds: null,
    });
    await expect(s.service.archive(s.shootId, client.session, zip.id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(s.storage.createZipStream).not.toHaveBeenCalled();
    await expect(s.service.session(s.shootId, { token: client.token })).rejects.toBeInstanceOf(ForbiddenException);
    expect(s.row().value.orders[0].items[0].revisionId).toBe(s.revisionId);
  });
  it('never exposes source data when eligibility is lost and refuses a session from another gallery', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await expect(s.service.gallery(randomUUID(), client.session)).rejects.toThrow();
    s.setVisible(false);
    const owner = await s.service.get(s.auth, s.shootId);
    expect(owner.captures[0]).toMatchObject({
      id: s.captureId,
      eligible: false,
      assetId: null,
      fileName: null,
      checksum: null,
      camera: null,
    });
    await expect(s.service.file(s.shootId, client.session, s.captureId, 'preview')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('rejects wrong password before creating a scoped session', async () => {
    const s = await setup();
    const client = await s.invitation(true, 'correct-password');
    const before = s.row().value.sessions.length;
    await expect(s.service.session(s.shootId, { token: client.token, password: 'wrong' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(s.row().value.sessions).toHaveLength(before);
  });
  it.each([
    ['missing', undefined],
    ['wrong', 'wrong-password'],
  ])(
    'answers 401 with the studio brand when the password is %s, and 403 without it for a bad invitation',
    async (_case, password) => {
      const s = await setup();
      const client = await s.invitation(true, 'correct-password');
      const error = await s.service
        .session(s.shootId, { token: client.token, ...(password && { password }) })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(UnauthorizedException);
      const { res, body } = respond(error as Error);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(body).toMatchObject({
        message: 'Gallery password required',
        passwordRequired: true,
        brand: {
          // no Branding saved and nothing published: the owner's name, as the Branding page shows it
          name: 'Jamie Reid',
          tagline: '',
          email: '',
          phone: '',
          color: '#577059',
          background: '#f5f3ed',
          textColor: '#263329',
          font: 'editorial',
          logoUrl: null,
        },
      });
      expect(body).not.toHaveProperty('brand.logoAssetId');
      expect(PhotographyGalleryPasswordRequiredDto.schema.safeParse(body).success).toBe(true);
      // an unknown token for this gallery, and this gallery's token presented to another gallery
      for (const [galleryId, token] of [
        [s.shootId, randomBytes(32).toString('hex')],
        [randomUUID(), client.token],
      ]) {
        const refusal = await s.service
          .session(galleryId, { token, password: 'correct-password' })
          .catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(ForbiddenException);
        const refused = respond(refusal as Error);
        expect(refused.res.status).toHaveBeenCalledWith(403);
        expect(refused.body).not.toHaveProperty('brand');
        expect(refused.body).not.toHaveProperty('passwordRequired');
      }
    },
  );
  it('answers 403 without a brand for a revoked invitation, even with the wrong password', async () => {
    const s = await setup();
    const client = await s.invitation(true, 'correct-password');
    await s.service.updateRecipient(s.auth, s.shootId, client.recipientId, {
      expectedRevision: s.row().revision,
      revoked: true,
      expiresAt: null,
      canProof: true,
      canDownload: true,
      captureIds: null,
    });
    const refusal = await s.service.session(s.shootId, { token: client.token }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ForbiddenException);
    expect(respond(refusal as Error).body).not.toHaveProperty('brand');
  });
  it('shows the published studio brand without its logo asset on the password screen', async () => {
    const s = await setup({
      name: 'Harbour Light Studio',
      tagline: 'Family photographs',
      email: 'hello@example.com',
      phone: '555-0100',
      color: '#123456',
      background: '#ffffff',
      textColor: '#000000',
      font: 'modern',
      logoAssetId: null,
      watermarkColor: '#ffffff',
      watermarkOpacity: 45,
      watermarkPosition: 'bottom-right',
      watermarkSize: 6,
    });
    const result = await s.service.createRecipient(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      name: 'Client',
      password: 'correct-password',
      expiresAt: null,
      canProof: true,
      canDownload: true,
      captureIds: null,
    });
    await s.published();
    s.row().value.published!.brand.logoAssetId = randomUUID();
    const error = await s.service
      .session(s.shootId, { token: result.invitation.token })
      .catch((error: unknown) => error);
    expect(respond(error as Error).body.brand).toEqual({
      name: 'Harbour Light Studio',
      tagline: 'Family photographs',
      email: 'hello@example.com',
      phone: '555-0100',
      color: '#123456',
      background: '#ffffff',
      textColor: '#000000',
      font: 'modern',
      logoUrl: null,
    });
  });

  it('names the studio after its owner when a gallery is published before Branding is saved (STUDIO-P1)', async () => {
    const s = await setup();
    const result = await s.service.createRecipient(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      name: 'Client',
      password: 'correct-password',
      expiresAt: null,
      canProof: true,
      canDownload: true,
      captureIds: null,
    });
    await s.published();

    expect(s.row().value.published!.brand.name).toBe(s.auth.user.name);
    const error = await s.service
      .session(s.shootId, { token: result.invitation.token })
      .catch((error: unknown) => error);
    expect(respond(error as Error).body.brand).toMatchObject({ name: s.auth.user.name });
  });

  it.each(['passwordHash', 'tokenHash'] as const)(
    'refuses a gallery session if %s changes during verification',
    async (field) => {
      const s = await setup();
      const client = await s.invitation(true, 'correct-password');
      const comparison = Promise.withResolvers<boolean>();
      s.crypto.compareBcrypt.mockClear().mockReturnValueOnce(comparison.promise);
      const pending = s.service.session(s.shootId, { token: client.token, password: 'correct-password' });
      await vi.waitFor(() => expect(s.crypto.compareBcrypt).toHaveBeenCalledOnce());
      const before = s.row().value.sessions.length;
      s.row().value.recipients[0][field] = 'changed-during-verification';
      comparison.resolve(true);
      await expect(pending).rejects.toBeInstanceOf(ForbiddenException);
      expect(s.row().value.sessions).toHaveLength(before);
    },
  );
  it('keeps notes independent of favorites, applies named presets without changing live settings, and delivers explicitly included edits', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await s.service.choices(s.shootId, client.session, {
      expectedRevision: s.row().revision,
      captureIds: [],
      notes: [
        {
          captureId: s.captureId,
          text: 'Please soften this',
          annotations: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.3, text: 'Here' }],
        },
      ],
    });
    expect(s.row().value.recipients[0].choices).toEqual([]);
    expect(s.row().value.recipients[0].notes[0].annotations).toHaveLength(1);
    await expect(
      s.service.choices(s.shootId, client.session, {
        expectedRevision: s.row().revision,
        captureIds: [],
        notes: [
          { captureId: s.captureId, text: 'A' },
          { captureId: s.captureId, text: 'B' },
        ],
      }),
    ).rejects.toThrow('Duplicate');
    await s.service.savePreset(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      id: null,
      name: 'Included portrait',
      config: { ...s.row().value.config, mode: 'edited-delivery', title: 'Included portrait' },
    });
    await s.service.applyPreset(s.auth, s.shootId, s.row().value.presets[0].id, { expectedRevision: s.row().revision });
    expect((await s.service.gallery(s.shootId, client.session)).title).toBe('Portrait');
    expect((await s.service.gallery(s.shootId, client.session)).checkoutAvailable).toBe(false);
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: null,
      captureIds: [s.captureId],
      recipientId: client.recipientId,
      pricing: 'package',
    });
    expect(s.row().value.orders[0]).toMatchObject({ status: 'free', roundId: null });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    expect((await s.service.file(s.shootId, client.session, s.captureId, 'download')).path).not.toBe(s.source);
  });
  it.each([false, true])(
    'skips an approval render superseded by a free delivery order (during failure settlement: %s)',
    async (duringSettlement) => {
      const s = await setup();
      const client = await s.invitation();
      await s.published();
      await s.service.config(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        config: { ...s.row().value.config, mode: 'edited-delivery', includedCount: 1, additionalPrice: 0 },
      });
      await s.service.approval(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        captureId: s.captureId,
        revisionId: s.revisionId,
        requestClientApproval: false,
      });
      const started = Promise.withResolvers<void>();
      const source = Promise.withResolvers<{ path: string }>();
      s.repository.proofSource.mockImplementationOnce(() => {
        started.resolve();
        return source.promise;
      });
      const oldRender = s.service.render({ id: s.shootId });
      await started.promise;
      let replacement: WorkflowRow;
      const order = async () => {
        await s.service.order(s.auth, s.shootId, {
          expectedRevision: s.row().revision,
          roundId: null,
          captureIds: [s.captureId],
          recipientId: client.recipientId,
          pricing: 'package',
        });
        replacement = structuredClone(s.row());
      };
      if (duringSettlement) {
        const mutate = s.repository.mutateKeepingRevision.getMockImplementation()!;
        s.repository.mutateKeepingRevision.mockImplementationOnce(async (...args) => {
          await order();
          return mutate(...args);
        });
        source.reject(new Error('Old proof source failed'));
      } else {
        await order();
        source.resolve({ path: s.source });
      }
      expect(await oldRender).toBe(JobStatus.Skipped);
      expect(s.row()).toEqual(replacement!);
      expect(s.row().value.publication).toMatchObject({ status: 'queued', claim: null, error: null });
      expect(s.row().value.orders[0]).toMatchObject({ status: 'free', total: 0 });
      expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
      const gallery = await s.service.gallery(s.shootId, client.session);
      expect(gallery.photos[0]).toMatchObject({ canDownload: true, blockedReason: null });
      expect(gallery.photos[0].outputs[0]).toMatchObject({ ready: true, renderStatus: 'ready', canDownload: true });
      expect((await s.service.file(s.shootId, client.session, s.captureId, 'download')).path).not.toBe(s.source);
    },
  );
  it('skips failure settlement when the workflow disappeared during rendering', async () => {
    const s = await setup();
    await s.service.publish(s.auth, s.shootId, { expectedRevision: s.row().revision, scope: 'all-eligible' });
    s.repository.proofSource.mockImplementationOnce(() => {
      s.repository.get.mockResolvedValueOnce(undefined);
      return Promise.reject(new Error('Proof source disappeared'));
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Skipped);
    expect(s.repository.mutateKeepingRevision).toHaveBeenCalledOnce();
  });
  it('keeps published pixels intact when an expired renderer resumes after its replacement commits', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.service.publish(s.auth, s.shootId, { expectedRevision: s.row().revision, scope: 'all-eligible' });
    const oldSource = Promise.withResolvers<{ path: string }>();
    const replacementSource = path.join(path.dirname(s.source), 'replacement.jpg');
    await sharp({ create: { width: 800, height: 600, channels: 3, background: '#dd3322' } })
      .jpeg()
      .toFile(replacementSource);
    s.repository.proofSource
      .mockClear()
      .mockReturnValueOnce(oldSource.promise)
      .mockResolvedValue({ path: replacementSource });
    const oldRender = s.service.render({ id: s.shootId });
    let publishedPath: string;
    let publishedBytes: Buffer;
    try {
      await vi.waitFor(() => expect(s.repository.proofSource).toHaveBeenCalledOnce());
      s.row().value.publication!.updatedAt = new Date(Date.now() - 11 * 60_000).toISOString();
      expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
      publishedPath = (await s.service.file(s.shootId, client.session, s.captureId, 'preview')).path;
      publishedBytes = await readFile(publishedPath);
    } finally {
      oldSource.resolve({ path: s.source });
      expect(await oldRender).toBe(JobStatus.Skipped);
    }
    expect(s.row().value.publication!.status).toBe('ready');
    expect((await s.service.file(s.shootId, client.session, s.captureId, 'preview')).path).toBe(publishedPath);
    expect((await readFile(publishedPath)).equals(publishedBytes!)).toBe(true);
  });
  it('does not release prepared finals when the atomic publication commit fails', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    const round = await s.selected(client.session);
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    await s.service.accept(s.shootId, client.session, s.row().value.orders[0].id, {
      expectedRevision: s.row().revision,
    });
    // the render's writes keep the owner's revision (FL-423), so its commit fails there
    const mutate = s.repository.mutateKeepingRevision.getMockImplementation()!;
    s.repository.mutateKeepingRevision.mockImplementation((...args) =>
      mutate(args[0], args[1], args[2], args[3], args[4], async (value: WorkflowRow['value']) => {
        const result = await args[5](value);
        if (value.publication?.status === 'ready') throw new ConflictException('Commit failed');
        return result;
      }),
    );
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Failed);
    expect(s.row().value.orders[0].items[0].finalPath).toBeNull();
    await expect(s.service.file(s.shootId, client.session, s.captureId, 'download')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('pins separate studio role presets only when initializing a new workflow', async () => {
    const proofId = randomUUID(),
      webId = randomUUID(),
      exportId = randomUUID();
    const brand = {
      name: 'Studio Taylor',
      watermarkColor: '#ffffff',
      watermarkOpacity: 45,
      watermarkPosition: 'bottom-right',
      watermarkSize: 6,
      proofWatermarkPresetId: proofId,
      webWatermarkPresetId: webId,
      exportWatermarkPresetId: exportId,
      watermarkPresets: [
        { id: proofId, name: 'Proof', version: 1, watermark: { text: 'Studio proof', pattern: 'tile' } },
        { id: webId, name: 'Web', version: 1, watermark: { text: 'Studio web' } },
        { id: exportId, name: 'Export', version: 1, watermark: { text: 'Studio export' } },
      ],
    };
    const s = await setup(brand);
    expect(s.row().value.config).toMatchObject({
      proofWatermark: { text: 'Studio proof' },
      webWatermark: { text: 'Studio web' },
      downloadWatermark: { text: 'Studio export' },
    });
    brand.watermarkPresets[0].watermark.text = 'Later studio preset';
    await s.service.intake(s.auth, s.shootId, { expectedRevision: s.row().revision });
    expect(s.row().value.config.proofWatermark.text).toBe('Studio proof');
    const legacy = await setup({
      name: 'Legacy studio',
      watermarkColor: '#ffffff',
      watermarkOpacity: 45,
      watermarkPosition: 'bottom-right',
      watermarkSize: 6,
    });
    expect(legacy.row().value.config.proofWatermark.text).toBe('Legacy studio');
  });
  it('copies a website photograph when it is added and keeps it after its gallery expires (FL-702)', async () => {
    const s = await setup();
    await s.published();
    const item = { shootId: s.shootId, captureId: s.captureId };
    const dto = PhotographySiteSaveDto.schema.parse({
      expectedRevision: null,
      site: {
        ...defaultPhotographySite('Studio'),
        enabled: true,
        slug: 'studio',
        cover: item,
        collections: [{ id: 'weddings', name: 'Weddings', items: [item] }],
      },
    });
    await expect(s.siteService.saveSite(s.auth, dto)).rejects.toThrow('approved web photograph');
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    await s.published();
    const saved = await s.siteService.saveSite(s.auth, dto);
    expect(saved.url).toBe('/studio/studio');
    const copies = Object.values(s.studio().record.media!);
    expect(copies).toHaveLength(1);
    expect(copies[0].files).toHaveLength(3);

    const site = await s.siteService.publicSite('studio');
    expect(PhotographyPublicSiteDto.schema.safeParse(site).success).toBe(true);
    expect(site.collections[0].photos).toHaveLength(1);
    expect(site.cover).toMatchObject({ alt: 'Jamie by the lake', width: 800, height: 600 });
    expect(site.cover!.srcset).toContain(' 640w');
    expect(site.cover!.url).toContain(`?v=${copies[0].version}`);
    expect(JSON.stringify(site)).not.toContain(s.assetId);

    // The gallery expires: the website keeps showing its own copy (FL-701 item 15).
    s.row().value.config.expiresAt = new Date(Date.now() - 60_000).toISOString();
    expect((await s.siteService.publicSite(s.ownerId)).collections[0].photos).toHaveLength(1);
    const file = await s.siteService.publicPhoto(s.ownerId, s.shootId, s.captureId, 640);
    expect(file.path).toContain('-640.jpg');
    expect((await sharp(file.path).metadata()).width).toBe(640);
    await expect(s.siteService.publicPhoto(s.ownerId, s.shootId, s.captureId, 500)).rejects.toBeInstanceOf(
      NotFoundException,
    );

    // A photograph that is withheld disappears from the website at once.
    s.row().value.captures[0].withheld = true;
    expect((await s.siteService.publicSite(s.ownerId)).collections[0].photos).toHaveLength(0);
    await expect(s.siteService.publicPhoto(s.ownerId, s.shootId, s.captureId, 640)).rejects.toBeInstanceOf(
      NotFoundException,
    );

    // Taking it off the website deletes the copies.
    await s.siteService.saveSite(s.auth, {
      expectedRevision: s.studio().revision,
      site: { ...dto.site, cover: null, collections: [{ id: 'weddings', name: 'Weddings', items: [] }] },
    });
    expect(s.studio().record.media).toEqual({});
    await expect(readFile(copies[0].files[0].path)).rejects.toThrow();
  });
  it('shows an older site from its galleries until its copies are made, then uses them (FL-702 review)', async () => {
    const s = await setup();
    await s.published();
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    await s.published();
    s.studio().record.site = {
      presentation: { layout: 'editorial', spacing: 'comfortable', font: 'editorial', palette: 'studio' },
      enabled: true,
      title: 'Old studio',
      about: '',
      services: '',
      contact: '',
      portfolio: [{ shootId: s.shootId, captureId: s.captureId, consent: true }],
    } as never;
    const before = await s.siteService.publicSite(s.ownerId);
    expect(before.cover).toMatchObject({
      url: `/api/photography/studios/${s.ownerId}/photos/${s.shootId}/${s.captureId}`,
      srcset: '',
    });
    const legacy = await s.siteService.publicPhoto(s.ownerId, s.shootId, s.captureId);
    expect(legacy.path).toContain('-preview.jpg');
    await vi.waitFor(() => expect(Object.keys(s.studio().record.media ?? {})).toHaveLength(1));
    const after = await s.siteService.publicSite(s.ownerId);
    expect(after.cover!.srcset).toContain(' 640w');
    expect((await s.siteService.publicPhoto(s.ownerId, s.shootId, s.captureId)).path).toContain('-2048.jpg');
  });
  it('removes the copies of a save that did not happen', async () => {
    const s = await setup();
    await s.published();
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    await s.published();
    const item = { shootId: s.shootId, captureId: s.captureId };
    const folder = path.join(StorageCore.getFolderLocation('' as never, s.ownerId), 'photography', 'site');
    await expect(
      s.siteService.saveSite(s.auth, {
        expectedRevision: randomUUID(),
        site: { ...defaultPhotographySite('Studio'), collections: [{ id: 'w', name: 'Work', items: [item] }] },
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(readdir(folder)).resolves.toEqual([]);
  });
  it('reads a website saved before FL-702, refuses a taken address and keeps inquiries apart from edits', async () => {
    const s = await setup();
    s.studio().record.site = {
      presentation: { layout: 'grid', spacing: 'airy', font: 'modern', palette: 'ivory' },
      enabled: true,
      title: 'Old studio',
      about: 'About us',
      services: 'Portraits',
      contact: 'Say hello',
      portfolio: [],
    } as never;
    const view = await s.siteService.site(s.auth);
    expect(view.site).toMatchObject({
      template: 'minimal',
      enabled: true,
      title: 'Old studio',
      about: 'About us\n\nPortraits',
      slug: 'old-studio',
    });
    s.repository.siteOwnerBySlug.mockResolvedValueOnce(randomUUID());
    await expect(
      s.siteService.saveSite(s.auth, { expectedRevision: view.revision, site: { ...view.site, slug: 'taken' } }),
    ).rejects.toBeInstanceOf(ConflictException);
    const saved = await s.siteService.saveSite(s.auth, { expectedRevision: view.revision, site: view.site });

    const inquiry = { kind: 'inquiry' as const, name: 'Sam', email: 'sam@example.com', date: '', type: 'Family' };
    await s.siteService.inquire('old-studio', { ...inquiry, message: 'A session in June?' });
    // An inquiry never makes the photographer's open editor reload.
    expect(s.studio().revision).toBe(saved.revision);
    expect(s.studio().record.inquiries).toMatchObject([{ name: 'Sam', message: 'A session in June?' }]);
    expect(s.notifications.create).toHaveBeenCalledOnce();
    expect(s.jobs.queue).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ to: 'studio@example.com' }) }),
    );
    // A notification problem after the inquiry is saved is not the visitor's failure.
    s.notifications.create.mockRejectedValueOnce(new Error('database busy'));
    await expect(s.siteService.inquire('old-studio', { ...inquiry, message: 'Second try' })).resolves.toBeUndefined();
    expect(s.studio().record.inquiries).toHaveLength(2);
    s.studio().record.inquiries!.shift();
    // Form-filling bots are told it worked; nothing is kept.
    await s.siteService.inquire(s.ownerId, { ...inquiry, message: 'Buy now', website: 'https://spam.example' });
    expect(s.studio().record.inquiries).toHaveLength(1);
    // Asking for a gallery link keeps only the email address.
    await s.siteService.inquire(s.ownerId, { ...inquiry, kind: 'gallery-link', message: 'ignored' });
    expect(s.studio().record.inquiries![0]).toMatchObject({ kind: 'gallery-link', name: '', message: '' });
    expect(await s.siteService.site(s.auth)).toMatchObject({ inquiries: [{ kind: 'gallery-link' }, { name: 'Sam' }] });
    // A site that is turned off takes no inquiries.
    await s.siteService.saveSite(s.auth, {
      expectedRevision: s.studio().revision,
      site: { ...view.site, enabled: false },
    });
    await expect(s.siteService.inquire(s.ownerId, { ...inquiry, message: 'Hello?' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(s.siteService.metadataTags('old-studio')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('verifies provider amount/currency, applies payment once, and keeps snapshots after refund', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, additionalPrice: 1500 },
    });
    const round = await s.selected(client.session);
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    const order = s.row().value.orders[0];
    await s.service.accept(s.shootId, client.session, order.id, { expectedRevision: s.row().revision });
    s.row().value.orders[0].checkoutId = 'cs_test_bound';
    vi.stubEnv('PHOTOGRAPHY_STRIPE_SECRET_KEY', 'sk_test_fixture');
    vi.stubEnv('PHOTOGRAPHY_STRIPE_STUDIO_OWNER_ID', s.ownerId);
    vi.stubEnv('PHOTOGRAPHY_STRIPE_WEBHOOK_SECRET', 'whsec_fixture');
    const state = {
      id: 'cs_test_bound',
      client_reference_id: order.id,
      amount_total: 1500,
      currency: 'cad',
      payment_status: 'paid',
      payment_intent: { id: 'pi_bound', status: 'succeeded', latest_charge: { amount_refunded: 0, refunded: false } },
    };
    const fetch = vi.fn(() => Promise.resolve(Response.json(state)));
    vi.stubGlobal('fetch', fetch);
    const event = (id: string, type = 'checkout.session.completed') => {
      const raw = Buffer.from(JSON.stringify({ id, type, data: { object: { client_reference_id: order.id } } }));
      const t = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', 'whsec_fixture').update(`${t}.`).update(raw).digest('hex');
      return [raw, `t=${t},v1=${signature}`] as const;
    };
    state.amount_total = 1499;
    await expect(s.service.callback(...event('evt_bad'))).rejects.toBeInstanceOf(ForbiddenException);
    state.amount_total = 1500;
    await s.service.callback(...event('evt_paid'));
    await s.service.callback(...event('evt_paid'));
    expect(s.row().value.orders[0].status).toBe('settled');
    expect(s.row().value.receipts.filter((r) => r.reference === 'evt_paid')).toHaveLength(1);
    // FL-1769: a partial refund keeps the order paid and its downloads open; the full refund ends them
    state.payment_intent.latest_charge.amount_refunded = 500;
    await s.service.callback(...event('evt_partly_refunded', 'charge.refunded'));
    expect(s.row().value.orders[0].status).toBe('settled');
    expect(s.row().value.receipts.find((r) => r.reference === 'evt_partly_refunded')?.action).toBe(
      'provider:partial-refund',
    );
    state.payment_intent.latest_charge.amount_refunded = 1500;
    await s.service.callback(...event('evt_refunded', 'charge.refunded'));
    expect(s.row().value.orders[0]).toMatchObject({ status: 'refunded', total: 1500, captureIds: [s.captureId] });
  });
  it('takes an order through the studio’s connected account and applies relayed events once (FL-1037)', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, additionalPrice: 1500, paymentTiming: 'before-editing' },
    });
    const round = await s.selected(client.session);
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    const order = s.row().value.orders[0];
    await s.service.accept(s.shootId, client.session, order.id, { expectedRevision: s.row().revision });
    expect(s.payments.onPayment).toHaveBeenCalledWith('order', expect.any(Function));
    await expect(s.service.checkout(s.shootId, client.session, order.id)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    s.payments.ready.mockResolvedValue(true);
    expect(await s.service.checkout(s.shootId, client.session, order.id)).toEqual({
      url: 'https://checkout.stripe.com/c/pay/cs_test_connect',
    });
    expect(s.payments.checkout).toHaveBeenCalledWith(
      s.ownerId,
      expect.objectContaining({
        reference: `order:${order.id}`,
        amount: 1500,
        currency: 'cad',
        successUrl: `https://photos.example/photography/gallery/${s.shootId}`,
      }),
    );
    expect(s.row().value.orders[0].checkoutId).toBe('cs_test_connect');
    const event = (id: string, type: string, extra: object = {}) => ({
      id,
      type,
      owner: 'f'.repeat(64),
      ownerId: s.ownerId,
      createdAt: new Date().toISOString(),
      reference: `order:${order.id}`,
      sessionId: 'cs_test_connect',
      paymentIntent: 'pi_connect',
      amount: 1500,
      currency: 'cad',
      payerEmail: null,
      account: null,
      ...extra,
    });
    // Another studio's event, a wrong amount and a different checkout change nothing.
    await s.service.connectedPayment(event('evt_other', 'payment.succeeded', { ownerId: 'someone-else' }));
    await s.service.connectedPayment(event('evt_short', 'payment.succeeded', { amount: 1499 }));
    await s.service.connectedPayment(event('evt_stale', 'payment.succeeded', { sessionId: 'cs_other' }));
    expect(s.row().value.orders[0].status).toBe('accepted');
    await s.service.connectedPayment(event('evt_paid', 'payment.succeeded'));
    await s.service.connectedPayment(event('evt_paid', 'payment.succeeded'));
    expect(s.row().value.orders[0]).toMatchObject({ status: 'settled', paymentIntentId: 'pi_connect' });
    expect(s.row().value.receipts.filter((r) => r.reference === 'evt_paid')).toHaveLength(1);
    // An expiry after payment never cancels it; a refund of that payment does mark it.
    await s.service.connectedPayment(event('evt_expired', 'payment.expired'));
    expect(s.row().value.orders[0].status).toBe('settled');
    // FL-1769: a partial refund keeps the client's downloads; the running total reaching the price ends them
    await s.service.connectedPayment(event('evt_part_refund', 'payment.refunded', { sessionId: null, amount: 500 }));
    expect(s.row().value.orders[0].status).toBe('settled');
    await s.service.connectedPayment(event('evt_refund', 'payment.refunded', { sessionId: null, amount: 1500 }));
    expect(s.row().value.orders[0].status).toBe('refunded');
  });
  it('records a refund that arrives before its payment, and the late success changes nothing (FL-1037)', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, additionalPrice: 1500, paymentTiming: 'before-editing' },
    });
    const round = await s.selected(client.session);
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    const order = s.row().value.orders[0];
    await s.service.accept(s.shootId, client.session, order.id, { expectedRevision: s.row().revision });
    expect(s.payments.onPayment).toHaveBeenCalledWith('order', expect.any(Function));
    await expect(s.service.checkout(s.shootId, client.session, order.id)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    s.payments.ready.mockResolvedValue(true);
    expect(await s.service.checkout(s.shootId, client.session, order.id)).toEqual({
      url: 'https://checkout.stripe.com/c/pay/cs_test_connect',
    });
    expect(s.payments.checkout).toHaveBeenCalledWith(
      s.ownerId,
      expect.objectContaining({
        reference: `order:${order.id}`,
        amount: 1500,
        currency: 'cad',
        successUrl: `https://photos.example/photography/gallery/${s.shootId}`,
      }),
    );
    expect(s.row().value.orders[0].checkoutId).toBe('cs_test_connect');
    const event = (id: string, type: string, extra: object = {}) => ({
      id,
      type,
      owner: 'f'.repeat(64),
      ownerId: s.ownerId,
      createdAt: new Date().toISOString(),
      reference: `order:${order.id}`,
      sessionId: 'cs_test_connect',
      paymentIntent: 'pi_connect',
      amount: 1500,
      currency: 'cad',
      payerEmail: null,
      account: null,
      ...extra,
    });
    await s.service.connectedPayment(event('evt_early_refund', 'payment.refunded', { sessionId: null }));
    expect(s.row().value.orders[0]).toMatchObject({ status: 'refunded', paymentIntentId: 'pi_connect' });
    await s.service.connectedPayment(event('evt_late_paid', 'payment.succeeded'));
    expect(s.row().value.orders[0].status).toBe('refunded');
  });
  it('snapshots config outputs, renders distinct clean/branded sizes and historical approved versions, and scopes ZIP entries', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    const oldRevision = {
      ...(await s.revisions.get(s.revisionId))!,
      id: randomUUID(),
      isCurrent: false,
      masterPath: s.source,
    };
    s.revisions.get.mockImplementation((id) =>
      Promise.resolve(
        id === oldRevision.id
          ? oldRevision
          : id === s.revisionId
            ? { ...oldRevision, id: s.revisionId, isCurrent: true }
            : undefined,
      ),
    );
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: oldRevision.id,
      requestClientApproval: false,
    });
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    const outputs = [
      { key: 'print', label: 'Full resolution', kind: 'print' as const, maxEdge: 65_535, watermark: null },
      { key: 'web', label: 'Clean web', kind: 'web' as const, maxEdge: 400, watermark: null },
      {
        key: 'social',
        label: 'Studio social',
        kind: 'social' as const,
        maxEdge: 400,
        watermark: { ...s.row().value.config.proofWatermark, opacity: 100, size: 15 },
      },
    ];
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, mode: 'edited-delivery', downloadOutputs: outputs },
    });
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      recipientId: client.recipientId,
      roundId: null,
      pricing: 'package',
      captureIds: [s.captureId],
      outputs: outputs.map((output) => ({
        ...output,
        revisions: output.key === 'web' ? [{ captureId: s.captureId, revisionId: oldRevision.id }] : [],
      })),
    });
    const order = s.row().value.orders[0];
    expect(order.items[0].outputs).toHaveLength(3);
    expect((await s.service.get(s.auth, s.shootId)).orders[0].items[0].outputs[0].renderStatus).toBe('preparing');
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const views = (await s.service.gallery(s.shootId, client.session)).photos[0].outputs;
    expect(views.every((output) => output.canDownload && output.renderStatus === 'ready')).toBe(true);
    const files = await Promise.all(
      views.map((output) => s.service.outputFile(s.shootId, client.session, s.captureId, output.id)),
    );
    expect(await sharp(files[0].path).metadata()).toMatchObject({ width: 800, height: 600 });
    expect(await sharp(files[1].path).metadata()).toMatchObject({ width: 400, height: 300 });
    expect((await sharp(files[1].path).raw().toBuffer()).equals(await sharp(files[2].path).raw().toBuffer())).toBe(
      false,
    );
    expect(
      (await readFile(files[0].path)).equals(await renderPhotographyRendition(s.source, null, undefined, 65_535)),
    ).toBe(true);
    expect(order.items[0].outputs![1].revisionId).toBe(oldRevision.id);
    await expect(s.service.outputFile(s.shootId, client.session, randomUUID(), views[0].id)).rejects.toThrow();
    await expect(s.service.outputFile(s.shootId, client.session, s.captureId, randomUUID())).rejects.toThrow();
    const zip = await s.service.zip(s.shootId, client.session, {
      captureIds: [],
      outputs: views.map((output) => ({ captureId: s.captureId, outputId: output.id })),
    });
    expect(s.row().value.zips[0].entries).toHaveLength(3);
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: {
        ...s.row().value.config,
        downloadOutputs: [{ ...outputs[0], watermark: s.row().value.config.proofWatermark }],
      },
    });
    expect(s.row().value.orders[0].items[0].outputs![0].exportWatermark).toBeNull();
    s.asset.checksum = Buffer.alloc(32, 2);
    await expect(s.service.outputFile(s.shootId, client.session, s.captureId, views[0].id)).rejects.toThrow();
    await expect(s.service.archive(s.shootId, client.session, zip.id)).rejects.toThrow();
    expect(s.storage.createZipStream).not.toHaveBeenCalled();
  });
  it.each(['locked', 'expired', 'revoked', 'refunded'] as const)(
    'rechecks %s grants for each output and pinned ZIP retrieval',
    async (reason) => {
      const s = await setup();
      const client = await s.invitation();
      await s.published();
      await s.service.config(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        config: { ...s.row().value.config, mode: 'edited-delivery' },
      });
      await s.service.approval(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        captureId: s.captureId,
        revisionId: s.revisionId,
        requestClientApproval: false,
      });
      await s.service.order(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        recipientId: client.recipientId,
        roundId: null,
        pricing: 'package',
        captureIds: [s.captureId],
      });
      expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
      const output = (await s.service.gallery(s.shootId, client.session)).photos[0].outputs[0];
      const zip = await s.service.zip(s.shootId, client.session, {
        captureIds: [],
        outputs: [{ captureId: s.captureId, outputId: output.id }],
      });
      if (reason === 'locked') s.setVisible(false);
      else if (reason === 'refunded') s.row().value.orders[0].status = 'refunded';
      else {
        const recipient = s.row().value.recipients[0];
        if (reason === 'expired') recipient.expiresAt = '2000-01-01T00:00:00Z';
        else recipient.revoked = true;
      }
      await expect(s.service.outputFile(s.shootId, client.session, s.captureId, output.id)).rejects.toThrow();
      await expect(
        s.service.zip(s.shootId, client.session, {
          captureIds: [],
          outputs: [{ captureId: s.captureId, outputId: output.id }],
        }),
      ).rejects.toThrow();
      await expect(s.service.archive(s.shootId, client.session, zip.id)).rejects.toThrow();
      expect(s.storage.createZipStream).not.toHaveBeenCalled();
    },
  );
  it('carries approval requested before order into all outputs and never reuses another recipient approval', async () => {
    const s = await setup();
    const a = await s.invitation();
    const b = await s.invitation();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: {
        ...s.row().value.config,
        mode: 'edited-delivery',
        downloadOutputs: [
          { key: 'print', label: 'Print', kind: 'print', maxEdge: 65_535, watermark: null },
          { key: 'web', label: 'Web', kind: 'web', maxEdge: 1024, watermark: null },
        ],
      },
    });
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: true,
    });
    await s.published();
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: null,
      recipientId: a.recipientId,
      pricing: 'package',
      captureIds: [s.captureId],
    });
    expect(
      s
        .row()
        .value.orders[0].items[0].outputs!.every(
          (output) => output.revisionId === s.revisionId && output.clientApprovalRequired && !output.approved,
        ),
    ).toBe(true);
    expect((await s.service.get(s.auth, s.shootId)).pendingEdits).toBe(1);
    await s.service.guestApproval(s.shootId, a.session, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      approved: true,
      note: '',
    });
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: null,
      recipientId: b.recipientId,
      pricing: 'package',
      captureIds: [s.captureId],
      outputs: [
        {
          key: 'colour',
          label: 'Colour',
          kind: 'print',
          maxEdge: 65_535,
          watermark: null,
          revisions: [{ captureId: s.captureId, revisionId: s.revisionId }],
        },
      ],
    });
    expect(s.row().value.orders[1].items[0].outputs![0]).toMatchObject({
      revisionId: s.revisionId,
      approved: false,
      clientApprovalRequired: true,
    });
    await s.service.guestApproval(s.shootId, b.session, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      approved: true,
      note: '',
    });
    expect((await s.service.get(s.auth, s.shootId)).pendingEdits).toBe(0);
  });
  it('passes original validated logo bytes to the renderer so light variants are selected exactly once', async () => {
    const s = await setup();
    const logoId = randomUUID();
    const file = path.join(path.dirname(s.source), 'logo.jpg');
    const raw = Buffer.alloc(700 * 700 * 3);
    let seed = 123;
    for (let i = 0; i < raw.length; i++) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      raw[i] = seed >>> 24;
    }
    const upload = await sharp(raw, { raw: { width: 700, height: 700, channels: 3 } })
      .jpeg({ quality: 60 })
      .toBuffer();
    expect(upload.length).toBeLessThan(512_000);
    expect((await preparePhotographyLogo(upload)).original.length).toBeGreaterThan(512_000);
    await writeFile(file, upload);
    s.repository.logo.mockResolvedValue([{ ...s.asset, id: logoId, originalPath: file }] as never);
    const mark = PhotographyWatermarkSchema.parse({
      type: 'logo',
      text: 'Studio',
      logoAssetId: logoId,
      logoVariant: 'light',
      opacity: 100,
      size: 20,
    });
    const bytes = await (s.service as any).logo({ ownerId: s.ownerId, albumId: randomUUID() }, mark);
    expect(bytes.equals(upload)).toBe(true);
    expect(await renderPhotographyRendition(s.source, mark, bytes, 480)).toEqual(
      await renderPhotographyRendition(s.source, mark, upload, 480),
    );
  });
  it('saves reusable output/package/presentation defaults and applies source and gallery CAS without changing live publication', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    const config = {
      ...s.row().value.config,
      title: 'Reusable portrait',
      presentation: {
        ...s.row().value.config.presentation,
        coverCaptureId: s.captureId,
        blocks: [
          {
            id: randomUUID(),
            type: 'grid' as const,
            chapterId: randomUUID(),
            captureIds: [s.captureId],
            text: 'Reusable layout',
          },
        ],
      },
      downloadOutputs: [
        { key: 'social', label: 'Clean social', kind: 'social' as const, maxEdge: 1200, watermark: null },
      ],
    };
    const preset = await s.service.saveStudioPreset(s.auth, {
      expectedRevision: null,
      id: null,
      name: 'Portrait setup',
      config,
    });
    expect(preset.presets[0].config.presentation.coverCaptureId).toBeNull();
    expect(preset.presets[0].config.presentation.blocks?.[0]).toMatchObject({
      chapterId: null,
      captureIds: [],
      text: 'Reusable layout',
    });
    expect(preset.presets[0].config.downloadOutputs).toEqual(config.downloadOutputs);
    const current = s.row().revision;
    await expect(
      s.service.applyStudioPreset(s.auth, s.shootId, preset.presets[0].id, {
        expectedRevision: current,
        expectedPresetRevision: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(s.row().revision).toBe(current);
    await s.service.applyStudioPreset(s.auth, s.shootId, preset.presets[0].id, {
      expectedRevision: current,
      expectedPresetRevision: preset.revision,
    });
    expect(s.row().value.config.title).toBe(config.title);
    expect((await s.service.gallery(s.shootId, client.session)).title).toBe('Portrait');
    await expect(
      s.service.saveStudioPreset(s.auth, { expectedRevision: null, id: null, name: 'Stale', config }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      s.service.saveStudioPreset({ ...s.auth, apiKey: {} } as AuthDto, {
        expectedRevision: preset.revision,
        id: null,
        name: 'Forbidden',
        config,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      s.service.config(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        config: { ...config, downloadOutputs: [{ ...config.downloadOutputs[0], maxEdge: 6000 }] },
      }),
    ).rejects.toThrow('Output size');
  });
  it('allows a recipient to approve a pinned historical output via its burned proof while current gallery proof changes', async () => {
    const s = await setup();
    const a = await s.invitation();
    const b = await s.invitation();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, mode: 'edited-delivery' },
    });
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: true,
    });
    await s.published();
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: null,
      recipientId: a.recipientId,
      pricing: 'package',
      captureIds: [s.captureId],
    });
    await s.service.guestApproval(s.shootId, a.session, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      approved: true,
      note: '',
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const original = (await s.revisions.get(s.revisionId))!;
    const newer = { ...original, id: randomUUID() };
    s.revisions.get.mockImplementation((id) =>
      Promise.resolve(id === newer.id ? newer : id === original.id ? original : undefined),
    );
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: newer.id,
      requestClientApproval: false,
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    await s.published();
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: null,
      recipientId: b.recipientId,
      pricing: 'package',
      captureIds: [s.captureId],
      outputs: [
        {
          key: 'original-colour',
          label: 'Original Colour',
          kind: 'print',
          maxEdge: 65_535,
          watermark: null,
          revisions: [{ captureId: s.captureId, revisionId: original.id }],
        },
      ],
    });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const view = (await s.service.gallery(s.shootId, b.session)).photos[0].outputs[0];
    expect(view.approvalPreviewUrl).toBeTruthy();
    expect(view.canDownload).toBe(false);
    const preview = await s.service.outputPreview(s.shootId, b.session, s.captureId, view.id);
    expect(
      (await readFile(preview.path)).equals(await renderPhotographyRendition(s.source, null, undefined, 2400)),
    ).toBe(false);
    await expect(s.service.outputPreview(s.shootId, a.session, s.captureId, view.id)).rejects.toThrow();
    await s.service.guestApproval(s.shootId, b.session, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: original.id,
      approved: true,
      note: '',
    });
    expect(s.row().value.captures[0].proofRevisionId).toBe(newer.id);
    expect(s.row().value.orders[0].items[0].revisionId).toBe(original.id);
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    expect((await s.service.outputFile(s.shootId, b.session, s.captureId, view.id)).path).not.toBe(preview.path);
  });
  it('validates ordered presentation blocks, preserves legacy omission, pins publication and filters guest capture references', async () => {
    const s = await setup();
    const client = await s.invitation();
    expect(s.row().value.config.presentation.blocks).toBeUndefined();
    const blocks = [
      {
        id: randomUUID(),
        type: 'grid' as const,
        chapterId: null,
        captureIds: [s.captureId],
        text: 'Published caption',
      },
    ];
    const config = { ...s.row().value.config, presentation: { ...s.row().value.config.presentation, blocks } };
    await expect(
      s.service.config(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        config: {
          ...config,
          presentation: { ...config.presentation, blocks: [{ ...blocks[0], captureIds: [randomUUID()] }] },
        },
      }),
    ).rejects.toThrow('Unknown block photograph');
    await expect(
      s.service.config(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        config: {
          ...config,
          presentation: { ...config.presentation, blocks: [{ ...blocks[0], chapterId: randomUUID() }] },
        },
      }),
    ).rejects.toThrow('Unknown block chapter');
    await expect(
      s.service.config(s.auth, s.shootId, {
        expectedRevision: s.row().revision,
        config: { ...config, presentation: { ...config.presentation, blocks: [blocks[0], blocks[0]] } },
      }),
    ).rejects.toThrow('Duplicate block ID');
    await s.service.config(s.auth, s.shootId, { expectedRevision: s.row().revision, config });
    await s.published();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: {
        ...config,
        presentation: { ...config.presentation, blocks: [{ ...blocks[0], text: 'Draft caption' }] },
      },
    });
    expect((await s.service.gallery(s.shootId, client.session)).presentation.blocks).toEqual(
      blocks.map((block) => ({ ...block, selection: 'explicit' })),
    );
    s.asset.isOffline = true;
    const guest = await s.service.gallery(s.shootId, client.session);
    expect(guest.photos).toEqual([]);
    expect(guest.presentation.blocks![0]).toMatchObject({
      selection: 'explicit',
      captureIds: [],
      text: 'Published caption',
    });
  });
  it('keys live pixels to the committed generation and binds ordinary approval to the served proof', async () => {
    const s = await setup();
    const client = await s.invitation();
    expect((await s.service.gallery(s.shootId, client.session)).publishedGenerationId).toBeNull();
    await s.service.config(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      config: { ...s.row().value.config, mode: 'edited-delivery' },
    });
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: true,
    });
    await s.published();
    const liveGeneration = s.row().value.publication!.id;
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: null,
      recipientId: client.recipientId,
      pricing: 'package',
      captureIds: [s.captureId],
    });
    const first = await s.service.gallery(s.shootId, client.session);
    expect(first.publishedGenerationId).toBe(liveGeneration);
    expect(first.publication!.id).not.toBe(liveGeneration);
    expect(first.photos[0].approvalRevisionId).toBe(s.row().value.published!.photos[0].revisionId);
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const latestLive = s.row().value.published!.generationId!;
    const source = (await s.revisions.get(s.revisionId))!;
    const next = { ...source, id: randomUUID() };
    s.revisions.get.mockImplementation((id) =>
      Promise.resolve(id === next.id ? next : id === source.id ? source : undefined),
    );
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: next.id,
      requestClientApproval: true,
    });
    await s.service.publish(s.auth, s.shootId, { expectedRevision: s.row().revision, scope: 'all-eligible' });
    const pending = await s.service.gallery(s.shootId, client.session);
    expect(pending.publishedGenerationId).toBe(latestLive);
    expect(pending.publication!.id).not.toBe(latestLive);
    expect(pending.photos[0].approvalRevisionId).toBeNull();
    expect(s.row().value.published!.photos[0].revisionId).toBe(source.id);
    expect(pending.photos[0].outputs.every((output) => output.approvalPreviewUrl === null)).toBe(true);
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const committed = await s.service.gallery(s.shootId, client.session);
    expect(committed.publishedGenerationId).toBe(pending.publication!.id);
    expect(committed.photos[0].approvalRevisionId).toBe(next.id);
    expect(committed.photos[0].outputs[0].approvalPreviewUrl).toBeTruthy();
  });
});

describe('photography gallery hero, studio summary and client preview', () => {
  const shoot = (s: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown>) =>
    s.workspace.get.mockResolvedValue({
      value: { shoots: [{ id: s.shootId, albumId: s.row().albumId, name: 'Portrait', ...extra }] },
    } as never);
  it("reports the shoot's date on every gallery response, or null when the shoot is gone", async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    shoot(s, { client: 'The Lee family', date: '2026-09-12' });
    const gallery = await s.service.gallery(s.shootId, client.session);
    expect(gallery).toMatchObject({ date: '2026-09-12', preview: false });
    expect(gallery.recipient).toEqual({ id: client.recipientId, name: 'Client', canDownload: true });
    expect(PhotographyGalleryDto.schema.safeParse(gallery).success).toBe(true);
    const chosen = await s.service.choices(s.shootId, client.session, {
      expectedRevision: s.row().revision,
      captureIds: [s.captureId],
      notes: [],
    });
    expect(chosen).toMatchObject({ date: '2026-09-12', preview: false });
    s.workspace.get.mockResolvedValue({ value: { shoots: [] } } as never);
    expect((await s.service.gallery(s.shootId, client.session)).date).toBeNull();
    s.workspace.get.mockResolvedValue(undefined as never);
    expect((await s.service.gallery(s.shootId, client.session)).date).toBeNull();
  });
  it('refuses a favourite after the deadline as a conflict and keeps the gallery session (FL-1769)', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    s.row().value.config.selectionDeadline = new Date(Date.now() - 60_000).toISOString();
    const refusal = await s.service
      .choices(s.shootId, client.session, { expectedRevision: s.row().revision, captureIds: [s.captureId], notes: [] })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect(respond(refusal as Error).body).toMatchObject({ code: 'selection_closed' });
    // the session still opens the gallery, and notes alone are still saved
    await expect(s.service.gallery(s.shootId, client.session)).resolves.toMatchObject({ choices: [] });
    await s.service.choices(s.shootId, client.session, {
      expectedRevision: s.row().revision,
      captureIds: [],
      notes: [{ captureId: s.captureId, text: 'Late note' }],
    });
    expect(s.row().value.recipients[0].notes[0].text).toBe('Late note');
  });
  it('passes the outstanding total, currency and live invitation count through the studio summary', async () => {
    const s = await setup();
    s.repository.list.mockResolvedValue([
      {
        shootId: s.shootId,
        albumId: s.row().albumId,
        revision: s.row().revision,
        title: 'Portrait',
        mode: 'select-before-editing',
        selectionDeadline: null,
        expiresAt: null,
        published: true,
        submittedRounds: 1,
        unpaidOrders: 2,
        outstanding: 12_500,
        currency: 'CAD',
        invited: 3,
        readyCount: 0,
        pendingEdits: 0,
      },
    ]);
    const summary = await s.service.list(s.auth);
    expect(s.repository.list).toHaveBeenCalledWith(s.ownerId, [s.shootId]);
    expect(summary.galleries).toEqual([expect.objectContaining({ outstanding: 12_500, currency: 'CAD', invited: 3 })]);
    expect(summary.galleries[0]).not.toHaveProperty('albumId');
    expect(PhotographyWorkflowListDto.schema.safeParse(summary).success).toBe(true);
  });
  it('mints a one-hour preview for the owner only, stored hashed, without changing the workflow revision', async () => {
    const s = await setup();
    await s.published();
    const revision = s.row().revision;
    const before = Date.now();
    const preview = await s.service.preview(s.auth, s.shootId, {});
    const after = Date.now();
    expect(PhotographyPreviewSessionResponseDto.schema.safeParse(preview).success).toBe(true);
    expect(Object.keys(preview).toSorted()).toEqual(['expiresAt', 'session']);
    expect(preview.session).toMatch(/^[a-f0-9]{64}$/);
    expect(Date.parse(preview.expiresAt)).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(Date.parse(preview.expiresAt)).toBeLessThanOrEqual(after + 3_600_000);
    expect(s.row().revision).toBe(revision);
    const stored = s.row().value.sessions.at(-1)!;
    expect(stored).toMatchObject({ recipientId: PREVIEW_ID, preview: true, expiresAt: preview.expiresAt });
    expect(stored.hash).not.toBe(preview.session);
    const sessions = s.row().value.sessions.length;
    const stranger = { user: { id: randomUUID(), name: 'Neighbour' }, session: { hasElevatedPermission: false } };
    for (const auth of [stranger, { ...s.auth, apiKey: {} }, { ...s.auth, sharedLink: {} }, { user: s.auth.user }])
      await expect(s.service.preview(auth as AuthDto, s.shootId, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.service.preview(s.auth, s.shootId, { expectedRevision: null } as never)).rejects.toThrow();
    expect(s.row().value.sessions).toHaveLength(sessions);
    s.repository.get.mockResolvedValueOnce(undefined);
    await expect(s.service.preview(s.auth, s.shootId, {})).rejects.toBeInstanceOf(ConflictException);
  });
  it('shows a preview every published photograph like an unrestricted client, and nothing of any client', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    await s.selected(client.session);
    const { session } = await s.service.preview(s.auth, s.shootId, {});
    const gallery = await s.service.gallery(s.shootId, session);
    expect(PhotographyGalleryDto.schema.safeParse(gallery).success).toBe(true);
    expect(gallery).toMatchObject({
      preview: true,
      recipient: { id: PREVIEW_ID, name: 'Portrait', canDownload: false },
      title: 'Portrait',
      choices: [],
      notes: [],
      rounds: [],
      orders: [],
      receipts: [],
    });
    expect(gallery.photos.map((photo) => photo.id)).toEqual(s.row().value.published!.photos.map((p) => p.captureId));
    expect(gallery.photos.every((photo) => !photo.canDownload && photo.outputs.length === 0)).toBe(true);
    shoot(s, { client: 'The Lee family', date: '2026-09-12' });
    expect(await s.service.gallery(s.shootId, session)).toMatchObject({
      date: '2026-09-12',
      recipient: { id: PREVIEW_ID, name: 'The Lee family', canDownload: false },
    });
    for (const kind of ['thumbnail', 'preview'])
      expect((await s.service.file(s.shootId, session, s.captureId, kind)).path).toBeTruthy();
    // the logo and approval-proof reads accept the session, then find nothing to show for a preview
    await expect(s.service.galleryLogo(s.shootId, session)).rejects.toBeInstanceOf(NotFoundException);
    await expect(s.service.outputPreview(s.shootId, session, s.captureId, randomUUID())).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect((await s.service.gallery(s.shootId, client.session)).preview).toBe(false);
    await expect(s.service.gallery(randomUUID(), session)).rejects.toThrow();
  });
  it('refuses every change and download from a preview with 403 and leaves the gallery untouched', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    const round = await s.selected(client.session);
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    const order = s.row().value.orders[0];
    await s.service.accept(s.shootId, client.session, order.id, { expectedRevision: s.row().revision });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    const outputId = (await s.service.gallery(s.shootId, client.session)).photos[0].outputs[0].id;
    const zip = await s.service.zip(s.shootId, client.session, { captureIds: [s.captureId] });
    const { session } = await s.service.preview(s.auth, s.shootId, {});
    const before = structuredClone(s.row());
    const queued = s.jobs.queue.mock.calls.length;
    const expectedRevision = before.revision;
    const attempts: [string, () => Promise<unknown>][] = [
      ['choices', () => s.service.choices(s.shootId, session, { expectedRevision, captureIds: [], notes: [] })],
      ['submit', () => s.service.submit(s.shootId, session, { expectedRevision })],
      [
        'approve',
        () =>
          s.service.guestApproval(s.shootId, session, {
            expectedRevision,
            captureId: s.captureId,
            revisionId: s.revisionId,
            approved: true,
            note: '',
          }),
      ],
      ['accept', () => s.service.accept(s.shootId, session, order.id, { expectedRevision })],
      ['checkout', () => s.service.checkout(s.shootId, session, order.id)],
      ['zip', () => s.service.zip(s.shootId, session, { captureIds: [s.captureId] })],
      ['archive', () => s.service.archive(s.shootId, session, zip.id)],
      ['download', () => s.service.file(s.shootId, session, s.captureId, 'download')],
      ['output', () => s.service.outputFile(s.shootId, session, s.captureId, outputId)],
      ['delivery', () => s.service.recordDelivery(s.shootId, session, s.captureId)],
    ];
    for (const [name, attempt] of attempts) {
      const error = await attempt()
        .then(() => new Error(`${name} was allowed`))
        .catch((error: unknown) => error);
      expect(error, name).toBeInstanceOf(ForbiddenException);
      expect(respond(error as Error).res.status, name).toHaveBeenCalledWith(403);
    }
    expect(s.row()).toEqual(before);
    expect(s.storage.createZipStream).not.toHaveBeenCalled();
    expect(s.jobs.queue).toHaveBeenCalledTimes(queued);
  });
  it('ends a preview after its hour and keeps only the newest previews', async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    const tokens: string[] = [];
    for (let index = 0; index < 25; index++) tokens.push((await s.service.preview(s.auth, s.shootId, {})).session);
    expect(s.row().value.sessions.filter((session) => session.preview)).toHaveLength(20);
    expect(s.row().value.sessions.filter((session) => !session.preview)).toHaveLength(1);
    await expect(s.service.gallery(s.shootId, tokens[0])).rejects.toBeInstanceOf(ForbiddenException);
    expect((await s.service.gallery(s.shootId, tokens.at(-1))).preview).toBe(true);
    for (const stored of s.row().value.sessions)
      if (stored.preview) stored.expiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(s.service.gallery(s.shootId, tokens.at(-1))).rejects.toBeInstanceOf(ForbiddenException);
    expect((await s.service.gallery(s.shootId, client.session)).preview).toBe(false);
    await s.service.preview(s.auth, s.shootId, {});
    expect(s.row().value.sessions.filter((session) => session.preview)).toHaveLength(1);
  });
  it("keeps the owner's revision when a client signs in, so the owner's next save is not stale (FL-423)", async () => {
    const s = await setup();
    const invited = await s.service.createRecipient(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      name: 'Client',
      password: 'correct-password',
      expiresAt: null,
      canProof: true,
      canDownload: true,
      captureIds: null,
    });
    // what the owner's editor holds after its last save
    const held = invited.workflow.revision;
    expect(held).toBe(s.row().revision);

    const session = await s.service.session(s.shootId, {
      token: invited.invitation.token,
      password: 'correct-password',
    });
    await s.service.session(s.shootId, { token: invited.invitation.token, password: 'correct-password' });
    expect(s.row().value.sessions).toHaveLength(2);
    expect(s.row().revision).toBe(held);
    expect(s.repository.mutate).toHaveBeenCalledTimes(2);

    const saved = await s.service.config(s.auth, s.shootId, {
      expectedRevision: held,
      config: { ...s.row().value.config, title: 'Saved after the client signed in' },
    });
    expect(saved.config.title).toBe('Saved after the client signed in');
    // a real owner edit still moves the revision, and an edit made against the old one is refused
    expect(saved.revision).not.toBe(held);
    await expect(
      s.service.config(s.auth, s.shootId, { expectedRevision: held, config: s.row().value.config }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect((await s.service.gallery(s.shootId, session.session)).revision).toBe(saved.revision);
  });
  it("keeps the owner's revision through a client's choices, quote, downloads and the work they start (FL-423)", async () => {
    const s = await setup();
    const client = await s.invitation();
    await s.published();
    const round = await s.selected(client.session);
    await s.service.approval(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      captureId: s.captureId,
      revisionId: s.revisionId,
      requestClientApproval: false,
    });
    const quoted = await s.service.order(s.auth, s.shootId, {
      expectedRevision: s.row().revision,
      roundId: round.id,
      recipientId: client.recipientId,
      pricing: 'package',
    });
    const held = quoted.revision;
    const ownerEdits = s.repository.mutate.mock.calls.length;

    // the client accepts the quote, the finals render, and the client downloads them
    await s.service.accept(s.shootId, client.session, s.row().value.orders[0].id, { expectedRevision: held });
    expect(await s.service.render({ id: s.shootId })).toBe(JobStatus.Success);
    await s.service.file(s.shootId, client.session, s.captureId, 'download');
    await s.service.recordDelivery(s.shootId, client.session, s.captureId);
    await s.service.zip(s.shootId, client.session, { captureIds: [s.captureId] });
    await s.service.choices(s.shootId, client.session, {
      expectedRevision: held,
      captureIds: [s.captureId],
      notes: [{ captureId: s.captureId, text: 'Warmer, please' }],
    });
    expect(s.row().value.orders[0].status).not.toBe('quoted');
    expect(s.row().value.receipts.some((receipt) => receipt.action === 'delivered')).toBe(true);
    expect(s.row().value.zips).toHaveLength(1);
    expect(s.row().revision).toBe(held);
    expect(s.repository.mutate).toHaveBeenCalledTimes(ownerEdits);

    // the owner saves against what they last saw; afterwards the client's old revision is refused
    const saved = await s.service.config(s.auth, s.shootId, {
      expectedRevision: held,
      config: { ...s.row().value.config, title: 'Owner edit' },
    });
    expect(saved.revision).not.toBe(held);
    await expect(
      s.service.choices(s.shootId, client.session, { expectedRevision: held, captureIds: [], notes: [] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
