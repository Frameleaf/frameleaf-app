import { Kysely } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AlbumUserRole, AssetVisibility, JobName, UserMetadataKey } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { CloudBackupIndexRepository } from 'src/repositories/cloud-backup-index.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { CloudBackupDetailsService } from 'src/services/cloud-backup-details.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

/**
 * FL-164 (cloud-backup.md, Restore): what a restore does to the library once the files are back. A
 * deleted item is made again with its details, a deleted album and person with the same ids, and an
 * item still in the library gets its details back as the person chose ("Keep", "Fill in missing" or
 * "Replace current details"). Read back through the same query the backup writes its manifest from.
 */

let defaultDatabase: Kysely<DB>;

const setup = () => {
  const { ctx, sut } = newMediumService(CloudBackupDetailsService, {
    database: defaultDatabase,
    real: [
      AlbumRepository,
      AssetEditRepository,
      AssetRepository,
      ConfigRepository,
      PersonRepository,
      PhysicalFileRepository,
      StackRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [JobRepository, LoggingRepository],
  });
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  return { ctx, sut, index: new CloudBackupIndexRepository(defaultDatabase) };
};

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(CloudBackupDetailsService.name, () => {
  it('owner mode refuses a foreign asset atomically rather than applying backed-up details', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { user: foreign } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: foreign.id });
    const current = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    await expect(
      defaultDatabase.transaction().execute((db) =>
        sut.putBack(
          {
            assetId: asset.id,
            ownerId: foreign.id,
            type: current.record.type,
            current: current.details,
            backup: { ...current.details, isFavorite: true },
            mode: 'replace',
            people: {},
          },
          { db, ownerId: user.id, jobs: [] },
        ),
      ),
    ).rejects.toThrow('Owner restore details unavailable');
    expect((await index.getAssetDetails([asset.id])).get(asset.id)!.details.isFavorite).toBe(false);
  });

  it('owner mode puts an item back without its membership of someone else’s album (a shared album)', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { user: foreign } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { album } = await ctx.newAlbum({ ownerId: foreign.id }, []);
    const current = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    await defaultDatabase.transaction().execute(async (db) => {
      await sut.putBack(
        {
          assetId: asset.id,
          ownerId: user.id,
          type: current.record.type,
          current: current.details,
          backup: {
            ...current.details,
            albums: [{ id: album.id, name: 'Partner’s shared album' }],
            isFavorite: true,
          },
          mode: 'replace',
          people: {},
        },
        { db, ownerId: user.id, jobs: [] },
      );
      await expect(
        sut.restoreAlbum(
          { albumId: album.id, album: undefined, memberIds: [asset.id] },
          { db, ownerId: user.id, jobs: [] },
        ),
      ).resolves.toBeNull();
    });
    expect((await index.getAssetDetails([asset.id])).get(asset.id)!.details.isFavorite).toBe(true);
    expect(
      await defaultDatabase.selectFrom('album_asset').select('assetId').where('albumId', '=', album.id).execute(),
    ).toEqual([]);
  });

  it('owner mode recreates a missing historical own album without restoring obsolete shared viewers', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const { user: foreign } = await ctx.newUser();
    const albumId = randomUUID();
    await defaultDatabase.transaction().execute((db) =>
      sut.restoreAlbum(
        {
          albumId,
          memberIds: [],
          album: {
            name: 'Older own backup',
            description: '',
            ownerId: user.id,
            coverAssetId: null,
            order: 'asc',
            sharedUsers: [{ userId: foreign.id, role: 'viewer' }],
          },
        },
        { db, ownerId: user.id, jobs: [] },
      ),
    );
    expect(
      await defaultDatabase
        .selectFrom('album_user')
        .select(['userId', 'role'])
        .where('albumId', '=', albumId)
        .execute(),
    ).toEqual([{ userId: user.id, role: AlbumUserRole.Owner }]);
  });

  it('owner mode refuses an unknown historical person instead of silently dropping the face association', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const current = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    await expect(
      defaultDatabase.transaction().execute((db) =>
        sut.putBack(
          {
            assetId: asset.id,
            ownerId: user.id,
            type: current.record.type,
            current: current.details,
            backup: {
              ...current.details,
              isFavorite: true,
              faces: [
                { personId: randomUUID(), box: [1, 2, 30, 40], imageWidth: 100, imageHeight: 80, isHidden: false },
              ],
            },
            mode: 'replace',
            people: {},
          },
          { db, ownerId: user.id, jobs: [] },
        ),
      ),
    ).rejects.toThrow('Owner restore person unavailable');
    const unchanged = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    expect(unchanged.details.isFavorite).toBe(false);
    expect(unchanged.details.faces).toEqual([]);
  });

  it('joins owner recreation and rolls back the asset and physical original together (universal storage)', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const saved = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    await defaultDatabase.deleteFrom('asset').where('id', '=', asset.id).execute();
    const input = {
      assetId: asset.id,
      ownerId: user.id,
      record: saved.record,
      details: saved.details,
      sha256: createHash('sha256').update('owned original').digest('hex'),
      size: 14,
      originalPath: `/data/library/${user.id}/own.jpg`,
      sidecarPath: null,
      people: {},
    };
    await expect(
      defaultDatabase.transaction().execute(async (db) => {
        expect(await sut.recreate(input, { db, ownerId: user.id, jobs: [] })).toEqual({
          status: 'created',
          assetId: asset.id,
        });
        expect(
          await db
            .selectFrom('physical_file')
            .select('canonicalAssetId')
            .where('path', '=', input.originalPath)
            .executeTakeFirst(),
        ).toEqual({ canonicalAssetId: asset.id });
        throw new Error('rollback fixture');
      }),
    ).rejects.toThrow('rollback fixture');
    expect(
      await defaultDatabase.selectFrom('asset').select('id').where('id', '=', asset.id).executeTakeFirst(),
    ).toBeUndefined();
    expect(
      await defaultDatabase
        .selectFrom('physical_file')
        .select('id')
        .where('path', '=', input.originalPath)
        .executeTakeFirst(),
    ).toBeUndefined();
    expect(ctx.getMock(JobRepository).queue).not.toHaveBeenCalled();
  });

  it('recreates own details, album membership, faces, tags and photo edits inside the owner transaction', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, isFavorite: true });
    await ctx.newExif({ assetId: asset.id, description: 'Own older backup', rating: 3 });
    const { tag } = await ctx.newTag({ userId: user.id, value: 'Own history' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Own album' }, [asset.id]);
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Own person' });
    await ctx.newAssetFace({
      assetId: asset.id,
      personGroupId: person.personGroupId,
      boundingBoxX1: 1,
      boundingBoxY1: 2,
      boundingBoxX2: 30,
      boundingBoxY2: 40,
      imageWidth: 100,
      imageHeight: 80,
    });
    await ctx.newEdits(asset.id, {
      edits: [{ action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 50, height: 40 } }],
    } as never);
    const saved = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    const people = Object.fromEntries(
      await index.getPersonRecords([{ ownerId: user.id, personId: person.personGroupId }]),
    );
    await defaultDatabase.deleteFrom('asset').where('id', '=', asset.id).execute();
    await defaultDatabase.transaction().execute(async (db) => {
      const jobs: Parameters<CloudBackupDetailsService['recreate']>[1] = { db, ownerId: user.id, jobs: [] };
      expect(
        await sut.recreate(
          {
            assetId: asset.id,
            ownerId: user.id,
            record: saved.record,
            details: saved.details,
            sha256: sha('own original'),
            size: 12,
            originalPath: asset.originalPath,
            sidecarPath: null,
            people,
          },
          jobs,
        ),
      ).toEqual({ status: 'created', assetId: asset.id });
      expect(jobs.jobs.length).toBeGreaterThan(0);
      expect(ctx.getMock(JobRepository).queue).not.toHaveBeenCalled();
    });
    const restored = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    expect(restored.details.isFavorite).toBe(true);
    expect(restored.details.description).toBe('Own older backup');
    expect(restored.details.albums.map(({ id }) => id)).toContain(album.id);
    expect(restored.details.faces.map(({ personId }) => personId)).toContain(person.personGroupId);
    expect(restored.details.tags).toEqual(saved.details.tags);
    expect(restored.details.edits).toEqual(saved.details.edits);
  });

  it('makes a deleted item, its album and its person again, with the details it had', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { user: friend } = await ctx.newUser();
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      isFavorite: true,
      visibility: AssetVisibility.Archive,
      originalFileName: 'IMG_1.jpg',
    });
    await ctx.newExif({ assetId: asset.id, description: 'Lake morning', rating: 4, latitude: 46.5, longitude: 7.9 });
    const { tag } = await ctx.newTag({ userId: user.id, value: 'Trips' });
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Lake house' }, [asset.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: friend.id, role: AlbumUserRole.Viewer });
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Jamie' });
    // FL-1643: what the owner kept about the person comes back with them
    const profile = {
      deathDate: '2019-03-01',
      notes: 'Loved the lake house.',
      birthDatePrecision: null,
      deathDatePrecision: 'month' as const,
    };
    await ctx.get(PersonRepository).upsertProfile({ ownerId: user.id, personGroupId: person.personGroupId! }, profile);
    await ctx.newAssetFace({
      assetId: asset.id,
      personGroupId: person.personGroupId,
      boundingBoxX1: 1,
      boundingBoxY1: 2,
      boundingBoxX2: 30,
      boundingBoxY2: 40,
      imageWidth: 100,
      imageHeight: 80,
    });
    await ctx.newEdits(asset.id, {
      edits: [{ action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 50, height: 40 } }],
    } as never);

    const backedUp = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    const albums = await index.getAlbumRecords([album.id]);
    const people = Object.fromEntries(
      await index.getPersonRecords([{ ownerId: user.id, personId: person.personGroupId! }]),
    );
    expect(people[person.personGroupId!].profile).toEqual(profile);

    // deleted for good: the item, its album and its person
    await defaultDatabase.deleteFrom('asset').where('id', '=', asset.id).execute();
    await ctx.get(AlbumRepository).delete(album.id);
    await ctx.get(PersonRepository).delete([person.personGroupId!], user.id);
    await ctx.get(PersonRepository).deleteGroups([person.personGroupId!]);

    const outcome = await sut.recreate({
      assetId: asset.id,
      ownerId: user.id,
      record: backedUp.record,
      details: backedUp.details,
      sha256: sha('restored'),
      size: 100,
      originalPath: '/data/library/IMG_1.jpg',
      sidecarPath: '/data/library/IMG_1.jpg.xmp',
      people,
    });
    await expect(
      sut.restoreAlbum({ albumId: album.id, album: albums.get(album.id), memberIds: [asset.id] }),
    ).resolves.toBe('created');

    expect(outcome).toEqual({ status: 'created', assetId: asset.id });
    const restored = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    expect(restored).toEqual(backedUp);
    await expect(index.getAlbumRecords([album.id])).resolves.toEqual(albums);
    await expect(
      ctx.get(PersonRepository).getByGroupId({ ownerId: user.id, personGroupId: person.personGroupId! }),
    ).resolves.toMatchObject({ name: 'Jamie' });
    const restoredProfile = await ctx
      .get(PersonRepository)
      .getProfile({ ownerId: user.id, personGroupId: person.personGroupId! });
    expect(restoredProfile).toMatchObject({
      notes: profile.notes,
      birthDatePrecision: null,
      deathDatePrecision: 'month',
    });
    expect(new Date(restoredProfile!.deathDate!).toISOString().slice(0, 10)).toBe(profile.deathDate);
    expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
      name: JobName.AssetExtractMetadata,
      data: { id: asset.id },
    });
  });

  // FL-1643: a restore that stopped after making a person and before their profile finds the person there next time
  it.each([
    { kept: false, notes: 'From the backup' },
    { kept: true, notes: 'Kept in the library' },
  ])('gives a person who is still there the profile they lack (has one already: $kept)', async ({ kept, notes }) => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Jamie' });
    const personId = person.personGroupId!;
    await ctx.newAssetFace({
      assetId: asset.id,
      personGroupId: personId,
      boundingBoxX1: 1,
      boundingBoxY1: 2,
      boundingBoxX2: 30,
      boundingBoxY2: 40,
      imageWidth: 100,
      imageHeight: 80,
    });
    const saved = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    const record = (await index.getPersonRecords([{ ownerId: user.id, personId }])).get(personId)!;
    const people = {
      [personId]: {
        ...record,
        profile: {
          deathDate: '2019-03-01',
          notes: 'From the backup',
          birthDatePrecision: null,
          deathDatePrecision: null,
        },
      },
    };
    if (kept) {
      await ctx.get(PersonRepository).upsertProfile({ ownerId: user.id, personGroupId: personId }, { notes });
    }
    await defaultDatabase.deleteFrom('asset').where('id', '=', asset.id).execute();

    await expect(
      sut.recreate({
        assetId: asset.id,
        ownerId: user.id,
        record: saved.record,
        details: saved.details,
        sha256: sha('profile'),
        size: 12,
        originalPath: asset.originalPath,
        sidecarPath: null,
        people,
      }),
    ).resolves.toEqual({ status: 'created', assetId: asset.id });

    const profile = await ctx.get(PersonRepository).getProfile({ ownerId: user.id, personGroupId: personId });
    expect(profile).toMatchObject({ notes });
    expect(profile!.deathDate === null).toBe(kept);
  });

  it('gives a deleted item back as the item its owner already has with the same file', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id, checksum: Buffer.from(sha('same'), 'hex') });
    const record = (await index.getAssetDetails([asset.id])).get(asset.id)!.record;

    await expect(
      sut.recreate({
        assetId: randomUUID(),
        ownerId: user.id,
        record,
        details: undefined,
        sha256: sha('same'),
        size: 1,
        originalPath: '/data/library/copy.jpg',
        sidecarPath: null,
        people: {},
      }),
    ).resolves.toEqual({ status: 'duplicate', assetId: asset.id });
  });

  it('never gives an item to an account that is gone', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const record = (await index.getAssetDetails([asset.id])).get(asset.id)!.record;

    await expect(
      sut.recreate({
        assetId: randomUUID(),
        ownerId: randomUUID(),
        record,
        details: undefined,
        sha256: sha('orphan'),
        size: 1,
        originalPath: '/data/library/orphan.jpg',
        sidecarPath: null,
        people: {},
      }),
    ).resolves.toEqual({ status: 'no-owner' });
  });

  it('fills in only empty details, or replaces the ones that differ', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await ctx.newExif({ assetId: asset.id, description: 'Edited later', rating: null });
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Summer' }, []);
    const current = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    expect(current.details).not.toHaveProperty('note');
    const backup = {
      ...current.details,
      isFavorite: true,
      visibility: 'archive' as const,
      rating: 5,
      note: 'Ask Nora',
      description: 'Lake morning',
      tags: ['Trips/Lake'],
      albums: [{ id: album.id, name: 'Summer' }],
    };

    await expect(
      sut.putBack({
        assetId: asset.id,
        ownerId: user.id,
        type: current.record.type,
        current: current.details,
        backup,
        mode: 'fill',
        people: {},
      }),
    ).resolves.toBe(true);
    const filled = (await index.getAssetDetails([asset.id])).get(asset.id)!.details;
    expect(filled).toMatchObject({
      isFavorite: true,
      visibility: 'timeline',
      rating: 5,
      note: 'Ask Nora',
      description: 'Edited later',
      tags: ['Trips/Lake'],
      albums: [{ id: album.id, name: 'Summer' }],
    });

    await sut.putBack({
      assetId: asset.id,
      ownerId: user.id,
      type: current.record.type,
      current: filled,
      backup,
      mode: 'replace',
      people: {},
    });
    const replaced = (await index.getAssetDetails([asset.id])).get(asset.id)!.details;
    expect(replaced).toMatchObject({ visibility: 'archive', description: 'Lake morning', rating: 5 });

    await expect(
      sut.putBack({
        assetId: asset.id,
        ownerId: user.id,
        type: current.record.type,
        current: replaced,
        backup,
        mode: 'keep',
        people: {},
      }),
    ).resolves.toBe(false);
  });

  // FL-2490: a note that needed the PIN never lands on an item that opens without it
  it.each(['fill', 'replace'] as const)('puts a Locked item’s note back only behind the PIN (%s)', async (mode) => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { tag } = await ctx.newTag({ userId: user.id, value: 'Private' });
    const assets = ctx.get(AssetRepository);
    const suppression = { tagIds: [tag.id], personIds: [], petIds: [], scope: 'owned' };
    await ctx.database
      .insertInto('user_metadata')
      .values({ userId: user.id, key: UserMetadataKey.Preferences, value: { privacy: { suppression } } } as never)
      .execute();
    await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [asset.id] });
    await assets.setNote(asset.id, 'Ask Nora');
    const read = async () => (await index.getAssetDetails([asset.id])).get(asset.id)!;
    const { details: backup, record } = await read();
    expect(backup).toMatchObject({ visibility: 'timeline', note: 'Ask Nora', noteLocked: true });

    const clear = async () => {
      await assets.setNote(asset.id, '');
      await ctx.database.deleteFrom('tag_asset').where('assetId', '=', asset.id).execute();
    };
    const putBack = async (details: typeof backup) =>
      sut.putBack({
        assetId: asset.id,
        ownerId: user.id,
        type: record.type,
        current: (await read()).details,
        backup: details,
        mode,
        people: {},
      });
    await clear();
    await putBack({ ...backup, tags: [] });
    await expect(assets.getNote(asset.id)).resolves.toBe('');
    // the tag that hides it comes back with it
    await putBack(backup);
    await expect(assets.getNote(asset.id)).resolves.toBe('Ask Nora');

    await clear();
    await putBack({ ...backup, noteLocked: undefined, visibility: 'locked', tags: [] });
    await expect(assets.getNote(asset.id)).resolves.toBe(mode === 'replace' ? 'Ask Nora' : '');
  });

  it('adds the members an album lost back to it', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { album } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Kept' }, []);

    await expect(sut.restoreAlbum({ albumId: album.id, album: undefined, memberIds: [asset.id] })).resolves.toBe(
      'updated',
    );
    expect((await index.getAssetDetails([asset.id])).get(asset.id)!.details.albums).toEqual([
      { id: album.id, name: 'Kept' },
    ]);
    // a deleted album the backup does not describe cannot be made again
    await expect(sut.restoreAlbum({ albumId: randomUUID(), album: undefined, memberIds: [] })).resolves.toBeNull();
  });

  // FL-2014: two owners sharing one person group each keep and restore their own name and profile
  it('restores each owner’s own name and profile when two owners share a person group', async () => {
    const { ctx, sut, index } = setup();
    const { user: first } = await ctx.newUser();
    const { user: second } = await ctx.newUser({ clusterGroupId: first.clusterGroupId });
    const { asset: firstAsset } = await ctx.newAsset({ ownerId: first.id });
    const { asset: secondAsset } = await ctx.newAsset({ ownerId: second.id });
    const { person: firstPerson } = await ctx.newPerson({ ownerId: first.id, name: 'Mom' });
    const personId = firstPerson.personGroupId!;
    const personRepo = ctx.get(PersonRepository);
    await personRepo.create({
      ownerId: second.id,
      personGroupId: personId,
      name: 'Linda',
      birthDate: '1954-04-12',
      isHidden: false,
      isFavorite: true,
    });
    await personRepo.upsertProfile(
      { ownerId: first.id, personGroupId: personId },
      {
        deathDate: '2021-06-01',
        notes: 'First owner private notes',
        birthDatePrecision: null,
        deathDatePrecision: 'month',
      },
    );
    await personRepo.upsertProfile(
      { ownerId: second.id, personGroupId: personId },
      {
        deathDate: '2021-06-15',
        notes: 'Second owner private notes',
        birthDatePrecision: 'year',
        deathDatePrecision: null,
      },
    );
    await ctx.newAssetFace({
      assetId: firstAsset.id,
      personGroupId: personId,
      boundingBoxX1: 1,
      boundingBoxY1: 2,
      boundingBoxX2: 30,
      boundingBoxY2: 40,
      imageWidth: 100,
      imageHeight: 80,
    });
    await ctx.newAssetFace({
      assetId: secondAsset.id,
      personGroupId: personId,
      boundingBoxX1: 5,
      boundingBoxY1: 6,
      boundingBoxX2: 35,
      boundingBoxY2: 45,
      imageWidth: 100,
      imageHeight: 80,
    });

    const firstBackup = (await index.getAssetDetails([firstAsset.id])).get(firstAsset.id)!;
    const secondBackup = (await index.getAssetDetails([secondAsset.id])).get(secondAsset.id)!;
    const people = Object.fromEntries(
      await index.getPersonRecords([
        { ownerId: first.id, personId },
        { ownerId: second.id, personId },
      ]),
    );
    expect(Object.keys(people)).toHaveLength(2);

    await defaultDatabase.deleteFrom('asset').where('id', 'in', [firstAsset.id, secondAsset.id]).execute();
    await defaultDatabase.deleteFrom('person').where('personGroupId', '=', personId).execute();
    await defaultDatabase.deleteFrom('person_group').where('id', '=', personId).execute();

    await expect(
      sut.recreate({
        assetId: firstAsset.id,
        ownerId: first.id,
        record: firstBackup.record,
        details: firstBackup.details,
        sha256: sha('shared-first'),
        size: 10,
        originalPath: firstAsset.originalPath,
        sidecarPath: null,
        people,
      }),
    ).resolves.toEqual({ status: 'created', assetId: firstAsset.id });

    await expect(
      sut.recreate({
        assetId: secondAsset.id,
        ownerId: second.id,
        record: secondBackup.record,
        details: secondBackup.details,
        sha256: sha('shared-second'),
        size: 10,
        originalPath: secondAsset.originalPath,
        sidecarPath: null,
        people,
      }),
    ).resolves.toEqual({ status: 'created', assetId: secondAsset.id });

    await expect(personRepo.getByGroupId({ ownerId: first.id, personGroupId: personId })).resolves.toMatchObject({
      name: 'Mom',
    });
    await expect(personRepo.getByGroupId({ ownerId: second.id, personGroupId: personId })).resolves.toMatchObject({
      name: 'Linda',
    });
    await expect(personRepo.getProfile({ ownerId: first.id, personGroupId: personId })).resolves.toMatchObject({
      notes: 'First owner private notes',
      deathDatePrecision: 'month',
    });
    await expect(personRepo.getProfile({ ownerId: second.id, personGroupId: personId })).resolves.toMatchObject({
      notes: 'Second owner private notes',
      birthDatePrecision: 'year',
    });
  });

  // FL-2014: replace-mode Buddy restore clears a later birthDatePrecision when backup has an exact birthDate and no profile
  it('clears birthDatePrecision in replace-mode Buddy restore when the backup has no profile', async () => {
    const { ctx, sut, index } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    const { person } = await ctx.newPerson({
      ownerId: user.id,
      name: 'Nana',
      birthDate: new Date('1931-05-14T00:00:00Z'),
    });
    const personId = person.personGroupId!;
    const personRepo = ctx.get(PersonRepository);
    await personRepo.upsertProfile(
      { ownerId: user.id, personGroupId: personId },
      { birthDatePrecision: 'year', notes: 'Kept notes', deathDate: '2019-03-01', deathDatePrecision: 'month' },
    );
    await personRepo.update({ ownerId: user.id, personGroupId: personId, birthDate: '1931-01-01' });

    const current = (await index.getAssetDetails([asset.id])).get(asset.id)!;
    const face = {
      personId,
      box: [1, 2, 30, 40] as [number, number, number, number],
      imageWidth: 100,
      imageHeight: 80,
      isHidden: false,
    };
    const backup = { ...current.details, faces: [face] };
    const people = {
      [personId]: {
        ownerId: user.id,
        name: 'Nana',
        birthDate: '1931-05-14',
        isHidden: false,
        isFavorite: false,
      },
    };
    const replaced = new Set<string>();

    await defaultDatabase.transaction().execute(async (trx) => {
      await sut.putBack(
        {
          assetId: asset.id,
          ownerId: user.id,
          type: current.record.type,
          current: current.details,
          backup,
          mode: 'replace',
          people,
        },
        {
          db: trx,
          ownerId: user.id,
          jobs: [],
          buddyPeople: true,
          buddyPeopleMode: 'replace',
          buddyPeopleReplaced: replaced,
        },
      );
    });

    const updatedPerson = await personRepo.getByGroupId({ ownerId: user.id, personGroupId: personId });
    expect(new Date(updatedPerson!.birthDate!).toISOString().slice(0, 10)).toBe('1931-05-14');
    const updatedProfile = await personRepo.getProfile({ ownerId: user.id, personGroupId: personId });
    expect(updatedProfile).toMatchObject({
      birthDatePrecision: null,
      notes: 'Kept notes',
      deathDatePrecision: 'month',
    });
    expect(replaced.has(`${user.id}:${personId}`)).toBe(true);
  });
});
