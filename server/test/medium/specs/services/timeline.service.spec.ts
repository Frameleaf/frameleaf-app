import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { TimeBucketDto } from 'src/dtos/time-bucket.dto.js';
import {
  AlbumUserRole,
  AssetLockReason,
  AssetType,
  AssetVisibility,
  SharedLinkType,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDatabase: Kysely<DB>;

type AuthContext = ReturnType<typeof factory.auth>;

const createTimelineHarness = (overrideDb?: Kysely<DB>) => {
  const { sut: service, ctx } = newMediumService(TimelineService, {
    database: overrideDb ?? sharedDatabase,
    real: [AlbumRepository, AssetRepository, AccessRepository, PartnerRepository],
    mock: [LoggingRepository],
  });
  return { service, ctx };
};

type TimelineCtx = ReturnType<typeof createTimelineHarness>['ctx'];

const parseJsonPayload = <T = Record<string, any>>(serialized: string): T => JSON.parse(serialized) as T;

const readBucket = async (
  service: TimelineService,
  auth: AuthContext,
  params: Parameters<TimelineService['getTimeBucket']>[1],
) => parseJsonPayload(await service.getTimeBucket(auth, params));

const readOrderedTimeline = async (
  service: TimelineService,
  auth: AuthContext,
  params: Parameters<TimelineService['getTimelineOrdered']>[1],
) => parseJsonPayload(await service.getTimelineOrdered(auth, params));

const encodeFilterQuery = (filter: object): TimeBucketDto =>
  TimeBucketDto.schema.parse({ filter: JSON.stringify(filter) });

const sortIds = (ids: string[]) => ids.toSorted();

const seedDatedAsset = async (
  ctx: TimelineCtx,
  ownerId: string,
  timestamp: Date,
  options: {
    asset?: Record<string, unknown>;
    exif?: Record<string, unknown>;
  } = {},
) => {
  const { asset } = await ctx.newAsset({
    ownerId,
    fileCreatedAt: timestamp,
    localDateTime: timestamp,
    ...options.asset,
  });
  await ctx.newExif({
    assetId: asset.id,
    ...(options.exif ?? { make: 'Canon' }),
  });
  return asset;
};

const insertBestScore = (ctx: TimelineCtx, assetId: string, ownerId: string, score: number) =>
  ctx.database
    .insertInto('asset_best_photo_score')
    .values({ assetId, ownerId, score, scoreVersion: 1, computedAt: new Date() })
    .execute();

beforeAll(async () => {
  sharedDatabase = await getKyselyDB();
});

describe(TimelineService.name, () => {
  it('applies assetType filters identically across bucket counts, bucket rows, ordered pages, and highlights (FL-40)', async () => {
    const { service, ctx } = createTimelineHarness();
    const { user: owner } = await ctx.newUser();
    const auth = factory.auth({ user: owner });
    const capturedAt = new Date('1970-02-12');

    const stillAsset = await seedDatedAsset(ctx, owner.id, capturedAt, { asset: { type: AssetType.Image } });
    const clipAsset = await seedDatedAsset(ctx, owner.id, capturedAt, { asset: { type: AssetType.Video } });
    const { album } = await ctx.newAlbum({ ownerId: owner.id }, [stillAsset.id, clipAsset.id]);

    for (const candidate of [stillAsset, clipAsset]) {
      // Validate through the request schema so declared query fields are not dropped.
      const parsedDto = TimeBucketDto.schema.parse({ albumId: album.id, assetType: candidate.type });
      expect(parsedDto.assetType).toBe(candidate.type);

      await expect(service.getTimeBuckets(auth, parsedDto)).resolves.toEqual([{ timeBucket: '1970-02-01', count: 1 }]);

      const bucketPayload = await readBucket(service, auth, { ...parsedDto, timeBucket: '1970-02-01' });
      expect(bucketPayload.id).toEqual([candidate.id]);

      const orderedPayload = await readOrderedTimeline(service, auth, {
        ...parsedDto,
        sort: 'filename',
        skip: 0,
        take: 10,
      });
      expect(orderedPayload.id).toEqual([candidate.id]);

      await expect(service.getTimelineHighlights(auth, { ...parsedDto, grouping: 'month' })).resolves.toEqual([
        expect.objectContaining({ timeBucket: '1970-02-01', count: 1, keyAssetId: candidate.id }),
      ]);
    }

    expect(TimeBucketDto.schema.safeParse({ assetType: 'invalid' }).success).toBe(false);
  });

  it('omits geodata and EXIF-derived fields when queried through a shared link with showExif disabled', async () => {
    const { service, ctx } = createTimelineHarness();
    const sharedLinks = ctx.get(SharedLinkRepository);
    const { user: owner } = await ctx.newUser();
    const { asset } = await ctx.newAsset({
      ownerId: owner.id,
      localDateTime: new Date('1970-02-12'),
    });
    const { album } = await ctx.newAlbum({ ownerId: owner.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const { id: linkId } = await sharedLinks.create({
      allowUpload: false,
      key: Buffer.from('123'),
      type: SharedLinkType.Album,
      userId: owner.id,
      albumId: album.id,
    });
    await ctx.newExif({ assetId: asset.id, city: 'Austin', country: 'USA' });

    const linkAuth = factory.auth({ sharedLink: { id: linkId, showExif: false } });
    const payload = await readBucket(service, linkAuth, { albumId: album.id, timeBucket: '1970-02-01' });

    for (const redactedColumn of ['city', 'country', 'rating', 'originalFileName']) {
      expect(payload).not.toHaveProperty(redactedColumn);
    }
  });

  it('restricts trashed timeline results to the asset owner across every narrowing dimension (FL-1846)', async () => {
    const { service, ctx } = createTimelineHarness();
    const { user: owner } = await ctx.newUser();
    const { user: collaborator } = await ctx.newUser();
    const capturedAt = new Date('1970-02-10');

    const { asset: trashedAsset } = await ctx.newAsset({
      ownerId: owner.id,
      localDateTime: capturedAt,
      deletedAt: new Date(),
    });
    await ctx.newExif({ assetId: trashedAsset.id, make: 'Canon' });

    const { person } = await ctx.newPerson({ ownerId: owner.id, name: 'Ada' });
    await ctx.newAssetFace({ assetId: trashedAsset.id, personGroupId: person.personGroupId });

    const { album } = await ctx.newAlbum({ ownerId: owner.id }, [trashedAsset.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: collaborator.id, role: AlbumUserRole.Editor });
    await ctx.database
      .insertInto('asset_favorite')
      .values({ assetId: trashedAsset.id, userId: collaborator.id })
      .execute();

    const collaboratorAuth = factory.auth({ user: { id: collaborator.id } });
    const ownerAuth = factory.auth({ user: { id: owner.id } });

    const scopes: TimeBucketDto[] = [
      { albumId: album.id },
      { personId: person.personGroupId },
      { albumId: album.id, personId: person.personGroupId },
      { filter: { personIds: { any: [person.personGroupId] } } },
      { isFavorite: true },
    ];

    for (const scope of scopes) {
      await expect(service.getTimeBuckets(collaboratorAuth, { ...scope, isTrashed: true })).resolves.toEqual([]);
      const bucketPayload = await readBucket(service, collaboratorAuth, {
        ...scope,
        isTrashed: true,
        timeBucket: '1970-02-01',
      });
      expect(bucketPayload.id).toEqual([]);
    }

    await expect(service.getTimeBuckets(ownerAuth, { albumId: album.id, isTrashed: true })).resolves.toEqual([
      { count: 1, timeBucket: '1970-02-01' },
    ]);
  });

  describe('time bucket summaries', () => {
    it('groups assets into descending monthly bucket counts', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const auth = factory.auth({ user: owner });

      const timestamps = [
        new Date('1970-01-01'),
        new Date('1970-02-10'),
        new Date('1970-02-11'),
        new Date('1970-02-11'),
      ];
      for (const localDateTime of timestamps) {
        const { asset } = await ctx.newAsset({ ownerId: owner.id, localDateTime });
        await ctx.newExif({ assetId: asset.id, make: 'Canon' });
      }

      await expect(service.getTimeBuckets(auth, {})).resolves.toEqual([
        { count: 3, timeBucket: '1970-02-01' },
        { count: 1, timeBucket: '1970-01-01' },
      ]);
    });

    it('rejects requests for a partner user locked timeline even with elevated permissions', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });

      const elevatedAuth = factory.auth({ user: viewer, session: { hasElevatedPermission: true } });

      await expect(
        service.getTimeBuckets(elevatedAuth, { userId: partner.id, visibility: AssetVisibility.Locked }),
      ).rejects.toThrow("You may not access another user's locked timeline");
    });

    it('rejects timeline bucket reads for an unrelated shared link', async () => {
      const { service } = createTimelineHarness();
      const unlinkedAuth = factory.auth({ sharedLink: {} });

      const pendingRequest = service.getTimeBuckets(unlinkedAuth, {});
      await expect(pendingRequest).rejects.toBeInstanceOf(BadRequestException);
      await expect(pendingRequest).rejects.toThrow('Not found or no timeline.read access');
    });
  });

  describe('single time bucket retrieval', () => {
    it('returns matching bucket metadata for a trashed asset', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: owner.id,
        localDateTime: new Date('1970-02-12'),
        deletedAt: new Date(),
      });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });

      const auth = factory.auth({ user: { id: owner.id } });
      const payload = await readBucket(service, auth, { timeBucket: '1970-02-01', isTrashed: true });
      expect(payload).toEqual(expect.objectContaining({ isTrashed: [true] }));
    });

    it('returns the full empty columnar structure when no assets exist in the bucket', async () => {
      const { service } = createTimelineHarness();
      const payload = await readBucket(service, factory.auth(), { timeBucket: '1970-02-01' });

      expect(payload).toEqual({
        aiContent: null,
        city: [],
        country: [],
        createdAt: [],
        dateAccuracy: null,
        duration: [],
        fileSizeInByte: [],
        height: [],
        id: [],
        visibility: [],
        isFavorite: [],
        isImage: [],
        isOffline: [],
        isTrashed: [],
        livePhotoVideoId: [],
        fileCreatedAt: [],
        localOffsetHours: [],
        originalFileName: [],
        ownerId: [],
        projectionType: [],
        rating: [],
        ratio: [],
        status: [],
        thumbhash: [],
        width: [],
      });
    });

    it('marks offline status for each asset in the bucket (FL-33)', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const offlineAsset = await seedDatedAsset(ctx, owner.id, new Date('1970-02-13'), {
        asset: { isOffline: true },
      });
      const onlineAsset = await seedDatedAsset(ctx, owner.id, new Date('1970-02-12'));

      const auth = factory.auth({ user: { id: owner.id } });
      const payload = await readBucket(service, auth, { timeBucket: '1970-02-01' });
      expect(payload).toEqual(
        expect.objectContaining({ id: [offlineAsset.id, onlineAsset.id], isOffline: [true, false] }),
      );
    });

    it('includes dateAccuracy entries only for buckets containing coarse-dated assets (FL-936)', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const yearOnlyAsset = await seedDatedAsset(ctx, owner.id, new Date('1975-01-01T00:00:00.000Z'), {
        asset: { dateAccuracy: 'year' },
        exif: { make: 'Epson' },
      });
      const exactJanAsset = await seedDatedAsset(ctx, owner.id, new Date('1975-01-20T10:00:00.000Z'), {
        exif: { make: 'Epson' },
      });
      const exactFebAsset = await seedDatedAsset(ctx, owner.id, new Date('1975-02-02T10:00:00.000Z'), {
        exif: { make: 'Epson' },
      });

      const auth = factory.auth({ user: { id: owner.id } });
      const janPayload = await readBucket(service, auth, { timeBucket: '1975-01-01' });
      expect(janPayload).toEqual(
        expect.objectContaining({ id: [exactJanAsset.id, yearOnlyAsset.id], dateAccuracy: [null, 'year'] }),
      );

      const febPayload = await readBucket(service, auth, { timeBucket: '1975-02-01' });
      expect(febPayload.id).toEqual([exactFebAsset.id]);
      expect(febPayload.dateAccuracy).toBeNull();
    });

    it('projects EXIF star ratings and returns null for unrated items (FL-33)', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const ratedAsset = await seedDatedAsset(ctx, owner.id, new Date('1970-02-13'), { exif: { rating: 4 } });
      const unratedAsset = await seedDatedAsset(ctx, owner.id, new Date('1970-02-12'));

      const auth = factory.auth({ user: { id: owner.id } });
      const payload = await readBucket(service, auth, { timeBucket: '1970-02-01' });
      expect(payload).toEqual(expect.objectContaining({ id: [ratedAsset.id, unratedAsset.id], rating: [4, null] }));
    });

    it('exposes original file names required by the Work layout (FL-33)', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const namedAsset = await seedDatedAsset(ctx, owner.id, new Date('1970-02-13'), {
        asset: { originalFileName: 'IMG_0042.HEIC' },
      });

      const auth = factory.auth({ user: { id: owner.id } });
      const payload = await readBucket(service, auth, { timeBucket: '1970-02-01' });
      expect(payload).toEqual(expect.objectContaining({ id: [namedAsset.id], originalFileName: ['IMG_0042.HEIC'] }));
    });

    it('supports five-digit extended year bucket identifiers', async () => {
      const { service } = createTimelineHarness();
      const payload = await readBucket(service, factory.auth(), { timeBucket: '012345-01-01' });
      expect(payload).toEqual(expect.objectContaining({ id: [] }));
    });

    it('returns deleted assets when querying the trash view for a bucket', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: owner.id,
        localDateTime: new Date('1970-02-12'),
        deletedAt: new Date(),
      });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });

      const auth = factory.auth({ user: { id: owner.id } });
      const payload = await readBucket(service, auth, { timeBucket: '1970-02-01', isTrashed: true });
      expect(payload).toEqual(expect.objectContaining({ isTrashed: [true] }));
    });

    it('returns only the viewer copy for partner-shared media and blocks reading the partner timeline (FL-326)', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: sharer } = await ctx.newUser();
      const { user: recipient } = await ctx.newUser();
      await ctx.newPartner({ sharedById: sharer.id, sharedWithId: recipient.id });

      const capturedAt = new Date('1970-02-12');
      const { asset: sharerOriginal } = await ctx.newAsset({ ownerId: sharer.id, localDateTime: capturedAt });
      await ctx.newExif({ assetId: sharerOriginal.id, make: 'Canon' });

      // Recipient's mirrored copy created by the copy workflow.
      const { asset: recipientCopy } = await ctx.newAsset({
        ownerId: recipient.id,
        checksum: sharerOriginal.checksum,
        localDateTime: capturedAt,
      });
      await ctx.newExif({ assetId: recipientCopy.id, make: 'Canon' });

      const recipientAuth = factory.auth({ user: { id: recipient.id } });
      const payload = await readBucket(service, recipientAuth, {
        timeBucket: '1970-02-01',
        userId: recipient.id,
        visibility: AssetVisibility.Timeline,
      });
      expect(payload.id).toEqual([recipientCopy.id]);

      await expect(service.getTimeBuckets(recipientAuth, { userId: sharer.id })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('locked album members (FL-32)', () => {
    it('reveals an album owner locked assets only to the owner elevated session', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { user: collaborator } = await ctx.newUser();
      const capturedAt = new Date('1970-02-10');

      const standardAsset = await seedDatedAsset(ctx, owner.id, capturedAt);
      const lockedAsset = await seedDatedAsset(ctx, owner.id, capturedAt, {
        asset: { visibility: AssetVisibility.Locked },
      });

      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [standardAsset.id, lockedAsset.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: collaborator.id, role: AlbumUserRole.Editor });

      const elevatedOwnerAuth = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });
      const standardOwnerAuth = factory.auth({ user: { id: owner.id } });
      const elevatedCollaboratorAuth = factory.auth({
        user: { id: collaborator.id },
        session: { hasElevatedPermission: true },
      });

      await expect(service.getTimeBuckets(elevatedOwnerAuth, { albumId: album.id })).resolves.toEqual([
        { count: 2, timeBucket: '1970-02-01' },
      ]);
      await expect(service.getTimeBuckets(standardOwnerAuth, { albumId: album.id })).resolves.toEqual([
        { count: 1, timeBucket: '1970-02-01' },
      ]);
      await expect(service.getTimeBuckets(elevatedCollaboratorAuth, { albumId: album.id })).resolves.toEqual([
        { count: 1, timeBucket: '1970-02-01' },
      ]);

      // Explicitly requesting Locked visibility inside an album scopes strictly to the caller's own locked assets.
      await expect(
        service.getTimeBuckets(elevatedOwnerAuth, { albumId: album.id, visibility: AssetVisibility.Locked }),
      ).resolves.toEqual([{ count: 1, timeBucket: '1970-02-01' }]);
      await expect(
        service.getTimeBuckets(elevatedCollaboratorAuth, { albumId: album.id, visibility: AssetVisibility.Locked }),
      ).resolves.toEqual([]);

      const collaboratorBucket = await readBucket(service, elevatedCollaboratorAuth, {
        albumId: album.id,
        timeBucket: '1970-02-01',
      });
      expect(collaboratorBucket.id).toEqual([standardAsset.id]);
    });
  });

  describe('locked view and suppression rules (FL-34)', () => {
    it('combines explicit locks with owner suppression-rule matches in the Locked view only', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const capturedAt = new Date('1970-02-10');

      const addItem = (ownerId: string, visibility = AssetVisibility.Timeline) =>
        seedDatedAsset(ctx, ownerId, capturedAt, { asset: { visibility } });

      const regularItem = await addItem(owner.id);
      const lockedItem = await addItem(owner.id, AssetVisibility.Locked);
      const taggedTimelineItem = await addItem(owner.id);
      const taggedArchiveItem = await addItem(owner.id, AssetVisibility.Archive);
      const taggedHiddenItem = await addItem(owner.id, AssetVisibility.Hidden);
      const outsiderTaggedItem = await addItem(outsider.id);

      const { tag: privateTag } = await ctx.newTag({ userId: owner.id, value: 'Private' });
      await ctx.newTagAsset({
        tagIds: [privateTag.id],
        assetIds: [taggedTimelineItem.id, taggedArchiveItem.id, taggedHiddenItem.id, outsiderTaggedItem.id],
      });

      // the owner's stored rule, which is what a link or a share asks (FL-2513)
      await ctx.database
        .insertInto('user_metadata')
        .values({
          userId: owner.id,
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: [privateTag.id], scope: 'visible' } } },
        } as never)
        .execute();

      const suppressionSpec = {
        userId: owner.id,
        includeNsfw: false,
        tagIds: [privateTag.id],
        personIds: [],
        petIds: [],
      };

      const elevatedAuth = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });
      elevatedAuth.suppressedContent = { ...suppressionSpec, scope: 'visible' };

      const standardAuth = factory.auth({ user: { id: owner.id } });
      standardAuth.suppressedContent = { ...suppressionSpec, scope: 'visible' };
      standardAuth.hiddenContent = standardAuth.suppressedContent;

      const lockedBucket = await readBucket(service, elevatedAuth, {
        timeBucket: '1970-02-01',
        visibility: AssetVisibility.Locked,
      });
      expect(new Set(lockedBucket.id)).toEqual(new Set([lockedItem.id, taggedTimelineItem.id, taggedArchiveItem.id]));
      const matchedIdx = lockedBucket.id.indexOf(taggedTimelineItem.id);
      expect(lockedBucket.visibility[matchedIdx]).toBe(AssetVisibility.Timeline);
      expect(lockedBucket.lockReason[matchedIdx]).toBeNull();
      // FL-2513: only the unlocked owner is told which photos a rule hides
      expect(lockedBucket.hiddenByRules?.[matchedIdx]).toBe(true);
      expect(lockedBucket.hiddenByRules?.[lockedBucket.id.indexOf(lockedItem.id)]).toBe(false);

      await expect(service.getTimeBuckets(elevatedAuth, { visibility: AssetVisibility.Locked })).resolves.toEqual([
        { count: 3, timeBucket: '1970-02-01' },
      ]);

      const orderedLocked = await readOrderedTimeline(service, elevatedAuth, {
        sort: 'filename',
        skip: 0,
        take: 10,
        visibility: AssetVisibility.Locked,
      });
      expect(new Set(orderedLocked.id)).toEqual(new Set(lockedBucket.id));

      // Filtering by lockReason narrows to explicit lock records and excludes rule-only matches.
      const markedOnlyBucket = await readBucket(service, elevatedAuth, {
        timeBucket: '1970-02-01',
        visibility: AssetVisibility.Locked,
        lockReason: AssetLockReason.Marked,
      });
      expect(markedOnlyBucket.id).toEqual([lockedItem.id]);

      // Standard sessions exclude rule matches from the timeline and cannot read the Locked view.
      const standardTimeline = await readBucket(service, standardAuth, {
        timeBucket: '1970-02-01',
        visibility: AssetVisibility.Timeline,
      });
      expect(standardTimeline.id).toEqual([regularItem.id]);
      expect(standardTimeline.hiddenByRules).toBeUndefined();

      await expect(
        service.getTimeBucket(standardAuth, { timeBucket: '1970-02-01', visibility: AssetVisibility.Locked }),
      ).rejects.toBeInstanceOf(Error);
    });
  });

  describe('migrated legacy locked-folder assets (FL-195)', () => {
    it('surfaces migrated locked-folder items across standard views of an elevated owner session only', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: partner.id });

      const capturedAt = new Date('1970-02-12');
      const regularItem = await seedDatedAsset(ctx, owner.id, capturedAt);
      const migratedTimelineItem = await seedDatedAsset(ctx, owner.id, capturedAt);
      const migratedArchiveItem = await seedDatedAsset(ctx, owner.id, capturedAt, {
        asset: { visibility: AssetVisibility.Archive },
      });

      await ctx.database
        .insertInto('asset_lock')
        .values(
          [migratedTimelineItem.id, migratedArchiveItem.id].map((assetId) => ({
            assetId,
            reason: AssetLockReason.FrameleafLockedFolder,
            previousVisibility: AssetVisibility.Locked,
          })),
        )
        .execute();

      const standardOwner = factory.auth({ user: { id: owner.id } });
      const elevatedOwner = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });
      const elevatedPartner = factory.auth({ user: { id: partner.id }, session: { hasElevatedPermission: true } });

      const fetchFebBucket = (auth: AuthContext, dto: Record<string, unknown>) =>
        readBucket(service, auth, { timeBucket: '1970-02-01', ...dto });

      expect((await fetchFebBucket(standardOwner, { visibility: AssetVisibility.Timeline })).id).toEqual([
        regularItem.id,
      ]);

      const unlockedTimeline = await fetchFebBucket(elevatedOwner, { visibility: AssetVisibility.Timeline });
      expect(new Set(unlockedTimeline.id)).toEqual(new Set([regularItem.id, migratedTimelineItem.id]));
      expect(unlockedTimeline.lockReason[unlockedTimeline.id.indexOf(migratedTimelineItem.id)]).toBe(
        AssetLockReason.FrameleafLockedFolder,
      );

      expect((await fetchFebBucket(elevatedOwner, { visibility: AssetVisibility.Archive })).id).toEqual([
        migratedArchiveItem.id,
      ]);
      await expect(service.getTimeBuckets(elevatedOwner, { visibility: AssetVisibility.Timeline })).resolves.toEqual([
        { count: 2, timeBucket: '1970-02-01' },
      ]);

      // Favorites queries omit visibility; unlocked sessions still include favorited migrated items.
      await ctx.database
        .updateTable('asset')
        .set({ isFavorite: true })
        .where('id', 'in', [regularItem.id, migratedTimelineItem.id])
        .execute();

      expect((await fetchFebBucket(standardOwner, { isFavorite: true })).id).toEqual([regularItem.id]);
      expect(new Set((await fetchFebBucket(elevatedOwner, { isFavorite: true })).id)).toEqual(
        new Set([regularItem.id, migratedTimelineItem.id]),
      );
      await expect(service.getTimeBuckets(elevatedOwner, { isFavorite: true })).resolves.toEqual([
        { count: 2, timeBucket: '1970-02-01' },
      ]);

      await expect(
        fetchFebBucket(elevatedPartner, { userId: owner.id, visibility: AssetVisibility.Timeline }),
      ).rejects.toThrow('Not found or no timeline.read access');
    });
  });

  describe('ordered timeline paging (FL-30, S-15)', () => {
    const seedNamedFebAsset = async (
      ctx: TimelineCtx,
      ownerId: string,
      originalFileName: string,
      dayOfMonth: number,
      exifFields: { rating?: number | null; city?: string } = {},
      assetOverrides: { visibility?: AssetVisibility } = {},
    ) => {
      const capturedAt = new Date(`1970-02-${String(dayOfMonth).padStart(2, '0')}`);
      return seedDatedAsset(ctx, ownerId, capturedAt, {
        asset: { originalFileName, ...assetOverrides },
        exif: { make: 'Canon', ...exifFields },
      });
    };

    it('sorts case-insensitively by filename across buckets and paginates without gaps or duplicates', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const beach = await seedNamedFebAsset(ctx, owner.id, 'beach.jpg', 1);
      const alps = await seedNamedFebAsset(ctx, owner.id, 'Alps.jpg', 20);
      const canyon = await seedNamedFebAsset(ctx, owner.id, 'canyon.jpg', 10);
      const auth = factory.auth({ user: { id: owner.id } });

      const fullListing = await readOrderedTimeline(service, auth, { sort: 'filename', skip: 0, take: 10 });
      expect(fullListing.id).toEqual([alps.id, beach.id, canyon.id]);
      expect(fullListing.originalFileName).toEqual(['Alps.jpg', 'beach.jpg', 'canyon.jpg']);

      const pageOne = await readOrderedTimeline(service, auth, { sort: 'filename', skip: 0, take: 2 });
      const pageTwo = await readOrderedTimeline(service, auth, { sort: 'filename', skip: 2, take: 2 });
      expect([...pageOne.id, ...pageTwo.id]).toEqual([alps.id, beach.id, canyon.id]);
    });

    it('sorts by descending rating with unrated items as zero, rejected last, and ties newest first', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const rejected = await seedNamedFebAsset(ctx, owner.id, 'r.jpg', 5, { rating: -1 });
      const unratedOlder = await seedNamedFebAsset(ctx, owner.id, 'u1.jpg', 1, { rating: null });
      const unratedNewer = await seedNamedFebAsset(ctx, owner.id, 'u2.jpg', 9, { rating: null });
      const fiveStar = await seedNamedFebAsset(ctx, owner.id, 'f.jpg', 3, { rating: 5 });
      const twoStar = await seedNamedFebAsset(ctx, owner.id, 't.jpg', 4, { rating: 2 });
      const auth = factory.auth({ user: { id: owner.id } });

      const ordered = await readOrderedTimeline(service, auth, { sort: 'rating', skip: 0, take: 10 });
      expect(ordered.id).toEqual([fiveStar.id, twoStar.id, unratedNewer.id, unratedOlder.id, rejected.id]);
      expect(ordered.rating).toEqual([5, 2, null, null, -1]);
    });

    it.each(['filename', 'rating'] as const)(
      'paginates forward and backward by %s across ties while preserving owner and visibility boundaries',
      async (sortMode) => {
        const { service, ctx } = createTimelineHarness();
        const { user: owner } = await ctx.newUser();
        const { user: outsider } = await ctx.newUser();
        const ownerAuth = factory.auth({ user: { id: owner.id } });

        const specs: ReadonlyArray<readonly [string, number, number | null]> = [
          ['same.jpg', 5, 5],
          ['same.jpg', 5, 5],
          ['same.jpg', 4, 5],
          ['z.jpg', 3, 0],
          ['z.jpg', 3, null],
          ['z.jpg', 1, -1],
        ];
        const visibleIds: string[] = [];
        for (const [fileName, day, rating] of specs) {
          const item = await seedNamedFebAsset(ctx, owner.id, fileName, day, { rating });
          visibleIds.push(item.id);
        }

        // Assets lacking EXIF rows remain excluded, matching time-bucket query semantics.
        const { asset: noExifAsset } = await ctx.newAsset({ ownerId: owner.id, originalFileName: 'same.jpg' });
        await seedNamedFebAsset(ctx, outsider.id, 'same.jpg', 5, { rating: 5 });
        await seedNamedFebAsset(ctx, owner.id, 'same.jpg', 5, { rating: 5 }, { visibility: AssetVisibility.Locked });
        await seedNamedFebAsset(ctx, owner.id, 'same.jpg', 5, { rating: 5 }, { visibility: AssetVisibility.Archive });

        const baseQuery = { sort: sortMode, visibility: AssetVisibility.Timeline, skip: 0, take: 2 };
        const complete = await readOrderedTimeline(service, ownerAuth, { ...baseQuery, take: 100 });
        expect(new Set(complete.id)).toEqual(new Set(visibleIds));
        expect(complete.id).not.toContain(noExifAsset.id);

        const forwardPages = [await readOrderedTimeline(service, ownerAuth, baseQuery)];
        while (forwardPages.at(-1)!.id.length > 0) {
          forwardPages.push(
            await readOrderedTimeline(service, ownerAuth, {
              ...baseQuery,
              skip: 999,
              after: forwardPages.at(-1)!.endCursor,
            }),
          );
        }
        expect(forwardPages.flatMap((page) => page.id)).toEqual(complete.id);

        const tailPage = await readOrderedTimeline(service, ownerAuth, { ...baseQuery, skip: 4 });
        expect(tailPage.id).toEqual(complete.id.slice(4, 6));

        const midPage = await readOrderedTimeline(service, ownerAuth, { ...baseQuery, before: tailPage.startCursor });
        expect(midPage.id).toEqual(complete.id.slice(2, 4));

        const headPage = await readOrderedTimeline(service, ownerAuth, { ...baseQuery, before: midPage.startCursor });
        expect(headPage.id).toEqual(complete.id.slice(0, 2));

        // Passing another user's cursor only indicates sort position and never leaks their rows.
        const outsiderPage = await readOrderedTimeline(service, factory.auth({ user: { id: outsider.id } }), {
          ...baseQuery,
          after: headPage.endCursor,
        });
        expect(outsiderPage.ownerId.every((id: string) => id === outsider.id)).toBe(true);
      },
    );

    it('matches time-bucket visibility enforcement for Locked assets in ordinary and elevated sessions', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();

      const regularAsset = await seedNamedFebAsset(ctx, owner.id, 'a.jpg', 1);
      const lockedAsset = await seedNamedFebAsset(
        ctx,
        owner.id,
        'b.jpg',
        2,
        {},
        {
          visibility: AssetVisibility.Locked,
        },
      );

      const standardAuth = factory.auth({ user: { id: owner.id } });
      const elevatedAuth = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });

      const standardPage = await readOrderedTimeline(service, standardAuth, {
        sort: 'filename',
        skip: 0,
        take: 10,
        visibility: AssetVisibility.Timeline,
      });
      expect(standardPage.id).toEqual([regularAsset.id]);

      await expect(
        service.getTimelineOrdered(standardAuth, {
          sort: 'filename',
          skip: 0,
          take: 10,
          visibility: AssetVisibility.Locked,
        }),
      ).rejects.toBeInstanceOf(Error);

      const elevatedLockedPage = await readOrderedTimeline(service, elevatedAuth, {
        sort: 'filename',
        skip: 0,
        take: 10,
        visibility: AssetVisibility.Locked,
      });
      expect(elevatedLockedPage.id).toEqual([lockedAsset.id]);

      const elevatedLockedBucket = await readBucket(service, elevatedAuth, {
        timeBucket: '1970-02-01',
        visibility: AssetVisibility.Locked,
      });
      expect(elevatedLockedPage.id).toEqual(elevatedLockedBucket.id);
    });

    it('returns dimensions and byte size for authenticated list views while hiding them and blocking sorts on no-EXIF links', async () => {
      const { service, ctx } = createTimelineHarness();
      const sharedLinks = ctx.get(SharedLinkRepository);
      const { user: owner } = await ctx.newUser();

      const asset = await seedDatedAsset(ctx, owner.id, new Date('1970-02-12'), {
        asset: { originalFileName: 'a.jpg', width: 4000, height: 3000 },
        exif: { fileSizeInByte: 1_234_567 },
      });

      const ownerAuth = factory.auth({ user: { id: owner.id } });
      const orderedPage = await readOrderedTimeline(service, ownerAuth, { sort: 'filename', skip: 0, take: 10 });
      expect(orderedPage).toEqual(
        expect.objectContaining({ width: [4000], height: [3000], fileSizeInByte: [1_234_567] }),
      );

      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      const { id: linkId } = await sharedLinks.create({
        allowUpload: false,
        key: Buffer.from('456'),
        type: SharedLinkType.Album,
        userId: owner.id,
        albumId: album.id,
      });

      const linkAuth = factory.auth({ sharedLink: { id: linkId, showExif: false } });
      const linkBucket = await readBucket(service, linkAuth, { albumId: album.id, timeBucket: '1970-02-01' });
      expect(linkBucket.id).toEqual([asset.id]);
      for (const hiddenField of ['width', 'height', 'fileSizeInByte', 'originalFileName', 'rating']) {
        expect(linkBucket).not.toHaveProperty(hiddenField);
      }

      await expect(
        service.getTimelineOrdered(linkAuth, { albumId: album.id, sort: 'filename', skip: 0, take: 10 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('best photos filtering and quality sort (LIB-P3)', () => {
    const seedFebCandidate = (
      ctx: TimelineCtx,
      ownerId: string,
      dayOfMonth: number,
      assetOverrides: { type?: AssetType; visibility?: AssetVisibility } = {},
    ) =>
      seedDatedAsset(ctx, ownerId, new Date(`1970-02-${String(dayOfMonth).padStart(2, '0')}`), {
        asset: assetOverrides,
      });

    it('restricts Best Photos results to qualifying caller-owned items across buckets, sorting, highlights, and shared albums', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { user: peer } = await ctx.newUser();
      const ownerAuth = factory.auth({ user: { id: owner.id } });

      const qualifyingStill = await seedFebCandidate(ctx, owner.id, 3);
      const qualifyingClip = await seedFebCandidate(ctx, owner.id, 5, { type: AssetType.Video });
      const subThreshold = await seedFebCandidate(ctx, owner.id, 6);
      await seedFebCandidate(ctx, owner.id, 7); // unscored baseline asset
      const archivedHigh = await seedFebCandidate(ctx, owner.id, 8, { visibility: AssetVisibility.Archive });
      const lockedHigh = await seedFebCandidate(ctx, owner.id, 9, { visibility: AssetVisibility.Locked });
      const foreignScoredOwn = await seedFebCandidate(ctx, owner.id, 10);
      const peerQualifying = await seedFebCandidate(ctx, peer.id, 4);

      await insertBestScore(ctx, qualifyingStill.id, owner.id, 0.95);
      await insertBestScore(ctx, qualifyingClip.id, owner.id, 0.92);
      await insertBestScore(ctx, subThreshold.id, owner.id, 0.89);
      await insertBestScore(ctx, archivedHigh.id, owner.id, 0.97);
      await insertBestScore(ctx, lockedHigh.id, owner.id, 0.99);
      await insertBestScore(ctx, foreignScoredOwn.id, peer.id, 0.99);
      await insertBestScore(ctx, peerQualifying.id, peer.id, 0.99);

      const { album: sharedAlbum } = await ctx.newAlbum({ ownerId: peer.id }, [peerQualifying.id, qualifyingStill.id]);
      await ctx.newAlbumUser({ albumId: sharedAlbum.id, userId: owner.id, role: AlbumUserRole.Editor });

      const bestQuery = TimeBucketDto.schema.parse({ bestPhotos: 'true', visibility: AssetVisibility.Timeline });
      await expect(service.getTimeBuckets(ownerAuth, bestQuery)).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 2 },
      ]);

      const bestBucket = await readBucket(service, ownerAuth, { ...bestQuery, timeBucket: '1970-02-01' });
      expect(bestBucket.id).toEqual([qualifyingClip.id, qualifyingStill.id]);

      const qualityOrdered = await readOrderedTimeline(service, ownerAuth, {
        ...bestQuery,
        sort: 'quality',
        skip: 0,
        take: 10,
      });
      expect(qualityOrdered.id).toEqual([qualifyingStill.id, qualifyingClip.id]);

      await expect(service.getTimelineHighlights(ownerAuth, { ...bestQuery, grouping: 'month' })).resolves.toEqual([
        expect.objectContaining({ timeBucket: '1970-02-01', count: 2, keyAssetId: qualifyingStill.id }),
      ]);

      // Without bestPhotos enabled, all five timeline-visible assets remain counted.
      await expect(service.getTimeBuckets(ownerAuth, { visibility: AssetVisibility.Timeline })).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 5 },
      ]);

      // Inside a shared album, bestPhotos includes only the caller's own qualifying item.
      await expect(service.getTimeBuckets(ownerAuth, { albumId: sharedAlbum.id })).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 2 },
      ]);
      await expect(service.getTimeBuckets(ownerAuth, { albumId: sharedAlbum.id, bestPhotos: true })).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 1 },
      ]);

      const sharedAlbumBestBucket = await readBucket(service, ownerAuth, {
        albumId: sharedAlbum.id,
        bestPhotos: true,
        timeBucket: '1970-02-01',
      });
      expect(sharedAlbumBestBucket.id).toEqual([qualifyingStill.id]);

      await expect(service.getTimeBuckets(ownerAuth, { userId: peer.id, bestPhotos: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('ranks by quality with unscored assets last and preserves float precision across cursor seeks', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const ownerAuth = factory.auth({ user: { id: owner.id } });

      // Full-precision double ensures keyset cursors do not round away tie boundaries.
      const exactDouble = 0.9123456789012345;
      const candidatePlan: ReadonlyArray<readonly [number, number | null]> = [
        [5, exactDouble],
        [5, exactDouble],
        [4, exactDouble],
        [1, 0.95],
        [9, 0.5],
        [3, null],
        [3, null],
      ];

      const seededIds: string[] = [];
      for (const [day, scoreVal] of candidatePlan) {
        const item = await seedFebCandidate(ctx, owner.id, day);
        if (scoreVal !== null) {
          await insertBestScore(ctx, item.id, owner.id, scoreVal);
        }
        seededIds.push(item.id);
      }

      // Scores written for another user must not affect the caller's ranking.
      const foreignScored = await seedFebCandidate(ctx, owner.id, 2);
      await insertBestScore(ctx, foreignScored.id, outsider.id, 0.99);
      seededIds.push(foreignScored.id);

      const pageParams = { sort: 'quality' as const, visibility: AssetVisibility.Timeline, skip: 0, take: 2 };
      const allRanked = await readOrderedTimeline(service, ownerAuth, { ...pageParams, take: 100 });
      const tiedDoublePair = seededIds.slice(0, 2).toSorted();
      expect(allRanked.id).toEqual([
        seededIds[3],
        ...tiedDoublePair,
        seededIds[2],
        seededIds[4],
        ...seededIds.slice(5, 7).toSorted(),
        foreignScored.id,
      ]);

      const walkedPages = [await readOrderedTimeline(service, ownerAuth, pageParams)];
      while (walkedPages.at(-1)!.id.length > 0) {
        walkedPages.push(
          await readOrderedTimeline(service, ownerAuth, { ...pageParams, after: walkedPages.at(-1)!.endCursor }),
        );
      }
      expect(walkedPages.flatMap((page) => page.id)).toEqual(allRanked.id);

      const secondSlice = await readOrderedTimeline(service, ownerAuth, { ...pageParams, skip: 2 });
      expect(secondSlice.id).toEqual(allRanked.id.slice(2, 4));

      const firstSliceViaBefore = await readOrderedTimeline(service, ownerAuth, {
        ...pageParams,
        before: secondSlice.startCursor,
      });
      expect(firstSliceViaBefore.id).toEqual(allRanked.id.slice(0, 2));

      const qualifyingOnly = await readOrderedTimeline(service, ownerAuth, {
        ...pageParams,
        bestPhotos: true,
        take: 100,
      });
      expect(qualifyingOnly.id).toEqual([seededIds[3], ...tiedDoublePair, seededIds[2]]);
    });
  });

  describe('tag hierarchy matching (DISCOVERY-P4)', () => {
    it('includes nested child tags by default and restricts to exact matches when withChildTags is false', async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const ownerAuth = factory.auth({ user: { id: owner.id } });

      const [rootTag, childTag] = await upsertTags(ctx.get(TagRepository), {
        userId: owner.id,
        tags: ['Trips', 'Trips/Japan'],
      });

      const capturedAt = new Date('1970-02-12');
      const rootAsset = await seedDatedAsset(ctx, owner.id, capturedAt);
      const nestedAsset = await seedDatedAsset(ctx, owner.id, capturedAt);
      await ctx.newTagAsset({ tagIds: [rootTag.id], assetIds: [rootAsset.id] });
      await ctx.newTagAsset({ tagIds: [childTag.id], assetIds: [nestedAsset.id] });

      await expect(service.getTimeBuckets(ownerAuth, { tagId: rootTag.id })).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 2 },
      ]);

      const exactRootQuery = TimeBucketDto.schema.parse({ tagId: rootTag.id, withChildTags: 'false' });
      await expect(service.getTimeBuckets(ownerAuth, exactRootQuery)).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 1 },
      ]);

      const exactRootBucket = await readBucket(service, ownerAuth, { ...exactRootQuery, timeBucket: '1970-02-01' });
      expect(exactRootBucket.id).toEqual([rootAsset.id]);

      await expect(service.getTimeBuckets(ownerAuth, { tagId: childTag.id, withChildTags: false })).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 1 },
      ]);
    });
  });

  describe('structured timeline search filters (FL-425)', () => {
    const buildFilterFixture = async () => {
      const { service, ctx } = createTimelineHarness();
      const { user: owner } = await ctx.newUser();
      const { user: outsider } = await ctx.newUser();
      const { person: personOne } = await ctx.newPerson({ ownerId: owner.id });
      const { person: personTwo } = await ctx.newPerson({ ownerId: owner.id });
      const { tag: hikeTag } = await ctx.newTag({ userId: owner.id, value: 'Hikes' });

      const addMedia = async (
        isoTimestamp: string,
        exifFields: { make?: string; city?: string; rating?: number; latitude?: number; longitude?: number },
        options: {
          people?: string[];
          ownerId?: string;
          type?: AssetType;
          visibility?: AssetVisibility;
        } = {},
      ) => {
        const { people = [], ownerId = owner.id, ...assetOverrides } = options;
        const { asset } = await ctx.newAsset({
          ownerId,
          fileCreatedAt: new Date(isoTimestamp),
          localDateTime: new Date(`${isoTimestamp.slice(0, 10)}T00:00:00.000Z`),
          ...assetOverrides,
        });
        await ctx.newExif({ assetId: asset.id, ...exifFields });
        for (const personGroupId of people) {
          await ctx.newAssetFace({ assetId: asset.id, personGroupId });
        }
        return asset;
      };

      const mountainDawn = await addMedia(
        '1970-02-10T08:00:00.000Z',
        { make: 'Canon', city: 'Banff', rating: 5, latitude: 51.178, longitude: -115.571 },
        { people: [personOne.personGroupId, personTwo.personGroupId] },
      );
      const mountainDusk = await addMedia('1970-02-10T18:00:00.000Z', {
        make: 'Canon',
        city: 'Banff',
        rating: 1,
      });
      const parisShot = await addMedia(
        '1970-02-20T12:00:00.000Z',
        { make: 'Canon', city: 'Paris', rating: 2, latitude: 48.857, longitude: 2.352 },
        { people: [personOne.personGroupId] },
      );
      const mountainClip = await addMedia(
        '1970-03-05T12:00:00.000Z',
        { make: 'Nikon', city: 'Banff', rating: 4 },
        { people: [personOne.personGroupId, personTwo.personGroupId], type: AssetType.Video },
      );
      const archivedMountain = await addMedia(
        '1970-02-11T12:00:00.000Z',
        { make: 'Canon', city: 'Banff', rating: 5 },
        { people: [personOne.personGroupId, personTwo.personGroupId], visibility: AssetVisibility.Archive },
      );
      const lockedMountain = await addMedia(
        '1970-02-12T12:00:00.000Z',
        { make: 'Canon', city: 'Banff', rating: 5 },
        { people: [personOne.personGroupId, personTwo.personGroupId], visibility: AssetVisibility.Locked },
      );
      const outsiderCanon = await addMedia('1970-02-13T12:00:00.000Z', { make: 'Canon' }, { ownerId: outsider.id });

      await ctx.newTagAsset({ tagIds: [hikeTag.id], assetIds: [mountainDawn.id, mountainClip.id] });
      const ownerAuth = factory.auth({ user: { id: owner.id } });

      return {
        service,
        ctx,
        owner,
        outsider,
        ownerAuth,
        personOne,
        personTwo,
        hikeTag,
        addMedia,
        media: {
          mountainDawn,
          mountainDusk,
          parisShot,
          mountainClip,
          archivedMountain,
          lockedMountain,
          outsiderCanon,
        },
      };
    };

    const listBucketIds = async (
      service: TimelineService,
      auth: AuthContext,
      dto: TimeBucketDto,
      timeBucket: string,
    ): Promise<string[]> => (await readBucket(service, auth, { ...dto, timeBucket })).id as string[];

    it('narrows bucket counts, bucket order, ordered pages, and highlights uniformly', async () => {
      const { service, ownerAuth, media } = await buildFilterFixture();
      const query: TimeBucketDto = {
        ...encodeFilterQuery({ make: { eq: 'Canon' } }),
        visibility: AssetVisibility.Timeline,
        withStacked: true,
      };

      await expect(service.getTimeBuckets(ownerAuth, query)).resolves.toEqual([{ timeBucket: '1970-02-01', count: 3 }]);

      expect(await listBucketIds(service, ownerAuth, query, '1970-02-01')).toEqual([
        media.parisShot.id,
        media.mountainDusk.id,
        media.mountainDawn.id,
      ]);

      const ratingOrdered = await readOrderedTimeline(service, ownerAuth, {
        ...query,
        sort: 'rating',
        skip: 0,
        take: 10,
      });
      expect(ratingOrdered.id).toEqual([media.mountainDawn.id, media.parisShot.id, media.mountainDusk.id]);

      await expect(service.getTimelineHighlights(ownerAuth, { ...query, grouping: 'month' })).resolves.toEqual([
        expect.objectContaining({ timeBucket: '1970-02-01', count: 3, keyAssetId: media.mountainDawn.id }),
      ]);
    });

    // FL-1452: folder startsWith matches must treat LIKE metacharacters literally and exclude sibling folders.
    it('evaluates originalPath startsWith literally so folders never match siblings or wildcard lookalikes', async () => {
      const { service, ctx, owner, ownerAuth } = await buildFilterFixture();
      const capturedAt = new Date('1971-05-01T12:00:00.000Z');

      const seedAtPath = async (originalPath: string) => {
        const item = await seedDatedAsset(ctx, owner.id, capturedAt, {
          asset: { originalPath },
          exif: { make: 'Leica' },
        });
        return item.id;
      };

      const tripFile = await seedAtPath('/photos/Trip/a.jpg');
      const nestedTripFile = await seedAtPath('/photos/Trip/day 2/b.jpg');
      await seedAtPath('/photos/Trip2/c.jpg');
      const underscoreFile = await seedAtPath('/photos/Trip_1/d.jpg');
      await seedAtPath('/photos/TripA1/e.jpg');

      const fetchByPrefix = (startsWith: string) =>
        listBucketIds(
          service,
          ownerAuth,
          { ...encodeFilterQuery({ originalPath: { startsWith } }), visibility: AssetVisibility.Timeline },
          '1971-05-01',
        );

      expect(sortIds(await fetchByPrefix('/photos/Trip/'))).toEqual(sortIds([tripFile, nestedTripFile]));
      expect(await fetchByPrefix('/photos/Trip_1/')).toEqual([underscoreFile]);
    });

    it('matches SearchRepository semantics for multi-person all, any, and none predicates in the owner library', async () => {
      const { service, ctx, owner, ownerAuth, personOne, personTwo, media } = await buildFilterFixture();
      const searchRepo = ctx.get(SearchRepository);
      const searchScope = { userIds: [owner.id], lockedOwnerId: owner.id, viewingUserId: owner.id };
      const timelineOnly = { visibility: AssetVisibility.Timeline };

      const personClauses = [
        { all: [personOne.personGroupId, personTwo.personGroupId] },
        { any: [personOne.personGroupId, personTwo.personGroupId] },
        { none: [personTwo.personGroupId] },
        { all: [personOne.personGroupId], none: [personTwo.personGroupId] },
      ];

      for (const personIds of personClauses) {
        const dto = { ...encodeFilterQuery({ personIds }), ...timelineOnly };
        const timelineIds = [
          ...(await listBucketIds(service, ownerAuth, dto, '1970-02-01')),
          ...(await listBucketIds(service, ownerAuth, dto, '1970-03-01')),
        ];

        const searchResult = await searchRepo.searchMetadataV3(
          { take: 100 },
          { filter: { personIds, visibility: { eq: AssetVisibility.Timeline } }, userIds: [owner.id] },
          searchScope,
        );

        expect(sortIds(timelineIds)).toEqual(sortIds(searchResult.items.map(({ id }) => id)));
        expect(timelineIds).not.toContain(media.archivedMountain.id);
        expect(timelineIds).not.toContain(media.lockedMountain.id);
      }

      const bothPeopleDto = {
        ...encodeFilterQuery({ personIds: { all: [personOne.personGroupId, personTwo.personGroupId] } }),
        ...timelineOnly,
      };
      await expect(service.getTimeBuckets(ownerAuth, bothPeopleDto)).resolves.toEqual([
        { timeBucket: '1970-03-01', count: 1 },
        { timeBucket: '1970-02-01', count: 1 },
      ]);
    });

    it('includes shared-album matches for multi-person predicates while enforcing visibility, none-only, and or-branch boundaries', async () => {
      const { service, ctx, owner, outsider, ownerAuth, personOne, personTwo, addMedia, media } =
        await buildFilterFixture();
      const pair = [personOne.personGroupId, personTwo.personGroupId];
      const nikonExif = { make: 'Nikon' };

      const sharedBoth = await addMedia('1970-02-14T12:00:00.000Z', nikonExif, {
        ownerId: outsider.id,
        people: pair,
      });
      const sharedOne = await addMedia('1970-02-15T12:00:00.000Z', nikonExif, {
        ownerId: outsider.id,
        people: [personOne.personGroupId],
      });
      const sharedEmpty = await addMedia('1970-02-16T12:00:00.000Z', nikonExif, { ownerId: outsider.id });
      const sharedLocked = await addMedia('1970-02-17T12:00:00.000Z', nikonExif, {
        ownerId: outsider.id,
        people: pair,
        visibility: AssetVisibility.Locked,
      });
      const unsharedBoth = await addMedia('1970-02-18T12:00:00.000Z', nikonExif, {
        ownerId: outsider.id,
        people: pair,
      });

      const { album: sharedAlbum } = await ctx.newAlbum({ ownerId: outsider.id }, [
        sharedBoth.id,
        sharedOne.id,
        sharedEmpty.id,
        sharedLocked.id,
      ]);
      await ctx.newAlbumUser({ albumId: sharedAlbum.id, userId: owner.id, role: AlbumUserRole.Viewer });

      const timelineOnly = { visibility: AssetVisibility.Timeline };

      const collectConsistentIds = async (dto: TimeBucketDto) => {
        const combined = [
          ...(await listBucketIds(service, ownerAuth, dto, '1970-02-01')),
          ...(await listBucketIds(service, ownerAuth, dto, '1970-03-01')),
        ];
        const bucketTotal = (await service.getTimeBuckets(ownerAuth, dto)).reduce((sum, entry) => sum + entry.count, 0);
        expect(bucketTotal).toBe(combined.length);

        const ordered = await readOrderedTimeline(service, ownerAuth, {
          ...dto,
          sort: 'filename',
          skip: 0,
          take: 100,
        });
        expect(sortIds(ordered.id)).toEqual(sortIds(combined));

        const highlightTotal = (await service.getTimelineHighlights(ownerAuth, { ...dto, grouping: 'month' })).reduce(
          (sum, entry) => sum + entry.count,
          0,
        );
        expect(highlightTotal).toBe(combined.length);

        return sortIds(combined);
      };

      const scenarios: Array<[object, string[]]> = [
        [{ all: pair }, [media.mountainDawn.id, media.mountainClip.id, sharedBoth.id]],
        [
          { any: pair },
          [media.mountainDawn.id, media.parisShot.id, media.mountainClip.id, sharedBoth.id, sharedOne.id],
        ],
        // A standalone `none` predicate stays scoped to the owner's library rather than pulling every shared album asset.
        [{ none: [personTwo.personGroupId] }, [media.mountainDusk.id, media.parisShot.id]],
        [{ all: [personOne.personGroupId], none: [personTwo.personGroupId] }, [media.parisShot.id, sharedOne.id]],
      ];

      const excludedAssets = [
        sharedLocked,
        unsharedBoth,
        media.outsiderCanon,
        media.archivedMountain,
        media.lockedMountain,
      ];

      for (const [personIds, expectedIds] of scenarios) {
        const actualIds = await collectConsistentIds({ ...encodeFilterQuery({ personIds }), ...timelineOnly });
        expect(actualIds, JSON.stringify(personIds)).toEqual(sortIds(expectedIds));
        for (const forbidden of excludedAssets) {
          expect(actualIds).not.toContain(forbidden.id);
        }
      }

      // Single-person parameter and structured filter produce identical results.
      expect(await collectConsistentIds({ personId: personOne.personGroupId, ...timelineOnly })).toEqual(
        await collectConsistentIds({
          ...encodeFilterQuery({ personIds: { any: [personOne.personGroupId] } }),
          ...timelineOnly,
        }),
      );

      // A person filter inside an `or` branch does not widen the sibling branch into shared albums.
      const disjunctiveQuery = encodeFilterQuery({
        or: [{ personIds: { any: [personOne.personGroupId] } }, { city: { eq: 'Paris' } }],
      });
      expect(await collectConsistentIds({ ...disjunctiveQuery, ...timelineOnly })).toEqual(
        sortIds([media.mountainDawn.id, media.parisShot.id, media.mountainClip.id]),
      );

      // The Locked view stays restricted to the caller's own locked items.
      const elevatedOwner = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });
      const lockedQuery = { ...encodeFilterQuery({ personIds: { all: pair } }), visibility: AssetVisibility.Locked };
      expect(await listBucketIds(service, elevatedOwner, lockedQuery, '1970-02-01')).toEqual([media.lockedMountain.id]);
    });

    it('evaluates date ranges, locations, ratings, tags, asset types, favorites, substring matches, and or branches', async () => {
      const { service, ownerAuth, hikeTag, media } = await buildFilterFixture();
      const timelineOnly = { visibility: AssetVisibility.Timeline };

      const filterMatrix: Array<[object, string[]]> = [
        [{ takenAt: { gte: '1970-02-15T00:00:00.000Z', lt: '1970-03-01T00:00:00.000Z' } }, [media.parisShot.id]],
        [{ city: { eq: 'Banff' } }, [media.mountainDawn.id, media.mountainDusk.id, media.mountainClip.id]],
        [{ rating: { gte: 4 } }, [media.mountainDawn.id, media.mountainClip.id]],
        [{ tagIds: { any: [hikeTag.id] } }, [media.mountainDawn.id, media.mountainClip.id]],
        [{ type: { eq: AssetType.Video } }, [media.mountainClip.id]],
        [{ isFavorite: { eq: true } }, []],
        [{ make: { like: 'nik' } }, [media.mountainClip.id]],
        [
          { make: { eq: 'Canon' }, or: [{ city: { eq: 'Paris' } }, { rating: { gte: 5 } }] },
          [media.parisShot.id, media.mountainDawn.id],
        ],
      ];

      for (const [filterClause, expectedIds] of filterMatrix) {
        const dto = { ...encodeFilterQuery(filterClause), ...timelineOnly };
        const matchedIds = [
          ...(await listBucketIds(service, ownerAuth, dto, '1970-02-01')),
          ...(await listBucketIds(service, ownerAuth, dto, '1970-03-01')),
        ];
        expect(sortIds(matchedIds), JSON.stringify(filterClause)).toEqual(sortIds(expectedIds));

        const totalCount = (await service.getTimeBuckets(ownerAuth, dto)).reduce((sum, entry) => sum + entry.count, 0);
        expect(totalCount, JSON.stringify(filterClause)).toBe(expectedIds.length);
      }
    });

    it('preserves Archive visibility, Locked elevation checks, and map bounding-box composition', async () => {
      const { service, ownerAuth, owner, media } = await buildFilterFixture();
      const canonInBanff = encodeFilterQuery({ make: { eq: 'Canon' }, city: { eq: 'Banff' } });

      expect(
        await listBucketIds(service, ownerAuth, { ...canonInBanff, visibility: AssetVisibility.Archive }, '1970-02-01'),
      ).toEqual([media.archivedMountain.id]);

      await expect(
        service.getTimeBuckets(ownerAuth, { ...canonInBanff, visibility: AssetVisibility.Locked }),
      ).rejects.toThrow('Elevated permission');

      const elevatedOwner = factory.auth({ user: { id: owner.id }, session: { hasElevatedPermission: true } });
      expect(
        await listBucketIds(
          service,
          elevatedOwner,
          { ...canonInBanff, visibility: AssetVisibility.Locked },
          '1970-02-01',
        ),
      ).toEqual([media.lockedMountain.id]);

      const banffBounds = { west: -116, south: 51, east: -115, north: 51.5 };
      const boundedQuery: TimeBucketDto = {
        ...encodeFilterQuery({ make: { eq: 'Canon' } }),
        visibility: AssetVisibility.Timeline,
        bbox: banffBounds,
      };
      await expect(service.getTimeBuckets(ownerAuth, boundedQuery)).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 1 },
      ]);
      expect(await listBucketIds(service, ownerAuth, boundedQuery, '1970-02-01')).toEqual([media.mountainDawn.id]);
    });

    it('enforces album access checks for albumIds filters and applies imageEnrichment filters to stills only', async () => {
      const { service, ctx, owner, ownerAuth, media } = await buildFilterFixture();
      const { user: stranger } = await ctx.newUser();
      const { album: strangerAlbum } = await ctx.newAlbum({ ownerId: stranger.id });
      const { album: ownAlbum } = await ctx.newAlbum({ ownerId: owner.id }, [media.parisShot.id]);

      await expect(
        service.getTimeBuckets(ownerAuth, encodeFilterQuery({ albumIds: { any: [strangerAlbum.id] } })),
      ).rejects.toBeInstanceOf(BadRequestException);

      const ownAlbumQuery: TimeBucketDto = {
        ...encodeFilterQuery({ albumIds: { any: [ownAlbum.id] } }),
        visibility: AssetVisibility.Timeline,
      };
      expect(await listBucketIds(service, ownerAuth, ownAlbumQuery, '1970-02-01')).toEqual([media.parisShot.id]);

      const missingDescriptionQuery = TimeBucketDto.schema.parse({
        imageEnrichment: 'missing-image-description',
        visibility: AssetVisibility.Timeline,
      });
      await expect(service.getTimeBuckets(ownerAuth, missingDescriptionQuery)).resolves.toEqual([
        { timeBucket: '1970-02-01', count: 3 },
      ]);
    });
  });
});
