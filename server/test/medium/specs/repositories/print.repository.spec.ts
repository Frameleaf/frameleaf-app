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

describe(PrintRepository.name, () => {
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
    expect((await sut.getUnreportedFailedOrders()).map(({ id }) => id)).toEqual([owed]);
  });
});
