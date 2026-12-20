import { Kysely } from 'kysely';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AuthAdminService } from 'src/services/auth-admin.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createHarness = (database?: Kysely<DB>) =>
  newMediumService(AuthAdminService, {
    database: database ?? sharedDb,
    real: [UserRepository],
    mock: [LoggingRepository],
  });

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(AuthAdminService.name, () => {
  describe('unlinkAll', () => {
    it('clears oauthId for an active user account', async () => {
      const { sut, ctx } = createHarness();
      const users = ctx.get(UserRepository);
      const { user: account } = await ctx.newUser({ oauthId: 'oauth-subject-active' });

      await expect(sut.unlinkAll(factory.auth())).resolves.toBeUndefined();
      await expect(users.get(account.id, { withDeleted: true })).resolves.toEqual(
        expect.objectContaining({ oauthId: null }),
      );
    });

    it('clears oauthId for a soft-deleted user account', async () => {
      const { sut, ctx } = createHarness();
      const users = ctx.get(UserRepository);
      const { user: removedAccount } = await ctx.newUser({
        oauthId: 'oauth-subject-deleted',
        deletedAt: new Date(),
      });

      await expect(sut.unlinkAll(factory.auth())).resolves.toBeUndefined();
      await expect(users.get(removedAccount.id, { withDeleted: true })).resolves.toEqual(
        expect.objectContaining({ oauthId: null }),
      );
    });

    it('clears oauthId across both active and soft-deleted accounts simultaneously', async () => {
      const { sut, ctx } = createHarness();
      const users = ctx.get(UserRepository);
      const { user: activeAccount } = await ctx.newUser({ oauthId: 'oauth-batch-1' });
      const { user: removedAccount } = await ctx.newUser({
        oauthId: 'oauth-batch-2',
        deletedAt: new Date(),
      });

      await expect(sut.unlinkAll(factory.auth())).resolves.toBeUndefined();

      for (const accountId of [activeAccount.id, removedAccount.id]) {
        await expect(users.get(accountId, { withDeleted: true })).resolves.toEqual(
          expect.objectContaining({ oauthId: null }),
        );
      }
    });
  });
});
