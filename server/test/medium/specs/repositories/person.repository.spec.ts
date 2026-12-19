import { Kysely, sql } from 'kysely';
import { AssetFileType, AssetVisibility, SourceType, UserMetadataKey } from 'src/enum.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { newEmbedding, newUuid } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

// Tests that assert over whole tables use their own database; destroy its pool when the test ends.
const isolatedDatabase = async () => {
  const db = await getKyselyDB();
  onTestFinished(() => db.destroy());
  return db;
};

const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(PersonRepository) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

afterAll(async () => {
  await defaultDatabase?.destroy();
});

describe(PersonRepository.name, () => {
  it('publishes found faces during a merge, and not while a folder is being left out (FL-2202)', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    // `exit`: a job of its own, not part of the merge's transaction
    const publishing = () =>
      publicationTransaction.exit(() =>
        ctx.database.transaction().execute(async (tx) => {
          await sql`SET LOCAL lock_timeout = '300ms'`.execute(tx);
          await new PersonRepository(tx).lockFaceFoldersShared(user.id);
        }),
      );
    await sut.withMergeWrite(async () => {
      await publishing();
      await sut.lockFaceFolders(user.id);
      await expect(publishing()).rejects.toThrow('lock timeout');
    }, user.id);
    // a partner's copy deletes and copies faces: it still excludes both
    await ctx.database.transaction().execute(async (tx) => {
      await new PersonRepository(tx).lockOwnerFaceWrites(user.id);
      await expect(publishing()).rejects.toThrow('lock timeout');
    });
  });

  it('updates only selected face visibilities atomically, with hidden IDs taking precedence', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { person } = await ctx.newPerson({ ownerId: user.id });
    const inputs = { assetId: asset.id, personGroupId: person.personGroupId };
    const { assetFace: visible } = await ctx.newAssetFace({ ...inputs, isVisible: false });
    const { assetFace: hidden } = await ctx.newAssetFace({ ...inputs, isVisible: true });
    const { assetFace: overlap } = await ctx.newAssetFace({ ...inputs, isVisible: true });
    const { assetFace: untouched } = await ctx.newAssetFace({ ...inputs, isVisible: true });

    await sut.updateVisibility([visible, overlap], [hidden, overlap]);

    const rows = await ctx.database
      .selectFrom('asset_face')
      .select(['id', 'isVisible'])
      .where('assetId', '=', asset.id)
      .execute();
    expect(Object.fromEntries(rows.map(({ id, isVisible }) => [id, isVisible]))).toEqual({
      [visible.id]: true,
      [hidden.id]: false,
      [overlap.id]: false,
      [untouched.id]: true,
    });
    await sut.updateVisibility([], [visible]);
    await sut.updateVisibility([hidden], []);
    expect(
      await ctx.database
        .selectFrom('asset_face')
        .select(['id', 'isVisible'])
        .where('id', 'in', [visible.id, hidden.id])
        .orderBy('id')
        .execute(),
    ).toEqual(
      [
        { id: visible.id, isVisible: false },
        { id: hidden.id, isVisible: true },
      ].toSorted((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it('returns only requested photo/person pairs and retains all live faces belonging to each pair', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { asset: first } = await ctx.newAsset({ ownerId: user.id });
    const { asset: second } = await ctx.newAsset({ ownerId: user.id });
    const { person: alice } = await ctx.newPerson({ ownerId: user.id });
    const { person: bob } = await ctx.newPerson({ ownerId: user.id });
    const { assetFace: firstAlice } = await ctx.newAssetFace({ assetId: first.id, personGroupId: alice.personGroupId });
    const { assetFace: anotherAlice } = await ctx.newAssetFace({
      assetId: first.id,
      personGroupId: alice.personGroupId,
    });
    const { assetFace: secondBob } = await ctx.newAssetFace({ assetId: second.id, personGroupId: bob.personGroupId });
    await ctx.newAssetFace({ assetId: first.id, personGroupId: bob.personGroupId });
    await ctx.newAssetFace({ assetId: second.id, personGroupId: alice.personGroupId });
    await ctx.newAssetFace({ assetId: first.id, personGroupId: alice.personGroupId, deletedAt: new Date() });

    const faces = await sut.getFacesByIds(
      [
        { assetId: first.id, personGroupId: alice.personGroupId },
        { assetId: second.id, personGroupId: bob.personGroupId },
      ],
      { viewingUserId: user.id },
    );
    expect(faces.map(({ id }) => id).toSorted()).toEqual([firstAlice.id, anotherAlice.id, secondBob.id].toSorted());
    expect(faces.every(({ person }) => person?.ownerId === user.id)).toBe(true);
  });

  it('splits a shared person group even when neither owner has faces', async () => {
    const { ctx, sut } = setup(await isolatedDatabase());
    const { user: remaining } = await ctx.newUser();
    const { user: moving } = await ctx.newUser();
    await ctx.database
      .updateTable('user')
      .set({ clusterGroupId: remaining.clusterGroupId })
      .where('id', '=', moving.id)
      .execute();
    const { person: shared } = await ctx.newPerson({ ownerId: remaining.id, name: 'Remaining' });
    await ctx.newPerson({ ownerId: moving.id, personGroupId: shared.personGroupId, name: 'Moving' });

    await sut.reassignCluster({ userId: moving.id, newClusterId: moving.clusterGroupId });

    const moved = await ctx.database
      .selectFrom('person')
      .innerJoin('person_group', 'person_group.id', 'person.personGroupId')
      .select(['person.name', 'person.personGroupId', 'person_group.clusterGroupId'])
      .where('person.ownerId', '=', moving.id)
      .executeTakeFirstOrThrow();
    expect(moved.name).toBe('Moving');
    expect(moved.personGroupId).not.toBe(shared.personGroupId);
    expect(moved.clusterGroupId).toBe(moving.clusterGroupId);
    await expect(
      sut.getByGroupId({ ownerId: remaining.id, personGroupId: shared.personGroupId }),
    ).resolves.toMatchObject({ name: 'Remaining' });
  });

  describe('createAll', () => {
    it('should create people in the groups they were given', async () => {
      const { ctx, sut } = setup();
      const [{ user: user1 }, { user: user2 }] = [await ctx.newUser(), await ctx.newUser()];

      const [group1, group2] = await sut.createGroups([
        { clusterGroupId: user1.clusterGroupId },
        { clusterGroupId: user1.clusterGroupId },
      ]);
      const group3 = await sut.createGroup(user2.id);

      const people = await sut.createAll([
        { ownerId: user1.id, name: 'Alice', personGroupId: group1.id },
        { ownerId: user1.id, name: 'Bob', personGroupId: group2.id },
        { ownerId: user2.id, name: 'Carol', personGroupId: group3.id },
      ]);

      expect(people.map(({ personGroupId }) => personGroupId)).toEqual([group1.id, group2.id, group3.id]);

      const groups = await ctx.database
        .selectFrom('person')
        .innerJoin('person_group', 'person_group.id', 'person.personGroupId')
        .innerJoin('user', 'user.id', 'person.ownerId')
        .select(['person.name', 'person_group.clusterGroupId', 'user.clusterGroupId as ownerClusterGroupId'])
        .where(
          'person.personGroupId',
          'in',
          people.map(({ personGroupId }) => personGroupId),
        )
        .execute();

      expect(groups).toHaveLength(3);
      for (const group of groups) {
        expect(group.clusterGroupId).toBe(group.ownerClusterGroupId);
      }
    });
  });

  describe('createGroup', () => {
    it('should create a group in the owner cluster group', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();

      const group = await sut.createGroup(user.id);

      const owner = await ctx.database
        .selectFrom('person_group')
        .innerJoin('user', 'user.clusterGroupId', 'person_group.clusterGroupId')
        .select('user.id')
        .where('person_group.id', '=', group.id)
        .executeTakeFirstOrThrow();

      expect(owner.id).toBe(user.id);
    });

    it('should put people created with the same group into that group', async () => {
      const { ctx, sut } = setup(await isolatedDatabase());
      const [{ user: user1 }, { user: user2 }] = [await ctx.newUser(), await ctx.newUser()];

      const group = await sut.createGroup(user1.id);
      const person1 = await sut.create({ ownerId: user1.id, name: 'Alice', personGroupId: group.id });
      const person2 = await sut.create({ ownerId: user2.id, name: 'Alice', personGroupId: group.id });

      expect(person1.personGroupId).toBe(group.id);
      expect(person2.personGroupId).toBe(group.id);

      const groups = await ctx.database.selectFrom('person_group').select('person_group.id').execute();
      expect(groups.map(({ id }) => id)).toEqual([group.id]);
    });
  });

  describe('getByGroupId', () => {
    it('should not return a person owned by another user', async () => {
      const { ctx, sut } = setup();
      const [{ user: user1 }, { user: user2 }] = [await ctx.newUser(), await ctx.newUser()];
      const group = await sut.createGroup(user1.id);

      const person1 = await sut.create({ ownerId: user1.id, name: 'Alice', personGroupId: group.id });
      const person2 = await ctx.database
        .insertInto('person')
        .values({ ownerId: user2.id, name: 'Alice', personGroupId: person1.personGroupId })
        .returningAll()
        .executeTakeFirstOrThrow();

      await expect(sut.getByGroupId({ ownerId: user1.id, personGroupId: person1.personGroupId })).resolves.toEqual(
        expect.objectContaining({ personGroupId: person1.personGroupId, ownerId: user1.id }),
      );
      await expect(sut.getByGroupId({ ownerId: user2.id, personGroupId: person1.personGroupId })).resolves.toEqual(
        expect.objectContaining({ personGroupId: person2.personGroupId, ownerId: user2.id }),
      );
    });

    it('should return nothing when the group belongs to another user', async () => {
      const { ctx, sut } = setup();
      const [{ user: user1 }, { user: user2 }] = [await ctx.newUser(), await ctx.newUser()];
      const group = await sut.createGroup(user1.id);

      const person = await sut.create({ ownerId: user1.id, name: 'Alice', personGroupId: group.id });

      await expect(
        sut.getByGroupId({ ownerId: user2.id, personGroupId: person.personGroupId }),
      ).resolves.toBeUndefined();
    });
  });

  describe('deleteEmptyGroups', () => {
    it('should delete groups that no longer have any people', async () => {
      const { ctx, sut } = setup(await isolatedDatabase());
      const { user } = await ctx.newUser();
      const [keptGroup, emptiedGroup] = await sut.createGroups([
        { clusterGroupId: user.clusterGroupId },
        { clusterGroupId: user.clusterGroupId },
      ]);

      const kept = await sut.create({ ownerId: user.id, name: 'Alice', personGroupId: keptGroup.id });
      const emptied = await sut.create({ ownerId: user.id, name: 'Bob', personGroupId: emptiedGroup.id });
      await ctx.database
        .deleteFrom('person')
        .where('person.ownerId', '=', emptied.ownerId)
        .where('person.personGroupId', '=', emptied.personGroupId)
        .execute();

      await expect(sut.deleteEmptyGroups()).resolves.toBe(1);

      const groups = await ctx.database.selectFrom('person_group').select('person_group.id').execute();
      expect(groups.map(({ id }) => id)).toEqual([kept.personGroupId]);
    });
  });

  describe('deleteOrphanedClusterGroups', () => {
    it('should delete cluster groups that no longer belong to a user, along with their people', async () => {
      const { ctx, sut } = setup(await isolatedDatabase());
      const [{ user: kept }, { user: removed }] = [await ctx.newUser(), await ctx.newUser()];
      const keptGroup = await sut.createGroup(kept.id);
      const removedGroup = await sut.createGroup(removed.id);

      const keptPerson = await sut.create({ ownerId: kept.id, name: 'Alice', personGroupId: keptGroup.id });
      await sut.create({ ownerId: removed.id, name: 'Bob', personGroupId: removedGroup.id });
      const { clusterGroupId } = await ctx.database
        .selectFrom('user')
        .select('user.clusterGroupId')
        .where('user.id', '=', kept.id)
        .executeTakeFirstOrThrow();
      await ctx.database.deleteFrom('user').where('user.id', '=', removed.id).execute();

      await expect(sut.deleteOrphanedClusterGroups()).resolves.toBe(1);

      const clusterGroups = await ctx.database.selectFrom('cluster_group').select('cluster_group.id').execute();
      expect(clusterGroups.map(({ id }) => id)).toEqual([clusterGroupId]);

      const groups = await ctx.database.selectFrom('person_group').select('person_group.id').execute();
      expect(groups.map(({ id }) => id)).toEqual([keptPerson.personGroupId]);
    });
  });

  describe('getDataForThumbnailGenerationJob', () => {
    it('makes the original featured-face source ineligible after reassignment', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { person: target } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      await sut.update({ ownerId: user.id, personGroupId: person.personGroupId, faceAssetId: assetFace.id });

      const source = { ownerId: user.id, personGroupId: person.personGroupId };
      await expect(sut.getDataForThumbnailGenerationJob(source)).resolves.toBeDefined();
      await expect(sut.reassignFace(assetFace.id, target.personGroupId)).resolves.toBe(1);
      await expect(sut.getDataForThumbnailGenerationJob(source)).resolves.toBeUndefined();
      await expect(sut.getDataForThumbnailGenerationJob(source, assetFace.id)).resolves.toBeUndefined();
      await expect(
        sut.getDataForThumbnailGenerationJob({ ownerId: user.id, personGroupId: target.personGroupId }, assetFace.id),
      ).resolves.toBeDefined();
    });

    it('should not return the edited preview path', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();

      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });

      const { assetFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        boundingBoxX1: 10,
        boundingBoxY1: 10,
        boundingBoxX2: 90,
        boundingBoxY2: 90,
      });

      // there's a circular dependency between assetFace and person, so we need to update the person after creating the assetFace
      await ctx.database
        .updateTable('person')
        .set({ faceAssetId: assetFace.id })
        .where('ownerId', '=', person.ownerId)
        .where('personGroupId', '=', person.personGroupId)
        .execute();

      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path: 'preview_edited.jpg',
        isEdited: true,
      });
      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path: 'preview_unedited.jpg',
        isEdited: false,
      });

      const result = await sut.getDataForThumbnailGenerationJob({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
      });

      expect(result).toEqual(
        expect.objectContaining({
          previewPath: 'preview_unedited.jpg',
        }),
      );
    });
  });

  describe('getForFeatureFaceUpdate', () => {
    it('should ignore soft deleted faces', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, deletedAt: new Date(), personGroupId: person.personGroupId });

      await expect(
        sut.getForFeatureFaceUpdate({ personGroupId: person.personGroupId, assetId: asset.id }),
      ).resolves.toEqual(undefined);
    });
  });

  describe('archived photos in People (FL-795)', () => {
    const includeArchived = async (db: Kysely<DB>, userId: string, value: boolean) => {
      const preferences = { people: { includeArchived: value } };
      await db
        .insertInto('user_metadata')
        .values({ userId, key: UserMetadataKey.Preferences, value: preferences } as never)
        .onConflict((oc) => oc.columns(['userId', 'key']).doUpdateSet({ value: preferences } as never))
        .execute();
    };

    /** A person in three timeline photos and two archived ones (enough to clear the default threshold either way). */
    const personWithArchive = async (ctx: ReturnType<typeof setup>['ctx']) => {
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: '' });
      const faces = [];
      for (const visibility of [
        AssetVisibility.Timeline,
        AssetVisibility.Timeline,
        AssetVisibility.Timeline,
        AssetVisibility.Archive,
        AssetVisibility.Archive,
      ]) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, visibility });
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
        faces.push({ asset, assetFace });
      }
      return { user, person, faces };
    };

    it('leaves archived photos out of counts by default, as before the option', async () => {
      const { ctx, sut } = setup();
      const { user, person } = await personWithArchive(ctx);

      await expect(sut.getStatistics(person.personGroupId, user.id)).resolves.toEqual({
        assets: 3,
        photos: 3,
        videos: 0,
      });
      const { items } = await sut.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([expect.objectContaining({ personGroupId: person.personGroupId, assetCount: 3 })]);
      await expect(sut.getNumberOfPeople(user.id)).resolves.toMatchObject({ total: 1 });
    });

    it('counts only people the list shows, never through another account’s photos (FL-1365)', async () => {
      const { ctx, sut } = setup();
      const { person } = await personWithArchive(ctx);
      const { user } = await ctx.newUser();
      // the same person group, but none of this account's own photos show them
      await ctx.newPerson({ ownerId: user.id, personGroupId: person.personGroupId, name: '' });
      await includeArchived(defaultDatabase, user.id, true);

      const { items } = await sut.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([]);
      await expect(sut.getNumberOfPeople(user.id)).resolves.toMatchObject({ total: 0 });
    });

    it('counts archived photos once the viewer includes them, and leaves them out again when turned off', async () => {
      const { ctx, sut } = setup();
      const { user, person } = await personWithArchive(ctx);

      await includeArchived(ctx.database, user.id, true);
      await expect(sut.getStatistics(person.personGroupId, user.id)).resolves.toMatchObject({ assets: 5 });
      const { items } = await sut.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([expect.objectContaining({ assetCount: 5 })]);

      await includeArchived(ctx.database, user.id, false);
      await expect(sut.getStatistics(person.personGroupId, user.id)).resolves.toMatchObject({ assets: 3 });
    });

    it('lets a person only in archived photos onto the People page only when included', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Jamie' });
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(sut.getAllForUser({ take: 10, skip: 0 }, user.id)).resolves.toMatchObject({ items: [] });
      await expect(sut.getByName(user.id, 'Jamie', { withHidden: false })).resolves.toEqual([]);

      await includeArchived(ctx.database, user.id, true);
      await expect(sut.getAllForUser({ take: 10, skip: 0 }, user.id)).resolves.toMatchObject({
        items: [expect.objectContaining({ personGroupId: person.personGroupId })],
      });
      await expect(sut.getByName(user.id, 'Jamie', { withHidden: false })).resolves.toEqual([
        expect.objectContaining({ personGroupId: person.personGroupId }),
      ]);
    });

    it("uses each viewer's own choice, not the photo owner's", async () => {
      const { ctx, sut } = setup();
      const { user, person } = await personWithArchive(ctx);
      const { user: partner } = await ctx.newUser();

      await includeArchived(ctx.database, partner.id, true);
      // the owner's choice (off) decides their own counts, whatever a partner chose
      await expect(sut.getStatistics(person.personGroupId, user.id)).resolves.toMatchObject({ assets: 3 });
    });

    it("never picks an archived photo as the featured face unless the person's owner includes archived photos", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(sut.getBestFace(person.personGroupId, user.id)).resolves.toBeUndefined();

      await includeArchived(ctx.database, user.id, true);
      await expect(sut.getBestFace(person.personGroupId, user.id)).resolves.toMatchObject({ id: assetFace.id });
    });

    describe('the best face for a main photo (FL-1383)', () => {
      // a 1000 x 1000 frame; `good` is upright, whole and large
      const frame = { imageWidth: 1000, imageHeight: 1000 };
      const good = { ...frame, boundingBoxX1: 400, boundingBoxY1: 300, boundingBoxX2: 550, boundingBoxY2: 500 };
      const sideways = { ...frame, boundingBoxX1: 300, boundingBoxY1: 400, boundingBoxX2: 640, boundingBoxY2: 600 };
      const cutOff = { ...frame, boundingBoxX1: 0, boundingBoxY1: 300, boundingBoxX2: 150, boundingBoxY2: 500 };
      const tiny = { ...frame, boundingBoxX1: 400, boundingBoxY1: 300, boundingBoxX2: 430, boundingBoxY2: 340 };
      const unit = (index: number, mix = 0) => {
        const vector = Array.from({ length: 512 }, () => 0);
        vector[index] = 1;
        vector[index + 1] = mix;
        return `[${vector}]`;
      };
      const seed = async () => {
        const { ctx, sut } = setup();
        const { user } = await ctx.newUser();
        const { person } = await ctx.newPerson({ ownerId: user.id });
        const face = async (box: object, embedding?: string) => {
          const { asset } = await ctx.newAsset({ ownerId: user.id });
          const { assetFace } = await ctx.newAssetFace({
            assetId: asset.id,
            personGroupId: person.personGroupId,
            ...box,
          });
          if (embedding) {
            await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
          }
          return assetFace;
        };
        return { ctx, sut, user, person, face };
      };

      it('prefers an upright, whole, large face over a sideways, cut off or tiny one', async () => {
        const { sut, user, person, face } = await seed();
        await face(sideways);
        await face(cutOff);
        await face(tiny);
        const best = await face(good);

        await expect(sut.getBestFace(person.personGroupId, user.id)).resolves.toEqual({ id: best.id, poor: false });
      });

      it('says so when the best face there is still fails the checks', async () => {
        const { sut, user, person, face } = await seed();
        const only = await face(sideways);

        await expect(sut.getBestFace(person.personGroupId, user.id)).resolves.toEqual({ id: only.id, poor: true });
      });

      it("picks the face closest to the person's typical look among the good ones", async () => {
        const { sut, user, person, face } = await seed();
        // four faces look alike; one (larger) looks like someone else
        const stranger = await face({ ...good, boundingBoxX2: 700, boundingBoxY2: 700 }, unit(100));
        await face(good, unit(0, 0.3));
        await face(good, unit(0, -0.3));
        await face(good, unit(0, 0.2));
        const typical = await face(good, unit(0));

        const best = await sut.getBestFace(person.personGroupId, user.id);
        expect(best?.id).toBe(typical.id);
        expect(best?.id).not.toBe(stranger.id);
      });

      it('lists the people whose main photo fails the checks, and whether the owner picked it', async () => {
        const { ctx, sut, user, person, face } = await seed();
        const featured = await face(sideways);
        await ctx.get(PersonRepository).update({
          ownerId: user.id,
          personGroupId: person.personGroupId,
          faceAssetId: featured.id,
          isFeaturedFaceManual: true,
        });
        const { person: fine } = await ctx.newPerson({ ownerId: user.id });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        const { assetFace: fineFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: fine.personGroupId,
          ...good,
        });
        await ctx.get(PersonRepository).update({
          ownerId: user.id,
          personGroupId: fine.personGroupId,
          faceAssetId: fineFace.id,
        });

        // a better face replaces an automatic main photo only while it is still the one that was read
        await expect(sut.replaceAutomaticFeaturedFace(fine, newUuid(), featured.id)).resolves.toBe(false);
        await expect(sut.replaceAutomaticFeaturedFace(person, featured.id, fineFace.id)).resolves.toBe(false);
        await expect(sut.replaceAutomaticFeaturedFace(fine, fineFace.id, featured.id)).resolves.toBe(true);
        await sut.update({ ownerId: user.id, personGroupId: fine.personGroupId, faceAssetId: fineFace.id });

        const poor = await sut.getPeopleWithPoorMainPhoto();
        expect(poor.filter(({ ownerId }) => ownerId === user.id)).toEqual([
          {
            ownerId: user.id,
            personGroupId: person.personGroupId,
            faceId: featured.id,
            manual: true,
            sideways: true,
          },
        ]);
      });
    });

    it('keeps a cleared person without a thumbnail when only archived faces are left, unless archived are included', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      // what createNewFeaturePhoto leaves when no face qualifies: no featured face, no thumbnail
      const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: null, thumbnailPath: '' });
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      // the next thumbnail scan does not bring the archived face back
      await expect(sut.selectionForThumbnails(false, user.id).execute()).resolves.toEqual([]);

      await includeArchived(ctx.database, user.id, true);
      await expect(sut.selectionForThumbnails(false, user.id).execute()).resolves.toEqual([
        expect.objectContaining({ data: expect.objectContaining({ selectionFaceId: assetFace.id }) }),
      ]);
    });

    it('keeps an archived featured face someone picked by hand when thumbnails are regenerated', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      await ctx.database
        .updateTable('person')
        .set({ faceAssetId: assetFace.id })
        .where('personGroupId', '=', person.personGroupId)
        .execute();

      await expect(sut.selectionForThumbnails(true, user.id).execute()).resolves.toEqual([
        expect.objectContaining({ data: expect.objectContaining({ selectionFaceId: assetFace.id }) }),
      ]);
    });
  });

  describe('getFeaturedAsset (FL-37)', () => {
    it('reads the photo of a face with what decides whether it may be shown', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(sut.getFeaturedAsset(assetFace.id, user.id)).resolves.toEqual({
        id: asset.id,
        visibility: AssetVisibility.Archive,
        deletedAt: null,
      });
      await expect(sut.getFeaturedAsset(newUuid(), user.id)).resolves.toBeUndefined();
    });

    // a person group spans a cluster's accounts, so the featured face can be on someone else's photo
    it("never names another account's photo", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: other.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(sut.getFeaturedAsset(assetFace.id, user.id)).resolves.toBeUndefined();
      await expect(sut.getFeaturedAsset(assetFace.id, other.id)).resolves.toMatchObject({ id: asset.id });
    });

    it('never names the photo of a soft-deleted or invisible face', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace: removed } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        deletedAt: new Date(),
      });
      const { assetFace: invisible } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        isVisible: false,
      });

      await expect(sut.getFeaturedAsset(removed.id, user.id)).resolves.toBeUndefined();
      await expect(sut.getFeaturedAsset(invisible.id, user.id)).resolves.toBeUndefined();
    });
  });

  describe('reassignFace', () => {
    it('should stamp correctedAt as a durable marker of the manual reassignment', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person: from } = await ctx.newPerson({ ownerId: user.id });
      const { person: to } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: from.personGroupId });

      await expect(sut.reassignFace(assetFace.id, to.personGroupId)).resolves.toBe(1);

      const row = await ctx.database
        .selectFrom('asset_face')
        .select(['personGroupId', 'correctedAt'])
        .where('id', '=', assetFace.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ personGroupId: to.personGroupId, correctedAt: expect.any(Date) });
    });
  });

  describe('face correction history (FL-57)', () => {
    it("anchors a decision to the face's photo, checksum and normalized box, and pages the owner's history", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person: from } = await ctx.newPerson({ ownerId: user.id, name: 'Before' });
      const { person: to } = await ctx.newPerson({ ownerId: user.id, name: 'After' });
      const faces = [];
      for (let index = 0; index < 3; index++) {
        const { assetFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: to.personGroupId,
          imageWidth: 200,
          imageHeight: 100,
          boundingBoxX1: 20 * index,
          boundingBoxY1: 10,
          boundingBoxX2: 20 * index + 40,
          boundingBoxY2: 50,
        });
        faces.push(assetFace);
      }

      for (const face of faces) {
        await sut.recordFaceCorrections([
          {
            ownerId: user.id,
            actorId: user.id,
            action: 'reassign',
            faceId: face.id,
            fromPersonId: from.personGroupId,
            toPersonId: to.personGroupId,
            fromPersonName: 'Before',
            toPersonName: 'After',
          },
        ]);
      }
      const [merge] = await sut.recordFaceCorrections([
        {
          ownerId: user.id,
          actorId: user.id,
          action: 'merge',
          fromPersonId: from.personGroupId,
          toPersonId: to.personGroupId,
        },
      ]);
      expect(merge).toEqual(expect.objectContaining({ faceId: null, assetId: null, boxX1: null }));

      const first = await sut.getFaceCorrections(user.id, to.personGroupId, { take: 2, skip: 0 });
      expect(first.hasNextPage).toBe(true);
      expect(first.items.map(({ action }) => action)).toEqual(['merge', 'reassign']);
      const second = await sut.getFaceCorrections(user.id, to.personGroupId, { take: 2, skip: 2 });
      expect(second.hasNextPage).toBe(false);
      const oldest = second.items.at(-1)!;
      expect(oldest).toEqual(
        expect.objectContaining({
          faceId: faces[0].id,
          assetId: asset.id,
          assetChecksum: asset.checksum,
          boxX1: 0,
          boxY1: 0.1,
          boxX2: 0.2,
          boxY2: 0.5,
          undoneAt: null,
        }),
      );

      // the history of the person the faces left includes them too; another owner sees none of it
      await expect(sut.getFaceCorrections(user.id, from.personGroupId, { take: 10 })).resolves.toEqual(
        expect.objectContaining({ items: expect.arrayContaining([expect.objectContaining({ id: oldest.id })]) }),
      );
      await expect(sut.getFaceCorrections(other.id, to.personGroupId, { take: 10 })).resolves.toEqual({
        items: [],
        hasNextPage: false,
      });
      await expect(sut.getFaceCorrection(other.id, oldest.id)).resolves.toBeUndefined();

      // undo writes the face at the revision it was checked at, together with the history entry
      const revisionOf = async (id: string) =>
        (await ctx.database.selectFrom('asset_face').select('updateId').where('id', '=', id).executeTakeFirstOrThrow())
          .updateId;
      const checked = await revisionOf(faces[0].id);
      // another view corrects the face first: the undo leaves it alone and nothing is marked undone
      await ctx.database.updateTable('asset_face').set({ boundingBoxX1: 1 }).where('id', '=', faces[0].id).execute();
      await expect(
        sut.undoFaceCorrection(oldest.id, { id: faces[0].id, expectedRevision: checked }, { personGroupId: null }),
      ).resolves.toBe('face-changed');
      await expect(sut.getFaceCorrection(user.id, oldest.id)).resolves.toEqual(
        expect.objectContaining({ undoneAt: null }),
      );
      await expect(
        ctx.database.selectFrom('asset_face').select('personGroupId').where('id', '=', faces[0].id).executeTakeFirst(),
      ).resolves.toEqual({ personGroupId: to.personGroupId });

      const current = await revisionOf(faces[0].id);
      await expect(
        sut.undoFaceCorrection(
          oldest.id,
          { id: faces[0].id, expectedRevision: current },
          { personGroupId: from.personGroupId },
        ),
      ).resolves.toBe('undone');
      await expect(
        ctx.database.selectFrom('asset_face').select('personGroupId').where('id', '=', faces[0].id).executeTakeFirst(),
      ).resolves.toEqual({ personGroupId: from.personGroupId });
      await expect(
        sut.undoFaceCorrection(
          oldest.id,
          { id: faces[0].id, expectedRevision: await revisionOf(faces[0].id) },
          { personGroupId: from.personGroupId },
        ),
      ).resolves.toBe('already-undone');
    });

    it('offers the decisions about a face that no longer exists, newest first, to the face that replaces it', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        imageWidth: 100,
        imageHeight: 100,
        boundingBoxX1: 10,
        boundingBoxY1: 10,
        boundingBoxX2: 30,
        boundingBoxY2: 30,
      });
      await sut.recordFaceCorrections([
        {
          ownerId: user.id,
          actorId: user.id,
          action: 'unassign',
          faceId: assetFace.id,
          fromPersonId: person.personGroupId,
        },
      ]);
      await sut.recordFaceCorrections([
        {
          ownerId: user.id,
          actorId: user.id,
          action: 'reassign',
          faceId: assetFace.id,
          toPersonId: person.personGroupId,
        },
      ]);
      await expect(sut.getOrphanedFaceCorrections(asset.id)).resolves.toEqual([]);

      await sut.deleteAssetFace(assetFace.id);
      const [latest] = await sut.getOrphanedFaceCorrections(asset.id);
      expect(latest).toEqual(expect.objectContaining({ action: 'reassign', faceId: assetFace.id }));

      const { assetFace: replacement } = await ctx.newAssetFace({ assetId: asset.id });
      await sut.reanchorFaceCorrections(assetFace.id, replacement.id);
      await expect(sut.getOrphanedFaceCorrections(asset.id)).resolves.toEqual([]);
      const { items } = await sut.getFaceCorrections(user.id, person.personGroupId, { take: 10 });
      expect(items.every(({ faceId }) => faceId === replacement.id)).toBe(true);
    });

    it('keeps faces with an explicit decision through a forced detection rebuild, unless the original changed', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: replaced } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace: plain } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      const { assetFace: corrected } = await ctx.newAssetFace({ assetId: asset.id });
      const { assetFace: removed } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      const { assetFace: stale } = await ctx.newAssetFace({ assetId: replaced.id });
      await sut.reassignFace(corrected.id, person.personGroupId);
      await sut.reassignFace(stale.id, person.personGroupId);
      await sut.softDeleteAssetFaces(removed.id);
      for (const faceId of [corrected.id, removed.id, stale.id]) {
        await sut.recordFaceCorrections([{ ownerId: user.id, actorId: user.id, action: 'reassign', faceId }]);
      }
      await ctx.database
        .updateTable('asset')
        .set({ checksum: Buffer.from('a replaced original') })
        .where('id', '=', replaced.id)
        .execute();

      await sut.deleteFaces({ sourceType: SourceType.MachineLearning });

      const left = await ctx.database
        .selectFrom('asset_face')
        .select('id')
        .where('assetId', 'in', [asset.id, replaced.id])
        .execute();
      expect(left.map(({ id }) => id).toSorted()).toEqual([corrected.id, removed.id].toSorted());
      expect(left.some(({ id }) => id === plain.id)).toBe(false);
    });

    it('keeps corrected and merged faces with their person through a forced recognition rebuild', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { person: merged } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace: plain } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      const { assetFace: corrected } = await ctx.newAssetFace({ assetId: asset.id });
      const { assetFace: fromMerge } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: merged.personGroupId,
      });
      await sut.reassignFace(corrected.id, person.personGroupId);
      await sut.reassignFaces({
        oldPersonGroupId: merged.personGroupId,
        newPersonGroupId: person.personGroupId,
        ownerId: user.id,
        corrected: true,
      });

      await sut.unassignFaces({ sourceType: SourceType.MachineLearning });

      const rows = await ctx.database
        .selectFrom('asset_face')
        .select(['id', 'personGroupId'])
        .where('assetId', '=', asset.id)
        .execute();
      const byId = new Map(rows.map(({ id, personGroupId }) => [id, personGroupId]));
      expect(byId.get(plain.id)).toBeNull();
      expect(byId.get(corrected.id)).toBe(person.personGroupId);
      expect(byId.get(fromMerge.id)).toBe(person.personGroupId);

      // recognition only takes a face that is still undecided
      await expect(
        sut.reassignFaces({ faceIds: [corrected.id], newPersonGroupId: merged.personGroupId, onlyUndecided: true }),
      ).resolves.toBe(0);
      await expect(
        sut.reassignFaces({ faceIds: [plain.id], newPersonGroupId: merged.personGroupId, onlyUndecided: true }),
      ).resolves.toBe(1);
    });

    it("shows only the viewer's own, visible, unlocked, untrashed media as evidence", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset: own } = await ctx.newAsset({ ownerId: user.id });
      const { asset: archived } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: trashed } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: foreign } = await ctx.newAsset({ ownerId: other.id });

      const visible = await sut.getVisibleEvidenceAssetIds(user.id, [
        own.id,
        archived.id,
        locked.id,
        trashed.id,
        foreign.id,
      ]);
      expect([...visible].toSorted()).toEqual([own.id, archived.id].toSorted());
    });

    it('picks the featured face as the reference face only when it may be shown', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: own } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace: lockedFace } = await ctx.newAssetFace({
        assetId: locked.id,
        personGroupId: person.personGroupId,
      });
      const { assetFace: ownFace } = await ctx.newAssetFace({ assetId: own.id, personGroupId: person.personGroupId });
      await sut.update({ ownerId: user.id, personGroupId: person.personGroupId, faceAssetId: lockedFace.id });

      await expect(sut.getReferenceFaces(user.id, [person.personGroupId])).resolves.toEqual([
        expect.objectContaining({ personGroupId: person.personGroupId, faceId: ownFace.id, assetId: own.id }),
      ]);
    });
  });

  describe('getMergeSuggestions', () => {
    // FL-1384: suggestions are read from stored pairs. These tests seed each person's featured face
    // only, so it joins its person first, then the pairs are worked out, then the read.
    const suggest = async (
      ctx: ReturnType<typeof setup>['ctx'],
      sut: PersonRepository,
      ownerId: string,
      options: { maxDistance: number; limit?: number },
    ) => {
      await sql`
        update asset_face set "personGroupId" = person."personGroupId"
        from person
        where person."faceAssetId" = asset_face.id and person."ownerId" = ${ownerId}::uuid
      `.execute(ctx.database);
      await sut.refreshMergeCandidates(ownerId, options.maxDistance);
      return sut.getMergeSuggestions(ownerId, options);
    };

    it('stands each person by the centre of their faces, not one face (FL-1384)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const unit = (weights: Record<number, number>) => {
        const vector = Array.from({ length: 512 }, () => 0);
        for (const [index, weight] of Object.entries(weights)) {
          vector[Number(index)] = weight;
        }
        return `[${vector}]`;
      };
      const newPerson = async (embeddings: string[]) => {
        const { person } = await ctx.newPerson({ ownerId: user.id });
        const faceIds: string[] = [];
        for (const embedding of embeddings) {
          const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
          await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
          faceIds.push(assetFace.id);
        }
        // the main photo is the first face, which looks least like the other group's
        await sut.update({ ownerId: user.id, personGroupId: person.personGroupId, faceAssetId: faceIds[0] });
        return person.personGroupId!;
      };
      // two groups of one person: their main photos are far apart (distance 1), their centres close
      const first = await newPerson([unit({ 0: 1 }), unit({ 0: 1, 1: 1 }), unit({ 1: 1 })]);
      const second = await newPerson([unit({ 2: 1 }), unit({ 0: 1, 1: 1 }), unit({ 0: 1, 1: 1 })]);
      const stranger = await newPerson([unit({ 9: 1 }), unit({ 9: 1, 10: 1 })]);
      const [a, b] = [first, second].toSorted();

      await expect(sut.refreshMergeCandidates(user.id, 0.5)).resolves.toBe(1);
      const suggestions = await sut.getMergeSuggestions(user.id, { maxDistance: 0.5 });
      expect(suggestions).toEqual([{ personId: a, suggestionId: b, distance: expect.any(Number) }]);
      expect(suggestions[0].distance).toBeLessThan(0.3);
      expect(suggestions.some((row) => [row.personId, row.suggestionId].includes(stranger))).toBe(false);

      // a second run replaces the pairs, and a stricter distance setting applies at once to the read
      await expect(sut.refreshMergeCandidates(user.id, 0.5)).resolves.toBe(1);
      await expect(sut.getMergeSuggestions(user.id, { maxDistance: 0.01 })).resolves.toEqual([]);
    });

    it('suggests two people of one name at once, until it is answered (FL-2127)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();
      const named = async (name: string, dto: { ownerId?: string; isHidden?: boolean } = {}) =>
        (await ctx.newPerson({ ownerId: user.id, name, ...dto })).person.personGroupId!;
      const [a, b] = [await named('Zoë'), await named(' zoe ')].toSorted();
      await named('Zoë', { isHidden: true });
      await named('Zoë', { ownerId: stranger.id });
      await named('');
      await named('');
      await named('Adam');

      const read = () => sut.getMergeSuggestions(user.id, { maxDistance: 0.5 });
      await expect(read()).resolves.toEqual([{ personId: a, suggestionId: b, distance: 0 }]);

      await sut.setMergeVerdict(user.id, a, b, 'different');
      await expect(read()).resolves.toEqual([]);
    });

    it('keeps places for alike faces when many people share a name, the newest name first (FL-2127)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const named = async (name: string) => (await ctx.newPerson({ ownerId: user.id, name })).person.personGroupId!;
      for (let index = 0; index < 4; index++) {
        await named('Baby');
      }
      const [personId, suggestionId] = [await named('Ann'), await named('Anna')].toSorted();
      await ctx.database
        .insertInto('person_merge_candidate')
        .values({ ownerId: user.id, personId, suggestionId, distance: 0.2 })
        .execute();
      const newest = await named('Baby');

      const found = await sut.getMergeSuggestions(user.id, { maxDistance: 0.5, limit: 4 });
      expect(found).toHaveLength(3);
      expect(found.at(-1)).toMatchObject({ personId, suggestionId });
      for (const pair of found.slice(0, 2)) {
        expect([pair.personId, pair.suggestionId]).toContain(newest);
      }
    });

    it('should not suggest a hidden person', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      // every feature face shares one embedding, so only the hidden filter can keep a pair out
      const embedding = newEmbedding();
      const newPersonWithFace = async (isHidden: boolean) => {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id, isHidden });
        return person.personGroupId!;
      };
      const hidden = await newPersonWithFace(true);
      const [a, b] = [await newPersonWithFace(false), await newPersonWithFace(false)].toSorted();

      const suggestions = await suggest(ctx, sut, user.id, { maxDistance: 0.5, limit: 20 });
      expect(suggestions.map(({ personId, suggestionId }) => `${personId}:${suggestionId}`)).toEqual([`${a}:${b}`]);
      expect(suggestions.some((row) => row.personId === hidden || row.suggestionId === hidden)).toBe(false);
    });

    it('should leave out pairs answered "different", and "later" ones for 30 days (FL-57)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const embedding = newEmbedding();
      const newPersonWithFace = async () => {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        return person.personGroupId!;
      };
      const [a, b, c] = [await newPersonWithFace(), await newPersonWithFace(), await newPersonWithFace()].toSorted();
      const pairsOf = async () =>
        (await suggest(ctx, sut, user.id, { maxDistance: 0.5, limit: 20 }))
          .map(({ personId, suggestionId }) => `${personId}:${suggestionId}`)
          .toSorted();

      await expect(pairsOf()).resolves.toEqual([`${a}:${b}`, `${a}:${c}`, `${b}:${c}`]);

      await expect(sut.setMergeVerdict(user.id, a, b, 'different')).resolves.toEqual(
        expect.objectContaining({ verdict: 'different' }),
      );
      await sut.setMergeVerdict(user.id, a, c, 'later');
      await expect(pairsOf()).resolves.toEqual([`${b}:${c}`]);

      await sql`
        UPDATE public.person_merge_verdict SET "createdAt" = now() - interval '31 days'
        WHERE "personId" = ${a}::uuid AND "suggestionId" = ${c}::uuid
      `.execute(ctx.database);
      await expect(pairsOf()).resolves.toEqual([`${a}:${c}`, `${b}:${c}`]);

      await expect(sut.deleteMergeVerdict(user.id, a, b)).resolves.toBe(true);
      await expect(sut.deleteMergeVerdict(user.id, a, b)).resolves.toBe(false);
      await expect(pairsOf()).resolves.toEqual([`${a}:${b}`, `${a}:${c}`, `${b}:${c}`]);
    });

    it('should drop verdicts naming a person the owner no longer has and no anchor face (FL-57)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const people = [];
      for (let index = 0; index < 3; index++) {
        const { person } = await ctx.newPerson({ ownerId: user.id });
        people.push(person.personGroupId!);
      }
      const [a, b, c] = people.toSorted();
      const { person: foreign } = await ctx.newPerson({ ownerId: other.id });
      const { person: foreign2 } = await ctx.newPerson({ ownerId: other.id });
      const [x, y] = [foreign.personGroupId!, foreign2.personGroupId!].toSorted();

      await sut.setMergeVerdict(user.id, a, b, 'different');
      await sut.setMergeVerdict(user.id, b, c, 'later');
      await sut.setMergeVerdict(other.id, x, y, 'different');
      await sut.delete([a], user.id);

      await expect(sut.reanchorMergeVerdicts(user.id)).resolves.toBe(1);
      const remaining = await sql<{ personId: string }>`
        SELECT "personId" FROM public.person_merge_verdict WHERE "ownerId" IN (${user.id}::uuid, ${other.id}::uuid)
        ORDER BY "personId"
      `.execute(ctx.database);
      expect(remaining.rows.map(({ personId }) => personId).toSorted()).toEqual([b, x].toSorted());

      await sut.deleteForkPeopleData(other.id);
      await expect(sut.reanchorMergeVerdicts(other.id)).resolves.toBe(0);
    });

    it('should keep an answer with its people when recognition rebuilds them, and drop it once they are merged (FL-57)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const newPersonWithFace = async () => {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        await sut.reassignFaces({ faceIds: [assetFace.id], newPersonGroupId: person.personGroupId! });
        return { personGroupId: person.personGroupId!, faceId: assetFace.id };
      };
      const [first, second] = [await newPersonWithFace(), await newPersonWithFace()].toSorted((l, r) =>
        l.personGroupId.localeCompare(r.personGroupId),
      );
      await sut.setMergeVerdict(user.id, first.personGroupId, second.personGroupId, 'different');
      await sut.setMergeVerdict(user.id, first.personGroupId, first.personGroupId, 'ignore');

      // a forced recognition run takes the faces off, deletes the empty people ...
      await sut.unassignFaces({ sourceType: SourceType.MachineLearning });
      await sut.delete([first.personGroupId, second.personGroupId], user.id);
      await expect(sut.reanchorMergeVerdicts(user.id)).resolves.toBe(0);
      const count = async () =>
        (
          await sql<{ count: number }>`
            SELECT count(*)::int AS count FROM public.person_merge_verdict WHERE "ownerId" = ${user.id}::uuid
          `.execute(ctx.database)
        ).rows[0].count;
      await expect(count()).resolves.toBe(2);

      // ... and clusters them into new people: the answers follow their anchor faces
      const rebuilt = async ({ faceId }: { faceId: string }) => {
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: faceId });
        await sut.reassignFaces({ faceIds: [faceId], newPersonGroupId: person.personGroupId! });
        return person.personGroupId!;
      };
      const [p, q] = [await rebuilt(first), await rebuilt(second)];
      await expect(sut.reanchorMergeVerdicts(user.id)).resolves.toBe(0);
      const rows = await sql<{ personId: string; suggestionId: string; verdict: string }>`
        SELECT "personId", "suggestionId", verdict FROM public.person_merge_verdict WHERE "ownerId" = ${user.id}::uuid
        ORDER BY verdict
      `.execute(ctx.database);
      expect(rows.rows).toEqual([
        { personId: [p, q].toSorted()[0], suggestionId: [p, q].toSorted()[1], verdict: 'different' },
        { personId: p, suggestionId: p, verdict: 'ignore' },
      ]);

      // once both anchors belong to one person the pair answer goes; "ignore" stays with the person
      await sut.reassignFaces({ oldPersonGroupId: q, newPersonGroupId: p, corrected: true });
      await sut.delete([q], user.id);
      await expect(sut.reanchorMergeVerdicts(user.id)).resolves.toBe(1);
      await expect(count()).resolves.toBe(1);
    });

    it('should never let "later" replace "different", and suggest nobody with an ignored person (FL-57)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const embedding = newEmbedding();
      const ids: string[] = [];
      for (let index = 0; index < 3; index++) {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        ids.push(person.personGroupId!);
      }
      const [a, b, c] = ids.toSorted();

      await sut.setMergeVerdict(user.id, a, b, 'different');
      await expect(sut.setMergeVerdict(user.id, a, b, 'later')).resolves.toEqual(
        expect.objectContaining({ verdict: 'different' }),
      );

      await sut.setMergeVerdict(user.id, c, c, 'ignore');
      await expect(suggest(ctx, sut, user.id, { maxDistance: 0.5 })).resolves.toEqual([]);
      await expect(sut.deleteMergeVerdict(user.id, c, c)).resolves.toBe(true);
      await expect(suggest(ctx, sut, user.id, { maxDistance: 0.5 })).resolves.toHaveLength(2);

      await expect(
        sql`INSERT INTO public.person_merge_verdict ("ownerId", "personId", "suggestionId", verdict)
            VALUES (${user.id}::uuid, ${a}::uuid, ${b}::uuid, 'ignore')`.execute(ctx.database),
      ).rejects.toThrow();
    });

    it("should not apply one owner's verdict to another owner's suggestions (FL-57)", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const embedding = newEmbedding();
      const ids: string[] = [];
      for (let index = 0; index < 2; index++) {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        ids.push(person.personGroupId!);
      }
      const [a, b] = ids.toSorted();

      await sut.setMergeVerdict(other.id, a, b, 'different');
      await expect(suggest(ctx, sut, user.id, { maxDistance: 0.5 })).resolves.toHaveLength(1);
    });
  });

  describe('person categories (FL-874)', () => {
    const defaults = [
      { name: 'Family', color: null },
      { name: 'Friends', color: null },
      { name: 'Work', color: null },
    ];

    it('makes the starting categories once per account, never again after they are deleted', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();

      await expect(
        Promise.all([sut.seedCategories(user.id, defaults), sut.seedCategories(user.id, defaults)]),
      ).resolves.toEqual(expect.arrayContaining([true, false]));
      const categories = await sut.getCategories(user.id);
      expect(categories.map(({ name, order }) => [name, order])).toEqual([
        ['Family', 0],
        ['Friends', 1],
        ['Work', 2],
      ]);
      await expect(sut.getCategories(other.id)).resolves.toEqual([]);

      for (const { id } of categories) {
        await expect(sut.deleteCategory(user.id, id)).resolves.toBe(true);
      }
      await expect(sut.seedCategories(user.id, defaults)).resolves.toBe(false);
      await expect(sut.getCategories(user.id)).resolves.toEqual([]);
    });

    it("appends, updates and deletes only the owner's own categories", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const first = await sut.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const second = await sut.createCategory({ ownerId: user.id, name: 'Climbing', color: '#00ff00' });
      expect([first.order, second.order]).toEqual([0, 1]);

      await expect(sut.updateCategory(other.id, first.id, { name: 'Mine' })).resolves.toBeUndefined();
      await expect(sut.deleteCategory(other.id, first.id)).resolves.toBe(false);
      await expect(sut.getOwnCategoryIds(other.id, [first.id])).resolves.toEqual([]);

      await expect(sut.updateCategory(user.id, first.id, { order: 5, color: '#123456' })).resolves.toMatchObject({
        name: 'Family',
        order: 5,
        color: '#123456',
      });
      await expect(sut.getCategories(user.id)).resolves.toEqual([
        expect.objectContaining({ id: second.id }),
        expect.objectContaining({ id: first.id }),
      ]);
    });

    it('replaces a person’s categories, lists them with the people, and deleting a category leaves the person', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Sam' });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      const family = await sut.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const work = await sut.createCategory({ ownerId: user.id, name: 'Work', color: null });
      const id = { ownerId: user.id, personGroupId: person.personGroupId };

      await sut.setPersonCategories(id, [family.id, work.id]);
      await expect(sut.getPersonCategoryIds(id)).resolves.toEqual([family.id, work.id].toSorted());
      await sut.setPersonCategories(id, [work.id]);
      await expect(sut.getPersonCategoryIds(id)).resolves.toEqual([work.id]);

      const { items } = await sut.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([expect.objectContaining({ personGroupId: person.personGroupId, categoryIds: [work.id] })]);

      await sut.deleteCategory(user.id, work.id);
      await expect(sut.getPersonCategoryIds(id)).resolves.toEqual([]);
      await expect(sut.getByGroupId(id)).resolves.toMatchObject({ name: 'Sam' });

      await sut.setPersonCategories(id, [family.id]);
      await sut.delete([person.personGroupId], user.id);
      await expect(sut.getCategories(user.id)).resolves.toEqual([expect.objectContaining({ id: family.id })]);
    });

    it("never puts a person in another account's category", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const foreign = await sut.createCategory({ ownerId: other.id, name: 'Family', color: null });

      await expect(
        sut.setPersonCategories({ ownerId: user.id, personGroupId: person.personGroupId }, [foreign.id]),
      ).rejects.toThrow();
    });

    it("copies the merged-away person's categories onto the person who stays", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { person: survivor } = await ctx.newPerson({ ownerId: user.id });
      const { person: removed } = await ctx.newPerson({ ownerId: user.id });
      const family = await sut.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const work = await sut.createCategory({ ownerId: user.id, name: 'Work', color: null });
      await sut.setPersonCategories({ ownerId: user.id, personGroupId: survivor.personGroupId }, [family.id]);
      await sut.setPersonCategories({ ownerId: user.id, personGroupId: removed.personGroupId }, [family.id, work.id]);

      await sut.copyCategoryMembers(user.id, removed.personGroupId, survivor.personGroupId);
      await expect(
        sut.getPersonCategoryIds({ ownerId: user.id, personGroupId: survivor.personGroupId }),
      ).resolves.toEqual([family.id, work.id].toSorted());
    });
  });

  // FL-864: date of passing; FL-941: private notes
  describe('person profile', () => {
    const personWithPhoto = async (ctx: ReturnType<typeof setup>['ctx'], ownerId: string, name: string) => {
      const { person } = await ctx.newPerson({ ownerId, name });
      const { asset } = await ctx.newAsset({ ownerId });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      return person;
    };

    it('keeps the date of passing and notes, updating only what is given', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const person = await personWithPhoto(ctx, user.id, 'Rose');

      await expect(sut.getProfile(person)).resolves.toBeUndefined();
      await sut.upsertProfile(person, { deathDate: '2020-05-06' });
      await sut.upsertProfile(person, { notes: 'Grandma, loved gardens' });
      await expect(sut.getProfile(person)).resolves.toEqual({
        deathDate: expect.any(Date),
        notes: 'Grandma, loved gardens',
        birthDatePrecision: null,
        deathDatePrecision: null,
      });
      await sut.upsertProfile(person, { deathDate: null });
      await expect(sut.getProfile(person)).resolves.toEqual({
        deathDate: null,
        notes: 'Grandma, loved gardens',
        birthDatePrecision: null,
        deathDatePrecision: null,
      });

      // FL-1814: how sure each date is, kept and cleared like the rest, and only the stored choices
      await sut.upsertProfile(person, { birthDatePrecision: 'month', deathDatePrecision: 'about' });
      await expect(sut.getProfile(person)).resolves.toMatchObject({
        birthDatePrecision: 'month',
        deathDatePrecision: 'about',
        notes: 'Grandma, loved gardens',
      });
      await sut.upsertProfile(person, { birthDatePrecision: null });
      await expect(sut.getProfile(person)).resolves.toMatchObject({
        birthDatePrecision: null,
        deathDatePrecision: 'about',
      });
      await expect(sut.upsertProfile(person, { birthDatePrecision: 'week' as never })).rejects.toThrow(
        /person_profile_birthDatePrecision_check/,
      );
    });

    it('reads the profile with the People page, one row per person', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const rose = await personWithPhoto(ctx, user.id, 'Rose');
      const sam = await personWithPhoto(ctx, user.id, 'Sam');
      await sut.upsertProfile(rose, { notes: 'Grandma' });

      const { items } = await sut.getAllForUser({ take: 10, skip: 0 }, user.id);

      expect(items).toHaveLength(2);
      expect(items.find((item) => item.personGroupId === rose.personGroupId)).toMatchObject({ notes: 'Grandma' });
      expect(items.find((item) => item.personGroupId === sam.personGroupId)).toMatchObject({
        notes: null,
        deathDate: null,
      });
    });

    it("finds people by the owner's notes only when asked, and never by another owner's notes", async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { user: other } = await ctx.newUser();
      const rose = await personWithPhoto(ctx, user.id, 'Rose');
      const theirs = await personWithPhoto(ctx, other.id, 'Pat');
      await sut.upsertProfile(rose, { notes: 'Loved the 100% wool jumpers' });
      await sut.upsertProfile(theirs, { notes: 'Loved the 100% wool jumpers' });

      await expect(sut.getByName(user.id, 'wool', { withHidden: false })).resolves.toEqual([]);
      await expect(sut.getByName(user.id, 'wool', { withHidden: false, matchNotes: true })).resolves.toEqual([
        expect.objectContaining({ personGroupId: rose.personGroupId, notes: 'Loved the 100% wool jumpers' }),
      ]);
      // LIKE wildcards in the search stand for themselves
      await expect(sut.getByName(user.id, '100%', { withHidden: false, matchNotes: true })).resolves.toHaveLength(1);
      await expect(sut.getByName(user.id, '1_0', { withHidden: false, matchNotes: true })).resolves.toEqual([]);
    });

    it('drops the profile with the person', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const rose = await personWithPhoto(ctx, user.id, 'Rose');
      await sut.upsertProfile(rose, { notes: 'Grandma', deathDate: '2020-05-06' });

      await sut.delete([rose.personGroupId], user.id);

      await expect(sut.getProfile(rose)).resolves.toBeUndefined();
    });
  });
});
