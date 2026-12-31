import * as nestCommon from '@nestjs/common';
import { BEST_PHOTOS_MIN_SCORE } from 'src/dtos/best-photos.dto.js';
import { AssetLockReason, AssetVisibility, ImageEnrichmentFilter, TimeBucketDateType } from 'src/enum.js';
import { TimelineService as TimelineSvc } from 'src/services/timeline.service.js';
import { TimelineDatesToCheck } from 'src/utils/date-sanity.js';
import * as authFixtureMod from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { BadRequestException } = nestCommon;
const { authStub } = authFixtureMod;
describe('TimelineService', suiteBlock_1);
function suiteBlock_1() {
  let sut: TimelineSvc, mocks: ServiceMocks;
  let service: TimelineSvc, deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(TimelineSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    deps.partner.getAll.mockResolvedValue([]);
  };

  beforeEach(initHarness);
  it('checks every subtree root before running timeline queries', async () => {
    await expect(
      sut.getTimeBuckets(authStub.user1, { filter: { albumSubtreeIds: { any: ['root'] } } }),
    ).rejects.toThrow();
    expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(authStub.user1.user.id, new Set(['root']));
  });

  describe('timeline bucket listing', suiteBlock_2);
  function suiteBlock_2() {
    it('rejects sorted asset lookup when a shared link hides EXIF', async () => {
      const auth = { ...authStub.admin, sharedLink: { showExif: false } } as typeof authStub.admin;
      await expect(
        sut.getTimeBuckets(auth, { pageSize: 500, locateAssetId: auth.user.id, sort: 'rating' }),
      ).rejects.toThrow('does not allow sorting');
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });

    it.each([{ bbox: { west: -10, south: 40, east: 10, north: 50 } }, { personId: 'person-id' }])(
      'does not narrow any timeline read by place or person for a link that hides metadata (%j)',
      async (narrowed) => {
        mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));
        const link = (showExif: boolean) =>
          ({ ...authStub.adminSharedLink, sharedLink: { ...authStub.adminSharedLink.sharedLink, showExif } }) as never;
        const dto = { albumId: 'album-id', ...narrowed };
        const reads = [
          (auth: never) => sut.getTimeBuckets(auth, dto),
          (auth: never) => sut.getTimeBucket(auth, { ...dto, timeBucket: '2020-01-01' }),
          (auth: never) => sut.getTimelineOrdered(auth, { ...dto, sort: 'custom', skip: 0, take: 10 }),
          (auth: never) => sut.getTimelineHighlights(auth, { ...dto, grouping: 'year' }),
          (auth: never) => sut.getDatesToCheck(auth, dto),
        ];
        for (const read of reads) {
          await expect(read(link(false))).rejects.toThrow('does not allow filtering by place or person');
        }

        mocks.asset.getTimeBuckets.mockResolvedValue([]);
        await expect(sut.getTimeBuckets(link(true), dto)).resolves.toEqual([]);
        await expect(sut.getTimeBuckets(link(false), { albumId: 'album-id' })).resolves.toEqual([]);
      },
    );

    it('keeps page summary options separate from the authorized asset filters', async () => {
      const locateAssetId = '00000000-0000-4000-8000-000000000001';
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      await sut.getTimeBuckets(authStub.admin, { pageSize: 500, locateAssetId });
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith({ userIds: [authStub.admin.user.id] }, authStub.admin, {
        pageSize: 500,
        locateAssetId,
      });
    });

    it('defaults to the caller userId when neither userId nor albumId is provided', specCase_3);
    async function specCase_3() {
      const bucketRow = { timeBucket: 'bucket', count: 1 };
      mocks.asset.getTimeBuckets.mockResolvedValue([bucketRow]);
      await expect(sut.getTimeBuckets(authStub.admin, {})).resolves.toEqual(expect.arrayContaining([bucketRow]));
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith({ userIds: [authStub.admin.user.id] }, authStub.admin);
    }
    it('lists trash only to its owner, in an album too', async () => {
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await expect(
        sut.getTimeBuckets(authStub.adminSharedLink, { albumId: 'album-id', isTrashed: true }),
      ).rejects.toThrow('not available through a shared link');
      await expect(sut.getTimeBuckets(authStub.admin, { userId: 'other', isTrashed: true })).rejects.toThrow(
        "another user's trash",
      );
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();

      await sut.getTimeBuckets(authStub.admin, { albumId: 'album-id', isTrashed: true });
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.objectContaining({ albumId: 'album-id', isTrashed: true, userIds: [authStub.admin.user.id] }),
        authStub.admin,
      );
    });

    it('should refuse a favourites filter through a shared link', async () => {
      await expect(sut.getTimeBuckets(authStub.adminSharedLink, { isFavorite: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });

    it('should exclude NSFW assets when privacy hiding is active', async () => {
      const auth = { ...authStub.admin, hideNsfwAssets: true };
      mocks.asset.getTimeBuckets.mockResolvedValue([{ timeBucket: 'bucket', count: 1 }]);

      await sut.getTimeBuckets(auth, {});

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        {
          excludeNsfw: true,
          userIds: [auth.user.id],
        },
        auth,
      );
    });

    it('forwards complete geographic bounding box filters to the repository', specCase_4);
    async function specCase_4() {
      const bounds = { west: -70, south: -30, east: 120, north: 55 };
      const caller = authStub.admin;
      deps.asset.getTimeBuckets.mockResolvedValue([{ timeBucket: 'bucket', count: 1 }]);
      await service.getTimeBuckets(caller, { bbox: bounds });
      expect(deps.asset.getTimeBuckets).toHaveBeenCalledWith({ userIds: [caller.user.id], bbox: bounds }, caller);
    }

    it('should pass the bucket date type to the repository', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([{ timeBucket: 'bucket', count: 1 }]);

      await sut.getTimeBuckets(authStub.admin, { dateType: TimeBucketDateType.Added });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        {
          dateType: TimeBucketDateType.Added,
          userIds: [authStub.admin.user.id],
        },
        authStub.admin,
      );
    });
  }
  describe('pet filter', () => {
    const petId = '00000000-0000-4000-8000-00000000000a';

    it('should pass a pet id to the bucket query, which scopes it to the caller', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([{ timeBucket: 'bucket', count: 1 }]);

      await sut.getTimeBuckets(authStub.admin, { petId });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        {
          petId,
          userIds: [authStub.admin.user.id],
        },
        authStub.admin,
      );
    });

    it('should reject a pet filter through a shared link', async () => {
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));

      await expect(
        sut.getTimeBucket(authStub.adminSharedLink, { timeBucket: 'bucket', albumId: 'album-id', petId }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.asset.getTimeBucket).not.toHaveBeenCalled();
    });
  });

  describe('getTimelineOrdered (FL-30, S-15)', () => {
    it('runs the time buckets’ checks and options, and pages the flat order', async () => {
      const json = `{ "id": ["asset-id"] }`;
      mocks.asset.getTimelineOrdered.mockResolvedValue({ assets: json });

      await expect(
        sut.getTimelineOrdered(authStub.admin, {
          sort: 'rating',
          skip: 500,
          take: 500,
          visibility: AssetVisibility.Archive,
          userId: authStub.admin.user.id,
        }),
      ).resolves.toEqual(json);
      expect(mocks.asset.getTimelineOrdered).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Archive, userIds: [authStub.admin.user.id] }),
        authStub.admin,
        { sort: 'rating', skip: 500, take: 500 },
      );
    });

    it('validates cursor tuples and retains timestamp precision and bucket privacy options', async () => {
      const cursor = [5, '2026-10-01T12:00:00.123456+00:00', '00000000-0000-4000-8000-000000000001'];
      mocks.asset.getTimelineOrdered.mockResolvedValue({ assets: '{}' });
      const auth = { ...authStub.admin, hideNsfwAssets: true };
      await sut.getTimelineOrdered(auth, { sort: 'rating', skip: 1000, take: 500, before: JSON.stringify(cursor) });
      expect(mocks.asset.getTimelineOrdered).toHaveBeenCalledWith(
        expect.objectContaining({ excludeNsfw: true, userIds: [auth.user.id] }),
        auth,
        { sort: 'rating', skip: 1000, take: 500, cursor: { key: 5, date: cursor[1], id: cursor[2] }, reverse: true },
      );
      for (const after of [
        '[]',
        'null',
        'bad-json',
        JSON.stringify(['file.jpg', cursor[1], cursor[2]]),
        JSON.stringify([6, cursor[1], cursor[2]]),
        JSON.stringify([5, 'not-a-date', cursor[2]]),
        JSON.stringify([5, cursor[1], 'not-an-id']),
      ]) {
        await expect(sut.getTimelineOrdered(auth, { sort: 'rating', skip: 0, take: 1, after })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      await expect(
        sut.getTimelineOrdered(auth, {
          sort: 'rating',
          skip: 0,
          take: 1,
          after: JSON.stringify(cursor),
          before: JSON.stringify(cursor),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.asset.getTimelineOrdered).toHaveBeenCalledTimes(1);
    });

    it('refuses the Locked view without an elevated session, as the buckets do', async () => {
      await expect(
        sut.getTimelineOrdered(authStub.admin, {
          sort: 'filename',
          skip: 0,
          take: 10,
          visibility: AssetVisibility.Locked,
        }),
      ).rejects.toThrow('Elevated permission');
      expect(mocks.asset.getTimelineOrdered).not.toHaveBeenCalled();
    });
  });

  describe('single time bucket lookup', suiteBlock_5);
  function suiteBlock_5() {
    it('rejects a changed page snapshot instead of overlapping adjacent pages', async () => {
      mocks.asset.getTimeBucket.mockResolvedValue({
        assets: JSON.stringify({ startCursor: 'new', endCursor: 'last' }),
      });
      await expect(
        sut.getTimeBucket(authStub.admin, {
          timeBucket: '2024-01-01',
          take: 500,
          firstAssetId: 'first',
          lastAssetId: 'last',
        }),
      ).rejects.toThrow('Calendar page changed');
    });

    it('refreshes a page when an interior deletion keeps both boundary IDs', async () => {
      mocks.asset.getTimeBucket.mockResolvedValue({
        assets: JSON.stringify({ id: ['first', 'last'], startCursor: 'first', endCursor: 'last' }),
      });
      await expect(
        sut.getTimeBucket(authStub.admin, {
          timeBucket: '2024-01-01',
          take: 3,
          firstAssetId: 'first',
          lastAssetId: 'last',
        }),
      ).rejects.toThrow('Calendar page changed');
    });

    it('checks album read access before returning page membership', async () => {
      await expect(
        sut.getTimeBucket(authStub.admin, {
          timeBucket: '2024-01-01',
          take: 500,
          membershipAlbumId: 'private-album',
        }),
      ).rejects.toThrow();
      expect(mocks.asset.getTimeBucket).not.toHaveBeenCalled();
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set(['private-album']),
      );
    });

    it('requests membership only for the authorized bounded page', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '{"id":[],"inAlbum":[]}' });
      await sut.getTimeBucket(authStub.admin, { timeBucket: '2024-01-01', take: 500, membershipAlbumId: 'album-id' });
      expect(mocks.asset.getTimeBucket).toHaveBeenCalledWith(
        '2024-01-01',
        { userIds: [authStub.admin.user.id], timeBucket: '2024-01-01' },
        authStub.admin,
        { take: 500, membershipAlbumId: 'album-id' },
      );
    });

    it('keeps calendar pagination separate from the authorized timeline filters', async () => {
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '{"id":[]}' });
      const after = '00000000-0000-4000-8000-000000000001';
      await sut.getTimeBucket(authStub.admin, { timeBucket: '2024-01-01', take: 500, after });
      expect(mocks.asset.getTimeBucket).toHaveBeenCalledWith(
        '2024-01-01',
        { timeBucket: '2024-01-01', userIds: [authStub.admin.user.id] },
        authStub.admin,
        { take: 500, after },
      );
    });

    it('returns bucket assets for an authorized album', specCase_6);
    async function specCase_6() {
      const payload = `[{ id: ['asset-id'] }]`;
      const caller = authStub.admin;
      const bucketKey = 'bucket';
      deps.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      deps.asset.getTimeBucket.mockResolvedValue({ assets: payload });

      const result = await service.getTimeBucket(caller, { timeBucket: bucketKey, albumId: 'album-id' });
      expect(result).toEqual(payload);
      expect(deps.access.album.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set(['album-id']));
      expect(deps.asset.getTimeBucket).toHaveBeenCalledWith(
        bucketKey,
        { timeBucket: bucketKey, albumId: 'album-id', othersRulesViewerId: caller.user.id },
        caller,
      );
    }

    it('returns bucket assets for the caller archive visibility', specCase_7);
    async function specCase_7() {
      const payload = `[{ id: ['asset-id'] }]`;
      const caller = authStub.admin;
      const bucketKey = 'bucket';
      deps.asset.getTimeBucket.mockResolvedValue({ assets: payload });

      const result = await service.getTimeBucket(caller, {
        timeBucket: bucketKey,
        visibility: AssetVisibility.Archive,
        userId: caller.user.id,
      });
      expect(result).toEqual(payload);
      const expectedFilter = expect.objectContaining({
        timeBucket: bucketKey,
        visibility: AssetVisibility.Archive,
        userIds: [caller.user.id],
      });
      expect(deps.asset.getTimeBucket).toHaveBeenCalledWith(bucketKey, expectedFilter, caller);
    }
    it('refuses reading another user timeline directly (FL-326)', specCase_8);
    async function specCase_8() {
      deps.partner.getAll.mockResolvedValue([]);
      const attempt = service.getTimeBucket(authStub.admin, { timeBucket: 'bucket', userId: authStub.user1.user.id });
      await expect(attempt).rejects.toThrow(BadRequestException);
      expect(deps.asset.getTimeBucket).not.toHaveBeenCalled();
    }

    it("should not look up partners for the viewer's own timeline", async () => {
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '[]' });

      await sut.getTimeBucket(authStub.admin, {
        timeBucket: 'bucket',
        visibility: AssetVisibility.Timeline,
        userId: authStub.admin.user.id,
      });

      expect(mocks.partner.getAll).not.toHaveBeenCalled();
    });

    it('verifies tag ownership before querying a tagged time bucket', specCase_9);
    async function specCase_9() {
      const payload = `[{ id: ['asset-id'] }]`;
      const caller = authStub.admin;
      const bucketKey = 'bucket';
      deps.asset.getTimeBucket.mockResolvedValue({ assets: payload });
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-123']));
      const result = await service.getTimeBucket(caller, {
        timeBucket: bucketKey,
        userId: caller.user.id,
        tagId: 'tag-123',
      });
      expect(result).toEqual(payload);
      expect(deps.asset.getTimeBucket).toHaveBeenCalledWith(
        bucketKey,
        { tagId: 'tag-123', timeBucket: bucketKey, userIds: [caller.user.id] },
        caller,
      );
    }

    it('returns bucket assets for the caller own library', specCase_10);
    async function specCase_10() {
      const payload = `[{ id: ['asset-id'] }]`;
      const caller = authStub.admin;
      const bucketKey = 'bucket';
      deps.asset.getTimeBucket.mockResolvedValue({ assets: payload });

      const result = await service.getTimeBucket(caller, { timeBucket: bucketKey, userId: caller.user.id });
      expect(result).toEqual(payload);
      expect(deps.asset.getTimeBucket).toHaveBeenCalledWith(
        bucketKey,
        expect.objectContaining({ timeBucket: bucketKey, userIds: [caller.user.id] }),
        caller,
      );
    }
  }

  describe('Locked media in album timelines (FL-32)', () => {
    const elevated = authStub.adminWithElevatedPermission;

    it('reads an album timeline with the elevated viewer as the Locked owner', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(elevated, { albumId: 'album-id' });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        {
          albumId: 'album-id',
          lockedOwnerId: elevated.user.id,
          sharedSpaceLockedAlbumIds: ['album-id'],
          sharedSpaceLockedViewerId: elevated.user.id,
          revealLockedOwnerId: elevated.user.id,
          othersRulesViewerId: elevated.user.id,
        },
        elevated,
      );
    });

    it("hides other owners' Locked-rule items from Favourites, which lists hearts on shared items (FL-786)", async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(authStub.admin, { userId: authStub.admin.user.id, isFavorite: true });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.objectContaining({ isFavorite: true, othersRulesViewerId: authStub.admin.user.id }),
        authStub.admin,
      );
    });

    it('reads an album timeline without a Locked owner for an ordinary session', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(authStub.admin, { albumId: 'album-id' });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        { albumId: 'album-id', othersRulesViewerId: authStub.admin.user.id },
        authStub.admin,
      );
      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].lockedOwnerId).toBeUndefined();
    });

    it('never names a Locked owner for a shared link viewing an album', async () => {
      const auth = { ...authStub.adminSharedLink, session: elevated.session };
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(auth, { albumId: 'album-id' });

      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].lockedOwnerId).toBeUndefined();
    });

    it('keeps the main timeline free of Locked media even when elevated', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(elevated, {});

      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].lockedOwnerId).toBeUndefined();
    });

    it('scopes an explicit Locked request on an album to the caller, so other members stay private', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(elevated, { albumId: 'album-id', visibility: AssetVisibility.Locked });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        {
          albumId: 'album-id',
          visibility: AssetVisibility.Locked,
          userIds: [elevated.user.id],
          lockedOwnerId: elevated.user.id,
          revealLockedOwnerId: elevated.user.id,
          othersRulesViewerId: elevated.user.id,
        },
        elevated,
      );
    });

    it('still refuses an explicit Locked request for another user', async () => {
      await expect(
        sut.getTimeBuckets(elevated, { userId: 'someone-else', visibility: AssetVisibility.Locked }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('the Locked view filtered by why items are locked (FL-34)', () => {
    const elevated = authStub.adminWithElevatedPermission;

    it('narrows the Locked view to one reason, for the caller only', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(elevated, { visibility: AssetVisibility.Locked, lockReason: AssetLockReason.Detected });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: AssetVisibility.Locked,
          lockReasons: [AssetLockReason.Detected],
          userIds: [elevated.user.id],
        }),
        elevated,
      );
    });

    it('refuses a reason outside the Locked view', async () => {
      await expect(sut.getTimeBuckets(elevated, { lockReason: AssetLockReason.Marked })).rejects.toThrow(
        BadRequestException,
      );
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });

    it("reveals the owner's own sensitive locks in their timeline once unlocked", async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(elevated, { visibility: AssetVisibility.Timeline });
      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].revealLockedOwnerId).toBe(elevated.user.id);

      await sut.getTimeBuckets(authStub.admin, { visibility: AssetVisibility.Timeline });
      expect(mocks.asset.getTimeBuckets.mock.calls[1][0].revealLockedOwnerId).toBeUndefined();
    });

    it('reveals them in every ordinary view once unlocked: an album, the archive, a person (FL-195)', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(elevated, { albumId: 'album-id', visibility: AssetVisibility.Timeline });
      await sut.getTimeBuckets(elevated, { visibility: AssetVisibility.Archive });

      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].revealLockedOwnerId).toBe(elevated.user.id);
      expect(mocks.asset.getTimeBuckets.mock.calls[1][0].revealLockedOwnerId).toBe(elevated.user.id);
    });

    it('never reveals through a shared link, even when its creator is unlocked elsewhere (FL-195)', async () => {
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(
        { ...authStub.adminSharedLink, session: { id: 'session', hasElevatedPermission: true } } as never,
        { albumId: 'album-id' },
      );

      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].revealLockedOwnerId).toBeUndefined();
    });

    it('needs the unlocked session for the Locked view, whatever the reason', async () => {
      await expect(
        sut.getTimeBuckets(authStub.admin, {
          visibility: AssetVisibility.Locked,
          lockReason: AssetLockReason.FrameleafLockedFolder,
        }),
      ).rejects.toThrow('Elevated permission');
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });
  });

  describe('Best Photos on the timeline (LIB-P3)', () => {
    const owner = authStub.admin.user.id;
    const bestPhotos = { ownerId: owner, minScore: BEST_PHOTOS_MIN_SCORE };

    it("narrows the buckets to the caller's own Best Photos at the Best Photos threshold", async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(authStub.admin, { bestPhotos: true, visibility: AssetVisibility.Timeline });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        { visibility: AssetVisibility.Timeline, userIds: [owner], bestPhotos },
        authStub.admin,
      );
      expect(BEST_PHOTOS_MIN_SCORE).toBe(0.9);
    });

    it('leaves the options untouched without it', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(authStub.admin, { bestPhotos: false });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith({ userIds: [owner] }, authStub.admin);
    });

    it('scopes an album or a person to the caller, so no other member or partner joins in', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '{}' });
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      const personId = '00000000-0000-4000-8000-00000000000b';

      await sut.getTimeBucket(authStub.admin, { timeBucket: 'bucket', albumId: 'album-id', bestPhotos: true });
      await sut.getTimeBuckets(authStub.admin, { personId, bestPhotos: true });

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner, new Set(['album-id']));
      expect(mocks.asset.getTimeBucket).toHaveBeenCalledWith(
        'bucket',
        { timeBucket: 'bucket', albumId: 'album-id', userIds: [owner], bestPhotos, othersRulesViewerId: owner },
        authStub.admin,
      );
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        { personId, userIds: [owner], bestPhotos, othersRulesViewerId: owner },
        authStub.admin,
      );
    });

    it("refuses another user's library, a shared link and the Locked view", async () => {
      await expect(
        sut.getTimeBuckets(authStub.admin, { bestPhotos: true, userId: authStub.user1.user.id }),
      ).rejects.toThrow("You may not access another user's Best Photos");
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));
      await expect(
        sut.getTimeBucket(authStub.adminSharedLink, { timeBucket: 'bucket', albumId: 'album-id', bestPhotos: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.getTimeBuckets(authStub.adminWithElevatedPermission, {
          bestPhotos: true,
          visibility: AssetVisibility.Locked,
        }),
      ).rejects.toThrow('bestPhotos is not supported with visibility LOCKED');
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
      expect(mocks.asset.getTimeBucket).not.toHaveBeenCalled();
    });

    it('orders by quality and seeks on a fractional score cursor', async () => {
      mocks.asset.getTimelineOrdered.mockResolvedValue({ assets: '{}' });
      const cursor = [0.9375123456789, '2026-10-01T12:00:00.123456+00:00', '00000000-0000-4000-8000-000000000001'];

      await sut.getTimelineOrdered(authStub.admin, {
        sort: 'quality',
        bestPhotos: true,
        withStacked: true,
        visibility: AssetVisibility.Timeline,
        skip: 0,
        take: 100,
        after: JSON.stringify(cursor),
      });

      expect(mocks.asset.getTimelineOrdered).toHaveBeenCalledWith(
        { visibility: AssetVisibility.Timeline, withStacked: true, userIds: [owner], bestPhotos },
        authStub.admin,
        {
          sort: 'quality',
          skip: 0,
          take: 100,
          cursor: { key: cursor[0], date: cursor[1], id: cursor[2] },
          reverse: false,
        },
      );
      // an unscored asset's -1 is a valid position; a rating or a file name is not a score
      for (const key of [-1, 0, 1]) {
        await sut.getTimelineOrdered(authStub.admin, {
          sort: 'quality',
          skip: 0,
          take: 1,
          after: JSON.stringify([key, cursor[1], cursor[2]]),
        });
      }
      for (const key of [5, -2, 'a.jpg']) {
        await expect(
          sut.getTimelineOrdered(authStub.admin, {
            sort: 'quality',
            skip: 0,
            take: 1,
            after: JSON.stringify([key, cursor[1], cursor[2]]),
          }),
        ).rejects.toThrow('Invalid ordered timeline cursor');
      }
    });
  });

  describe('tag filters without the tags inside (DISCOVERY-P4)', () => {
    it('passes withChildTags through to the bucket queries', async () => {
      mocks.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-123']));
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '{}' });

      await sut.getTimeBucket(authStub.admin, { timeBucket: 'bucket', tagId: 'tag-123', withChildTags: false });

      expect(mocks.asset.getTimeBucket).toHaveBeenCalledWith(
        'bucket',
        { timeBucket: 'bucket', tagId: 'tag-123', withChildTags: false, userIds: [authStub.admin.user.id] },
        authStub.admin,
      );
    });
  });

  describe('the Filters panel’s search filter (FL-425)', () => {
    const filter = {
      make: { eq: 'Canon' },
      personIds: { all: ['person-1', 'person-2'] },
      takenAt: { gte: new Date('2024-01-01') },
    };
    const options = { filter, imageEnrichment: ImageEnrichmentFilter.MissingImageDescription };

    it('passes the filter and the enrichment state to the buckets, a bucket, the ordered page and the highlights', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '{}' });
      mocks.asset.getTimelineOrdered.mockResolvedValue({ assets: '{}' });
      mocks.asset.getTimelineHighlights.mockResolvedValue([]);
      // the filter names people, so it widens to shared albums and keeps other members' Locked rules
      const expected = {
        ...options,
        userIds: [authStub.admin.user.id],
        othersRulesViewerId: authStub.admin.user.id,
      };

      await sut.getTimeBuckets(authStub.admin, { ...options });
      await sut.getTimeBucket(authStub.admin, { ...options, timeBucket: 'bucket' });
      await sut.getTimelineOrdered(authStub.admin, { ...options, sort: 'filename', skip: 0, take: 10 });
      await sut.getTimelineHighlights(authStub.admin, { ...options, grouping: 'month' });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(expected, authStub.admin);
      expect(mocks.asset.getTimeBucket).toHaveBeenCalledWith(
        'bucket',
        { ...expected, timeBucket: 'bucket' },
        authStub.admin,
      );
      expect(mocks.asset.getTimelineOrdered.mock.calls[0][0]).toEqual(expected);
      expect(mocks.asset.getTimelineHighlights.mock.calls[0][0]).toEqual(expected);
    });

    it('keeps the page’s own scope beside it: the archive and a person', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimeBuckets(authStub.admin, { filter, personId: 'person-3', visibility: AssetVisibility.Archive });

      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        {
          filter,
          personId: 'person-3',
          visibility: AssetVisibility.Archive,
          userIds: [authStub.admin.user.id],
          othersRulesViewerId: authStub.admin.user.id,
        },
        authStub.admin,
      );
    });

    it('applies other members’ Locked rules when several people widen the timeline to shared albums', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      const owner = authStub.admin.user.id;

      for (const personIds of [{ all: ['person-1', 'person-2'] }, { any: ['person-1', 'person-2'] }]) {
        await sut.getTimeBuckets(authStub.admin, { filter: { personIds } });
        expect(mocks.asset.getTimeBuckets).toHaveBeenLastCalledWith(
          { filter: { personIds }, userIds: [owner], othersRulesViewerId: owner },
          authStub.admin,
        );
      }

      // people inside one `or` branch never widen the timeline, so nothing else is needed
      const branched = { or: [{ personIds: { any: ['person-1'] } }, { city: { eq: 'Paris' } }] };
      await sut.getTimeBuckets(authStub.admin, { filter: branched });
      expect(mocks.asset.getTimeBuckets).toHaveBeenLastCalledWith(
        { filter: branched, userIds: [owner] },
        authStub.admin,
      );
    });

    it('needs read access to every album and tag the filter names', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      const named = {
        albumIds: { any: ['album-1'] },
        tagIds: { all: ['tag-1'] },
        or: [{ tagIds: { none: ['tag-2'] } }],
      };

      await expect(sut.getTimeBuckets(authStub.admin, { filter: named })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();

      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      mocks.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
      await expect(sut.getTimeBuckets(authStub.admin, { filter: named })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.tag.checkOwnerAccess.mock.lastCall?.[1]).toEqual(new Set(['tag-1', 'tag-2']));

      mocks.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1', 'tag-2']));
      await expect(sut.getTimeBuckets(authStub.admin, { filter: named })).resolves.toEqual([]);
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        { filter: named, userIds: [authStub.admin.user.id] },
        authStub.admin,
      );
    });

    it('is not available through a shared link', async () => {
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));

      for (const narrowing of [{ filter }, { imageEnrichment: ImageEnrichmentFilter.Nsfw }]) {
        await expect(
          sut.getTimeBucket(authStub.adminSharedLink, { timeBucket: 'bucket', albumId: 'album-id', ...narrowing }),
        ).rejects.toThrow('filter and imageEnrichment are not available through a shared link');
        await expect(
          sut.getTimeBuckets(authStub.adminSharedLink, { albumId: 'album-id', ...narrowing }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mocks.asset.getTimeBucket).not.toHaveBeenCalled();
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });

    it('includes the sub-albums in asset queries when shared link enables it', async () => {
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-id']));
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      const authWithSubAlbums = {
        ...authStub.adminSharedLink,
        sharedLink: { ...authStub.adminSharedLink.sharedLink!, includeSubAlbums: true },
      };

      await sut.getTimeBuckets(authWithSubAlbums, { albumId: 'album-id' });
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.objectContaining({ albumId: 'album-id', subAlbumsOf: authStub.adminSharedLink.user.id }),
        authWithSubAlbums,
      );

      mocks.asset.getTimeBuckets.mockClear();
      await sut.getTimeBuckets(authStub.adminSharedLink, { albumId: 'album-id' });
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.not.objectContaining({ subAlbumsOf: expect.anything() }),
        authStub.adminSharedLink,
      );
    });

    it('still needs the unlocked session for the Locked view', async () => {
      await expect(sut.getTimeBuckets(authStub.admin, { filter, visibility: AssetVisibility.Locked })).rejects.toThrow(
        'Elevated permission',
      );
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });
  });

  describe('getTimelineHighlights (FL-33)', () => {
    it('uses the same options as the time buckets', async () => {
      const auth = { ...authStub.admin, hideNsfwAssets: true };
      mocks.asset.getTimelineHighlights.mockResolvedValue([]);
      mocks.asset.getTimeBuckets.mockResolvedValue([]);

      await sut.getTimelineHighlights(auth, { grouping: 'month', isFavorite: true });
      await sut.getTimeBuckets(auth, { isFavorite: true });

      const [highlightOptions] = mocks.asset.getTimelineHighlights.mock.calls[0];
      const [bucketOptions] = mocks.asset.getTimeBuckets.mock.calls[0];
      expect(highlightOptions).toEqual(bucketOptions);
      expect(mocks.asset.getTimelineHighlights.mock.calls[0][2]).toEqual({
        grouping: 'month',
        highlightCount: 4,
        withPlaces: true,
      });
    });

    it('gives year cards no highlights', async () => {
      mocks.asset.getTimelineHighlights.mockResolvedValue([]);
      await sut.getTimelineHighlights(authStub.admin, { grouping: 'year', highlightCount: 6 });
      expect(mocks.asset.getTimelineHighlights.mock.calls[0][2]).toEqual(
        expect.objectContaining({ grouping: 'year', highlightCount: 0 }),
      );
    });

    it('requires an elevated session for Locked highlights', async () => {
      await expect(
        sut.getTimelineHighlights(authStub.admin, { grouping: 'month', visibility: AssetVisibility.Locked }),
      ).rejects.toThrow('Elevated permission');
      expect(mocks.asset.getTimelineHighlights).not.toHaveBeenCalled();
    });

    it("never scopes Locked highlights to another user's library", async () => {
      const auth = { ...authStub.admin, session: { id: 'session', hasElevatedPermission: true } } as any;
      await expect(
        sut.getTimelineHighlights(auth, {
          grouping: 'month',
          visibility: AssetVisibility.Locked,
          userId: '00000000-0000-4000-8000-000000000000',
        }),
      ).rejects.toThrow("You may not access another user's locked timeline");
    });
  });
  describe('dates that cannot be right (FL-1410)', () => {
    it('hands datesToCheck to every timeline query unchanged', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      mocks.asset.getTimeBucket.mockResolvedValue({ assets: '{}' });
      mocks.asset.getTimelineHighlights.mockResolvedValue([]);
      const datesToCheck = TimelineDatesToCheck.Exclude;

      await sut.getTimeBuckets(authStub.admin, { datesToCheck });
      await sut.getTimeBucket(authStub.admin, { datesToCheck, timeBucket: 'bucket' });
      await sut.getTimelineHighlights(authStub.admin, { datesToCheck, grouping: 'year' });

      expect(mocks.asset.getTimeBuckets.mock.calls[0][0]).toMatchObject({ datesToCheck });
      expect(mocks.asset.getTimeBucket.mock.calls[0][1]).toMatchObject({ datesToCheck });
      expect(mocks.asset.getTimelineHighlights.mock.calls[0][0]).toMatchObject({ datesToCheck });
    });

    it('sums the notice from the buckets that hold only such photos: how many, which years, which months', async () => {
      mocks.asset.getTimeBuckets.mockResolvedValue([
        { timeBucket: '2031-07-01', count: 4 },
        { timeBucket: '2031-06-01', count: 26 },
        { timeBucket: '1970-01-01', count: 25 },
      ]);

      await expect(sut.getDatesToCheck(authStub.admin, { isFavorite: true })).resolves.toEqual({
        count: 55,
        years: [1970, 2031],
        timeBuckets: ['2031-07-01', '2031-06-01', '1970-01-01'],
      });
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.objectContaining({ isFavorite: true, datesToCheck: TimelineDatesToCheck.Only }),
        authStub.admin,
      );
    });

    it('pages the photos with pageSize, and counts them from those pages (FL-1452)', async () => {
      const pages = [
        { timeBucket: '2000-01-01', count: 500, page: 0, after: null },
        { timeBucket: '2000-01-01', count: 200, page: 1, after: '00000000-0000-4000-8000-000000000001' },
        { timeBucket: '1970-01-01', count: 3, page: 0, after: null },
      ];
      mocks.asset.getTimeBuckets.mockResolvedValue(pages);

      await expect(sut.getDatesToCheck(authStub.admin, { pageSize: 500 })).resolves.toEqual({
        count: 703,
        years: [1970, 2000],
        timeBuckets: ['2000-01-01', '1970-01-01'],
        pages,
      });
      expect(mocks.asset.getTimeBuckets).toHaveBeenCalledWith(
        expect.not.objectContaining({ pageSize: expect.anything() }),
        authStub.admin,
        { pageSize: 500 },
      );
    });

    it('keeps the buckets’ own checks: another user’s Locked timeline is refused', async () => {
      await expect(
        sut.getDatesToCheck(
          { ...authStub.admin, session: { id: 'session', hasElevatedPermission: true } },
          { visibility: AssetVisibility.Locked, userId: '00000000-0000-4000-8000-000000000000' },
        ),
      ).rejects.toThrow("You may not access another user's locked timeline");
      expect(mocks.asset.getTimeBuckets).not.toHaveBeenCalled();
    });
  });

  describe('albums made from a folder (FL-1838)', () => {
    const albumId = '00000000-0000-4000-8000-0000000000a1';

    it("shows the album's main photos as its folder choices say", async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.getFolderAlbumLink.mockResolvedValue({
        id: 'link',
        albumId,
        libraryId: 'library',
        folderPath: '/photos/Event',
        displayChoices: { folders: { Edits: 'album' }, versions: 'one', prefer: ['Edits'] },
        libraryName: 'Family photos',
        libraryOwnerId: authStub.admin.user.id,
        libraryDisplay: null,
      });
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      await sut.getTimeBuckets(authStub.admin, { albumId, albumSections: true });
      const [options] = mocks.asset.getTimeBuckets.mock.calls[0];
      expect(options.albumView).toEqual({
        albumId,
        folderPath: '/photos/Event',
        exclude: expect.arrayContaining(['raw', 'video', 'videos', 'edits']),
        oneVersion: true,
        prefer: ['edits'],
      });
      // a client that draws no sections (a share link's page, an app without them) gets their photos with the
      // others: a Video folder's clips are never shown nowhere
      await sut.getTimeBuckets(authStub.admin, { albumId });
      const [withSections] = mocks.asset.getTimeBuckets.mock.calls[1];
      expect(withSections.albumView?.exclude.toSorted()).toEqual(['edits', 'raw']);
    });

    it('FL-1841: a narrowed album shows every file that matches', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.getFolderAlbumLink.mockResolvedValue({
        id: 'link',
        albumId,
        libraryId: 'library',
        folderPath: '/photos/Event',
        displayChoices: null,
        libraryName: 'Family photos',
        libraryOwnerId: authStub.admin.user.id,
        libraryDisplay: null,
      });
      mocks.asset.getTimeBuckets.mockResolvedValue([]);
      await sut.getTimeBuckets(authStub.admin, { albumId, isFavorite: true });
      expect(mocks.asset.getTimeBuckets.mock.calls[0][0].albumView).toMatchObject({ oneVersion: false });
    });

    it('needs an album for albumFolder', async () => {
      await expect(sut.getTimeBuckets(authStub.admin, { albumFolder: 'RAW' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('refuses albumFolder for an album not made from a folder', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
      mocks.album.getFolderAlbumLink.mockResolvedValue(undefined);
      await expect(sut.getTimeBuckets(authStub.admin, { albumId, albumFolder: 'RAW' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
}
