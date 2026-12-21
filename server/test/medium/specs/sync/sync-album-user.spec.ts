import { Kysely } from 'kysely';
import { AlbumUserRole, SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { getKyselyDB, wait } from 'test/utils.js';

const REQUEST_TYPES = [SyncRequestType.AlbumUsersV1];

let sharedDb: Kysely<DB>;

const createMembershipHarness = async (database: Kysely<DB> = sharedDb) => {
  const sync = new SyncTestContext(database);
  const account = await sync.newSyncAuthUser();
  return { ...account, sync };
};

const completeFrame = () => expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 });

const membershipFrame = (type: SyncEntityType, partialData: Record<string, unknown>) => ({
  ack: expect.any(String),
  data: expect.objectContaining(partialData),
  type,
});

const expectUnorderedMemberships = (
  frames: Array<Record<string, unknown>>,
  expectedRecords: Array<Record<string, unknown>>,
) => {
  expect(frames).toHaveLength(expectedRecords.length + 1);
  expect(frames.at(-1)).toEqual(completeFrame());
  expect(frames.slice(0, -1)).toEqual(expect.arrayContaining(expectedRecords));
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe('AlbumUsersV1 sync stream', () => {
  it('emits owner and collaborator membership payloads with expected properties', async () => {
    const { auth, sync } = await createMembershipHarness();
    const { album } = await sync.newAlbum({ ownerId: auth.user.id });
    const { user: collaborator } = await sync.newUser();
    const { albumUser } = await sync.newAlbumUser({
      albumId: album.id,
      userId: collaborator.id,
      role: AlbumUserRole.Editor,
    });

    const frames = await sync.syncStream(auth, REQUEST_TYPES);
    expectUnorderedMemberships(frames, [
      membershipFrame(SyncEntityType.AlbumUserV1, { albumId: album.id, role: AlbumUserRole.Owner }),
      membershipFrame(SyncEntityType.AlbumUserV1, {
        albumId: albumUser.albumId,
        role: albumUser.role,
        userId: albumUser.userId,
      }),
    ]);
  });

  describe('as album owner', () => {
    it('syncs a newly added collaborator and settles after acknowledgment', async () => {
      const { auth, sync } = await createMembershipHarness();
      const { user: collaborator } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: auth.user.id });
      const { albumUser } = await sync.newAlbumUser({
        albumId: album.id,
        userId: collaborator.id,
        role: AlbumUserRole.Editor,
      });

      const frames = await sync.syncStream(auth, REQUEST_TYPES);
      expectUnorderedMemberships(frames, [
        membershipFrame(SyncEntityType.AlbumUserV1, { albumId: album.id, role: AlbumUserRole.Owner }),
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: albumUser.albumId,
          role: albumUser.role,
          userId: albumUser.userId,
        }),
      ]);

      await sync.syncAckAll(auth, frames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });

    it('emits an updated membership frame when a collaborator role changes', async () => {
      const { auth, sync } = await createMembershipHarness();
      const membershipRepo = sync.get(AlbumUserRepository);
      const { user: collaborator } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: auth.user.id });
      const { albumUser } = await sync.newAlbumUser({
        albumId: album.id,
        userId: collaborator.id,
        role: AlbumUserRole.Editor,
      });

      const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
      await sync.syncAckAll(auth, initialFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);

      await membershipRepo.update({ albumId: album.id, userId: collaborator.id }, { role: AlbumUserRole.Viewer });

      const updateFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(updateFrames).toEqual([
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: albumUser.albumId,
          role: AlbumUserRole.Viewer,
          userId: albumUser.userId,
        }),
        completeFrame(),
      ]);

      await sync.syncAckAll(auth, updateFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });

    it('emits a delete frame when a collaborator is removed from the album', async () => {
      const { auth, sync } = await createMembershipHarness();
      const membershipRepo = sync.get(AlbumUserRepository);
      const { user: collaborator } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: auth.user.id });
      const { albumUser } = await sync.newAlbumUser({
        albumId: album.id,
        userId: collaborator.id,
        role: AlbumUserRole.Editor,
      });

      const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
      await sync.syncAckAll(auth, initialFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);

      await membershipRepo.delete({ albumId: album.id, userId: collaborator.id });

      const deleteFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(deleteFrames).toEqual([
        membershipFrame(SyncEntityType.AlbumUserDeleteV1, {
          albumId: albumUser.albumId,
          userId: albumUser.userId,
        }),
        completeFrame(),
      ]);

      await sync.syncAckAll(auth, deleteFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });
  });

  describe('as shared album member', () => {
    it('syncs owner and self membership when invited to another user album', async () => {
      const { auth, sync } = await createMembershipHarness();
      const { user: owner } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: owner.id });
      const { albumUser } = await sync.newAlbumUser({
        albumId: album.id,
        userId: auth.user.id,
        role: AlbumUserRole.Editor,
      });

      const frames = await sync.syncStream(auth, REQUEST_TYPES);
      expectUnorderedMemberships(frames, [
        membershipFrame(SyncEntityType.AlbumUserV1, { albumId: album.id, role: AlbumUserRole.Owner }),
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: albumUser.albumId,
          role: albumUser.role,
          userId: albumUser.userId,
        }),
      ]);

      await sync.syncAckAll(auth, frames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });

    it('emits an update frame when a fellow member role changes', async () => {
      const { auth, sync } = await createMembershipHarness();
      const membershipRepo = sync.get(AlbumUserRepository);
      const { user: owner } = await sync.newUser();
      const { user: fellowMember } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: owner.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });
      await sync.newAlbumUser({ albumId: album.id, userId: fellowMember.id, role: AlbumUserRole.Editor });

      const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(initialFrames).toEqual([
        expect.objectContaining({ type: SyncEntityType.AlbumUserV1 }),
        expect.objectContaining({ type: SyncEntityType.AlbumUserV1 }),
        expect.objectContaining({ type: SyncEntityType.AlbumUserV1 }),
        completeFrame(),
      ]);
      await sync.syncAckAll(auth, initialFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);

      await membershipRepo.update({ albumId: album.id, userId: fellowMember.id }, { role: AlbumUserRole.Viewer });

      const updateFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(updateFrames).toEqual([
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: album.id,
          role: AlbumUserRole.Viewer,
          userId: fellowMember.id,
        }),
        completeFrame(),
      ]);

      await sync.syncAckAll(auth, updateFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });

    it('emits a delete frame when a fellow member leaves or is removed', async () => {
      const { auth, sync } = await createMembershipHarness();
      const membershipRepo = sync.get(AlbumUserRepository);
      const { user: owner } = await sync.newUser();
      const { user: fellowMember } = await sync.newUser();
      const { album } = await sync.newAlbum({ ownerId: owner.id });
      await sync.newAlbumUser({ albumId: album.id, userId: auth.user.id, role: AlbumUserRole.Editor });
      await sync.newAlbumUser({ albumId: album.id, userId: fellowMember.id, role: AlbumUserRole.Editor });

      const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(initialFrames).toEqual([
        expect.objectContaining({ type: SyncEntityType.AlbumUserV1 }),
        expect.objectContaining({ type: SyncEntityType.AlbumUserV1 }),
        expect.objectContaining({ type: SyncEntityType.AlbumUserV1 }),
        completeFrame(),
      ]);
      await sync.syncAckAll(auth, initialFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);

      await membershipRepo.delete({ albumId: album.id, userId: fellowMember.id });

      const deleteFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(deleteFrames).toEqual([
        membershipFrame(SyncEntityType.AlbumUserDeleteV1, { albumId: album.id, userId: fellowMember.id }),
        completeFrame(),
      ]);

      await sync.syncAckAll(auth, deleteFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });

    it('backfills pre-checkpoint members and streams post-checkpoint members when granted album access', async () => {
      const { auth, sync } = await createMembershipHarness();
      const { user: owner } = await sync.newUser();
      const { user: priorMember } = await sync.newUser();
      const { user: subsequentMember } = await sync.newUser();
      const { album: backfillAlbum } = await sync.newAlbum({ ownerId: owner.id });
      const { album: initialAlbum } = await sync.newAlbum({ ownerId: owner.id });

      await sync.newAlbumUser({ albumId: backfillAlbum.id, userId: priorMember.id, role: AlbumUserRole.Editor });
      await wait(2);
      await sync.newAlbumUser({ albumId: initialAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });
      await wait(2);
      await sync.newAlbumUser({ albumId: backfillAlbum.id, userId: subsequentMember.id, role: AlbumUserRole.Editor });

      const initialFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expectUnorderedMemberships(initialFrames, [
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: initialAlbum.id,
          role: AlbumUserRole.Owner,
          userId: owner.id,
        }),
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: initialAlbum.id,
          role: AlbumUserRole.Editor,
          userId: auth.user.id,
        }),
      ]);
      await sync.syncAckAll(auth, initialFrames);

      await sync.newAlbumUser({ albumId: backfillAlbum.id, userId: auth.user.id, role: AlbumUserRole.Editor });

      const backfillFrames = await sync.syncStream(auth, REQUEST_TYPES);
      expect(backfillFrames).toEqual([
        membershipFrame(SyncEntityType.AlbumUserBackfillV1, {
          albumId: backfillAlbum.id,
          role: AlbumUserRole.Owner,
          userId: owner.id,
        }),
        membershipFrame(SyncEntityType.AlbumUserBackfillV1, {
          albumId: backfillAlbum.id,
          role: AlbumUserRole.Editor,
          userId: priorMember.id,
        }),
        {
          ack: expect.stringContaining(SyncEntityType.AlbumUserBackfillV1),
          data: {},
          type: SyncEntityType.SyncAckV1,
        },
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: backfillAlbum.id,
          role: AlbumUserRole.Editor,
          userId: subsequentMember.id,
        }),
        membershipFrame(SyncEntityType.AlbumUserV1, {
          albumId: backfillAlbum.id,
          role: AlbumUserRole.Editor,
          userId: auth.user.id,
        }),
        completeFrame(),
      ]);

      await sync.syncAckAll(auth, backfillFrames);
      await sync.assertSyncIsComplete(auth, REQUEST_TYPES);
    });
  });
});
