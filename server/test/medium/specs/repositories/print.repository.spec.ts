import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AssetVisibility } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type PrintOrderPatch, PrintRepository } from 'src/repositories/print.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

describe(PrintRepository.name, () => {
  it('does not take up an order that was stopped meanwhile', async () => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const prints = new PrintRepository(db);
    const made = await prints.createOrder({
      ownerId: user.id,
      items: [],
      totals: {},
      currency: 'CAD',
      speedId: 'standard',
      address: {},
      idempotencyKey: randomUUID(),
      shootId: null,
      client: null,
    } as never);
    const { id, status } = (made as { order: { id: string; status: string } }).order;

    await expect(prints.updateOrder(id, { fulfilment: 'submitted' }, undefined, true)).resolves.toMatchObject({ id });
    await expect(prints.stopOrder(id, 'cancelled', status)).resolves.toMatchObject({ fulfilment: 'failed' });
    await expect(prints.updateOrder(id, { fulfilment: 'submitted' }, undefined, true)).resolves.toBeUndefined();
    await expect(prints.getOrder(id)).resolves.toMatchObject({ fulfilment: 'failed', failure: 'cancelled' });
    // taking it up again on purpose still works
    await expect(prints.updateOrder(id, { fulfilment: 'submitted' }, status)).resolves.toMatchObject({ id });
  });

  it('records an approval only for the revision that was shown, and loses it when the design is saved', async () => {
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const prints = new PrintRepository(db);
    const pages = { design: { sides: [] }, product: { title: 'Mug' } };
    const project = { ownerId: user.id, productId: 'mug', title: 'Mug', source: {}, pages };
    const { id } = await prints.createProject({ ...project, kind: 'design' });
    const photos = { [randomUUID()]: 'file:1:2', [randomUUID()]: 'edit:3' };

    await expect(prints.approveDesign(id, 2, photos)).resolves.toBeUndefined();
    await expect(prints.approveDesign(id, 1, photos)).resolves.toMatchObject({
      revision: 1,
      pages: { ...pages, approved: { revision: 1, photos } },
    });
    await prints.updateProject(id, 1, { title: 'Mug', productId: 'mug', pages });
    await expect(prints.getProject(id)).resolves.toMatchObject({ revision: 2, pages });
    expect((await prints.getProject(id))?.pages).not.toHaveProperty('approved');
    await prints.setProjectTrashed(id, true);
    await expect(prints.approveDesign(id, 2, photos)).resolves.toBeUndefined();

    const book = await prints.createProject({ ...project, kind: 'book' });
    await expect(prints.approveDesign(book.id, 1, photos)).resolves.toBeUndefined();
  });

  it('finds the paid Cloud orders that failed and were not reported yet', async () => {
    const sut = new PrintRepository(db);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const add = async (patch: PrintOrderPatch) => {
      const created = await sut.createOrder({
        ownerId: user.id,
        items: [],
        totals: { subtotal: 0, shipping: 0, tax: 0, total: 0 },
        currency: 'USD',
        speedId: 'standard',
        address: {},
        idempotencyKey: randomUUID(),
        shootId: null,
        client: null,
      });
      const { id } = (created as { order: { id: string } }).order;
      await sut.updateOrder(id, { cloudOrderId: randomUUID(), payment: 'paid', fulfilment: 'failed', ...patch });
      return id;
    };
    const owed = await add({});
    await add({ events: { _supplyReported: new Date().toISOString() } });
    await add({ cloudOrderId: 'sandbox-1' });
    await add({ cloudOrderId: null });
    await add({ fulfilment: 'submitted' });
    await add({ payment: 'failed' });
    const stopped = await add({ fulfilment: 'submitted' });
    await sut.stopOrder(stopped, 'refunded', 'ordered'); // by Cloud, which knows
    expect((await sut.getUnreportedFailedOrders()).map(({ id }) => id)).toEqual([owed]);
  });

  it('prints the ordered edit or nothing, and knows when a newer edit is not ready', async () => {
    const sut = new PrintRepository(db);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const facts = async () => (await sut.getAssetFacts([asset.id]))[0];
    let revision = 0;
    const edit = async (status: string, isCurrent: boolean, masterPath: string | null = null) => {
      const { rows } = await sql<{ id: string }>`INSERT INTO public.asset_develop_revision
        ("assetId", "ownerId", revision, recipe, status, "isCurrent", "masterPath")
        VALUES (${asset.id}::uuid, ${user.id}::uuid, ${++revision}, '{}'::jsonb, ${status}, ${isCurrent}, ${masterPath})
        RETURNING id`.execute(db);
      return rows[0].id;
    };
    const set = (id: string, change: ReturnType<typeof sql>) =>
      sql`UPDATE public.asset_develop_revision SET ${change} WHERE id = ${id}::uuid`.execute(db);

    expect(await facts()).toMatchObject({ revisionId: null, editPending: false });
    await expect(sut.getPrintSource(asset.id, null)).resolves.toMatchObject({ path: asset.originalPath });

    const first = await edit('rendered', true, '/develop/first.jpg');
    expect(await facts()).toMatchObject({ revisionId: first, editPending: false });
    await expect(sut.getPrintSource(asset.id, first)).resolves.toEqual({
      path: '/develop/first.jpg',
      revisionId: first,
    });

    const second = await edit('rendering', false);
    expect(await facts()).toMatchObject({ revisionId: first, editPending: true });
    await set(second, sql`"cancelRequested" = true`);
    expect(await facts()).toMatchObject({ editPending: false });
    await set(second, sql`"cancelRequested" = false, "styleBatchId" = gen_random_uuid()`); // a try-out, never current by itself
    expect(await facts()).toMatchObject({ editPending: false });
    await set(second, sql`"styleBatchId" = NULL, status = 'failed'`);
    expect(await facts()).toMatchObject({ revisionId: first, editPending: false });

    // the current edit made again: it is not the original meanwhile
    await set(first, sql`status = 'queued'`);
    expect(await facts()).toMatchObject({ revisionId: null, editPending: true });
    await set(first, sql`status = 'failed'`);
    expect(await facts()).toMatchObject({ revisionId: null, editPending: true });

    // removed after it was ordered: never the original in its place
    await sql`DELETE FROM public.asset_develop_revision WHERE id = ${first}::uuid`.execute(db);
    await expect(sut.getPrintSource(asset.id, first)).resolves.toBeUndefined();
  });

  it('lays out the owner’s Locked photos after the PIN, and never a partner’s Locked copy (FL-2513)', async () => {
    const sut = new PrintRepository(db);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const newPhoto = async (ownerId: string, visibility = AssetVisibility.Timeline) =>
      (await ctx.newAsset({ ownerId, visibility })).asset.id;
    const plain = await newPhoto(user.id);
    const locked = await newPhoto(user.id, AssetVisibility.Locked);
    const copy = await newPhoto(user.id, AssetVisibility.Locked);
    const theirs = await newPhoto(other.id, AssetVisibility.Locked);
    await sql`INSERT INTO public.asset_origin ("assetId", "ownerId", "rootOwnerId", "partnerSharedById")
      VALUES (${copy}::uuid, ${user.id}::uuid, ${other.id}::uuid, ${other.id}::uuid)`.execute(db);
    const chosen = async (options: HiddenContentQueryOptions) =>
      (
        await sut.getLayoutCandidates(
          { assetIds: [plain, locked, copy, theirs] },
          { othersRulesViewerId: user.id, ...options },
        )
      )
        .map(({ id }) => id)
        .toSorted();

    await expect(chosen({})).resolves.toEqual([plain]);
    await expect(chosen({ revealLockedOwnerId: user.id })).resolves.toEqual([plain, locked].toSorted());
  });

  it('lays out a photo the owner’s Locked rules hide after the PIN, and not before (FL-2513)', async () => {
    const sut = new PrintRepository(db);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { person } = await ctx.newPerson({ ownerId: user.id });
    await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
    const rules = { privacy: { suppression: { personIds: [person.personGroupId] } } };
    await sql`INSERT INTO user_metadata ("userId", key, value)
      VALUES (${user.id}::uuid, 'preferences', ${JSON.stringify(rules)}::jsonb)`.execute(db);
    const chosen = (options: HiddenContentQueryOptions) =>
      sut.getLayoutCandidates({ assetIds: [asset.id] }, { othersRulesViewerId: user.id, ...options });

    const hiddenContent = { ...emptyHiddenContentFilter(user.id), personIds: [person.personGroupId] };
    await expect(chosen({ hiddenContent })).resolves.toEqual([]);
    await expect(chosen({ revealLockedOwnerId: user.id })).resolves.toMatchObject([{ id: asset.id }]);
  });

  it('knows a Locked album', async () => {
    const sut = new PrintRepository(db);
    const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    await expect(sut.isAlbumLocked(album.id)).resolves.toBe(false);
    await sql`UPDATE album SET "isLocked" = true WHERE id = ${album.id}::uuid`.execute(db);
    await expect(sut.isAlbumLocked(album.id)).resolves.toBe(true);
  });
});
