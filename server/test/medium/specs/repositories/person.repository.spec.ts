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

let sharedDb: Kysely<DB>;

async function openIsolatedDatabase(): Promise<Kysely<DB>> {
  const db = await getKyselyDB();
  onTestFinished(() => db.destroy());
  return db;
}

function createPersonHarness(db: Kysely<DB> = sharedDb) {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, repo: ctx.get(PersonRepository) };
}

function makeSparseEmbedding(weights: Record<number, number>): string {
  const vector = Array.from({ length: 512 }, () => 0);
  for (const [axis, value] of Object.entries(weights)) {
    vector[Number(axis)] = value;
  }
  return `[${vector}]`;
}

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

afterAll(async () => {
  await sharedDb?.destroy();
});

describe(PersonRepository.name, () => {
  it('coordinates face publication locks during merges and folder exclusions (FL-2202)', async () => {
    const { ctx, repo } = createPersonHarness();
    const { user } = await ctx.newUser();

    const tryAcquireSharedPublicationLock = () =>
      publicationTransaction.exit(() =>
        ctx.database.transaction().execute(async (tx) => {
          await sql`SET LOCAL lock_timeout = '300ms'`.execute(tx);
          await new PersonRepository(tx).lockFaceFoldersShared(user.id);
        }),
      );

    await repo.withMergeWrite(async () => {
      await tryAcquireSharedPublicationLock();
      await repo.lockFaceFolders(user.id);
      await expect(tryAcquireSharedPublicationLock()).rejects.toThrow('lock timeout');
    }, user.id);

    await ctx.database.transaction().execute(async (tx) => {
      await new PersonRepository(tx).lockOwnerFaceWrites(user.id);
      await expect(tryAcquireSharedPublicationLock()).rejects.toThrow('lock timeout');
    });
  });

  it('toggles face visibility atomically with hidden IDs winning overlaps', async () => {
    const { ctx, repo } = createPersonHarness();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { person } = await ctx.newPerson({ ownerId: user.id });
    const base = { assetId: asset.id, personGroupId: person.personGroupId };

    const { assetFace: toShow } = await ctx.newAssetFace({ ...base, isVisible: false });
    const { assetFace: toHide } = await ctx.newAssetFace({ ...base, isVisible: true });
    const { assetFace: conflicted } = await ctx.newAssetFace({ ...base, isVisible: true });
    const { assetFace: unchanged } = await ctx.newAssetFace({ ...base, isVisible: true });

    await repo.updateVisibility([toShow, conflicted], [toHide, conflicted]);

    const afterBatch = await ctx.database
      .selectFrom('asset_face')
      .select(['id', 'isVisible'])
      .where('assetId', '=', asset.id)
      .execute();

    expect(Object.fromEntries(afterBatch.map(({ id, isVisible }) => [id, isVisible]))).toEqual({
      [toShow.id]: true,
      [toHide.id]: false,
      [conflicted.id]: false,
      [unchanged.id]: true,
    });

    await repo.updateVisibility([], [toShow]);
    await repo.updateVisibility([toHide], []);

    const toggledPair = await ctx.database
      .selectFrom('asset_face')
      .select(['id', 'isVisible'])
      .where('id', 'in', [toShow.id, toHide.id])
      .orderBy('id')
      .execute();

    expect(toggledPair).toEqual(
      [
        { id: toShow.id, isVisible: false },
        { id: toHide.id, isVisible: true },
      ].toSorted((left, right) => left.id.localeCompare(right.id)),
    );
  });

  it('fetches all live faces matching requested (assetId, personGroupId) pairs only', async () => {
    const { ctx, repo } = createPersonHarness();
    const { user } = await ctx.newUser();
    const { asset: photoA } = await ctx.newAsset({ ownerId: user.id });
    const { asset: photoB } = await ctx.newAsset({ ownerId: user.id });
    const { person: alice } = await ctx.newPerson({ ownerId: user.id });
    const { person: bob } = await ctx.newPerson({ ownerId: user.id });

    const { assetFace: aliceFace1 } = await ctx.newAssetFace({
      assetId: photoA.id,
      personGroupId: alice.personGroupId,
    });
    const { assetFace: aliceFace2 } = await ctx.newAssetFace({
      assetId: photoA.id,
      personGroupId: alice.personGroupId,
    });
    const { assetFace: bobFaceOnB } = await ctx.newAssetFace({
      assetId: photoB.id,
      personGroupId: bob.personGroupId,
    });

    await ctx.newAssetFace({ assetId: photoA.id, personGroupId: bob.personGroupId });
    await ctx.newAssetFace({ assetId: photoB.id, personGroupId: alice.personGroupId });
    await ctx.newAssetFace({ assetId: photoA.id, personGroupId: alice.personGroupId, deletedAt: new Date() });

    const matched = await repo.getFacesByIds(
      [
        { assetId: photoA.id, personGroupId: alice.personGroupId },
        { assetId: photoB.id, personGroupId: bob.personGroupId },
      ],
      { viewingUserId: user.id },
    );

    expect(matched.map(({ id }) => id).toSorted()).toEqual([aliceFace1.id, aliceFace2.id, bobFaceOnB.id].toSorted());
    expect(matched.every(({ person }) => person?.ownerId === user.id)).toBe(true);
  });

  it('splits a shared faceless person group when a user moves to a new cluster', async () => {
    const { ctx, repo } = createPersonHarness(await openIsolatedDatabase());
    const { user: stayingUser } = await ctx.newUser();
    const { user: departingUser } = await ctx.newUser();

    await ctx.database
      .updateTable('user')
      .set({ clusterGroupId: stayingUser.clusterGroupId })
      .where('id', '=', departingUser.id)
      .execute();

    const { person: sharedPerson } = await ctx.newPerson({ ownerId: stayingUser.id, name: 'Remaining' });
    await ctx.newPerson({ ownerId: departingUser.id, personGroupId: sharedPerson.personGroupId, name: 'Moving' });

    await repo.reassignCluster({ userId: departingUser.id, newClusterId: departingUser.clusterGroupId });

    const splitRecord = await ctx.database
      .selectFrom('person')
      .innerJoin('person_group', 'person_group.id', 'person.personGroupId')
      .select(['person.name', 'person.personGroupId', 'person_group.clusterGroupId'])
      .where('person.ownerId', '=', departingUser.id)
      .executeTakeFirstOrThrow();

    expect(splitRecord.name).toBe('Moving');
    expect(splitRecord.personGroupId).not.toBe(sharedPerson.personGroupId);
    expect(splitRecord.clusterGroupId).toBe(departingUser.clusterGroupId);

    await expect(
      repo.getByGroupId({ ownerId: stayingUser.id, personGroupId: sharedPerson.personGroupId }),
    ).resolves.toMatchObject({ name: 'Remaining' });
  });

  describe('createAll', () => {
    it('creates people attached to their assigned person groups and owner clusters', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user: ownerA } = await ctx.newUser();
      const { user: ownerB } = await ctx.newUser();

      const [groupA1, groupA2] = await repo.createGroups([
        { clusterGroupId: ownerA.clusterGroupId },
        { clusterGroupId: ownerA.clusterGroupId },
      ]);
      const groupB1 = await repo.createGroup(ownerB.id);

      const created = await repo.createAll([
        { ownerId: ownerA.id, name: 'Alice', personGroupId: groupA1.id },
        { ownerId: ownerA.id, name: 'Bob', personGroupId: groupA2.id },
        { ownerId: ownerB.id, name: 'Carol', personGroupId: groupB1.id },
      ]);

      expect(created.map(({ personGroupId }) => personGroupId)).toEqual([groupA1.id, groupA2.id, groupB1.id]);

      const joinedRows = await ctx.database
        .selectFrom('person')
        .innerJoin('person_group', 'person_group.id', 'person.personGroupId')
        .innerJoin('user', 'user.id', 'person.ownerId')
        .select(['person.name', 'person_group.clusterGroupId', 'user.clusterGroupId as ownerClusterGroupId'])
        .where(
          'person.personGroupId',
          'in',
          created.map(({ personGroupId }) => personGroupId),
        )
        .execute();

      expect(joinedRows).toHaveLength(3);
      for (const row of joinedRows) {
        expect(row.clusterGroupId).toBe(row.ownerClusterGroupId);
      }
    });
  });

  describe('createGroup', () => {
    it('associates the new person group with the user cluster group', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const group = await repo.createGroup(user.id);

      const matchedOwner = await ctx.database
        .selectFrom('person_group')
        .innerJoin('user', 'user.clusterGroupId', 'person_group.clusterGroupId')
        .select('user.id')
        .where('person_group.id', '=', group.id)
        .executeTakeFirstOrThrow();

      expect(matchedOwner.id).toBe(user.id);
    });

    it('reuses the supplied group without creating extra person_group rows', async () => {
      const { ctx, repo } = createPersonHarness(await openIsolatedDatabase());
      const { user: firstOwner } = await ctx.newUser();
      const { user: secondOwner } = await ctx.newUser();

      const sharedGroup = await repo.createGroup(firstOwner.id);
      const firstPerson = await repo.create({ ownerId: firstOwner.id, name: 'Alice', personGroupId: sharedGroup.id });
      const secondPerson = await repo.create({ ownerId: secondOwner.id, name: 'Alice', personGroupId: sharedGroup.id });

      expect(firstPerson.personGroupId).toBe(sharedGroup.id);
      expect(secondPerson.personGroupId).toBe(sharedGroup.id);

      const allGroups = await ctx.database.selectFrom('person_group').select('person_group.id').execute();
      expect(allGroups.map(({ id }) => id)).toEqual([sharedGroup.id]);
    });
  });

  describe('getByGroupId', () => {
    it('scopes lookup strictly by ownerId when multiple owners share a group', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user: ownerA } = await ctx.newUser();
      const { user: ownerB } = await ctx.newUser();
      const group = await repo.createGroup(ownerA.id);

      const personA = await repo.create({ ownerId: ownerA.id, name: 'Alice', personGroupId: group.id });
      const personB = await ctx.database
        .insertInto('person')
        .values({ ownerId: ownerB.id, name: 'Alice', personGroupId: personA.personGroupId })
        .returningAll()
        .executeTakeFirstOrThrow();

      await expect(repo.getByGroupId({ ownerId: ownerA.id, personGroupId: personA.personGroupId })).resolves.toEqual(
        expect.objectContaining({ personGroupId: personA.personGroupId, ownerId: ownerA.id }),
      );
      await expect(repo.getByGroupId({ ownerId: ownerB.id, personGroupId: personA.personGroupId })).resolves.toEqual(
        expect.objectContaining({ personGroupId: personB.personGroupId, ownerId: ownerB.id }),
      );
    });

    it('returns undefined for a group that has no person row for the caller', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user: ownerA } = await ctx.newUser();
      const { user: ownerB } = await ctx.newUser();
      const group = await repo.createGroup(ownerA.id);
      const person = await repo.create({ ownerId: ownerA.id, name: 'Alice', personGroupId: group.id });

      await expect(
        repo.getByGroupId({ ownerId: ownerB.id, personGroupId: person.personGroupId }),
      ).resolves.toBeUndefined();
    });
  });

  describe('deleteEmptyGroups', () => {
    it('removes person_group records with zero remaining person rows', async () => {
      const { ctx, repo } = createPersonHarness(await openIsolatedDatabase());
      const { user } = await ctx.newUser();
      const [activeGroup, emptyGroup] = await repo.createGroups([
        { clusterGroupId: user.clusterGroupId },
        { clusterGroupId: user.clusterGroupId },
      ]);

      const activePerson = await repo.create({ ownerId: user.id, name: 'Alice', personGroupId: activeGroup.id });
      const removedPerson = await repo.create({ ownerId: user.id, name: 'Bob', personGroupId: emptyGroup.id });

      await ctx.database
        .deleteFrom('person')
        .where('person.ownerId', '=', removedPerson.ownerId)
        .where('person.personGroupId', '=', removedPerson.personGroupId)
        .execute();

      await expect(repo.deleteEmptyGroups()).resolves.toBe(1);

      const remaining = await ctx.database.selectFrom('person_group').select('person_group.id').execute();
      expect(remaining.map(({ id }) => id)).toEqual([activePerson.personGroupId]);
    });
  });

  describe('deleteOrphanedClusterGroups', () => {
    it('cascades removal of cluster groups no longer referenced by any user', async () => {
      const { ctx, repo } = createPersonHarness(await openIsolatedDatabase());
      const { user: activeUser } = await ctx.newUser();
      const { user: deletedUser } = await ctx.newUser();

      const activeGroup = await repo.createGroup(activeUser.id);
      const orphanGroup = await repo.createGroup(deletedUser.id);
      const activePerson = await repo.create({ ownerId: activeUser.id, name: 'Alice', personGroupId: activeGroup.id });
      await repo.create({ ownerId: deletedUser.id, name: 'Bob', personGroupId: orphanGroup.id });

      const { clusterGroupId: keptClusterId } = await ctx.database
        .selectFrom('user')
        .select('user.clusterGroupId')
        .where('user.id', '=', activeUser.id)
        .executeTakeFirstOrThrow();

      await ctx.database.deleteFrom('user').where('user.id', '=', deletedUser.id).execute();

      await expect(repo.deleteOrphanedClusterGroups()).resolves.toBe(1);

      const clusters = await ctx.database.selectFrom('cluster_group').select('cluster_group.id').execute();
      expect(clusters.map(({ id }) => id)).toEqual([keptClusterId]);

      const groups = await ctx.database.selectFrom('person_group').select('person_group.id').execute();
      expect(groups.map(({ id }) => id)).toEqual([activePerson.personGroupId]);
    });
  });

  describe('getDataForThumbnailGenerationJob', () => {
    it('invalidates the previous person as thumbnail source once its featured face is reassigned', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person: originalPerson } = await ctx.newPerson({ ownerId: user.id });
      const { person: destinationPerson } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: originalPerson.personGroupId });

      await repo.update({
        ownerId: user.id,
        personGroupId: originalPerson.personGroupId,
        faceAssetId: assetFace.id,
      });

      const originalKey = { ownerId: user.id, personGroupId: originalPerson.personGroupId };
      const destinationKey = { ownerId: user.id, personGroupId: destinationPerson.personGroupId };

      await expect(repo.getDataForThumbnailGenerationJob(originalKey)).resolves.toBeDefined();
      await expect(repo.reassignFace(assetFace.id, destinationPerson.personGroupId)).resolves.toBe(1);
      await expect(repo.getDataForThumbnailGenerationJob(originalKey)).resolves.toBeUndefined();
      await expect(repo.getDataForThumbnailGenerationJob(originalKey, assetFace.id)).resolves.toBeUndefined();
      await expect(repo.getDataForThumbnailGenerationJob(destinationKey, assetFace.id)).resolves.toBeDefined();
    });

    it('chooses the unedited preview path over an edited preview variant', async () => {
      const { ctx, repo } = createPersonHarness();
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

      const jobData = await repo.getDataForThumbnailGenerationJob({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
      });
      expect(jobData).toEqual(expect.objectContaining({ previewPath: 'preview_unedited.jpg' }));
    });
  });

  describe('getForFeatureFaceUpdate', () => {
    it('returns undefined when the face on the asset is soft-deleted', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, deletedAt: new Date(), personGroupId: person.personGroupId });

      await expect(
        repo.getForFeatureFaceUpdate({ personGroupId: person.personGroupId, assetId: asset.id }),
      ).resolves.toBeUndefined();
    });
  });

  describe('archived asset visibility in People (FL-795)', () => {
    async function setIncludeArchivedPreference(db: Kysely<DB>, userId: string, includeArchived: boolean) {
      const value = { people: { includeArchived } };
      await db
        .insertInto('user_metadata')
        .values({ userId, key: UserMetadataKey.Preferences, value } as never)
        .onConflict((oc) => oc.columns(['userId', 'key']).doUpdateSet({ value } as never))
        .execute();
    }

    async function seedPersonWithMixedArchive(ctx: ReturnType<typeof createPersonHarness>['ctx']) {
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: '' });
      const visibilities = [
        AssetVisibility.Timeline,
        AssetVisibility.Timeline,
        AssetVisibility.Timeline,
        AssetVisibility.Archive,
        AssetVisibility.Archive,
      ];

      const entries = [];
      for (const visibility of visibilities) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, visibility });
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
        entries.push({ asset, assetFace });
      }
      return { user, person, entries };
    }

    it('excludes archived photos from counts and People listings by default', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user, person } = await seedPersonWithMixedArchive(ctx);

      await expect(repo.getStatistics(person.personGroupId, user.id)).resolves.toEqual({
        assets: 3,
        photos: 3,
        videos: 0,
      });
      const { items } = await repo.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([expect.objectContaining({ personGroupId: person.personGroupId, assetCount: 3 })]);
      await expect(repo.getNumberOfPeople(user.id)).resolves.toMatchObject({ total: 1 });
    });

    it('never counts a shared person group using another user’s assets (FL-1365)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { person } = await seedPersonWithMixedArchive(ctx);
      const { user: secondUser } = await ctx.newUser();

      await ctx.newPerson({ ownerId: secondUser.id, personGroupId: person.personGroupId, name: '' });
      await setIncludeArchivedPreference(sharedDb, secondUser.id, true);

      const { items } = await repo.getAllForUser({ take: 10, skip: 0 }, secondUser.id);
      expect(items).toEqual([]);
      await expect(repo.getNumberOfPeople(secondUser.id)).resolves.toMatchObject({ total: 0 });
    });

    it('toggles archived photo counts when the viewer updates their preference', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user, person } = await seedPersonWithMixedArchive(ctx);

      await setIncludeArchivedPreference(ctx.database, user.id, true);
      await expect(repo.getStatistics(person.personGroupId, user.id)).resolves.toMatchObject({ assets: 5 });
      const { items } = await repo.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([expect.objectContaining({ assetCount: 5 })]);

      await setIncludeArchivedPreference(ctx.database, user.id, false);
      await expect(repo.getStatistics(person.personGroupId, user.id)).resolves.toMatchObject({ assets: 3 });
    });

    it('exposes an archive-only person in People list and name search only when includeArchived is enabled', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Jamie' });
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(repo.getAllForUser({ take: 10, skip: 0 }, user.id)).resolves.toMatchObject({ items: [] });
      await expect(repo.getByName(user.id, 'Jamie', { withHidden: false })).resolves.toEqual([]);

      await setIncludeArchivedPreference(ctx.database, user.id, true);
      await expect(repo.getAllForUser({ take: 10, skip: 0 }, user.id)).resolves.toMatchObject({
        items: [expect.objectContaining({ personGroupId: person.personGroupId })],
      });
      await expect(repo.getByName(user.id, 'Jamie', { withHidden: false })).resolves.toEqual([
        expect.objectContaining({ personGroupId: person.personGroupId }),
      ]);
    });

    it('isolates archived visibility preference per viewer', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user, person } = await seedPersonWithMixedArchive(ctx);
      const { user: partner } = await ctx.newUser();

      await setIncludeArchivedPreference(ctx.database, partner.id, true);
      await expect(repo.getStatistics(person.personGroupId, user.id)).resolves.toMatchObject({ assets: 3 });
    });

    it('skips archived faces in getBestFace unless the owner includes archived photos', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(repo.getBestFace(person.personGroupId, user.id)).resolves.toBeUndefined();

      await setIncludeArchivedPreference(ctx.database, user.id, true);
      await expect(repo.getBestFace(person.personGroupId, user.id)).resolves.toMatchObject({ id: assetFace.id });
    });

    describe('featured face quality scoring (FL-1383)', () => {
      const canvas = { imageWidth: 1000, imageHeight: 1000 };
      const goodBox = { ...canvas, boundingBoxX1: 400, boundingBoxY1: 300, boundingBoxX2: 550, boundingBoxY2: 500 };
      const sidewaysBox = { ...canvas, boundingBoxX1: 300, boundingBoxY1: 400, boundingBoxX2: 640, boundingBoxY2: 600 };
      const clippedBox = { ...canvas, boundingBoxX1: 0, boundingBoxY1: 300, boundingBoxX2: 150, boundingBoxY2: 500 };
      const tinyBox = { ...canvas, boundingBoxX1: 400, boundingBoxY1: 300, boundingBoxX2: 430, boundingBoxY2: 340 };

      const axisVector = (index: number, secondary = 0) => makeSparseEmbedding({ [index]: 1, [index + 1]: secondary });

      async function seedQualityFixture() {
        const { ctx, repo } = createPersonHarness();
        const { user } = await ctx.newUser();
        const { person } = await ctx.newPerson({ ownerId: user.id });

        const addFace = async (box: object, embedding?: string) => {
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

        return { ctx, repo, user, person, addFace };
      }

      it('ranks an upright, unclipped, well-sized face ahead of sideways, clipped, and tiny boxes', async () => {
        const { repo, user, person, addFace } = await seedQualityFixture();
        await addFace(sidewaysBox);
        await addFace(clippedBox);
        await addFace(tinyBox);
        const ideal = await addFace(goodBox);

        await expect(repo.getBestFace(person.personGroupId, user.id)).resolves.toEqual({ id: ideal.id, poor: false });
      });

      it('flags poor=true when every available face fails quality thresholds', async () => {
        const { repo, user, person, addFace } = await seedQualityFixture();
        const sideways = await addFace(sidewaysBox);

        await expect(repo.getBestFace(person.personGroupId, user.id)).resolves.toEqual({ id: sideways.id, poor: true });
      });

      it('selects the most representative embedding among qualifying faces over a larger outlier', async () => {
        const { repo, user, person, addFace } = await seedQualityFixture();
        const outlier = await addFace({ ...goodBox, boundingBoxX2: 700, boundingBoxY2: 700 }, axisVector(100));
        await addFace(goodBox, axisVector(0, 0.3));
        await addFace(goodBox, axisVector(0, -0.3));
        await addFace(goodBox, axisVector(0, 0.2));
        const centroidFace = await addFace(goodBox, axisVector(0));

        const chosen = await repo.getBestFace(person.personGroupId, user.id);
        expect(chosen?.id).toBe(centroidFace.id);
        expect(chosen?.id).not.toBe(outlier.id);
      });

      it('reports people with poor main photos and guards automatic featured-face replacement', async () => {
        const { ctx, repo, user, person, addFace } = await seedQualityFixture();
        const poorFace = await addFace(sidewaysBox);

        await repo.update({
          ownerId: user.id,
          personGroupId: person.personGroupId,
          faceAssetId: poorFace.id,
          isFeaturedFaceManual: true,
        });

        const { person: healthyPerson } = await ctx.newPerson({ ownerId: user.id });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        const { assetFace: healthyFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: healthyPerson.personGroupId,
          ...goodBox,
        });
        await repo.update({
          ownerId: user.id,
          personGroupId: healthyPerson.personGroupId,
          faceAssetId: healthyFace.id,
        });

        await expect(repo.replaceAutomaticFeaturedFace(healthyPerson, newUuid(), poorFace.id)).resolves.toBe(false);
        await expect(repo.replaceAutomaticFeaturedFace(person, poorFace.id, healthyFace.id)).resolves.toBe(false);
        await expect(repo.replaceAutomaticFeaturedFace(healthyPerson, healthyFace.id, poorFace.id)).resolves.toBe(true);
        await repo.update({
          ownerId: user.id,
          personGroupId: healthyPerson.personGroupId,
          faceAssetId: healthyFace.id,
        });

        const flagged = await repo.getPeopleWithPoorMainPhoto();
        expect(flagged.filter(({ ownerId }) => ownerId === user.id)).toEqual([
          {
            ownerId: user.id,
            personGroupId: person.personGroupId,
            faceId: poorFace.id,
            manual: true,
            sideways: true,
          },
        ]);
      });
    });

    it('withholds thumbnail backfill for a cleared archive-only person until archived photos are included', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: null, thumbnailPath: '' });
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(repo.selectionForThumbnails(false, user.id).execute()).resolves.toEqual([]);

      await setIncludeArchivedPreference(ctx.database, user.id, true);
      await expect(repo.selectionForThumbnails(false, user.id).execute()).resolves.toEqual([
        expect.objectContaining({ data: expect.objectContaining({ selectionFaceId: assetFace.id }) }),
      ]);
    });

    it('preserves a manually chosen archived featured face during forced thumbnail regeneration', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await ctx.database
        .updateTable('person')
        .set({ faceAssetId: assetFace.id })
        .where('personGroupId', '=', person.personGroupId)
        .execute();

      await expect(repo.selectionForThumbnails(true, user.id).execute()).resolves.toEqual([
        expect.objectContaining({ data: expect.objectContaining({ selectionFaceId: assetFace.id }) }),
      ]);
    });
  });

  describe('getFeaturedAsset (FL-37)', () => {
    it('returns visibility and deletion fields for an owned face and undefined for unknown IDs', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(repo.getFeaturedAsset(assetFace.id, user.id)).resolves.toEqual({
        id: asset.id,
        visibility: AssetVisibility.Archive,
        deletedAt: null,
      });
      await expect(repo.getFeaturedAsset(newUuid(), user.id)).resolves.toBeUndefined();
    });

    it('hides faces whose underlying asset belongs to a different account', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user: viewer } = await ctx.newUser();
      const { user: assetOwner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: assetOwner.id });
      const { person } = await ctx.newPerson({ ownerId: viewer.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      await expect(repo.getFeaturedAsset(assetFace.id, viewer.id)).resolves.toBeUndefined();
      await expect(repo.getFeaturedAsset(assetFace.id, assetOwner.id)).resolves.toMatchObject({ id: asset.id });
    });

    it('returns undefined for soft-deleted or invisible faces', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });

      const { assetFace: deletedFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        deletedAt: new Date(),
      });
      const { assetFace: hiddenFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        isVisible: false,
      });

      await expect(repo.getFeaturedAsset(deletedFace.id, user.id)).resolves.toBeUndefined();
      await expect(repo.getFeaturedAsset(hiddenFace.id, user.id)).resolves.toBeUndefined();
    });
  });

  describe('reassignFace', () => {
    it('sets correctedAt alongside updating personGroupId', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person: source } = await ctx.newPerson({ ownerId: user.id });
      const { person: target } = await ctx.newPerson({ ownerId: user.id });
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: source.personGroupId });

      await expect(repo.reassignFace(assetFace.id, target.personGroupId)).resolves.toBe(1);

      const updated = await ctx.database
        .selectFrom('asset_face')
        .select(['personGroupId', 'correctedAt'])
        .where('id', '=', assetFace.id)
        .executeTakeFirstOrThrow();

      expect(updated).toEqual({ personGroupId: target.personGroupId, correctedAt: expect.any(Date) });
    });
  });

  describe('face correction history (FL-57)', () => {
    it('records normalized geometry and checksums, pages owner history, and guards undo with optimistic revisions', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: bystander } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person: priorPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Before' });
      const { person: nextPerson } = await ctx.newPerson({ ownerId: user.id, name: 'After' });

      const seededFaces = [];
      for (let idx = 0; idx < 3; idx++) {
        const { assetFace } = await ctx.newAssetFace({
          assetId: asset.id,
          personGroupId: nextPerson.personGroupId,
          imageWidth: 200,
          imageHeight: 100,
          boundingBoxX1: 20 * idx,
          boundingBoxY1: 10,
          boundingBoxX2: 20 * idx + 40,
          boundingBoxY2: 50,
        });
        seededFaces.push(assetFace);
      }

      for (const face of seededFaces) {
        await repo.recordFaceCorrections([
          {
            ownerId: user.id,
            actorId: user.id,
            action: 'reassign',
            faceId: face.id,
            fromPersonId: priorPerson.personGroupId,
            toPersonId: nextPerson.personGroupId,
            fromPersonName: 'Before',
            toPersonName: 'After',
          },
        ]);
      }

      const [mergeEntry] = await repo.recordFaceCorrections([
        {
          ownerId: user.id,
          actorId: user.id,
          action: 'merge',
          fromPersonId: priorPerson.personGroupId,
          toPersonId: nextPerson.personGroupId,
        },
      ]);
      expect(mergeEntry).toEqual(expect.objectContaining({ faceId: null, assetId: null, boxX1: null }));

      const pageOne = await repo.getFaceCorrections(user.id, nextPerson.personGroupId, { take: 2, skip: 0 });
      expect(pageOne.hasNextPage).toBe(true);
      expect(pageOne.items.map(({ action }) => action)).toEqual(['merge', 'reassign']);

      const pageTwo = await repo.getFaceCorrections(user.id, nextPerson.personGroupId, { take: 2, skip: 2 });
      expect(pageTwo.hasNextPage).toBe(false);

      const earliest = pageTwo.items.at(-1)!;
      expect(earliest).toEqual(
        expect.objectContaining({
          faceId: seededFaces[0].id,
          assetId: asset.id,
          assetChecksum: asset.checksum,
          boxX1: 0,
          boxY1: 0.1,
          boxX2: 0.2,
          boxY2: 0.5,
          undoneAt: null,
        }),
      );

      await expect(repo.getFaceCorrections(user.id, priorPerson.personGroupId, { take: 10 })).resolves.toEqual(
        expect.objectContaining({ items: expect.arrayContaining([expect.objectContaining({ id: earliest.id })]) }),
      );
      await expect(repo.getFaceCorrections(bystander.id, nextPerson.personGroupId, { take: 10 })).resolves.toEqual({
        items: [],
        hasNextPage: false,
      });
      await expect(repo.getFaceCorrection(bystander.id, earliest.id)).resolves.toBeUndefined();

      const readRevision = async (faceId: string) =>
        (
          await ctx.database
            .selectFrom('asset_face')
            .select('updateId')
            .where('id', '=', faceId)
            .executeTakeFirstOrThrow()
        ).updateId;

      const staleRevision = await readRevision(seededFaces[0].id);
      await ctx.database
        .updateTable('asset_face')
        .set({ boundingBoxX1: 1 })
        .where('id', '=', seededFaces[0].id)
        .execute();

      await expect(
        repo.undoFaceCorrection(
          earliest.id,
          { id: seededFaces[0].id, expectedRevision: staleRevision },
          { personGroupId: null },
        ),
      ).resolves.toBe('face-changed');
      await expect(repo.getFaceCorrection(user.id, earliest.id)).resolves.toEqual(
        expect.objectContaining({ undoneAt: null }),
      );
      await expect(
        ctx.database
          .selectFrom('asset_face')
          .select('personGroupId')
          .where('id', '=', seededFaces[0].id)
          .executeTakeFirst(),
      ).resolves.toEqual({ personGroupId: nextPerson.personGroupId });

      const freshRevision = await readRevision(seededFaces[0].id);
      await expect(
        repo.undoFaceCorrection(
          earliest.id,
          { id: seededFaces[0].id, expectedRevision: freshRevision },
          { personGroupId: priorPerson.personGroupId },
        ),
      ).resolves.toBe('undone');
      await expect(
        ctx.database
          .selectFrom('asset_face')
          .select('personGroupId')
          .where('id', '=', seededFaces[0].id)
          .executeTakeFirst(),
      ).resolves.toEqual({ personGroupId: priorPerson.personGroupId });

      await expect(
        repo.undoFaceCorrection(
          earliest.id,
          { id: seededFaces[0].id, expectedRevision: await readRevision(seededFaces[0].id) },
          { personGroupId: priorPerson.personGroupId },
        ),
      ).resolves.toBe('already-undone');
    });

    it('surfaces orphaned corrections newest-first and reanchors them onto replacement faces', async () => {
      const { ctx, repo } = createPersonHarness();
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

      await repo.recordFaceCorrections([
        {
          ownerId: user.id,
          actorId: user.id,
          action: 'unassign',
          faceId: assetFace.id,
          fromPersonId: person.personGroupId,
        },
      ]);
      await repo.recordFaceCorrections([
        {
          ownerId: user.id,
          actorId: user.id,
          action: 'reassign',
          faceId: assetFace.id,
          toPersonId: person.personGroupId,
        },
      ]);

      await expect(repo.getOrphanedFaceCorrections(asset.id)).resolves.toEqual([]);

      await repo.deleteAssetFace(assetFace.id);
      const [newestOrphan] = await repo.getOrphanedFaceCorrections(asset.id);
      expect(newestOrphan).toEqual(expect.objectContaining({ action: 'reassign', faceId: assetFace.id }));

      const { assetFace: replacementFace } = await ctx.newAssetFace({ assetId: asset.id });
      await repo.reanchorFaceCorrections(assetFace.id, replacementFace.id);
      await expect(repo.getOrphanedFaceCorrections(asset.id)).resolves.toEqual([]);

      const { items } = await repo.getFaceCorrections(user.id, person.personGroupId, { take: 10 });
      expect(items.every(({ faceId }) => faceId === replacementFace.id)).toBe(true);
    });

    it('preserves manually decided faces during ML detection reset unless the asset checksum changed', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset: unchangedAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: replacedAsset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });

      const { assetFace: autoFace } = await ctx.newAssetFace({
        assetId: unchangedAsset.id,
        personGroupId: person.personGroupId,
      });
      const { assetFace: reassignedFace } = await ctx.newAssetFace({ assetId: unchangedAsset.id });
      const { assetFace: softDeletedFace } = await ctx.newAssetFace({
        assetId: unchangedAsset.id,
        personGroupId: person.personGroupId,
      });
      const { assetFace: staleChecksumFace } = await ctx.newAssetFace({ assetId: replacedAsset.id });

      await repo.reassignFace(reassignedFace.id, person.personGroupId);
      await repo.reassignFace(staleChecksumFace.id, person.personGroupId);
      await repo.softDeleteAssetFaces(softDeletedFace.id);

      for (const faceId of [reassignedFace.id, softDeletedFace.id, staleChecksumFace.id]) {
        await repo.recordFaceCorrections([{ ownerId: user.id, actorId: user.id, action: 'reassign', faceId }]);
      }

      await ctx.database
        .updateTable('asset')
        .set({ checksum: Buffer.from('a replaced original') })
        .where('id', '=', replacedAsset.id)
        .execute();

      await repo.deleteFaces({ sourceType: SourceType.MachineLearning });

      const surviving = await ctx.database
        .selectFrom('asset_face')
        .select('id')
        .where('assetId', 'in', [unchangedAsset.id, replacedAsset.id])
        .execute();

      expect(surviving.map(({ id }) => id).toSorted()).toEqual([reassignedFace.id, softDeletedFace.id].toSorted());
      expect(surviving.some(({ id }) => id === autoFace.id)).toBe(false);
    });

    it('retains corrected and merged assignments across ML recognition resets and onlyUndecided updates', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person: primary } = await ctx.newPerson({ ownerId: user.id });
      const { person: secondary } = await ctx.newPerson({ ownerId: user.id });

      const { assetFace: undecidedFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: primary.personGroupId,
      });
      const { assetFace: manualFace } = await ctx.newAssetFace({ assetId: asset.id });
      const { assetFace: mergedFace } = await ctx.newAssetFace({
        assetId: asset.id,
        personGroupId: secondary.personGroupId,
      });

      await repo.reassignFace(manualFace.id, primary.personGroupId);
      await repo.reassignFaces({
        oldPersonGroupId: secondary.personGroupId,
        newPersonGroupId: primary.personGroupId,
        ownerId: user.id,
        corrected: true,
      });

      await repo.unassignFaces({ sourceType: SourceType.MachineLearning });

      const rows = await ctx.database
        .selectFrom('asset_face')
        .select(['id', 'personGroupId'])
        .where('assetId', '=', asset.id)
        .execute();
      const assignments = new Map(rows.map(({ id, personGroupId }) => [id, personGroupId]));

      expect(assignments.get(undecidedFace.id)).toBeNull();
      expect(assignments.get(manualFace.id)).toBe(primary.personGroupId);
      expect(assignments.get(mergedFace.id)).toBe(primary.personGroupId);

      await expect(
        repo.reassignFaces({
          faceIds: [manualFace.id],
          newPersonGroupId: secondary.personGroupId,
          onlyUndecided: true,
        }),
      ).resolves.toEqual({ faceIds: [], videoFaceIds: [] });
      await expect(
        repo.reassignFaces({
          faceIds: [undecidedFace.id],
          newPersonGroupId: secondary.personGroupId,
          onlyUndecided: true,
        }),
      ).resolves.toEqual({ faceIds: [undecidedFace.id], videoFaceIds: [] });
    });

    it('limits visible evidence assets to own, unlocked, non-trashed media', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user: owner } = await ctx.newUser();
      const { user: stranger } = await ctx.newUser();

      const { asset: timelineAsset } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: archivedAsset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Archive });
      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: trashedAsset } = await ctx.newAsset({ ownerId: owner.id, deletedAt: new Date() });
      const { asset: foreignAsset } = await ctx.newAsset({ ownerId: stranger.id });

      const visibleIds = await repo.getVisibleEvidenceAssetIds(owner.id, [
        timelineAsset.id,
        archivedAsset.id,
        lockedAsset.id,
        trashedAsset.id,
        foreignAsset.id,
      ]);
      expect([...visibleIds].toSorted()).toEqual([timelineAsset.id, archivedAsset.id].toSorted());
    });

    it('falls back to a visible face in getReferenceFaces when the featured face is locked', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: visibleAsset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });

      const { assetFace: lockedFace } = await ctx.newAssetFace({
        assetId: lockedAsset.id,
        personGroupId: person.personGroupId,
      });
      const { assetFace: visibleFace } = await ctx.newAssetFace({
        assetId: visibleAsset.id,
        personGroupId: person.personGroupId,
      });
      await repo.update({ ownerId: user.id, personGroupId: person.personGroupId, faceAssetId: lockedFace.id });

      await expect(repo.getReferenceFaces(user.id, [person.personGroupId])).resolves.toEqual([
        expect.objectContaining({
          personGroupId: person.personGroupId,
          faceId: visibleFace.id,
          assetId: visibleAsset.id,
        }),
      ]);
    });
  });

  describe('getMergeSuggestions', () => {
    // FL-1384: link seeded featured faces to their person groups before computing candidate centroids.
    async function computeAndReadSuggestions(
      ctx: ReturnType<typeof createPersonHarness>['ctx'],
      repo: PersonRepository,
      ownerId: string,
      options: { maxDistance: number; limit?: number },
    ) {
      await sql`
        update asset_face set "personGroupId" = person."personGroupId"
        from person
        where person."faceAssetId" = asset_face.id and person."ownerId" = ${ownerId}::uuid
      `.execute(ctx.database);
      await repo.refreshMergeCandidates(ownerId, options.maxDistance);
      return repo.getMergeSuggestions(ownerId, options);
    }

    it('matches people by cluster centroid rather than featured face alone (FL-1384)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const seedCluster = async (embeddings: string[]) => {
        const { person } = await ctx.newPerson({ ownerId: user.id });
        const faceIds: string[] = [];
        for (const embedding of embeddings) {
          const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
          await ctx.database.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
          faceIds.push(assetFace.id);
        }
        await repo.update({ ownerId: user.id, personGroupId: person.personGroupId, faceAssetId: faceIds[0] });
        return person.personGroupId!;
      };

      const clusterA = await seedCluster([
        makeSparseEmbedding({ 0: 1 }),
        makeSparseEmbedding({ 0: 1, 1: 1 }),
        makeSparseEmbedding({ 1: 1 }),
      ]);
      const clusterB = await seedCluster([
        makeSparseEmbedding({ 2: 1 }),
        makeSparseEmbedding({ 0: 1, 1: 1 }),
        makeSparseEmbedding({ 0: 1, 1: 1 }),
      ]);
      const unrelated = await seedCluster([makeSparseEmbedding({ 9: 1 }), makeSparseEmbedding({ 9: 1, 10: 1 })]);
      const [firstId, secondId] = [clusterA, clusterB].toSorted();

      await expect(repo.refreshMergeCandidates(user.id, 0.5)).resolves.toBe(1);
      const suggestions = await repo.getMergeSuggestions(user.id, { maxDistance: 0.5 });
      expect(suggestions).toEqual([{ personId: firstId, suggestionId: secondId, distance: expect.any(Number) }]);
      expect(suggestions[0].distance).toBeLessThan(0.3);
      expect(suggestions.some((entry) => [entry.personId, entry.suggestionId].includes(unrelated))).toBe(false);

      await expect(repo.refreshMergeCandidates(user.id, 0.5)).resolves.toBe(1);
      await expect(repo.getMergeSuggestions(user.id, { maxDistance: 0.01 })).resolves.toEqual([]);
    });

    it('pairs people sharing a normalized name at distance 0 until dismissed (FL-2127)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const createNamed = async (name: string, overrides: { ownerId?: string; isHidden?: boolean } = {}) =>
        (await ctx.newPerson({ ownerId: user.id, name, ...overrides })).person.personGroupId!;

      const [leftId, rightId] = [await createNamed('Zoë'), await createNamed(' zoe ')].toSorted();
      await createNamed('Zoë', { isHidden: true });
      await createNamed('Zoë', { ownerId: otherUser.id });
      await createNamed('');
      await createNamed('');
      await createNamed('Adam');

      const fetchSuggestions = () => repo.getMergeSuggestions(user.id, { maxDistance: 0.5 });
      await expect(fetchSuggestions()).resolves.toEqual([{ personId: leftId, suggestionId: rightId, distance: 0 }]);

      await repo.setMergeVerdict(user.id, leftId, rightId, 'different');
      await expect(fetchSuggestions()).resolves.toEqual([]);
    });

    it('caps same-name pairs prioritizing the newest entry so embedding candidates remain visible (FL-2127)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();

      const createNamed = async (name: string) =>
        (await ctx.newPerson({ ownerId: user.id, name })).person.personGroupId!;

      for (let i = 0; i < 4; i++) {
        await createNamed('Baby');
      }
      const [candidateA, candidateB] = [await createNamed('Ann'), await createNamed('Anna')].toSorted();
      await ctx.database
        .insertInto('person_merge_candidate')
        .values({ ownerId: user.id, personId: candidateA, suggestionId: candidateB, distance: 0.2 })
        .execute();
      const latestBaby = await createNamed('Baby');

      const suggestions = await repo.getMergeSuggestions(user.id, { maxDistance: 0.5, limit: 4 });
      expect(suggestions).toHaveLength(3);
      expect(suggestions.at(-1)).toMatchObject({ personId: candidateA, suggestionId: candidateB });
      for (const namePair of suggestions.slice(0, 2)) {
        expect([namePair.personId, namePair.suggestionId]).toContain(latestBaby);
      }
    });

    it('excludes hidden people from merge suggestions', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const sharedEmbedding = newEmbedding();

      const seedWithFace = async (isHidden: boolean) => {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database
          .insertInto('face_search')
          .values({ faceId: assetFace.id, embedding: sharedEmbedding })
          .execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id, isHidden });
        return person.personGroupId!;
      };

      const hiddenId = await seedWithFace(true);
      const [visibleA, visibleB] = [await seedWithFace(false), await seedWithFace(false)].toSorted();

      const suggestions = await computeAndReadSuggestions(ctx, repo, user.id, { maxDistance: 0.5, limit: 20 });
      expect(suggestions.map(({ personId, suggestionId }) => `${personId}:${suggestionId}`)).toEqual([
        `${visibleA}:${visibleB}`,
      ]);
      expect(suggestions.some((entry) => entry.personId === hiddenId || entry.suggestionId === hiddenId)).toBe(false);
    });

    it('honors "different" verdicts permanently and snoozes "later" verdicts for 30 days (FL-57)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const sharedEmbedding = newEmbedding();

      const seedWithFace = async () => {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database
          .insertInto('face_search')
          .values({ faceId: assetFace.id, embedding: sharedEmbedding })
          .execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        return person.personGroupId!;
      };

      const [p1, p2, p3] = [await seedWithFace(), await seedWithFace(), await seedWithFace()].toSorted();
      const readPairs = async () =>
        (await computeAndReadSuggestions(ctx, repo, user.id, { maxDistance: 0.5, limit: 20 }))
          .map(({ personId, suggestionId }) => `${personId}:${suggestionId}`)
          .toSorted();

      await expect(readPairs()).resolves.toEqual([`${p1}:${p2}`, `${p1}:${p3}`, `${p2}:${p3}`]);

      await expect(repo.setMergeVerdict(user.id, p1, p2, 'different')).resolves.toEqual(
        expect.objectContaining({ verdict: 'different' }),
      );
      await repo.setMergeVerdict(user.id, p1, p3, 'later');
      await expect(readPairs()).resolves.toEqual([`${p2}:${p3}`]);

      await sql`
        UPDATE public.person_merge_verdict SET "createdAt" = now() - interval '31 days'
        WHERE "personId" = ${p1}::uuid AND "suggestionId" = ${p3}::uuid
      `.execute(ctx.database);
      await expect(readPairs()).resolves.toEqual([`${p1}:${p3}`, `${p2}:${p3}`]);

      await expect(repo.deleteMergeVerdict(user.id, p1, p2)).resolves.toBe(true);
      await expect(repo.deleteMergeVerdict(user.id, p1, p2)).resolves.toBe(false);
      await expect(readPairs()).resolves.toEqual([`${p1}:${p2}`, `${p1}:${p3}`, `${p2}:${p3}`]);
    });

    it('prunes unanchored merge verdicts whose person was deleted without touching other accounts (FL-57)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const ownerPeople: string[] = [];
      for (let i = 0; i < 3; i++) {
        ownerPeople.push((await ctx.newPerson({ ownerId: user.id })).person.personGroupId!);
      }
      const [p1, p2, p3] = ownerPeople.toSorted();

      const { person: otherP1 } = await ctx.newPerson({ ownerId: otherUser.id });
      const { person: otherP2 } = await ctx.newPerson({ ownerId: otherUser.id });
      const [o1, o2] = [otherP1.personGroupId!, otherP2.personGroupId!].toSorted();

      await repo.setMergeVerdict(user.id, p1, p2, 'different');
      await repo.setMergeVerdict(user.id, p2, p3, 'later');
      await repo.setMergeVerdict(otherUser.id, o1, o2, 'different');
      await repo.delete([p1], user.id);

      await expect(repo.reanchorMergeVerdicts(user.id)).resolves.toBe(1);

      const remaining = await sql<{ personId: string }>`
        SELECT "personId" FROM public.person_merge_verdict WHERE "ownerId" IN (${user.id}::uuid, ${otherUser.id}::uuid)
        ORDER BY "personId"
      `.execute(ctx.database);
      expect(remaining.rows.map(({ personId }) => personId).toSorted()).toEqual([p2, o1].toSorted());

      await repo.deleteForkPeopleData(otherUser.id);
      await expect(repo.reanchorMergeVerdicts(otherUser.id)).resolves.toBe(0);
    });

    it('reanchors verdicts via anchor faces across recognition rebuilds and drops merged pairs (FL-57)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const seedAnchoredPerson = async () => {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        await repo.reassignFaces({ faceIds: [assetFace.id], newPersonGroupId: person.personGroupId! });
        return { personGroupId: person.personGroupId!, faceId: assetFace.id };
      };

      const [first, second] = [await seedAnchoredPerson(), await seedAnchoredPerson()].toSorted((a, b) =>
        a.personGroupId.localeCompare(b.personGroupId),
      );
      await repo.setMergeVerdict(user.id, first.personGroupId, second.personGroupId, 'different');
      await repo.setMergeVerdict(user.id, first.personGroupId, first.personGroupId, 'ignore');

      const countVerdicts = async () =>
        (
          await sql<{ count: number }>`
            SELECT count(*)::int AS count FROM public.person_merge_verdict WHERE "ownerId" = ${user.id}::uuid
          `.execute(ctx.database)
        ).rows[0].count;

      await repo.unassignFaces({ sourceType: SourceType.MachineLearning });
      await repo.delete([first.personGroupId, second.personGroupId], user.id);
      await expect(repo.reanchorMergeVerdicts(user.id)).resolves.toBe(0);
      await expect(countVerdicts()).resolves.toBe(2);

      const rebuildFromAnchor = async (faceId: string) => {
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: faceId });
        await repo.reassignFaces({ faceIds: [faceId], newPersonGroupId: person.personGroupId! });
        return person.personGroupId!;
      };

      const rebuiltFirst = await rebuildFromAnchor(first.faceId);
      const rebuiltSecond = await rebuildFromAnchor(second.faceId);

      await expect(repo.reanchorMergeVerdicts(user.id)).resolves.toBe(0);

      const reanchored = await sql<{ personId: string; suggestionId: string; verdict: string }>`
        SELECT "personId", "suggestionId", verdict FROM public.person_merge_verdict WHERE "ownerId" = ${user.id}::uuid
        ORDER BY verdict
      `.execute(ctx.database);
      const [sortedFirst, sortedSecond] = [rebuiltFirst, rebuiltSecond].toSorted();
      expect(reanchored.rows).toEqual([
        { personId: sortedFirst, suggestionId: sortedSecond, verdict: 'different' },
        { personId: rebuiltFirst, suggestionId: rebuiltFirst, verdict: 'ignore' },
      ]);

      await repo.reassignFaces({ oldPersonGroupId: rebuiltSecond, newPersonGroupId: rebuiltFirst, corrected: true });
      await repo.delete([rebuiltSecond], user.id);
      await expect(repo.reanchorMergeVerdicts(user.id)).resolves.toBe(1);
      await expect(countVerdicts()).resolves.toBe(1);
    });

    it('prevents "later" from downgrading "different", enforces self-only "ignore", and suppresses ignored people (FL-57)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const sharedEmbedding = newEmbedding();

      const personIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database
          .insertInto('face_search')
          .values({ faceId: assetFace.id, embedding: sharedEmbedding })
          .execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        personIds.push(person.personGroupId!);
      }
      const [p1, p2, p3] = personIds.toSorted();

      await repo.setMergeVerdict(user.id, p1, p2, 'different');
      await expect(repo.setMergeVerdict(user.id, p1, p2, 'later')).resolves.toEqual(
        expect.objectContaining({ verdict: 'different' }),
      );

      await repo.setMergeVerdict(user.id, p3, p3, 'ignore');
      await expect(computeAndReadSuggestions(ctx, repo, user.id, { maxDistance: 0.5 })).resolves.toEqual([]);

      await expect(repo.deleteMergeVerdict(user.id, p3, p3)).resolves.toBe(true);
      await expect(computeAndReadSuggestions(ctx, repo, user.id, { maxDistance: 0.5 })).resolves.toHaveLength(2);

      await expect(
        sql`INSERT INTO public.person_merge_verdict ("ownerId", "personId", "suggestionId", verdict)
            VALUES (${user.id}::uuid, ${p1}::uuid, ${p2}::uuid, 'ignore')`.execute(ctx.database),
      ).rejects.toThrow();
    });

    it('isolates merge verdicts across owners (FL-57)', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const sharedEmbedding = newEmbedding();

      const personIds: string[] = [];
      for (let i = 0; i < 2; i++) {
        const { assetFace } = await ctx.newAssetFace({ assetId: asset.id });
        await ctx.database
          .insertInto('face_search')
          .values({ faceId: assetFace.id, embedding: sharedEmbedding })
          .execute();
        const { person } = await ctx.newPerson({ ownerId: user.id, faceAssetId: assetFace.id });
        personIds.push(person.personGroupId!);
      }
      const [p1, p2] = personIds.toSorted();

      await repo.setMergeVerdict(otherUser.id, p1, p2, 'different');
      await expect(computeAndReadSuggestions(ctx, repo, user.id, { maxDistance: 0.5 })).resolves.toHaveLength(1);
    });
  });

  describe('person categories (FL-874)', () => {
    const starterCategories = [
      { name: 'Family', color: null },
      { name: 'Friends', color: null },
      { name: 'Work', color: null },
    ];

    it('seeds default categories at most once per owner even after all are deleted', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      await expect(
        Promise.all([repo.seedCategories(user.id, starterCategories), repo.seedCategories(user.id, starterCategories)]),
      ).resolves.toEqual(expect.arrayContaining([true, false]));

      const created = await repo.getCategories(user.id);
      expect(created.map(({ name, order }) => [name, order])).toEqual([
        ['Family', 0],
        ['Friends', 1],
        ['Work', 2],
      ]);
      await expect(repo.getCategories(otherUser.id)).resolves.toEqual([]);

      for (const category of created) {
        await expect(repo.deleteCategory(user.id, category.id)).resolves.toBe(true);
      }

      await expect(repo.seedCategories(user.id, starterCategories)).resolves.toBe(false);
      await expect(repo.getCategories(user.id)).resolves.toEqual([]);
    });

    it('enforces owner scoping on category CRUD and respects custom sort order', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const first = await repo.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const second = await repo.createCategory({ ownerId: user.id, name: 'Climbing', color: '#00ff00' });
      expect([first.order, second.order]).toEqual([0, 1]);

      await expect(repo.updateCategory(otherUser.id, first.id, { name: 'Mine' })).resolves.toBeUndefined();
      await expect(repo.deleteCategory(otherUser.id, first.id)).resolves.toBe(false);
      await expect(repo.getOwnCategoryIds(otherUser.id, [first.id])).resolves.toEqual([]);

      await expect(repo.updateCategory(user.id, first.id, { order: 5, color: '#123456' })).resolves.toMatchObject({
        name: 'Family',
        order: 5,
        color: '#123456',
      });
      await expect(repo.getCategories(user.id)).resolves.toEqual([
        expect.objectContaining({ id: second.id }),
        expect.objectContaining({ id: first.id }),
      ]);
    });

    it('manages person-category membership independently of category and person lifecycles', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Sam' });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      const family = await repo.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const work = await repo.createCategory({ ownerId: user.id, name: 'Work', color: null });
      const personKey = { ownerId: user.id, personGroupId: person.personGroupId };

      await repo.setPersonCategories(personKey, [family.id, work.id]);
      await expect(repo.getPersonCategoryIds(personKey)).resolves.toEqual([family.id, work.id].toSorted());

      await repo.setPersonCategories(personKey, [work.id]);
      await expect(repo.getPersonCategoryIds(personKey)).resolves.toEqual([work.id]);

      const { items } = await repo.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toEqual([expect.objectContaining({ personGroupId: person.personGroupId, categoryIds: [work.id] })]);

      await repo.deleteCategory(user.id, work.id);
      await expect(repo.getPersonCategoryIds(personKey)).resolves.toEqual([]);
      await expect(repo.getByGroupId(personKey)).resolves.toMatchObject({ name: 'Sam' });

      await repo.setPersonCategories(personKey, [family.id]);
      await repo.delete([person.personGroupId], user.id);
      await expect(repo.getCategories(user.id)).resolves.toEqual([expect.objectContaining({ id: family.id })]);
    });

    it('rejects assigning a category owned by another account', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      const foreignCategory = await repo.createCategory({ ownerId: otherUser.id, name: 'Family', color: null });

      await expect(
        repo.setPersonCategories({ ownerId: user.id, personGroupId: person.personGroupId }, [foreignCategory.id]),
      ).rejects.toThrow();
    });

    it('unions category memberships from a merged source person onto the surviving person', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const { person: target } = await ctx.newPerson({ ownerId: user.id });
      const { person: source } = await ctx.newPerson({ ownerId: user.id });

      const family = await repo.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const work = await repo.createCategory({ ownerId: user.id, name: 'Work', color: null });

      await repo.setPersonCategories({ ownerId: user.id, personGroupId: target.personGroupId }, [family.id]);
      await repo.setPersonCategories({ ownerId: user.id, personGroupId: source.personGroupId }, [family.id, work.id]);

      await repo.copyCategoryMembers(user.id, source.personGroupId, target.personGroupId);
      await expect(
        repo.getPersonCategoryIds({ ownerId: user.id, personGroupId: target.personGroupId }),
      ).resolves.toEqual([family.id, work.id].toSorted());
    });
  });

  // FL-864 (deathDate), FL-941 (notes), FL-1814 (date precisions)
  describe('person profile', () => {
    async function seedVisiblePerson(
      ctx: ReturnType<typeof createPersonHarness>['ctx'],
      ownerId: string,
      name: string,
    ) {
      const { person } = await ctx.newPerson({ ownerId, name });
      const { asset } = await ctx.newAsset({ ownerId });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      return person;
    }

    it('supports partial updates, clearing, and check-constraint enforcement on profile fields', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const rose = await seedVisiblePerson(ctx, user.id, 'Rose');

      await expect(repo.getProfile(rose)).resolves.toBeUndefined();

      await repo.upsertProfile(rose, { deathDate: '2020-05-06' });
      await repo.upsertProfile(rose, { notes: 'Grandma, loved gardens' });
      await expect(repo.getProfile(rose)).resolves.toEqual({
        deathDate: expect.any(Date),
        notes: 'Grandma, loved gardens',
        birthDatePrecision: null,
        deathDatePrecision: null,
      });

      await repo.upsertProfile(rose, { deathDate: null });
      await expect(repo.getProfile(rose)).resolves.toEqual({
        deathDate: null,
        notes: 'Grandma, loved gardens',
        birthDatePrecision: null,
        deathDatePrecision: null,
      });

      await repo.upsertProfile(rose, { birthDatePrecision: 'month', deathDatePrecision: 'about' });
      await expect(repo.getProfile(rose)).resolves.toMatchObject({
        birthDatePrecision: 'month',
        deathDatePrecision: 'about',
        notes: 'Grandma, loved gardens',
      });

      await repo.upsertProfile(rose, { birthDatePrecision: null });
      await expect(repo.getProfile(rose)).resolves.toMatchObject({
        birthDatePrecision: null,
        deathDatePrecision: 'about',
      });

      await expect(repo.upsertProfile(rose, { birthDatePrecision: 'week' as never })).rejects.toThrow(
        /person_profile_birthDatePrecision_check/,
      );
    });

    it('joins profile columns into getAllForUser with one row per person', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const rose = await seedVisiblePerson(ctx, user.id, 'Rose');
      const sam = await seedVisiblePerson(ctx, user.id, 'Sam');
      await repo.upsertProfile(rose, { notes: 'Grandma' });

      const { items } = await repo.getAllForUser({ take: 10, skip: 0 }, user.id);
      expect(items).toHaveLength(2);
      expect(items.find((entry) => entry.personGroupId === rose.personGroupId)).toMatchObject({ notes: 'Grandma' });
      expect(items.find((entry) => entry.personGroupId === sam.personGroupId)).toMatchObject({
        notes: null,
        deathDate: null,
      });
    });

    it('matches owner notes only when matchNotes is true and escapes LIKE wildcards', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user: owner } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();
      const rose = await seedVisiblePerson(ctx, owner.id, 'Rose');
      const pat = await seedVisiblePerson(ctx, otherUser.id, 'Pat');

      await repo.upsertProfile(rose, { notes: 'Loved the 100% wool jumpers' });
      await repo.upsertProfile(pat, { notes: 'Loved the 100% wool jumpers' });

      await expect(repo.getByName(owner.id, 'wool', { withHidden: false })).resolves.toEqual([]);
      await expect(repo.getByName(owner.id, 'wool', { withHidden: false, matchNotes: true })).resolves.toEqual([
        expect.objectContaining({ personGroupId: rose.personGroupId, notes: 'Loved the 100% wool jumpers' }),
      ]);
      await expect(repo.getByName(owner.id, '100%', { withHidden: false, matchNotes: true })).resolves.toHaveLength(1);
      await expect(repo.getByName(owner.id, '1_0', { withHidden: false, matchNotes: true })).resolves.toEqual([]);
    });

    it('cascades profile deletion when the person is deleted', async () => {
      const { ctx, repo } = createPersonHarness();
      const { user } = await ctx.newUser();
      const rose = await seedVisiblePerson(ctx, user.id, 'Rose');
      await repo.upsertProfile(rose, { notes: 'Grandma', deathDate: '2020-05-06' });

      await repo.delete([rose.personGroupId], user.id);
      await expect(repo.getProfile(rose)).resolves.toBeUndefined();
    });
  });
});
