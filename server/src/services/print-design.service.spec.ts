import { BadRequestException, NotFoundException } from '@nestjs/common';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSession } from 'src/database.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { JobStatus } from 'src/enum.js';
import {
  type PrintAssetFacts,
  type PrintOrderRow,
  type PrintProjectRow,
  PrintRepository,
} from 'src/repositories/print.repository.js';
import { type CloudPrintQuoteRequest, type CloudPrintStore } from 'src/services/print-cloud.service.js';
import { PrintDesignService } from 'src/services/print-design.service.js';
import { PrintService } from 'src/services/print.service.js';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { type PrintDesign } from 'src/utils/print-design.js';
import { envData, mockEnvData } from 'test/repositories/config.repository.mock.js';
import { AutoMocked, ServiceMocks, automock, newTestService } from 'test/utils.js';

const ME = '5b1c0d2e-0000-4000-8000-000000000001';
const STRANGER = '5b1c0d2e-0000-4000-8000-000000000002';
const PHOTO = '5b1c0d2e-0000-4000-8000-0000000000a1';
const DESIGN = '5b1c0d2e-0000-4000-8000-0000000000d1';
const ORDER = '5b1c0d2e-0000-4000-8000-0000000000b1';
const KEY = '5b1c0d2e-0000-4000-8000-0000000000c1';
const CLOUD_ORDER = '11111111-1111-4111-8111-111111111111';

const authOf = (id: string, hasElevatedPermission = false): AuthDto => ({
  user: { id, name: 'Me', email: 'me@example.com', isAdmin: false, quotaSizeInBytes: null, quotaUsageInBytes: 0 },
  session: { id: 'session', hasElevatedPermission } as AuthSession,
});
const auth = authOf(ME);
const facts = (overrides: Partial<PrintAssetFacts> = {}): PrintAssetFacts => ({
  id: PHOTO,
  ownerId: ME,
  isVideo: false,
  width: 4000,
  height: 3000,
  locked: false,
  partnerCopy: false,
  trashed: false,
  revisionId: null,
  editPending: false,
  title: 'IMG_1.jpg',
  ...overrides,
});
const area = {
  id: 'front' as const,
  widthMm: 60,
  heightMm: 80,
  bleedMm: 4,
  safeMm: 4,
  shape: 'rect' as const,
  pages: 1,
};
const store = (): CloudPrintStore => ({
  countryCode: 'CA',
  currency: 'CAD',
  unitSystem: 'metric',
  countries: [{ code: 'CA', name: 'Canada', currency: 'CAD', unitSystem: 'metric', pickupAvailable: false }],
  categories: [{ id: 'prints', name: 'Prints' }],
  products: [
    {
      id: 'metal',
      category: 'wall',
      name: 'Metal print',
      blurb: '',
      designer: 'flat',
      fileKind: 'jpeg',
      options: [{ id: 'size', label: 'Size', values: [{ id: '6x8', label: '6 × 8 cm' }] }],
      variants: [
        {
          id: 'metal-6x8',
          options: { size: '6x8' },
          price: 1900,
          minQuantity: 1,
          areas: [{ ...area }],
          pictureId: 'p1',
        },
        {
          id: 'metal-pack',
          options: { size: '6x8' },
          price: 900,
          minQuantity: 10,
          areas: [{ ...area }],
          pictureId: null,
        },
      ],
      pictures: [{ id: 'p1', url: 'https://api.frameleaf.app/p1', sha256: 'a'.repeat(64), place: null }],
    },
  ],
});
const image = { t: 'image', box: [0, 0, 1, 1], zoom: 1, panX: 0.5, panY: 0.5, turn: 0, shape: 'rect' } as const;
const design = (assetId: string | null = PHOTO, extra: Partial<PrintDesign> = {}): PrintDesign => ({
  version: 1,
  productId: 'metal',
  variantId: 'metal-6x8',
  turned: false,
  sides: [
    {
      areaId: 'front',
      page: 0,
      background: '#ffffff',
      layout: null,
      elements: [{ ...image, box: [...image.box], assetId }],
    },
  ],
  ...extra,
});
const line = { projectId: DESIGN, productId: 'metal', quantity: 1 };
const address = {
  name: 'Me',
  line1: '1 Main St',
  line2: '',
  city: 'Calgary',
  region: 'AB',
  postcode: 'T2P 1A1',
  country: 'Canada',
  phone: '',
};
const TOTALS = { subtotal: 1900, shipping: 899, tax: 140, total: 2939 };
const orderDto = {
  items: [line],
  speedId: 'standard' as const,
  address,
  consentAccepted: true,
  paymentToken: null,
  expectedTotal: TOTALS.total,
  idempotencyKey: KEY,
};

describe(PrintDesignService.name, () => {
  let sut: PrintDesignService;
  let print: PrintService;
  let mocks: ServiceMocks;
  let prints: AutoMocked<PrintRepository>;
  let cloudStore: CloudPrintStore;
  let cloud: Record<string, ReturnType<typeof vi.fn>>;
  let row: PrintProjectRow | undefined;
  let order: PrintOrderRow;
  let folder: string;
  let photoFile: string;

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'print-design-service-'));
    photoFile = join(folder, 'photo.jpg');
    await sharp({ create: { width: 800, height: 600, channels: 3, background: '#ff0000' } })
      .jpeg()
      .toFile(photoFile);
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  beforeEach(() => {
    ({ sut: print, mocks } = newTestService(PrintService));
    ({ sut } = newTestService(PrintDesignService));
    prints = automock(PrintRepository, { args: [{} as never] });
    cloudStore = store();
    cloud = {
      link: vi.fn().mockResolvedValue({ cloudUrl: 'https://account.frameleaf.app', instanceId: 'inst-1' }),
      store: vi.fn(() => Promise.resolve(cloudStore)),
      storePicture: vi.fn().mockResolvedValue(Buffer.from('picture')),
      catalogue: vi.fn().mockResolvedValue({ products: [], bookSizes: [], calendarSizes: [] }),
      quote: vi.fn(({ items }: CloudPrintQuoteRequest) =>
        Promise.resolve({
          currency: 'CAD',
          arrivesFrom: '2027-01-08',
          arrivesTo: '2027-01-13',
          lines: items.map(() => ({ unitPrice: 1900, available: true })),
          totals: items.length > 0 ? TOTALS : { subtotal: 0, shipping: 0, tax: 0, total: 0 },
        }),
      ),
      createOrder: vi.fn().mockResolvedValue({
        cloudOrderId: CLOUD_ORDER,
        checkoutUrl: 'https://account.frameleaf.app/store?printCheckout=1',
        checkoutMode: 'cloud_store',
        totals: TOTALS,
        uploadSlots: [],
      }),
      uploadFile: vi.fn(),
      submitFiles: vi.fn(),
      reportCannotSupply: vi.fn().mockResolvedValue('settled'),
    };
    Object.assign(print, { printRepository: prints, printCloud: cloud });
    Object.assign(sut, { print, printRepository: prints, printCloud: cloud });
    vi.spyOn(print, 'requireAccess').mockResolvedValue();
    vi.spyOn(print, 'checkAccess').mockImplementation(({ ids }) => Promise.resolve(new Set(ids)));
    vi.spyOn(StorageCore, 'getFolderLocation').mockReturnValue(folder);
    prints.getHiddenFromSession.mockResolvedValue(new Set());
    prints.getHiddenFromOthers.mockResolvedValue(new Set());
    prints.getAssetFacts.mockResolvedValue([facts()]);
    prints.getPrintSource.mockImplementation((_, revisionId) => Promise.resolve({ path: photoFile, revisionId }));
    prints.getOrderByKey.mockResolvedValue(undefined);

    row = undefined;
    const now = new Date('2027-01-02T00:00:00Z');
    prints.createProject.mockImplementation((project) => {
      row = structuredClone({ ...project, id: DESIGN, revision: 1, trashedAt: null, createdAt: now, updatedAt: now });
      return Promise.resolve(row);
    });
    prints.getProject.mockImplementation(() => Promise.resolve(row));
    prints.updateProject.mockImplementation((_, revision, patch) => {
      if (!row || row.revision !== revision) return Promise.resolve(undefined);
      row = structuredClone({ ...row, ...patch, revision: revision + 1 });
      return Promise.resolve(row);
    });
    prints.approveDesign.mockImplementation((_, revision, photos) => {
      if (!row || row.revision !== revision) return Promise.resolve(undefined);
      row = { ...row, pages: { ...row.pages, approved: { revision, photos } } };
      return Promise.resolve(row);
    });
    prints.createOrder.mockImplementation((input) => {
      order = {
        ...input,
        id: ORDER,
        cloudOrderId: null,
        status: 'ordered',
        fulfilment: 'preparing',
        failure: null,
        payment: 'pending',
        paymentId: null,
        events: {},
        tracking: null,
        problem: null,
        reprint: null,
        submittedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return Promise.resolve({ order, created: true });
    });
    prints.updateOrder.mockImplementation((_id, patch) => {
      order = { ...order, ...patch };
      return Promise.resolve(order);
    });
    prints.getOrder.mockImplementation(() => Promise.resolve(order));
    mocks.config.getEnv.mockReturnValue(
      mockEnvData({
        environment: FrameleafEnvironment.Testing,
        frameleafCloud: { ...envData.frameleafCloud, url: 'https://account.frameleaf.app' },
      }),
    );
    mocks.systemMetadata.get.mockResolvedValue({
      status: 'linked',
      instanceId: 'inst-1',
      cloudUrl: 'https://account.frameleaf.app',
    } as never);
  });

  const save = (input = design(), who = auth) => sut.create(who, { country: 'CA', design: input });
  /** What the editor was shown last: the version of every photo in the design. */
  const shown = async () => (row ? ((await print.getProject(auth, DESIGN)).design?.version ?? '') : '');
  const approve = async (revision: number, who = auth, version?: string) =>
    sut.approve(who, DESIGN, { country: 'CA', revision, version: version ?? (await shown()) });
  const proofOf = async (side: number, revision: number, who = auth, version?: string) =>
    sut.proof(who, DESIGN, { side, revision, version: version ?? (await shown()) });
  const approved = async () => {
    await save();
    return approve(1, auth);
  };
  const code = (expected: string) => expect.objectContaining({ response: expect.objectContaining({ code: expected }) });

  describe('the store', () => {
    it('lists Cloud’s products with the sides to design, and never where a picture comes from', async () => {
      const shown = await sut.getStore(auth, { country: 'CA' });
      expect(shown.products[0]).toMatchObject({ id: 'metal', canTurn: true, pictures: [{ id: 'p1', place: null }] });
      expect(shown.products[0].variants[0]).toMatchObject({ id: 'metal-6x8', price: 1900, areas: [area] });
      expect(JSON.stringify(shown)).not.toContain('api.frameleaf.app');
    });

    it('hands on a picture the store has, and no other', async () => {
      await expect(sut.getPicture(auth, 'p1', { country: 'CA' })).resolves.toEqual(Buffer.from('picture'));
      expect(cloud.storePicture).toHaveBeenCalledWith(cloudStore.products[0].pictures[0]);
      await expect(sut.getPicture(auth, 'nope', { country: 'CA' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('needs a server linked to Cloud', async () => {
      cloud.link.mockResolvedValue(null);
      await expect(sut.getStore(auth, { country: 'CA' })).rejects.toEqual(code('cloud_unlinked'));
    });
  });

  describe('saving', () => {
    it('keeps a design with what is wrong with it', async () => {
      const saved = await save(design(null));
      expect(saved).toMatchObject({ id: DESIGN, kind: 'design', title: 'Metal print', revision: 1, book: null });
      expect(saved.design).toMatchObject({ approved: false, issues: [{ level: 'stop', code: 'empty' }] });
    });

    it('answers 404 for another person’s design, whatever is asked', async () => {
      await save();
      const other = authOf(STRANGER);
      const dto = { country: 'CA', title: 'x', design: design(), revision: 1 };
      await expect(sut.update(other, DESIGN, dto)).rejects.toBeInstanceOf(NotFoundException);
      await expect(proofOf(0, 1, other)).rejects.toBeInstanceOf(NotFoundException);
      await expect(approve(1, other)).rejects.toBeInstanceOf(NotFoundException);
      await expect(print.quote(other, { items: [line], country: 'CA' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses an old revision everywhere', async () => {
      await save();
      await sut.update(auth, DESIGN, { country: 'CA', title: 'Two', design: design(), revision: 1 });
      const dto = { country: 'CA', title: 'x', design: design(), revision: 1 };
      await expect(sut.update(auth, DESIGN, dto)).rejects.toEqual(code('revision'));
      await expect(proofOf(0, 1, auth)).rejects.toEqual(code('revision'));
      await expect(approve(1, auth)).rejects.toEqual(code('revision'));
    });

    it.each([
      ['Locked, even with the PIN', { locked: true }],
      ['in the trash', { trashed: true }],
      ['a video', { isVideo: true }],
    ])('refuses a photo that is %s', async (_, overrides) => {
      prints.getAssetFacts.mockResolvedValue([facts(overrides)]);
      await expect(save(design(), authOf(ME, true))).rejects.toBeInstanceOf(BadRequestException);
      expect(row).toBeUndefined();
    });

    it('refuses a hidden photo, and one this person may not download', async () => {
      prints.getHiddenFromSession.mockResolvedValue(new Set([PHOTO]));
      await expect(save()).rejects.toBeInstanceOf(BadRequestException);
      prints.getHiddenFromSession.mockResolvedValue(new Set());
      vi.mocked(print.checkAccess).mockResolvedValue(new Set());
      await expect(save()).rejects.toBeInstanceOf(BadRequestException);
    });

    it('opens with an empty space where a photo went to the trash, and keeps the stored design', async () => {
      await approved();
      prints.getAssetFacts.mockResolvedValue([facts({ trashed: true })]);
      const opened = await print.getProject(auth, DESIGN);
      expect(opened.design?.document.sides[0].elements[0]).toMatchObject({ assetId: null });
      expect(opened.design).toMatchObject({ approved: false, issues: [{ code: 'empty' }] });
      expect(JSON.stringify(row)).toContain(PHOTO);
    });

    it('shows no Locked photo or its words without the PIN, and can’t be saved over then', async () => {
      const words = { t: 'text', text: 'Secret', x: 0.5, y: 0.5, size: 0.05, color: '#000000', font: 'sans' } as const;
      const input = design();
      input.sides[0].elements.push(words);
      await save(input);
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true })]);
      prints.getHiddenFromSession.mockResolvedValue(new Set([PHOTO]));
      const opened = await print.getProject(auth, DESIGN);
      expect(opened.revision).toBe(0);
      expect(JSON.stringify(opened)).not.toContain('Secret');
      expect(JSON.stringify(opened)).not.toContain(PHOTO);
    });

    it('drops the words of every side without the PIN, and checks nothing for a list', async () => {
      const input = design();
      const words = { t: 'text', text: 'Secret', x: 0.5, y: 0.5, size: 0.05, color: '#000000', font: 'sans' } as const;
      cloudStore.products[0].variants[0].areas.push({ ...area, id: 'inside' as never });
      input.sides.push({ ...input.sides[0], areaId: 'inside', elements: [words] });
      await save(input);
      prints.getProjects.mockImplementation(() => Promise.resolve([row!]));
      const listed = await print.getProjects(auth, {});
      expect(JSON.stringify(listed)).toContain('Secret');
      expect(listed.projects[0].design).not.toHaveProperty('issues');
      expect(prints.getPrintSource).toHaveBeenCalledTimes(1);
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true })]);
      prints.getHiddenFromSession.mockResolvedValue(new Set([PHOTO]));
      expect(JSON.stringify(await print.getProjects(auth, {}))).not.toContain('Secret');
      expect(JSON.stringify(await print.getProject(auth, DESIGN))).not.toContain('Secret');
    });

    it('still saves and opens a design whose product Cloud withdrew', async () => {
      await save();
      cloudStore = { ...cloudStore, products: [] };
      const dto = { country: 'CA', title: 'Mine', design: design(), revision: 1 };
      await expect(sut.update(auth, DESIGN, dto)).resolves.toMatchObject({ title: 'Mine', revision: 2 });
      await expect(save()).rejects.toEqual(code('unavailable'));
    });

    it('refuses a side the product does not have', async () => {
      const wrong = design();
      wrong.sides[0].areaId = 'back';
      await expect(save(wrong)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('an old book', () => {
    const book = { sizeId: '20x20', cover: 'hard', pages: 24, coverId: PHOTO, title: 'Summer', spreads: [] };
    const openOld = (sizeId = '20x20') => {
      const at = new Date('2027-01-02T00:00:00Z');
      row = {
        id: DESIGN,
        ownerId: ME,
        kind: 'book',
        productId: sizeId,
        title: 'Summer',
        source: { kind: 'photos', id: null, name: '', left: 0 },
        pages: { ...book, sizeId },
        revision: 3,
        trashedAt: null,
        createdAt: at,
        updatedAt: at,
      } as PrintProjectRow;
      const side = (id: 'cover' | 'page', pages: number) => ({ ...area, id, widthMm: 200, heightMm: 200, pages });
      cloudStore.products.push({
        ...cloudStore.products[0],
        id: 'hardbook',
        name: 'Hard cover photo book',
        designer: 'book',
        fileKind: 'pdf',
        options: [{ id: 'size', label: 'Size', values: [{ id: '20x20', label: '20 × 20 cm' }] }],
        variants: [
          {
            id: 'hardbook-20x20',
            options: { size: '20x20' },
            price: 3999,
            minQuantity: 1,
            areas: [side('cover', 1), side('page', 28)],
            pictureId: null,
          },
        ],
      });
    };

    it('opens as a design and stays a book until it is changed', async () => {
      openOld();
      const opened = await sut.draft(auth, DESIGN, { country: 'CA' });
      expect(opened).toMatchObject({ id: DESIGN, kind: 'book', title: 'Summer', productId: 'hardbook', revision: 3 });
      expect(opened.design?.document).toMatchObject({ variantId: 'hardbook-20x20', sides: { length: 13 } });
      expect(row?.kind).toBe('book');
      expect(prints.updateProject).not.toHaveBeenCalled();
    });

    it('becomes a design with its first save', async () => {
      openOld();
      const { design: state } = await sut.draft(auth, DESIGN, { country: 'CA' });
      const saved = await sut.update(auth, DESIGN, {
        country: 'CA',
        title: 'Summer',
        design: state!.document,
        revision: 3,
      });
      expect(saved).toMatchObject({ kind: 'design', revision: 4, productId: 'hardbook' });
      expect(row?.kind).toBe('design');
    });

    it('says so when its size is not in the store', async () => {
      openOld('30x30');
      await expect(sut.draft(auth, DESIGN, { country: 'CA' })).rejects.toEqual(code('unavailable'));
      await expect(sut.draft(authOf(STRANGER), DESIGN, { country: 'CA' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('leaves a product with nothing to buy out of the store', async () => {
      cloudStore.products.push({ ...cloudStore.products[0], id: 'empty', variants: [] });
      const { products } = await sut.getStore(auth, { country: 'CA' });
      expect(products.map(({ id }) => id)).not.toContain('empty');
    });

    it('stays in its own editor while one of its photos can’t be printed, so that none is lost', async () => {
      openOld();
      prints.getAssetFacts.mockResolvedValue([facts({ trashed: true })]);
      await expect(sut.draft(auth, DESIGN, { country: 'CA' })).rejects.toEqual(code('unavailable'));
    });

    it.each([1, 2, 3])('never hands out a design without a photo trashed after %i looks at it', async (looks) => {
      openOld();
      for (let look = 0; look < looks; look++) prints.getAssetFacts.mockResolvedValueOnce([facts()]);
      prints.getAssetFacts.mockResolvedValue([facts({ trashed: true })]);
      const outcome = await sut.draft(auth, DESIGN, { country: 'CA' }).catch((error: unknown) => error);
      if (outcome instanceof Error) expect(outcome).toEqual(code('unavailable'));
      else expect(JSON.stringify(outcome)).toContain(`"assetId":"${PHOTO}"`);
    });

    it.each([
      ['has more words than a design holds', Array.from({ length: 41 }, () => 'a b '.repeat(124))],
      ['has words taller than its page', [Array.from({ length: 60 }, () => 'a').join('\n')]],
    ])('stays in its own editor when it %s', async (_, captions) => {
      openOld();
      const spreads = captions.map((caption, at) => ({ id: `s${at}`, layout: 'full', photoIds: [], caption }));
      row!.pages = { ...book, pages: Math.max(24, spreads.length * 2), spreads };
      await expect(sut.draft(auth, DESIGN, { country: 'CA' })).rejects.toEqual(code('unavailable'));
    });

    it('opens a calendar as a design only when its months follow each other', async () => {
      openOld();
      const side = (id: 'cover' | 'month', pages: number) => ({ ...area, id, widthMm: 210, heightMm: 180, pages });
      const wallcal = { ...cloudStore.products.at(-1)!, id: 'wallcal', designer: 'calendar' as const };
      wallcal.variants = [
        {
          ...wallcal.variants[0],
          id: 'wallcal-a4',
          options: { size: 'a4' },
          areas: [side('cover', 1), side('month', 12)],
        },
      ];
      cloudStore.products.push(wallcal);
      const months = Array.from({ length: 12 }, (_, at) => ({
        month: (at + 6) % 12,
        year: at < 6 ? 2027 : 2028,
        photoId: PHOTO,
      }));
      const pages = { year: 2027, start: 6, region: 'No holidays', weekStart: 0, sizeId: 'wall-a4', months };
      row = { ...row!, kind: 'calendar', pages };
      await expect(sut.draft(auth, DESIGN, { country: 'CA' })).resolves.toMatchObject({ productId: 'wallcal' });
      row = { ...row, pages: { ...pages, months: [months[1], months[0], ...months.slice(2)] } };
      await expect(sut.draft(auth, DESIGN, { country: 'CA' })).rejects.toEqual(code('unavailable'));
    });

    it('needs the PIN when it has a Locked photo', async () => {
      openOld();
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true })]);
      prints.getHiddenFromSession.mockResolvedValue(new Set([PHOTO]));
      await expect(sut.draft(auth, DESIGN, { country: 'CA' })).rejects.toThrow();
    });
  });

  describe('proof and approval', () => {
    it('draws the side from the photo', async () => {
      await save();
      const proof = await proofOf(0, 1, auth);
      const meta = await sharp(proof).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 675, height: 900 });
      expect((await sharp(proof).stats()).channels[0].mean).toBeGreaterThan(240);
      await expect(proofOf(1, 1, auth)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('approves only a design with nothing that stops it', async () => {
      await save(design(null));
      await expect(approve(1, auth)).rejects.toEqual(code('unprintable'));
      await sut.update(auth, DESIGN, { country: 'CA', title: 'x', design: design(), revision: 1 });
      await expect(approve(2, auth)).resolves.toMatchObject({ design: { approved: true } });
    });

    it('covers only the photos as they were shown, even when an edit keeps the same file name', async () => {
      const edited = join(folder, 'edited.jpg');
      await copyFile(photoFile, edited);
      prints.getPrintSource.mockImplementation((_, revisionId) => Promise.resolve({ path: edited, revisionId }));
      await save();
      const before = await shown();
      await sharp({ create: { width: 700, height: 600, channels: 3, background: '#0000ff' } })
        .jpeg()
        .toFile(edited);
      await expect(proofOf(0, 1, auth, before)).rejects.toEqual(code('photos_changed'));
      await expect(approve(1, auth, before)).rejects.toEqual(code('photos_changed'));
      await expect(approve(1)).resolves.toMatchObject({ design: { approved: true } });

      await print.createOrder(auth, orderDto);
      await sharp({ create: { width: 500, height: 600, channels: 3, background: '#00ff00' } })
        .jpeg()
        .toFile(edited);
      const again = await print.quote(auth, { items: [line], country: 'CA' });
      expect(again.lines[0].needsApproval).toBe(true);
      order = { ...order, payment: 'paid', cloudOrderId: CLOUD_ORDER };
      await expect(print.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      expect(order.failure).toContain('edited');
      expect(cloud.uploadFile).not.toHaveBeenCalled();
    });

    it('asks to save again first when Cloud changed the product', async () => {
      await save();
      cloudStore.products[0].variants[0].areas[0].safeMm = 9;
      await expect(approve(1)).rejects.toEqual(code('product_changed'));
      await sut.update(auth, DESIGN, { country: 'CA', title: 'x', design: design(), revision: 1 });
      await approve(2);
      const quote = await print.quote(auth, { items: [line], country: 'CA' });
      expect(quote.lines[0].needsApproval).toBe(false);
    });

    it('waits for an edit that is still being made', async () => {
      await save();
      prints.getAssetFacts.mockResolvedValue([facts({ editPending: true })]);
      await expect(approve(1, auth)).rejects.toEqual(code('edit_pending'));
    });

    it('is taken back by any change: the design, a photo’s edit, or the product’s size', async () => {
      await approved();
      const isApproved = async () => (await print.quote(auth, { items: [line], country: 'CA' })).lines[0].needsApproval;
      await expect(isApproved()).resolves.toBe(false);
      prints.getAssetFacts.mockResolvedValue([facts({ revisionId: KEY })]);
      await expect(isApproved()).resolves.toBe(true);
      prints.getAssetFacts.mockResolvedValue([facts()]);
      cloudStore.products[0].variants[0].areas[0].widthMm = 61;
      await expect(isApproved()).resolves.toBe(true);
      cloudStore.products[0].variants[0].areas[0].widthMm = 60;
      await sut.update(auth, DESIGN, { country: 'CA', title: 'x', design: design(), revision: 1 });
      await expect(isApproved()).resolves.toBe(true);
    });
  });

  describe('ordering', () => {
    it('prices the variant through Cloud', async () => {
      await approved();
      const quote = await print.quote(auth, { items: [line], country: 'CA' });
      expect(quote.lines[0]).toMatchObject({
        projectId: DESIGN,
        productId: 'metal',
        variantId: 'metal-6x8',
        title: 'Metal print',
        detail: 'Size: 6 × 8 cm',
        unitPrice: 1900,
        unprintableReason: null,
      });
      expect(cloud.quote.mock.calls[0][0].items).toEqual([
        { productId: 'metal', variantId: 'metal-6x8', sizeId: null, optionId: null, quantity: 1 },
      ]);
    });

    it('refuses a design that was not approved, or changed since', async () => {
      await save();
      await expect(print.createOrder(auth, orderDto)).rejects.toEqual(code('unprintable'));
      await approve(1, auth);
      await sut.update(auth, DESIGN, { country: 'CA', title: 'x', design: design(), revision: 1 });
      await expect(print.createOrder(auth, orderDto)).rejects.toEqual(code('unprintable'));
      expect(cloud.createOrder).not.toHaveBeenCalled();
    });

    it('asks for the smallest pack, and says when a product is not sold there', async () => {
      await save(design(PHOTO, { variantId: 'metal-pack' }));
      await approve(1, auth);
      const few = await print.quote(auth, { items: [{ ...line, quantity: 3 }], country: 'CA' });
      expect(few.lines[0].unprintableReason).toContain('10');
      cloudStore = { ...cloudStore, products: [] };
      const gone = await print.quote(auth, { items: [{ ...line, quantity: 10 }], country: 'CA' });
      expect(gone.lines[0]).toMatchObject({ available: false, needsApproval: false });
    });

    it('orders a copy, so a later edit changes nothing', async () => {
      await approved();
      await print.createOrder(auth, orderDto);
      expect(cloud.createOrder.mock.calls[0][1].items).toEqual([
        {
          productId: 'metal',
          variantId: 'metal-6x8',
          sizeId: null,
          optionId: null,
          quantity: 1,
          title: 'Metal print',
          detail: 'Size: 6 × 8 cm',
          contentType: 'image/jpeg',
        },
      ]);
      await sut.update(auth, DESIGN, { country: 'CA', title: 'x', design: design(null), revision: 1 });
      order = {
        ...order,
        payment: 'paid',
        cloudOrderId: CLOUD_ORDER,
        events: { _uploadSlots: JSON.stringify([slot]) },
      };
      cloud.submitFiles.mockResolvedValue({ status: 'ordered', paymentStatus: 'paid', events: {}, submittedAt: null });
      await expect(print.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Success);
      const file = cloud.uploadFile.mock.calls[0][1] as string;
      expect(file).toMatch(/1\.jpg$/);
      expect(await sharp(await readFile(file)).metadata()).toMatchObject({ width: 803, height: 1039 });
      expect(prints.getPrintSource).toHaveBeenLastCalledWith(PHOTO, null);
      await expect(print.getOrder(auth, ORDER)).resolves.toMatchObject({ items: [{ title: 'Metal print' }] });
    });

    it.each([
      ['Locked', { locked: true }],
      ['put in the trash', { trashed: true }],
    ])('sends nothing to the lab when a photo was %s after the order', async (_, overrides) => {
      await approved();
      await print.createOrder(auth, orderDto);
      order = { ...order, payment: 'paid', cloudOrderId: CLOUD_ORDER };
      prints.getAssetFacts.mockResolvedValue([facts(overrides)]);
      await expect(print.handleOrderRender({ id: ORDER })).resolves.toBe(JobStatus.Failed);
      expect(order.fulfilment).toBe('failed');
      expect(cloud.uploadFile).not.toHaveBeenCalled();
      expect(cloud.submitFiles).not.toHaveBeenCalled();
      expect(cloud.reportCannotSupply).toHaveBeenCalledWith(ME, CLOUD_ORDER);
    });

    it('hides the name of an ordered design once a photo in it is Locked, without the PIN', async () => {
      await sut.create(auth, { country: 'CA', title: 'Surprise', design: design() });
      await approve(1, auth);
      await print.createOrder(auth, orderDto);
      await expect(print.getOrder(auth, ORDER)).resolves.toMatchObject({ items: [{ title: 'Metal print: Surprise' }] });
      prints.getAssetFacts.mockResolvedValue([facts({ locked: true })]);
      prints.getHiddenFromSession.mockResolvedValue(new Set([PHOTO]));
      await expect(print.getOrder(auth, ORDER)).resolves.toMatchObject({ items: [{ title: 'Design' }] });
    });

    it('asks for a book’s price with every page the lab prints', async () => {
      const [metal] = cloudStore.products;
      const pages = { ...area, id: 'page' as const, pages: 28 };
      cloudStore.products.push({
        ...metal,
        id: 'hardbook',
        designer: 'book',
        fileKind: 'pdf',
        variants: [{ ...metal.variants[0], id: 'book-20', areas: [{ ...area, id: 'cover' }, pages] }],
      });
      const [side] = design().sides;
      const sides = [
        { ...side, areaId: 'cover' as const },
        { ...side, areaId: 'page' as const, page: 14 },
      ];
      await save({ ...design(), productId: 'hardbook', variantId: 'book-20', sides });
      await print.quote(auth, { items: [line], country: 'CA' });
      expect(cloud.quote.mock.calls[0][0].items[0]).toMatchObject({ variantId: 'book-20', pages: 32 });
    });

    it('prints the version of a photo that was approved', async () => {
      prints.getAssetFacts.mockResolvedValue([facts({ revisionId: KEY })]);
      await approved();
      await print.createOrder(auth, orderDto);
      order = { ...order, payment: 'paid', cloudOrderId: CLOUD_ORDER };
      prints.getAssetFacts.mockResolvedValue([facts({ revisionId: STRANGER })]);
      await print.handleOrderRender({ id: ORDER });
      expect(prints.getPrintSource).toHaveBeenLastCalledWith(PHOTO, KEY);
    });
  });

  it('is not a book: the book routes leave it alone', async () => {
    await save();
    await expect(
      print.updateProject(auth, DESIGN, { revision: 1, title: 'x', calendar: {} as never }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(print.renderProject(auth, DESIGN)).rejects.toBeInstanceOf(BadRequestException);
  });
});

const slot = {
  index: 0,
  fileId: 'f1',
  uploadUrl: 'https://uploads.frameleaf.app/f1',
  method: 'PUT',
  headers: {},
  expiresAt: '2099-01-01T00:00:00Z',
};
