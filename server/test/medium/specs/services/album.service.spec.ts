import { BadRequestException, ConflictException } from '@nestjs/common';
import { Kysely } from 'kysely';
import type { HiddenContentFilter } from 'src/utils/hidden-content.js';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import {
  AlbumKind,
  AlbumUserRole,
  AssetLockReason,
  AssetMetadataKey,
  AssetVisibility,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumSummaryRepository } from 'src/repositories/album-summary.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ClassificationRepository } from 'src/repositories/classification.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FrameleafUserLicenseRepository } from 'src/repositories/frameleaf-user-license.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createAlbumHarness = (database: Kysely<DB> = sharedDb) => {
  const harness = newMediumService(AlbumService, {
    database,
    real: [
      AccessRepository,
      AlbumRepository,
      AlbumSummaryRepository,
      AlbumUserRepository,
      AssetRepository,
      ClassificationRepository,
      // License repo is wired as real so album member DTOs resolve supporter flags against live DB state.
      FrameleafUserLicenseRepository,
      MapRepository,
      PartnerOriginRepository,
      PartnerRepository,
      PersonRepository,
      SessionRepository,
      SmartAlbumRepository,
      SystemMetadataRepository,
      TagRepository,
      UserRepository,
    ],
    mock: [EventRepository, JobRepository, LoggingRepository, WebsocketRepository],
  });

  harness.ctx.getMock(EventRepository).emit.mockResolvedValue();
  return harness;
};

type AlbumHarness = ReturnType<typeof createAlbumHarness>;

const createIsolatedHarness = async () => createAlbumHarness(await getActiveForkKyselyDB());

const standardAuth = (userId: string) => factory.auth({ user: { id: userId } });

const elevatedAuth = (userId: string) =>
  factory.auth({
    user: { id: userId },
    session: { id: factory.uuid(), hasElevatedPermission: true },
  });

const buildNsfwEnrichment = (detected: boolean, review?: { action: string; isNsfw: boolean }) => ({
  nsfwDetection: {
    status: 'success',
    result: {
      isNsfw: detected,
      score: detected ? 0.95 : 0.05,
      labels: { explicit: detected ? 0.95 : 0.05 },
    },
    ...(review ? { review } : {}),
  },
});

const attachNsfwEnrichment = (
  ctx: AlbumHarness['ctx'],
  assetId: string,
  detected: boolean,
  review?: { action: string; isNsfw: boolean },
) =>
  ctx.newMetadata({
    assetId,
    key: AssetMetadataKey.MlEnrichment,
    value: buildNsfwEnrichment(detected, review),
  });

const applyTagToAssets = async (ctx: AlbumHarness['ctx'], userId: string, tagName: string, assetIds: string[]) => {
  const [createdTag] = await upsertTags(ctx.get(TagRepository), { userId, tags: [tagName] });
  await ctx.newTagAsset({ tagIds: [createdTag.id], assetIds });
  return createdTag;
};

const sortedIds = (records: Array<{ id: string }>) => records.map((record) => record.id).sort();

/**
 * Album summary counts kick off asynchronously on the initial list query (FL-1297),
 * so poll until every returned album reports settled statistics.
 */
const fetchSettledAlbums = (sut: AlbumService, ...args: Parameters<AlbumService['getAll']>) =>
  vi.waitFor(
    async () => {
      const results = await sut.getAll(...args);
      expect(results.filter((entry) => entry.statsPending)).toEqual([]);
      return results;
    },
    { timeout: 10_000, interval: 25 },
  );

beforeAll(async () => {
  sharedDb = await getActiveForkKyselyDB();
});

describe(AlbumService.name, () => {
  describe('getAll', () => {
    it('hides album membership lookups for suppressed NSFW assets while keeping safe and tag-only items visible', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const albumRepo = ctx.get(AlbumRepository);
      const { user } = await ctx.newUser();

      const { asset: flaggedAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: clearedAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: confirmedNsfwAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: taggedOnlyAsset } = await ctx.newAsset({ ownerId: user.id });

      const { album: flaggedAlbum } = await ctx.newAlbum({ ownerId: user.id }, [flaggedAsset.id]);
      const { album: clearedAlbum } = await ctx.newAlbum({ ownerId: user.id }, [clearedAsset.id]);
      const { album: confirmedNsfwAlbum } = await ctx.newAlbum({ ownerId: user.id }, [confirmedNsfwAsset.id]);
      const { album: taggedOnlyAlbum } = await ctx.newAlbum({ ownerId: user.id }, [taggedOnlyAsset.id]);

      await attachNsfwEnrichment(ctx, flaggedAsset.id, true);
      await attachNsfwEnrichment(ctx, clearedAsset.id, true, { action: 'marked-safe', isNsfw: false });
      await attachNsfwEnrichment(ctx, confirmedNsfwAsset.id, false, { action: 'marked-nsfw', isNsfw: true });
      await applyTagToAssets(ctx, user.id, 'nsfw', [taggedOnlyAsset.id]);

      const nsfwHiddenSession = { ...standardAuth(user.id), hideNsfwAssets: true };

      await expect(sut.getAll(nsfwHiddenSession, { assetId: flaggedAsset.id })).resolves.toEqual([]);
      await expect(sut.getAll(nsfwHiddenSession, { assetId: confirmedNsfwAsset.id })).resolves.toEqual([]);
      await expect(fetchSettledAlbums(sut, nsfwHiddenSession, { assetId: clearedAsset.id })).resolves.toEqual([
        expect.objectContaining({ id: clearedAlbum.id, assetCount: 1 }),
      ]);
      await expect(fetchSettledAlbums(sut, nsfwHiddenSession, { assetId: taggedOnlyAsset.id })).resolves.toEqual([
        expect.objectContaining({ id: taggedOnlyAlbum.id, assetCount: 1 }),
      ]);

      await expect(fetchSettledAlbums(sut, standardAuth(user.id), { assetId: flaggedAsset.id })).resolves.toEqual([
        expect.objectContaining({ id: flaggedAlbum.id, assetCount: 1 }),
      ]);

      await expect(albumRepo.getAssetIds(confirmedNsfwAlbum.id, [confirmedNsfwAsset.id])).resolves.toEqual(
        new Set([confirmedNsfwAsset.id]),
      );
    });

    it('derives suppressed-only album counts and covers from configured tag, person, and NSFW rules', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();

      const { asset: publicItem } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2024-01-01T00:00:00.000Z'),
      });
      const { asset: personHiddenItem } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2024-02-01T00:00:00.000Z'),
      });
      const { asset: tagHiddenItem } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2024-03-01T00:00:00.000Z'),
      });
      const { asset: nsfwHiddenItem } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2024-04-01T00:00:00.000Z'),
      });
      const { asset: standalonePublic } = await ctx.newAsset({ ownerId: user.id });

      const { album: blendedAlbum } = await ctx.newAlbum({ ownerId: user.id, albumThumbnailAssetId: publicItem.id }, [
        publicItem.id,
        personHiddenItem.id,
        tagHiddenItem.id,
        nsfwHiddenItem.id,
      ]);
      const { album: cleanAlbum } = await ctx.newAlbum(
        { ownerId: user.id, albumThumbnailAssetId: standalonePublic.id },
        [standalonePublic.id],
      );

      const medicalTag = await applyTagToAssets(ctx, user.id, 'medical', [tagHiddenItem.id]);
      const { person: privatePerson } = await ctx.newPerson({ ownerId: user.id, name: 'Private Person' });
      await ctx.newAssetFace({ assetId: personHiddenItem.id, personGroupId: privatePerson.personGroupId });
      await attachNsfwEnrichment(ctx, nsfwHiddenItem.id, true);

      const suppressionRules: HiddenContentFilter = {
        userId: user.id,
        includeNsfw: true,
        tagIds: [medicalTag.id],
        personIds: [privatePerson.personGroupId],
        petIds: [],
        scope: 'owned',
      };

      const filteredAuth = {
        ...standardAuth(user.id),
        hideNsfwAssets: true,
        hiddenContent: suppressionRules,
      };
      const unlockedSuppressedAuth = {
        ...elevatedAuth(user.id),
        suppressedContent: suppressionRules,
      };

      const regularListing = await fetchSettledAlbums(sut, filteredAuth, {});
      expect(regularListing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: blendedAlbum.id,
            assetCount: 1,
            albumThumbnailAssetId: publicItem.id,
          }),
          expect.objectContaining({
            id: cleanAlbum.id,
            assetCount: 1,
            albumThumbnailAssetId: standalonePublic.id,
          }),
        ]),
      );

      const suppressedListing = await sut.getAll(unlockedSuppressedAuth, { suppressedOnly: true });
      expect(suppressedListing).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: blendedAlbum.id,
            assetCount: 3,
            albumThumbnailAssetId: nsfwHiddenItem.id,
          }),
          expect.objectContaining({
            id: cleanAlbum.id,
            assetCount: 0,
            albumThumbnailAssetId: null,
          }),
        ]),
      );

      await expect(sut.get(unlockedSuppressedAuth, blendedAlbum.id, { suppressedOnly: true })).resolves.toEqual(
        expect.objectContaining({
          id: blendedAlbum.id,
          assetCount: 3,
          albumThumbnailAssetId: nsfwHiddenItem.id,
        }),
      );
    });
  });

  describe('getMapMarkers', () => {
    it('excludes markers solely based on private NSFW enrichment state when hidden mode is active', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user } = await ctx.newUser();

      const { asset: normalAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: unreviewedNsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: reviewedSafe } = await ctx.newAsset({ ownerId: user.id });
      const { asset: reviewedNsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: taggedOnly } = await ctx.newAsset({ ownerId: user.id });

      const allAssets = [normalAsset, unreviewedNsfw, reviewedSafe, reviewedNsfw, taggedOnly];
      const { album } = await ctx.newAlbum(
        { ownerId: user.id },
        allAssets.map((item) => item.id),
      );

      for (const [offset, item] of allAssets.entries()) {
        await ctx.newExif({
          assetId: item.id,
          latitude: 42 + offset / 100,
          longitude: 69 + offset / 100,
          city: `city-${offset}`,
          state: 'state',
          country: 'country',
        });
      }

      await Promise.all([
        attachNsfwEnrichment(ctx, unreviewedNsfw.id, true),
        attachNsfwEnrichment(ctx, reviewedSafe.id, true, { action: 'marked-safe', isNsfw: false }),
        attachNsfwEnrichment(ctx, reviewedNsfw.id, false, { action: 'marked-nsfw', isNsfw: true }),
      ]);
      await applyTagToAssets(ctx, user.id, 'nsfw', [taggedOnly.id]);

      const hiddenSession = { ...standardAuth(user.id), hideNsfwAssets: true };
      const filteredMarkerIds = (await sut.getMapMarkers(hiddenSession, album.id)).map((marker) => marker.id);

      expect(filteredMarkerIds).toEqual(expect.arrayContaining([normalAsset.id, reviewedSafe.id, taggedOnly.id]));
      // Assert each excluded asset individually so partial leaks cannot slip past a combined negation.
      expect(filteredMarkerIds).not.toContain(unreviewedNsfw.id);
      expect(filteredMarkerIds).not.toContain(reviewedNsfw.id);

      const unfilteredMarkerIds = (await sut.getMapMarkers(standardAuth(user.id), album.id)).map((marker) => marker.id);
      expect(unfilteredMarkerIds).toEqual(expect.arrayContaining(allAssets.map((item) => item.id)));
    });

    it('applies archive, per-viewer favorite, and date range filters strictly within album scope (FL-51)', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();
      const { user: collaborator } = await ctx.newUser();

      const { asset: regular } = await ctx.newAsset({
        ownerId: owner.id,
        fileCreatedAt: '2026-03-01T00:00:00.000Z',
      });
      const { asset: archived } = await ctx.newAsset({
        ownerId: owner.id,
        visibility: AssetVisibility.Archive,
        fileCreatedAt: '2026-03-02T00:00:00.000Z',
      });
      const { asset: ownerStarred } = await ctx.newAsset({
        ownerId: owner.id,
        isFavorite: true,
        fileCreatedAt: '2025-06-01T00:00:00.000Z',
      });
      const { asset: collaboratorStarred } = await ctx.newAsset({
        ownerId: collaborator.id,
        isFavorite: true,
        fileCreatedAt: '2026-03-03T00:00:00.000Z',
      });
      const { asset: nonAlbumStarred } = await ctx.newAsset({ ownerId: owner.id, isFavorite: true });

      const geoAssets = [regular, archived, ownerStarred, collaboratorStarred, nonAlbumStarred];
      for (const [idx, item] of geoAssets.entries()) {
        await ctx.newExif({ assetId: item.id, latitude: 10 + idx, longitude: 10 + idx });
      }

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [
        regular.id,
        archived.id,
        ownerStarred.id,
        collaboratorStarred.id,
      ]);
      await ctx.newAlbumUser({ albumId: album.id, userId: collaborator.id, role: AlbumUserRole.Editor });

      const ownerAuth = standardAuth(owner.id);
      const collaboratorAuth = standardAuth(collaborator.id);

      await expect(sut.getMapMarkers(ownerAuth, album.id).then(sortedIds)).resolves.toEqual(
        [regular.id, archived.id, ownerStarred.id, collaboratorStarred.id].sort(),
      );
      await expect(sut.getMapMarkers(ownerAuth, album.id, { isArchived: false }).then(sortedIds)).resolves.toEqual(
        [regular.id, ownerStarred.id, collaboratorStarred.id].sort(),
      );
      await expect(sut.getMapMarkers(ownerAuth, album.id, { isFavorite: true }).then(sortedIds)).resolves.toEqual([
        ownerStarred.id,
      ]);
      await expect(
        sut.getMapMarkers(collaboratorAuth, album.id, { isFavorite: true }).then(sortedIds),
      ).resolves.toEqual([collaboratorStarred.id]);
      await expect(
        sut
          .getMapMarkers(ownerAuth, album.id, {
            fileCreatedAfter: new Date('2026-01-01T00:00:00.000Z'),
            fileCreatedBefore: new Date('2026-12-31T00:00:00.000Z'),
          })
          .then(sortedIds),
      ).resolves.toEqual([regular.id, archived.id, collaboratorStarred.id].sort());
    });

    it('restricts album markers to the viewer when partner items are disabled without leaking outside items (FL-51)', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const { user: coMember } = await ctx.newUser();

      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });

      const { asset: viewerAsset } = await ctx.newAsset({ ownerId: viewer.id });
      const { asset: partnerAsset } = await ctx.newAsset({ ownerId: partner.id });
      const { asset: coMemberAsset } = await ctx.newAsset({ ownerId: coMember.id });
      const { asset: outsidePartnerAsset } = await ctx.newAsset({ ownerId: partner.id });

      for (const [idx, item] of [viewerAsset, partnerAsset, coMemberAsset, outsidePartnerAsset].entries()) {
        await ctx.newExif({ assetId: item.id, latitude: 20 + idx, longitude: 20 + idx });
      }

      const { album } = await ctx.newAlbum({ ownerId: viewer.id }, [viewerAsset.id, partnerAsset.id, coMemberAsset.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: partner.id, role: AlbumUserRole.Editor });
      await ctx.newAlbumUser({ albumId: album.id, userId: coMember.id, role: AlbumUserRole.Editor });

      const viewerSession = standardAuth(viewer.id);
      const allAlbumIds = [viewerAsset.id, partnerAsset.id, coMemberAsset.id].sort();

      await expect(
        sut.getMapMarkers(viewerSession, album.id, { withPartners: true, withSharedAlbums: true }).then(sortedIds),
      ).resolves.toEqual(allAlbumIds);
      await expect(
        sut.getMapMarkers(viewerSession, album.id, { withPartners: false }).then(sortedIds),
      ).resolves.toEqual([viewerAsset.id]);
      await expect(
        sut.getMapMarkers(viewerSession, album.id, { withSharedAlbums: false }).then(sortedIds),
      ).resolves.toEqual(allAlbumIds);
      await expect(
        sut.getMapMarkers(viewerSession, album.id, { withPartners: false, withSharedAlbums: false }).then(sortedIds),
      ).resolves.toEqual([viewerAsset.id]);
    });
  });

  describe('getPeople (FL-809)', () => {
    it('returns named album people ordered by frequency while excluding locked, trashed, hidden, and outside faces', async () => {
      const { sut, ctx } = createAlbumHarness();
      const { user: owner } = await ctx.newUser();
      const { user: viewer } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();

      const { person: jamie } = await ctx.newPerson({ ownerId: owner.id, name: 'Jamie' });
      const { person: emma } = await ctx.newPerson({ ownerId: owner.id, name: 'Emma' });
      const { person: locky } = await ctx.newPerson({ ownerId: owner.id, name: 'Locky' });
      const { person: trashy } = await ctx.newPerson({ ownerId: owner.id, name: 'Trashy' });
      const { person: hiddenPerson } = await ctx.newPerson({ ownerId: owner.id, name: 'Hidden', isHidden: true });
      const { person: unnamedPerson } = await ctx.newPerson({ ownerId: owner.id, name: '' });
      const { person: outsidePerson } = await ctx.newPerson({ ownerId: owner.id, name: 'Outside' });

      const { asset: groupShot } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: soloJamie } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: lockedShot } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: trashedShot } = await ctx.newAsset({ ownerId: owner.id, deletedAt: new Date() });
      const { asset: externalShot } = await ctx.newAsset({ ownerId: owner.id });

      const faceLinks: Array<[string, string]> = [
        [groupShot.id, jamie.personGroupId],
        [groupShot.id, emma.personGroupId],
        [groupShot.id, hiddenPerson.personGroupId],
        [groupShot.id, unnamedPerson.personGroupId],
        [soloJamie.id, jamie.personGroupId],
        [lockedShot.id, locky.personGroupId],
        [trashedShot.id, trashy.personGroupId],
        [externalShot.id, outsidePerson.personGroupId],
      ];
      for (const [assetId, personGroupId] of faceLinks) {
        await ctx.newAssetFace({ assetId, personGroupId });
      }

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [
        groupShot.id,
        soloJamie.id,
        lockedShot.id,
        trashedShot.id,
      ]);
      await ctx.newAlbumUser({ albumId: album.id, userId: viewer.id, role: AlbumUserRole.Viewer });
      await ctx.newPerson({ ownerId: viewer.id, personGroupId: jamie.personGroupId, name: 'Jamie R.' });

      const ownerResults = await sut.getPeople(standardAuth(owner.id), album.id);
      expect(ownerResults.map(({ name, count }) => ({ name, count }))).toEqual([
        { name: 'Jamie', count: 2 },
        { name: 'Emma', count: 1 },
      ]);
      expect(ownerResults[0].id).toBe(jamie.personGroupId);

      const viewerResults = await sut.getPeople(standardAuth(viewer.id), album.id);
      expect(viewerResults.map(({ name, count }) => ({ name, count }))).toEqual([{ name: 'Jamie R.', count: 2 }]);

      await expect(sut.getPeople(standardAuth(outsider.id), album.id)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('omits people suppressed by owner privacy rules for shared views while preserving them for the owner', async () => {
      const { ctx } = createAlbumHarness();
      const personRepo = ctx.get(PersonRepository);
      const { user } = await ctx.newUser();

      const { person: visiblePerson } = await ctx.newPerson({ ownerId: user.id, name: 'Jamie' });
      const { person: suppressedPerson } = await ctx.newPerson({ ownerId: user.id, name: 'Secret' });
      const { asset: openAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: suppressedAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newAssetFace({ assetId: openAsset.id, personGroupId: visiblePerson.personGroupId });
      await ctx.newAssetFace({ assetId: suppressedAsset.id, personGroupId: suppressedPerson.personGroupId });

      const { album } = await ctx.newAlbum({ ownerId: user.id }, [openAsset.id, suppressedAsset.id]);

      const preferences = { privacy: { suppression: { personIds: [suppressedPerson.personGroupId] } } };
      await ctx.database
        .insertInto('user_metadata')
        .values({ userId: user.id, key: UserMetadataKey.Preferences, value: preferences } as never)
        .onConflict((oc) => oc.columns(['userId', 'key']).doUpdateSet({ value: preferences } as never))
        .execute();

      const sharedLinkPeople = await personRepo.getAlbumPeople(album.id, user.id, { othersRulesViewerId: null });
      expect(sharedLinkPeople.map((entry) => entry.name)).toEqual(['Jamie']);

      const ownerSessionPeople = await personRepo.getAlbumPeople(album.id, user.id, { othersRulesViewerId: user.id });
      expect(ownerSessionPeople.map((entry) => entry.name).toSorted()).toEqual(['Jamie', 'Secret']);
    });

    it('returns an empty list when all faces in an album belong to unnamed people', async () => {
      const { sut, ctx } = createAlbumHarness();
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id, name: '' });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      const { album } = await ctx.newAlbum({ ownerId: user.id }, [asset.id]);

      await expect(sut.getPeople(standardAuth(user.id), album.id)).resolves.toEqual([]);
    });
  });

  describe('locked album', () => {
    it('locks owner assets immediately and on later additions or stray inserts without locking other members assets', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();
      const { user: editor } = await ctx.newUser();

      const { asset: initialOwn } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: editorAsset } = await ctx.newAsset({ ownerId: editor.id });
      const { asset: addedLater } = await ctx.newAsset({ ownerId: owner.id });

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [initialOwn.id, editorAsset.id]);
      const ownerAuth = standardAuth(owner.id);

      const queryLocks = () =>
        ctx.database
          .selectFrom('asset_lock')
          .select(['assetId', 'reason', 'lockedBy'])
          .where('assetId', 'in', [initialOwn.id, editorAsset.id, addedLater.id])
          .orderBy('assetId')
          .execute();

      await expect(sut.update(ownerAuth, album.id, { isLocked: true })).resolves.toMatchObject({ isLocked: true });
      await expect(queryLocks()).resolves.toEqual([
        { assetId: initialOwn.id, reason: AssetLockReason.Marked, lockedBy: owner.id },
      ]);

      await sut.addAssets(ownerAuth, album.id, { ids: [addedLater.id] });
      await expect(queryLocks()).resolves.toEqual(
        [initialOwn.id, addedLater.id]
          .toSorted()
          .map((assetId) => ({ assetId, reason: AssetLockReason.Marked, lockedBy: owner.id })),
      );

      // Simulate a direct database insert that bypasses AlbumService.addAssets.
      const { asset: strayAsset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.database.insertInto('album_asset').values({ albumId: album.id, assetId: strayAsset.id }).execute();
      await sut.lockStrayAlbumItems();
      await expect(
        ctx.database.selectFrom('asset_lock').select('assetId').where('assetId', '=', strayAsset.id).execute(),
      ).resolves.toHaveLength(1);

      await sut.update(ownerAuth, album.id, { isLocked: false });
      await expect(queryLocks()).resolves.toHaveLength(2);
    });
  });

  describe('removeAssets', () => {
    it('refuses removal of hidden NSFW assets in hidden mode while removing visible and tag-only items', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const albumRepo = ctx.get(AlbumRepository);
      const { user } = await ctx.newUser();

      const { asset: normalItem } = await ctx.newAsset({ ownerId: user.id });
      const { asset: hiddenNsfwItem } = await ctx.newAsset({ ownerId: user.id });
      const { asset: taggedOnlyItem } = await ctx.newAsset({ ownerId: user.id });
      const { album } = await ctx.newAlbum({ ownerId: user.id }, [normalItem.id, hiddenNsfwItem.id, taggedOnlyItem.id]);

      await attachNsfwEnrichment(ctx, hiddenNsfwItem.id, true);
      await applyTagToAssets(ctx, user.id, 'nsfw', [taggedOnlyItem.id]);

      const hiddenSession = { ...standardAuth(user.id), hideNsfwAssets: true };
      await expect(
        sut.removeAssets(hiddenSession, album.id, { ids: [normalItem.id, hiddenNsfwItem.id, taggedOnlyItem.id] }),
      ).resolves.toEqual([
        { id: normalItem.id, success: true },
        { id: hiddenNsfwItem.id, success: false, error: BulkIdErrorReason.NO_PERMISSION },
        { id: taggedOnlyItem.id, success: true },
      ]);

      await expect(
        albumRepo.getAssetIds(album.id, [normalItem.id, hiddenNsfwItem.id, taggedOnlyItem.id]),
      ).resolves.toEqual(new Set([hiddenNsfwItem.id]));
    });

    it('rejects asset removal attempts against an album owned by someone else', async () => {
      const { sut, ctx } = createAlbumHarness();
      const { user: owner } = await ctx.newUser();
      const { user: intruder } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [asset.id]);

      await expect(sut.removeAssets(factory.auth({ user: intruder }), album.id, { ids: [asset.id] })).rejects.toThrow(
        'Not found or no albumAsset.delete access',
      );
      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toContain(asset.id);
    });
  });

  describe('custom order (FL-52)', () => {
    it('stores independent album ordering per user without elevating viewer permissions', async () => {
      const { sut, ctx } = createAlbumHarness();
      const { user: owner } = await ctx.newUser();
      const { user: viewer } = await ctx.newUser();

      const { album: alpha } = await ctx.newAlbum({ ownerId: owner.id, albumName: 'First' });
      const { album: beta } = await ctx.newAlbum({ ownerId: owner.id, albumName: 'Second' });
      await ctx.newAlbumUser({ albumId: alpha.id, userId: viewer.id, role: AlbumUserRole.Viewer });
      await ctx.newAlbumUser({ albumId: beta.id, userId: viewer.id, role: AlbumUserRole.Viewer });

      const ownerAuth = standardAuth(owner.id);
      const viewerAuth = standardAuth(viewer.id);

      await sut.setOrder(ownerAuth, { parentId: null, albumIds: [beta.id, alpha.id] });
      await sut.setOrder(viewerAuth, { parentId: null, albumIds: [alpha.id, beta.id] });

      const rootAlbumIds = async (auth: ReturnType<typeof standardAuth>) =>
        (await sut.getTree(auth)).albums.map((entry) => entry.id);

      await expect(rootAlbumIds(ownerAuth)).resolves.toEqual([beta.id, alpha.id]);
      await expect(rootAlbumIds(viewerAuth)).resolves.toEqual([alpha.id, beta.id]);

      const [reloaded] = await ctx.get(AlbumRepository).getAll(owner.id, { id: alpha.id });
      expect(reloaded.albumUsers?.find((entry) => entry.user.id === viewer.id)?.role).toBe(AlbumUserRole.Viewer);
    });

    it('reorders albums within a collection and throws ConflictException on stale membership lists', async () => {
      const { sut, ctx } = createAlbumHarness();
      const { user } = await ctx.newUser();
      const auth = standardAuth(user.id);

      const { album: folder } = await ctx.newAlbum({ ownerId: user.id, kind: AlbumKind.Collection });
      const { album: childOne } = await ctx.newAlbum({ ownerId: user.id, parentId: folder.id });
      const { album: childTwo } = await ctx.newAlbum({ ownerId: user.id, parentId: folder.id });

      await sut.setOrder(auth, { parentId: folder.id, albumIds: [childTwo.id, childOne.id] });
      const tree = await sut.getTree(auth);
      expect(tree.collections[0].albums.map((entry) => entry.id)).toEqual([childTwo.id, childOne.id]);

      await sut.moveToCollection(auth, childOne.id, { collectionId: null });
      await expect(
        sut.setOrder(auth, { parentId: folder.id, albumIds: [childOne.id, childTwo.id] }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects moving an album when expectedParentId no longer matches its current parent', async () => {
      const { sut, ctx } = createAlbumHarness();
      const { user } = await ctx.newUser();
      const auth = standardAuth(user.id);

      const { album: familyCollection } = await ctx.newAlbum({ ownerId: user.id, kind: AlbumKind.Collection });
      const { album: tripsCollection } = await ctx.newAlbum({ ownerId: user.id, kind: AlbumKind.Collection });
      const { album: targetAlbum } = await ctx.newAlbum({ ownerId: user.id });

      await sut.moveToCollection(auth, targetAlbum.id, { collectionId: familyCollection.id, expectedParentId: null });
      await expect(
        sut.moveToCollection(auth, targetAlbum.id, { collectionId: tripsCollection.id, expectedParentId: null }),
      ).rejects.toBeInstanceOf(ConflictException);

      const currentAlbum = await sut.get(auth, targetAlbum.id);
      expect(currentAlbum.parentId).toBe(familyCollection.id);
    });
  });

  describe('database triggers', () => {
    it('cascades album and membership deletion when the owning user is hard-deleted', async () => {
      const { ctx } = createAlbumHarness();
      const { user } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: user.id });

      await ctx.get(UserRepository).delete({ id: user.id }, true);

      await expect(ctx.database.selectFrom('album').selectAll().where('id', '=', album.id).execute()).resolves.toEqual(
        [],
      );
      await expect(
        ctx.database.selectFrom('album_user').selectAll().where('albumId', '=', album.id).execute(),
      ).resolves.toEqual([]);
    });
  });

  describe('Locked media in albums (FL-32)', () => {
    it('requires elevation to add locked items and exposes them exclusively to the elevated owner', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();
      const { user: collaborator } = await ctx.newUser();

      const { asset: visibleAsset } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [visibleAsset.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: collaborator.id, role: AlbumUserRole.Editor });

      await expect(sut.addAssets(standardAuth(owner.id), album.id, { ids: [lockedAsset.id] })).resolves.toEqual([
        { id: lockedAsset.id, success: false, error: BulkIdErrorReason.NO_PERMISSION },
      ]);
      await expect(sut.addAssets(elevatedAuth(owner.id), album.id, { ids: [lockedAsset.id] })).resolves.toEqual([
        { id: lockedAsset.id, success: true },
      ]);

      await expect(sut.get(elevatedAuth(owner.id), album.id)).resolves.toEqual(
        expect.objectContaining({ assetCount: 2, albumThumbnailAssetId: visibleAsset.id }),
      );
      await expect(sut.get(standardAuth(owner.id), album.id)).resolves.toEqual(
        expect.objectContaining({ assetCount: 1, albumThumbnailAssetId: visibleAsset.id }),
      );
      await expect(sut.get(elevatedAuth(collaborator.id), album.id)).resolves.toEqual(
        expect.objectContaining({ assetCount: 1, albumThumbnailAssetId: visibleAsset.id }),
      );

      const accessRepo = ctx.get(AccessRepository);
      await expect(
        accessRepo.asset.checkAlbumAccess(collaborator.id, new Set([visibleAsset.id, lockedAsset.id])),
      ).resolves.toEqual(new Set([visibleAsset.id]));
    });

    it('suppresses member notifications and updatedAt bumps for locked-only additions but notifies for visible ones (FL-137)', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const eventMock = ctx.getMock(EventRepository);
      const { user: owner } = await ctx.newUser();
      const { user: viewer } = await ctx.newUser();

      const { asset: seedAsset } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: firstLocked } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: secondLocked } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: newVisible } = await ctx.newAsset({ ownerId: owner.id });

      const { album: primaryAlbum } = await ctx.newAlbum({ ownerId: owner.id }, [seedAsset.id]);
      const { album: secondaryAlbum } = await ctx.newAlbum({ ownerId: owner.id }, [seedAsset.id]);
      for (const albumId of [primaryAlbum.id, secondaryAlbum.id]) {
        await ctx.newAlbumUser({ albumId, userId: viewer.id, role: AlbumUserRole.Viewer });
      }

      const readUpdatedAt = async (albumId: string) =>
        (await ctx.database.selectFrom('album').select('updatedAt').where('id', '=', albumId).executeTakeFirstOrThrow())
          .updatedAt;

      const initialUpdatedAt = await readUpdatedAt(primaryAlbum.id);
      eventMock.emit.mockClear();

      await sut.addAssets(elevatedAuth(owner.id), primaryAlbum.id, { ids: [firstLocked.id] });
      expect(eventMock.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: primaryAlbum.id,
        userIds: [owner.id],
        recipientIds: [],
      });
      expect(await readUpdatedAt(primaryAlbum.id)).toEqual(initialUpdatedAt);

      eventMock.emit.mockClear();
      await sut.addAssetsToAlbums(elevatedAuth(owner.id), {
        albumIds: [secondaryAlbum.id],
        assetIds: [secondLocked.id],
      });
      expect(eventMock.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: secondaryAlbum.id,
        userIds: [owner.id],
        recipientIds: [],
      });

      eventMock.emit.mockClear();
      await sut.addAssets(elevatedAuth(owner.id), primaryAlbum.id, { ids: [newVisible.id] });
      expect(eventMock.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: primaryAlbum.id,
        userIds: expect.arrayContaining([owner.id, viewer.id]),
        recipientIds: [viewer.id],
        senderId: owner.id,
        senderName: expect.any(String),
      });
      expect(await readUpdatedAt(primaryAlbum.id)).not.toEqual(initialUpdatedAt);
    });

    it('permits setting a locked photo as album cover when elevated and hides it from non-elevated and member sessions (FL-2210)', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();
      const { user: viewer } = await ctx.newUser();

      const { asset: lockedCover } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const visibleAssets = await Promise.all(Array.from({ length: 4 }, () => ctx.newAsset({ ownerId: owner.id })));
      const visibleIds = visibleAssets.map((entry) => entry.asset.id);

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [lockedCover.id, ...visibleIds]);
      await ctx.newAlbumUser({ albumId: album.id, userId: viewer.id, role: AlbumUserRole.Viewer });

      const fetchCover = async (auth: ReturnType<typeof standardAuth>) =>
        (await sut.get(auth, album.id)).albumThumbnailAssetId;

      await expect(
        sut.update(standardAuth(owner.id), album.id, { albumThumbnailAssetId: lockedCover.id }),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        sut.update(elevatedAuth(owner.id), album.id, { albumThumbnailAssetId: lockedCover.id }),
      ).resolves.toEqual(expect.objectContaining({ albumThumbnailAssetId: lockedCover.id }));

      const verifyCoverVisibility = async () => {
        await expect(fetchCover(elevatedAuth(owner.id))).resolves.toBe(lockedCover.id);
        // without the PIN the owner sees another photo of the album, never the Locked one (FL-2513)
        expect(visibleIds).toContain(await fetchCover(standardAuth(owner.id)));
        const memberCover = await fetchCover(elevatedAuth(viewer.id));
        expect(visibleIds).toContain(memberCover);
      };

      await verifyCoverVisibility();

      const { asset: transientAsset } = await ctx.newAsset({ ownerId: owner.id });
      await sut.addAssets(elevatedAuth(owner.id), album.id, { ids: [transientAsset.id] });
      await sut.removeAssets(elevatedAuth(owner.id), album.id, { ids: [transientAsset.id] });
      await verifyCoverVisibility();
    });

    it('switches a newest-following album cover to an unlocked photo once locked items no longer dominate (FL-2210)', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();

      const { asset: unlockedItem } = await ctx.newAsset({
        ownerId: owner.id,
        fileCreatedAt: new Date('2020-01-01'),
      });
      const lockedBatch = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          ctx.newAsset({
            ownerId: owner.id,
            visibility: AssetVisibility.Locked,
            fileCreatedAt: new Date(`2024-01-0${idx + 1}`),
          }),
        ),
      );
      const lockedIds = lockedBatch.map((entry) => entry.asset.id);

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [unlockedItem.id, ...lockedIds]);
      await sut.update(elevatedAuth(owner.id), album.id, { coverFollowsNewest: true });

      const currentCover = async () => (await sut.get(elevatedAuth(owner.id), album.id)).albumThumbnailAssetId;
      await expect(currentCover()).resolves.toBe(lockedIds[4]);

      await sut.removeAssets(elevatedAuth(owner.id), album.id, { ids: [lockedIds[0]] });
      await expect(currentCover()).resolves.toBe(unlockedItem.id);
    });

    it('exposes locked map markers strictly to the elevated owner session', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();
      const { user: viewer } = await ctx.newUser();

      const { asset: visibleItem } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: lockedItem } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      await ctx.newExif({ assetId: visibleItem.id, latitude: 1, longitude: 1 });
      await ctx.newExif({ assetId: lockedItem.id, latitude: 2, longitude: 2 });

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [visibleItem.id, lockedItem.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: viewer.id, role: AlbumUserRole.Viewer });

      await expect(sut.getMapMarkers(elevatedAuth(owner.id), album.id).then(sortedIds)).resolves.toEqual(
        [visibleItem.id, lockedItem.id].sort(),
      );
      await expect(sut.getMapMarkers(standardAuth(owner.id), album.id).then(sortedIds)).resolves.toEqual([
        visibleItem.id,
      ]);
      await expect(sut.getMapMarkers(elevatedAuth(viewer.id), album.id).then(sortedIds)).resolves.toEqual([
        visibleItem.id,
      ]);
    });

    it('tallies hidden items for their contributor while restricting locked item counts to the elevated owner', async () => {
      const { sut, ctx } = await createIsolatedHarness();
      const { user: owner } = await ctx.newUser();
      const { user: collaborator } = await ctx.newUser();

      const { asset: visibleItem } = await ctx.newAsset({ ownerId: owner.id });
      const { asset: hiddenItem } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Hidden });
      const { asset: lockedItem } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: collaboratorItem } = await ctx.newAsset({ ownerId: collaborator.id });

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [
        visibleItem.id,
        hiddenItem.id,
        lockedItem.id,
        collaboratorItem.id,
      ]);
      await ctx.newAlbumUser({ albumId: album.id, userId: collaborator.id, role: AlbumUserRole.Editor });

      const extractContributorMap = (albumDto: { contributorCounts?: Array<{ userId: string; assetCount: number }> }) =>
        Object.fromEntries(
          (albumDto.contributorCounts ?? []).map(({ userId, assetCount }) => [userId, Number(assetCount)]),
        );

      await expect(sut.get(elevatedAuth(owner.id), album.id).then(extractContributorMap)).resolves.toEqual({
        [owner.id]: 3,
        [collaborator.id]: 1,
      });
      await expect(sut.get(standardAuth(owner.id), album.id).then(extractContributorMap)).resolves.toEqual({
        [owner.id]: 2,
        [collaborator.id]: 1,
      });
      await expect(sut.get(elevatedAuth(collaborator.id), album.id).then(extractContributorMap)).resolves.toEqual({
        [owner.id]: 2,
        [collaborator.id]: 1,
      });
    });
  });
});
