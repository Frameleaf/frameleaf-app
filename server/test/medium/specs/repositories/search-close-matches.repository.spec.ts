import { Kysely, sql } from 'kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { SMART_SEARCH_COUNT_CAP } from 'src/dtos/search.dto.js';
import { AssetVisibility, LibraryScope, VectorIndex } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { SearchRepository, type SmartRankOptions } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { SearchService } from 'src/services/search.service.js';
import { countCloseMatches } from 'src/utils/search-relevance.js';
import { newMediumService } from 'test/medium.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = () =>
  newMediumService(SearchService, {
    database: defaultDatabase,
    real: [
      AccessRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      SystemMetadataRepository,
      SearchRepository,
      PartnerRepository,
    ],
    mock: [LoggingRepository],
  });

const DIMENSIONS = 768;

// Unit vector at the given cosine distance from the query (axis 0), bending toward `axis` so
// different assets stay distinct.
const atDistance = (distance: number, axis = 1) => {
  const cos = 1 - distance;
  const values = Array.from({ length: DIMENSIONS }, () => 0);
  values[0] = cos;
  values[axis] = Math.sqrt(1 - cos * cos);
  return `[${values.join(',')}]`;
};

const query = atDistance(0);

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe('close matches of a search by meaning (FL-1393)', () => {
  /** A library with one embedded photo at each distance, and a Locked one at each of `hidden`. */
  const library = async (distances: number[], hidden: number[] = []) => {
    const { ctx } = setup();
    const { user } = await ctx.newUser();
    const repository = ctx.get(SearchRepository);
    let axis = 1;
    for (const distance of distances) {
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });
      await repository.upsert(asset.id, atDistance(distance, axis++));
    }
    for (const distance of hidden) {
      const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      await repository.upsert(asset.id, atDistance(distance, axis++));
    }
    return { repository, userId: user.id, ctx };
  };

  // Four lakes around 0.9 and forty unrelated photos spread from 0.97 to 1.048.
  const lakes = [0.9, 0.91, 0.92, 0.925];
  const others = Array.from({ length: 40 }, (_, index) => 0.97 + index * 0.002);

  it('returns each result with the distance it was ranked by, closest first', async () => {
    const { repository, userId } = await library([...others, ...lakes]);

    const { items } = await repository.searchSmart({ page: 1, size: 10 }, { userIds: [userId], embedding: query });

    const distances = items.map(({ searchDistance }) => Number(searchDistance));
    expect(distances.slice(0, 4)).toEqual(lakes.map((distance) => expect.closeTo(distance, 4)));
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
  });

  it('pages through the ranking, a described photo keeping the place its words earn (FL-1655)', async () => {
    const { repository, userId, ctx } = await library([0.9, 0.91, 0.92, 0.93]);
    // farthest by look (0.95), first once its description names the search
    const { asset: named } = await ctx.newAsset({ ownerId: userId });
    await ctx.newExif({ assetId: named.id, description: 'lake house' });
    await repository.upsert(named.id, atDistance(0.95, 700));

    const scope = { userIds: [userId], lockedOwnerId: userId, viewingUserId: userId };
    const page = (skip: number) =>
      repository.searchSmartV3({ take: 2, skip }, { filter: {}, embedding: query, query: 'lake house' }, scope);
    const pages = [await page(0), await page(2), await page(4)];

    expect(pages.map(({ hasNextPage }) => hasNextPage)).toEqual([true, true, false]);
    const items = pages.flatMap(({ items }) => items);
    expect(new Set(items.map(({ id }) => id)).size).toBe(5);
    expect(items[0].id).toBe(named.id);
    const distances = items.map(({ searchDistance }) => Number(searchDistance));
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
  });

  describe('a library larger than a first page ranks (FL-2439)', () => {
    const embedding = query;
    /** `count` photos, each a little farther than the one before, and one named by its words past them all. */
    const large = async (count: number) => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const step = 0.1 / count;
      await sql`
        with added as (
          insert into asset ("ownerId", type, "originalPath", "originalFileName", checksum, "checksumAlgorithm",
            "fileCreatedAt", "fileModifiedAt", "localDateTime")
          select ${user.id}::uuid, 'IMAGE', '/' || i, i::text, sha256((${user.id} || i)::bytea), 'sha1', now(), now(), now()
          from generate_series(1, ${count}::int) i returning id, "originalFileName"::int as i
        ), exif as (
          insert into asset_exif ("assetId", description) select id, '' from added
        )
        insert into smart_search ("assetId", embedding)
        select id, (array[1 - d, sqrt(1 - (1 - d) ^ 2)] || array_fill(0::float8, array[${DIMENSIONS - 2}::int]))::vector
        from added cross join lateral (select 0.8 + i * ${step}::float8 as d) distance
      `.execute(defaultDatabase);
      const { asset: named } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: named.id, description: 'lake house' });
      await ctx.get(SearchRepository).upsert(named.id, atDistance(0.901));
      const scope = { userIds: [user.id], lockedOwnerId: user.id, viewingUserId: user.id };
      return { repository: ctx.get(SearchRepository), scope, namedId: named.id };
    };

    it('pages through every candidate once, whatever the first page ranked', async () => {
      const { repository, scope, namedId } = await large(400);
      const ids: string[] = [];
      for (let skip = 0, more = true; more; skip += 90) {
        const page = await repository.searchSmartV3(
          { take: 90, skip },
          { filter: {}, embedding, query: 'lake house' },
          scope,
        );
        ids.push(...page.items.map(({ id }) => id));
        more = page.hasNextPage;
      }

      expect(ids).toHaveLength(401);
      expect(new Set(ids).size).toBe(401);
      // past what the first page ranks, so its words put it first on the next
      expect(ids[90]).toBe(namedId);
    });

    it('neither repeats nor drops a photo when the page size changes on the way', async () => {
      const { repository, scope } = await large(400);
      const page = (take: number, skip: number) =>
        repository.searchSmartV3({ take, skip, lead: 90 }, { filter: {}, embedding, query: 'lake house' }, scope);
      const pages = [await page(90, 0), await page(30, 90), await page(300, 120)];
      const ids = pages.flatMap(({ items }) => items.map(({ id }) => id));

      expect(ids).toHaveLength(401);
      expect(new Set(ids).size).toBe(401);
    });

    it('ranks every candidate when the nearest do not fill the page', async () => {
      const { repository, scope, namedId } = await large(400);
      const rank = { embedding, query: 'lake house', line: { unrelated: 0.8, atLeast: 0.81 } };

      const { items, hasNextPage } = await repository.searchSmartV3({ take: 100 }, { filter: {}, ...rank }, scope);

      expect(hasNextPage).toBe(false);
      expect(items.map(({ id }) => id)).toContain(namedId);
      await expect(repository.searchSmartCountV3({ filter: {} }, scope, rank)).resolves.toEqual({
        total: items.length,
        capped: false,
      });
    });

    it('says when there are more matches than it counts', async () => {
      const { repository, scope } = await large(SMART_SEARCH_COUNT_CAP - 1);
      const count = () => repository.searchSmartCountV3({ filter: {} }, scope, { embedding });
      await expect(count()).resolves.toEqual({ total: SMART_SEARCH_COUNT_CAP, capped: false });

      const beyond = await large(SMART_SEARCH_COUNT_CAP);
      await expect(beyond.repository.searchSmartCountV3({ filter: {} }, beyond.scope, { embedding })).resolves.toEqual({
        total: SMART_SEARCH_COUNT_CAP,
        capped: true,
      });
    });

    it('reads the index into memory and leaves no extension behind', async () => {
      const { ctx } = setup();
      const logger = ctx.getMock(LoggingRepository);
      await ctx.get(DatabaseRepository).prewarm(VectorIndex.Clip);

      expect(logger.warn).not.toHaveBeenCalled();
      const { rows } = await sql`select 1 from pg_extension where extname = 'pg_prewarm'`.execute(defaultDatabase);
      expect(rows).toEqual([]);
    });
  });

  it('measures what an unrelated photo scores, and that splits the lakes from the rest', async () => {
    const { repository, userId } = await library([...others, ...lakes]);

    const unrelated = await repository.getUnrelatedSearchDistance(query, [userId]);
    // The 90th percentile of the 44 distances sits among the farthest of the unrelated photos.
    expect(unrelated).toBeGreaterThan(1.03);
    expect(unrelated).toBeLessThan(1.048);

    const { items } = await repository.searchSmart({ page: 1, size: 100 }, { userIds: [userId], embedding: query });
    expect(
      countCloseMatches(
        items.map(({ searchDistance, visualDistance }) => ({
          searchDistance: Number(searchDistance),
          visualDistance: Number(visualDistance),
        })),
        unrelated,
      ),
    ).toBe(lakes.length);
  });

  it('counts a photo whose description names the search without pushing the look-alikes out', async () => {
    const { repository, userId, ctx } = await library([...others, ...lakes]);
    // Looks only a little like the search (0.95) but its description names it, which ranks it first.
    const { asset: named } = await ctx.newAsset({ ownerId: userId });
    await ctx.newExif({ assetId: named.id, description: 'lake house' });
    await repository.upsert(named.id, atDistance(0.95, 700));

    const { items } = await repository.searchSmart(
      { page: 1, size: 100 },
      { userIds: [userId], embedding: query, query: 'lake house' },
    );
    expect(items[0].id).toBe(named.id);
    expect(Number(items[0].visualDistance)).toBeCloseTo(0.95, 4);
    expect(Number(items[0].searchDistance)).toBeLessThan(0.9);

    const unrelated = await repository.getUnrelatedSearchDistance(query, [userId]);
    expect(
      countCloseMatches(
        items.map(({ searchDistance, visualDistance }) => ({
          searchDistance: Number(searchDistance),
          visualDistance: Number(visualDistance),
        })),
        unrelated,
      ),
    ).toBe(lakes.length + 1);
  });

  it('measures the library the search looked in', async () => {
    // Thirty photos at 1.0 in the photo library; a design library far closer must not move the line.
    const { repository, userId, ctx } = await library(Array.from({ length: 30 }, () => 1));
    for (let index = 0; index < 30; index++) {
      const { asset } = await ctx.newAsset({ ownerId: userId, libraryScope: LibraryScope.Design });
      await repository.upsert(asset.id, atDistance(0.5, 400 + index));
    }

    await expect(repository.getUnrelatedSearchDistance(query, [userId])).resolves.toBeCloseTo(1, 4);
    await expect(repository.getUnrelatedSearchDistance(query, [userId], LibraryScope.Design)).resolves.toBeCloseTo(
      0.5,
      4,
    );
  });

  it('says nothing for a library with too few embedded photos to judge', async () => {
    const { repository, userId } = await library([...lakes, ...others.slice(0, 10)]);

    await expect(repository.getUnrelatedSearchDistance(query, [userId])).resolves.toBeNull();
  });

  it('measures only photos a plain search shows, and only the person’s own', async () => {
    // Thirty visible photos at 1.0; Locked photos and another person's photos far closer must not move it.
    const { repository, userId } = await library(
      Array.from({ length: 30 }, () => 1),
      Array.from({ length: 30 }, () => 0.5),
    );
    await library(Array.from({ length: 30 }, () => 0.5));

    await expect(repository.getUnrelatedSearchDistance(query, [userId])).resolves.toBeCloseTo(1, 4);
  });

  it('never counts photos the person hides from themselves (FL-2114)', async () => {
    const { repository, userId, ctx } = await library(Array.from({ length: 29 }, () => 1));
    const { asset } = await ctx.newAsset({ ownerId: userId, is_nsfw: true });
    await repository.upsert(asset.id, atDistance(1, 700));

    const measure = (hidden?: HiddenContentQueryOptions) =>
      repository.getUnrelatedSearchDistance(query, [userId], LibraryScope.Personal, hidden);
    await expect(measure()).resolves.toBeCloseTo(1, 4);
    await expect(measure({ excludeNsfw: true })).resolves.toBeNull();
  });

  describe('where results end (FL-2114)', () => {
    // what nonsense scores here: no nearer than 0.955, and standing out no more than 0.955 does from 1
    const line = { unrelated: 1.04, atLeast: 0.955, bestUnder: 0.96 };
    const found = async (
      { repository, userId }: Awaited<ReturnType<typeof library>>,
      options: Pick<SmartRankOptions, 'line' | 'query' | 'queryAssetId'>,
    ) => {
      const scope = { userIds: [userId], lockedOwnerId: userId, viewingUserId: userId };
      const rank = { embedding: query, ...options };
      const { items } = await repository.searchSmartV3({ take: 100 }, { filter: {}, ...rank }, scope);
      const legacy = await repository.searchSmart({ page: 1, size: 100 }, { userIds: [userId], ...rank });
      // the count, in either shape, is the number of results
      const counts = [
        await repository.searchSmartCountV3({ filter: {} }, scope, rank),
        await repository.searchSmartCount({ userIds: [userId] }, rank),
      ];
      expect(legacy.items.map(({ id }) => id)).toEqual(items.map(({ id }) => id));
      expect(counts).toEqual(counts.map(() => ({ total: items.length, capped: false })));
      return items.map(({ id }) => id);
    };

    it('keeps what matches and leaves the rest of the library out', async () => {
      const photos = await library([...others, ...lakes]);

      await expect(found(photos, { query: 'lake', line })).resolves.toHaveLength(lakes.length);
      await expect(found(photos, { query: 'lake' })).resolves.toHaveLength(others.length + lakes.length);
    });

    it('finds nothing when the best photo stands out no more than nonsense does, unless its words name it', async () => {
      const photos = await library(others);
      await expect(found(photos, { query: 'zzzzqqq', line })).resolves.toEqual([]);

      const { asset } = await photos.ctx.newAsset({ ownerId: photos.userId });
      await photos.ctx.newExif({ assetId: asset.id, description: 'Our zzzzqqq boat' });
      await photos.repository.upsert(asset.id, atDistance(1.1, 700));
      const { asset: other } = await photos.ctx.newAsset({ ownerId: photos.userId });
      await photos.ctx.newExif({ assetId: other.id, description: 'Our old boat' });
      await photos.repository.upsert(other.id, atDistance(1.1, 701));
      await expect(found(photos, { query: 'zzzzqqq', line })).resolves.toEqual([asset.id]);
    });

    it('counts only what the results can page to', async () => {
      const photos = await library([0.9]);
      const add = async (distance: number, description?: string) => {
        const { asset } = await photos.ctx.newAsset({ ownerId: photos.userId });
        await photos.ctx.newExif({ assetId: asset.id, description: description ?? '' });
        await photos.repository.upsert(asset.id, atDistance(distance, 2));
      };
      for (let index = 1; index < SMART_SEARCH_COUNT_CAP; index++) {
        await add(1.1);
      }
      // its words name the search, but it looks too little like it to be one of the candidates
      await add(1.2, 'lake house');

      await expect(found(photos, { query: 'lake house', line })).resolves.toHaveLength(1);
    }, 60_000);

    it('keeps the photo itself and those like it in a search for similar photos', async () => {
      const photos = await library([0.1, 0.15, 0.3, ...Array.from({ length: 30 }, () => 0.4)]);
      const { asset } = await photos.ctx.newAsset({ ownerId: photos.userId });
      await photos.repository.upsert(asset.id, query);

      const similar = await found(photos, { queryAssetId: asset.id, line: { unrelated: 0.4, atLeast: 0.2 } });
      expect(similar).toHaveLength(3);
      expect(similar[0]).toBe(asset.id);
    });
  });
});
