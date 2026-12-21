import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import * as assetIdsMod from 'src/dtos/asset-ids.response.dto.js';
import { AssetVisibility, JobName, JobStatus, Permission, UserMetadataKey } from 'src/enum.js';
import { TagService, followMergedTags } from 'src/services/tag.service.js';
import { getPreferences } from 'src/utils/preferences.js';
import * as authStubMod from 'test/fixtures/auth.stub.js';
import * as tagStubMod from 'test/fixtures/tag.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { BulkIdErrorReason } = assetIdsMod;
const { authStub } = authStubMod;
const { tagResponseStub, tagStub } = tagStubMod;

describe('TagService', suiteBlock_1);
function suiteBlock_1() {
  let service: TagService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(TagService);
    service = harness.sut;
    deps = harness.mocks;
    deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
    deps.tag.getSubtreeAssetIds.mockResolvedValue([]);
    deps.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => write());
    deps.partnerOrigin.withOwnerTagEdit.mockImplementation(async (_ownerId, write) => write());
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }

  for (const op of ['rename', 'merge', 'delete'] as const) {
    it(`gates tag ${op} behind owner edit admission`, runGateCase);
    async function runGateCase() {
      deps.access.tag.checkOwnerAccess.mockImplementation((_uid, ids) => Promise.resolve(new Set(ids)));
      deps.tag.update.mockResolvedValue(tagStub.tagCreate);
      deps.tag.merge.mockResolvedValue({ tag: tagStub.tag, merged: [], taggedAssetIds: [], assetIds: [] });
      deps.tag.delete.mockResolvedValue([]);
      deps.user.getMetadata.mockResolvedValue([]);
      deps.partnerOrigin.withOwnerTagEdit.mockRejectedValue(new Error('tag owner busy'));

      const runOp = () =>
        op === 'rename'
          ? service.update(authStub.admin, 'tag-1', { name: 'Renamed' })
          : op === 'merge'
            ? service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' })
            : service.remove(authStub.admin, 'tag-1');

      await expect(runOp()).rejects.toThrow('tag owner busy');
      expect(deps.tag.update).not.toHaveBeenCalled();
      expect(deps.tag.merge).not.toHaveBeenCalled();
      expect(deps.tag.delete).not.toHaveBeenCalled();
      expect(deps.asset.updateTagsForAssets).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    }
  }
  describe('listing tags', suiteBlock_3);
  function suiteBlock_3() {
    it('forwards search term and take limit for typeahead pickers (FL-647)', specCase_1);
    async function specCase_1() {
      deps.tag.getAll.mockResolvedValue([tagStub.tag]);
      await service.getAll(authStub.admin, { search: 'Trip', take: 20 });

      expect(deps.tag.getAll).toHaveBeenCalledWith(authStub.admin.user.id, {
        hideLocked: true,
        search: 'Trip',
        take: 20,
      });
    }

    it('returns non-locked tags for a standard session', async () => {
      deps.tag.getAll.mockResolvedValue([tagStub.tag]);

      await expect(service.getAll(authStub.admin)).resolves.toEqual([tagResponseStub.tag1]);
      expect(deps.tag.getAll).toHaveBeenCalledWith(authStub.admin.user.id, { hideLocked: true });
    });

    it('reveals locked-only tags for an elevated session', async () => {
      deps.tag.getAll.mockResolvedValue([tagStub.tag]);

      await service.getAll({ ...authStub.admin, session: { id: 'session-1', hasElevatedPermission: true } });

      expect(deps.tag.getAll).toHaveBeenCalledWith(authStub.admin.user.id, {
        hideLocked: false,
        revealLockedOwnerId: authStub.admin.user.id,
      });
    });

    it('excludes NSFW-only tags when hideNsfwAssets is enabled', specCase_4);
    async function specCase_4() {
      deps.tag.getAll.mockResolvedValue([tagStub.tag]);
      await expect(service.getAll({ ...authStub.admin, hideNsfwAssets: true })).resolves.toEqual([
        tagResponseStub.tag1,
      ]);
      expect(deps.tag.getAll).toHaveBeenCalledWith(authStub.admin.user.id, { excludeNsfw: true, hideLocked: true });
    }
  }
  describe('tag statistics (FL-46)', () => {
    it('formats direct/total counts, ordered covers, and ISO date ranges per tag', async () => {
      deps.search.searchTagStatistics.mockResolvedValue([
        {
          tagId: 'tag-1',
          count: 1,
          total: 3,
          coverAssetIds: ['asset-3', 'asset-2', 'asset-1'],
          startDate: new Date('2024-06-01'),
          endDate: new Date('2026-03-09'),
        },
        {
          tagId: 'tag-2',
          count: 2,
          total: 2,
          coverAssetIds: ['asset-2', 'asset-1'],
          startDate: new Date('2024-06-01'),
          endDate: new Date('2024-06-01'),
        },
      ]);

      await expect(service.getStatistics(authStub.admin)).resolves.toEqual([
        {
          id: 'tag-1',
          count: 1,
          total: 3,
          coverAssetIds: ['asset-3', 'asset-2', 'asset-1'],
          startDate: '2024-06-01T00:00:00.000Z',
          endDate: '2026-03-09T00:00:00.000Z',
        },
        {
          id: 'tag-2',
          count: 2,
          total: 2,
          coverAssetIds: ['asset-2', 'asset-1'],
          startDate: '2024-06-01T00:00:00.000Z',
          endDate: '2024-06-01T00:00:00.000Z',
        },
      ]);
      expect(deps.search.searchTagStatistics).toHaveBeenCalledWith(
        {
          visibility: AssetVisibility.Timeline,
          lockedOwnerId: undefined,
          hideLockedMotion: true,
          userIds: [authStub.admin.user.id],
          viewingUserId: authStub.admin.user.id,
        },
        { viewerId: authStub.admin.user.id, suppressedTagIds: [] },
      );
    });

    it('keeps visibility at Timeline while setting lockedOwnerId for elevated sessions', async () => {
      deps.search.searchTagStatistics.mockResolvedValue([]);
      const elevated = { ...authStub.admin, session: { id: 'session-1', hasElevatedPermission: true } };

      await service.getStatistics(elevated as typeof authStub.admin);

      expect(deps.search.searchTagStatistics).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Timeline, lockedOwnerId: authStub.admin.user.id }),
        expect.anything(),
      );
    });

    it('passes hidden-content and suppressed tag filters when the session is locked', async () => {
      deps.search.searchTagStatistics.mockResolvedValue([]);
      const hiddenContent = {
        userId: authStub.admin.user.id,
        includeNsfw: false,
        tagIds: ['tag-private'],
        personIds: [],
        petIds: [],
        scope: 'owned' as const,
      };

      await service.getStatistics({ ...authStub.admin, hiddenContent });

      expect(deps.search.searchTagStatistics).toHaveBeenCalledWith(expect.objectContaining({ hiddenContent }), {
        viewerId: authStub.admin.user.id,
        suppressedTagIds: ['tag-private'],
      });
    });
  });

  describe('single tag lookup', suiteBlock_5);
  function suiteBlock_5() {
    it('throws NotFoundException when the tag does not exist', specCase_6);
    async function specCase_6() {
      await expect(service.get(authStub.admin, 'tag-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.tag.get).toHaveBeenCalledWith('tag-1');
    }

    it('returns the mapped tag DTO for an owned tag', specCase_7);
    async function specCase_7() {
      deps.tag.get.mockResolvedValue(tagStub.tag);

      await expect(service.get(authStub.admin, 'tag-1')).resolves.toEqual(tagResponseStub.tag1);
      expect(deps.tag.get).toHaveBeenCalledWith('tag-1');
    }
  }

  describe('creating tags', suiteBlock_8);
  function suiteBlock_8() {
    it('rejects creation when caller lacks access to the specified parent tag', specCase_9);
    async function specCase_9() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());

      const attempt = service.create(authStub.admin, { name: 'tag', parentId: 'tag-parent' });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.tag.create).not.toHaveBeenCalled();
    }

    it('prefixes the parent path when creating a child tag', specCase_10);
    async function specCase_10() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-parent']));
      deps.tag.create.mockResolvedValue(tagStub.tagCreate);
      deps.tag.get.mockResolvedValueOnce(tagStub.parentUpsert).mockResolvedValueOnce(tagStub.childUpsert);

      await expect(service.create(authStub.admin, { name: 'tagA', parentId: 'tag-parent' })).resolves.toBeDefined();
      expect(deps.tag.create).toHaveBeenCalledWith(expect.objectContaining({ value: 'Parent/tagA' }));
    }

    it('rejects creation when parentId resolves to no tag record', specCase_11);
    async function specCase_11() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-parent']));

      const attempt = service.create(authStub.admin, { name: 'tagA', parentId: 'tag-parent' });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.tag.create).not.toHaveBeenCalled();
    }

    it('returns an existing tag unchanged instead of failing on duplicate name', specCase_3);
    async function specCase_3() {
      deps.tag.getByValue.mockResolvedValue(tagStub.tag);

      await expect(service.create(authStub.admin, { name: 'tag-1', color: '#123456' })).resolves.toEqual(
        tagResponseStub.tag1,
      );
      expect(deps.tag.getByValue).toHaveBeenCalledWith(authStub.admin.user.id, 'tag-1');
      expect(deps.tag.create).not.toHaveBeenCalled();
      expect(deps.tag.update).not.toHaveBeenCalled();
    }

    it('recovers gracefully when a concurrent request inserts the same tag first', specCase_12);
    async function specCase_12() {
      deps.tag.getByValue.mockResolvedValueOnce(undefined).mockResolvedValueOnce(tagStub.tag);
      deps.tag.create.mockRejectedValue(
        Object.assign(new Error('duplicate'), { constraint_name: 'tag_userId_value_uq' }),
      );
      await expect(service.create(authStub.admin, { name: 'tag-1' })).resolves.toEqual(tagResponseStub.tag1);
    }
    it('inserts a root tag without color', specCase_13);
    async function specCase_13() {
      deps.tag.create.mockResolvedValue(tagStub.tagCreate);
      await expect(service.create(authStub.admin, { name: 'tag-1' })).resolves.toEqual(tagResponseStub.tag1);
      expect(deps.tag.create).toHaveBeenCalledWith({ userId: authStub.admin.user.id, value: 'tag-1' });
    }
    it('inserts a root tag with an explicit color', specCase_14);
    async function specCase_14() {
      deps.tag.create.mockResolvedValue(tagStub.colorCreate);
      deps.tag.getByValue.mockResolvedValue(undefined);
      const created = await service.create(authStub.admin, { name: 'tag-1', color: '#000000' });
      expect(created).toEqual(tagResponseStub.color1);
      const expectedRow = { color: '#000000', userId: authStub.admin.user.id, value: 'tag-1' };
      expect(deps.tag.create).toHaveBeenCalledWith(expectedRow);
    }
  }

  describe('updating tags', suiteBlock_15);
  function suiteBlock_15() {
    it('throws NotFoundException when caller lacks tag ownership', specCase_16);
    async function specCase_16() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());

      const pending = service.update(authStub.admin, 'tag-1', { name: 'tag', color: '#000000' });
      await expect(pending).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.tag.update).not.toHaveBeenCalled();
    }
    it('updates name and color on an owned tag', specCase_17);
    async function specCase_17() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
      deps.tag.update.mockResolvedValue(tagStub.colorCreate);
      const updated = await service.update(authStub.admin, 'tag-1', { name: 'tag', color: '#000000' });
      expect(updated).toEqual(tagResponseStub.color1);
      expect(deps.tag.update).toHaveBeenCalledWith('tag-1', { name: 'tag', color: '#000000' });
    }
    it('promotes a nested tag to the root level when parentId is null', specCase_5);
    async function specCase_5() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
      deps.tag.update.mockResolvedValue(tagStub.colorCreate);
      await service.update(authStub.admin, 'tag-1', { parentId: null });

      expect(deps.tag.update).toHaveBeenCalledWith('tag-1', { parentId: null });
    }

    it('throws NotFoundException when the target parent tag is inaccessible', specCase_8);
    async function specCase_8() {
      deps.access.tag.checkOwnerAccess.mockResolvedValueOnce(new Set(['tag-1'])).mockResolvedValueOnce(new Set());
      const pending = service.update(authStub.admin, 'tag-1', { parentId: 'tag-other' });
      await expect(pending).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.tag.update).not.toHaveBeenCalled();
    }
    it('propagates tag renames to subtree assets and partner followers', async () => {
      deps.tag.update.mockResolvedValue(tagStub.colorCreate);
      deps.tag.getSubtreeAssetIds.mockResolvedValue(['photo', 'child-photo']);
      deps.partnerOrigin.getIdsWithFollowers.mockResolvedValue(['photo', 'child-photo']);

      await service.update(authStub.admin, 'tag-1', { name: 'Renamed' });

      expect(deps.tag.getSubtreeAssetIds).toHaveBeenCalledWith('tag-1');
      const affected = ['photo', 'child-photo'];
      const adminId = authStub.admin.user.id;
      expect(deps.partnerOrigin.markOverridden).toHaveBeenCalledWith('asset', affected, ['tags'], adminId);
      const propagateJobs = affected.map((sourceId) => ({
        name: JobName.PartnerPropagate,
        data: { kind: 'asset', sourceId, fields: ['tags'] },
      }));
      expect(deps.job.queueAll).toHaveBeenCalledWith(propagateJobs);
      expect(deps.asset.updateTagsForAssets).toHaveBeenCalledWith(['photo', 'child-photo']);
    });
  }
  describe('upserting hierarchical tags', suiteBlock_18);
  function suiteBlock_18() {
    const upsertRow = (value: string, parentId?: string) => ({ value, userId: authStub.admin.user.id, parentId });

    it('upserts a single top-level tag', specCase_19);
    async function specCase_19() {
      deps.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await expect(service.upsert(authStub.admin, { tags: ['Parent'] })).resolves.toBeDefined();
      expect(deps.tag.upsertValue).toHaveBeenCalledWith(upsertRow('Parent'));
    }

    it.each([
      { label: 'nested path', rawTag: 'Parent/Child' },
      { label: 'path with leading and trailing slashes', rawTag: '/Parent/Child/' },
    ])('upserts parent then child for a $label', async ({ rawTag }) => {
      deps.tag.upsertValue.mockResolvedValueOnce(tagStub.parentUpsert).mockResolvedValueOnce(tagStub.childUpsert);
      await expect(service.upsert(authStub.admin, { tags: [rawTag] })).resolves.toBeDefined();
      expect(deps.tag.upsertValue).toHaveBeenNthCalledWith(1, upsertRow('Parent'));
      expect(deps.tag.upsertValue).toHaveBeenNthCalledWith(2, upsertRow('Parent/Child', 'tag-parent'));
    });
  }
  describe('removing tags', suiteBlock_20);
  function suiteBlock_20() {
    it('updates asset tags, marks partner overrides before emitting AssetUntag', async () => {
      deps.tag.delete.mockResolvedValue(['asset-1']);

      await service.remove(authStub.admin, 'tag-1');

      expect(deps.asset.updateTagsForAssets).toHaveBeenCalledWith(['asset-1']);
      expect(deps.partnerOrigin.markOverridden).toHaveBeenCalledWith(
        'asset',
        ['asset-1'],
        ['tags'],
        authStub.admin.user.id,
      );
      expect(deps.event.emit).toHaveBeenCalledWith('AssetUntag', { assetId: 'asset-1' });
      expect(deps.partnerOrigin.markOverridden.mock.invocationCallOrder[0]).toBeLessThan(
        deps.event.emit.mock.invocationCallOrder[0],
      );
    });

    it('throws NotFoundException when deleting an unowned tag', specCase_21);
    async function specCase_21() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(service.remove(authStub.admin, 'tag-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.tag.delete).not.toHaveBeenCalled();
    }
    it('deletes an owned tag with no tagged assets', specCase_22);
    async function specCase_22() {
      deps.tag.get.mockResolvedValue(tagStub.tag);
      deps.tag.delete.mockResolvedValue([]);
      await service.remove(authStub.admin, 'tag-1');
      expect(deps.tag.delete).toHaveBeenCalledWith('tag-1');
    }
  }
  describe('merging tags', () => {
    const targetTag = { ...tagStub.tag, id: 'tag-2', value: 'Tag2' };
    const wrapPrefs = (value: object) => [{ key: UserMetadataKey.Preferences as const, value }];

    beforeEach(() => {
      deps.access.tag.checkOwnerAccess.mockImplementation((_, ids) => Promise.resolve(new Set(ids)));
      deps.user.getMetadata.mockResolvedValue([]);
      deps.tag.merge.mockResolvedValue({
        tag: targetTag,
        merged: [{ id: 'tag-1', targetId: 'tag-2' }],
        taggedAssetIds: ['asset-1'],
        assetIds: ['asset-1', 'asset-2'],
      });
    });

    it('throws NotFoundException if either source or target tag is inaccessible', async () => {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' })).rejects.toBeInstanceOf(
        NotFoundException,
      );

      deps.access.tag.checkOwnerAccess.mockImplementation((_, ids) =>
        Promise.resolve(new Set([...ids].filter((id) => id === 'tag-1'))),
      );
      await expect(service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' })).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(deps.database.withUserPreferencesLock).not.toHaveBeenCalled();
      expect(deps.tag.merge).not.toHaveBeenCalled();
    });

    it('requires both tag.delete and tag.update permissions for API keys', async () => {
      const withKey = (permissions: Permission[]) => ({ ...authStub.admin, apiKey: { id: 'key-1', permissions } });

      await expect(
        service.merge(withKey([Permission.TagDelete]), 'tag-1', { targetId: 'tag-2' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(deps.tag.merge).not.toHaveBeenCalled();

      await expect(
        service.merge(withKey([Permission.TagDelete, Permission.TagUpdate]), 'tag-1', { targetId: 'tag-2' }),
      ).resolves.toEqual(expect.objectContaining({ id: 'tag-2' }));
      await expect(service.merge(withKey([Permission.All]), 'tag-1', { targetId: 'tag-2' })).resolves.toBeDefined();
    });

    it('merges inside the user preferences lock and returns the surviving tag', async () => {
      await expect(service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' })).resolves.toEqual({
        ...tagResponseStub.tag1,
        id: 'tag-2',
        name: 'Tag2',
        value: 'Tag2',
      });

      expect(deps.database.withUserPreferencesLock).toHaveBeenCalledWith(authStub.admin.user.id, expect.any(Function));
      expect(deps.tag.merge).toHaveBeenCalledWith(undefined, 'tag-1', 'tag-2');
      expect(deps.user.upsertMetadata).not.toHaveBeenCalled();
      expect(deps.session.requestSyncResetForUser).not.toHaveBeenCalled();
    });

    it('propagates repository validation errors without side effects', async () => {
      deps.tag.merge.mockRejectedValue(new BadRequestException('A tag cannot be merged into itself'));

      await expect(service.merge(authStub.admin, 'tag-1', { targetId: 'tag-1' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(deps.user.upsertMetadata).not.toHaveBeenCalled();
      expect(deps.asset.updateTagsForAssets).not.toHaveBeenCalled();
      expect(deps.event.emit).not.toHaveBeenCalled();
    });

    it('emits AssetTag and AssetUntag events and records partner overrides after merge', async () => {
      await service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' });

      expect(deps.asset.updateTagsForAssets).toHaveBeenCalledWith(['asset-1', 'asset-2']);
      expect(deps.event.emit.mock.calls).toEqual([
        ['AssetTag', { assetId: 'asset-1', userId: authStub.admin.user.id }],
        ['AssetUntag', { assetId: 'asset-2' }],
      ]);
      expect(deps.partnerOrigin.markOverridden).toHaveBeenCalledWith(
        'asset',
        ['asset-1', 'asset-2'],
        ['tags'],
        authStub.admin.user.id,
      );
    });

    it('rewrites suppression preferences and requests sync reset when Locked rules reference merged tag', async () => {
      deps.user.getMetadata.mockResolvedValue(
        wrapPrefs({ privacy: { suppression: { tagIds: ['tag-1', 'tag-9'] } }, memories: { enabled: false } }),
      );
      deps.session.requestSyncResetForUser.mockResolvedValue();

      await service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' });

      expect(deps.user.getMetadata).toHaveBeenCalledWith(authStub.admin.user.id, undefined);
      expect(deps.user.upsertMetadata).toHaveBeenCalledWith(
        authStub.admin.user.id,
        {
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: ['tag-2', 'tag-9'] } }, memories: { enabled: false } },
        },
        undefined,
      );
      expect(deps.session.requestSyncResetForUser).toHaveBeenCalledWith(authStub.admin.user.id);
    });

    it('rewrites saved search tag references without triggering a sync reset', async () => {
      deps.user.getMetadata.mockResolvedValue(
        wrapPrefs({ savedSearches: [{ name: 'Old', query: { tagIds: ['tag-1'] }, pinned: true }] }),
      );

      await service.merge(authStub.admin, 'tag-1', { targetId: 'tag-2' });

      expect(deps.user.upsertMetadata).toHaveBeenCalledWith(
        authStub.admin.user.id,
        {
          key: UserMetadataKey.Preferences,
          value: { savedSearches: [{ name: 'Old', query: { tagIds: ['tag-2'] }, pinned: true }] },
        },
        undefined,
      );
      expect(deps.session.requestSyncResetForUser).not.toHaveBeenCalled();
    });
  });

  describe('followMergedTags helper', () => {
    const pairs = [
      { id: 'aaaaaaaa-0000-4000-8000-000000000001', targetId: 'bbbbbbbb-0000-4000-8000-000000000001' },
      { id: 'aaaaaaaa-0000-4000-8000-000000000002', targetId: 'bbbbbbbb-0000-4000-8000-000000000002' },
    ];
    const [first, second] = pairs;
    const untouchedId = 'cccccccc-0000-4000-8000-000000000001';
    const buildPrefs = (value: object) => getPreferences([{ key: UserMetadataKey.Preferences, value }]);

    it('returns undefined when no rule or saved search references a merged tag', () => {
      const prefs = buildPrefs({
        privacy: { suppression: { tagIds: [untouchedId, first.targetId] } },
        savedSearches: [{ name: 'Other', query: { tagIds: [untouchedId], note: `not ${first.id} itself` } }],
      });

      expect(followMergedTags(prefs, pairs)).toBeUndefined();
      expect(followMergedTags(buildPrefs({}), pairs)).toBeUndefined();
    });

    it('deduplicates replaced tagIds in privacy suppression without altering personIds or petIds', () => {
      const prefs = buildPrefs({
        privacy: {
          suppression: {
            tagIds: [first.id, untouchedId, first.targetId, second.id],
            personIds: [first.id],
            petIds: ['pet-1'],
            scope: 'visible',
          },
        },
      });

      expect(followMergedTags(prefs, pairs)?.privacy.suppression).toEqual({
        tagIds: [first.targetId, untouchedId, second.targetId],
        personIds: [first.id],
        petIds: ['pet-1'],
        scope: 'visible',
      });
    });

    it('rewrites flat and nested saved-search tag references case-insensitively', () => {
      const prefs = buildPrefs({
        savedSearches: [
          { name: 'Flat', query: { tagIds: [first.id.toUpperCase(), first.targetId], city: 'Banff', rating: 5 } },
          {
            name: 'Nested',
            query: { any: [{ tagIds: [second.id] }, { not: { tagId: first.id } }], withStacked: true },
          },
          { name: 'Kept', query: { tagIds: [untouchedId, untouchedId] } },
        ],
      });

      const updated = followMergedTags(prefs, pairs);
      expect(updated?.savedSearches).toEqual([
        { name: 'Flat', query: { tagIds: [first.targetId], city: 'Banff', rating: 5 } },
        {
          name: 'Nested',
          query: { any: [{ tagIds: [second.targetId] }, { not: { tagId: first.targetId } }], withStacked: true },
        },
        { name: 'Kept', query: { tagIds: [untouchedId, untouchedId] } },
      ]);
      expect(updated?.privacy).toEqual(prefs.privacy);
    });
  });

  describe('bulk and single asset tagging', suiteBlock_23);
  function suiteBlock_23() {
    it.each(['add', 'remove', 'bulk-add'] as const)(
      'gates %s asset tag mutations behind origin edit admission',
      async (mode) => {
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
        deps.tag.getAssetIds.mockResolvedValue(new Set(mode === 'remove' ? ['asset-1'] : []));
        deps.tag.upsertAssetIds.mockResolvedValue([
          { tagId: 'tag-1', assetId: 'asset-1', updateId: 'update-1', connectClientId: null },
        ]);
        deps.partnerOrigin.withOriginEdit.mockRejectedValue(new Error('origin busy'));

        const execute = () =>
          mode === 'bulk-add'
            ? service.bulkTagAssets(authStub.admin, { tagIds: ['tag-1'], assetIds: ['asset-1'] })
            : mode === 'add'
              ? service.addAssets(authStub.admin, 'tag-1', { ids: ['asset-1'] })
              : service.removeAssets(authStub.admin, 'tag-1', { ids: ['asset-1'] });

        await expect(execute()).rejects.toThrow('origin busy');
        expect(deps.tag.addAssetIds).not.toHaveBeenCalled();
        expect(deps.tag.removeAssetIds).not.toHaveBeenCalled();
        expect(deps.tag.upsertAssetIds).not.toHaveBeenCalled();
        expect(deps.asset.updateTagsForAssets).not.toHaveBeenCalled();
        expect(deps.event.emit).not.toHaveBeenCalled();
      },
    );

    const bulkFail = (id: string, error: string) => ({ id, success: false, error });
    const bulkOk = (id: string) => ({ id, success: true });

    it('returns zero count when bulkTagAssets has no authorized tags', specCase_24);
    async function specCase_24() {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());
      deps.tag.upsertAssetIds.mockResolvedValue([]);

      const outcome = await service.bulkTagAssets(authStub.admin, { tagIds: ['tag-1'], assetIds: ['asset-1'] });
      expect(outcome).toEqual({ count: 0 });
      expect(deps.tag.upsertAssetIds).toHaveBeenCalledWith([]);
    }

    it('upserts the cartesian product of authorized tagIds and assetIds', specCase_25);
    async function specCase_25() {
      const tagIds = ['tag-1', 'tag-2'];
      const assetIds = ['asset-1', 'asset-2', 'asset-3'];
      const expectedPairs = tagIds.flatMap((tagId) => assetIds.map((assetId) => ({ tagId, assetId })));
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(tagIds));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(assetIds));
      deps.tag.upsertAssetIds.mockResolvedValue(
        expectedPairs.map((pair) => ({ ...pair, updateId: 'update-id', connectClientId: null })),
      );
      await expect(service.bulkTagAssets(authStub.admin, { tagIds, assetIds })).resolves.toEqual({ count: 6 });
      expect(deps.asset.updateTagsForAssets).toHaveBeenCalledWith(assetIds);
      expect(deps.tag.upsertAssetIds).toHaveBeenCalledWith(expectedPairs);
    }

    it('returns no_permission for unauthorized asset IDs in addAssets', specCase_26);
    async function specCase_26() {
      deps.tag.getAssetIds.mockResolvedValue(new Set());

      const outcome = await service.addAssets(authStub.admin, 'tag-1', { ids: ['asset-1'] });
      expect(outcome).toEqual([bulkFail('asset-1', BulkIdErrorReason.NO_PERMISSION)]);
      expect(deps.tag.getAssetIds).toHaveBeenCalledWith('tag-1', ['asset-1']);
      expect(deps.tag.addAssetIds).not.toHaveBeenCalled();
    }

    it('tags only new authorized assets and flags already-tagged items as duplicate', specCase_27);
    async function specCase_27() {
      deps.tag.get.mockResolvedValue(tagStub.tag);
      deps.tag.getAssetIds.mockResolvedValue(new Set(['asset-1']));
      deps.tag.addAssetIds.mockResolvedValue();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-2']));

      const outcome = await service.addAssets(authStub.admin, 'tag-1', { ids: ['asset-1', 'asset-2'] });
      expect(outcome).toEqual([bulkFail('asset-1', BulkIdErrorReason.DUPLICATE), bulkOk('asset-2')]);
      expect(deps.asset.updateTagsForAssets).toHaveBeenCalledWith(['asset-2']);
      expect(deps.tag.getAssetIds).toHaveBeenCalledWith('tag-1', ['asset-1', 'asset-2']);
      expect(deps.tag.addAssetIds).toHaveBeenCalledWith('tag-1', ['asset-2']);
    }

    it('returns not_found when removing an untagged asset', specCase_28);
    async function specCase_28() {
      deps.tag.getAssetIds.mockResolvedValue(new Set());
      deps.tag.removeAssetIds.mockResolvedValue();

      const outcome = await service.removeAssets(authStub.admin, 'tag-1', { ids: ['asset-1'] });
      expect(outcome).toEqual([bulkFail('asset-1', BulkIdErrorReason.NOT_FOUND)]);
    }

    it('removes tagged assets and marks untagged items as not_found', specCase_29);
    async function specCase_29() {
      deps.tag.get.mockResolvedValue(tagStub.tag);
      deps.tag.getAssetIds.mockResolvedValue(new Set(['asset-1']));
      deps.tag.removeAssetIds.mockResolvedValue();

      const outcome = await service.removeAssets(authStub.admin, 'tag-1', { ids: ['asset-1', 'asset-2'] });
      expect(outcome).toEqual([bulkOk('asset-1'), bulkFail('asset-2', BulkIdErrorReason.NOT_FOUND)]);
      expect(deps.tag.getAssetIds).toHaveBeenCalledWith('tag-1', ['asset-1', 'asset-2']);
      expect(deps.tag.removeAssetIds).toHaveBeenCalledWith('tag-1', ['asset-1']);
    }
  }

  describe('suppressed tags in locked sessions', () => {
    const lockedCaller = {
      ...authStub.admin,
      hideNsfwAssets: true,
      hiddenContent: {
        userId: authStub.admin.user.id,
        includeNsfw: false,
        tagIds: ['tag-1'],
        personIds: [],
        petIds: [],
        scope: 'owned' as const,
      },
    };

    it('returns an indistinguishable NotFoundException for suppressed and missing tags', async () => {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());

      const suppressedErr = await service.get(lockedCaller, 'tag-1').catch((error: unknown) => error);
      const missingErr = await service.get(authStub.admin, 'tag-404').catch((error: unknown) => error);

      expect(deps.access.tag.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set(['tag-1']),
        lockedCaller.hiddenContent,
        true,
      );
      expect(suppressedErr).toBeInstanceOf(NotFoundException);
      expect(missingErr).toBeInstanceOf(NotFoundException);
      expect((suppressedErr as NotFoundException).getResponse()).toEqual(
        (missingErr as NotFoundException).getResponse(),
      );
      expect(deps.tag.get).not.toHaveBeenCalled();
    });

    it('returns NotFoundException on rename or delete of a suppressed tag without mutating', async () => {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(service.update(lockedCaller, 'tag-1', { color: '#000000' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(service.remove(lockedCaller, 'tag-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.tag.update).not.toHaveBeenCalled();
      expect(deps.tag.delete).not.toHaveBeenCalled();
    });

    it('permits applying a hidden tag by checking ownership without suppression filter', async () => {
      deps.access.tag.checkOwnerAccess.mockResolvedValue(new Set(['tag-1']));
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      deps.tag.getAssetIds.mockResolvedValue(new Set());

      await service.addAssets(lockedCaller, 'tag-1', { ids: ['asset-1'] });

      expect(deps.access.tag.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set(['tag-1']));
    });

    it('passes hiddenContent into tag listings for locked sessions', async () => {
      deps.tag.getAll.mockResolvedValue([]);

      await service.getAll(lockedCaller);

      expect(deps.tag.getAll).toHaveBeenCalledWith(authStub.admin.user.id, {
        hiddenContent: lockedCaller.hiddenContent,
        hideLocked: true,
      });
    });
  });

  describe('tag cleanup job', suiteBlock_30);
  function suiteBlock_30() {
    it('deletes empty tags and completes with Success', specCase_31);
    async function specCase_31() {
      deps.tag.deleteEmptyTags.mockResolvedValue();

      await expect(service.handleTagCleanup()).resolves.toBe(JobStatus.Success);
      expect(deps.tag.deleteEmptyTags).toHaveBeenCalled();
    }
  }
}
