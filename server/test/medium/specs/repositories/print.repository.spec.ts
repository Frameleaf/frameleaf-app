import { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type PrintOrderPatch, PrintRepository } from 'src/repositories/print.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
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
});
