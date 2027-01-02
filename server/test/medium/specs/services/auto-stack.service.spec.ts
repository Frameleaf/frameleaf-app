import { Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { UserMetadataKey } from 'src/enum.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { AUTO_STACK_STATE_KEY, AutoStackService } from 'src/services/auto-stack.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});

const setup = async () => {
  const { sut, ctx } = newMediumService(AutoStackService, {
    database,
    real: [StackRepository, SystemMetadataRepository, UserRepository],
    mock: [EventRepository, LoggingRepository],
  });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const { user } = await ctx.newUser();
  await ctx.get(UserRepository).upsertMetadata(user.id, {
    key: UserMetadataKey.Preferences,
    value: { autoStack: { enabled: true, rawJpeg: true, filenameSuffixes: ['-Edit'], preferSuffixOnTop: true } },
  });
  /** `burst`: the burst id the camera wrote, when it did. */
  const add = async (originalFileName: string, second = 0, burst?: string) => {
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalFileName,
      fileCreatedAt: new Date(Date.UTC(2026, 5, 1, 10, 0, second)),
    });
    await ctx.newExif({ assetId: asset.id, make: 'Canon', model: 'R5', autoStackId: burst });
    return asset.id;
  };
  const stacks = async () => {
    const rows = await database
      .selectFrom('stack')
      .innerJoin('asset', 'asset.stackId', 'stack.id')
      .innerJoin('asset as top', 'top.id', 'stack.primaryAssetId')
      .select(['top.originalFileName as top', 'stack.isAutomatic', 'stack.autoVersion'])
      .select(
        sql<string[]>`array_agg(asset."originalFileName" ORDER BY asset."originalFileName" COLLATE "C")`.as('names'),
      )
      .where('stack.ownerId', '=', user.id)
      .groupBy(['stack.id', 'top.id'])
      .orderBy('names')
      .execute();
    return rows;
  };
  const run = () => sut.handleAutoStack({ userId: user.id });
  return { ctx, repository: ctx.get(StackRepository), auth: factory.auth({ user }), user, add, stacks, run };
};

/** The photos as the iCloud sync brings them in. */
const linkICloud = async (ownerId: string, assetIds: string[]) => {
  const connection = randomUUID();
  await sql`INSERT INTO icloud_connection(id, "ownerId", label, state)
    VALUES (${connection}::uuid, ${ownerId}::uuid, 'Photos', 'connected')`.execute(database);
  for (const id of assetIds) {
    await sql`INSERT INTO icloud_resource("connectionId", "ownerId", "libraryKey", library, "sourceAssetId", "recordId",
        "resourceKey", role, fingerprint, source, "expectedSize", status, "assetId")
      VALUES (${connection}::uuid, ${ownerId}::uuid, 'private', '{}', ${id}, ${id}, 'resOriginalRes', 'original', ${id},
        '{}', 3, 'finalized', ${id}::uuid)`.execute(database);
  }
};

describe('automatic stacks as photos arrive (FL-2194)', () => {
  it('adds a variant that arrives later to the pair made before it', async () => {
    const { add, stacks, run } = await setup();
    await add('IMG_1.CR3');
    await add('IMG_1.JPG');
    await run();
    expect(await stacks()).toMatchObject([{ top: 'IMG_1.JPG', names: ['IMG_1.CR3', 'IMG_1.JPG'] }]);

    await add('IMG_1-Edit.jpg');
    await run();
    await run();
    expect(await stacks()).toEqual([
      { top: 'IMG_1-Edit.jpg', names: ['IMG_1-Edit.jpg', 'IMG_1.CR3', 'IMG_1.JPG'], isAutomatic: true, autoVersion: 2 },
    ]);
  });

  it('stacks a RAW+JPEG burst as one burst, with later edits of its frames', async () => {
    const { add, stacks, run } = await setup();
    for (const index of [1, 2, 3]) {
      await add(`IMG_${index}.CR3`, index * 10, 'burst');
      await add(`IMG_${index}.JPG`, index * 10, 'burst');
    }
    await run();
    const names = ['IMG_1.CR3', 'IMG_1.JPG', 'IMG_2.CR3', 'IMG_2.JPG', 'IMG_3.CR3', 'IMG_3.JPG'];
    expect(await stacks()).toEqual([{ top: 'IMG_1.JPG', names, isAutomatic: true, autoVersion: 1 }]);

    await add('IMG_2-Edit.jpg', 20);
    await run();
    expect(await stacks()).toMatchObject([{ names: expect.arrayContaining([...names, 'IMG_2-Edit.jpg']) }]);
  });

  it('looks only around photos changed since the last run, and for a library photo in its folder too (FL-2529)', async () => {
    const { ctx, repository, user, add, stacks, run } = await setup();
    const old = await add('OLD_1.CR3');
    await add('OLD_1.JPG');
    await add('IMG_1.CR3', 7200);
    await run();
    expect(await stacks()).toHaveLength(1);

    // as if the run was long ago: nothing of it counts as changed
    await sql`ALTER TABLE asset DISABLE TRIGGER USER`.execute(database);
    await sql`ALTER TABLE asset_exif DISABLE TRIGGER USER`.execute(database);
    try {
      await sql`UPDATE asset SET "updateId" = '00000000-0000-7000-8000-000000000000' WHERE "ownerId" = ${user.id}::uuid`.execute(
        database,
      );
      await sql`UPDATE asset_exif SET "updateId" = '00000000-0000-7000-8000-000000000000'
        WHERE "assetId" IN (SELECT id FROM asset WHERE "ownerId" = ${user.id}::uuid)`.execute(database);
    } finally {
      await sql`ALTER TABLE asset ENABLE TRIGGER USER`.execute(database);
      await sql`ALTER TABLE asset_exif ENABLE TRIGGER USER`.execute(database);
    }
    const since = new Date(Date.now() - 60_000);
    await expect(repository.getAutoStackScope(user.id, since, [])).resolves.toEqual({ hours: [], folders: [] });
    await expect(repository.getAutoStackScope(user.id, since, [old])).resolves.toMatchObject({
      hours: expect.arrayContaining([new Date(Date.UTC(2026, 5, 1, 10))]),
    });

    await add('IMG_1.JPG', 7200);
    const scope = await repository.getAutoStackScope(user.id, since, []);
    expect(scope.hours.map((hour) => hour.getUTCHours()).toSorted((a, b) => a - b)).toEqual([11, 12, 13]);
    const candidates = await repository.getAutoStackPairCandidates(user.id, scope);
    expect(candidates.map(({ originalFileName }) => originalFileName).toSorted()).toEqual(['IMG_1.CR3', 'IMG_1.JPG']);
    await run();
    expect(await stacks()).toHaveLength(2);
    expect(await ctx.get(SystemMetadataRepository).get(AUTO_STACK_STATE_KEY)).toMatchObject({
      users: { [user.id]: { retryIds: [] } },
    });

    const library = await database
      .insertInto('library')
      .values({ name: 'Trip', ownerId: user.id, importPaths: ['/mnt/trip'], exclusionPatterns: [] })
      .returning('id')
      .executeTakeFirstOrThrow();
    const inFolder = async (originalFileName: string, hour: number) => {
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        libraryId: library.id,
        originalFileName,
        originalPath: `/mnt/trip/${originalFileName}`,
        fileCreatedAt: new Date(Date.UTC(2026, 6, 1, hour)),
      });
      return asset.id;
    };
    const first = await inFolder('DSC_1.NEF', 1);
    await inFolder('DSC_1.JPG', 20);
    const folder = await repository.getAutoStackScope(user.id, new Date(Date.now() + 60_000), [first]);
    expect(folder.folders).toEqual(['/mnt/trip/']);
    expect(await repository.getAutoStackPairCandidates(user.id, folder)).toHaveLength(2);
  });

  it('never adds to a stack its owner made, or changed by choosing its top or taking a photo out', async () => {
    const { repository, auth, user, add, stacks, run } = await setup();
    const manual = [await add('IMG_1.CR3'), await add('IMG_1.JPG')];
    await repository.create({ ownerId: user.id }, manual);
    await add('IMG_2.CR3', 10);
    const top = await add('IMG_2.JPG', 10);
    await add('IMG_3.CR3', 20);
    await add('IMG_3.JPG', 20);
    const taken = await add('IMG_3-Edit.jpg', 20);
    await run();
    const stackOf = async (id: string) =>
      (await database.selectFrom('asset').select('stackId').where('id', '=', id).executeTakeFirstOrThrow()).stackId!;
    await repository.update(await stackOf(top), { primaryAssetId: top, autoVersion: null });
    const third = await stackOf(taken);
    const jpeg = await database
      .selectFrom('asset')
      .select('id')
      .where('stackId', '=', third)
      .where('originalFileName', '=', 'IMG_3.JPG')
      .executeTakeFirstOrThrow();
    await repository.removeMember(third, jpeg.id, auth);
    const before = await stacks();

    await add('IMG_1-Edit.jpg', 0);
    await add('IMG_2-Edit.jpg', 10);
    await add('IMG_3_2-Edit.jpg', 20);
    await add('IMG_3.DNG', 20);
    await run();
    expect(await stacks()).toEqual(before);
  });

  it('stacks a burst the iCloud sync brought in, and leaves its pairs to the sync', async () => {
    const { user, add, stacks, run } = await setup();
    const ids = [
      await add('IMG_1.HEIC', 0, 'burst'),
      await add('IMG_2.HEIC', 1, 'burst'),
      await add('IMG_9.CR3', 60),
      await add('IMG_9.JPG', 60),
    ];
    await linkICloud(user.id, ids);
    await run();
    expect(await stacks()).toMatchObject([{ names: ['IMG_1.HEIC', 'IMG_2.HEIC'], autoVersion: 1 }]);
  });
});
