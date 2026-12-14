import { Kysely } from 'kysely';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-790: usernames are unique ignoring case; email is optional and unique among the accounts that have one. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

const setup = () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  return { ctx, sut: new UserRepository(db) };
};

const unique = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 10)}`;

it('finds an account by its username ignoring case', async () => {
  const { ctx, sut } = setup();
  const username = unique('Grandma');
  const { user } = await ctx.newUser({ username });

  await expect(sut.getByUsername(username.toUpperCase())).resolves.toMatchObject({ id: user.id, username });
  await expect(sut.getByUsername(username.toLowerCase(), { withPassword: true })).resolves.toMatchObject({
    id: user.id,
  });
  await expect(sut.getByUsername(unique('nobody'))).resolves.toBeUndefined();
});

it('finds a Greek username that ends in a capital sigma, typed as it was saved', async () => {
  const { ctx, sut } = setup();
  const username = `${unique('x')}ΟΔΟΣ`;
  const { user } = await ctx.newUser({ username });

  await expect(sut.getByUsername(username)).resolves.toMatchObject({ id: user.id });
});

it('refuses a second account with the same username in another case', async () => {
  const { ctx } = setup();
  const username = unique('Kid');
  await ctx.newUser({ username });

  await expect(ctx.newUser({ username: username.toUpperCase() })).rejects.toThrow(/user_username_uq/);
});

it('lets many accounts have no email and still keeps email unique', async () => {
  const { ctx, sut } = setup();
  const { user: first } = await ctx.newUser({ username: unique('first') });
  const { user: second } = await ctx.newUser({ username: unique('second') });
  await sut.update(first.id, { email: null });
  await sut.update(second.id, { email: null });

  const { user: withEmail } = await ctx.newUser();
  await expect(ctx.newUser({ email: withEmail.email })).rejects.toThrow(/user_email_uq/);

  const rows = await db.selectFrom('user').select(['id', 'email']).where('id', 'in', [first.id, second.id]).execute();
  expect(rows.map(({ email }) => email)).toEqual([null, null]);
});

it('reads an account without email as an empty string, never null', async () => {
  const { ctx, sut } = setup();
  const { user } = await ctx.newUser({ username: unique('noemail') });
  await sut.update(user.id, { email: null });

  await expect(sut.get(user.id, {})).resolves.toMatchObject({ id: user.id, email: '' });
  const visible = await sut.getVisibleUsers(user.id);
  expect(visible.find(({ id }) => id === user.id)).toMatchObject({ email: '' });
});
