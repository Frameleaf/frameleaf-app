import { Kysely, sql } from 'kysely';
import { BEST_PHOTO_SCORE_VERSION } from 'src/dtos/best-photos.dto.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetType,
  AssetVisibility,
  ClassificationMediaType,
  JobName,
  LibraryScope,
  PetObservationState,
  QueueName,
  UserMetadataKey,
} from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { BestPhotosRepository } from 'src/repositories/best-photos.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PetRepository } from 'src/repositories/pet.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { searchAssetBuilder } from 'src/utils/database.js';
import { showBoardsAlbumsInPhotos, showBoardsItemsInPhotos } from 'src/utils/library-scope.js';
import { noteOwnChange } from 'src/utils/own-changes.js';
import { newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

let db: Kysely<DB>;
beforeAll(async () => {
  db = await getActiveForkKyselyDB();
});
afterAll(async () => {
  await db?.destroy();
});
const setup = () => newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] }).ctx;

describe('library scope persistence and personal defaults', () => {
  it('keeps old uploads personal with their original identity and album membership', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    await db.insertInto('album_asset').values({ albumId: album.id, assetId: asset.id }).execute();
    const row = await db.selectFrom('asset').selectAll().where('id', '=', asset.id).executeTakeFirstOrThrow();
    expect(row.libraryScope).toBe(LibraryScope.Personal);
    expect(row.originalPath).toBe(asset.originalPath);
    expect(
      (await db.selectFrom('album').selectAll().where('id', '=', album.id).executeTakeFirstOrThrow()).libraryScope,
    ).toBe(LibraryScope.Personal);
    expect(await db.selectFrom('album_asset').selectAll().where('assetId', '=', asset.id).execute()).toEqual([
      expect.objectContaining({ albumId: album.id }),
    ]);
  });

  it('preserves designer scope and album membership when source and metadata fields change', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    const assets = ctx.get(AssetRepository);
    await assets.update({
      id: asset.id,
      originalPath: '/synthetic/designer-revision.png',
      checksum: Buffer.alloc(32, 7),
    });
    await assets.upsertExif({
      exif: { assetId: asset.id, description: 'Revised reference' },
      lockedPropertiesBehavior: 'skip',
    });
    const updated = await assets.getById(asset.id);
    expect(updated).toEqual(
      expect.objectContaining({
        id: asset.id,
        libraryScope: LibraryScope.Design,
        originalPath: '/synthetic/designer-revision.png',
      }),
    );
    expect(
      await db.selectFrom('album_asset').select(['albumId', 'assetId']).where('assetId', '=', asset.id).execute(),
    ).toEqual([{ albumId: album.id, assetId: asset.id }]);
  });

  it('shows both once in each view and all authorized explicit album members', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    const ids = new Map<LibraryScope, string>();
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope });
      ids.set(libraryScope, asset.id);
      await db.insertInto('album_asset').values({ albumId: album.id, assetId: asset.id }).execute();
    }
    for (const libraryScope of [LibraryScope.Personal, LibraryScope.Design] as const) {
      const rows = await searchAssetBuilder(db, { userIds: [user.id], libraryScope })
        .select('asset.id')
        .execute();
      expect(rows.map(({ id }) => id).sort()).toEqual(
        [ids.get(libraryScope)!, ids.get(LibraryScope.Both)!].sort((a, b) => a.localeCompare(b)),
      );
    }
    const rows = await searchAssetBuilder(
      db,
      { filter: { albumIds: { any: [album.id] } } },
      { userIds: [user.id], lockedOwnerId: user.id },
    )
      .select('asset.id')
      .execute();
    expect(rows).toHaveLength(3);
  });

  it('keeps personal timeline counts, ordered pages and map pins in the same universe', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const expected: string[] = [];
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope,
        localDateTime: new Date('2026-10-01T12:00:00Z'),
      });
      await ctx.newExif({ assetId: asset.id, latitude: 45, longitude: -73 });
      if (libraryScope !== LibraryScope.Design) expected.push(asset.id);
    }
    const assets = ctx.get(AssetRepository);
    const buckets = await assets.getTimeBuckets({ userIds: [user.id] });
    expect(buckets.reduce((total, bucket) => total + bucket.count, 0)).toBe(2);
    expect((await assets.getStatistics(user.id, {})).IMAGE).toBe(2);
    const pins = await ctx.get(MapRepository).getMapMarkers(user.id, [user.id], []);
    expect(pins.map(({ id }) => id).sort()).toEqual(expected.sort());
    const design = await assets.getTimeBuckets({ userIds: [user.id], libraryScope: LibraryScope.Design });
    expect(design.reduce((total, bucket) => total + bucket.count, 0)).toBe(2);
  });

  // FL-2236: the one Trash lists Boards items too, so its statistics count them as the Trash does
  it('counts trashed items in every workspace unless a scope is asked for', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    for (const libraryScope of Object.values(LibraryScope)) {
      await ctx.newAsset({ ownerId: user.id, libraryScope, deletedAt: new Date() });
    }
    await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const assets = ctx.get(AssetRepository);
    expect((await assets.getStatistics(user.id, { isTrashed: true })).IMAGE).toBe(3);
    expect((await assets.getStatistics(user.id, { isTrashed: true, libraryScope: LibraryScope.Personal })).IMAGE).toBe(
      2,
    );
    expect((await assets.getStatistics(user.id, {})).IMAGE).toBe(0);
  });

  it('withholds an existing memory after its last personal item moves to design', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { memory } = await ctx.newMemory({ ownerId: user.id });
    await ctx.newMemoryAsset({ memoryId: memory.id, assetId: asset.id });
    expect((await ctx.get(MemoryRepository).get(memory.id))?.assets).toHaveLength(1);
    await db.updateTable('asset').set({ libraryScope: LibraryScope.Design }).where('id', '=', asset.id).execute();
    expect(await ctx.get(MemoryRepository).get(memory.id)).toBeUndefined();
  });

  it('excludes designer references from anniversary and story candidates', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const expected: string[] = [];
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope,
        localDateTime: new Date('2025-10-01T12:00:00Z'),
      });
      await ctx.newExif({ assetId: asset.id, description: 'test image' });
      await db
        .insertInto('asset_job_status')
        .values({ assetId: asset.id })
        .onConflict((oc) => oc.column('assetId').doNothing())
        .execute();
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `${asset.id}.jpg` });
      if (libraryScope !== LibraryScope.Design) expected.push(asset.id);
    }
    const assets = ctx.get(AssetRepository);
    const anniversary = await assets.getByDayOfYear([user.id], { year: 2026, month: 10, day: 1 });
    expect(anniversary.flatMap(({ assets }) => assets.map(({ id }) => id)).sort()).toEqual(expected.sort());
    expect((await assets.getYearInReviewCandidates(user.id, 2025, 20, 20)).map(({ id }) => id).sort()).toEqual(
      expected.sort(),
    );
    expect(
      (await assets.getEventStoryCandidates(user.id, new Date('2025-10-01'), new Date('2025-10-02')))
        .map(({ id }) => id)
        .sort(),
    ).toEqual(expected.sort());
  });

  it('leaves design assets out of personal automatic rules and face reprocessing', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { assetFace: face } = await ctx.newAssetFace({ assetId: asset.id });
    const rules = ctx.get(ClassificationRepository);
    expect(
      await rules.findMatches(
        {
          ownerId: user.id,
          personIds: [],
          tagIds: [],
          takenAfter: null,
          takenBefore: null,
          mediaType: ClassificationMediaType.Any,
          visualQueries: [],
          threshold: 0.5,
        },
        [],
      ),
    ).toEqual([]);
    const people = ctx.get(PersonRepository);
    expect(await people.selectionForFaces({ assetId: asset.id }).execute()).toEqual([]);
    expect(await people.getFaceForFacialRecognitionJob(face.id)).toBeUndefined();
  });

  it('revalidates Best Photos admission, publication and existing scores after a scope move', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: 'preview.jpg' });
    const scores = new BestPhotosRepository(db);
    const score = { assetId: asset.id, ownerId: user.id, score: 0.8, scoreVersion: 1, computedAt: new Date() };
    await scores.upsertScore(score);
    await db.updateTable('asset').set({ libraryScope: LibraryScope.Design }).where('id', '=', asset.id).execute();
    const jobs = ctx.get(AssetJobRepository);
    expect(await jobs.getForBestPhotoScoring(asset.id)).toBeUndefined();
    expect(
      (await jobs.selectionForBestPhotosScoring({ force: true }).execute()).some(({ id }) => id === asset.id),
    ).toBe(false);
    expect((await scores.getBestPhotos({ ownerId: user.id, limit: 20, page: 1 })).total).toBe(0);
    await scores.upsertScore({ ...score, score: 0.9 });
    expect((await scores.getScore(asset.id))?.score).toBe(0.8);
  });

  it('picks for the Best Photos scan only photos never scored whose search and faces are ready (FL-1827)', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const photo = async (ready: { search?: boolean; faces?: boolean } = {}, type = AssetType.Image) => {
      const { asset } = await ctx.newAsset({ ownerId: user.id, type });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `${asset.id}.jpg` });
      if (ready.search) {
        await db
          .insertInto('smart_search')
          .values({ assetId: asset.id, embedding: JSON.stringify(Array.from({ length: 768 }, () => 0.125)) })
          .execute();
      }
      if (ready.faces) await ctx.newJobStatus({ assetId: asset.id, facesRecognizedAt: new Date() });
      return asset.id;
    };
    const ready = await photo({ search: true, faces: true });
    const scored = await photo({ search: true, faces: true });
    await new BestPhotosRepository(db).upsertScore({
      assetId: scored,
      ownerId: user.id,
      score: 0.8,
      scoreVersion: BEST_PHOTO_SCORE_VERSION,
      computedAt: new Date(),
    });
    const outdated = await photo({ search: true, faces: true });
    await new BestPhotosRepository(db).upsertScore({
      assetId: outdated,
      ownerId: user.id,
      score: 0.8,
      scoreVersion: BEST_PHOTO_SCORE_VERSION - 1,
      computedAt: new Date(),
    });
    const noSearch = await photo({ faces: true });
    const noFaces = await photo({ search: true });
    // a video's score reads its frames only
    const video = await photo({}, AssetType.Video);
    const jobs = ctx.get(AssetJobRepository);
    const mine = new Set([ready, scored, outdated, noSearch, noFaces, video]);
    const pick = async (options: Parameters<AssetJobRepository['selectionForBestPhotosScoring']>[0]) =>
      (await jobs.selectionForBestPhotosScoring(options).execute()).map(({ id }) => id).filter((id) => mine.has(id));
    const sorted = (ids: string[]) => ids.toSorted((a, b) => a.localeCompare(b));

    expect(sorted(await pick({ ready: { search: true, faces: true, text: false } }))).toEqual(
      sorted([ready, outdated, video]),
    );
    // with a feature off, nothing is waited for
    expect(sorted(await pick({ ready: { search: false, faces: true, text: false } }))).toEqual(
      sorted([ready, outdated, noSearch, video]),
    );
    expect(sorted(await pick({ ready: { search: false, faces: false, text: false } }))).toEqual(
      sorted([ready, outdated, noSearch, noFaces, video]),
    );
    // Recalculate: every photo, the current-version scored one too
    expect(sorted(await pick({ force: true }))).toEqual(sorted([...mine]));
    // FL-1886: a person who turned Best Photos off has none of their photos picked, Recalculate included
    const { user: optedOut } = await ctx.newUser();
    const { asset: theirs } = await ctx.newAsset({ ownerId: optedOut.id });
    await ctx.newAssetFile({ assetId: theirs.id, type: AssetFileType.Preview, path: `${theirs.id}.jpg` });
    const picksTheirs = async () =>
      (await jobs.selectionForBestPhotosScoring({ force: true }).execute()).some(({ id }) => id === theirs.id);
    expect(await picksTheirs()).toBe(true);
    await db
      .insertInto('user_metadata')
      .values({
        userId: optedOut.id,
        key: UserMetadataKey.Preferences,
        value: { bestPhotos: { enabled: false } } as never,
      })
      .execute();
    expect(await picksTheirs()).toBe(false);
    expect(sorted(await pick({ force: true }))).toEqual(sorted([...mine]));
    // FL-2056: a photo whose preview is being made again waits for it; the rest of the library does not, and
    // work waiting on an offline drive holds up nothing
    await sql`insert into job_queue(name) values ('thumbnailGeneration') on conflict do nothing`.execute(db);
    const {
      rows: [{ id: thumbnailJob }],
    } = await sql<{ id: string }>`insert into job(id, queue, name, data, "safeToRetry", "deadlineMs", state)
      values (gen_random_uuid(), 'thumbnailGeneration', 'AssetGenerateThumbnails',
        ${JSON.stringify({ id: ready })}::text::jsonb, true, 1000, 'pending') returning id`.execute(db);
    expect(sorted(await pick({ ready: { search: true, faces: true, text: false } }))).toEqual(
      sorted([outdated, video]),
    );
    expect(sorted(await pick({ force: true }))).toEqual(sorted([...mine]));
    await sql`update job set "dependencyReason" = 'source-unavailable' where id = ${thumbnailJob}::uuid`.execute(db);
    expect(sorted(await pick({ ready: { search: true, faces: true, text: false } }))).toEqual(
      sorted([ready, outdated, video]),
    );
    await sql`delete from job where id = ${thumbnailJob}::uuid`.execute(db);
    // the eyes of the faces just found are scored by a job of their own: the photo waits for that job while it can
    // still run, and not for one that failed, nor where none was queued (eye scores switched off)
    const full = { search: true, faces: true, text: false };
    await sql`insert into job_queue(name) values (${QueueName.FaceDetection}) on conflict do nothing`.execute(db);
    const {
      rows: [{ id: eyeJob }],
    } = await sql<{ id: string }>`insert into job(id, queue, name, data, "safeToRetry", "deadlineMs", state)
      values (gen_random_uuid(), ${QueueName.FaceDetection}, ${JobName.FaceEyeScore},
        ${JSON.stringify({ id: ready })}::text::jsonb, true, 1000, 'pending') returning id`.execute(db);
    expect(sorted(await pick({ ready: full }))).toEqual(sorted([outdated, video]));
    expect(sorted(await pick({ ready: { ...full, faces: false } }))).toContain(ready);
    await sql`update job set state = 'failed' where id = ${eyeJob}::uuid`.execute(db);
    expect(sorted(await pick({ ready: full }))).toEqual(sorted([ready, outdated, video]));
    await sql`delete from job where id = ${eyeJob}::uuid`.execute(db);
    // with text recognition on, a photo waits until its text was read (a photo with no text is marked read too)
    expect(await pick({ ready: { ...full, text: true } })).toEqual([video]);
    await ctx.newJobStatus({ assetId: ready, ocrAt: new Date() });
    expect(sorted(await pick({ ready: { ...full, text: true } }))).toEqual(sorted([ready, video]));
    await db
      .updateTable('asset')
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where('id', '=', outdated)
      .execute();
    expect(sorted(await pick({ ready: { ...full, text: true } }))).toEqual(sorted([ready, outdated, video]));
    // a photo whose search never arrives is scored without it after a week
    await db
      .updateTable('asset')
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where('id', '=', noSearch)
      .execute();
    expect(await pick({ ready: { search: true, faces: true, text: false } })).toContain(noSearch);
    // one share, in id order
    const all = await jobs
      .selectionForBestPhotosScoring({ ready: { search: false, faces: false, text: false } })
      .execute();
    const share = await jobs
      .selectionForBestPhotosScoring({ ready: { search: false, faces: false, text: false }, limit: 2 })
      .execute();
    expect(share.map(({ id }) => id)).toEqual(sorted(all.map(({ id }) => id)).slice(0, 2));
    // the next share starts after the last photo of this one
    const next = await jobs
      .selectionForBestPhotosScoring({
        ready: { search: false, faces: false, text: false },
        limit: 2,
        after: share.at(-1)!.id,
      })
      .execute();
    expect(next.map(({ id }) => id)).toEqual(sorted(all.map(({ id }) => id)).slice(2, 4));
  });

  it('excludes design-only pet recognition candidates, worker inputs and similarity neighbours', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const ids = new Map<LibraryScope, string>();
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope });
      ids.set(libraryScope, asset.id);
      await db
        .insertInto('smart_search')
        .values({ assetId: asset.id, embedding: JSON.stringify(Array.from({ length: 768 }, () => 0.125)) })
        .execute();
    }
    const pets = new PetRepository(db, ctx.getMock(LoggingRepository));
    expect(await pets.getRecognitionAsset(ids.get(LibraryScope.Design)!)).toBeUndefined();
    expect((await pets.getRecognizableAssetIds(user.id)).sort()).toEqual(
      [ids.get(LibraryScope.Personal)!, ids.get(LibraryScope.Both)!].sort((a, b) => a.localeCompare(b)),
    );
    expect(await pets.getNearestAssetIds(user.id, ids.get(LibraryScope.Personal)!, 10)).toEqual([
      ids.get(LibraryScope.Both),
    ]);
    expect(await pets.getNearestAssetIds(user.id, ids.get(LibraryScope.Design)!, 10)).toEqual([]);
  });

  it('keeps people discovery and thumbnails tied to personal media after a scope move', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Designer Person' });
    const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
    await db
      .updateTable('person')
      .set({ faceAssetId: assetFace.id })
      .where('personGroupId', '=', person.personGroupId)
      .where('ownerId', '=', user.id)
      .execute();
    const people = ctx.get(PersonRepository);
    expect((await people.getAllForUser({ take: 20 }, user.id)).items).toHaveLength(1);
    await db.updateTable('asset').set({ libraryScope: LibraryScope.Design }).where('id', '=', asset.id).execute();
    noteOwnChange(user.id); // as the request that moves it does (FL-2529)
    expect((await people.getAllForUser({ take: 20 }, user.id)).items).toHaveLength(0);
    expect(await people.getByName(user.id, 'Designer Person', { withHidden: false })).toEqual([]);
    expect(
      await ctx
        .get(MemoryRepository)
        .getRecapSubjects(user.id, { from: new Date('1900-01-01'), to: new Date('2100-01-01') }, 1, 20),
    ).toEqual([]);
    expect(await people.selectionForThumbnails(true, user.id).execute()).toEqual([]);
    expect(await people.getBestFace(person.personGroupId, user.id)).toBeUndefined();
    expect(
      await people.getDataForThumbnailGenerationJob({ ownerId: user.id, personGroupId: person.personGroupId }),
    ).toBeUndefined();
  });

  it('does not count designer references as pet photos, while preserving the owner identity', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const pets = new PetRepository(db, ctx.getMock(LoggingRepository));
    const pet = await db
      .insertInto('pet')
      .values({ ownerId: user.id, name: 'Milo' })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .insertInto('pet_observation')
      .values({ petId: pet.id, assetId: asset.id, state: PetObservationState.Confirmed })
      .execute();
    expect((await pets.getAll(user.id, { withHidden: false }))[0].assetCount).toBe(1);
    await db.updateTable('asset').set({ libraryScope: LibraryScope.Design }).where('id', '=', asset.id).execute();
    expect((await pets.getAll(user.id, { withHidden: false }))[0].assetCount).toBe(0);
    expect((await pets.getById(user.id, pet.id))?.assetCount).toBe(0);
    expect(await ctx.get(SearchRepository).searchPetsByName(user.id, 'Milo')).toEqual([]);
  });

  it('charges every original to storage across both workspaces', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope });
      await ctx.newExif({ assetId: asset.id, fileSizeInByte: 100 });
    }
    await ctx.get(UserRepository).syncUsage(user.id);
    expect(
      (await db.selectFrom('user').select('quotaUsageInBytes').where('id', '=', user.id).executeTakeFirstOrThrow())
        .quotaUsageInBytes,
    ).toBe(300);
    expect((await ctx.get(UserRepository).getUserStats()).find((row) => row.userId === user.id)?.usage).toBe(300);
  });

  it('keeps personal Explore covers, place counts and metadata suggestions in the same scope', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const expected: string[] = [];
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope });
      const value = libraryScope === LibraryScope.Design ? 'Design' : 'Personal';
      await ctx.newExif({
        assetId: asset.id,
        city: value,
        state: value,
        country: value,
        make: value,
        model: value,
        lensModel: value,
      });
      if (libraryScope !== LibraryScope.Design) expected.push(asset.id);
    }
    const search = ctx.get(SearchRepository);
    const assets = ctx.get(AssetRepository);
    expect(await search.getCities([user.id], {})).toEqual(['Personal']);
    expect(await search.getCountries([user.id])).toEqual(['Personal']);
    expect(await search.getStates([user.id], {})).toEqual(['Personal']);
    expect(
      (await search.getCityAssetCounts([user.id])).map((row) => ({ city: row.city, count: Number(row.count) })),
    ).toEqual([{ city: 'Personal', count: 2 }]);
    expect((await search.getAssetsByCity([user.id])).every((row) => expected.includes(row.id))).toBe(true);
    expect(
      (await assets.getAssetIdByCity(user.id, { minAssetsPerField: 1, maxFields: 10 })).items.map((row) => row.value),
    ).toEqual(['Personal']);
    expect(
      (await assets.getRecentlyCreatedAssetIds(user.id, { minAssetsPerField: 1, maxFields: 10 })).items
        .map((row) => row.data)
        .sort(),
    ).toEqual(expected.sort());
  });

  it('moves a Live Photo scope atomically without changing unrelated media', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { asset: motion } = await ctx.newAsset({
      ownerId: user.id,
      type: AssetType.Video,
      visibility: AssetVisibility.Hidden,
    });
    const { asset: still } = await ctx.newAsset({ ownerId: user.id, livePhotoVideoId: motion.id });
    const { asset: unrelated } = await ctx.newAsset({ ownerId: user.id });
    const assets = ctx.get(AssetRepository);
    await assets.setLibraryScope([still.id], user.id, LibraryScope.Design);
    const rows = await assets.getByIds([still.id, motion.id, unrelated.id]);
    expect(
      rows
        .filter((row) => row.libraryScope === LibraryScope.Design)
        .map((row) => row.id)
        .sort(),
    ).toEqual([still.id, motion.id].sort());
    await expect(assets.setLibraryScope([still.id], other.id, LibraryScope.Personal)).rejects.toThrow();
    expect(
      (await assets.getByIds([still.id, motion.id])).every((row) => row.libraryScope === LibraryScope.Design),
    ).toBe(true);
    const { asset: second } = await ctx.newAsset({ ownerId: user.id, livePhotoVideoId: motion.id });
    await assets.setLibraryScope([second.id], user.id, LibraryScope.Personal);
    expect((await assets.getById(motion.id))?.libraryScope).toBe(LibraryScope.Both);
  });

  it('excludes retained designer face vectors and merge reference faces from personal matching', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const expected: string[] = [];
    const peopleIds: string[] = [];
    const embedding = JSON.stringify(Array.from({ length: 512 }, () => 0.125));
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id, name: libraryScope });
      peopleIds.push(person.personGroupId);
      const { assetFace } = await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      await db.insertInto('face_search').values({ faceId: assetFace.id, embedding }).execute();
      await db.updateTable('asset').set({ libraryScope }).where('id', '=', asset.id).execute();
      if (libraryScope !== LibraryScope.Design) expected.push(assetFace.id);
    }
    const matches = await ctx
      .get(SearchRepository)
      .searchFaces({ clusterGroupId: user.clusterGroupId, embedding, numResults: 10, maxDistance: 1 });
    expect(matches.map((row) => row.id).sort()).toEqual(expected.sort());
    expect(
      (await ctx.get(PersonRepository).getReferenceFaces(user.id, peopleIds)).map((row) => row.faceId).sort(),
    ).toEqual(expected.sort());
  });

  it('withholds old designer pet proposals from the personal review queue', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const expected: string[] = [];
    let designer = '';
    const pet = await db
      .insertInto('pet')
      .values({ ownerId: user.id, name: 'Milo' })
      .returningAll()
      .executeTakeFirstOrThrow();
    for (const libraryScope of Object.values(LibraryScope)) {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const detection = await db
        .insertInto('pet_detection')
        .values({ assetId: asset.id, modelName: 'fixture', modelRevision: '1' })
        .returningAll()
        .executeTakeFirstOrThrow();
      const candidate = await db
        .insertInto('pet_candidate')
        .values({ detectionId: detection.id, petId: pet.id })
        .returningAll()
        .executeTakeFirstOrThrow();
      await db.updateTable('asset').set({ libraryScope }).where('id', '=', asset.id).execute();
      if (libraryScope !== LibraryScope.Design) expected.push(candidate.id);
      else designer = candidate.id;
    }
    const pets = new PetRepository(db, ctx.getMock(LoggingRepository));
    expect((await pets.getCandidates(user.id, 20)).map((row) => row.id).sort()).toEqual(expected.sort());
    expect(await pets.getCandidateById(user.id, designer)).toBeUndefined();
  });

  it('filters owned album scopes while keeping explicit incoming shared albums discoverable', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { album: personal } = await ctx.newAlbum({ ownerId: user.id });
    const { album: design } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { album: shared } = await ctx.newAlbum({ ownerId: other.id, libraryScope: LibraryScope.Design });
    await ctx.newAlbumUser({ albumId: shared.id, userId: user.id, role: AlbumUserRole.Viewer });
    const albums = ctx.get(AlbumRepository);
    expect((await albums.getAll(user.id, { libraryScope: LibraryScope.Personal })).map(({ id }) => id).sort()).toEqual(
      [personal.id, shared.id].sort(),
    );
    expect((await albums.getAll(user.id, { libraryScope: LibraryScope.Design })).map(({ id }) => id).sort()).toEqual(
      [design.id, shared.id].sort(),
    );
  });

  it('excludes design-only originals at face worker revalidation but keeps preview work', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    await ctx.newExif({ assetId: asset.id, description: 'test image' });
    await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: `${asset.id}.jpg` });
    await expect(ctx.get(AssetJobRepository).getForDetectFacesJob(asset.id)).resolves.toBeUndefined();
    await expect(ctx.get(AssetJobRepository).getForGenerateThumbnailJob(asset.id)).resolves.toBeDefined();
    await ctx.get(AssetRepository).update({ id: asset.id, libraryScope: LibraryScope.Both });
    await expect(ctx.get(AssetJobRepository).getForDetectFacesJob(asset.id)).resolves.toBeDefined();
  });
});

describe('Show Boards albums in Photos (FL-1986)', () => {
  const turnOn = (userId: string) =>
    db
      .insertInto('user_metadata')
      .values({ userId, key: UserMetadataKey.Preferences, value: { boards: { showInPhotos: true } } })
      .execute();
  const scopeOf = async (table: 'asset' | 'album', id: string) =>
    (await db.selectFrom(table).select('libraryScope').where('id', '=', id).executeTakeFirstOrThrow()).libraryScope;

  it('shares the Boards albums that exist and what is in them when it is turned on', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset: filed } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { asset: loose } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { asset: font } = await ctx.newAsset({
      ownerId: user.id,
      libraryScope: LibraryScope.Design,
      type: AssetType.Other,
    });
    const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design }, [filed.id, font.id]);
    const { album: photos } = await ctx.newAlbum({ ownerId: user.id });

    await showBoardsAlbumsInPhotos(db, user.id);
    await showBoardsItemsInPhotos(db, user.id);

    expect(await scopeOf('album', album.id)).toBe(LibraryScope.Both);
    expect(await scopeOf('album', photos.id)).toBe(LibraryScope.Personal);
    expect(await scopeOf('asset', filed.id)).toBe(LibraryScope.Both);
    // an item in no album, and a file Photos has no place for, stay in Boards
    expect(await scopeOf('asset', loose.id)).toBe(LibraryScope.Design);
    expect(await scopeOf('asset', font.id)).toBe(LibraryScope.Design);
  });

  it('shares new Boards albums and what joins them only while it is on', async () => {
    const ctx = setup();
    const { user: off } = await ctx.newUser();
    const { user: on } = await ctx.newUser();
    await turnOn(on.id);
    for (const [user, expected] of [
      [off, LibraryScope.Design],
      [on, LibraryScope.Both],
    ] as const) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design });
      const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
      await ctx.get(AlbumRepository).addAssetIds(album.id, [asset.id]);
      expect(await scopeOf('album', album.id)).toBe(expected);
      expect(await scopeOf('asset', asset.id)).toBe(expected);
    }
  });

  it('makes a Photos item that joins a Boards album a Boards item too, whatever the setting', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { asset: elsewhere } = await ctx.newAsset({ ownerId: user.id });
    const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design });
    const { album: photos } = await ctx.newAlbum({ ownerId: user.id });
    await ctx.get(AlbumRepository).addAssetIds(album.id, [asset.id]);
    await ctx.get(AlbumRepository).addAssetIds(photos.id, [elsewhere.id]);
    expect(await scopeOf('asset', asset.id)).toBe(LibraryScope.Both);
    expect(await scopeOf('asset', elsewhere.id)).toBe(LibraryScope.Personal);
  });

  it('keeps one stored copy of a file across Boards and Photos', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await expect(
      ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Design, checksum: asset.checksum }),
    ).rejects.toThrow();
    expect(await ctx.get(AssetRepository).getUploadAssetIdByChecksum(user.id, asset.checksum)).toBe(asset.id);
  });

  it('tracks file moves for Boards items like any other', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    for (const libraryScope of [LibraryScope.Design, LibraryScope.Both]) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope });
      await ctx.newExif({ assetId: asset.id, make: 'Frameleaf' });
      await expect(ctx.get(AssetJobRepository).getForStorageTemplateJob(asset.id)).resolves.toMatchObject({
        id: asset.id,
      });
    }
  });

  it('leaves an item archived in Photos showing in Boards', async () => {
    const ctx = setup();
    const { user } = await ctx.newUser();
    await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both, visibility: AssetVisibility.Archive });
    const assets = ctx.get(AssetRepository);
    const count = async (options: Parameters<AssetRepository['getTimeBuckets']>[0]) =>
      (await assets.getTimeBuckets({ userIds: [user.id], ...options })).reduce((total, { count }) => total + count, 0);
    expect(await count({ visibility: AssetVisibility.Timeline })).toBe(0);
    expect(await count({ libraryScope: LibraryScope.Design })).toBe(1);
  });
});
