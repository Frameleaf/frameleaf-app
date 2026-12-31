import { Kysely, sql } from 'kysely';
import {
  SearchDescriptionStatus,
  SearchFacetField,
  SearchHistogramGranularity,
  SearchSensitivity,
  SearchSuggestionType,
} from 'src/dtos/search.dto.js';
import {
  AlbumUserRole,
  AssetLockReason,
  AssetMetadataKey,
  AssetOrder,
  AssetType,
  AssetVisibility,
  ImageEnrichmentFilter,
  SearchOrderField,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { BestPhotosRepository } from 'src/repositories/best-photos.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { SearchService } from 'src/services/search.service.js';
import { type HiddenContentFilter, emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createSearchHarness = (database?: Kysely<DB>) =>
  newMediumService(SearchService, {
    database: database ?? sharedDb,
    real: [
      AccessRepository,
      AlbumRepository,
      AssetRepository,
      ConfigRepository,
      DatabaseRepository,
      MapRepository,
      PartnerOriginRepository,
      PartnerRepository,
      PersonRepository,
      SearchRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [LoggingRepository],
  });

type SearchHarnessCtx = ReturnType<typeof createSearchHarness>['ctx'];
type SearchAuth = Parameters<SearchService['searchMetadata']>[0];
type SearchMetadataRequest = Parameters<SearchService['searchMetadata']>[1];

const querySortedAssetIds = async (
  service: SearchService,
  auth: SearchAuth,
  request: SearchMetadataRequest,
): Promise<string[]> => {
  const result = await service.searchMetadata(auth, request);
  return result.assets.items.map((item) => item.id).toSorted();
};

const queryIdsByEnrichment = async (
  service: SearchService,
  ownerId: string,
  enrichment: ImageEnrichmentFilter,
): Promise<string[]> => {
  const result = await service.searchMetadata(factory.auth({ user: { id: ownerId } }), {
    imageEnrichment: enrichment,
  });
  return result.assets.items.map((item) => item.id);
};

const buildNsfwEnrichment = (flagged: boolean, review?: { action: string; isNsfw: boolean }) => ({
  nsfwDetection: {
    status: 'success',
    result: {
      isNsfw: flagged,
      score: flagged ? 0.95 : 0.05,
      labels: { explicit: flagged ? 0.95 : 0.05 },
    },
    ...(review ? { review } : {}),
  },
});

const buildHiddenRule = (
  ownerId: string,
  overrides: Partial<Pick<HiddenContentFilter, 'tagIds' | 'personIds' | 'petIds' | 'includeNsfw'>> = {},
): HiddenContentFilter => ({
  userId: ownerId,
  includeNsfw: overrides.includeNsfw ?? true,
  tagIds: overrides.tagIds ?? [],
  personIds: overrides.personIds ?? [],
  petIds: overrides.petIds ?? [],
  scope: 'owned',
});

const createAssetWithExif = async (
  ctx: SearchHarnessCtx,
  assetDto: Parameters<SearchHarnessCtx['newAsset']>[0],
  exifFields: Omit<Parameters<SearchHarnessCtx['newExif']>[0], 'assetId'>,
) => {
  const { asset } = await ctx.newAsset(assetDto);
  await ctx.newExif({ assetId: asset.id, ...exifFields });
  return asset;
};

const recordBestPhotoScore = (assetId: string, ownerId: string, score: number) =>
  sharedDb
    .insertInto('asset_best_photo_score')
    .values({ assetId, ownerId, score, scoreVersion: 1, computedAt: new Date() })
    .execute();

const utcMidnight = (isoDate: string) => new Date(`${isoDate}T00:00:00.000Z`);

beforeAll(async () => {
  sharedDb = await getActiveForkKyselyDB();
});

describe(SearchService.name, () => {
  it('constructs the search service with medium test repositories', () => {
    const { sut } = createSearchHarness();
    expect(sut).toBeDefined();
  });

  describe('large asset and random asset queries', () => {
    it('returns large assets ordered from largest byte size to smallest', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const byteSizes = [12_334, 599, 123_456];
      const created = [];
      for (const fileSizeInByte of byteSizes) {
        created.push(await createAssetWithExif(ctx, { ownerId: user.id }, { fileSizeInByte }));
      }

      const viewerAuth = factory.auth({ user: { id: user.id } });
      await expect(sut.searchLargeAssets(viewerAuth, {})).resolves.toEqual([
        expect.objectContaining({ id: created[2].id }),
        expect.objectContaining({ id: created[0].id }),
        expect.objectContaining({ id: created[1].id }),
      ]);
    });

    it('omits locked items from random sampling in a standard session', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

      const results = await sut.searchRandom(factory.auth({ user: { id: user.id } }), {});
      expect(results).toHaveLength(0);
    });
  });

  describe('search suggestions', () => {
    it('excludes blank EXIF strings while retaining null when includeNull is enabled', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      await createAssetWithExif(ctx, { ownerId: user.id }, { make: 'Canon' });
      await createAssetWithExif(ctx, { ownerId: user.id }, { make: '' });

      const values = await sut.getSearchSuggestions(factory.auth({ user: { id: user.id } }), {
        type: SearchSuggestionType.CAMERA_MAKE,
        includeNull: true,
      });

      expect(values).toEqual(['Canon', null]);
    });
  });

  describe('stacking and session visibility filters', () => {
    it('omits all members of a stack when withStacked is false', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const { asset: lead } = await ctx.newAsset({ ownerId: user.id });
      const { asset: member } = await ctx.newAsset({ ownerId: user.id });
      const { asset: standalone } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newStack({ ownerId: user.id }, [lead.id, member.id]);

      const page = await sut.searchMetadata(factory.auth({ user: { id: user.id } }), { withStacked: false });
      expect(page.assets.items).toHaveLength(1);
      expect(page.assets.items[0].id).toBe(standalone.id);
    });

    describe('locked visibility handling with withStacked disabled', () => {
      it('hides locked items during an ordinary session', async () => {
        const { sut, ctx } = createSearchHarness();
        const { user } = await ctx.newUser();

        await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

        const page = await sut.searchMetadata(factory.auth({ user: { id: user.id } }), { withStacked: false });
        expect(page.assets.items).toHaveLength(0);
      });

      it('exposes locked items during an elevated session', async () => {
        const { sut, ctx } = createSearchHarness();
        const { user } = await ctx.newUser();

        await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });

        const elevatedAuth = factory.auth({ user: { id: user.id }, session: { hasElevatedPermission: true } });
        const page = await sut.searchMetadata(elevatedAuth, { withStacked: false });
        expect(page.assets.items).toHaveLength(1);
      });
    });
  });

  describe('album scope authorization', () => {
    it('includes media from an album shared directly with the requester', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user: recipient } = await ctx.newUser();
      const { user: owner } = await ctx.newUser();

      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await ctx.newAlbumUser({ albumId: album.id, userId: recipient.id, role: AlbumUserRole.Editor });

      const page = await sut.searchMetadata(factory.auth({ user: { id: recipient.id } }), { albumIds: [album.id] });
      expect(page.assets.items).toHaveLength(1);
    });

    it('rejects queries for an unshared partner album even when partner sharing is active', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();

      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });

      const { asset } = await ctx.newAsset({ ownerId: partner.id });
      const { album } = await ctx.newAlbum({ ownerId: partner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });

      await expect(
        sut.searchMetadata(factory.auth({ user: { id: viewer.id } }), { albumIds: [album.id] }),
      ).rejects.toThrow('Not found or no album.read access');
    });
  });

  describe('statistics and person filtering', () => {
    it('counts assets associated with the requested personGroupId', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { person } = await ctx.newPerson({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });

      const stats = await sut.searchStatistics(factory.auth({ user: { id: user.id } }), {
        personIds: [person.personGroupId],
      });
      expect(stats).toEqual({ total: 1 });
    });

    it('returns a zero total when no media contains the requested person', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });

      const stats = await sut.searchStatistics(factory.auth({ user: { id: user.id } }), {
        personIds: [person.personGroupId],
      });
      expect(stats).toEqual({ total: 0 });
    });

    it('never counts a partner locked asset when querying locked statistics in an elevated session', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();

      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });
      await ctx.newAsset({ ownerId: partner.id, visibility: AssetVisibility.Locked });

      const elevatedAuth = factory.auth({ user: { id: viewer.id }, session: { hasElevatedPermission: true } });
      const stats = await sut.searchStatistics(elevatedAuth, { visibility: AssetVisibility.Locked });
      expect(stats).toEqual({ total: 0 });
    });
  });

  describe('partner locked asset isolation', () => {
    const seedPartnerFixture = async (ctx: SearchHarnessCtx) => {
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });

      const viewerLocked = await createAssetWithExif(
        ctx,
        { ownerId: viewer.id, visibility: AssetVisibility.Locked },
        { fileSizeInByte: 1000 },
      );
      const partnerPublic = await createAssetWithExif(ctx, { ownerId: partner.id }, { fileSizeInByte: 1000 });
      const partnerLocked = await createAssetWithExif(
        ctx,
        { ownerId: partner.id, visibility: AssetVisibility.Locked },
        { fileSizeInByte: 1000 },
      );

      const elevatedAuth = factory.auth({ user: { id: viewer.id }, session: { hasElevatedPermission: true } });
      return { viewer, partner, viewerLocked, partnerPublic, partnerLocked, elevatedAuth };
    };

    it('returns only the requester locked item in an elevated metadata query and omits partner rows', async () => {
      const { sut, ctx } = createSearchHarness();
      const { elevatedAuth, viewerLocked, partnerPublic, partnerLocked } = await seedPartnerFixture(ctx);

      const page = await sut.searchMetadata(elevatedAuth, {});
      const returnedIds = page.assets.items.map((item) => item.id);

      // FL-326: partner rows are never searched directly; shared items arrive as copies in the viewer library.
      expect(returnedIds).toEqual([viewerLocked.id]);
      expect(returnedIds).not.toContain(partnerPublic.id);
      expect(returnedIds).not.toContain(partnerLocked.id);
    });

    it('excludes partner locked items from elevated statistics, random sampling, and large asset results', async () => {
      const { sut, ctx } = createSearchHarness();
      const { elevatedAuth, partnerLocked } = await seedPartnerFixture(ctx);

      await expect(sut.searchStatistics(elevatedAuth, {})).resolves.toEqual({ total: 1 });

      const sampled = await sut.searchRandom(elevatedAuth, { size: 50 });
      expect(sampled.map((item) => item.id)).not.toContain(partnerLocked.id);

      const largest = await sut.searchLargeAssets(elevatedAuth, { size: 50 });
      expect(largest.map((item) => item.id)).not.toContain(partnerLocked.id);
    });

    it('never exposes partner locked items even inside a shared album', async () => {
      const { sut, ctx } = createSearchHarness();
      const { viewer, partner, elevatedAuth, partnerPublic, partnerLocked } = await seedPartnerFixture(ctx);

      const { album } = await ctx.newAlbum({ ownerId: partner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: partnerPublic.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: partnerLocked.id });
      await ctx.newAlbumUser({ albumId: album.id, userId: viewer.id, role: AlbumUserRole.Editor });

      const albumResults = await sut.searchMetadata(elevatedAuth, { albumIds: [album.id] });
      expect(albumResults.assets.items.map((item) => item.id)).toEqual([partnerPublic.id]);

      const lockedAlbumResults = await sut.searchMetadata(elevatedAuth, {
        albumIds: [album.id],
        visibility: AssetVisibility.Locked,
      });
      expect(lockedAlbumResults.assets.items).toEqual([]);
    });
  });

  describe('structured pagination, privacy, and enrichment', () => {
    it('paginates structured metadata queries while enforcing privacy and enrichment filters consistently', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const smaller = await createAssetWithExif(
        ctx,
        { ownerId: user.id, type: AssetType.Image },
        { fileSizeInByte: 1 },
      );
      const larger = await createAssetWithExif(ctx, { ownerId: user.id, type: AssetType.Image }, { fileSizeInByte: 2 });
      const { asset: flaggedNsfw } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Image });
      await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });
      await ctx.newAsset({ ownerId: user.id, type: AssetType.Image, visibility: AssetVisibility.Locked });
      await ctx.newAsset({ ownerId: otherUser.id, type: AssetType.Image });

      await ctx.newMetadata({
        assetId: flaggedNsfw.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true),
      });

      const filteredAuth = { ...factory.auth({ user }), hideNsfwAssets: true };
      const imageFilter = { type: { eq: AssetType.Image } };
      const ascBySize = { field: SearchOrderField.FileSizeInBytes, direction: AssetOrder.Asc };

      const firstPage = await sut.searchMetadata(filteredAuth, {
        filter: imageFilter,
        orderBy: ascBySize,
        size: 1,
      });
      expect(firstPage.assets.items.map((item) => item.id)).toEqual([smaller.id]);
      expect(firstPage.assets.nextCursor).toEqual(expect.any(String));

      const secondPage = await sut.searchMetadata(filteredAuth, {
        filter: imageFilter,
        orderBy: ascBySize,
        size: 1,
        cursor: firstPage.assets.nextCursor!,
      });
      expect(secondPage.assets.items.map((item) => item.id)).toEqual([larger.id]);
      expect(secondPage.assets.nextCursor).toBeNull();

      await expect(sut.searchStatistics(filteredAuth, { filter: imageFilter })).resolves.toEqual({ total: 2 });

      const randomSample = await sut.searchRandom(filteredAuth, { filter: imageFilter });
      expect(randomSample.map((item) => item.id).toSorted()).toEqual([smaller.id, larger.id].toSorted());

      const nsfwOnly = await sut.searchMetadata(factory.auth({ user }), {
        filter: imageFilter,
        imageEnrichment: ImageEnrichmentFilter.Nsfw,
      });
      expect(nsfwOnly.assets.items.map((item) => item.id)).toEqual([flaggedNsfw.id]);
    });
  });

  describe('NSFW hiding and suppressed content controls', () => {
    it('evaluates private ML review state rather than visible tags when hiding NSFW results', async () => {
      const { sut, ctx } = createSearchHarness(await getActiveForkKyselyDB());
      const { user } = await ctx.newUser();

      const { asset: cleanAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: unreviewedFlagged } = await ctx.newAsset({ ownerId: user.id });
      const { asset: reviewedSafe } = await ctx.newAsset({ ownerId: user.id });
      const { asset: reviewedFlagged } = await ctx.newAsset({ ownerId: user.id });
      const { asset: taggedOnly } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({
        assetId: unreviewedFlagged.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true),
      });
      await ctx.newMetadata({
        assetId: reviewedSafe.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true, { action: 'marked-safe', isNsfw: false }),
      });
      await ctx.newMetadata({
        assetId: reviewedFlagged.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(false, { action: 'marked-nsfw', isNsfw: true }),
      });

      const [nsfwTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['nsfw'] });
      await ctx.newTagAsset({ tagIds: [nsfwTag.id], assetIds: [taggedOnly.id] });

      const hidingAuth = { ...factory.auth({ user: { id: user.id } }), hideNsfwAssets: true };
      const hiddenResult = await sut.searchMetadata(hidingAuth, {});
      const visibleIds = hiddenResult.assets.items.map((item) => item.id);

      expect(visibleIds).toEqual(expect.arrayContaining([cleanAsset.id, reviewedSafe.id, taggedOnly.id]));
      expect(visibleIds).not.toContain(unreviewedFlagged.id);
      expect(visibleIds).not.toContain(reviewedFlagged.id);

      const unfilteredResult = await sut.searchMetadata(factory.auth({ user: { id: user.id } }), {});
      expect(unfilteredResult.assets.items.map((item) => item.id)).toEqual(
        expect.arrayContaining([unreviewedFlagged.id, reviewedFlagged.id]),
      );
    });

    it('isolates tag, person, and NSFW suppressed media under suppressedOnly across query shapes', async () => {
      const { sut, ctx } = createSearchHarness(await getActiveForkKyselyDB());
      const { user } = await ctx.newUser();

      const { asset: normalAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: byTag } = await ctx.newAsset({ ownerId: user.id });
      const { asset: byPerson } = await ctx.newAsset({ ownerId: user.id });
      const { asset: byNsfw } = await ctx.newAsset({ ownerId: user.id });

      const [medicalTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['medical'] });
      await ctx.newTagAsset({ tagIds: [medicalTag.id], assetIds: [byTag.id] });

      const { person: hiddenPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Private Person' });
      await ctx.newAssetFace({ assetId: byPerson.id, personGroupId: hiddenPerson.personGroupId });

      await ctx.newMetadata({
        assetId: byNsfw.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true),
      });

      const suppressionRule = buildHiddenRule(user.id, {
        tagIds: [medicalTag.id],
        personIds: [hiddenPerson.personGroupId],
      });
      const standardHiddenAuth = {
        ...factory.auth({ user: { id: user.id } }),
        hideNsfwAssets: true,
        hiddenContent: suppressionRule,
      };
      const elevatedSuppressedAuth = {
        ...factory.auth({ user: { id: user.id } }),
        session: { id: factory.uuid(), hasElevatedPermission: true },
        suppressedContent: suppressionRule,
      };

      for (const queryShape of [{}, { filter: {} }] as const) {
        const normalPage = await sut.searchMetadata(standardHiddenAuth, queryShape);
        expect(normalPage.assets.items.map((item) => item.id)).toEqual([normalAsset.id]);

        const suppressedPage = await sut.searchMetadata(elevatedSuppressedAuth, {
          ...queryShape,
          suppressedOnly: true,
        });
        const suppressedIds = suppressedPage.assets.items.map((item) => item.id);
        expect(suppressedIds).toEqual(expect.arrayContaining([byTag.id, byPerson.id, byNsfw.id]));
        expect(suppressedIds).not.toEqual(expect.arrayContaining([normalAsset.id]));

        await expect(
          sut.searchStatistics(elevatedSuppressedAuth, { ...queryShape, suppressedOnly: true }),
        ).resolves.toEqual({ total: 3 });
      }
    });
  });

  describe('ML image enrichment filters', () => {
    it('classifies NSFW review outcomes, review tags, and enrichment job failures', async () => {
      const { sut, ctx } = createSearchHarness(await getActiveForkKyselyDB());
      const { user } = await ctx.newUser();

      const { asset: pendingNsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: confirmedNsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: clearedSafe } = await ctx.newAsset({ ownerId: user.id });
      const { asset: manuallyTaggedReview } = await ctx.newAsset({ ownerId: user.id });
      const { asset: failedDescription } = await ctx.newAsset({ ownerId: user.id });
      const { asset: failedClassifier } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({
        assetId: pendingNsfw.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true),
      });
      await ctx.newMetadata({
        assetId: confirmedNsfw.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true, { action: 'accepted', isNsfw: true }),
      });
      await ctx.newMetadata({
        assetId: clearedSafe.id,
        key: AssetMetadataKey.MlEnrichment,
        value: buildNsfwEnrichment(true, { action: 'marked-safe', isNsfw: false }),
      });
      await ctx.newMetadata({
        assetId: failedDescription.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { description: { status: 'failed', error: 'model unavailable' } },
      });
      await ctx.newMetadata({
        assetId: failedClassifier.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { nsfwDetection: { status: 'failed', error: 'classifier unavailable' } },
      });

      const [reviewQueueTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['nsfw_review'] });
      await ctx.newTagAsset({ tagIds: [reviewQueueTag.id], assetIds: [manuallyTaggedReview.id] });

      const nsfwIds = await queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.Nsfw);
      expect(nsfwIds).toEqual(expect.arrayContaining([pendingNsfw.id, confirmedNsfw.id]));
      expect(nsfwIds).not.toEqual(expect.arrayContaining([clearedSafe.id]));

      await expect(queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.NsfwReview)).resolves.toEqual(
        expect.arrayContaining([pendingNsfw.id, manuallyTaggedReview.id]),
      );
      await expect(queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.NsfwReviewed)).resolves.toEqual(
        expect.arrayContaining([confirmedNsfw.id, clearedSafe.id]),
      );

      const overridden = await queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.NsfwOverridden);
      expect(overridden).toEqual(expect.arrayContaining([clearedSafe.id]));
      expect(overridden).not.toContain(confirmedNsfw.id);
      expect(overridden).not.toContain(pendingNsfw.id);

      await expect(queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.ImageDescriptionFailed)).resolves.toEqual(
        expect.arrayContaining([failedDescription.id]),
      );
      await expect(queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.NsfwDetectionFailed)).resolves.toEqual(
        expect.arrayContaining([failedClassifier.id]),
      );
    });

    it('finds still images lacking completed enrichment outputs while excluding videos', async () => {
      const { sut, ctx } = createSearchHarness(await getActiveForkKyselyDB());
      const { user } = await ctx.newUser();

      const { asset: unenriched } = await ctx.newAsset({ ownerId: user.id });
      const { asset: describedOnly } = await ctx.newAsset({ ownerId: user.id });
      const { asset: classifiedOnly } = await ctx.newAsset({ ownerId: user.id });
      const { asset: clip } = await ctx.newAsset({ ownerId: user.id, type: AssetType.Video });

      await ctx.newMetadata({
        assetId: describedOnly.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { description: { status: 'success' } },
      });
      await ctx.newMetadata({
        assetId: classifiedOnly.id,
        key: AssetMetadataKey.MlEnrichment,
        value: { nsfwDetection: { status: 'success' } },
      });

      const withoutDescription = await queryIdsByEnrichment(
        sut,
        user.id,
        ImageEnrichmentFilter.MissingImageDescription,
      );
      expect(withoutDescription).toEqual(expect.arrayContaining([unenriched.id, classifiedOnly.id]));
      expect(withoutDescription).not.toContain(describedOnly.id);
      expect(withoutDescription).not.toContain(clip.id);

      const withoutNsfw = await queryIdsByEnrichment(sut, user.id, ImageEnrichmentFilter.MissingNsfwDetection);
      expect(withoutNsfw).toEqual(expect.arrayContaining([unenriched.id, describedOnly.id]));
      expect(withoutNsfw).not.toContain(classifiedOnly.id);
      expect(withoutNsfw).not.toContain(clip.id);
    });
  });

  describe('Explore privacy thresholds and hydration safety (FL-137)', () => {
    it.each(['another owner', 'Locked', 'hidden', 'archived', 'trashed', 'video'] as const)(
      'prevents %s media from satisfying the Explore city threshold',
      async (disqualifiedKind) => {
        const { sut, ctx } = createSearchHarness();
        const { user } = await ctx.newUser();
        const { user: otherUser } = await ctx.newUser();

        const qualifyingIds: string[] = [];
        for (let idx = 0; idx < 4; idx++) {
          const item = await createAssetWithExif(
            ctx,
            { ownerId: user.id, type: AssetType.Image },
            { city: 'Private threshold' },
          );
          qualifyingIds.push(item.id);
        }

        const visibilityByKind =
          disqualifiedKind === 'Locked'
            ? AssetVisibility.Locked
            : disqualifiedKind === 'archived'
              ? AssetVisibility.Archive
              : AssetVisibility.Timeline;

        const disqualified = await createAssetWithExif(
          ctx,
          {
            ownerId: disqualifiedKind === 'another owner' ? otherUser.id : user.id,
            type: disqualifiedKind === 'video' ? AssetType.Video : AssetType.Image,
            visibility: visibilityByKind,
          },
          { city: 'Private threshold' },
        );

        if (disqualifiedKind === 'trashed') {
          await ctx.softDeleteAsset(disqualified.id);
        }

        const [privateTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['Private'] });
        if (disqualifiedKind === 'hidden') {
          await ctx.newTagAsset({ tagIds: [privateTag.id], assetIds: [disqualified.id] });
        }

        const viewerAuth = {
          ...factory.auth({ user }),
          hiddenContent: buildHiddenRule(user.id, { tagIds: [privateTag.id] }),
        };

        const fetchCitySection = async () =>
          (await sut.getExploreData(viewerAuth)).find((section) => section.fieldName === 'exifInfo.city');

        await expect(fetchCitySection()).resolves.toEqual({ fieldName: 'exifInfo.city', items: [] });

        const fifthVisible = await createAssetWithExif(
          ctx,
          { ownerId: user.id, type: AssetType.Image },
          { city: 'Private threshold' },
        );
        qualifyingIds.push(fifthVisible.id);

        const citySection = await fetchCitySection();
        expect(citySection?.items).toHaveLength(1);
        expect(citySection?.items[0].value).toBe('Private threshold');
        expect(qualifyingIds).toContain(citySection?.items[0].data.id);

        await ctx.newMetadata({
          assetId: fifthVisible.id,
          key: AssetMetadataKey.MlEnrichment,
          value: buildNsfwEnrichment(true),
        });
        await expect(fetchCitySection()).resolves.toEqual({ fieldName: 'exifInfo.city', items: [] });
      },
    );

    it.each([
      ['exifInfo.city', 'Locked'],
      ['exifInfo.city', 'suppressed'],
      ['createdAt', 'Locked'],
      ['createdAt', 'suppressed'],
    ] as const)(
      'drops a %s cover item that becomes %s between selection and hydration',
      async (sectionField, privacyChange) => {
        const { sut, ctx } = createSearchHarness();
        const { user } = await ctx.newUser();

        for (let idx = 0; idx < 5; idx++) {
          await createAssetWithExif(ctx, { ownerId: user.id, type: AssetType.Image }, { city: 'Hydration privacy' });
        }

        const [privateTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['Private'] });
        const viewerAuth = {
          ...factory.auth({ user }),
          hiddenContent: buildHiddenRule(user.id, { tagIds: [privateTag.id] }),
        };

        const baseline = await sut.getExploreData(viewerAuth);
        expect(baseline.find((section) => section.fieldName === 'exifInfo.city')?.items).toHaveLength(1);
        expect(baseline.find((section) => section.fieldName === 'createdAt')?.items).toHaveLength(5);

        const assetRepo = ctx.get(AssetRepository);
        const originalHydrate = assetRepo.getByIdsWithAllRelationsButStacks.bind(assetRepo);
        let targetAssetId = '';
        const expectedBatchSize = sectionField === 'exifInfo.city' ? 1 : 5;

        // City and recent sections hydrate concurrently; match by batch cardinality to mutate the target cover in flight.
        const hydrateSpy = vi
          .spyOn(assetRepo, 'getByIdsWithAllRelationsButStacks')
          .mockImplementation(async (...args) => {
            if (!targetAssetId && args[0].length === expectedBatchSize) {
              targetAssetId = args[0][0];
              expect(targetAssetId).toBeDefined();
              if (privacyChange === 'Locked') {
                await assetRepo.lock([targetAssetId], AssetLockReason.Marked, user.id);
              } else {
                await ctx.newTagAsset({ tagIds: [privateTag.id], assetIds: [targetAssetId] });
              }
            }
            return originalHydrate(...args);
          });

        const afterMutation = await sut.getExploreData(viewerAuth);
        hydrateSpy.mockRestore();

        expect(targetAssetId).not.toBe('');
        const targetItems = afterMutation.find((section) => section.fieldName === sectionField)?.items ?? [];
        expect(targetItems).toHaveLength(sectionField === 'exifInfo.city' ? 0 : 4);
        expect(targetItems.map((entry) => entry.data.id)).not.toContain(targetAssetId);

        // An elevated owner session without suppression still sees the item in Explore.
        const unlockedView = await sut.getExploreData(factory.auth({ user, session: { hasElevatedPermission: true } }));
        expect(
          unlockedView.find((section) => section.fieldName === 'createdAt')?.items.map((entry) => entry.data.id),
        ).toContain(targetAssetId);
      },
    );
  });

  describe('city counts and photo city listing (FL-51)', () => {
    it('counts visible timeline photos and videos per city while listing only photo cities', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const seedCityMedia = (city: string, assetDto: Parameters<SearchHarnessCtx['newAsset']>[0]) =>
        createAssetWithExif(ctx, assetDto, { city, latitude: 48.85, longitude: 2.35 });

      await seedCityMedia('Paris', { ownerId: user.id, type: AssetType.Image });
      await seedCityMedia('Paris', { ownerId: user.id, type: AssetType.Video });
      await seedCityMedia('Paris', { ownerId: user.id, visibility: AssetVisibility.Locked });
      await seedCityMedia('Rome', { ownerId: user.id });
      await seedCityMedia('Rome', { ownerId: user.id, deletedAt: new Date() });
      await seedCityMedia('Rome', { ownerId: user.id, visibility: AssetVisibility.Archive });
      await seedCityMedia('Secret', { ownerId: user.id, visibility: AssetVisibility.Locked });
      await seedCityMedia('Lisbon', { ownerId: user.id, type: AssetType.Video });
      await seedCityMedia('Paris', { ownerId: otherUser.id });

      const viewerAuth = factory.auth({ user: { id: user.id } });
      await expect(sut.getCityAssetCounts(viewerAuth)).resolves.toEqual([
        { city: 'Lisbon', count: 1 },
        { city: 'Paris', count: 2 },
        { city: 'Rome', count: 1 },
      ]);

      // Places listing surfaces photo cities only, omitting the video-only Lisbon entry.
      const listedAssets = await sut.getAssetsByCity(viewerAuth);
      expect(listedAssets.map((entry) => entry.exifInfo?.city)).toEqual(['Paris', 'Rome']);
    });
  });

  describe('landmark discovery, covers, and filtering (FL-353)', () => {
    const disneyland = {
      id: 'Q181185',
      name: 'Disneyland',
      kind: 'theme_park',
      latitude: 33.8121,
      longitude: -117.919,
    };
    const eiffelTower = {
      id: 'Q243',
      name: 'Eiffel Tower',
      kind: 'tower',
      latitude: 48.8584,
      longitude: 2.2945,
    };
    // Enclosing area around the theme park and a lower-ranked monument overlapping the tower.
    const disneyResort = {
      id: 'Q1229066',
      name: 'Disneyland Resort',
      kind: 'resort',
      latitude: 33.809,
      longitude: -117.9195,
    };
    const towerPlaque = {
      id: 'Q999001',
      name: 'Tower plaque',
      kind: 'monument',
      latitude: 48.8584,
      longitude: 2.2945,
    };
    const anaheimSpot = {
      latitude: 33.8121,
      longitude: -117.919,
      city: 'Anaheim',
      state: 'California',
      country: 'USA',
    };
    const parisSpot = {
      latitude: 48.8584,
      longitude: 2.2945,
      city: 'Paris',
      state: null,
      country: 'France',
    };

    beforeEach(async () => {
      await sharedDb.deleteFrom('landmark').execute();
      await sharedDb
        .insertInto('landmark')
        .values([
          { ...disneyland, radiusM: 500, rank: 50 },
          { ...eiffelTower, radiusM: 500, rank: 50 },
          { ...disneyResort, radiusM: 2000, rank: 30 },
          { ...towerPlaque, radiusM: 500, rank: 10 },
        ])
        .execute();
    });

    it('lists visited landmarks for only the caller visible media and deduplicates shared covers', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const earlierPark = await createAssetWithExif(
        ctx,
        { ownerId: user.id, localDateTime: new Date('2024-06-03T10:00:00Z') },
        anaheimSpot,
      );
      const latestPark = await createAssetWithExif(
        ctx,
        { ownerId: user.id, localDateTime: new Date('2024-06-05T10:00:00Z') },
        anaheimSpot,
      );
      const parisPhoto = await createAssetWithExif(
        ctx,
        { ownerId: user.id, localDateTime: new Date('2023-01-01T10:00:00Z') },
        parisSpot,
      );

      // Excluded items: trashed, locked, archived, another user's media, and an unmapped coordinate.
      await createAssetWithExif(ctx, { ownerId: user.id, deletedAt: new Date() }, anaheimSpot);
      await createAssetWithExif(ctx, { ownerId: user.id, visibility: AssetVisibility.Locked }, anaheimSpot);
      await createAssetWithExif(ctx, { ownerId: user.id, visibility: AssetVisibility.Archive }, anaheimSpot);
      await createAssetWithExif(ctx, { ownerId: otherUser.id }, anaheimSpot);
      await createAssetWithExif(ctx, { ownerId: user.id }, { latitude: 40, longitude: -100 });

      // Resort retains its broad footprint; plaque is suppressed because the tower always outranks it.
      await expect(sut.getVisitedLandmarks(factory.auth({ user }))).resolves.toEqual([
        {
          ...disneyResort,
          radiusM: 2000,
          assetCount: 2,
          firstTakenAt: '2024-06-03T10:00:00.000Z',
          lastTakenAt: '2024-06-05T10:00:00.000Z',
          coverAssetId: latestPark.id,
          city: 'Anaheim',
          state: 'California',
          country: 'USA',
        },
        {
          ...disneyland,
          radiusM: 500,
          assetCount: 2,
          firstTakenAt: '2024-06-03T10:00:00.000Z',
          lastTakenAt: '2024-06-05T10:00:00.000Z',
          // Since the resort claimed latestPark, the overlapping park selects its next candidate.
          coverAssetId: earlierPark.id,
          city: 'Anaheim',
          state: 'California',
          country: 'USA',
        },
        {
          ...eiffelTower,
          radiusM: 500,
          assetCount: 1,
          firstTakenAt: '2023-01-01T10:00:00.000Z',
          lastTakenAt: '2023-01-01T10:00:00.000Z',
          coverAssetId: parisPhoto.id,
          city: 'Paris',
          state: null,
          country: 'France',
        },
      ]);
    });

    it('drops a kept or shared answer once a photo in it is locked, hidden, trashed or deleted (FL-2501)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
      const kept = await createAssetWithExif(ctx, { ownerId: user.id }, anaheimSpot);
      const search = ctx.get(SearchRepository);
      const read = search.getVisitedLandmarks.bind(search);
      // slow enough to be kept, as on a large library
      const reads = vi.spyOn(search, 'getVisitedLandmarks').mockImplementation(async (...args) => {
        const rows = await read(...args);
        await new Promise((resolve) => setTimeout(resolve, 1050));
        return rows;
      });

      const locked = {
        ...factory.auth({ user }),
        hiddenContent: { ...emptyHiddenContentFilter(user.id), personIds: [person.personGroupId] },
      };
      const unlocked = factory.auth({ user, session: { hasElevatedPermission: true } });
      const count = async (auth: SearchAuth) =>
        (await sut.getVisitedLandmarks(auth)).find(({ id }) => id === disneyland.id)?.assetCount;

      const hide: Record<string, (assetId: string) => Promise<unknown>> = {
        lock: (assetId) =>
          sharedDb.insertInto('asset_lock').values({ assetId, reason: AssetLockReason.Marked }).execute(),
        hide: (assetId) => ctx.newAssetFace({ assetId, personGroupId: person.personGroupId }),
        trash: (id) => sharedDb.updateTable('asset').set({ deletedAt: new Date() }).where('id', '=', id).execute(),
        delete: (id) => sharedDb.deleteFrom('asset').where('id', '=', id).execute(),
      };
      for (const [how, apply] of Object.entries(hide)) {
        const photo = await createAssetWithExif(ctx, { ownerId: user.id }, anaheimSpot);
        expect(await count(locked), how).toBe(2);
        reads.mockClear();
        expect(await count(locked), how).toBe(2);
        expect(reads, 'nothing changed, so the kept answer is used').not.toHaveBeenCalled();

        await apply(photo.id);
        const landmarks = await sut.getVisitedLandmarks(locked);
        expect(landmarks.length).toBeGreaterThan(0);
        expect(
          landmarks.map(({ assetCount, coverAssetId }) => ({ assetCount, coverAssetId })),
          how,
        ).toEqual(landmarks.map(() => ({ assetCount: 1, coverAssetId: kept.id })));

        if (how === 'lock') {
          expect(await count(unlocked)).toBe(2);
          expect(await count(locked)).toBe(1);
        }
        await sharedDb.deleteFrom('asset').where('id', '=', photo.id).execute();
      }

      // locked while the answer is still being read
      const photo = await createAssetWithExif(ctx, { ownerId: user.id }, anaheimSpot);
      const early = count(locked);
      await vi.waitFor(() => expect(reads.mock.results.length).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await hide.lock(photo.id);
      expect(await count(locked)).toBe(1);
      await early;
    }, 60_000);

    describe('cover photo selection (FL-395)', () => {
      const fetchCoverId = async (service: SearchService, ownerId: string, landmarkId: string) =>
        (await service.getVisitedLandmarks(factory.auth({ user: { id: ownerId } }))).find(
          (place) => place.id === landmarkId,
        )?.coverAssetId;

      it('chooses the highest-scored photo at the landmark even when outside the global top 60', async () => {
        const { sut, ctx } = createSearchHarness();
        const { user } = await ctx.newUser();

        const seedScoredPhoto = async (
          exif: Omit<Parameters<SearchHarnessCtx['newExif']>[0], 'assetId'>,
          assetOverrides: Omit<Parameters<SearchHarnessCtx['newAsset']>[0], 'ownerId'> = {},
          score?: number,
        ) => {
          const created = await createAssetWithExif(
            ctx,
            { ownerId: user.id, width: 4000, height: 3000, ...assetOverrides },
            exif,
          );
          if (score !== undefined) {
            await recordBestPhotoScore(created.id, user.id, score);
          }
          return created;
        };

        for (let idx = 0; idx < 61; idx++) {
          await seedScoredPhoto({ latitude: 40, longitude: -100 }, {}, 0.9);
        }

        const topLocal = await seedScoredPhoto(parisSpot, { localDateTime: new Date('2023-01-01T10:00:00Z') }, 0.4);
        await seedScoredPhoto(parisSpot, { localDateTime: new Date('2023-01-02T10:00:00Z') }, 0.2);
        // Unscored newest photo should lose to the scored candidate.
        await seedScoredPhoto(parisSpot, { localDateTime: new Date('2023-01-03T10:00:00Z') });

        const globalTop = await new BestPhotosRepository(sharedDb).getBestPhotos({
          ownerId: user.id,
          limit: 60,
          page: 1,
        });
        expect(globalTop.items.map((item) => item.id)).not.toContain(topLocal.id);
        await expect(fetchCoverId(sut, user.id, eiffelTower.id)).resolves.toBe(topLocal.id);
      });

      it('favors a landscape candidate over a higher-scoring portrait candidate', async () => {
        const { sut, ctx } = createSearchHarness();
        const { user } = await ctx.newUser();

        const portraitShot = await createAssetWithExif(ctx, { ownerId: user.id, width: 3000, height: 4000 }, parisSpot);
        const landscapeShot = await createAssetWithExif(
          ctx,
          { ownerId: user.id, width: 4000, height: 3000 },
          parisSpot,
        );
        await recordBestPhotoScore(portraitShot.id, user.id, 0.9);
        await recordBestPhotoScore(landscapeShot.id, user.id, 0.6);

        await expect(fetchCoverId(sut, user.id, eiffelTower.id)).resolves.toBe(landscapeShot.id);
      });

      it.each(['archived', 'hidden', 'trashed'] as const)(
        'never selects an %s photo as a landmark cover',
        async (excludedState) => {
          const { sut, ctx } = createSearchHarness();
          const { user } = await ctx.newUser();

          const visibleShot = await createAssetWithExif(
            ctx,
            { ownerId: user.id, width: 4000, height: 3000 },
            parisSpot,
          );
          const excludedShot = await createAssetWithExif(
            ctx,
            {
              ownerId: user.id,
              width: 4000,
              height: 3000,
              visibility:
                excludedState === 'archived'
                  ? AssetVisibility.Archive
                  : excludedState === 'hidden'
                    ? AssetVisibility.Hidden
                    : AssetVisibility.Timeline,
              deletedAt: excludedState === 'trashed' ? new Date() : null,
            },
            parisSpot,
          );
          await recordBestPhotoScore(visibleShot.id, user.id, 0.3);
          await recordBestPhotoScore(excludedShot.id, user.id, 0.99);

          await expect(fetchCoverId(sut, user.id, eiffelTower.id)).resolves.toBe(visibleShot.id);
        },
      );
    });

    it('orders per-asset landmarks from highest-ranked point of interest to secondary or enclosing areas', async () => {
      const { ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const towerAsset = await createAssetWithExif(ctx, { ownerId: user.id }, parisSpot);
      const parkAsset = await createAssetWithExif(ctx, { ownerId: user.id }, anaheimSpot);
      const searchRepo = ctx.get(SearchRepository);

      const landmarkNames = async (assetId: string) =>
        (await searchRepo.getAssetLandmarks(assetId)).map((entry) => entry.name);

      await expect(landmarkNames(towerAsset.id)).resolves.toEqual(['Eiffel Tower', 'Tower plaque']);
      await expect(landmarkNames(parkAsset.id)).resolves.toEqual(['Disneyland', 'Disneyland Resort']);
    });

    it('supports inclusive and exclusive landmarkIds metadata filters', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const parkAsset = await createAssetWithExif(ctx, { ownerId: user.id }, anaheimSpot);
      const towerAsset = await createAssetWithExif(ctx, { ownerId: user.id }, parisSpot);
      const { asset: unlocatedAsset } = await ctx.newAsset({ ownerId: user.id });
      const viewerAuth = factory.auth({ user });

      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { landmarkIds: { any: ['Q181185'] } } }),
      ).resolves.toEqual([parkAsset.id]);
      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { landmarkIds: { any: ['Q181185', 'Q243'] } } }),
      ).resolves.toEqual([parkAsset.id, towerAsset.id].toSorted());
      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { landmarkIds: { none: ['Q243'] } } }),
      ).resolves.toEqual([parkAsset.id, unlocatedAsset.id].toSorted());
    });
  });

  describe('search palette predicates (FL-49)', () => {
    it('evaluates case-insensitive camera and lens contains/not-contains predicates and counts', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const sonyShot = await createAssetWithExif(
        ctx,
        { ownerId: user.id },
        { make: 'SONY', model: 'ILCE-7M4', lensModel: 'FE 24-70mm F2.8 GM II' },
      );
      const canonShot = await createAssetWithExif(
        ctx,
        { ownerId: user.id },
        { make: 'Canon', model: 'EOS R5', lensModel: 'RF 15-35mm' },
      );
      const viewerAuth = factory.auth({ user });

      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { make: { like: 'son' } } })).resolves.toEqual([
        sonyShot.id,
      ]);
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { model: { like: 'r5' } } })).resolves.toEqual([
        canonShot.id,
      ]);
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { lensModel: { like: '24-70' } } })).resolves.toEqual(
        [sonyShot.id],
      );

      const { asset: withoutExif } = await ctx.newAsset({ ownerId: user.id });
      // Assets lacking EXIF metadata are preserved by negative substring filters.
      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { lensModel: { notLike: '24-70' } } }),
      ).resolves.toEqual([canonShot.id, withoutExif.id].toSorted());
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { make: { notLike: 'son' } } })).resolves.toEqual(
        [canonShot.id, withoutExif.id].toSorted(),
      );
      await expect(sut.searchStatistics(viewerAuth, { filter: { make: { like: 'o' } } })).resolves.toEqual({
        total: 2,
      });
    });

    it('detects panoramas by projection or extension and screenshots by filename or camera-less PNG (FL-349)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const seedStill = async (
        originalFileName: string,
        exif: { projectionType?: string; make?: string; model?: string },
      ) => {
        const created = await createAssetWithExif(ctx, { ownerId: user.id, originalFileName }, { make: null, ...exif });
        return created.id;
      };

      const equirectPano = await seedStill('PANO_0001.jpg', { projectionType: 'EQUIRECTANGULAR' });
      const cylindricalPano = await seedStill('PANO_0002.jpg', { projectionType: 'CYLINDRICAL' });
      const instaPano = await seedStill('IMG_0003.insp', {});
      const androidShot = await seedStill('Screenshot_20260101-101010_Maps.jpg', {});
      const macShot = await seedStill('Screen Shot 2026-01-01 at 10.10.10.png', { make: 'Apple' });
      const iosPng = await seedStill('IMG_0004.PNG', {});
      const standardPhoto = await seedStill('IMG_0005.HEIC', { make: 'Apple', model: 'iPhone 17 Pro' });
      const nikonPng = await seedStill('DSC_0006.png', { make: 'NIKON', model: 'Z 8' });

      const screenVideo = await createAssetWithExif(
        ctx,
        { ownerId: user.id, originalFileName: 'Screen Recording 2026.mov', type: AssetType.Video },
        { projectionType: 'EQUIRECTANGULAR' },
      );

      const viewerAuth = factory.auth({ user });
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { isPanorama: { eq: true } } })).resolves.toEqual(
        [equirectPano, cylindricalPano, instaPano].toSorted(),
      );
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { isScreenshot: { eq: true } } })).resolves.toEqual(
        [androidShot, macShot, iosPng].toSorted(),
      );
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { isScreenshot: { eq: false } } })).resolves.toEqual(
        [equirectPano, cylindricalPano, instaPano, standardPhoto, nikonPng, screenVideo.id].toSorted(),
      );
      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { isPanorama: { eq: false }, isScreenshot: { eq: false } } }),
      ).resolves.toEqual([standardPhoto, nikonPng, screenVideo.id].toSorted());
      await expect(
        querySortedAssetIds(sut, viewerAuth, {
          filter: { or: [{ isPanorama: { eq: true } }, { isScreenshot: { eq: true } }] },
        }),
      ).resolves.toEqual([equirectPano, cylindricalPano, instaPano, androidShot, macShot, iosPng].toSorted());
    });

    it('filters by capture mediaKinds, bridges scanned panorama/screenshot flags, and aggregates facets (FL-1284)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const seedMediaKind = async (mediaKinds: string[] | null, originalFileName = 'IMG_0001.HEIC') => {
        const created = await createAssetWithExif(ctx, { ownerId: user.id, originalFileName }, { mediaKinds });
        return created.id;
      };

      const slowMotion = await seedMediaKind(['slow-motion']);
      const portraitSelfie = await seedMediaKind(['portrait', 'selfie']);
      const scannedPano = await seedMediaKind(['panorama']);
      const scannedScreenshot = await seedMediaKind(['screenshot'], 'IMG_0002.HEIC');
      const emptyKinds = await seedMediaKind([]);
      const nullKinds = await seedMediaKind(null);
      const viewerAuth = factory.auth({ user });

      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { mediaKinds: { any: ['portrait', 'slow-motion'] } } }),
      ).resolves.toEqual([slowMotion, portraitSelfie].toSorted());
      await expect(
        querySortedAssetIds(sut, viewerAuth, { filter: { mediaKinds: { all: ['portrait', 'selfie'] } } }),
      ).resolves.toEqual([portraitSelfie]);
      await expect(
        querySortedAssetIds(sut, viewerAuth, {
          filter: { mediaKinds: { none: ['slow-motion', 'panorama', 'screenshot'] } },
        }),
      ).resolves.toEqual([portraitSelfie, emptyKinds, nullKinds].toSorted());

      // Boolean panorama/screenshot shortcuts also recognize scanned mediaKinds entries.
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { isPanorama: { eq: true } } })).resolves.toEqual([
        scannedPano,
      ]);
      await expect(querySortedAssetIds(sut, viewerAuth, { filter: { isScreenshot: { eq: true } } })).resolves.toEqual([
        scannedScreenshot,
      ]);

      const facetResult = await sut.searchFacets(viewerAuth, { facets: [SearchFacetField.MediaKinds] });
      expect(facetResult.facets[0].counts).toEqual(
        expect.arrayContaining([
          { value: 'slow-motion', count: 1 },
          { value: 'portrait', count: 1 },
          { value: 'selfie', count: 1 },
          { value: 'panorama', count: 1 },
          { value: 'screenshot', count: 1 },
        ]),
      );
      expect(facetResult.facets[0].counts).toHaveLength(5);
    });

    it('counts where photos are, whose they show, and what is known of them, for the viewer only (FL-2484)', async () => {
      const { sut, ctx } = createSearchHarness();
      const [{ user }, { user: other }] = [await ctx.newUser(), await ctx.newUser()];
      const db = ctx.database;
      const exif = { city: 'Calgary', state: 'Alberta', country: 'Canada', latitude: 51.09, longitude: -114.18 };
      const photo = async (values: object = {}, asset: object = {}) =>
        (await createAssetWithExif(ctx, { ownerId: user.id, ...asset }, values)).id;
      const enrich = (assetId: string, value: object) =>
        db
          .insertInto('asset_metadata')
          .values({ assetId, key: AssetMetadataKey.MlEnrichment, value: value as never })
          .execute();
      const described = (description: string) => ({
        description: { status: 'success', appliedDescriptionHash: 'hash', result: { description } },
      });

      const generated = await photo({ ...exif, description: 'AI description: A lake.' });
      await enrich(generated, { ...described('A lake.'), nsfwDetection: { status: 'success' } });
      const both = await photo({ ...exif, description: 'Our lake\n\nAI description: A lake.' });
      await enrich(both, { ...described('A lake.'), nsfwDetection: { status: 'failed' } });
      const written = await photo({ description: 'By hand' }, { is_nsfw: true });
      await enrich(written, { description: { status: 'failed' }, nsfwDetection: { status: 'success' } });
      const missing = await photo({ description: ' ' }, { visibility: AssetVisibility.Archive, is_nsfw: true });
      await enrich(missing, { nsfwDetection: { status: 'success', review: { action: 'marked-nsfw' } } });
      const locked = await photo({ ...exif, state: 'Secret' }, { visibility: AssetVisibility.Locked });

      await sql`insert into asset_community ("assetId", "communityId", name) values (${generated}, 1, 'Bowness'), (${locked}, 2, 'Hidden')
        on conflict ("assetId") do update set name = excluded.name`.execute(db);
      const places = await db
        .insertInto('user_place')
        .values([
          { ownerId: user.id, name: 'Home', latitude: 51.09, longitude: -114.18, radiusMeters: 200 },
          { ownerId: other.id, name: 'Theirs', latitude: 51.09, longitude: -114.18, radiusMeters: 200 },
        ])
        .returning(['id', 'ownerId'])
        .execute();
      const home = places.find(({ ownerId }) => ownerId === user.id)!.id;

      const { album: trips } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trips' }, [missing]);
      const { album: lake } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Lake', parentId: trips.id }, [
        generated,
        both,
        locked,
      ]);
      await ctx.newAlbum({ ownerId: user.id, albumName: 'Private', isLocked: true }, [generated]);
      await ctx.newAlbum({ ownerId: other.id, albumName: 'Not mine' }, [generated]);

      const viewer = factory.auth({ user });
      const all = Object.values(SearchFacetField);
      const { facets } = await sut.searchFacets(viewer, { filter: {}, facets: all });
      const countsOf = (name: SearchFacetField) =>
        Object.fromEntries(
          facets.find(({ fieldName }) => fieldName === name)!.counts.map(({ value, count }) => [value, count]),
        );

      expect(countsOf(SearchFacetField.State)).toEqual({ Alberta: 2 });
      expect(countsOf(SearchFacetField.Community)).toEqual({ Bowness: 1 });
      expect(countsOf(SearchFacetField.NamedPlaces)).toEqual({ [home]: 2 });
      expect(countsOf(SearchFacetField.Visibility)).toEqual({ timeline: 3, archive: 1 });
      expect(countsOf(SearchFacetField.Albums)).toEqual({ [lake.id]: 2, [trips.id]: 1 });
      expect(countsOf(SearchFacetField.AlbumSubtrees)).toEqual({ [lake.id]: 2, [trips.id]: 3 });
      expect(countsOf(SearchFacetField.DescriptionStatus)).toEqual({ generated: 2, written: 2, missing: 1, failed: 1 });
      expect(countsOf(SearchFacetField.Sensitivity)).toEqual({
        flagged: 2,
        'needs-review': 1,
        reviewed: 1,
        overridden: 1,
        failed: 1,
        'not-checked': 1,
      });

      // each count is what its filter finds, and the two kinds combine
      const find = (filter: object) => querySortedAssetIds(sut, viewer, { filter });
      for (const status of Object.values(SearchDescriptionStatus)) {
        await expect(find({ descriptionStatus: { any: [status] } })).resolves.toHaveLength(
          countsOf(SearchFacetField.DescriptionStatus)[status],
        );
      }
      for (const state of Object.values(SearchSensitivity)) {
        await expect(find({ sensitivity: { any: [state] } })).resolves.toHaveLength(
          countsOf(SearchFacetField.Sensitivity)[state],
        );
      }
      await expect(
        find({ descriptionStatus: { any: ['written'] }, sensitivity: { any: ['needs-review', 'failed'] } }),
      ).resolves.toEqual([both, written].toSorted());
      await expect(find({ descriptionStatus: { none: ['generated'] } })).resolves.toEqual(
        [written, missing].toSorted(),
      );

      // somebody else sees none of it
      const theirs = await sut.searchFacets(factory.auth({ user: other }), { filter: {}, facets: all });
      expect(theirs.total).toBe(0);
      expect(theirs.facets.flatMap(({ counts }) => counts)).toEqual([]);
    });

    it('counts as a timeline with stacks together shows, when asked (FL-2484)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const viewer = factory.auth({ user });
      const inCity = async (city: string) =>
        (
          await createAssetWithExif(
            ctx,
            { ownerId: user.id, localDateTime: new Date('2025-07-04T10:00:00Z') },
            { city, country: 'Canada' },
          )
        ).id;
      await inCity('Vancouver');
      const [cover, behind] = [await inCity('Vancouver'), await inCity('Vancouver')];
      await ctx.newStack({ ownerId: user.id }, [cover, behind]);
      // behind a cover from somewhere else, so the grid narrowed to Vancouver never shows it
      const [elsewhere, hiddenBehind] = [await inCity('Banff'), await inCity('Vancouver')];
      await ctx.newStack({ ownerId: user.id }, [elsewhere, hiddenBehind]);
      const shared = await inCity('Vancouver');
      await sql`insert into asset_origin ("assetId", "ownerId", "rootOwnerId", "partnerSharedById")
        values (${shared}, ${user.id}, ${user.id}, ${user.id})`.execute(ctx.database);

      const shown = async (options: { withStacked?: boolean; withPartners?: boolean }, filter: object = {}) => {
        const buckets = await ctx
          .get(AssetRepository)
          .getTimeBuckets({ userIds: [user.id], visibility: AssetVisibility.Timeline, ...options, filter }, viewer);
        return buckets.reduce((sum, { count }) => sum + Number(count), 0);
      };
      const cities = async (options: object) => {
        const { total, facets } = await sut.searchFacets(viewer, {
          filter: {},
          facets: [SearchFacetField.City],
          ...options,
        });
        return { total, ...Object.fromEntries(facets[0].counts.map(({ value, count }) => [value, count])) };
      };
      const vancouver = { city: { eq: 'Vancouver' } };

      await expect(cities({})).resolves.toEqual({ total: 6, Vancouver: 5, Banff: 1 });
      await expect(shown({}, vancouver)).resolves.toBe(5);
      await expect(cities({ collapseStacks: true })).resolves.toEqual({ total: 4, Vancouver: 3, Banff: 1 });
      await expect(shown({ withStacked: true }, vancouver)).resolves.toBe(3);
      await expect(cities({ collapseStacks: true, withPartners: false })).resolves.toEqual({
        total: 3,
        Vancouver: 2,
        Banff: 1,
      });
      await expect(shown({ withStacked: true, withPartners: false }, vancouver)).resolves.toBe(2);

      const months = (options: object) =>
        sut.searchHistogram(viewer, { filter: vancouver, granularity: SearchHistogramGranularity.Month, ...options });
      await expect(months({})).resolves.toMatchObject({ total: 5 });
      await expect(months({ collapseStacks: true, withPartners: false })).resolves.toMatchObject({ total: 2 });
    });

    it('counts Locked photos as Locked, and names Locked albums, only while Locked is open (FL-2484)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const photo = async (visibility = AssetVisibility.Timeline) =>
        (await createAssetWithExif(ctx, { ownerId: user.id, visibility }, { city: null })).id;
      const [open, marked, filed] = [await photo(), await photo(), await photo(AssetVisibility.Archive)];
      await ctx.database
        .insertInto('asset_lock')
        .values([marked, filed].map((assetId) => ({ assetId, reason: AssetLockReason.Marked })))
        .execute();
      const { album: trips } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Trips' }, [open]);
      const { album: secret } = await ctx.newAlbum(
        { ownerId: user.id, albumName: 'Secret', parentId: trips.id, isLocked: true },
        [marked],
      );

      const closed = factory.auth({ user });
      const opened = factory.auth({ user, session: { hasElevatedPermission: true } });
      const app = { ...opened, oauthApp: { grantId: 'grant' } } as unknown as typeof opened;
      const names = [SearchFacetField.Visibility, SearchFacetField.Albums, SearchFacetField.AlbumSubtrees];
      const counts = async (auth: typeof opened) => {
        const { facets } = await sut.searchFacets(auth, { filter: {}, facets: names });
        return facets.map((facet) => Object.fromEntries(facet.counts.map(({ value, count }) => [value, count])));
      };

      await expect(counts(closed)).resolves.toEqual([{ timeline: 1 }, { [trips.id]: 1 }, { [trips.id]: 1 }]);
      // each photo under what is stored as well, which is what choosing Timeline or Archive finds then
      const inside = { [trips.id]: 2, [secret.id]: 1 };
      await expect(counts(opened)).resolves.toEqual([
        { timeline: 2, archive: 1, locked: 2 },
        { [trips.id]: 1, [secret.id]: 1 },
        inside,
      ]);
      const find = (filter: object) => querySortedAssetIds(sut, opened, { filter });
      await expect(find({ visibility: { eq: AssetVisibility.Locked } })).resolves.toEqual([marked, filed].toSorted());
      await expect(find({ albumSubtreeIds: { any: [trips.id] } })).resolves.toEqual([open, marked].toSorted());
      // a connected app is never told of a Locked album
      expect((await counts(app)).slice(1)).toEqual([{ [trips.id]: 1 }, { [trips.id]: 1 }]);
    });

    it('names no partner album the viewer turned off (FL-2484)', async () => {
      const { sut, ctx } = createSearchHarness();
      const [{ user }, { user: partner }] = [await ctx.newUser(), await ctx.newUser()];
      const { id } = await createAssetWithExif(ctx, { ownerId: user.id }, { city: null });
      const { album: mine } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Mine' }, []);
      const { album: theirs } = await ctx.newAlbum({ ownerId: user.id, albumName: 'Theirs', parentId: mine.id }, [id]);
      await sql`insert into album_origin ("albumId", "ownerId", "rootOwnerId", "partnerSharedById")
        values (${theirs.id}, ${user.id}, ${partner.id}, ${partner.id})`.execute(ctx.database);
      const albums = async () => {
        const { facets } = await sut.searchFacets(factory.auth({ user }), {
          filter: {},
          facets: [SearchFacetField.Albums, SearchFacetField.AlbumSubtrees],
        });
        return facets.map(({ counts }) =>
          counts.map(({ label }) => String(label)).toSorted((a, b) => a.localeCompare(b)),
        );
      };

      await expect(albums()).resolves.toEqual([['Theirs'], ['Mine', 'Theirs']]);
      await ctx.database
        .insertInto('user_metadata')
        .values({
          userId: user.id,
          key: UserMetadataKey.Preferences,
          value: { albums: { showPartnerAlbums: false } },
        } as never)
        .execute();
      await expect(albums()).resolves.toEqual([[], ['Mine']]);
    });

    it('aligns localDateTime filtering with monthly histogram buckets separately from UTC takenAt', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      // Captured at 23:30 local on July 31, crossing into August 1 in UTC.
      const { asset: boundaryJuly } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2026-08-01T05:30:00.000Z'),
        localDateTime: new Date('2026-07-31T23:30:00.000Z'),
      });
      const { asset: midAugust } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2026-08-12T10:00:00.000Z'),
        localDateTime: new Date('2026-08-12T12:00:00.000Z'),
      });

      const viewerAuth = factory.auth({ user });
      const augustRange = {
        gte: new Date('2026-08-01T00:00:00.000Z'),
        lt: new Date('2026-09-01T00:00:00.000Z'),
      };

      const localFiltered = await sut.searchMetadata(viewerAuth, { filter: { localDateTime: augustRange } });
      expect(localFiltered.assets.items.map((item) => item.id)).toEqual([midAugust.id]);

      const histogram = await sut.searchHistogram(viewerAuth, {
        filter: { localDateTime: augustRange },
        granularity: 'month' as never,
      });
      expect(histogram.total).toBe(1);

      const utcFiltered = await sut.searchMetadata(viewerAuth, { filter: { takenAt: augustRange } });
      expect(utcFiltered.assets.items.map((item) => item.id).toSorted()).toEqual(
        [boundaryJuly.id, midAugust.id].toSorted(),
      );
    });

    it('matches year- and decade-accurate photos across overlapping date windows and takenDecade (FL-936)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();

      const seedDatedScan = async (isoTimestamp: string, dateAccuracy?: 'year' | 'decade') => {
        const created = await createAssetWithExif(
          ctx,
          {
            ownerId: user.id,
            fileCreatedAt: new Date(isoTimestamp),
            localDateTime: new Date(isoTimestamp),
            ...(dateAccuracy ? { dateAccuracy } : {}),
          },
          { make: 'Epson' },
        );
        return created.id;
      };

      const decade1970s = await seedDatedScan('1970-01-01T00:00:00.000Z', 'decade');
      const year1975 = await seedDatedScan('1975-01-01T00:00:00.000Z', 'year');
      const year1969 = await seedDatedScan('1969-01-01T00:00:00.000Z', 'year');
      const exactJuly1976 = await seedDatedScan('1976-07-04T12:00:00.000Z');
      const exactMarch1982 = await seedDatedScan('1982-03-01T12:00:00.000Z');

      const viewerAuth = factory.auth({ user });
      const searchIds = (request: SearchMetadataRequest) => querySortedAssetIds(sut, viewerAuth, request);

      // Summer 1975 overlaps both the year 1975 and the 1970s decade despite no exact timestamp inside it.
      const summer1975 = { gte: utcMidnight('1975-06-01'), lt: utcMidnight('1975-09-01') };
      await expect(searchIds({ filter: { takenAt: summer1975 } })).resolves.toEqual([decade1970s, year1975].toSorted());
      await expect(searchIds({ filter: { localDateTime: summer1975 } })).resolves.toEqual(
        [decade1970s, year1975].toSorted(),
      );
      await expect(searchIds({ takenAfter: summer1975.gte, takenBefore: summer1975.lt })).resolves.toEqual(
        [decade1970s, year1975].toSorted(),
      );

      // Calendar year 1976 overlaps the 1970s decade and exactJuly1976, excluding year1975.
      await expect(
        searchIds({ filter: { takenAt: { gte: utcMidnight('1976-01-01'), lt: utcMidnight('1977-01-01') } } }),
      ).resolves.toEqual([decade1970s, exactJuly1976].toSorted());

      // Upper boundary checks: the 1970s decade ends right before 1980-01-01T00:00:00.000Z.
      await expect(searchIds({ filter: { takenAt: { gte: utcMidnight('1980-01-01') } } })).resolves.toEqual([
        exactMarch1982,
      ]);
      await expect(searchIds({ filter: { takenAt: { gt: new Date('1979-12-31T23:59:59.999Z') } } })).resolves.toEqual([
        exactMarch1982,
      ]);
      await expect(searchIds({ filter: { takenAt: { gte: new Date('1979-12-31T23:59:59.000Z') } } })).resolves.toEqual(
        [decade1970s, exactMarch1982].toSorted(),
      );

      // Lower boundary check: the 1970s decade does not start before 1970-01-01.
      await expect(searchIds({ filter: { takenAt: { lt: utcMidnight('1970-01-01') } } })).resolves.toEqual([year1969]);

      await expect(searchIds({ filter: { takenDecade: { eq: 1970 } } })).resolves.toEqual(
        [decade1970s, year1975, exactJuly1976].toSorted(),
      );
      await expect(searchIds({ filter: { takenDecade: { eq: 1960 } } })).resolves.toEqual([year1969]);
      await expect(searchIds({ filter: { takenDecade: { eq: 1990 } } })).resolves.toEqual([]);
    });
  });

  describe('relational structured filters', () => {
    it('evaluates personCategoryIds with any, all, none, or branches and scopes strictly to caller categories (FL-874)', async () => {
      const { sut, ctx } = createSearchHarness();
      const personRepo = ctx.get(PersonRepository);
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const { person: mum } = await ctx.newPerson({ ownerId: user.id, name: 'Mum' });
      const { person: boss } = await ctx.newPerson({ ownerId: user.id, name: 'Boss' });
      const { person: unnamed } = await ctx.newPerson({ ownerId: user.id, name: '' });

      const { asset: mumOnly } = await ctx.newAsset({ ownerId: user.id });
      const { asset: bossOnly } = await ctx.newAsset({ ownerId: user.id });
      const { asset: mumAndBoss } = await ctx.newAsset({ ownerId: user.id });
      const { asset: unnamedFav } = await ctx.newAsset({ ownerId: user.id, isFavorite: true });
      const { asset: noFaces } = await ctx.newAsset({ ownerId: user.id });

      const faceLinks: Array<[string, string]> = [
        [mumOnly.id, mum.personGroupId],
        [bossOnly.id, boss.personGroupId],
        [mumAndBoss.id, mum.personGroupId],
        [mumAndBoss.id, boss.personGroupId],
        [unnamedFav.id, unnamed.personGroupId],
      ];
      for (const [assetId, personGroupId] of faceLinks) {
        await ctx.newAssetFace({ assetId, personGroupId });
      }

      const familyCat = await personRepo.createCategory({ ownerId: user.id, name: 'Family', color: null });
      const workCat = await personRepo.createCategory({ ownerId: user.id, name: 'Work', color: null });
      await personRepo.setPersonCategories({ ownerId: user.id, personGroupId: mum.personGroupId }, [familyCat.id]);
      await personRepo.setPersonCategories({ ownerId: user.id, personGroupId: boss.personGroupId }, [workCat.id]);

      // Another account's category sharing the same personGroupId must never match the caller's query.
      const { person: foreignMum } = await ctx.newPerson({
        ownerId: otherUser.id,
        personGroupId: mum.personGroupId,
      });
      const foreignFamilyCat = await personRepo.createCategory({ ownerId: otherUser.id, name: 'Family', color: null });
      await personRepo.setPersonCategories({ ownerId: otherUser.id, personGroupId: foreignMum.personGroupId }, [
        foreignFamilyCat.id,
      ]);

      const viewerAuth = factory.auth({ user: { id: user.id } });
      const filterIds = (filter: object) => querySortedAssetIds(sut, viewerAuth, { filter, size: 100 });

      await expect(filterIds({ personCategoryIds: { any: [familyCat.id] } })).resolves.toEqual(
        [mumOnly.id, mumAndBoss.id].toSorted(),
      );
      await expect(filterIds({ personCategoryIds: { any: [familyCat.id, workCat.id] } })).resolves.toEqual(
        [mumOnly.id, bossOnly.id, mumAndBoss.id].toSorted(),
      );
      await expect(filterIds({ personCategoryIds: { all: [familyCat.id, workCat.id] } })).resolves.toEqual([
        mumAndBoss.id,
      ]);
      await expect(filterIds({ personCategoryIds: { none: [familyCat.id] } })).resolves.toEqual(
        [bossOnly.id, unnamedFav.id, noFaces.id].toSorted(),
      );
      await expect(
        filterIds({ or: [{ personCategoryIds: { any: [workCat.id] } }, { isFavorite: { eq: true } }] }),
      ).resolves.toEqual([bossOnly.id, mumAndBoss.id, unnamedFav.id].toSorted());
      await expect(filterIds({ personCategoryIds: { any: [foreignFamilyCat.id] } })).resolves.toEqual([]);
    });

    it('evaluates namedPlaceIds with any, all, none, or branches, isolation, and immediate deletion effect (FL-949)', async () => {
      const { sut, ctx } = createSearchHarness();
      const mapRepo = ctx.get(MapRepository);
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const seedPoint = async (
        ownerId: string,
        latitude: number | null,
        longitude: number | null,
        isFavorite = false,
      ) => {
        const created = await createAssetWithExif(ctx, { ownerId, isFavorite }, { latitude, longitude });
        return created.id;
      };

      // Home covers a 200 m radius; Garden covers a 60 m radius centered 111 m north of Home.
      const insideHome = await seedPoint(user.id, 51.0502, -114.0701);
      const insideGarden = await seedPoint(user.id, 51.0508, -114.07);
      // Partner-shared media arrives as an owned copy retaining capture coordinates (FL-326).
      const copiedFromPartner = await seedPoint(user.id, 51.0501, -114.0699);
      await seedPoint(partner.id, 51.0501, -114.0699);
      const downtownFav = await seedPoint(user.id, 51.0443, -114.0631, true);
      const unlocated = await seedPoint(user.id, null, null);
      // 250 m north of Home: outside the 200 m radius.
      const outsideHome = await seedPoint(user.id, 51.05225, -114.07);
      await seedPoint(otherUser.id, 51.05, -114.07);

      const baseHomeCoords = { latitude: 51.05, longitude: -114.07, radiusMeters: 200 };
      const homePlace = await mapRepo.createUserPlace({ ...baseHomeCoords, ownerId: user.id, name: 'Home' });
      const gardenPlace = await mapRepo.createUserPlace({
        ownerId: user.id,
        name: 'Garden',
        latitude: 51.051,
        longitude: -114.07,
        radiusMeters: 60,
      });
      const partnerHomePlace = await mapRepo.createUserPlace({
        ...baseHomeCoords,
        ownerId: partner.id,
        name: 'Home',
      });

      const viewerAuth = factory.auth({ user: { id: user.id } });
      const filterIds = (filter: object) => querySortedAssetIds(sut, viewerAuth, { filter, size: 100 });

      await expect(filterIds({ namedPlaceIds: { any: [homePlace.id] } })).resolves.toEqual(
        [insideHome, insideGarden, copiedFromPartner].toSorted(),
      );
      await expect(filterIds({ namedPlaceIds: { any: [gardenPlace.id] } })).resolves.toEqual([insideGarden]);
      await expect(filterIds({ namedPlaceIds: { all: [homePlace.id, gardenPlace.id] } })).resolves.toEqual([
        insideGarden,
      ]);
      await expect(filterIds({ namedPlaceIds: { none: [homePlace.id] } })).resolves.toEqual(
        [downtownFav, unlocated, outsideHome].toSorted(),
      );
      await expect(
        filterIds({ or: [{ namedPlaceIds: { any: [gardenPlace.id] } }, { isFavorite: { eq: true } }] }),
      ).resolves.toEqual([insideGarden, downtownFav].toSorted());
      await expect(filterIds({ namedPlaceIds: { any: [partnerHomePlace.id] } })).resolves.toEqual([]);

      // Deleting a named place removes it from search immediately without altering photo coordinates.
      await mapRepo.deleteUserPlace(user.id, homePlace.id);
      await expect(filterIds({ namedPlaceIds: { any: [homePlace.id] } })).resolves.toEqual([]);
      await expect(filterIds({ namedPlaceIds: { any: [gardenPlace.id] } })).resolves.toEqual([insideGarden]);
    });

    it('counts only non-deleted owned or member albums in albumCount across filter branches (FL-976)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();

      const { asset: twoOwnedAlbums } = await ctx.newAsset({ ownerId: user.id });
      const { asset: ownedPlusShared } = await ctx.newAsset({ ownerId: user.id });
      const { asset: ownedPlusDeleted } = await ctx.newAsset({ ownerId: user.id });
      const { asset: ownedPlusForeign } = await ctx.newAsset({ ownerId: user.id });
      const { asset: zeroAlbumsFav } = await ctx.newAsset({ ownerId: user.id, isFavorite: true });

      const { album: albumAlpha } = await ctx.newAlbum({ ownerId: user.id });
      const { album: albumBeta } = await ctx.newAlbum({ ownerId: user.id });
      const { album: deletedAlbum } = await ctx.newAlbum({ ownerId: user.id, deletedAt: new Date() });
      const { album: sharedAlbum } = await ctx.newAlbum({ ownerId: otherUser.id });
      await ctx.newAlbumUser({ albumId: sharedAlbum.id, userId: user.id, role: AlbumUserRole.Viewer });
      const { album: unsharedForeign } = await ctx.newAlbum({ ownerId: otherUser.id });

      const memberships: Array<[string, string]> = [
        [albumAlpha.id, twoOwnedAlbums.id],
        [albumBeta.id, twoOwnedAlbums.id],
        [albumAlpha.id, ownedPlusShared.id],
        [sharedAlbum.id, ownedPlusShared.id],
        [albumAlpha.id, ownedPlusDeleted.id],
        [deletedAlbum.id, ownedPlusDeleted.id],
        [albumAlpha.id, ownedPlusForeign.id],
        [unsharedForeign.id, ownedPlusForeign.id],
      ];
      for (const [albumId, assetId] of memberships) {
        await ctx.newAlbumAsset({ albumId, assetId });
      }

      const viewerAuth = factory.auth({ user: { id: user.id } });
      const filterIds = (filter: object) => querySortedAssetIds(sut, viewerAuth, { filter, size: 100 });

      await expect(filterIds({ albumCount: { gt: 1 } })).resolves.toEqual(
        [twoOwnedAlbums.id, ownedPlusShared.id].toSorted(),
      );
      await expect(filterIds({ albumCount: { eq: 1 } })).resolves.toEqual(
        [ownedPlusDeleted.id, ownedPlusForeign.id].toSorted(),
      );
      await expect(
        filterIds({ or: [{ albumCount: { eq: 0 }, isFavorite: { eq: true } }, { albumCount: { gte: 2 } }] }),
      ).resolves.toEqual([twoOwnedAlbums.id, ownedPlusShared.id, zeroAlbumsFav.id].toSorted());
    });

    it('answers the photo picker: named, filed or described that way, in any December, newest first (FL-2428)', async () => {
      const { sut, ctx } = createSearchHarness();
      const { user } = await ctx.newUser();
      const add = async (localDateTime: string, more: object = {}) => {
        const { asset } = await ctx.newAsset({
          ownerId: user.id,
          localDateTime: new Date(localDateTime),
          fileCreatedAt: new Date(localDateTime),
          ...more,
        });
        return asset.id;
      };
      const tagged = await add('2021-12-25T09:00:00Z');
      const filed = await add('2024-12-31T23:30:00Z', { originalFileName: 'Christmas-01.jpg' });
      const described = await add('2023-07-01T09:00:00Z', { originalFileName: 'IMG_1.jpg' });
      const pictured = await add('2022-12-24T09:00:00Z', { originalFileName: 'IMG_2.jpg', isFavorite: true });
      const unrelated = await add('2025-01-01T00:30:00Z', { originalFileName: 'IMG_3.jpg' });
      const trashed = await add('2020-12-25T09:00:00Z', {
        originalFileName: 'Christmas-02.jpg',
        deletedAt: new Date(),
      });
      await ctx.newExif({ assetId: described, description: 'Our Christmas in July' });
      const [tag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['Christmas'] });
      await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [tagged] });
      const { person } = await ctx.newPerson({ ownerId: user.id, name: 'Jamie' });
      const { person: other } = await ctx.newPerson({ ownerId: user.id, name: 'Zoë' });
      await ctx.newAssetFace({ assetId: pictured, personGroupId: person.personGroupId });
      await ctx.newAssetFace({ assetId: pictured, personGroupId: other.personGroupId });
      await ctx.newAssetFace({ assetId: filed, personGroupId: other.personGroupId });

      const auth = factory.auth({ user: { id: user.id } });
      const base = {
        type: { eq: AssetType.Image },
        visibility: { eq: AssetVisibility.Timeline },
        trashedAt: { eq: null },
      };
      const find = async (filter: object) => {
        const { assets } = await sut.searchMetadata(auth, {
          filter: { ...base, ...filter },
          size: 100,
          withExif: true,
        });
        return assets.items.map(({ id }) => id);
      };
      const words = [
        { tagIds: { any: [tag.id] } },
        { originalFileName: { like: 'christmas' } },
        { description: { like: 'christmas' } },
      ];
      const decembers = (branches: object[]) => ({
        or: Array.from({ length: Math.floor(64 / branches.length) }, (_, index) => 2026 - index).flatMap((year) =>
          branches.map((branch) => ({
            ...branch,
            localDateTime: { gte: new Date(Date.UTC(year, 11)), lt: new Date(Date.UTC(year + 1, 0)) },
          })),
        ),
      });

      await expect(find({})).resolves.toEqual([unrelated, filed, described, pictured, tagged]);
      await expect(find({ or: words })).resolves.toEqual([filed, described, tagged]);
      await expect(find(decembers([{}]))).resolves.toEqual([filed, pictured, tagged]);
      await expect(find(decembers(words))).resolves.toEqual([filed, tagged]);
      const { facets } = await sut.searchFacets(auth, {
        filter: base,
        facets: [SearchFacetField.People],
        facetLimit: 8,
      });
      expect(facets[0].counts.map(({ label }) => label)).toEqual(['Zoë', 'Jamie']);
      const [zoe, jamie] = facets[0].counts.map(({ value }) => value);
      await expect(find({ isFavorite: { eq: true }, personIds: { all: [zoe] } })).resolves.toEqual([pictured]);
      await expect(find({ personIds: { any: [zoe], all: [jamie] } })).resolves.toEqual([pictured]);
      await expect(find({ trashedAt: { ne: null } })).resolves.toEqual([trashed]);
    });
  });
});
