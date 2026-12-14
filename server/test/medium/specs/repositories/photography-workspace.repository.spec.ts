import { ForbiddenException } from '@nestjs/common';
import { type Kysely } from 'kysely';
import type { StoredShoot } from 'src/dtos/photography-workspace.dto.js';
import type { PhotographyWorkflow } from 'src/services/photography-workflow.service.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PhotographyWorkflowRepository } from 'src/repositories/photography-workflow.repository.js';
import { PhotographyWorkspaceRepository } from 'src/repositories/photography-workspace.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});

it('persists isolated shoot records and lets only one concurrent CAS save win', async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const { album } = await ctx.newAlbum({ ownerId: user.id });
  const sut = new PhotographyWorkspaceRepository(db);
  const shoot: StoredShoot = {
    id: newUuid(),
    albumId: album.id,
    name: 'Portrait',
    client: 'Jamie',
    type: 'Portrait',
    date: '2026-09-30',
    stage: 'Imported',
  };
  const created = await sut.save(user.id, [shoot], null, [album.id]);
  expect(created).toBeDefined();
  expect((await sut.get(user.id))?.value).toEqual({ shoots: [shoot] });
  expect(await sut.get(other.id)).toBeUndefined();
  await expect(sut.save(other.id, [shoot], null, [album.id])).rejects.toBeInstanceOf(ForbiddenException);
  const attempts = await Promise.all([
    sut.save(user.id, [{ ...shoot, client: 'One' }], created!.updateId, [album.id]),
    sut.save(user.id, [{ ...shoot, client: 'Two' }], created!.updateId, [album.id]),
  ]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect((await sut.get(user.id))?.updateId).not.toBe(created!.updateId);
  expect(await sut.save(user.id, [shoot], null, [album.id])).toBeUndefined();
  await db.deleteFrom('user').where('id', '=', user.id).execute();
  expect(await sut.get(user.id)).toBeUndefined();
});

it('clips a face box that runs past the image edge before working out its size (FL-1637)', async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });
  await ctx.newAssetFace({
    assetId: asset.id,
    imageWidth: 100,
    imageHeight: 100,
    boundingBoxX1: 80,
    boundingBoxX2: 120,
    boundingBoxY1: -10,
    boundingBoxY2: 30,
  });
  const summary = await new PhotographyWorkspaceRepository(db).eyeSummaries([asset.id]);
  expect(summary.get(asset.id)?.faces[0].box).toEqual({
    x: 0.8,
    y: 0,
    width: expect.closeTo(0.2),
    height: expect.closeTo(0.3),
  });
});

it('reads how far a client gallery has got from its publication, orders, downloads and rounds (FL-2116)', async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const sut = new PhotographyWorkspaceRepository(db);
  const workflows = new PhotographyWorkflowRepository(db);
  const [first, second] = [newUuid(), newUuid()];
  const order = (id: string, status: string, captureIds: string[]) => ({
    id,
    status,
    captureIds,
    recipientId: 'jamie',
    createdAt: '2026-12-02T10:00:00.000Z',
  });
  const delivered = (orderId: string, reference: string) => ({ orderId, reference, action: 'delivered' });
  const round = (createdAt: string, recipientId = 'jamie') => ({ id: newUuid(), recipientId, createdAt });
  const published = { photos: [] };
  const progress = async (value: object) => {
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    const id = newUuid();
    const empty = { rounds: [], orders: [], receipts: [], sessions: [], recipients: [], ...value };
    await workflows.mutate(id, user.id, album.id, null, empty as unknown as PhotographyWorkflow, () => {});
    expect(await sut.galleryProgress(other.id)).toEqual(new Map());
    return (await sut.galleryProgress(user.id)).get(id);
  };

  expect(await progress({ published: null })).toEqual({ published: false, delivered: false });
  expect(await progress({ published })).toEqual({ published: true, delivered: false });
  const orders = [order('a', 'settled', [first, second]), order('b', 'cancelled', [first])];
  // one of two downloaded; the second one's only receipt belongs to the cancelled order
  expect(await progress({ published, orders, receipts: [delivered('a', first), delivered('b', second)] })).toEqual({
    published: true,
    delivered: false,
  });
  const receipts = [delivered('a', first), delivered('a', `${second}:${newUuid()}`)];
  expect(await progress({ published, orders, receipts, rounds: [round('2026-12-01T10:00:00.000Z')] })).toEqual({
    published: true,
    delivered: true,
  });
  // another client's selections still wait for their own order, however old they are
  expect(await progress({ published, orders, receipts, rounds: [round('2026-12-01T10:00:00.000Z', 'sam')] })).toEqual({
    published: true,
    delivered: false,
  });
  // the client sent more selections after the order, or the studio quoted another one
  expect(await progress({ published, orders, receipts, rounds: [round('2026-12-03T10:00:00.000Z')] })).toEqual({
    published: true,
    delivered: false,
  });
  expect(await progress({ published, orders: [...orders, order('c', 'quoted', [first])], receipts })).toEqual({
    published: true,
    delivered: false,
  });
});
