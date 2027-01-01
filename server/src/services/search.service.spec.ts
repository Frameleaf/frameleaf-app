import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { beforeEach, vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SyncRepository } from 'src/repositories/sync.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import * as assetResponseMod from 'src/dtos/asset-response.dto.js';
import {
  SEARCH_FACET_DEFAULTS,
  SearchFacetField,
  SearchHistogramGranularity,
  SearchMatchKind,
  SearchSuggestionType,
} from 'src/dtos/search.dto.js';
import { AssetVisibility, LibraryScope, Permission, PhoneModelFileName, UserMetadataKey } from 'src/enum.js';
import { SearchService as SearchSvc } from 'src/services/search.service.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { MATCH_KIND_BIT } from 'src/utils/search-everywhere.js';
import { NONSENSE_SEARCH_TEXTS } from 'src/utils/search-relevance.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as partnerFactoryMod from 'test/factories/partner.factory.js';
import * as personFactoryMod from 'test/factories/person.factory.js';
import * as authFixtureMod from 'test/fixtures/auth.stub.js';
import { getForAsset, getForPartner } from 'test/mappers.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { mapAsset } = assetResponseMod;
const { AssetFactory } = assetFactoryMod;
const { AuthFactory } = authFactoryMod;
const { PartnerFactory } = partnerFactoryMod;
const { PersonFactory } = personFactoryMod;
const { authStub } = authFixtureMod;
vi.useFakeTimers();

describe('SearchService', suiteBlock_1);
function suiteBlock_1() {
  let sut: SearchSvc, mocks: ServiceMocks;
  let service: SearchSvc, deps: ServiceMocks;
  it('checks subtree root access before searching and rejects subtree expansion through a shared link', async () => {
    const id = newUuid();
    mocks.search.searchStatisticsV3.mockResolvedValue({ total: 0 });
    await expect(
      sut.searchStatistics(authStub.user1, { filter: { albumSubtreeIds: { any: [id] } } }),
    ).rejects.toThrow();
    expect(mocks.search.searchStatisticsV3).not.toHaveBeenCalled();
  });

  it('does not expand a shared link into descendant albums', async () => {
    const id = newUuid();
    const link = AuthFactory.from().sharedLink().build();
    mocks.search.searchMetadataV3.mockResolvedValue({ items: [], hasNextPage: false });
    mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([id]));
    await expect(sut.searchMetadata(link, { filter: { albumSubtreeIds: { any: [id] } } })).rejects.toThrow(
      'Shared links do not grant descendant albums',
    );
    expect(mocks.search.searchMetadataV3).not.toHaveBeenCalled();
  });

  it('carries the requested designer scope into structured search', async () => {
    mocks.search.searchStatisticsV3.mockResolvedValue({ total: 0 });
    await sut.searchStatistics(authStub.admin, { filter: {}, libraryScope: LibraryScope.Design });
    expect(mocks.search.searchStatisticsV3).toHaveBeenCalledWith(
      expect.objectContaining({ filter: expect.objectContaining({ libraryScope: 'design' }) }),
      expect.any(Object),
    );
  });

  const initHarness = () => {
    const harness = newTestService(SearchSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    deps.partner.getAll.mockResolvedValue([]);
  };
  beforeEach(initHarness);
  it('constructs the service instance', specCase_1);
  function specCase_1() {
    expect(service).toBeDefined();
  }
  describe('person lookup search', suiteBlock_2);
  function suiteBlock_2() {
    it('forwards withHidden and enables matchNotes when searching people by name', specCase_3);
    async function specCase_3() {
      const caller = AuthFactory.create();
      deps.person.getByName.mockResolvedValue([]);
      await service.searchPerson(caller, { name: 'foo', withHidden: false });
      expect(deps.person.getByName).toHaveBeenCalledWith(caller.user.id, 'foo', {
        withHidden: false,
        matchNotes: true,
      });
      await service.searchPerson(caller, { name: 'foo', withHidden: true });
      expect(deps.person.getByName).toHaveBeenCalledWith(caller.user.id, 'foo', {
        withHidden: true,
        matchNotes: true,
      });
    }

    // FL-941: the owner's notes are searched (the repository keeps the query to the caller's own people) and returned
    it('returns the notes and date of passing of the people it finds', specCase_4);
    async function specCase_4() {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });
      mocks.person.getByName.mockResolvedValue([
        {
          ...person,
          deathDate: new Date('2020-03-04'),
          notes: 'Grandma, loved gardens',
          birthDatePrecision: null,
          deathDatePrecision: null,
        },
      ]);

      await expect(sut.searchPerson(auth, { name: 'gardens' })).resolves.toEqual([
        expect.objectContaining({ id: person.personGroupId, deathDate: '2020-03-04', notes: 'Grandma, loved gardens' }),
      ]);
    }
  }

  describe('place search', suiteBlock_5);
  function suiteBlock_5() {
    it('maps matching places returned by the repository', specCase_6);
    async function specCase_6() {
      const placeRow = {
        admin1Code: null,
        admin1Name: null,
        admin2Code: null,
        admin2Name: null,
        alternateNames: null,
        countryCode: 'US',
        id: 42,
        latitude: 420,
        longitude: 69,
        modificationDate: new Date(),
        name: 'my place',
      };
      deps.search.searchPlaces.mockResolvedValue([placeRow]);
      const found = await service.searchPlaces(AuthFactory.create(), { name: 'place' });
      const expectedPlaces = [
        { admin1name: undefined, admin2name: undefined, latitude: 420, longitude: 69, name: 'my place' },
      ];
      expect(found).toEqual(expectedPlaces);
      expect(deps.search.searchPlaces).toHaveBeenCalledWith('place');
    }

    it('adds the place’s names in the account’s language (FL-987)', async () => {
      const auth = AuthFactory.create();
      mocks.search.searchPlaces.mockResolvedValue([
        {
          id: 2_867_714,
          name: 'Munich',
          latitude: 48.137,
          longitude: 11.575,
          admin1Code: '02',
          admin1Name: 'Bavaria',
          admin2Code: null,
          admin2Name: null,
          alternateNames: null,
          countryCode: 'DE',
          modificationDate: new Date(),
        },
      ]);
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { notifications: { locale: 'de' } } },
      ]);
      mocks.map.getGeonameIds.mockResolvedValue({
        admin1: new Map([['DE.02', 2_951_839]]),
        countries: new Map([['DE', 2_921_044]]),
      });
      mocks.search.searchPlacesByLocalName.mockResolvedValue([]);
      mocks.map.getPlaceNames.mockResolvedValue([
        { geonameId: 2_867_714, name: 'München' },
        { geonameId: 2_921_044, name: 'Deutschland' },
      ]);

      await expect(sut.searchPlaces(auth, { name: 'munich' })).resolves.toEqual([
        expect.objectContaining({
          name: 'Munich',
          admin1name: 'Bavaria',
          placeNamesLocalized: { city: 'München', state: 'Bavaria', country: 'Deutschland', lang: 'de' },
        }),
      ]);
      expect(mocks.map.getPlaceNames).toHaveBeenCalledWith('de', [2_867_714, 2_951_839, 2_921_044]);
    });

    it('keeps English names when the place names cannot be read (FL-987)', async () => {
      mocks.search.searchPlaces.mockResolvedValue([]);
      mocks.user.getMetadata.mockRejectedValue(new Error('database is away'));
      await expect(sut.searchPlaces(AuthFactory.create(), { name: 'place' })).resolves.toEqual([]);
    });
  }

  describe('explore page groupings', suiteBlock_7);
  function suiteBlock_7() {
    it('returns city and recently created asset sections', specCase_8);
    async function specCase_8() {
      const caller = AuthFactory.create();
      const geoExif = { city: 'city', country: 'country', latitude: 42, longitude: 69, state: 'state' };
      const item = AssetFactory.from().exif(geoExif).build();
      const cityGroup = { fieldName: 'exifInfo.city', items: [{ value: 'city', data: item.id }] };
      const recentGroup = { fieldName: 'createdAt', items: [{ value: item.createdAt, data: item.id }] };
      deps.asset.getAssetIdByCity.mockResolvedValue(cityGroup);
      deps.asset.getRecentlyCreatedAssetIds.mockResolvedValue(recentGroup);
      deps.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([item as never]);

      const mapped = mapAsset(getForAsset(item));
      const explore = await service.getExploreData(caller);
      expect(explore).toEqual([
        { fieldName: 'exifInfo.city', items: [{ value: 'city', data: mapped }] },
        { fieldName: 'createdAt', items: [{ value: item.createdAt.toISOString(), data: mapped }] },
      ]);
    }

    it('should exclude NSFW assets when privacy hiding is active', async () => {
      const auth = { ...AuthFactory.create(), hideNsfwAssets: true };
      mocks.asset.getAssetIdByCity.mockResolvedValue({
        fieldName: 'exifInfo.city',
        items: [],
      });
      mocks.asset.getRecentlyCreatedAssetIds.mockResolvedValue({
        fieldName: 'createdAt',
        items: [],
      });
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([]);

      await sut.getExploreData(auth);

      expect(mocks.asset.getAssetIdByCity).toHaveBeenCalledWith(auth.user.id, {
        maxFields: 12,
        minAssetsPerField: 5,
        excludeNsfw: true,
      });
    });
  }
  describe('search filter suggestions', suiteBlock_9);
  function suiteBlock_9() {
    it('lists country suggestions without null sentinel when includeNull is false', specCase_10);
    async function specCase_10() {
      deps.search.getCountries.mockResolvedValue(['USA']);
      deps.partner.getAll.mockResolvedValue([]);
      const suggestions = await service.getSearchSuggestions(authStub.user1, {
        includeNull: false,
        type: SearchSuggestionType.COUNTRY,
      });
      expect(suggestions).toEqual(['USA']);
      expect(deps.search.getCountries).toHaveBeenCalledWith([authStub.user1.user.id], {});
    }
    it("suggests only from the viewer's own library, never a partner's (FL-326)", async () => {
      const me = authStub.user1.user.id;
      const sharing = PartnerFactory.create({ sharedWithId: me });
      mocks.partner.getAll.mockResolvedValue([getForPartner(sharing)]);
      mocks.search.getCities.mockResolvedValue(['Calgary']);
      mocks.search.getCameraMakes.mockResolvedValue(['Canon']);

      await sut.getSearchSuggestions(authStub.user1, { includeNull: false, type: SearchSuggestionType.CITY });
      expect(mocks.search.getCities).toHaveBeenCalledWith([me], expect.anything());

      await sut.getSearchSuggestions(authStub.user1, { includeNull: false, type: SearchSuggestionType.CAMERA_MAKE });
      expect(mocks.search.getCameraMakes).toHaveBeenCalledWith([me], expect.anything());
    });

    it('should exclude NSFW assets from suggestions when privacy hiding is active', async () => {
      const auth = { ...authStub.user1, hideNsfwAssets: true };
      mocks.search.getCountries.mockResolvedValue(['USA']);
      mocks.partner.getAll.mockResolvedValue([]);

      await expect(
        sut.getSearchSuggestions(auth, { includeNull: false, type: SearchSuggestionType.COUNTRY }),
      ).resolves.toEqual(['USA']);

      expect(mocks.search.getCountries).toHaveBeenCalledWith([auth.user.id], { excludeNsfw: true });
    });

    it.each([
      { type: SearchSuggestionType.COUNTRY, repoMethod: 'getCountries' as const, value: 'USA', includeNull: true },
      { type: SearchSuggestionType.STATE, repoMethod: 'getStates' as const, value: 'California', includeNull: false },
      { type: SearchSuggestionType.STATE, repoMethod: 'getStates' as const, value: 'California', includeNull: true },
      { type: SearchSuggestionType.CITY, repoMethod: 'getCities' as const, value: 'Denver', includeNull: false },
      { type: SearchSuggestionType.CITY, repoMethod: 'getCities' as const, value: 'Denver', includeNull: true },
      {
        type: SearchSuggestionType.CAMERA_MAKE,
        repoMethod: 'getCameraMakes' as const,
        value: 'Nikon',
        includeNull: false,
      },
      {
        type: SearchSuggestionType.CAMERA_MAKE,
        repoMethod: 'getCameraMakes' as const,
        value: 'Nikon',
        includeNull: true,
      },
      {
        type: SearchSuggestionType.CAMERA_MODEL,
        repoMethod: 'getCameraModels' as const,
        value: 'Fujifilm X100VI',
        includeNull: false,
      },
      {
        type: SearchSuggestionType.CAMERA_MODEL,
        repoMethod: 'getCameraModels' as const,
        value: 'Fujifilm X100VI',
        includeNull: true,
      },
      {
        type: SearchSuggestionType.CAMERA_LENS_MODEL,
        repoMethod: 'getCameraLensModels' as const,
        value: '10-24mm',
        includeNull: false,
      },
      {
        type: SearchSuggestionType.CAMERA_LENS_MODEL,
        repoMethod: 'getCameraLensModels' as const,
        value: '10-24mm',
        includeNull: true,
      },
    ])('resolves $type suggestions (includeNull=$includeNull)', async ({ type, repoMethod, value, includeNull }) => {
      deps.search[repoMethod].mockResolvedValue([value]);
      deps.partner.getAll.mockResolvedValue([]);
      const suggestions = await service.getSearchSuggestions(authStub.user1, { includeNull, type });
      expect(suggestions).toEqual(includeNull ? [value, null] : [value]);
      expect(deps.search[repoMethod]).toHaveBeenCalledWith([authStub.user1.user.id], expect.anything());
    });
  }
  describe('archived photos in search (ACCOUNT-P3)', () => {
    it('keeps the default visibility whatever "Show archived photos in search" says: the search screens send it', async () => {
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { search: { includeArchived: false } } },
      ]);
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });
      const auth = AuthFactory.create();

      await sut.searchMetadata(auth, { city: 'Oslo' });
      await sut.searchMetadata(auth, { filter: { city: { eq: 'Oslo' } } });

      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ visibility: 'not-locked' }),
      );
      expect(mocks.search.searchMetadata.mock.calls[0][1]).not.toHaveProperty('excludeArchived');
      expect(mocks.search.searchMetadataV3.mock.calls[0][1].filter).toEqual({
        city: { eq: 'Oslo' },
        visibility: { ne: AssetVisibility.Locked },
      });
      expect(mocks.user.getMetadata).not.toHaveBeenCalled();
    });
  });

  describe('new shape routing', () => {
    it('uses identical authorized options and scope for an internal structured total and cover', async () => {
      const auth = AuthFactory.create();
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.search.searchStatisticsV3.mockResolvedValue({ total: 0 });
      const response = await sut.searchMetadata(auth, { filter: {}, withStacked: false, size: 1 }, true);
      const [, options, scope] = mocks.search.searchMetadataV3.mock.calls[0];
      expect(options.withStacked).toBe(false);
      expect(mocks.search.searchStatisticsV3.mock.calls[0][0]).toBe(options);
      expect(mocks.search.searchStatisticsV3.mock.calls[0][1]).toBe(scope);
      expect(response.assets).toMatchObject({ total: 0, items: [] });
    });

    it('retains the public structured page total without requesting an extra count', async () => {
      const auth = AuthFactory.create();
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });
      const response = await sut.searchMetadata(auth, { filter: {}, withStacked: false, size: 1 });
      expect(response.assets.total).toBe(0);
      expect(mocks.search.searchStatisticsV3).not.toHaveBeenCalled();
    });

    it('should route a filter request to the V3 search and a flat request to the legacy search', async () => {
      const auth = AuthFactory.create();

      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });
      await sut.searchMetadata(auth, { size: 250, filter: {} });
      expect(mocks.search.searchMetadataV3).toHaveBeenCalled();
      expect(mocks.search.searchMetadata).not.toHaveBeenCalled();

      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });
      await sut.searchMetadata(auth, { size: 250, city: 'Oslo' });
      expect(mocks.search.searchMetadata).toHaveBeenCalled();
    });

    it('should route statistics, random, and smart filter requests to their V3 search', async () => {
      const auth = AuthFactory.create();

      mocks.search.searchStatisticsV3.mockResolvedValue({ total: 0 });
      await expect(sut.searchStatistics(auth, { filter: {} })).resolves.toEqual({ total: 0 });

      mocks.search.searchRandomV3.mockResolvedValue([]);
      await expect(sut.searchRandom(auth, { size: 250, filter: {} })).resolves.toEqual([]);

      mocks.search.searchSmartV3.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      await sut.searchSmart(auth, { size: 100, filter: {}, query: 'test' });
      expect(mocks.search.searchSmartV3).toHaveBeenCalledWith(
        { take: 100, skip: 0 },
        expect.objectContaining({ embedding: '[1, 2, 3]' }),
        expect.objectContaining({ lockedOwnerId: expect.any(String) }),
      );
    });

    it('passes suppression to smart search and rejects suppressed-only requests without elevation', async () => {
      const auth = { ...AuthFactory.create(), hideNsfwAssets: true };
      mocks.search.searchSmartV3.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      await sut.searchSmart(auth, { filter: {}, query: 'private photo' });
      expect(mocks.search.searchSmartV3).toHaveBeenCalledWith(
        { take: 100, skip: 0 },
        expect.objectContaining({ excludeNsfw: true, query: 'private photo' }),
        expect.anything(),
      );
      await expect(sut.searchMetadata(auth, { filter: {}, suppressedOnly: true })).rejects.toThrow(
        'suppressedOnly requires an elevated session',
      );
    });

    it('should reject an invalid cursor', async () => {
      await expect(sut.searchMetadata(AuthFactory.create(), { size: 250, cursor: '???' })).rejects.toThrowError(
        new BadRequestException('Invalid cursor'),
      );
    });

    it('should reject an unelevated session whose filter could match locked assets', async () => {
      const filter = { visibility: { in: [AssetVisibility.Locked, AssetVisibility.Timeline] } };
      await expect(sut.searchMetadata(AuthFactory.create(), { size: 250, filter })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it.each([
      { albumIds: ['00000000-0000-4000-a000-000000000001'] },
      { albumIds: ['00000000-0000-4000-a000-000000000001'], withExif: true },
      { albumIds: ['00000000-0000-4000-a000-000000000001'], city: 'Private city', size: 1, page: 2 },
      { filter: { albumIds: { any: ['00000000-0000-4000-a000-000000000001'] } }, withExif: true },
      {
        filter: { albumIds: { any: ['00000000-0000-4000-a000-000000000001'] }, make: { eq: 'Private camera' } },
        size: 1,
      },
    ])('refuses metadata search and counts for links that hide metadata: %j', async (dto) => {
      const auth = AuthFactory.from().sharedLink({ showExif: false }).build();
      const albumId = '00000000-0000-4000-a000-000000000001';
      const mapped = getForAsset(AssetFactory.from().exif({ latitude: 51.05, longitude: -114.07 }).build());
      const asset = { ...mapped, exifInfo: mapped.exifInfo!, faces: [] };
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [asset] });
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [asset] });
      mocks.search.searchStatistics.mockResolvedValue({ total: 1 });
      mocks.search.searchStatisticsV3.mockResolvedValue({ total: 1 });

      await expect(sut.searchMetadata(auth, dto, true)).rejects.toThrow('This link does not allow metadata search');
      expect(mocks.search.searchMetadata).not.toHaveBeenCalled();
      expect(mocks.search.searchMetadataV3).not.toHaveBeenCalled();
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
      expect(mocks.search.searchStatisticsV3).not.toHaveBeenCalled();
    });

    it('should reject a shared link whose filter is not confined to albums everywhere', async () => {
      const auth = AuthFactory.from().sharedLink().build();
      const albumId = newUuid();

      await expect(sut.searchMetadata(auth, { size: 250, filter: {} })).rejects.toThrowError(
        new BadRequestException('Shared link access is only allowed in combination with an albumIds filter'),
      );

      await expect(
        sut.searchMetadata(auth, {
          size: 250,
          filter: { or: [{ albumIds: { any: [albumId] } }, { city: { eq: 'Oslo' } }] },
        }),
      ).rejects.toThrowError(
        new BadRequestException('Shared link access is only allowed in combination with an albumIds filter'),
      );
    });

    it('should allow a shared link when every branch is confined to a covered album', async () => {
      const auth = AuthFactory.from().sharedLink().build();
      const albumId = newUuid();

      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });

      await expect(
        sut.searchMetadata(auth, { size: 250, filter: { or: [{ albumIds: { any: [albumId] } }] } }),
      ).resolves.toBeDefined();
      expect(mocks.search.searchMetadataV3).toHaveBeenCalled();
    });

    it('should reject a pet filter through a shared link even inside a covered album', async () => {
      const auth = AuthFactory.from().sharedLink().build();
      const albumId = newUuid();
      const petId = newUuid();

      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));

      await expect(
        sut.searchMetadata(auth, { size: 250, filter: { albumIds: { any: [albumId] }, petIds: { any: [petId] } } }),
      ).rejects.toThrowError(new BadRequestException('Pet filters are not available through a shared link'));
      await expect(sut.searchMetadata(auth, { albumIds: [albumId], petIds: [petId] })).rejects.toThrowError(
        new BadRequestException('Pet filters are not available through a shared link'),
      );
      expect(mocks.search.searchMetadataV3).not.toHaveBeenCalled();
      expect(mocks.search.searchMetadata).not.toHaveBeenCalled();
    });

    it('should hand a pet filter to the repository with the caller as the viewer', async () => {
      const auth = AuthFactory.create();
      const petId = newUuid();
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });

      await sut.searchMetadata(auth, { size: 250, filter: { petIds: { all: [petId] } } });

      expect(mocks.search.searchMetadataV3).toHaveBeenCalledWith(
        { take: 250, skip: 0 },
        expect.objectContaining({ filter: expect.objectContaining({ petIds: { all: [petId] } }) }),
        expect.objectContaining({ lockedOwnerId: auth.user.id, viewingUserId: auth.user.id }),
      );
    });
  });

  describe('smart semantic search', suiteBlock_11);
  function suiteBlock_11() {
    it('rejects a comparison if index admission happens during the search query', async () => {
      let changed = false;
      mocks.machineLearning.captureClipRead.mockResolvedValue({
        assertCurrent: () => (changed ? Promise.reject(new Error('desktop_clip_index_changed')) : Promise.resolve()),
        publish: (write) => write(),
      });
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      mocks.search.searchSmart.mockImplementation(() => {
        changed = true;
        return Promise.resolve({ items: [], hasNextPage: false });
      });
      await expect(sut.searchSmart(authStub.user1, { query: 'transition' })).rejects.toThrow(
        'desktop_clip_index_changed',
      );
    });

    const initSmartDefaults = () => {
      deps.search.searchSmart.mockResolvedValue({ hasNextPage: false, items: [] });
      deps.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
    };
    beforeEach(initSmartDefaults);
    const disabledSmartCases = [
      { label: 'machine learning is turned off', config: { machineLearning: { enabled: false } } },
      { label: 'CLIP smart search is turned off', config: { machineLearning: { clip: { enabled: false } } } },
    ];
    for (const { label, config } of disabledSmartCases) {
      it(`rejects smart search with BadRequestException when ${label}`, runDisabledSmartCase);
      async function runDisabledSmartCase() {
        deps.systemMetadata.get.mockResolvedValue(config);
        const attempt = service.searchSmart(authStub.user1, { query: 'test' });
        await expect(attempt).rejects.toThrow(new BadRequestException('Smart search is not enabled'));
      }
    }
    describe('getting ready', () => {
      it('converts words every time, so a model unloaded while idle is loaded again', async () => {
        await expect(sut.readySmartSearch(authStub.user1)).resolves.toEqual({ modelName: expect.any(String) });
        const first = mocks.machineLearning.encodeText.mock.calls.length;
        await sut.readySmartSearch(authStub.user1);
        expect(mocks.machineLearning.encodeText.mock.calls.length).toBe(first + 1);
      });

      it('measures what the first search would wait for', async () => {
        mocks.search.searchSmartV3.mockResolvedValue({ hasNextPage: false, items: [] });
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);
        mocks.search.getNearestSearchDistance.mockResolvedValue(0.95);
        await sut.readySmartSearch(authStub.user1);
        const encoded = mocks.machineLearning.encodeText.mock.calls.length;

        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });
        expect(mocks.machineLearning.encodeText.mock.calls.length).toBe(encoded + 1);
        expect(mocks.search.getNearestSearchDistance).toHaveBeenCalledTimes(NONSENSE_SEARCH_TEXTS.length);
      });

      it('is refused when smart search is off', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { clip: { enabled: false } } });
        await expect(sut.readySmartSearch(authStub.user1)).rejects.toThrow('Smart search is not enabled');
        expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
      });
    });

    describe('the copy phones keep', () => {
      const photo = (assetId: string, updateId: string, embedding = '[0.6, 0.8]') => ({ assetId, updateId, embedding });
      const [a, b, c] = [newUuid(), newUuid(), newUuid()];
      const getVectors = vi.fn<SyncRepository['assetSmartSearch']['getVectors']>();

      beforeEach(() => {
        getVectors.mockReset().mockResolvedValue([]);
        Object.assign(mocks.sync, { assetSmartSearch: { getVectors } });
        mocks.search.countEmbeddingsUpTo.mockResolvedValue(2);
        mocks.search.measureCopyScale.mockImplementation((index) =>
          Promise.resolve({ index, sampled: 2, scale: [0.01, 0.01] }),
        );
        mocks.syncCheckpoint.getSettledNow.mockResolvedValue({ nowId: newUuid() });
      });

      it('sends a page and where to go on from', async () => {
        getVectors.mockResolvedValue([photo(a, b), photo(b, c), photo(c, a)]);
        const page = await sut.copySmartSearch(authStub.user1, { size: 2 });

        expect(page).toMatchObject({ assetIds: [a, b], after: c, hasMore: true });
        const bytes = new Int8Array(Buffer.from(page.vectors, 'base64'));
        expect(bytes).toHaveLength(4);
        expect(bytes[0] * page.scale[0]).toBeCloseTo(0.6, 2);
        expect(bytes[1] * page.scale[1]).toBeCloseTo(0.8, 2);
      });

      it('goes on from the last page only while the copy still compares', async () => {
        const { identity } = await sut.copySmartSearch(authStub.user1, {});
        await expect(sut.copySmartSearch(authStub.user1, { identity, after: a })).resolves.toMatchObject({ after: a });
        await expect(sut.copySmartSearch(authStub.user1, { identity: 'old', after: a })).resolves.toMatchObject({
          identity,
          after: null,
        });
        const acks = getVectors.mock.calls.map(([options]) => options.ack?.updateId);
        expect(acks).toEqual([undefined, a, undefined]);
      });

      it('has another identity once the search model changes', async () => {
        const first = await sut.copySmartSearch(authStub.user1, {});
        mocks.systemMetadata.get.mockResolvedValue({
          machineLearning: { clip: { modelName: 'ViT-B-32__openai' } },
        });
        const second = await sut.copySmartSearch(authStub.user1, {});
        expect(second.identity).not.toBe(first.identity);
      });

      it('has another identity once a Locked rule changes, for words too', async () => {
        const rules = (...personIds: string[]) => ({
          ...authStub.user1,
          hiddenContent: { ...emptyHiddenContentFilter(authStub.user1.user.id), personIds },
        });
        const before = await sut.copySmartSearch(rules(a), {});
        const after = await sut.copySmartSearch(rules(), {});
        expect(after.identity).not.toBe(before.identity);
        const words = await sut.convertSmartSearchWords(rules(a), { query: '...' });
        expect(words.identity).toBe(before.identity);
      });

      it('sends nothing while the index is being rebuilt with another size', async () => {
        getVectors.mockResolvedValue([photo(a, b, '[1, 0, 0]')]);
        await expect(sut.copySmartSearch(authStub.user1, {})).rejects.toThrow('index is changing');
      });

      it('offers the search model for phones with the identity of the copy it goes with', async () => {
        const files = [{ name: PhoneModelFileName.Weights, size: 3, sha256: 'a'.repeat(64) }];
        mocks.machineLearning.getPhoneModel.mockResolvedValue(files);
        const { identity } = await sut.copySmartSearch(authStub.user1, {});
        await expect(sut.getSmartSearchModel(authStub.user1)).resolves.toEqual({
          identity,
          files,
          nonsense: NONSENSE_SEARCH_TEXTS,
        });
      });

      it('has no model for phones when the worker has none or the index is of another model', async () => {
        mocks.machineLearning.getPhoneModel.mockResolvedValue(undefined);
        mocks.machineLearning.readPhoneModelFile.mockResolvedValue(undefined);
        await expect(sut.getSmartSearchModel(authStub.user1)).rejects.toThrow(NotFoundException);
        await expect(sut.getSmartSearchModelFile(PhoneModelFileName.Config)).rejects.toThrow(NotFoundException);
        mocks.machineLearning.clipIndexStale.mockResolvedValue(true);
        await expect(sut.getSmartSearchModel(authStub.user1)).rejects.toThrow('index is changing');
      });

      it('has nothing to send before anything is indexed', async () => {
        mocks.search.countEmbeddingsUpTo.mockResolvedValue(0);
        mocks.search.measureCopyScale.mockResolvedValue(null);
        await expect(sut.copySmartSearch(authStub.user1, {})).resolves.toMatchObject({ scale: [], hasMore: false });
      });

      it('refuses words converted while the index was replaced', async () => {
        mocks.machineLearning.captureClipRead.mockResolvedValue({
          assertCurrent: () => Promise.reject(new Error('index replaced')),
          publish: (write) => write(),
        });
        await expect(sut.convertSmartSearchWords(authStub.user1, { query: 'lake' })).rejects.toThrow('index replaced');
      });

      it('converts words under the identity of the copy, with where results end', async () => {
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);
        mocks.search.getNearestSearchDistance.mockResolvedValue(0.95);
        const { identity } = await sut.copySmartSearch(authStub.user1, {});
        const words = await sut.convertSmartSearchWords(authStub.user1, { query: 'lake' });
        expect(words.identity).toBe(identity);
        expect(Math.hypot(...words.vector)).toBeCloseTo(1);
        expect(words.line).toEqual({ unrelated: 1, atLeast: 0.95, bestUnder: expect.closeTo(0.95) });
      });

      it('has no numbers for words that say nothing', async () => {
        await expect(sut.convertSmartSearchWords(authStub.user1, { query: '...' })).resolves.toMatchObject({
          vector: [],
          line: null,
        });
        expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
      });

      it('is refused when smart search is off', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { clip: { enabled: false } } });
        await expect(sut.copySmartSearch(authStub.user1, {})).rejects.toThrow('Smart search is not enabled');
        await expect(sut.convertSmartSearchWords(authStub.user1, { query: 'lake' })).rejects.toThrow('not enabled');
      });
    });

    describe('close matches (FL-1393)', () => {
      const ranked = (...distances: number[]) => ({
        hasNextPage: false,
        items: distances.map((distance) => ({
          ...getForAsset(AssetFactory.create()),
          searchDistance: distance,
          visualDistance: distance,
        })),
      });

      it('counts the leading results that are close, against what an unrelated photo scores', async () => {
        mocks.search.searchSmartV3.mockResolvedValue(ranked(0.9, 0.92, 0.93, 0.94, 0.99) as never);
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

        const { assets } = await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });

        expect(assets.closeMatches).toBe(3);
        expect(assets.items).toHaveLength(5);
        expect(mocks.search.getUnrelatedSearchDistance).toHaveBeenCalledWith(
          '[1, 2, 3]',
          [authStub.user1.user.id],
          undefined,
          {},
        );

        // a search of the design library is measured against the design library
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake', libraryScope: LibraryScope.Design });
        expect(mocks.search.getUnrelatedSearchDistance).toHaveBeenLastCalledWith(
          '[1, 2, 3]',
          [authStub.user1.user.id],
          LibraryScope.Design,
          {},
        );
      });

      it('leaves the count out when the library cannot say what an unrelated photo scores', async () => {
        mocks.search.searchSmartV3.mockResolvedValue(ranked(0.9, 0.95) as never);
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(null);

        const { assets } = await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });

        expect(assets).not.toHaveProperty('closeMatches');
      });

      it('leaves the count out when a first page that continues is close all through', async () => {
        mocks.search.searchSmart.mockResolvedValue({ ...ranked(0.9, 0.91), hasNextPage: true } as never);
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

        const { assets } = await sut.searchSmart(authStub.user1, { query: 'lake' });
        expect(assets).not.toHaveProperty('closeMatches');
        expect(assets.nextPage).toBe('2');

        mocks.search.searchSmart.mockResolvedValue(ranked(0.9, 0.91) as never);
        await expect(sut.searchSmart(authStub.user1, { query: 'lake' })).resolves.toMatchObject({
          assets: { closeMatches: 2 },
        });

        // A continuing page with a line on it keeps its count.
        mocks.search.searchSmart.mockResolvedValue({ ...ranked(0.9, 0.99), hasNextPage: true } as never);
        await expect(sut.searchSmart(authStub.user1, { query: 'lake', size: 2 })).resolves.toMatchObject({
          assets: { closeMatches: 1, nextPage: '2' },
        });
      });

      it('pages a structured search by cursor (FL-1655)', async () => {
        mocks.search.searchSmartV3.mockResolvedValue({ ...ranked(0.9, 0.99), hasNextPage: true } as never);
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

        const first = await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake', size: 2 });
        expect(first.assets).toMatchObject({ closeMatches: 1, nextCursor: expect.any(String) });
        expect(mocks.search.searchSmartV3).toHaveBeenLastCalledWith(
          { take: 2, skip: 0 },
          expect.anything(),
          expect.anything(),
        );

        mocks.search.searchSmartV3.mockResolvedValue(ranked(1, 1.01) as never);
        const second = await sut.searchSmart(authStub.user1, {
          filter: {},
          query: 'lake',
          size: 2,
          cursor: first.assets.nextCursor!,
        });
        expect(mocks.search.searchSmartV3).toHaveBeenLastCalledWith(
          { take: 2, skip: 2, lead: 2 },
          expect.anything(),
          expect.anything(),
        );
        expect(second.assets.nextCursor).toBeNull();
        // only a first page starts at the best result
        expect(second.assets).not.toHaveProperty('closeMatches');
      });

      it('counts on the first page only, and never for a similar-photo search', async () => {
        mocks.search.searchSmart.mockResolvedValue(ranked(0.9, 0.99) as never);
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);

        await expect(sut.searchSmart(authStub.user1, { query: 'lake' })).resolves.toMatchObject({
          assets: { closeMatches: 1 },
        });
        const later = await sut.searchSmart(authStub.user1, { query: 'lake', page: 2 });
        expect(later.assets).not.toHaveProperty('closeMatches');

        mocks.search.getEmbedding.mockResolvedValue({
          assetId: newUuid(),
          embedding: '[1, 2, 3]',
          producerAdmissionKey: 'test',
          producerModelKey: null,
        });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
        mocks.search.searchSmartV3.mockResolvedValue(ranked(0, 0.5) as never);
        const similar = await sut.searchSmart(authStub.user1, { filter: {}, queryAssetId: 'asset-1' });
        expect(similar.assets).not.toHaveProperty('closeMatches');
      });
    });

    describe('where results end (FL-2114)', () => {
      const nonsense = NONSENSE_SEARCH_TEXTS.length;

      beforeEach(() => {
        mocks.search.searchSmartV3.mockResolvedValue({ hasNextPage: false, items: [] });
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(1);
        mocks.search.getNearestSearchDistance.mockResolvedValue(0.95);
      });

      it('ends a typed search, and its count, where nonsense words get in the same library', async () => {
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });

        const line = { unrelated: 1, atLeast: 0.95, bestUnder: expect.closeTo(0.95) };
        expect(mocks.search.searchSmartV3).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ query: 'lake', line }),
          expect.anything(),
        );
        expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(1 + nonsense);

        await sut.searchSmartStatistics(authStub.user1, { filter: {}, query: 'lake' });
        expect(mocks.search.searchSmartCountV3).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ embedding: '[1, 2, 3]', query: 'lake', line }),
        );
        // the words, and how close nonsense gets, are remembered
        expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(1 + nonsense);
        expect(mocks.search.getNearestSearchDistance).toHaveBeenCalledTimes(nonsense);
      });

      it('finds nothing for punctuation alone, without asking machine learning', async () => {
        for (const dto of [{ query: '"' }, { query: '"', filter: {} }]) {
          const { assets } = await sut.searchSmart(authStub.user1, dto);
          expect(assets).toMatchObject({ items: [], count: 0, nextPage: null, nextCursor: null });
          await expect(sut.searchSmartStatistics(authStub.user1, dto)).resolves.toEqual({ total: 0, capped: false });
        }
        expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
        expect(mocks.search.searchSmart).not.toHaveBeenCalled();
      });

      describe('someone without access', () => {
        const id = newUuid();
        const lockedFilter = { visibility: { eq: AssetVisibility.Locked } };
        const asked = { words: { query: 'lake' }, punctuation: { query: '"' }, 'a photo': { queryAssetId: id } };
        const refused = [
          ['Locked', { visibility: AssetVisibility.Locked }, UnauthorizedException],
          ['a Locked filter', { filter: lockedFilter }, UnauthorizedException],
          ['a Locked filter in a branch', { filter: { or: [lockedFilter] } }, UnauthorizedException],
          ['suppressedOnly', { suppressedOnly: true }, BadRequestException],
          ['suppressedOnly with a filter', { suppressedOnly: true, filter: {} }, BadRequestException],
          ['an album they cannot read', { filter: { albumIds: { any: [id] } } }, BadRequestException],
        ] as const;

        const expectRefused = async (dto: object, error: typeof BadRequestException | typeof UnauthorizedException) => {
          await expect(sut.searchSmart(authStub.user1, dto)).rejects.toBeInstanceOf(error);
          await expect(sut.searchSmartStatistics(authStub.user1, dto)).rejects.toBeInstanceOf(error);
          expect(mocks.search.searchSmart).not.toHaveBeenCalled();
          expect(mocks.search.searchSmartV3).not.toHaveBeenCalled();
          expect(mocks.search.searchSmartCount).not.toHaveBeenCalled();
          expect(mocks.search.searchSmartCountV3).not.toHaveBeenCalled();
        };

        for (const [by, search] of Object.entries(asked)) {
          it.each(refused)(`is refused %s in a search and its count, asked by ${by}`, async (_name, dto, error) => {
            // the photo itself is theirs, so only the rest of the request is refused
            mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([id]));
            mocks.search.getEmbedding.mockResolvedValue({
              assetId: id,
              embedding: '[1, 2, 3]',
              producerAdmissionKey: 'test',
              producerModelKey: null,
            });
            await expectRefused({ ...search, ...dto }, error);
          });
        }

        it('is refused photos like one they cannot read', async () => {
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
          await expectRefused({ queryAssetId: id }, BadRequestException);
          await expectRefused({ queryAssetId: id, filter: {} }, BadRequestException);
          expect(mocks.search.getEmbedding).not.toHaveBeenCalled();
        });
      });

      it('refuses a broken cursor, whatever the words', async () => {
        await expect(sut.searchSmart(authStub.user1, { query: '"', filter: {}, cursor: 'nonsense' })).rejects.toThrow(
          'Invalid cursor',
        );
      });

      it('never measures with photos the person hides from themselves', async () => {
        await sut.searchSmart({ ...authStub.user1, hideNsfwAssets: true }, { filter: {}, query: 'lake' });

        expect(mocks.search.getUnrelatedSearchDistance).toHaveBeenCalledTimes(1 + nonsense);
        for (const call of mocks.search.getUnrelatedSearchDistance.mock.calls) {
          expect(call[3]).toEqual(expect.objectContaining({ excludeNsfw: true }));
        }
      });

      it('still searches when an unrelated photo cannot be measured', async () => {
        mocks.search.getUnrelatedSearchDistance.mockRejectedValue(new Error('timeout'));
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });
        expect(mocks.search.searchSmartV3.mock.calls[0][1].line).toBeUndefined();
      });

      it('still marks the close matches when nonsense cannot be measured', async () => {
        mocks.search.getNearestSearchDistance.mockRejectedValue(new Error('offline'));
        mocks.search.searchSmartV3.mockResolvedValue({
          hasNextPage: false,
          items: [0.9, 0.99].map((distance) => ({
            ...getForAsset(AssetFactory.create()),
            searchDistance: distance,
            visualDistance: distance,
          })),
        } as never);
        const { assets } = await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });
        expect(assets.closeMatches).toBe(1);
      });

      it('counts nothing from an index that was rebuilt meanwhile', async () => {
        const stale = new Error('stale');
        mocks.machineLearning.captureClipRead.mockResolvedValue({
          assertCurrent: () => Promise.reject(stale),
          publish: (write) => write(),
        });
        await expect(sut.searchSmartStatistics(authStub.user1, { query: 'lake' })).rejects.toBe(stale);
        await expect(sut.searchSmartStatistics(authStub.user1, { query: 'lake', filter: {} })).rejects.toBe(stale);
      });

      it('ends similar photos halfway to an unrelated one', async () => {
        const id = newUuid();
        mocks.search.getEmbedding.mockResolvedValue({
          assetId: id,
          embedding: '[1, 2, 3]',
          producerAdmissionKey: 'test',
          producerModelKey: null,
        });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([id]));
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(0.4);

        await sut.searchSmart(authStub.user1, { filter: {}, queryAssetId: id });

        expect(mocks.search.searchSmartV3).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ queryAssetId: id, line: { unrelated: 0.4, atLeast: 0.2 } }),
          expect.anything(),
        );
      });

      it('ranks everything the filters keep when asked to, as Ask and the assistant do', async () => {
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' }, { endless: true });
        expect(mocks.search.searchSmartV3.mock.calls[0][1].line).toBeUndefined();
      });

      it('still searches when nonsense cannot be measured, and measures again half a minute later', async () => {
        mocks.search.getNearestSearchDistance.mockRejectedValueOnce(new Error('offline'));
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });
        expect(mocks.search.searchSmartV3.mock.calls[0][1].line).toBeUndefined();

        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });
        expect(mocks.search.searchSmartV3.mock.calls[1][1].line).toBeUndefined();

        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });
        expect(mocks.search.searchSmartV3.mock.calls[2][1].line).toBeDefined();
        vi.mocked(Date.now).mockRestore();
      });

      it('draws no line in a library too small to measure', async () => {
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(null);
        await sut.searchSmart(authStub.user1, { filter: {}, query: 'lake' });

        expect(mocks.search.searchSmartV3.mock.calls[0][1].line).toBeUndefined();
        expect(mocks.search.getNearestSearchDistance).not.toHaveBeenCalled();
      });
    });

    it('encodes the query text and executes vector search with default pagination', specCase_12);
    async function specCase_12() {
      const uid = authStub.user1.user.id;
      const phrase = 'sunset beach';
      await service.searchSmart(authStub.user1, { query: phrase });
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedClip = expect.objectContaining({ modelName: expect.any(String) });
      expect(deps.machineLearning.encodeText).toHaveBeenCalledWith(expectedDest, phrase, expectedClip);
      const expectedPaging = { page: 1, size: 100 };
      const expectedQuery = {
        embedding: '[1, 2, 3]',
        hideLockedMotion: true,
        query: phrase,
        userIds: [uid],
        viewingUserId: uid,
        visibility: 'not-locked',
      };
      expect(deps.search.searchSmart).toHaveBeenCalledWith(expectedPaging, expectedQuery);
    }
    it('should exclude NSFW assets when privacy hiding is active', async () => {
      const auth = { ...authStub.user1, hideNsfwAssets: true };

      await sut.searchSmart(auth, { query: 'test' });

      expect(mocks.search.searchSmart).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        {
          query: 'test',
          embedding: '[1, 2, 3]',
          userIds: [auth.user.id],
          viewingUserId: auth.user.id,
          excludeNsfw: true,
          visibility: 'not-locked',
          hideLockedMotion: true,
        },
      );
    });

    it('forwards custom page and size pagination parameters', specCase_13);
    async function specCase_13() {
      const uid = authStub.user1.user.id;
      const phrase = 'mountain hike';
      const paging = { page: 2, size: 50 };
      await service.searchSmart(authStub.user1, { query: phrase, ...paging });
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedClip = expect.objectContaining({ modelName: expect.any(String) });
      expect(deps.machineLearning.encodeText).toHaveBeenCalledWith(expectedDest, phrase, expectedClip);
      const expectedFilter = expect.objectContaining({ embedding: '[1, 2, 3]', query: phrase, userIds: [uid] });
      expect(deps.search.searchSmart).toHaveBeenCalledWith(paging, expectedFilter);
    }
    it('passes the configured CLIP model name to text encoding', specCase_14);
    async function specCase_14() {
      const siglipModel = 'ViT-B-16-SigLIP__webli';
      const phrase = 'city skyline';
      deps.systemMetadata.get.mockResolvedValue({ machineLearning: { clip: { modelName: siglipModel } } });
      await service.searchSmart(authStub.user1, { query: phrase });
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedModel = expect.objectContaining({ modelName: siglipModel });
      expect(deps.machineLearning.encodeText).toHaveBeenCalledWith(expectedDest, phrase, expectedModel);
    }
    it('passes the requested language hint to text encoding', specCase_15);
    async function specCase_15() {
      const localeHint = 'de';
      const phrase = 'wald';
      await service.searchSmart(authStub.user1, { query: phrase, language: localeHint });
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedLang = expect.objectContaining({ language: localeHint });
      expect(deps.machineLearning.encodeText).toHaveBeenCalledWith(expectedDest, phrase, expectedLang);
    }
  }

  describe('Locked media in the flat (legacy) searches', () => {
    const partnerSetup = () => {
      const auth = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      const partner = PartnerFactory.create({ sharedWithId: auth.user.id, inTimeline: true });
      mocks.partner.getAll.mockResolvedValue([getForPartner(partner)]);
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.search.searchStatistics.mockResolvedValue({ total: 0 });
      mocks.search.searchRandom.mockResolvedValue([]);
      mocks.search.searchLargeAssets.mockResolvedValue([]);
      mocks.search.searchSmart.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      return { auth, partnerId: partner.sharedById };
    };

    it('says in every list which photos the Locked rules hide (FL-2513)', async () => {
      const { auth: base } = partnerSetup();
      const auth = {
        ...base,
        suppressedContent: { ...emptyHiddenContentFilter(base.user.id), personIds: ['person'] },
      };
      const asset = getForAsset(assetFactoryMod.AssetFactory.create({ ownerId: auth.user.id }));
      mocks.search.searchRandom.mockResolvedValue([asset] as never);
      mocks.search.searchLargeAssets.mockResolvedValue([asset] as never);
      mocks.search.getAssetsByCity.mockResolvedValue([asset] as never);
      const section = { fieldName: 'x', items: [{ value: 'x', data: asset.id }] } as never;
      mocks.asset.getAssetIdByCity.mockResolvedValue(section);
      mocks.asset.getRecentlyCreatedAssetIds.mockResolvedValue(section);
      const placed = { ...asset, exifInfo: { ...asset.exifInfo, city: 'Oslo' } };
      mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([placed] as never);
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([asset.id]));
      const marked = [expect.objectContaining({ id: asset.id, hiddenByRules: true })];
      await expect(sut.searchRandom(auth, { size: 10 })).resolves.toEqual(marked);
      await expect(sut.searchLargeAssets(auth, { size: 10 })).resolves.toEqual(marked);
      await expect(sut.getAssetsByCity(auth)).resolves.toEqual(marked);
      const explored = (await sut.getExploreData(auth)).flatMap(({ items }) => items.map(({ data }) => data));
      expect(explored).toEqual([...marked, ...marked]);
    });

    it('marks a partner’s Locked copy with partnerLocked in search results after the PIN (FL-2517)', async () => {
      const { auth } = partnerSetup();
      const ownLocked = getForAsset(
        assetFactoryMod.AssetFactory.create({ ownerId: auth.user.id, visibility: AssetVisibility.Locked }),
      );
      const partnerLocked = getForAsset(
        assetFactoryMod.AssetFactory.create({ ownerId: auth.user.id, visibility: AssetVisibility.Locked }),
      );
      const partnerOpen = getForAsset(
        assetFactoryMod.AssetFactory.create({ ownerId: auth.user.id, visibility: AssetVisibility.Timeline }),
      );
      mocks.search.searchMetadata.mockResolvedValue({
        items: [ownLocked, partnerLocked, partnerOpen],
        nextPage: null,
        nextCursor: null,
      } as never);
      mocks.partnerOrigin.getPartnerCopyAssetIds.mockResolvedValue(new Set([partnerLocked.id, partnerOpen.id]));

      const result = await sut.searchMetadata(auth, { size: 50 });
      expect(result.assets.items.map(({ id, partnerLocked: pl }) => ({ id, partnerLocked: pl }))).toEqual([
        { id: ownLocked.id, partnerLocked: undefined },
        { id: partnerLocked.id, partnerLocked: true },
        { id: partnerOpen.id, partnerLocked: undefined },
      ]);
      expect(mocks.partnerOrigin.getPartnerCopyAssetIds).toHaveBeenCalledWith(
        [ownLocked.id, partnerLocked.id],
        auth.user.id,
      );

      // Without elevated PIN session, partnerLocked is not queried or disclosed
      mocks.partnerOrigin.getPartnerCopyAssetIds.mockClear();
      const unpinned = { ...auth, session: { ...auth.session!, hasElevatedPermission: false } };
      const unpinnedResult = await sut.searchMetadata(unpinned, { size: 50 });
      expect(unpinnedResult.assets.items.every((item) => item.partnerLocked === undefined)).toBe(true);
      expect(mocks.partnerOrigin.getPartnerCopyAssetIds).not.toHaveBeenCalled();
    });

    it("searches only the viewer's own library, with Locked media scoped to its owner (FL-326)", async () => {
      const { auth } = partnerSetup();
      const scoped = expect.objectContaining({
        userIds: [auth.user.id],
        lockedOwnerId: auth.user.id,
      });

      await sut.searchMetadata(auth, { size: 250 });
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith({ page: 1, size: 250 }, scoped);

      await sut.searchStatistics(auth, {});
      expect(mocks.search.searchStatistics).toHaveBeenCalledWith(scoped);

      await sut.searchRandom(auth, { size: 10 });
      expect(mocks.search.searchRandom).toHaveBeenCalledWith(10, scoped);

      await sut.searchLargeAssets(auth, { size: 10 });
      expect(mocks.search.searchLargeAssets).toHaveBeenCalledWith(10, scoped);

      await sut.searchSmart(auth, { query: 'beach' });
      expect(mocks.search.searchSmart).toHaveBeenCalledWith({ page: 1, size: 100 }, scoped);
    });

    it('never names a Locked owner for a session that is not elevated', async () => {
      const auth = AuthFactory.create();
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });

      await sut.searchMetadata(auth, { size: 250 });

      const options = mocks.search.searchMetadata.mock.calls[0][1];
      expect(options.visibility).toBe('not-locked');
      expect(options.lockedOwnerId).toBeUndefined();
    });

    it('never names a Locked owner for a shared link, even inside its album', async () => {
      const auth = AuthFactory.from().sharedLink().build();
      const albumId = newUuid();
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });

      await sut.searchMetadata(auth, { size: 250, albumIds: [albumId] });

      expect(mocks.search.searchMetadata.mock.calls[0][1].lockedOwnerId).toBeUndefined();
    });

    it('leaves the motion parts of Locked live photos out of every search (FL-34)', async () => {
      const { auth } = partnerSetup();
      mocks.search.searchMetadataV3.mockResolvedValue({ hasNextPage: false, items: [] });

      await sut.searchMetadata(auth, { size: 250 });
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 250 },
        expect.objectContaining({ hideLockedMotion: true, lockedOwnerId: auth.user.id }),
      );

      await sut.searchMetadata(auth, { filter: {} });
      expect(mocks.search.searchMetadataV3).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ lockedMotion: { lockedOwnerId: auth.user.id } }),
      );
    });

    it('keeps an explicit Locked request to the caller alone', async () => {
      const { auth } = partnerSetup();

      await sut.searchMetadata(auth, { size: 250, visibility: AssetVisibility.Locked });

      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 250 },
        expect.objectContaining({
          userIds: [auth.user.id],
          visibility: AssetVisibility.Locked,
          lockedOwnerId: auth.user.id,
        }),
      );
    });
  });

  describe('askSearch', () => {
    beforeEach(() => {
      mocks.search.searchSmart.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.search.searchMetadata.mockResolvedValue({ hasNextPage: false, items: [] });
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      mocks.person.getByName.mockResolvedValue([]);
      mocks.search.searchPetsByName.mockResolvedValue([]);
      mocks.search.getCities.mockResolvedValue(['Banff']);
      mocks.search.getStates.mockResolvedValue(['Alberta']);
      mocks.search.getCountries.mockResolvedValue(['Canada']);
      mocks.album.getRail.mockResolvedValue([]);
    });

    it('should answer natural language searches with smart search and structured filters', async () => {
      const result = await sut.askSearch(authStub.user1, { query: 'photos of Alice in Banff last summer' });

      expect(result.plan.mode).toBe('smart');
      expect(result.plan.filters).toEqual(
        expect.objectContaining({
          city: 'Banff',
          type: 'IMAGE',
          withExif: true,
        }),
      );
      expect(result.warnings).toEqual(['“Alice” was not matched to a person or pet.']);
      expect(mocks.search.searchSmart).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          city: 'Banff',
          embedding: '[1, 2, 3]',
          query: 'Alice',
          userIds: [authStub.user1.user.id],
        }),
      );
    });

    it('caps the whole answer at Most answers shown, across pages (FL-31)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ localFeatures: { askSearch: { enabled: true, maxResults: 20 } } });
      // only the number of items matters here
      const assets = (count: number) => Array.from({ length: count }, () => AssetFactory.create()) as never[];
      mocks.search.searchSmart.mockResolvedValueOnce({ hasNextPage: true, items: assets(20) });

      const first = await sut.askSearch(authStub.user1, { query: 'beach' });

      expect(mocks.search.searchSmart).toHaveBeenCalledWith({ page: 1, size: 20 }, expect.anything());
      expect(first.results.assets.items).toHaveLength(20);
      expect(first.results.assets.nextPage).toBeNull();

      // a smaller page size: the page that reaches the limit is trimmed and ends the answer
      mocks.search.searchSmart.mockResolvedValueOnce({ hasNextPage: true, items: assets(15) });
      const last = await sut.askSearch(authStub.user1, { query: 'beach', page: 2, size: 15 });
      expect(last.results.assets.items).toHaveLength(5);
      expect(last.results.assets.count).toBe(5);
      expect(last.results.assets.nextPage).toBeNull();

      mocks.search.searchSmart.mockResolvedValueOnce({ hasNextPage: true, items: assets(15) });
      const beyond = await sut.askSearch(authStub.user1, { query: 'beach', page: 3, size: 15 });
      expect(beyond.results.assets.items).toEqual([]);
      expect(beyond.results.assets.nextPage).toBeNull();

      mocks.search.searchSmart.mockResolvedValueOnce({ hasNextPage: true, items: assets(10) });
      const within = await sut.askSearch(authStub.user1, { query: 'beach', page: 1, size: 10 });
      expect(within.results.assets.nextPage).toBe('2');
    });

    it('should understand relative date phrases', async () => {
      vitest.setSystemTime(new Date('2026-05-15T12:00:00.000Z'));

      const result = await sut.askSearch(authStub.user1, { query: 'photos from last month' });

      expect(result.plan.filters).toEqual(
        expect.objectContaining({
          takenAfter: new Date('2026-04-01T00:00:00.000Z'),
          takenBefore: new Date('2026-04-30T23:59:59.999Z'),
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          takenAfter: new Date('2026-04-01T00:00:00.000Z'),
          takenBefore: new Date('2026-04-30T23:59:59.999Z'),
        }),
      );
    });

    it('should understand open-ended year phrases', async () => {
      const result = await sut.askSearch(authStub.user1, { query: 'videos since 2020' });

      expect(result.plan.filters).toEqual(
        expect.objectContaining({
          takenAfter: new Date('2020-01-01T00:00:00.000Z'),
          takenBefore: undefined,
          type: 'VIDEO',
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          takenAfter: new Date('2020-01-01T00:00:00.000Z'),
          takenBefore: undefined,
          type: 'VIDEO',
        }),
      );
    });

    it('should understand named month phrases', async () => {
      const result = await sut.askSearch(authStub.user1, { query: 'photos from April 2024' });

      expect(result.plan.filters).toEqual(
        expect.objectContaining({
          takenAfter: new Date('2024-04-01T00:00:00.000Z'),
          takenBefore: new Date('2024-04-30T23:59:59.999Z'),
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          takenAfter: new Date('2024-04-01T00:00:00.000Z'),
          takenBefore: new Date('2024-04-30T23:59:59.999Z'),
        }),
      );
    });

    it('should understand open-ended named month phrases', async () => {
      const beforeResult = await sut.askSearch(authStub.user1, { query: 'photos before April 2024' });

      expect(beforeResult.plan.filters).toEqual(
        expect.objectContaining({
          takenAfter: undefined,
          takenBefore: new Date('2024-04-01T00:00:00.000Z'),
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenLastCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          takenAfter: undefined,
          takenBefore: new Date('2024-04-01T00:00:00.000Z'),
        }),
      );

      const afterResult = await sut.askSearch(authStub.user1, { query: 'photos after April 2024' });

      expect(afterResult.plan.filters).toEqual(
        expect.objectContaining({
          takenAfter: new Date('2024-04-01T00:00:00.000Z'),
          takenBefore: undefined,
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenLastCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          takenAfter: new Date('2024-04-01T00:00:00.000Z'),
          takenBefore: undefined,
        }),
      );

      const sinceResult = await sut.askSearch(authStub.user1, { query: 'photos since April 2024' });

      expect(sinceResult.plan.filters).toEqual(
        expect.objectContaining({
          takenAfter: new Date('2024-04-01T00:00:00.000Z'),
          takenBefore: undefined,
        }),
      );
    });

    it('should resolve people names into person filters when possible', async () => {
      const person = PersonFactory.create({
        personGroupId: 'person-1',
        name: 'Alice',
        ownerId: authStub.user1.user.id,
      });
      mocks.person.getByName.mockResolvedValue([
        { ...person, deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null },
      ]);

      const result = await sut.askSearch(authStub.user1, { query: 'photos of Alice in Banff' });

      expect(result.warnings).toEqual([]);
      expect(result.plan.filters).toEqual(expect.objectContaining({ personIds: ['person-1'], city: 'Banff' }));
      expect(mocks.person.getByName).toHaveBeenCalledWith(authStub.user1.user.id, 'Alice', { withHidden: false });
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          personIds: ['person-1'],
          city: 'Banff',
        }),
      );
    });

    it('should resolve several names joined by "and", and read a long list of names quickly', async () => {
      mocks.person.getByName.mockResolvedValue([]);

      await sut.askSearch(authStub.user1, { query: 'photos of Alice and Bob in Banff' });

      expect(mocks.person.getByName).toHaveBeenCalledWith(authStub.user1.user.id, 'Alice', { withHidden: false });
      expect(mocks.person.getByName).toHaveBeenCalledWith(authStub.user1.user.id, 'Bob', { withHidden: false });

      mocks.person.getByName.mockClear();
      const started = performance.now();
      await sut.askSearch(authStub.user1, { query: `photos with A ${'and A '.repeat(40)}!` });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(mocks.person.getByName).not.toHaveBeenCalled();
    });

    it('should not resolve people names for API keys without person read permission', async () => {
      const auth = AuthFactory.from(authStub.user1.user)
        .apiKey({ permissions: [Permission.AssetRead] })
        .build();

      const result = await sut.askSearch(auth, { query: 'photos of Alice in Banff' });

      expect(result.plan.filters).toEqual(expect.not.objectContaining({ personIds: expect.anything() }));
      expect(result.warnings).toEqual(['“Alice” was not matched to a person or pet.']);
      expect(mocks.person.getByName).not.toHaveBeenCalled();
      expect(mocks.search.searchSmart).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.not.objectContaining({
          personIds: expect.anything(),
        }),
      );
    });

    it('should resolve lowercase people names and warn when they cannot be resolved', async () => {
      const person = PersonFactory.create({
        personGroupId: 'person-1',
        name: 'Alice',
        ownerId: authStub.user1.user.id,
      });
      mocks.person.getByName.mockResolvedValueOnce([
        { ...person, deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null },
      ]);

      const resolvedResult = await sut.askSearch(authStub.user1, { query: 'photos of alice in Banff' });

      expect(resolvedResult.warnings).toEqual([]);
      expect(resolvedResult.plan.filters).toEqual(expect.objectContaining({ personIds: ['person-1'] }));
      expect(mocks.person.getByName).toHaveBeenCalledWith(authStub.user1.user.id, 'alice', { withHidden: false });

      mocks.person.getByName.mockResolvedValueOnce([]);

      const fallbackResult = await sut.askSearch(authStub.user1, { query: 'photos of alice in Banff' });

      expect(fallbackResult.plan.filters).toEqual(expect.not.objectContaining({ personIds: expect.anything() }));
      expect(fallbackResult.warnings).toEqual([]);
      expect(fallbackResult.plan.mode).toBe('smart');
    });

    it('FL-885: the assistant rules resolve no pet for an API key without person read, as its catalogue', async () => {
      const auth = AuthFactory.from(authStub.user1.user)
        .apiKey({ permissions: [Permission.AssetRead] })
        .build();
      mocks.search.searchPetsByName.mockResolvedValue([{ id: newUuid(), name: 'Fido' }]);

      const plan = await sut.planAskSearch(auth, 'photos with Fido', 24);

      expect(plan.filters).toEqual(expect.not.objectContaining({ petIds: expect.anything() }));
      expect(mocks.search.searchPetsByName).not.toHaveBeenCalled();
      // Ask Search itself keeps its own rule: pets need no person permission there
      await sut.askSearch(auth, { query: 'photos with Fido' });
      expect(mocks.search.searchPetsByName).toHaveBeenCalled();
    });

    it('should resolve a pet name into the caller’s own pet filter', async () => {
      const petId = newUuid();
      mocks.search.searchPetsByName.mockResolvedValue([{ id: petId, name: 'Biscuit' }]);

      const result = await sut.askSearch(authStub.user1, { query: 'photos of biscuit in Banff' });

      expect(result.warnings).toEqual([]);
      expect(result.plan.filters).toEqual(expect.objectContaining({ petIds: [petId], city: 'Banff' }));
      expect(result.plan.filters).toEqual(expect.not.objectContaining({ personIds: expect.anything() }));
      expect(mocks.search.searchPetsByName).toHaveBeenCalledWith(authStub.user1.user.id, 'biscuit', {});
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({ petIds: [petId], viewingUserId: authStub.user1.user.id }),
      );
    });

    it('should resolve people and pets named together', async () => {
      const petId = newUuid();
      const person = PersonFactory.create({
        personGroupId: 'person-1',
        name: 'Alice',
        ownerId: authStub.user1.user.id,
      });
      mocks.person.getByName.mockImplementation((_userId, name) =>
        Promise.resolve(
          name === 'Alice'
            ? [{ ...person, deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null }]
            : [],
        ),
      );
      mocks.search.searchPetsByName.mockImplementation((_ownerId, name) =>
        Promise.resolve(name === 'Rex' ? [{ id: petId, name: 'Rex' }] : []),
      );

      const result = await sut.askSearch(authStub.user1, { query: 'photos with Alice and Rex' });

      expect(result.plan.filters).toEqual(expect.objectContaining({ personIds: ['person-1'], petIds: [petId] }));
    });

    it('should prefer an exact name, a person before a pet, then the closest person', async () => {
      const petId = newUuid();
      const ownerId = authStub.user1.user.id;
      const alex = PersonFactory.create({ personGroupId: 'person-alex', name: 'Alexander', ownerId });
      const max = PersonFactory.create({ personGroupId: 'person-max', name: 'Max', ownerId });

      // an exact pet name beats a fuzzy person match
      mocks.person.getByName.mockResolvedValueOnce([
        { ...alex, deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null },
      ]);
      mocks.search.searchPetsByName.mockResolvedValueOnce([{ id: petId, name: 'Alex' }]);
      const exactPet = await sut.askSearch(authStub.user1, { query: 'photos of alex' });
      expect(exactPet.plan.filters).toEqual(expect.objectContaining({ petIds: [petId] }));
      expect(exactPet.plan.filters).toEqual(expect.not.objectContaining({ personIds: expect.anything() }));

      // an exact person name beats an exact pet name
      mocks.person.getByName.mockResolvedValueOnce([
        { ...max, deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null },
      ]);
      mocks.search.searchPetsByName.mockResolvedValueOnce([{ id: petId, name: 'Max' }]);
      const exactPerson = await sut.askSearch(authStub.user1, { query: 'photos of max' });
      expect(exactPerson.plan.filters).toEqual(expect.objectContaining({ personIds: ['person-max'] }));
      expect(exactPerson.plan.filters).toEqual(expect.not.objectContaining({ petIds: expect.anything() }));

      // with no exact name the closest person wins over the closest pet, as before pets existed
      mocks.person.getByName.mockResolvedValueOnce([
        { ...alex, deathDate: null, notes: null, birthDatePrecision: null, deathDatePrecision: null },
      ]);
      mocks.search.searchPetsByName.mockResolvedValueOnce([{ id: petId, name: 'Alexa' }]);
      const fuzzy = await sut.askSearch(authStub.user1, { query: 'photos of alexandr' });
      expect(fuzzy.plan.filters).toEqual(expect.objectContaining({ personIds: ['person-alex'] }));
      expect(fuzzy.plan.filters).toEqual(expect.not.objectContaining({ petIds: expect.anything() }));
    });

    it('should resolve pets with the session privacy so suppressed pets stay unresolved', async () => {
      const hiddenContent = {
        userId: authStub.user1.user.id,
        includeNsfw: false,
        tagIds: [],
        personIds: [],
        petIds: [newUuid()],
        scope: 'owned' as const,
      };
      const auth = { ...authStub.user1, hiddenContent, hideNsfwAssets: true };

      const result = await sut.askSearch(auth, { query: 'photos of Biscuit' });

      expect(mocks.search.searchPetsByName).toHaveBeenCalledWith(auth.user.id, 'Biscuit', { hiddenContent });
      expect(mocks.person.getByName).toHaveBeenCalledWith(auth.user.id, 'Biscuit', {
        hiddenContent,
        withHidden: false,
      });
      expect(result.warnings).toEqual(['“Biscuit” was not matched to a person or pet.']);
    });

    it('should still resolve pets for an API key without person read permission', async () => {
      const petId = newUuid();
      const auth = AuthFactory.from(authStub.user1.user)
        .apiKey({ permissions: [Permission.AssetRead] })
        .build();
      mocks.search.searchPetsByName.mockResolvedValue([{ id: petId, name: 'Biscuit' }]);

      const result = await sut.askSearch(auth, { query: 'photos of Biscuit' });

      expect(mocks.person.getByName).not.toHaveBeenCalled();
      expect(result.plan.filters).toEqual(expect.objectContaining({ petIds: [petId] }));
    });

    it('should use OCR-backed metadata search for document-like queries', async () => {
      const result = await sut.askSearch(authStub.user1, { query: 'receipts from 2024' });

      expect(result.plan.mode).toBe('metadata');
      expect(result.plan.filters).toEqual(
        expect.objectContaining({
          ocr: 'receipt invoice total tax',
          takenAfter: new Date('2024-01-01T00:00:00.000Z'),
          takenBefore: new Date('2024-12-31T23:59:59.999Z'),
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          ocr: 'receipt invoice total tax',
          userIds: [authStub.user1.user.id],
        }),
      );
      expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
    });

    it('should use metadata filename search for screenshots', async () => {
      const result = await sut.askSearch(authStub.user1, { query: 'screenshots from last year' });

      expect(result.plan.mode).toBe('metadata');
      expect(result.plan.filters).toEqual(
        expect.objectContaining({
          originalFileName: 'Screenshot',
          takenAfter: new Date(`${new Date().getUTCFullYear() - 1}-01-01T00:00:00.000Z`),
          takenBefore: new Date(`${new Date().getUTCFullYear() - 1}-12-31T23:59:59.999Z`),
        }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 100 },
        expect.objectContaining({
          originalFileName: 'Screenshot',
          userIds: [authStub.user1.user.id],
        }),
      );
      expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
    });

    describe('FL-2113: without a model', () => {
      const ownerId = authStub.user1.user.id;
      const emma = {
        ...PersonFactory.create({ personGroupId: 'person-emma', name: 'Emma Hart', ownerId }),
        deathDate: null,
        notes: null,
        birthDatePrecision: null,
        deathDatePrecision: null,
      };
      const album = (id: string, albumName: string, isLocked = false) => ({ id, albumName, isLocked }) as never;

      beforeEach(() => {
        vitest.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
        mocks.person.getByName.mockImplementation((_id, name) =>
          Promise.resolve(name.toLowerCase().startsWith('emma') ? [emma] : []),
        );
      });

      it.each([
        ['Emma', { personIds: ['person-emma'] }, 'Items of Emma Hart'],
        ['emma hart', { personIds: ['person-emma'] }, 'Items of Emma Hart'],
        ['favourite photos', { isFavorite: true, type: 'IMAGE' }, 'Favorite photos'],
        ['favorite photos', { isFavorite: true, type: 'IMAGE' }, 'Favorite photos'],
        ['5 star', { rating: 5 }, 'Items rated 5 stars'],
        [
          'photos from Banff in July 2026',
          {
            type: 'IMAGE',
            city: 'Banff',
            takenAfter: new Date('2026-07-01T00:00:00.000Z'),
            takenBefore: new Date('2026-07-31T23:59:59.999Z'),
          },
          'Photos in Banff from Jul 1, 2026 to Jul 31, 2026',
        ],
        ['videos in canada', { type: 'VIDEO', country: 'Canada' }, 'Videos in Canada'],
      ])('answers "%s" by exact look-ups only', async (query, filters, explanation) => {
        const result = await sut.askSearch(authStub.user1, { query });

        expect(result.plan).toMatchObject({ mode: 'metadata', filters });
        expect(result.explanation).toBe(explanation);
        expect(result.warnings).toEqual([]);
        expect(mocks.search.searchMetadata).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(filters));
        expect(mocks.search.searchSmart).not.toHaveBeenCalled();
      });

      it('ranks by looks only what the look-ups left', async () => {
        const result = await sut.askSearch(authStub.user1, { query: 'Emma by the lake last summer' });

        expect(mocks.search.searchSmart).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            query: 'lake',
            personIds: ['person-emma'],
            takenAfter: new Date('2026-06-01T00:00:00.000Z'),
            takenBefore: new Date('2026-08-31T23:59:59.999Z'),
          }),
        );
        expect(result.explanation).toBe('Items of Emma Hart from Jun 1, 2026 to Aug 31, 2026 that look like “lake”');
      });

      it('finds an album by its name, but not a word that happens to be one, nor a Locked album', async () => {
        mocks.access.album.checkOwnerAccess.mockImplementation((_id, ids) => Promise.resolve(new Set(ids)));
        mocks.album.getRail.mockResolvedValue([
          album('trip', 'Iceland Road Trip'),
          album('beach', 'Beach'),
          album('secret', 'Secret Party', true),
        ]);
        const albumIds = async (query: string) =>
          (await sut.askSearch(authStub.user1, { query })).plan.filters.albumIds;

        await expect(albumIds('photos from the iceland road trip')).resolves.toEqual(['trip']);
        await expect(albumIds('videos in the album Beach')).resolves.toEqual(['beach']);
        await expect(albumIds('beach at sunset')).resolves.toBeUndefined();
        await expect(albumIds('secret party')).resolves.toBeUndefined();
      });

      it('reads a place without "in" only when it is written as a name', async () => {
        mocks.search.getCities.mockResolvedValue(['Nice']);
        const city = async (query: string) => (await sut.askSearch(authStub.user1, { query })).plan.filters.city;

        await expect(city('nice beach')).resolves.toBeUndefined();
        await expect(city('beach in nice')).resolves.toBe('Nice');
        await expect(city('Nice beach')).resolves.toBe('Nice');
      });

      it('says a place the library does not have was not used, rather than filtering by it', async () => {
        const result = await sut.askSearch(authStub.user1, { query: 'boats in Lisbon' });
        expect(result.plan.filters.city).toBeUndefined();
        expect(result.warnings).toEqual(['“Lisbon” was not matched to a place in your library.']);
      });

      it('answers nothing, and says so, when nothing was understood', async () => {
        const result = await sut.askSearch(authStub.user1, { query: 'show me all of it please' });

        expect(result.results.assets.items).toEqual([]);
        expect(result.explanation).toBe('Nothing was searched.');
        expect(result.warnings[0]).toContain('Nothing in that question could be searched for');
        expect(mocks.search.searchMetadata).not.toHaveBeenCalled();
        expect(mocks.search.searchSmart).not.toHaveBeenCalled();
      });

      it('keeps the exact look-ups when visual search is off', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { enabled: false } });
        const result = await sut.askSearch(authStub.user1, { query: 'Emma by the lake' });

        expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ personIds: ['person-emma'] }),
        );
        expect(result.warnings).toEqual(['Visual search is off, so “lake” was not searched.']);
        await expect(sut.askSearch(authStub.user1, { query: 'lake' })).resolves.toMatchObject({
          results: { assets: { items: [] } },
        });
      });

      it('ends a search by looks alone at its close matches', async () => {
        const items = [0.1, 0.12, 0.5].map((distance) => ({
          ...AssetFactory.create(),
          searchDistance: distance,
          visualDistance: distance,
        }));
        mocks.search.searchSmart.mockResolvedValue({ hasNextPage: true, items: items as never[] });
        mocks.search.getUnrelatedSearchDistance.mockResolvedValue(0.6);

        const result = await sut.askSearch(authStub.user1, { query: 'lake' });

        expect(result.results.assets.items).toHaveLength(2);
        expect(result.results.assets.nextPage).toBeNull();
      });
    });

    it('should reject when Ask Search is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ localFeatures: { askSearch: { enabled: false, maxResults: 100 } } });

      await expect(sut.askSearch(authStub.user1, { query: 'dogs' })).rejects.toThrowError(
        new BadRequestException('Ask Search is not enabled'),
      );
    });
  });

  describe('FL-49 facets, histogram and smart counts', () => {
    it('counts facets over the statistics scope and names nothing the session keeps Locked', async () => {
      const me = authStub.user1.user.id;
      mocks.search.searchFacets.mockResolvedValue({
        total: 3,
        rows: [
          { field: SearchFacetField.Type, value: 'IMAGE', label: null, count: 3, coverAssetId: null },
          { field: SearchFacetField.People, value: 'person-1', label: 'Emma', count: 2, coverAssetId: null },
        ],
      });
      const hiddenContent = {
        userId: me,
        includeNsfw: false,
        tagIds: ['tag-locked'],
        personIds: ['person-locked'],
        petIds: ['pet-locked'],
        scope: 'owned' as const,
      };
      const auth = { ...authStub.user1, hiddenContent };

      const result = await sut.searchFacets(auth, {
        city: 'Lisbon',
        // a repeated facet is counted once
        facets: [SearchFacetField.Type, SearchFacetField.People, SearchFacetField.Type],
      });

      expect(result).toEqual({
        total: 3,
        facets: [
          { fieldName: 'type', counts: [{ value: 'IMAGE', count: 3 }] },
          { fieldName: 'people', counts: [{ value: 'person-1', label: 'Emma', count: 2 }] },
        ],
      });
      const [options, facetOptions] = mocks.search.searchFacets.mock.calls[0];
      // only the viewer's own library, exactly as statistics does (FL-326)
      expect(options).toEqual(
        expect.objectContaining({ userIds: [me], visibility: 'not-locked', hiddenContent, hideLockedMotion: true }),
      );
      // the total comes from the facet statement, not a second statistics scan
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
      expect(facetOptions).toEqual({
        viewerId: me,
        facets: [SearchFacetField.Type, SearchFacetField.People],
        limit: 10,
        suppressedPersonIds: ['person-locked'],
        suppressedTagIds: ['tag-locked'],
        suppressedPetIds: ['pet-locked'],
        covers: false,
        library: {},
      });
    });

    it('returns a cover per value only when asked, in the same scope as the counts (Explore, FL-50)', async () => {
      mocks.search.searchFacets.mockResolvedValue({
        total: 2,
        rows: [
          { field: SearchFacetField.City, value: 'Lisbon', label: null, count: 2, coverAssetId: 'asset-new' },
          { field: SearchFacetField.Tags, value: 'tag-1', label: 'beach', count: 1, coverAssetId: 'asset-tag' },
        ],
      });

      const result = await sut.searchFacets(authStub.user1, {
        visibility: AssetVisibility.Timeline,
        facets: [SearchFacetField.City, SearchFacetField.Tags],
        facetCovers: true,
      });

      expect(result.facets).toEqual([
        { fieldName: 'city', counts: [{ value: 'Lisbon', count: 2, coverAssetId: 'asset-new' }] },
        { fieldName: 'tags', counts: [{ value: 'tag-1', label: 'beach', count: 1, coverAssetId: 'asset-tag' }] },
      ]);
      const [options, facetOptions] = mocks.search.searchFacets.mock.calls[0];
      expect(options).toEqual(expect.objectContaining({ visibility: AssetVisibility.Timeline }));
      expect(options).not.toHaveProperty('facetCovers');
      expect(facetOptions).toEqual(expect.objectContaining({ covers: true }));
    });

    it('tells an API key only what its own permissions let it read (FL-2484)', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.search.searchFacetsV3.mockResolvedValue({ total: 0, rows: [] });
      const names = [
        SearchFacetField.People,
        SearchFacetField.PersonCategories,
        SearchFacetField.Tags,
        SearchFacetField.Albums,
        SearchFacetField.AlbumSubtrees,
        SearchFacetField.NamedPlaces,
        SearchFacetField.City,
      ];
      const answered = async (...permissions: Permission[]) => {
        const auth = { ...authStub.user1, apiKey: { id: 'key', permissions } } as AuthDto;
        const { facets } = await sut.searchFacets(auth, { filter: {}, facets: names });
        expect(mocks.search.searchFacetsV3.mock.lastCall![2].facets).toEqual(facets.map(({ fieldName }) => fieldName));
        return facets.map(({ fieldName }) => fieldName);
      };

      await expect(answered(Permission.AssetRead)).resolves.toEqual([SearchFacetField.City]);
      await expect(answered(Permission.AssetRead, Permission.PersonRead)).resolves.toEqual([
        SearchFacetField.People,
        SearchFacetField.PersonCategories,
        SearchFacetField.City,
      ]);
      await expect(answered(Permission.AssetRead, Permission.TagRead, Permission.UserRead)).resolves.toEqual([
        SearchFacetField.Tags,
        SearchFacetField.NamedPlaces,
        SearchFacetField.City,
      ]);
      await expect(answered(Permission.All)).resolves.toEqual(names);
    });

    it('uses the structured scope for a filter body', async () => {
      mocks.search.searchFacetsV3.mockResolvedValue({ total: 0, rows: [] });
      const result = await sut.searchFacets(authStub.user1, { filter: { isFavorite: { eq: true } } });
      expect(result.facets.map(({ fieldName }) => fieldName)).toEqual([...SEARCH_FACET_DEFAULTS]);
      expect(mocks.search.searchFacetsV3).toHaveBeenCalledWith(
        expect.objectContaining({ filter: expect.objectContaining({ isFavorite: { eq: true } }) }),
        expect.objectContaining({ userIds: [authStub.user1.user.id], lockedOwnerId: authStub.user1.user.id }),
        expect.anything(),
      );
      expect(mocks.search.searchFacets).not.toHaveBeenCalled();
    });

    it('requires an elevated session for Locked facets and histograms', async () => {
      await expect(sut.searchFacets(authStub.user1, { visibility: AssetVisibility.Locked })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      await expect(
        sut.searchHistogram(authStub.user1, {
          visibility: AssetVisibility.Locked,
          granularity: SearchHistogramGranularity.Year,
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('sums the histogram buckets into the total', async () => {
      mocks.search.searchHistogram.mockResolvedValue([
        { date: '2024-01-01', count: 2 },
        { date: '2024-02-01', count: 5 },
      ]);
      await expect(
        sut.searchHistogram(authStub.user1, { granularity: SearchHistogramGranularity.Month }),
      ).resolves.toEqual({
        granularity: 'month',
        total: 7,
        buckets: [
          { date: '2024-01-01', count: 2 },
          { date: '2024-02-01', count: 5 },
        ],
      });
    });

    it('counts smart search results as the search ranks them', async () => {
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      mocks.search.searchSmartCount.mockResolvedValue({ total: 1000, capped: true });
      await expect(sut.searchSmartStatistics(authStub.user1, { query: 'beach', size: 5 })).resolves.toEqual({
        total: 1000,
        capped: true,
      });
      const [options, rank] = mocks.search.searchSmartCount.mock.calls[0];
      expect(rank).toEqual({ embedding: '[1, 2, 3]', query: 'beach', line: undefined });
      expect(options).not.toHaveProperty('query');
      expect(options).not.toHaveProperty('size');
      await expect(sut.searchSmartStatistics(authStub.user1, {})).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a smart count when smart search is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { enabled: false } });
      await expect(sut.searchSmartStatistics(authStub.user1, { query: 'beach' })).rejects.toThrowError(
        new BadRequestException('Smart search is not enabled'),
      );
    });
  });
  describe('searchEverywhere', () => {
    const page = (ids: string[], extra = {}) => ({
      total: ids.length,
      counts: {
        shows: ids.length,
        names: 0,
        places: 0,
        text: 0,
        spoken: 0,
        fileName: 0,
        description: 0,
        camera: 0,
      },
      rows: ids.map((id, index) => ({ id, kinds: 1, tier: 0, position: index })),
      hasNextPage: false,
      ...extra,
    });
    const status = (result: Awaited<ReturnType<SearchSvc['searchEverywhere']>>) =>
      Object.fromEntries(result.kinds.map((item) => [item.kind, item.status]));

    beforeEach(() => {
      StorageCore.setMediaLocation('/data');
      mocks.machineLearning.encodeText.mockResolvedValue('[1, 2, 3]');
      mocks.machineLearning.clipIndexStale.mockResolvedValue(false);
      mocks.machineLearning.captureClipRead.mockResolvedValue({
        assertCurrent: () => Promise.resolve(),
        publish: (write) => write(),
      });
      mocks.search.countEmbeddingsUpTo.mockResolvedValue(1);
      mocks.search.searchSmartHits.mockResolvedValue({ hits: [], capped: false });
      mocks.search.getPlaceNames.mockResolvedValue([]);
      mocks.search.getLandmarkNames.mockResolvedValue([]);
      mocks.search.getCameraNames.mockResolvedValue([]);
      mocks.search.searchPetsByName.mockResolvedValue([]);
      mocks.search.searchEverywhere.mockResolvedValue(page([]));
      mocks.search.getSearchAssets.mockResolvedValue([]);
      mocks.search.getMatchEvidence.mockResolvedValue(new Map());
      mocks.map.getUserPlaces.mockResolvedValue([]);
      mocks.person.getByName.mockResolvedValue([]);
      mocks.speech.searchAssetIds.mockResolvedValue([]);
      mocks.speech.firstHits.mockResolvedValue(new Map());
      mocks.speech.settings.mockResolvedValue(undefined);
    });

    it('says when what photos show goes on past what is counted', async () => {
      mocks.search.searchSmartHits.mockResolvedValue({
        hits: [{ id: newUuid(), visualDistance: 0.5, searchDistance: 0.5 }],
        capped: true,
      });
      const result = await sut.searchEverywhere(AuthFactory.create(), { query: 'beach', size: 10 });
      expect(result.capped).toBe(true);
      expect(result.kinds.filter(({ capped }) => capped).map(({ kind }) => kind)).toEqual(['shows']);

      const files = await sut.searchEverywhere(AuthFactory.create(), {
        query: 'beach',
        size: 10,
        foundIn: [SearchMatchKind.FileName],
      });
      expect(files.capped).toBe(false);
    });

    it('does not wait for a machine learning service that hangs', async () => {
      mocks.machineLearning.encodeText.mockReturnValue(new Promise(() => {}));
      const answer = sut.searchEverywhere(AuthFactory.create(), { query: 'a hanging service', size: 10 });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(status(await answer)).toMatchObject({ shows: 'unavailable', names: 'ready', fileName: 'ready' });
    });

    it('goes on without spoken words, names, places or cameras that fail, and says so', async () => {
      mocks.speech.searchAssetIds.mockRejectedValue(new Error('broken'));
      mocks.person.getByName.mockRejectedValue(new Error('broken'));
      mocks.search.getPlaceNames.mockRejectedValue(new Error('broken'));
      mocks.search.getCameraNames.mockRejectedValue(new Error('broken'));
      const result = await sut.searchEverywhere(AuthFactory.create(), { query: 'beach', size: 10 });
      expect(status(result)).toEqual({
        shows: 'ready',
        names: 'unavailable',
        places: 'unavailable',
        text: 'ready',
        spoken: 'unavailable',
        fileName: 'ready',
        description: 'ready',
        camera: 'unavailable',
      });
    });

    it('names the file, and the folder when the words were only in the folder', async () => {
      const [inFolder, inName] = [AssetFactory.create(), AssetFactory.create()].map((asset) => getForAsset(asset));
      const kinds = MATCH_KIND_BIT[SearchMatchKind.FileName];
      const rows = [inFolder, inName].map(({ id }, position) => ({ id, kinds, tier: 3, position }));
      mocks.search.searchEverywhere.mockResolvedValue(page([inFolder.id, inName.id], { rows }));
      mocks.search.getSearchAssets.mockResolvedValue([inFolder, inName] as never);
      mocks.search.getMatchEvidence.mockResolvedValue(
        new Map([
          [inFolder.id, { id: inFolder.id, folder: '/2019/Beach/' }],
          [inName.id, { id: inName.id, folder: null }],
        ]) as never,
      );
      const { items } = await sut.searchEverywhere(AuthFactory.create(), { query: 'beach', size: 10 });
      expect(items.map(({ matches }) => matches)).toEqual([
        [{ kind: 'fileName', text: inFolder.originalFileName, folder: '2019/Beach' }],
        [{ kind: 'fileName', text: inName.originalFileName }],
      ]);
    });

    it('says which of the found photos the Locked rules hide (FL-2513)', async () => {
      const base = AuthFactory.from().session({ hasElevatedPermission: true }).build();
      const auth = { ...base, suppressedContent: { ...emptyHiddenContentFilter(base.user.id), personIds: ['person'] } };
      const [hidden, plain] = [1, 2].map(() => getForAsset(AssetFactory.create({ ownerId: base.user.id })));
      mocks.search.searchEverywhere.mockResolvedValue(page([hidden.id, plain.id]));
      mocks.search.getSearchAssets.mockResolvedValue([hidden, plain] as never);
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([hidden.id]));
      const { items } = await sut.searchEverywhere(auth, { query: 'beach', size: 10 });
      expect(items.map(({ asset }) => asset.hiddenByRules)).toEqual([true, undefined]);
    });

    it('says the search index is being prepared', async () => {
      mocks.machineLearning.clipIndexStale.mockResolvedValue(true);
      const result = await sut.searchEverywhere(AuthFactory.create(), { query: 'beach', size: 10 });
      expect(status(result)).toMatchObject({ shows: 'preparing' });
      expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
    });

    it('refuses to page on when the search changed or a kind it had stops answering', async () => {
      const auth = AuthFactory.create();
      mocks.search.searchEverywhere.mockResolvedValue(page([newUuid()], { hasNextPage: true }));
      const { nextCursor } = await sut.searchEverywhere(auth, { query: 'beach', size: 1 });
      const stale = { response: { code: 'search_cursor_stale' } };

      await expect(sut.searchEverywhere(auth, { query: 'lake', size: 1, cursor: nextCursor! })).rejects.toMatchObject(
        stale,
      );
      await expect(
        sut.searchEverywhere(AuthFactory.create(), { query: 'beach', size: 1, cursor: nextCursor! }),
      ).rejects.toMatchObject(stale);
      await expect(sut.searchEverywhere(auth, { query: 'beach', size: 1, cursor: '???' })).rejects.toThrow(
        'Invalid cursor',
      );
      mocks.search.getPlaceNames.mockRejectedValue(new Error('broken'));
      await expect(sut.searchEverywhere(auth, { query: 'beach', size: 1, cursor: nextCursor! })).rejects.toMatchObject(
        stale,
      );
    });

    it('refuses a shared link and an album the viewer has no access to', async () => {
      const link = AuthFactory.from().sharedLink().build();
      await expect(sut.searchEverywhere(link, { query: 'beach', size: 1 })).rejects.toThrow(BadRequestException);
      const filter = { albumIds: { any: [newUuid()] } };
      await expect(sut.searchEverywhere(AuthFactory.create(), { query: 'beach', size: 1, filter })).rejects.toThrow();
      expect(mocks.search.searchEverywhere).not.toHaveBeenCalled();
    });
  });
  describe('getLandmarkIcon', () => {
    it('serves the brand icon of a landmark that has one', () => {
      mocks.map.getLandmarkIconPath.mockReturnValue('/build/geodata/landmark-icons/Q243.png');

      expect(sut.getLandmarkIcon('Q243')).toEqual(
        expect.objectContaining({ path: '/build/geodata/landmark-icons/Q243.png', contentType: 'image/png' }),
      );
    });

    it('is not found for a landmark without one', () => {
      mocks.map.getLandmarkIconPath.mockReturnValue(void 0);

      expect(() => sut.getLandmarkIcon('Q1')).toThrow(NotFoundException);
    });
  });

  describe('resolveSearchScopeV3 subtree expansion', () => {
    it('expands readable albumSubtreeIds into albumIds to avoid correlated closure subqueries', async () => {
      const rootId = newUuid();
      const childId = newUuid();
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([rootId]));
      mocks.album.getReadableSubtreeAlbumIds.mockResolvedValue(new Map([[rootId, [rootId, childId]]]));

      const { filter } = await sut.resolveSearchScopeV3(auth, {
        filter: { albumSubtreeIds: { any: [rootId] } },
      });

      expect(mocks.album.getReadableSubtreeAlbumIds).toHaveBeenCalledWith(auth.user.id, [rootId]);
      expect(filter.albumSubtreeIds).toBeUndefined();
      expect(filter.albumIds).toEqual({ any: [rootId, childId].toSorted() });
    });

    it('preserves albumSubtreeIds when both any and all are set so the conjunction is kept', async () => {
      const rootA = newUuid();
      const rootB = newUuid();
      const auth = AuthFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([rootA, rootB]));
      mocks.album.getReadableSubtreeAlbumIds.mockResolvedValue(
        new Map([
          [rootA, [rootA]],
          [rootB, [rootB]],
        ]),
      );

      const { filter } = await sut.resolveSearchScopeV3(auth, {
        filter: { albumSubtreeIds: { any: [rootA], all: [rootB] } },
      });

      expect(filter.albumSubtreeIds).toEqual({ any: [rootA], all: [rootB] });
      expect(filter.albumIds).toBeUndefined();
    });
  });
}
