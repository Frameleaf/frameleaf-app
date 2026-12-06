import { Kysely } from 'kysely';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/** FL-865: "Only people they already share with" lists partners, co-members, household and yourself. */
let db: Kysely<DB>;
beforeAll(async () => {
  db = await getKyselyDB();
});

const ids = (users: { id: string }[]) => users.map(({ id }) => id).toSorted();

it('lists exactly the people someone already shares with, and themselves', async () => {
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const sut = new UserRepository(db);

  const { user: me } = await ctx.newUser();
  const { user: theirPartner } = await ctx.newUser(); // shares their library with me
  const { user: myPartner } = await ctx.newUser(); // I share mine with them
  const { user: albumOwner } = await ctx.newUser(); // owns an album I am in
  const { user: coMember } = await ctx.newUser(); // also in that album
  const { user: household } = await ctx.newUser({ clusterGroupId: me.clusterGroupId });
  const { user: stranger } = await ctx.newUser();
  const { user: deletedAlbumMate } = await ctx.newUser(); // only in an album that was deleted
  const { user: deletedPartner } = await ctx.newUser({ deletedAt: new Date() });

  await ctx.newPartner({ sharedById: theirPartner.id, sharedWithId: me.id });
  await ctx.newPartner({ sharedById: me.id, sharedWithId: myPartner.id });
  await ctx.newPartner({ sharedById: deletedPartner.id, sharedWithId: me.id });

  const { album } = await ctx.newAlbum({ ownerId: albumOwner.id });
  await ctx.newAlbumUser({ albumId: album.id, userId: me.id });
  await ctx.newAlbumUser({ albumId: album.id, userId: coMember.id });

  const { album: gone } = await ctx.newAlbum({ ownerId: me.id, deletedAt: new Date() });
  await ctx.newAlbumUser({ albumId: gone.id, userId: deletedAlbumMate.id });

  // a stranger's own album with someone else in it shows me nothing
  const { album: theirs } = await ctx.newAlbum({ ownerId: stranger.id });
  await ctx.newAlbumUser({ albumId: theirs.id, userId: coMember.id });

  await expect(sut.getVisibleUsers(me.id).then(ids)).resolves.toEqual(
    ids([me, theirPartner, myPartner, albumOwner, coMember, household]),
  );
  // the stranger sees only the person they share an album with
  await expect(sut.getVisibleUsers(stranger.id).then(ids)).resolves.toEqual(ids([stranger, coMember]));
});
