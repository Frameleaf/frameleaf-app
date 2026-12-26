import { publicationTransaction } from 'src/queue/transaction.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { scriptedKysely } from 'test/scripted-kysely.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

describe('UserRepository.updateUsage', () => {
  const deltas = (queries: { sql: string; parameters: readonly unknown[] }[]) =>
    queries.filter(({ sql }) => sql.startsWith('update "user"')).map(({ parameters }) => parameters[0]);

  it('adds changes that arrive together into one write per owner', async () => {
    const { db, queries } = scriptedKysely();
    const sut = new UserRepository(db);

    await Promise.all([sut.updateUsage(owner, -5), sut.updateUsage(owner, -7), sut.updateUsage(other, 3)]);
    await sut.updateUsage(owner, 2);

    expect(deltas(queries).toSorted((a, b) => Number(a) - Number(b))).toEqual([-12, 2, 3]);
  });

  it('adds changes that arrive during a write into the next one', async () => {
    let late: Promise<void> | undefined;
    const { db, queries } = scriptedKysely(() => {
      late ??= Promise.all([sut.updateUsage(owner, 1), sut.updateUsage(owner, 2)]).then(() => {});
      return {};
    });
    const sut = new UserRepository(db);

    await sut.updateUsage(owner, 10);
    await late;

    expect(deltas(queries)).toEqual([10, 3]);
  });

  it('tries again after a lost lock wait, and reports any other failure to everyone waiting', async () => {
    const errors = [Object.assign(new Error('lock timeout'), { code: '55P03' })];
    const { db, queries } = scriptedKysely(() => {
      const error = errors.shift();
      if (error) throw error;
      return {};
    });
    const sut = new UserRepository(db);

    await sut.updateUsage(owner, 4);
    expect(deltas(queries)).toEqual([4, 4]);

    errors.push(Object.assign(new Error('gone'), { code: '57P01' }));
    const results = await Promise.allSettled([sut.updateUsage(owner, 1), sut.updateUsage(owner, 1)]);
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);

    await expect(sut.updateUsage(owner, 6)).resolves.toBeUndefined();
    expect(deltas(queries).at(-1)).toBe(6);
  });

  it('writes inside a publication transaction, never in the shared write', async () => {
    const { db, queries } = scriptedKysely();
    const sut = new UserRepository(db);

    await db
      .transaction()
      .execute((tx) =>
        publicationTransaction.run(tx, () => Promise.all([sut.updateUsage(owner, 1), sut.updateUsage(owner, 2)])),
      );

    expect(deltas(queries)).toEqual([1, 2]);
    expect(queries.at(-1)?.sql).toBe('commit');
  });
});
