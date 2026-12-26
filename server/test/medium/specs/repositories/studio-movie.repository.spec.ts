import type { Kysely } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { AssetType, AssetVisibility } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StudioMovieRepository } from 'src/repositories/studio-movie.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

describe(StudioMovieRepository.name, () => {
  let database: Kysely<DB>;

  beforeAll(async () => {
    database = await getKyselyDB();
  });

  it('reads one person’s usable photos, the best of each month first', async () => {
    const { ctx } = newMediumService(BaseService, {
      database,
      real: [AssetRepository, PersonRepository],
      mock: [LoggingRepository],
    });
    const sut = new StudioMovieRepository(database);
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Ava', birthDate: '2015-03-04' });

    const photo = async (day: string, faceHeight: number, asset: Record<string, unknown> = {}) => {
      const { asset: created } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Image,
        localDateTime: new Date(`${day}T12:00:00.000Z`),
        ...asset,
      });
      await ctx.newAssetFace({
        assetId: created.id,
        personGroupId: person.personGroupId,
        imageWidth: 1000,
        imageHeight: 500,
        boundingBoxX1: 400,
        boundingBoxY1: 100,
        boundingBoxX2: 500,
        boundingBoxY2: 100 + faceHeight,
      });
      return created.id;
    };

    const small = await photo('2020-06-02', 100);
    const large = await photo('2020-06-01', 200);
    const nextYear = await photo('2021-01-31', 150);
    await photo('2022-01-01', 30); // face too small to line up
    await photo('2022-01-01', 200, { visibility: AssetVisibility.Locked });
    await photo('2022-01-01', 200, { deletedAt: new Date() });
    await photo('2022-01-01', 200, { type: AssetType.Video });
    await photo('2022-01-01', 200, { ownerId: other.id });
    const turned = await photo('2022-01-01', 200); // its face was measured before it was turned
    const brightened = await photo('2023-01-01', 200);
    await database
      .insertInto('asset_edit')
      .values([
        { assetId: turned, action: AssetEditAction.Rotate, parameters: { angle: 90 }, sequence: 0 },
        { assetId: brightened, action: AssetEditAction.AutoEnhance, parameters: { enabled: true }, sequence: 0 },
      ])
      .execute();

    await expect(sut.getYearsPerson(user.id, person.personGroupId)).resolves.toEqual({
      name: 'Ava',
      birthDate: '2015-03-04',
      birthIsGuess: false,
    });
    await database
      .insertInto('person_profile')
      .values({ ownerId: user.id, personId: person.personGroupId, birthDatePrecision: 'about' })
      .execute();
    await expect(sut.getYearsPerson(user.id, person.personGroupId)).resolves.toMatchObject({ birthIsGuess: true });
    await expect(sut.getYearsPerson(other.id, person.personGroupId)).resolves.toBeUndefined();

    const candidates = await sut.getYearsCandidates(person.personGroupId, user.id);
    expect(candidates.map(({ assetId }) => assetId)).toEqual([large, nextYear, brightened, small]);
    expect(candidates[0]).toEqual(
      expect.objectContaining({ day: '2020-06-01', aspect: 2, bestScore: null, eyesOpen: null }),
    );
    expect(candidates[0].face).toEqual({ x: 0.4, y: 0.2, width: expect.closeTo(0.1), height: expect.closeTo(0.4) });
  });

  it('thins a source over the limit across its months, keeping the best of each (FL-2454)', async () => {
    const { ctx } = newMediumService(BaseService, {
      database,
      real: [AlbumRepository, AssetRepository, MemoryRepository],
      mock: [LoggingRepository],
    });
    const sut = new StudioMovieRepository(database);
    const { user } = await ctx.newUser();
    const photo = async (day: string, isFavorite = false) => {
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        type: AssetType.Image,
        isFavorite,
        fileCreatedAt: new Date(`${day}T12:00:00.000Z`),
      });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });
      return asset.id;
    };
    const january = [await photo('2026-01-01'), await photo('2026-01-02'), await photo('2026-01-03', true)];
    const june = await photo('2026-06-10');
    const december = await photo('2026-12-30');
    const ids = [...january, june, december];
    const best = [january[2], june, december];

    const { album } = await ctx.newAlbum({ ownerId: user.id });
    const { memory } = await ctx.newMemory({ ownerId: user.id });
    for (const assetId of ids) {
      await ctx.newAlbumAsset({ albumId: album.id, assetId });
      await ctx.newMemoryAsset({ memoryId: memory.id, assetId });
    }

    // the end of the year stays, and the movie's items come back oldest first
    await expect(sut.getMovieAssets(ids, user.id, {}, 3).then((rows) => rows.map(({ id }) => id))).resolves.toEqual(
      best,
    );
    await expect(sut.getAlbumAssetIds(album.id, 3).then((rows) => rows.toSorted())).resolves.toEqual(best.toSorted());
    await expect(sut.getMemoryAssetIds(memory.id, 3).then((rows) => rows.toSorted())).resolves.toEqual(best.toSorted());
    await expect(sut.getAlbumAssetIds(album.id)).resolves.toHaveLength(5);
  });
});
