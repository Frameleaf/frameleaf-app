import { Kysely, sql } from 'kysely';
import { AlbumKind, AlbumUserRole, SharedLinkType, SharedSpaceEventType } from 'src/enum.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  await database?.destroy();
});

const setup = async (kind = AlbumKind.Album) => {
  const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
  const repository = ctx.get(AlbumUserRepository);
  const { user: owner } = await ctx.newUser();
  const members = await Promise.all([ctx.newUser(), ctx.newUser(), ctx.newUser()]).then((rows) =>
    rows.map(({ user }) => user.id),
  );
  const { album } = await ctx.newAlbum({ ownerId: owner.id, kind });
  const group = await repository.createUserGroup({ name: 'Family' });
  await repository.addUserGroupMembers(group.id, members);
  const roles = async () =>
    new Map(
      (
        await database.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', album.id).execute()
      ).map(({ userId, role }) => [userId, role]),
    );
  const invited = async () =>
    (await database.selectFrom('shared_space_invite').select('userId').where('albumId', '=', album.id).execute()).map(
      ({ userId }) => userId,
    );
  return { ctx, repository, owner, members, album, group, roles, invited };
};

/**
 * Holds a row lock in its own transaction until released. Resolves once the lock is actually held, with the holding
 * session's pid, so lock order in a test can be made deterministic.
 */
const holdLock = async (lock: (tx: Kysely<DB>) => Promise<unknown>) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const { promise: pid, resolve: acquired, reject: failed } = Promise.withResolvers<number>();
  const done = database.transaction().execute(async (tx) => {
    await lock(tx);
    const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
    acquired(rows[0].pid);
    await released;
  });
  // a lock that fails to take rejects the wait for its pid instead of leaving the test hanging
  done.catch(failed);
  return { pid: await pid, release, done };
};

/** Waits until exactly this many sessions are queued behind the holder (directly, or behind another waiter). */
const waitForQueuedBehind = async (holderPid: number, count: number) => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { rows } = await sql<{ queued: number }>`
      with recursive queued(pid) as (
        select a.pid from pg_stat_activity a where ${holderPid}::int = any(pg_blocking_pids(a.pid))
        union
        select a.pid from pg_stat_activity a join queued q on q.pid = any(pg_blocking_pids(a.pid))
      )
      select count(*)::int as queued from queued
    `.execute(database);
    if (rows[0].queued === count) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`expected ${count} sessions queued behind ${holderPid}`);
};

describe('household groups (FL-777)', () => {
  it('gives every member access, and a member added later on the next reconcile', async () => {
    const { ctx, repository, owner, members, album, group, roles } = await setup();
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });

    const first = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(first.added.map(({ userId }) => userId).toSorted()).toEqual(members.toSorted());
    expect((await roles()).get(owner.id)).toBe(AlbumUserRole.Owner);
    for (const userId of members) {
      expect((await roles()).get(userId)).toBe(AlbumUserRole.Viewer);
    }

    const { user: fourth } = await ctx.newUser();
    await repository.addUserGroupMembers(group.id, [fourth.id]);
    const second = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(second).toEqual({ added: [{ userId: fourth.id, role: AlbumUserRole.Viewer }], removed: [], changed: [] });
    await expect(repository.reconcileGroupAccess(album.id, owner.id)).resolves.toEqual({
      added: [],
      removed: [],
      changed: [],
    });
  });

  it('keeps a direct share, and its role, when the person leaves the group', async () => {
    const { repository, owner, members, album, group, roles } = await setup();
    const [direct, other] = members;
    await repository.create({ albumId: album.id, userId: direct, role: AlbumUserRole.Viewer });
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Editor });
    await repository.reconcileGroupAccess(album.id, owner.id);
    expect((await roles()).get(direct)).toBe(AlbumUserRole.Viewer);

    await repository.removeUserGroupMembers(group.id, [direct, other]);
    const change = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(change.removed).toEqual([other]);
    expect((await roles()).get(direct)).toBe(AlbumUserRole.Viewer);
    expect((await roles()).has(other)).toBe(false);
  });

  it('removes only group-given access when the group is deleted, never the owner', async () => {
    const { repository, owner, members, album, group, roles } = await setup();
    await repository.create({ albumId: album.id, userId: members[0], role: AlbumUserRole.Editor });
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    await repository.reconcileGroupAccess(album.id, owner.id);

    // as the service does: each grant goes with its access, then the group
    const change = await repository.reconcileGroupAccess(album.id, owner.id, group.id);
    await expect(repository.deleteUserGroup(group.id)).resolves.toBe(true);
    expect(change.removed.toSorted()).toEqual(members.slice(1).toSorted());
    expect((await roles()).keys().toArray().toSorted()).toEqual([owner.id, members[0]].toSorted());
  });

  it('invites group members to a space instead of adding them, and does not invite again after a decline', async () => {
    const { repository, owner, members, album, group, roles, invited } = await setup(AlbumKind.Space);
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Editor });
    await repository.reconcileGroupAccess(album.id, owner.id);
    expect((await invited()).toSorted()).toEqual(members.toSorted());
    expect((await roles()).keys().toArray()).toEqual([owner.id]);

    await repository.acceptInvite({ albumId: album.id, userId: members[0] });
    await repository.deleteInvite({ albumId: album.id, userId: members[1] });
    await expect(repository.reconcileGroupAccess(album.id, owner.id)).resolves.toEqual({
      added: [],
      removed: [],
      changed: [],
    });
    expect((await roles()).get(members[0])).toBe(AlbumUserRole.Editor);
    // the person who declined is not listed as having come through the group
    const [listed] = await repository.getAlbumGroups(album.id);
    expect(listed.userIds.toSorted()).toEqual([members[0], members[2]].toSorted());

    // a viewer grant now: the accepted member's group-given role follows it
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    const downgrade = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(downgrade.changed).toEqual([{ userId: members[0], role: AlbumUserRole.Viewer }]);

    // the group stops covering them: the accepted member leaves, the pending invitation goes
    await repository.deleteGroupGrant(album.id, group.id);
    const change = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(change.removed).toEqual([members[0]]);
    expect(await invited()).toEqual([]);
  });

  it("takes away a former member's shared links and records the removal in the space's feed with it", async () => {
    const { repository, owner, members, album, group } = await setup(AlbumKind.Space);
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Editor });
    await repository.reconcileGroupAccess(album.id, owner.id);
    await repository.acceptInvite({ albumId: album.id, userId: members[0] });
    await database
      .insertInto('shared_link')
      .values({
        userId: members[0],
        albumId: album.id,
        key: Buffer.from(members[0]),
        type: SharedLinkType.Album,
        description: null,
        expiresAt: null,
        allowUpload: false,
        password: null,
        slug: null,
      })
      .execute();

    const change = await repository.reconcileGroupAccess(album.id, owner.id, group.id);

    expect(change.removed).toEqual([members[0]]);
    const links = await database.selectFrom('shared_link').select('id').where('albumId', '=', album.id).execute();
    expect(links).toEqual([]);
    const events = await database
      .selectFrom('shared_space_event')
      .select(['actorId', 'targetUserId'])
      .where('albumId', '=', album.id)
      .where('type', '=', SharedSpaceEventType.MemberRemoved)
      .execute();
    expect(events).toEqual([{ actorId: owner.id, targetUserId: members[0] }]);
  });

  it('gives editor when any granted group offers editor, and lists who came through each group', async () => {
    const { repository, owner, members, album, group } = await setup();
    const editors = await repository.createUserGroup({ name: 'Editors' });
    await repository.addUserGroupMembers(editors.id, [members[0]]);
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    await repository.upsertGroupGrant({ albumId: album.id, groupId: editors.id, role: AlbumUserRole.Editor });
    const change = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(change.added.find(({ userId }) => userId === members[0])?.role).toBe(AlbumUserRole.Editor);

    const groups = await repository.getAlbumGroups(album.id);
    expect(groups.map(({ name }) => name)).toEqual(['Editors', 'Family']);
    expect(groups[1].userIds.toSorted()).toEqual(members.toSorted());
  });

  it('lists the members who had the album before the group was given it with the group (FL-2315)', async () => {
    const { ctx, repository, owner, members, album, group } = await setup();
    await ctx.newAlbumUser({ albumId: album.id, userId: members[0], role: AlbumUserRole.Editor });
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    const change = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(change.added.map(({ userId }) => userId).toSorted()).toEqual(members.slice(1).toSorted());

    const [listed] = await repository.getAlbumGroups(album.id);
    // the direct share stays theirs: removing the group would not take it away
    expect(listed.userIds.toSorted()).toEqual(members.slice(1).toSorted());
    expect(listed.memberUserIds.toSorted()).toEqual(members.toSorted());
  });

  it('lists only the groups a person is in', async () => {
    const { repository, members, group } = await setup();
    const other = await repository.createUserGroup({ name: 'Grandparents' });
    expect((await repository.getUserGroups(members[0])).map(({ id }) => id)).toEqual([group.id]);
    expect((await repository.getUserGroups()).map(({ id }) => id)).toEqual(
      expect.arrayContaining([group.id, other.id]),
    );
  });

  it('turns group-given access direct, with the role asked for, and keeps it once the group stops covering them', async () => {
    const { repository, owner, album, group, members, roles } = await setup();
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    await repository.reconcileGroupAccess(album.id, owner.id);

    const added = await repository.shareDirectly({
      albumId: album.id,
      userId: members[0],
      role: AlbumUserRole.Editor,
      invitedById: owner.id,
      space: false,
    });
    expect(added.result).toBe('changed');
    expect((await roles()).get(members[0])).toBe(AlbumUserRole.Editor);

    await repository.deleteGroupGrant(album.id, group.id);
    const change = await repository.reconcileGroupAccess(album.id, owner.id);
    expect(change.removed).not.toContain(members[0]);
    expect((await roles()).get(members[0])).toBe(AlbumUserRole.Editor);
  });

  it('re-creates a direct share when the group took its access away first', async () => {
    const { repository, owner, album, group, members, roles } = await setup();
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    await repository.reconcileGroupAccess(album.id, owner.id);

    // the grant goes (with its access) before the direct share's transaction runs
    const change = await repository.reconcileGroupAccess(album.id, owner.id, group.id);
    expect(change.removed).toContain(members[0]);
    const added = await repository.shareDirectly({
      albumId: album.id,
      userId: members[0],
      role: AlbumUserRole.Editor,
      invitedById: owner.id,
      space: false,
    });
    expect(added.result).toBe('added');
    expect((await roles()).get(members[0])).toBe(AlbumUserRole.Editor);
    await expect(repository.getGroupGrants({ albumIds: [album.id] })).resolves.toEqual([]);
    expect((await roles()).get(owner.id)).toBe(AlbumUserRole.Owner);
  });

  it.each([AlbumKind.Space, AlbumKind.Album])(
    'keeps a direct share (%s) whichever of a concurrent group removal and direct share takes the lock first',
    async (kind) => {
      const space = kind === AlbumKind.Space;
      for (const shareFirst of [true, false]) {
        const { repository, owner, album, group, members, invited, roles } = await setup(kind);
        await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
        await repository.reconcileGroupAccess(album.id, owner.id);
        expect(space ? await invited() : (await roles()).keys().toArray()).toContain(members[0]);

        const share = () =>
          repository.shareDirectly({
            albumId: album.id,
            userId: members[0],
            role: AlbumUserRole.Editor,
            invitedById: owner.id,
            space,
          });
        const remove = () => repository.reconcileGroupAccess(album.id, owner.id, group.id);
        const [first, second] = shareFirst ? [share, remove] : [remove, share];

        // hold the album lock, queue one operation behind it, then the other: the lock goes to them in that order
        const holder = await holdLock((tx) =>
          tx.selectFrom('album').select('id').where('id', '=', album.id).forUpdate().execute(),
        );
        const runs: Promise<unknown>[] = [];
        try {
          runs.push(first());
          await waitForQueuedBehind(holder.pid, 1);
          runs.push(second());
          await waitForQueuedBehind(holder.pid, 2);
        } finally {
          holder.release();
        }
        await Promise.all([holder.done, ...runs]);

        if (space) {
          expect(await invited()).toEqual([members[0]]);
          const invite = await repository.getInvite({ albumId: album.id, userId: members[0] });
          expect(invite?.role).toBe(AlbumUserRole.Editor);
        } else {
          expect(await invited()).toEqual([]);
          expect(await roles()).toEqual(
            new Map([
              [owner.id, AlbumUserRole.Owner],
              [members[0], AlbumUserRole.Editor],
            ]),
          );
        }
        await expect(repository.getGroupSourcedUserIds(album.id)).resolves.toEqual([]);
      }
    },
  );

  it('deletes a group only once nothing is shared with it', async () => {
    const { repository, owner, album, group, roles } = await setup();
    await repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
    await repository.reconcileGroupAccess(album.id, owner.id);

    await expect(repository.deleteUserGroup(group.id)).resolves.toBe(false);
    await expect(repository.getUserGroup(group.id)).resolves.toBeDefined();

    await repository.reconcileGroupAccess(album.id, owner.id, group.id);
    await expect(repository.deleteUserGroup(group.id)).resolves.toBe(true);
    expect((await roles()).keys().toArray()).toEqual([owner.id]);
  });

  it('never drops a grant added while the group is being deleted, whichever takes the group lock first', async () => {
    for (const grantFirst of [true, false]) {
      const { repository, album, group } = await setup();
      const grant = () =>
        repository.upsertGroupGrant({ albumId: album.id, groupId: group.id, role: AlbumUserRole.Viewer });
      const remove = () => repository.deleteUserGroup(group.id);

      const holder = await holdLock((tx) =>
        sql`select id from user_group where id = ${group.id} for update`.execute(tx),
      );
      const runs: Promise<unknown>[] = [];
      try {
        runs.push(grantFirst ? grant() : remove());
        await waitForQueuedBehind(holder.pid, 1);
        runs.push(
          grantFirst
            ? remove()
            : grant()
                .then(() => 'granted')
                .catch(() => 'refused'),
        );
        await waitForQueuedBehind(holder.pid, 2);
      } finally {
        holder.release();
      }
      await holder.done;
      const [firstResult, secondResult] = await Promise.all(runs);

      if (grantFirst) {
        // the grant committed first, so the delete sees it and refuses: the service reconciles it, then retries
        expect(secondResult).toBe(false);
        await expect(repository.getUserGroup(group.id)).resolves.toBeDefined();
        await expect(repository.getGroupGrants({ groupIds: [group.id] })).resolves.toHaveLength(1);
      } else {
        // the group went first, so the grant finds no group and is refused rather than dropped by the cascade
        expect(firstResult).toBe(true);
        expect(secondResult).toBe('refused');
        await expect(repository.getGroupGrants({ albumIds: [album.id] })).resolves.toEqual([]);
      }
    }
  });

  it('finishes a group delete that stopped part way, keeping the owner and direct shares', async () => {
    const { ctx, repository, owner, members, album, group } = await setup();
    const { album: second } = await ctx.newAlbum({ ownerId: owner.id });
    const albums = [album.id, second.id];
    for (const albumId of albums) {
      await repository.create({ albumId, userId: members[0], role: AlbumUserRole.Editor });
      await repository.upsertGroupGrant({ albumId, groupId: group.id, role: AlbumUserRole.Viewer });
      await repository.reconcileGroupAccess(albumId, owner.id);
    }

    // the first album's grant went with its access, then the process stopped before the second
    await repository.reconcileGroupAccess(albums[0], owner.id, group.id);
    await expect(repository.deleteUserGroup(group.id)).resolves.toBe(false);

    // the retry finds the grant that is left and finishes
    const left = await repository.getGroupGrants({ groupIds: [group.id] });
    expect(left.map(({ albumId }) => albumId)).toEqual([albums[1]]);
    await repository.reconcileGroupAccess(albums[1], owner.id, group.id);
    await expect(repository.deleteUserGroup(group.id)).resolves.toBe(true);

    for (const albumId of albums) {
      const access = new Map(
        (
          await database.selectFrom('album_user').select(['userId', 'role']).where('albumId', '=', albumId).execute()
        ).map(({ userId, role }) => [userId, role]),
      );
      expect(access).toEqual(
        new Map([
          [owner.id, AlbumUserRole.Owner],
          [members[0], AlbumUserRole.Editor],
        ]),
      );
    }
  });
});
