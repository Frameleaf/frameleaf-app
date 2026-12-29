import { Kysely, sql } from 'kysely';
import { AlbumKind, AlbumUserRole } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { ClusterGroupService } from 'src/services/cluster-group.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createHarness = (database?: Kysely<DB>) => {
  const harness = newMediumService(ClusterGroupService, {
    database: database ?? sharedDb,
    real: [AccessRepository, ClusterGroupRepository, PersonRepository, UserRepository],
    mock: [LoggingRepository, EventRepository],
  });
  harness.ctx.getMock(EventRepository).emit.mockResolvedValue();
  return harness;
};

type Harness = ReturnType<typeof createHarness>;
type TestCtx = Harness['ctx'];

const readUserClusterGroupId = async (ctx: TestCtx, userId: string) => {
  const row = await ctx.database
    .selectFrom('user')
    .select('user.clusterGroupId')
    .where('user.id', '=', userId)
    .executeTakeFirstOrThrow();
  return row.clusterGroupId;
};

const readPersonGroupClusterId = async (ctx: TestCtx, personGroupId: string) => {
  const row = await ctx.database
    .selectFrom('person_group')
    .select('person_group.clusterGroupId')
    .where('person_group.id', '=', personGroupId)
    .executeTakeFirstOrThrow();
  return row.clusterGroupId;
};

const listOwnedPeople = (ctx: TestCtx, ownerId: string) =>
  ctx.database.selectFrom('person').selectAll('person').where('person.ownerId', '=', ownerId).execute();

const inviteAndJoin = async (harness: Harness, inviter: { id: string; name?: string }, invitee: { id: string }) => {
  const groupId = await readUserClusterGroupId(harness.ctx, inviter.id);
  const { value: invite } = await harness.sut.createRequest(factory.auth({ user: inviter }), groupId, {
    userId: invitee.id,
  });
  await harness.sut.acceptRequest(factory.auth({ user: invitee }), invite.id);
  return groupId;
};

const withIsolatedHarness = async () => {
  const isolatedDb = await getKyselyDB();
  onTestFinished(() => isolatedDb.destroy());
  return createHarness(isolatedDb);
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(ClusterGroupService.name, () => {
  describe('createRequest', () => {
    it('creates an invitation for another user and emits a notification event', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const groupId = await readUserClusterGroupId(ctx, host.id);

      const { value: invitation } = await sut.createRequest(factory.auth({ user: host }), groupId, {
        userId: guest.id,
      });

      expect(invitation).toEqual(
        expect.objectContaining({
          clusterGroupId: groupId,
          userId: guest.id,
          createdAt: expect.any(Date),
        }),
      );
      expect(ctx.getMock(EventRepository).emit).toHaveBeenCalledWith('ClusterGroupRequest', {
        clusterGroupId: groupId,
        userId: guest.id,
        senderId: host.id,
        senderName: host.name,
      });
    });

    it('rejects invitations targeting a cluster group the caller does not belong to', async () => {
      const { sut, ctx } = createHarness();
      const { user: caller } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const strangerGroupId = await readUserClusterGroupId(ctx, stranger.id);

      await expect(
        sut.createRequest(factory.auth({ user: caller }), strangerGroupId, { userId: stranger.id }),
      ).rejects.toThrow('Not found or no clusterGroupRequest.create access');
    });

    it('returns the existing pending invitation when invited again', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const hostAuth = factory.auth({ user: host });
      const groupId = await readUserClusterGroupId(ctx, host.id);

      const firstAttempt = await sut.createRequest(hostAuth, groupId, { userId: guest.id });
      expect(firstAttempt.duplicate).toBe(false);

      const secondAttempt = await sut.createRequest(hostAuth, groupId, { userId: guest.id });
      expect(secondAttempt.duplicate).toBe(true);
      expect(secondAttempt.value).toEqual(firstAttempt.value);

      await expect(sut.getRequests(factory.auth({ user: guest }))).resolves.toEqual([firstAttempt.value]);
    });

    it('rejects invitations addressed to a non-existent user ID', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const groupId = await readUserClusterGroupId(ctx, host.id);

      await expect(
        sut.createRequest(factory.auth({ user: host }), groupId, { userId: factory.uuid() }),
      ).rejects.toThrow('User not found');
    });
  });

  describe('getRequests', () => {
    it('returns only invitations addressed to the authenticated user', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: target } = await ctx.newUser();
      const { user: bystander } = await ctx.newUser();
      const hostAuth = factory.auth({ user: host });
      const groupId = await readUserClusterGroupId(ctx, host.id);

      const { value: targetInvite } = await sut.createRequest(hostAuth, groupId, { userId: target.id });
      await sut.createRequest(hostAuth, groupId, { userId: bystander.id });

      await expect(sut.getRequests(factory.auth({ user: target }))).resolves.toEqual([targetInvite]);
    });
  });

  describe('getRequestsForGroup', () => {
    it('lists outgoing invitations for members and blocks outsiders', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const hostAuth = factory.auth({ user: host });
      const groupId = await readUserClusterGroupId(ctx, host.id);

      const { value: invite } = await sut.createRequest(hostAuth, groupId, { userId: guest.id });

      await expect(sut.getRequestsForGroup(hostAuth, groupId)).resolves.toEqual([invite]);
      await expect(sut.getRequestsForGroup(factory.auth({ user: outsider }), groupId)).rejects.toThrow(
        'Not found or no clusterGroup.read access',
      );
    });
  });

  describe('getUsers', () => {
    it('returns group members to participants and denies non-members', async () => {
      const harness = createHarness();
      const { sut, ctx } = harness;
      const { user: host } = await ctx.newUser();
      const { user: member } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const groupId = await inviteAndJoin(harness, host, member);

      const members = await sut.getUsers(factory.auth({ user: host }), groupId);
      const memberIds = members.map((u) => u.id);

      expect(memberIds).toEqual(expect.arrayContaining([host.id, member.id]));
      expect(memberIds).not.toContain(outsider.id);
      await expect(sut.getUsers(factory.auth({ user: outsider }), groupId)).rejects.toThrow(
        'Not found or no clusterGroup.read access',
      );
    });

    it('grants member list visibility once a user receives a pending invitation', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const guestAuth = factory.auth({ user: guest });
      const groupId = await readUserClusterGroupId(ctx, host.id);

      await expect(sut.getUsers(guestAuth, groupId)).rejects.toThrow('Not found or no clusterGroup.read access');

      await sut.createRequest(factory.auth({ user: host }), groupId, { userId: guest.id });

      const visibleMembers = await sut.getUsers(guestAuth, groupId);
      expect(visibleMembers.map((u) => u.id)).toContain(host.id);
    });
  });

  describe('acceptRequest', () => {
    it('transfers the invitee into the cluster group and clears the pending invitation', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const groupId = await readUserClusterGroupId(ctx, host.id);

      const { value: invite } = await sut.createRequest(factory.auth({ user: host }), groupId, { userId: guest.id });
      await sut.acceptRequest(factory.auth({ user: guest }), invite.id);

      await expect(readUserClusterGroupId(ctx, guest.id)).resolves.toBe(groupId);
      await expect(sut.getRequests(factory.auth({ user: guest }))).resolves.toEqual([]);
    });

    it('rejects attempts to accept an invitation addressed to another user', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const { user: intruder } = await ctx.newUser();
      const groupId = await readUserClusterGroupId(ctx, host.id);
      const intruderGroupId = await readUserClusterGroupId(ctx, intruder.id);

      const { value: invite } = await sut.createRequest(factory.auth({ user: host }), groupId, { userId: guest.id });

      await expect(sut.acceptRequest(factory.auth({ user: intruder }), invite.id)).rejects.toThrow(
        'Not found or no clusterGroupRequest.read access',
      );
      await expect(readUserClusterGroupId(ctx, intruder.id)).resolves.toBe(intruderGroupId);
    });
  });

  describe('leave', () => {
    it('assigns the departing member to a freshly created cluster group', async () => {
      const harness = createHarness();
      const { sut, ctx } = harness;
      const { user: host } = await ctx.newUser();
      const { user: departing } = await ctx.newUser();
      const sharedGroupId = await inviteAndJoin(harness, host, departing);

      await sut.leave(factory.auth({ user: departing }), sharedGroupId);

      const reassignedGroupId = await readUserClusterGroupId(ctx, departing.id);
      expect(reassignedGroupId).not.toBe(sharedGroupId);
      await expect(
        ctx.database
          .selectFrom('cluster_group')
          .select('cluster_group.id')
          .where('cluster_group.id', '=', reassignedGroupId)
          .executeTakeFirst(),
      ).resolves.toBeDefined();
    });

    it('denies leaving a cluster group the user does not belong to', async () => {
      const { sut, ctx } = createHarness();
      const { user: caller } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const strangerGroupId = await readUserClusterGroupId(ctx, stranger.id);

      await expect(sut.leave(factory.auth({ user: caller }), strangerGroupId)).rejects.toThrow(
        'Not found or no clusterGroup.leave access',
      );
    });

    it('forbids the sole member of a cluster group from leaving', async () => {
      const { sut, ctx } = createHarness();
      const { user: soloMember } = await ctx.newUser();
      const soloGroupId = await readUserClusterGroupId(ctx, soloMember.id);

      await expect(sut.leave(factory.auth({ user: soloMember }), soloGroupId)).rejects.toThrow(
        'Cannot leave a cluster group without any other members',
      );
      await expect(readUserClusterGroupId(ctx, soloMember.id)).resolves.toBe(soloGroupId);
    });
  });

  describe('shared space independence', () => {
    it('leaves shared space memberships and pending invites unchanged when recognition group membership changes', async () => {
      const harness = createHarness();
      const { sut, ctx } = harness;
      const { user: spaceOwner } = await ctx.newUser();
      const { user: existingMember } = await ctx.newUser();
      const { user: pendingInvitee } = await ctx.newUser();
      const { album: space } = await ctx.newAlbum({ ownerId: spaceOwner.id, kind: AlbumKind.Space });

      await ctx.newAlbumUser({ albumId: space.id, userId: existingMember.id, role: AlbumUserRole.Viewer });
      await ctx.get(AlbumUserRepository).createInvite({
        albumId: space.id,
        userId: pendingInvitee.id,
        role: AlbumUserRole.Editor,
        invitedById: spaceOwner.id,
      });

      const snapshotSpaceMembers = () =>
        ctx.database
          .selectFrom('album_user')
          .select(['album_user.userId', 'album_user.role'])
          .where('album_user.albumId', '=', space.id)
          .orderBy('album_user.userId')
          .execute();
      const snapshotSpaceInvites = () =>
        ctx.database
          .selectFrom('shared_space_invite')
          .select(['shared_space_invite.userId', 'shared_space_invite.role'])
          .where('shared_space_invite.albumId', '=', space.id)
          .execute();

      const baseline = {
        members: await snapshotSpaceMembers(),
        invites: await snapshotSpaceInvites(),
      };

      const recognitionGroupId = await inviteAndJoin(harness, spaceOwner, existingMember);
      await inviteAndJoin(harness, spaceOwner, pendingInvitee);

      await expect(snapshotSpaceMembers()).resolves.toEqual(baseline.members);
      await expect(snapshotSpaceInvites()).resolves.toEqual(baseline.invites);

      await sut.leave(factory.auth({ user: existingMember }), recognitionGroupId);

      await expect(snapshotSpaceMembers()).resolves.toEqual(baseline.members);
      await expect(snapshotSpaceInvites()).resolves.toEqual(baseline.invites);
    });
  });

  describe('person group migration on join', () => {
    it('moves the joining user person groups into the target cluster group without altering group IDs or faces', async () => {
      const harness = await withIsolatedHarness();
      const { ctx } = harness;
      const people = ctx.get(PersonRepository);
      const { user: host } = await ctx.newUser();
      const { user: joiner } = await ctx.newUser();

      const { person } = await ctx.newPerson({ ownerId: joiner.id });
      const { asset } = await ctx.newAsset({ ownerId: joiner.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      const targetGroupId = await inviteAndJoin(harness, host, joiner);

      await expect(people.getByGroupId(person)).resolves.toEqual(
        expect.objectContaining({ personGroupId: person.personGroupId }),
      );
      await expect(readPersonGroupClusterId(ctx, person.personGroupId)).resolves.toBe(targetGroupId);
      await expect(
        ctx.database
          .selectFrom('asset_face')
          .select('asset_face.personGroupId')
          .where('asset_face.id', '=', assetFace.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ personGroupId: person.personGroupId });
      await expect(readUserClusterGroupId(ctx, joiner.id)).resolves.toBe(targetGroupId);
    });
  });

  describe('person group splitting on leave', () => {
    it('splits shared person groups in dependency order while moving exclusive groups intact', async () => {
      const harness = await withIsolatedHarness();
      const { sut, ctx } = harness;
      const people = ctx.get(PersonRepository);
      const { user: stayer } = await ctx.newUser();
      const { user: leaver } = await ctx.newUser();
      const sharedClusterId = await inviteAndJoin(harness, stayer, leaver);

      const { person: sharedPerson } = await ctx.newPerson({ ownerId: stayer.id });
      await ctx.newPerson({ ownerId: leaver.id, personGroupId: sharedPerson.personGroupId });
      const { person: leaverExclusive } = await ctx.newPerson({ ownerId: leaver.id });
      const { person: stayerExclusive } = await ctx.newPerson({ ownerId: stayer.id });

      const { asset: leaverAsset } = await ctx.newAsset({ ownerId: leaver.id });
      const { assetFace: leaverSharedFace } = await ctx.newAssetFace({
        assetId: leaverAsset.id,
        personGroupId: sharedPerson.personGroupId,
      });
      const { asset: stayerAsset } = await ctx.newAsset({ ownerId: stayer.id });
      const { assetFace: stayerSharedFace } = await ctx.newAssetFace({
        assetId: stayerAsset.id,
        personGroupId: sharedPerson.personGroupId,
      });

      // Instrument write ordering across person_group, person, and asset_face.
      await sql`CREATE TABLE test_cluster_write_order_log (id bigint GENERATED ALWAYS AS IDENTITY, kind text)`.execute(
        ctx.database,
      );
      await sql`CREATE FUNCTION test_cluster_write_order() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO test_cluster_write_order_log(kind) VALUES (TG_TABLE_NAME); RETURN NEW; END
      $$`.execute(ctx.database);

      for (const [tableName, triggerEvent] of [
        ['person_group', 'INSERT'],
        ['person', 'UPDATE'],
        ['asset_face', 'UPDATE'],
      ]) {
        await sql
          .raw(
            `CREATE TRIGGER test_cluster_write_order BEFORE ${triggerEvent} ON ${tableName} FOR EACH ROW EXECUTE FUNCTION test_cluster_write_order()`,
          )
          .execute(ctx.database);
      }

      await sut.leave(factory.auth({ user: leaver }), sharedClusterId);

      const {
        rows: [writeTrace],
      } = await sql<{
        kinds: string[];
      }>`SELECT array_agg(kind ORDER BY id) AS kinds FROM test_cluster_write_order_log`.execute(ctx.database);
      expect(writeTrace.kinds).toEqual(['person_group', 'person', 'asset_face']);

      const leaverNewClusterId = await readUserClusterGroupId(ctx, leaver.id);
      expect(leaverNewClusterId).not.toBe(sharedClusterId);

      const leaverPeople = await listOwnedPeople(ctx, leaver.id);
      const splitSharedPerson = leaverPeople.find((p) => p.personGroupId !== leaverExclusive.personGroupId);
      expect(splitSharedPerson).toBeDefined();
      expect(splitSharedPerson!.personGroupId).not.toBe(sharedPerson.personGroupId);

      await expect(people.getByGroupId(leaverExclusive)).resolves.toBeDefined();
      await expect(people.getByGroupId(sharedPerson)).resolves.toBeDefined();
      await expect(people.getByGroupId(stayerExclusive)).resolves.toBeDefined();

      const allPersonGroups = await ctx.database
        .selectFrom('person_group')
        .select(['person_group.id', 'person_group.clusterGroupId'])
        .execute();
      expect(allPersonGroups).toEqual(
        expect.arrayContaining([
          { id: sharedPerson.personGroupId, clusterGroupId: sharedClusterId },
          { id: stayerExclusive.personGroupId, clusterGroupId: sharedClusterId },
          { id: leaverExclusive.personGroupId, clusterGroupId: leaverNewClusterId },
          { id: splitSharedPerson!.personGroupId, clusterGroupId: leaverNewClusterId },
        ]),
      );

      const trackedFaces = await ctx.database
        .selectFrom('asset_face')
        .select(['asset_face.id', 'asset_face.personGroupId'])
        .where('asset_face.id', 'in', [stayerSharedFace.id, leaverSharedFace.id])
        .execute();
      expect(trackedFaces).toEqual(
        expect.arrayContaining([
          { id: stayerSharedFace.id, personGroupId: sharedPerson.personGroupId },
          { id: leaverSharedFace.id, personGroupId: splitSharedPerson!.personGroupId },
        ]),
      );
    });

    it('allocates distinct replacement person groups for every shared identity when leaving', async () => {
      const harness = await withIsolatedHarness();
      const { sut, ctx } = harness;
      const { user: stayer } = await ctx.newUser();
      const { user: leaver } = await ctx.newUser();
      const sharedClusterId = await inviteAndJoin(harness, stayer, leaver);

      const { person: sharedFirst } = await ctx.newPerson({ ownerId: stayer.id });
      const { person: sharedSecond } = await ctx.newPerson({ ownerId: stayer.id });
      await ctx.newPerson({ ownerId: leaver.id, personGroupId: sharedFirst.personGroupId, name: 'Alice' });
      await ctx.newPerson({ ownerId: leaver.id, personGroupId: sharedSecond.personGroupId, name: 'Bob' });

      const { asset } = await ctx.newAsset({ ownerId: leaver.id });
      const { assetFace: aliceFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: sharedFirst.personGroupId,
      });
      const { assetFace: bobFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: sharedSecond.personGroupId,
      });

      await sut.leave(factory.auth({ user: leaver }), sharedClusterId);

      const relocatedPeople = await listOwnedPeople(ctx, leaver.id);
      const relocatedGroupIds = relocatedPeople.map((p) => p.personGroupId);
      expect(relocatedGroupIds).toHaveLength(2);
      expect(relocatedGroupIds).not.toContain(sharedFirst.personGroupId);
      expect(relocatedGroupIds).not.toContain(sharedSecond.personGroupId);
      expect(new Set(relocatedGroupIds).size).toBe(2);

      const relocatedAlice = relocatedPeople.find((p) => p.name === 'Alice');
      const relocatedBob = relocatedPeople.find((p) => p.name === 'Bob');

      const faces = await ctx.database
        .selectFrom('asset_face')
        .select(['asset_face.id', 'asset_face.personGroupId'])
        .where('asset_face.id', 'in', [aliceFace.id, bobFace.id])
        .execute();
      expect(faces).toEqual(
        expect.arrayContaining([
          { id: aliceFace.id, personGroupId: relocatedAlice!.personGroupId },
          { id: bobFace.id, personGroupId: relocatedBob!.personGroupId },
        ]),
      );
    });
  });

  describe('deleteRequest', () => {
    it('allows the invited user to decline a pending request', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const hostGroupId = await readUserClusterGroupId(ctx, host.id);
      const guestGroupId = await readUserClusterGroupId(ctx, guest.id);

      const { value: invite } = await sut.createRequest(factory.auth({ user: host }), hostGroupId, {
        userId: guest.id,
      });
      await sut.deleteRequest(factory.auth({ user: guest }), invite.id);

      await expect(sut.getRequests(factory.auth({ user: guest }))).resolves.toEqual([]);
      await expect(readUserClusterGroupId(ctx, guest.id)).resolves.toBe(guestGroupId);
    });

    it('allows a member of the inviting group to revoke a pending request', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const hostGroupId = await readUserClusterGroupId(ctx, host.id);

      const { value: invite } = await sut.createRequest(factory.auth({ user: host }), hostGroupId, {
        userId: guest.id,
      });
      await sut.deleteRequest(factory.auth({ user: host }), invite.id);

      await expect(sut.getRequests(factory.auth({ user: guest }))).resolves.toEqual([]);
    });

    it('prevents an uninvolved user from deleting another user request', async () => {
      const { sut, ctx } = createHarness();
      const { user: host } = await ctx.newUser();
      const { user: guest } = await ctx.newUser();
      const { user: bystander } = await ctx.newUser();
      const hostGroupId = await readUserClusterGroupId(ctx, host.id);

      const { value: invite } = await sut.createRequest(factory.auth({ user: host }), hostGroupId, {
        userId: guest.id,
      });

      await expect(sut.deleteRequest(factory.auth({ user: bystander }), invite.id)).rejects.toThrow(
        'Not found or no clusterGroupRequest.delete access',
      );
      await expect(sut.getRequests(factory.auth({ user: guest }))).resolves.toEqual([invite]);
    });
  });

  describe('transaction atomicity and concurrent leave', () => {
    it('rolls back membership and person group changes on a late write failure so the invitation can be retried', async () => {
      const { sut, ctx } = createHarness();
      const { user: joiner } = await ctx.newUser();
      const { user: host } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: joiner.id });
      const groupRepo = ctx.get(ClusterGroupRepository);
      const invitation = await groupRepo.createRequest({ userId: joiner.id, clusterGroupId: host.clusterGroupId });
      const joinerAuth = factory.auth({ user: { id: joiner.id } });

      const injectedFailure = new Error('late membership write failed');
      const updateSpy = vi.spyOn(ctx.get(UserRepository), 'update').mockRejectedValueOnce(injectedFailure);
      try {
        await expect(sut.acceptRequest(joinerAuth, invitation!.id)).rejects.toBe(injectedFailure);
      } finally {
        updateSpy.mockRestore();
      }

      await expect(readUserClusterGroupId(ctx, joiner.id)).resolves.toBe(joiner.clusterGroupId);
      await expect(readPersonGroupClusterId(ctx, person.personGroupId)).resolves.toBe(joiner.clusterGroupId);
      await expect(groupRepo.getRequest(invitation!.id)).resolves.toBeDefined();

      await sut.acceptRequest(joinerAuth, invitation!.id);

      await expect(readUserClusterGroupId(ctx, joiner.id)).resolves.toBe(host.clusterGroupId);
      await expect(readPersonGroupClusterId(ctx, person.personGroupId)).resolves.toBe(host.clusterGroupId);
      await expect(groupRepo.getRequest(invitation!.id)).resolves.toBeUndefined();
    });

    it('permits only one of the final two members to depart during concurrent leave calls', async () => {
      const { sut, ctx } = createHarness();
      const { user: memberA } = await ctx.newUser();
      const { user: memberB } = await ctx.newUser({ clusterGroupId: memberA.clusterGroupId });

      const results = await Promise.allSettled([
        sut.leave(factory.auth({ user: { id: memberA.id } }), memberA.clusterGroupId),
        sut.leave(factory.auth({ user: { id: memberB.id } }), memberA.clusterGroupId),
      ]);

      expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((entry) => entry.status === 'rejected');
      expect(rejected?.reason.message).toContain('without any other members');

      const finalMemberships = await ctx.database
        .selectFrom('user')
        .select(['id', 'clusterGroupId'])
        .where('id', 'in', [memberA.id, memberB.id])
        .execute();
      expect(finalMemberships.filter((u) => u.clusterGroupId === memberA.clusterGroupId)).toHaveLength(1);
      expect(new Set(finalMemberships.map((u) => u.clusterGroupId)).size).toBe(2);
    });
  });
});
