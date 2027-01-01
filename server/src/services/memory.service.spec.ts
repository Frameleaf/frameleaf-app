import { encryptFile, generateKeyPair } from '@frameleaf/locked-crypto';
import { BadRequestException, HttpStatus, NotFoundException } from '@nestjs/common';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { QueueExecution } from 'src/queue/types.js';
import {
  JobName,
  JobStatus,
  MemoryExportFormat,
  MemoryExportStatus,
  MemoryShowLessKind,
  MemoryType,
  PetSpecies,
  PushEventType,
  SystemMetadataKey,
  UserMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { MemoryService, onThisDayPushDay } from 'src/services/memory.service.js';
import { type OnThisDayData } from 'src/types.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import {
  LockedKeyUnavailableError,
  clearLockedDeferrals,
  clearLockedPathCache,
  deferForLockedKey,
  resetLockedTmpCheck,
} from 'src/utils/locked-read.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { MemoryFactory } from 'test/factories/memory.factory.js';
import { getForMemory } from 'test/mappers.js';
import { factory, newUuid, newUuids } from 'test/small.factory.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

describe('MemoryService', () => {
  let mocks!: ServiceMocks;
  let sut!: MemoryService;
  let highlights: Record<string, ReturnType<typeof vi.fn>>;

  const resetMemorySuite = () => {
    const testCtx = newTestService(MemoryService);
    sut = testCtx.sut;
    mocks = testCtx.mocks;
    // FL-194: highlight videos are delegated to their own service, injected as a property
    highlights = {
      create: vi.fn(),
      refresh: vi.fn((run) => Promise.resolve(run)),
      cancel: vi.fn(),
      remove: vi.fn(),
      download: vi.fn(),
      saveToLibrary: vi.fn(),
      removeForMemory: vi.fn().mockResolvedValue(undefined),
      removeForExpiredMemories: vi.fn().mockResolvedValue(undefined),
    };
    (sut as unknown as { highlights: unknown }).highlights = highlights;
    // FL-62: the owner's curation and show-less rules are read on every search and generation pass
    mocks.memory.getCurations.mockResolvedValue(new Map());
    mocks.memory.getHiddenMemoryIds.mockResolvedValue([]);
    mocks.memory.getShowLess.mockResolvedValue([]);
    mocks.memory.getBirthdaySubjects.mockResolvedValue([]);
    // FL-1408: an owner with memories is past their first import, which is the ordinary case
    mocks.memory.hasAny.mockResolvedValue(true);
    mocks.memory.getFirstAssetCreatedAt.mockResolvedValue(null);
    mocks.memory.getRecapSubjects.mockResolvedValue([]);
    // FL-970: a generation pass looks at the last finished week; by default it is already made
    mocks.memory.hasWeeklyRecap.mockResolvedValue(true);
    mocks.memory.cleanupCurations.mockResolvedValue();
    mocks.memory.searchExports.mockResolvedValue([]);
    mocks.memory.getExistingExportIds.mockResolvedValue(new Set());
    mocks.memory.getHiddenItemIds.mockResolvedValue(new Set());
    // FL-829: no shared space memories unless a test sets some up
    mocks.memory.removeLeftSpaceMemories.mockResolvedValue();
    mocks.memory.getLeftSpaceMemories.mockResolvedValue([]);
    mocks.memory.getSpaceOnThisDayCandidates.mockResolvedValue([]);
    mocks.memory.getSpaceYearInReviewCandidates.mockResolvedValue([]);
    mocks.memory.getSpaceMemorySources.mockResolvedValue(new Set());
    mocks.albumUser.filterVisibleSpaceAssetIds.mockImplementation((_spaceId, ids) => Promise.resolve(new Set(ids)));
  };
  beforeEach(resetMemorySuite);

  it('instantiates cleanly', () => {
    expect(sut).toBeInstanceOf(MemoryService);
  });

  describe('memory cleanup pass', () => {
    it('runs memory cleanup and checks reclaimable exports', async () => {
      const memRepo = mocks.memory;
      memRepo.cleanup.mockResolvedValue([]);
      // The same cleanup also reclaims finished and stale highlight exports (FL-62).
      memRepo.getReclaimableExports.mockResolvedValue([]);
      const cleanupResult = await sut.onMemoriesCleanup();
      expect(cleanupResult).toBeUndefined();
      expect(memRepo.cleanup).toHaveBeenCalledTimes(1);
      expect(memRepo.getReclaimableExports).toHaveBeenCalledTimes(1);
    });

    it('removes export archives whose run is gone with its memory or owner', async () => {
      const exported = (name: string) => `/data/exports/owner/${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
      const kept = newUuid();
      const orphan = newUuid();
      const partial = newUuid();
      mocks.memory.cleanup.mockResolvedValue([]);
      mocks.memory.getReclaimableExports.mockResolvedValue([]);
      mocks.memory.getExistingExportIds.mockResolvedValue(new Set([kept]));
      mocks.storage.walkFiles.mockImplementation(async function* () {
        yield* await Promise.resolve([
          exported(`${kept}.zip`),
          exported(`${orphan}.zip`),
          exported(`${partial}.zip.partial`),
          '/data/exports/owner/notes.txt',
        ]);
      });

      await sut.onMemoriesCleanup();

      expect(mocks.memory.getExistingExportIds).toHaveBeenCalledWith(expect.arrayContaining([kept, orphan, partial]));
      expect(mocks.storage.unlink.mock.calls).toEqual([
        [exported(`${orphan}.zip`)],
        [exported(`${partial}.zip.partial`)],
      ]);
    });

    it('keeps the archives other features have in the exports folder', async () => {
      const id = newUuid();
      mocks.memory.cleanup.mockResolvedValue([]);
      mocks.memory.getReclaimableExports.mockResolvedValue([]);
      mocks.memory.getExistingExportIds.mockResolvedValue(new Set());
      mocks.storage.walkFiles.mockImplementation(async function* () {
        yield* await Promise.resolve([
          `/data/exports/owner/studio-bundles/${id}.zip`,
          `/data/exports/owner/studio-bundles/${id}.zip.partial`,
          `/data/exports/owner/studio-bundle-uploads/${id}.zip`,
          `/data/exports/owner/preservation-uploads/${id}.zip`,
          `/data/exports/owner/${id}.zip`,
          `/data/exports/${id}.zip`,
          `/data/exports/owner/studio/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}.zip`,
        ]);
      });

      await sut.onMemoriesCleanup();

      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });
  });

  describe('memory search', () => {
    it('lists each item slim, with no full asset, when asked (FL-1793)', async () => {
      const [userId] = newUuids();
      const asset = AssetFactory.create();
      const memory = MemoryFactory.from({ ownerId: userId }).asset(asset).build();
      mocks.memory.search.mockResolvedValue([getForMemory(memory)]);

      const [found] = await sut.search(factory.auth({ user: { id: userId } }), { slim: true });

      expect(mocks.memory.search).toHaveBeenCalledWith(userId, { slim: true }, expect.anything());
      expect(found.assets).toEqual([]);
      expect(found.slimAssets).toEqual([
        {
          id: asset.id,
          type: asset.type,
          thumbhash: expect.toSatisfy((value) => value === null || typeof value === 'string'),
          fileCreatedAt: expect.any(String),
          localDateTime: expect.any(String),
          width: asset.width,
          height: asset.height,
          visibility: asset.visibility,
        },
      ]);
    });

    it('returns memories along with their linked assets', async () => {
      const [ownerId] = newUuids();
      const linkedAsset = AssetFactory.create();
      const populatedMemory = MemoryFactory.from({ ownerId }).asset(linkedAsset).build();
      const emptyMemory = MemoryFactory.create({ ownerId });
      const memRepo = mocks.memory;
      memRepo.search.mockResolvedValue([getForMemory(populatedMemory), getForMemory(emptyMemory)]);
      memRepo.statistics.mockResolvedValue({ total: 2 });

      const found = await sut.search(factory.auth({ user: { id: ownerId } }), {});
      const matched = found.find((entry) => entry.id === populatedMemory.id);
      expect(matched).toBeDefined();
      expect(matched?.assets.some((item) => item.id === linkedAsset.id)).toBe(true);

      memRepo.search.mockResolvedValue([]);
      const emptyFound = await sut.search(factory.auth(), {});
      expect(emptyFound).toEqual([]);
    });

    // FL-1394: a client titles the memory "One year ago in Jasper" from these
    // The places come from the items the repository returns for this session and from nowhere else, so
    // an item the session is not given (a Locked one, while locked) cannot name a place.
    it('names the cities of the items an on this day memory is given, most items first', async () => {
      const [userId] = newUuids();
      const taken = (city: string | null) => ({
        ...getForMemory(MemoryFactory.from({ ownerId: userId }).asset(AssetFactory.create()).build()).assets[0],
        city,
      });
      const memory = getForMemory(MemoryFactory.create({ ownerId: userId }));
      const assets = [taken('Banff'), taken('Jasper'), taken(' Jasper '), taken(''), taken(null)];
      mocks.memory.search.mockResolvedValue([
        { ...memory, assets },
        { ...memory, id: newUuid(), assets: [taken(null)] },
        { ...memory, id: newUuid(), type: MemoryType.YearInReview, data: { kind: 'year_in_review' }, assets },
      ]);

      const found = await sut.search(factory.auth({ user: { id: userId } }), {});
      expect(found.map(({ data }) => data)).toEqual([
        { year: 2024, places: ['Jasper', 'Banff'] },
        { year: 2024, places: [] },
        { kind: 'year_in_review' },
      ]);
    });

    it('returns an empty list when no memories match', async () => {
      const memRepo = mocks.memory;
      memRepo.search.mockResolvedValue([]);
      const result = await sut.search(factory.auth(), {});
      expect(result).toHaveLength(0);
    });
    describe('pet stories (FL-58)', () => {
      const petStory = (userId: string, petId: string) => {
        const asset = AssetFactory.create();
        const memory = MemoryFactory.from({
          ownerId: userId,
          type: MemoryType.PetStory,
          data: {
            kind: 'pet_story',
            year: 2026,
            month: '2026-08',
            petId,
            name: 'Old name',
            species: PetSpecies.Cat,
            assetCount: 6,
          } as never,
        })
          .asset(asset)
          .build();
        return getForMemory(memory);
      };

      it('shows a pet story under the pet’s current name', async () => {
        const [userId, petId] = newUuids();
        mocks.memory.search.mockResolvedValue([petStory(userId, petId)]);
        mocks.memory.getStoryPets.mockResolvedValue([
          { id: petId, name: 'Biscuit', species: PetSpecies.Cat, isHidden: false },
        ]);

        const [result] = await sut.search(factory.auth({ user: { id: userId } }), {});

        expect(result.data).toMatchObject({ kind: 'pet_story', petId, name: 'Biscuit' });
        expect(mocks.memory.getStoryPets).toHaveBeenCalledWith(userId, [petId]);
      });

      it('leaves out a story about a hidden or deleted pet', async () => {
        const [userId, hiddenId, deletedId] = newUuids();
        mocks.memory.search.mockResolvedValue([petStory(userId, hiddenId), petStory(userId, deletedId)]);
        mocks.memory.getStoryPets.mockResolvedValue([
          { id: hiddenId, name: 'Shy', species: PetSpecies.Dog, isHidden: true },
        ]);

        await expect(sut.search(factory.auth({ user: { id: userId } }), {})).resolves.toEqual([]);
      });

      /** A session that is not unlocked, with `petId` suppressed. */
      const lockedAuth = (userId: string, petId: string) => {
        const auth = factory.auth({ user: { id: userId } });
        return { ...auth, hiddenContent: { ...emptyHiddenContentFilter(userId), petIds: [petId] } };
      };

      it('does not count a story about a suppressed or deleted pet in the statistics', async () => {
        const [userId, suppressedId, deletedId, shownId] = newUuids();
        mocks.memory.statistics.mockResolvedValue({ total: 5 });
        mocks.memory.getSubjectMemories.mockResolvedValue([
          petStory(userId, suppressedId),
          petStory(userId, deletedId),
          petStory(userId, shownId),
        ]);
        mocks.memory.getStoryPets.mockResolvedValue([
          { id: suppressedId, name: 'Secret', species: PetSpecies.Cat, isHidden: false },
          { id: shownId, name: 'Biscuit', species: PetSpecies.Cat, isHidden: false },
        ]);

        await expect(sut.statistics(lockedAuth(userId, suppressedId), {})).resolves.toEqual({ total: 3 });
        expect(mocks.memory.getSubjectMemories).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({ type: undefined }),
          expect.arrayContaining([MemoryType.PetStory]),
          expect.anything(),
        );
      });

      it('counts other memory types without reading pet stories', async () => {
        mocks.memory.statistics.mockResolvedValue({ total: 4 });
        await expect(sut.statistics(factory.auth(), { type: MemoryType.OnThisDay })).resolves.toEqual({ total: 4 });
        expect(mocks.memory.getSubjectMemories).not.toHaveBeenCalled();
        expect(mocks.memory.search).not.toHaveBeenCalled();
      });

      it('answers 404 to an update of a story about a pet suppressed while locked', async () => {
        const [userId, petId] = newUuids();
        const story = petStory(userId, petId);
        mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([story.id]));
        mocks.memory.get.mockResolvedValue(story);
        mocks.memory.getStoryPets.mockResolvedValue([
          { id: petId, name: 'Secret', species: PetSpecies.Cat, isHidden: false },
        ]);

        await expect(sut.update(lockedAuth(userId, petId), story.id, { isSaved: true })).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(mocks.memory.update).not.toHaveBeenCalled();
      });
    });

    describe('in memoriam (FL-864)', () => {
      const birthday = (userId: string, personId: string, data: Record<string, unknown> = {}) =>
        getForMemory(
          MemoryFactory.from({
            ownerId: userId,
            type: MemoryType.Birthday,
            data: {
              kind: 'birthday',
              year: 2026,
              date: '2026-09-25',
              subject: 'person',
              subjectId: personId,
              name: 'Ada',
              age: 36,
              ...data,
            } as never,
          })
            .asset(AssetFactory.create())
            .build(),
        );
      const person = (id: string, dates: { birthDate?: string | null; deathDate?: string | null }) => ({
        id,
        name: 'Ada',
        isHidden: false,
        birthDate: '1990-09-25',
        deathDate: null,
        ...dates,
      });

      it('shows a birthday made before the date of passing was set with no age, as remembering them', async () => {
        const [userId, personId] = newUuids();
        mocks.memory.search.mockResolvedValue([birthday(userId, personId)]);
        mocks.memory.getStoryPeople.mockResolvedValue([person(personId, { deathDate: '2026-01-02' })]);

        const [result] = await sut.search(factory.auth({ user: { id: userId } }), {});

        expect(result.data).toMatchObject({ kind: 'birthday', inMemoriam: true, age: null });
      });

      it('shows an ordinary birthday again once the date of passing is removed', async () => {
        const [userId, personId] = newUuids();
        mocks.memory.search.mockResolvedValue([birthday(userId, personId, { inMemoriam: true, age: null })]);
        mocks.memory.getStoryPeople.mockResolvedValue([person(personId, { deathDate: null })]);

        const [result] = await sut.search(factory.auth({ user: { id: userId } }), {});

        expect(result.data).toMatchObject({ kind: 'birthday', age: 36 });
        expect(result.data).not.toHaveProperty('inMemoriam');
      });

      it('leaves out the anniversary of a passing that was removed or moved', async () => {
        const [userId, removedId, movedId, keptId] = newUuids();
        const anniversary = { inMemoriam: true, deathAnniversary: true, age: null, date: '2026-03-04' };
        mocks.memory.search.mockResolvedValue([
          birthday(userId, removedId, anniversary),
          birthday(userId, movedId, anniversary),
          birthday(userId, keptId, anniversary),
        ]);
        mocks.memory.getStoryPeople.mockResolvedValue([
          person(removedId, { deathDate: null }),
          person(movedId, { deathDate: '2019-05-06' }),
          person(keptId, { deathDate: '2019-03-04' }),
        ]);

        const found = await sut.search(factory.auth({ user: { id: userId } }), {});

        expect(found.map(({ data }) => (data as { subjectId: string }).subjectId)).toEqual([keptId]);
      });
    });
  });

  describe('onMemoriesCreate pet stories (FL-58)', () => {
    it('creates one story per named pet and month, once', async () => {
      const [userId, petId] = newUuids();
      const day = (date: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), date));
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.systemMetadata.get.mockResolvedValue({
        lastOnThisDayDate: new Date().toISOString(),
        lastYearInReviewYear: 9999,
      });
      mocks.asset.getEventStoryCandidates.mockResolvedValue([]);
      mocks.memory.getPetStoryCandidates.mockResolvedValue(
        [1, 2, 3, 4, 5].map((date) => ({
          petId,
          name: 'Biscuit',
          species: PetSpecies.Cat,
          assetId: `asset-${date}`,
          localDateTime: day(date),
        })),
      );
      mocks.memory.getPetStoryKeys.mockResolvedValue(new Set());
      mocks.memory.create.mockResolvedValue({} as never);

      await sut.onMemoriesCreate();

      expect(mocks.memory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: userId,
          type: MemoryType.PetStory,
          data: expect.objectContaining({ kind: 'pet_story', petId, name: 'Biscuit', assetCount: 5 }),
        }),
        new Set(['asset-1', 'asset-2', 'asset-3', 'asset-4', 'asset-5']),
      );

      mocks.memory.create.mockClear();
      const month = day(1).toISOString().slice(0, 7);
      mocks.memory.getPetStoryKeys.mockResolvedValue(new Set([`${petId}:${month}`]));
      await sut.onMemoriesCreate();
      expect(mocks.memory.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: MemoryType.PetStory }),
        expect.anything(),
      );
    });

    // FL-62 with FL-58: "show less" of a pet, or of pet stories, stops new stories for it
    it('makes no story for a pet the owner asked to see less of', async () => {
      const [userId, petId] = newUuids();
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.systemMetadata.get.mockResolvedValue({
        lastOnThisDayDate: new Date().toISOString(),
        lastYearInReviewYear: 9999,
        lastPersonRecapYear: 9999,
      });
      mocks.asset.getEventStoryCandidates.mockResolvedValue([]);
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Pet, value: petId, createdAt: new Date() },
      ] as never);
      mocks.memory.getPetStoryCandidates.mockResolvedValue(
        [1, 2, 3, 4, 5].map((date) => ({
          petId,
          name: 'Biscuit',
          species: PetSpecies.Cat,
          assetId: `asset-${date}`,
          localDateTime: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), date)),
        })),
      );
      mocks.memory.getPetStoryKeys.mockResolvedValue(new Set());

      await sut.onMemoriesCreate();

      expect(mocks.memory.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: MemoryType.PetStory }),
        expect.anything(),
      );
    });
  });

  describe('onMemoriesCreate landmark visits (FL-356)', () => {
    const park = { id: 'Q181185', name: 'Disneyland Park', kind: 'theme_park', rank: 80, radiusM: 600 };
    const dayAtThePark = () =>
      [9, 10, 11, 12, 13].map((hour) => {
        const localDateTime = new Date(Date.UTC(2026, 5, 1, hour));
        return {
          id: `asset-${hour}`,
          localDateTime,
          localDateTimeCursor: `${localDateTime.toISOString().slice(0, -1)}000Z`,
          city: 'Anaheim',
          state: 'California',
          country: 'United States',
          latitude: null,
          longitude: null,
          landmarks: [park],
        };
      });
    const eventStory = expect.objectContaining({ type: MemoryType.EventStory });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-10T12:00:00.000Z'));
      mocks.user.getList.mockResolvedValue([{ id: newUuid() }] as never);
      mocks.map.getUserPlaces.mockResolvedValue([]);
      mocks.asset.getEventStoryCandidates.mockResolvedValue(dayAtThePark());
      mocks.memory.getExistingMemoryDates.mockResolvedValue([]);
      mocks.memory.getPetStoryCandidates.mockResolvedValue([]);
      mocks.memory.create.mockResolvedValue({} as never);
    });

    it('makes a memory of one day at a landmark, named for it', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: new Date().toISOString() });

      await sut.onMemoriesCreate();

      expect(mocks.asset.getFrequentLandmarkIds).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Date),
        expect.any(Date),
        6,
      );
      expect(mocks.memory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MemoryType.EventStory,
          data: expect.objectContaining({
            dayCount: 1,
            assetCount: 5,
            title: 'Disneyland Park',
            landmark: { id: park.id, name: park.name, kind: park.kind },
          }),
        }),
        new Set(['asset-9', 'asset-10', 'asset-11', 'asset-12', 'asset-13']),
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('looks back no further than unsaved memories are kept', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: new Date().toISOString() });

      await sut.onMemoriesCreate();

      expect(mocks.asset.getEventStoryCandidates).toHaveBeenCalledWith(
        expect.any(String),
        new Date('2026-05-11T00:00:00.000Z'),
        new Date('2026-06-08T23:59:59.999Z'),
      );
    });

    it('makes none of a run cut by either edge of the window', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: new Date().toISOString() });
      const at = (iso: string) =>
        dayAtThePark().map((candidate, index) => ({
          ...candidate,
          localDateTime: new Date(new Date(iso).getTime() + index * 3_600_000),
        }));

      // the window is 2026-05-11 to 2026-06-08: one run starts just after it opens, one ends just before it closes
      for (const start of ['2026-05-11T09:00:00.000Z', '2026-06-08T09:00:00.000Z']) {
        mocks.asset.getEventStoryCandidates.mockResolvedValue(at(start));
        await sut.onMemoriesCreate();
      }

      expect(mocks.memory.create).not.toHaveBeenCalledWith(eventStory, expect.anything());
    });

    it('makes none at a landmark the owner is at all year', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: new Date().toISOString() });
      mocks.asset.getFrequentLandmarkIds.mockResolvedValue([park.id]);

      await sut.onMemoriesCreate();

      expect(mocks.memory.create).not.toHaveBeenCalledWith(eventStory, expect.anything());
    });

    it('makes none while reverse geocoding is off', async () => {
      mocks.systemMetadata.get.mockImplementation(
        (key) =>
          Promise.resolve(
            key === SystemMetadataKey.SystemConfig
              ? { reverseGeocoding: { enabled: false } }
              : { lastOnThisDayDate: new Date().toISOString() },
          ) as never,
      );

      await sut.onMemoriesCreate();

      expect(mocks.asset.getFrequentLandmarkIds).not.toHaveBeenCalled();
      expect(mocks.memory.create).not.toHaveBeenCalledWith(eventStory, expect.anything());
    });

    it("returns the landmark's brand icon with the memory", async () => {
      const userId = newUuid();
      const memory = MemoryFactory.create({
        ownerId: userId,
        type: MemoryType.EventStory,
        data: { kind: 'event_story', landmark: { id: park.id, name: park.name, kind: park.kind } } as never,
      });
      const icon = { background: '#102030', tile: true };
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.map.getLandmarkIcons.mockReturnValue(new Map([[park.id, icon]]));

      await expect(sut.get(factory.auth({ user: { id: userId } }), memory.id)).resolves.toMatchObject({
        data: { landmark: { id: park.id, icon } },
      });
    });
  });

  describe('announceOnThisDay (FL-873)', () => {
    const NOW = new Date('2026-12-10T15:30:20.000Z');
    const preferences = (memories: Record<string, unknown>) =>
      [{ key: UserMetadataKey.Preferences, value: { memories } }] as never;

    it("finds the chosen time on the owner's own clock, once", () => {
      const since = new Date(NOW.getTime() - 60_000);
      // 08:30 in UTC-7 is 15:30 UTC
      expect(onThisDayPushDay('08:30', 'America/Phoenix', since, NOW)).toBe('2026-12-10');
      expect(onThisDayPushDay('08:31', 'America/Phoenix', since, NOW)).toBeUndefined();
      expect(onThisDayPushDay('08:30', 'America/Phoenix', NOW, new Date(NOW.getTime() + 60_000))).toBeUndefined();
      expect(onThisDayPushDay('08:30', 'Nowhere/Else', since, NOW)).toBeUndefined();
      // a check that straddles midnight still finds 23:59, on the day it belongs to
      const midnight = new Date('2026-12-10T07:00:10.000Z');
      expect(onThisDayPushDay('23:59', 'America/Phoenix', new Date(midnight.getTime() - 90_000), midnight)).toBe(
        '2026-12-09',
      );
    });

    /** The instant sent through, kept as the database would keep it. */
    const rememberThrough = (through?: Date) => {
      let state: object | null = through ? { through: through.toISOString() } : null;
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(((key as string) === 'on-this-day-push' ? state : null) as never),
      );
      mocks.systemMetadata.set.mockImplementation((key, value) => {
        if ((key as string) === 'on-this-day-push') {
          state = value;
        }
        return Promise.resolve();
      });
    };

    it("sends the day's best photo at the chosen time and nothing on a day without a memory", async () => {
      const [userId, quietId, offId, laterId] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.database.holdsLock.mockResolvedValue(true);
      rememberThrough();
      mocks.user.getList.mockResolvedValue([{ id: userId }, { id: quietId }, { id: offId }, { id: laterId }] as never);
      mocks.user.getMetadata.mockImplementation((id) =>
        Promise.resolve(
          preferences({
            enabled: id !== offId,
            pushTime: id === laterId ? '10:00' : '08:30',
            pushTimeZone: 'America/Phoenix',
          }),
        ),
      );
      mocks.memory.getOnThisDayItems.mockImplementation((id) =>
        Promise.resolve(
          id === userId
            ? [
                {
                  id: 'best',
                  localDateTime: new Date('2023-12-10T12:00:00.000Z'),
                  city: 'Moraine Lake',
                  yearCount: 14,
                },
                { id: 'next', localDateTime: new Date('2020-12-10T12:00:00.000Z'), city: null, yearCount: 1 },
              ]
            : [],
        ),
      );

      await sut.announceOnThisDay(new Date(NOW.getTime() - 60_000));
      await sut.announceOnThisDay(NOW);
      await sut.announceOnThisDay(new Date(NOW.getTime() + 60_000));

      expect(mocks.memory.getOnThisDayItems.mock.calls.map(([id]) => id)).toEqual([userId, quietId]);
      // the owner's own day, what their memories list shows (the memories they hid left out), and their
      // Locked rules with sensitive items added
      expect(mocks.memory.getOnThisDayItems).toHaveBeenCalledWith(
        userId,
        '2026-12-10',
        expect.objectContaining({
          excludeIds: [],
          excludeTypes: [],
          hiddenContent: expect.objectContaining({ userId, includeNsfw: true }),
        }),
      );
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledWith('PushNotify', {
        type: PushEventType.Memories,
        userIds: [userId],
        title: 'On this day, 3 years ago',
        body: 'Moraine Lake · 14 photos',
        systemTemplate: {
          version: 1,
          key: 'memories-on-this-day',
          args: { years: 3, place: 'Moraine Lake', count: 14 },
        },
        data: { kind: 'on-this-day', years: 3 },
        assetIds: ['best', 'next'],
        dedupeKey: `memories/${userId}/2026-12-10`,
      });
    });

    it("goes by each phone's own clock, and by the account's for a phone that has not said (FL-2019)", async () => {
      const [userId, offId, phoenix, berlin, unknown] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.database.holdsLock.mockResolvedValue(true);
      let state: object | null = null;
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          ((key as string) === 'push-device-zones'
            ? { zones: { [phoenix]: 'America/Phoenix', [berlin]: 'Europe/Berlin' } }
            : state) as never,
        ),
      );
      mocks.systemMetadata.set.mockImplementation((_key, value) => {
        state = value;
        return Promise.resolve();
      });
      mocks.user.getList.mockResolvedValue([{ id: userId }, { id: offId }] as never);
      mocks.user.getMetadata.mockImplementation((id) =>
        Promise.resolve(preferences({ pushTime: '08:30', pushTimeZone: 'Asia/Tokyo', onThisDayPush: id !== offId })),
      );
      const getByUser = vi.fn().mockResolvedValue([{ id: phoenix }, { id: berlin }, { id: unknown }]);
      Object.assign(sut, { pushDevices: { getByUser } });
      mocks.memory.getOnThisDayItems.mockResolvedValue([
        { id: 'best', localDateTime: new Date('2025-12-10T12:00:00.000Z'), city: null, yearCount: 1 },
      ]);
      const sentTo = () =>
        mocks.event.emit.mock.calls.map(([, notice]) => (notice as { deviceIds?: string[] }).deviceIds);

      await sut.announceOnThisDay(new Date('2026-12-10T07:30:20.000Z'));
      expect(sentTo()).toEqual([[berlin]]);
      await sut.announceOnThisDay(NOW);
      expect(sentTo()).toEqual([[berlin], [phoenix]]);
      await sut.announceOnThisDay(new Date('2026-12-10T23:30:20.000Z'));
      expect(sentTo()).toEqual([[berlin], [phoenix], [unknown]]);
      expect(getByUser).not.toHaveBeenCalledWith(offId);
    });

    it('sends no second photo on the day a phone first says its zone, and its own every day after (FL-2019)', async () => {
      const [userId, phone, other] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.database.holdsLock.mockResolvedValue(true);
      let zones = {};
      let state: object | null = null;
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(((key as string) === 'push-device-zones' ? { zones } : state) as never),
      );
      mocks.systemMetadata.set.mockImplementation((_key, value) => {
        state = value;
        return Promise.resolve();
      });
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.user.getMetadata.mockResolvedValue(preferences({ pushTime: '08:30', pushTimeZone: 'Europe/Berlin' }));
      const getByUser = vi.fn().mockResolvedValue([{ id: phone }, { id: other }]);
      Object.assign(sut, { pushDevices: { getByUser } });
      mocks.memory.getOnThisDayItems.mockResolvedValue([
        { id: 'best', localDateTime: new Date('2025-12-10T12:00:00.000Z'), city: null, yearCount: 1 },
      ]);

      await sut.announceOnThisDay(new Date('2026-12-10T07:30:20.000Z'));
      zones = { [phone]: 'America/Phoenix' };
      await sut.announceOnThisDay(NOW);
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);

      await sut.announceOnThisDay(new Date('2026-12-11T07:30:20.000Z'));
      // no one's time: the phones are not read
      getByUser.mockClear();
      await sut.announceOnThisDay(new Date('2026-12-11T12:00:20.000Z'));
      expect(getByUser).not.toHaveBeenCalled();
      await sut.announceOnThisDay(new Date('2026-12-11T15:30:20.000Z'));
      expect(
        mocks.event.emit.mock.calls.slice(1).map(([, notice]) => (notice as { deviceIds?: string[] }).deviceIds),
      ).toEqual([[other], [phone]]);
    });

    it('sends one a day, even when the time is moved later after it went out', async () => {
      const [userId] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.database.holdsLock.mockResolvedValue(true);
      rememberThrough();
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      let pushTime = '08:30';
      mocks.user.getMetadata.mockImplementation(() =>
        Promise.resolve(preferences({ pushTime, pushTimeZone: 'America/Phoenix' })),
      );
      mocks.memory.getOnThisDayItems.mockResolvedValue([
        { id: 'best', localDateTime: new Date('2025-12-10T12:00:00.000Z'), city: null, yearCount: 1 },
      ]);

      await sut.announceOnThisDay(NOW);
      pushTime = '08:31';
      await sut.announceOnThisDay(new Date(NOW.getTime() + 60_000));

      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
    });

    it('tries again at the next check when the photos could not be read, and never queues a day twice', async () => {
      const [failingId, unsureId, userId] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.database.holdsLock.mockResolvedValue(true);
      rememberThrough();
      mocks.user.getList.mockResolvedValue([{ id: failingId }, { id: unsureId }, { id: userId }] as never);
      mocks.user.getMetadata.mockResolvedValue(preferences({ pushTime: '08:30', pushTimeZone: 'America/Phoenix' }));
      const photos = [{ id: 'best', localDateTime: new Date('2025-12-10T12:00:00.000Z'), city: null, yearCount: 1 }];
      mocks.memory.getOnThisDayItems.mockImplementation((id) =>
        Promise.resolve(photos).then((items) => {
          if (id === failingId && mocks.memory.getOnThisDayItems.mock.calls.length === 1) {
            throw new Error('database busy');
          }
          return items;
        }),
      );
      // queueing reports an error, though the job may have been written
      mocks.event.emit.mockImplementationOnce(() => Promise.reject(new Error('connection lost')));

      await sut.announceOnThisDay(NOW);
      await sut.announceOnThisDay(new Date(NOW.getTime() + 60_000));

      const sentTo = mocks.event.emit.mock.calls.map(([, event]) => (event as { userIds: string[] }).userIds[0]);
      // the unsure one is not queued again; the one whose photos failed is tried again and sent
      expect(sentTo).toEqual([unsureId, userId, failingId]);
      // each person's day is saved before their push is queued, and kept
      expect(mocks.systemMetadata.setEntry).toHaveBeenCalledWith('on-this-day-push', 'sent', unsureId, '2026-12-10');
      expect(mocks.systemMetadata.setEntry).not.toHaveBeenCalledWith('on-this-day-push', 'sent', unsureId, null);
    });

    it('still sends after a restart at the chosen minute, and one failure costs nobody else theirs', async () => {
      const [failingId, userId] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      // a server that stopped two minutes ago and has just started
      rememberThrough(new Date(NOW.getTime() - 120_000));
      mocks.user.getList.mockResolvedValue([{ id: failingId }, { id: userId }] as never);
      mocks.user.getMetadata.mockResolvedValue(preferences({ pushTime: '08:30', pushTimeZone: 'America/Phoenix' }));
      mocks.memory.getOnThisDayItems.mockImplementation((id) =>
        id === failingId
          ? Promise.reject(new Error('boom'))
          : Promise.resolve([
              { id: 'best', localDateTime: new Date('2025-12-10T12:00:00.000Z'), city: null, yearCount: 1 },
            ]),
      );

      await sut.announceOnThisDay(new Date(NOW.getTime() + 40_000));
      // the same minute again, as a second worker would: nothing more
      await sut.announceOnThisDay(new Date(NOW.getTime() + 40_000));

      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          userIds: [userId],
          title: 'On this day, 1 year ago',
          body: '1 photo',
          systemTemplate: { version: 1, key: 'memories-on-this-day-one-unnamed-photo', args: {} },
        }),
      );
    });

    it('trusts no time ahead of now, and runs one check at a time', async () => {
      const [userId] = newUuids();
      mocks.database.tryLock.mockResolvedValue(true);
      mocks.database.holdsLock.mockResolvedValue(true);
      // written while the clock ran a day fast
      rememberThrough(new Date(NOW.getTime() + 86_400_000));
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.user.getMetadata.mockResolvedValue(preferences({ pushTime: '08:30', pushTimeZone: 'America/Phoenix' }));
      let release = () => {};
      mocks.memory.getOnThisDayItems.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve([
                { id: 'best', localDateTime: new Date('2025-12-10T12:00:00.000Z'), city: 'Banff', yearCount: 3 },
              ]);
          }),
      );

      const slow = sut.announceOnThisDay(NOW);
      await vi.waitFor(() => expect(mocks.memory.getOnThisDayItems).toHaveBeenCalled());
      // the next tick comes while the first is still sending
      await sut.announceOnThisDay(NOW);
      release();
      await slow;

      expect(mocks.memory.getOnThisDayItems).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
    });

    it('leaves the sending to the worker that holds the lock', async () => {
      mocks.database.tryLock.mockResolvedValue(false);
      await sut.announceOnThisDay(NOW);
      expect(mocks.user.getList).not.toHaveBeenCalled();
    });
  });

  describe('onMemoriesCreate weekly recap (FL-970)', () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const week = '2026-11-02';
    /** `perDay` items an hour apart on each of these November 2026 days, in the order the query ranks them */
    const taken = (days: number[], perDay: number) =>
      days.flatMap((day) =>
        Array.from({ length: perDay }, (_, index) => ({
          id: `${day}-${index}`,
          localDateTime: new Date(Date.UTC(2026, 10, day, index)),
          score: 0.9,
        })),
      );
    const recaps = () =>
      mocks.memory.create.mock.calls.filter(([memory]) => !!(memory.data as { recap?: unknown }).recap);
    const pushes = () => mocks.event.emit.mock.calls.filter(([name]) => name === 'PushNotify');

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      // a Wednesday: the last week that has ended everywhere is Monday 2 to Sunday 8 November
      vi.setSystemTime(new Date('2026-11-11T12:00:00.000Z'));
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.systemMetadata.get.mockResolvedValue({
        lastOnThisDayDate: '2999-01-01T00:00:00.000Z',
        lastYearInReviewYear: 9999,
        lastPersonRecapYear: 9999,
      });
      mocks.asset.getEventStoryCandidates.mockResolvedValue([]);
      mocks.memory.getPetStoryCandidates.mockResolvedValue([]);
      mocks.memory.hasWeeklyRecap.mockResolvedValue(false);
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.memory.create.mockResolvedValue(undefined as never);
      // one busy Saturday and a few from Tuesday
      mocks.memory.getWeeklyRecapCandidates.mockResolvedValue([...taken([7], 20), ...taken([3], 4)]);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('saves the finished week as an event story with the recap marker, and sends no push by default', async () => {
      await sut.onMemoriesCreate();

      expect(mocks.memory.getWeeklyRecapCandidates).toHaveBeenCalledWith(
        userId,
        new Date('2026-11-02T00:00:00.000Z'),
        new Date('2026-11-08T23:59:59.999Z'),
        // as a locked session sees the timeline: the Locked rules and sensitive items are left out
        {
          hiddenContent: expect.objectContaining({ userId, includeNsfw: true, tagIds: [], personIds: [], petIds: [] }),
        },
      );
      expect(recaps()).toHaveLength(1);
      const [memory, assetIds] = recaps()[0];
      expect(memory).toEqual({
        ownerId: userId,
        type: MemoryType.EventStory,
        data: {
          kind: 'event_story',
          year: 2026,
          startDate: week,
          endDate: '2026-11-08',
          dayCount: 7,
          assetCount: 24,
          title: 'Your week: Nov 2–8',
          recap: { week, generatedBy: 'template' },
        },
        memoryAt: '2026-11-08T23:59:59.999Z',
        showAt: '2026-11-08T23:59:59.999Z',
      });
      // the busy day gives its eight best, the other day all four
      expect([...assetIds]).toEqual([...taken([7], 8), ...taken([3], 4)].map(({ id }) => id));
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.MemoriesState,
        expect.objectContaining({ lastWeeklyRecapWeek: week }),
      );
      expect(pushes()).toEqual([]);
    });

    it('titles a week that crosses a month with both months', async () => {
      vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));

      await sut.onMemoriesCreate();

      expect(recaps()[0][0].data).toMatchObject({ title: 'Your week: Nov 30 – Dec 6', recap: { week: '2026-11-30' } });
    });

    it('makes a week once', async () => {
      mocks.memory.hasWeeklyRecap.mockResolvedValue(true);
      await sut.onMemoriesCreate();
      expect(mocks.memory.hasWeeklyRecap).toHaveBeenCalledWith(userId, week);
      expect(recaps()).toEqual([]);

      // and once the week is recorded as done, it is not looked at again (a deleted recap stays deleted)
      mocks.memory.hasWeeklyRecap.mockClear();
      mocks.systemMetadata.get.mockResolvedValue({
        lastOnThisDayDate: '2999-01-01T00:00:00.000Z',
        lastYearInReviewYear: 9999,
        lastPersonRecapYear: 9999,
        lastWeeklyRecapWeek: week,
      });
      await sut.onMemoriesCreate();
      expect(mocks.memory.hasWeeklyRecap).not.toHaveBeenCalled();
      expect(recaps()).toEqual([]);
    });

    it('waits a day into the new week, so Sunday has ended everywhere', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00.000Z'));
      mocks.systemMetadata.get.mockResolvedValue({
        lastOnThisDayDate: '2999-01-01T00:00:00.000Z',
        lastYearInReviewYear: 9999,
        lastPersonRecapYear: 9999,
        lastWeeklyRecapWeek: '2026-10-26',
      });

      await sut.onMemoriesCreate();

      expect(mocks.memory.getWeeklyRecapCandidates).not.toHaveBeenCalled();
    });

    it('skips a week with fewer than 20 new photos, or with too few moments to pick', async () => {
      mocks.memory.getWeeklyRecapCandidates.mockResolvedValue(taken([3, 4, 5, 6, 7], 3).slice(0, 19));
      await sut.onMemoriesCreate();
      expect(recaps()).toEqual([]);

      // twenty frames of one second are one moment
      const burst = taken([7], 20).map((item) => ({ ...item, localDateTime: new Date('2026-11-07T10:00:00.000Z') }));
      mocks.memory.getWeeklyRecapCandidates.mockResolvedValue(burst);
      await sut.onMemoriesCreate();
      expect(recaps()).toEqual([]);
    });

    it('keeps at most 30 items', async () => {
      mocks.memory.getWeeklyRecapCandidates.mockResolvedValue(taken([2, 3, 4, 5, 6, 7, 8], 10));
      await sut.onMemoriesCreate();
      expect(recaps()[0][1].size).toBe(30);
    });

    it('makes none for an owner who asked for fewer event stories', async () => {
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Type, value: MemoryType.EventStory },
      ] as never);
      await sut.onMemoriesCreate();
      expect(recaps()).toEqual([]);
    });

    it('sends one push, of the Memories type, to an owner who turned it on', async () => {
      mocks.user.getMetadata.mockResolvedValue([
        { key: 'preferences', value: { memories: { weeklyRecapPush: true } } },
      ] as never);

      await sut.onMemoriesCreate();

      expect(recaps()).toHaveLength(1);
      expect(pushes()).toEqual([
        [
          'PushNotify',
          {
            type: PushEventType.Memories,
            userIds: [userId],
            title: 'Memories',
            body: 'Your week in photos is ready',
            systemTemplate: { version: 1, key: 'memories-weekly-recap', args: {} },
            data: { count: 1 },
            assetIds: ['7-0', '7-1', '7-2', '7-3', '7-4'],
            dedupeKey: `memories-weekly-recap/${userId}/${week}`,
          },
        ],
      ]);
    });

    it('serves the marker as `recap` and keeps it out of `data`', async () => {
      const memory = MemoryFactory.create({
        ownerId: userId,
        type: MemoryType.EventStory,
        data: { kind: 'event_story', title: 'Your week: Nov 2–8', recap: { week, generatedBy: 'template' } } as never,
      });
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.map.getLandmarkIcons.mockReturnValue(new Map());

      const response = await sut.get(factory.auth({ user: { id: userId } }), memory.id);

      expect(response.recap).toEqual({ week, generatedBy: 'template' });
      expect(response.data).toEqual({ kind: 'event_story', title: 'Your week: Nov 2–8' });
    });
  });

  describe('fetching a single memory', () => {
    it('rejects requests lacking owner permission', async () => {
      await expect(sut.get(factory.auth(), 'missing-memory')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects when permitted memory record does not exist', async () => {
      const targetId = newUuid();
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([targetId]));
      mocks.memory.get.mockResolvedValue(undefined);

      await expect(sut.get(factory.auth(), targetId)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('returns the requested memory after verifying ownership', async () => {
      const ownerId = newUuid();
      const record = MemoryFactory.create({ ownerId });
      mocks.memory.get.mockResolvedValue(getForMemory(record));
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));

      const response = await sut.get(factory.auth({ user: { id: ownerId } }), record.id);

      expect(response).toMatchObject({ id: record.id });
      expect(mocks.memory.get).toHaveBeenCalledWith(record.id);
      expect(mocks.access.memory.checkOwnerAccess).toHaveBeenCalledWith(
        record.ownerId,
        new Set([record.id]),
        undefined,
        undefined,
      );
    });

    it('should hide private NSFW memory assets when requested', async () => {
      const ownerId = newUuid();
      const record = MemoryFactory.create({ ownerId });
      mocks.memory.get.mockResolvedValue(getForMemory(record));
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));

      const response = await sut.get({ ...factory.auth({ user: { id: ownerId } }), hideNsfwAssets: true }, record.id);

      expect(response).toMatchObject({ id: record.id });
      expect(mocks.memory.get).toHaveBeenCalledWith(record.id, {
        excludeNsfw: true,
        excludePersonIds: [],
        excludePetIds: [],
      });
      expect(mocks.access.memory.checkOwnerAccess).toHaveBeenCalledWith(
        record.ownerId,
        new Set([record.id]),
        true,
        undefined,
      );
    });
  });

  describe('creating memories', () => {
    it('omits asset IDs the caller does not own', async () => {
      const [unownedAssetId, ownerId] = newUuids();
      const draft = MemoryFactory.create({ ownerId });
      const mapped = getForMemory(draft);
      const memRepo = mocks.memory;
      memRepo.create.mockResolvedValue(mapped);
      memRepo.get.mockResolvedValue(mapped);

      const created = await sut.create(factory.auth({ user: { id: ownerId } }), {
        type: draft.type,
        data: draft.data as OnThisDayData,
        memoryAt: draft.memoryAt,
        isSaved: draft.isSaved,
        assetIds: [unownedAssetId],
      });

      expect(created).toMatchObject({ assets: [] });
      const expectedPayload = {
        type: draft.type,
        data: draft.data,
        ownerId: draft.ownerId,
        memoryAt: draft.memoryAt,
        isSaved: draft.isSaved,
      };
      expect(memRepo.create).toHaveBeenCalledWith(expectedPayload, new Set<string>());
    });

    it('persists a memory together with permitted assets', async () => {
      const [ownedAssetId, ownerId] = newUuids();
      const ownedAsset = AssetFactory.create({ id: ownedAssetId, ownerId });
      const draft = MemoryFactory.from().asset(ownedAsset).build();
      const mapped = getForMemory(draft);
      const memRepo = mocks.memory;

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([ownedAsset.id]));
      memRepo.create.mockResolvedValue(mapped);
      memRepo.get.mockResolvedValue(mapped);

      const created = await sut.create(factory.auth({ user: { id: ownerId } }), {
        type: draft.type,
        data: draft.data as OnThisDayData,
        assetIds: draft.assets.map(({ id }) => id),
        memoryAt: draft.memoryAt,
      });

      expect(created).toBeDefined();
      expect(memRepo.create).toHaveBeenCalledWith(expect.objectContaining({ ownerId }), new Set([ownedAssetId]));
    });

    it('persists a memory when no asset IDs are provided', async () => {
      const draft = MemoryFactory.create();
      const mapped = getForMemory(draft);
      const memRepo = mocks.memory;
      memRepo.create.mockResolvedValue(mapped);
      memRepo.get.mockResolvedValue(mapped);

      const created = await sut.create(factory.auth(), {
        type: draft.type,
        data: draft.data as OnThisDayData,
        memoryAt: draft.memoryAt,
      });

      expect(created).toBeDefined();
    });
  });

  describe('updating memories', () => {
    it('rejects update when ownership check fails', async () => {
      const memRepo = mocks.memory;
      const call = sut.update(factory.auth(), 'missing-memory', { isSaved: true });
      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      expect(memRepo.update).not.toHaveBeenCalled();
    });

    it('applies field changes for an owned memory', async () => {
      const record = MemoryFactory.create();
      const mapped = getForMemory(record);
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
      memRepo.get.mockResolvedValue(mapped);
      memRepo.update.mockResolvedValue(mapped);

      const updated = await sut.update(factory.auth(), record.id, { isSaved: true });

      expect(updated).toBeDefined();
      expect(memRepo.update).toHaveBeenCalledWith(record.id, expect.objectContaining({ isSaved: true }));
    });

    it('should hide private NSFW assets from updated memory responses when requested', async () => {
      const record = MemoryFactory.create();
      const mapped = getForMemory(record);
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
      memRepo.get.mockResolvedValue(mapped);
      memRepo.update.mockResolvedValue(mapped);

      const updated = await sut.update({ ...factory.auth(), hideNsfwAssets: true }, record.id, { isSaved: true });

      expect(updated).toBeDefined();
      expect(memRepo.update).toHaveBeenCalledWith(record.id, expect.objectContaining({ isSaved: true }), {
        excludeNsfw: true,
        excludePersonIds: [],
        excludePetIds: [],
      });
    });
  });

  describe('removing memories', () => {
    it('rejects deletion when ownership check fails', async () => {
      const memRepo = mocks.memory;
      const call = sut.remove(factory.auth(), newUuid());
      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      expect(memRepo.delete).not.toHaveBeenCalled();
    });

    it('deletes an owned memory by ID', async () => {
      const targetId = newUuid();
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([targetId]));
      memRepo.delete.mockResolvedValue();

      await expect(sut.remove(factory.auth(), targetId)).resolves.toBeUndefined();
      expect(memRepo.delete).toHaveBeenCalledWith(targetId);
    });

    it('removes the private archives of its exports with the memory', async () => {
      const auth = factory.auth();
      const targetId = newUuid();
      const finishedRunId = newUuid();
      const activeRunId = newUuid();
      const memRepo = mocks.memory;

      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([targetId]));
      memRepo.searchExports.mockResolvedValue([
        { id: finishedRunId, ownerId: auth.user.id, path: `/data/exports/${finishedRunId}.zip` },
        { id: activeRunId, ownerId: auth.user.id, path: null },
      ] as any);
      memRepo.delete.mockResolvedValue();

      await sut.remove(auth, targetId);

      expect(memRepo.searchExports).toHaveBeenCalledWith(auth.user.id, { memoryId: targetId });
      expect(mocks.storage.unlink).toHaveBeenCalledWith(`/data/exports/${finishedRunId}.zip`);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringContaining(`${activeRunId}.zip.partial`));
      expect(memRepo.delete).toHaveBeenCalledWith(targetId);
    });
  });

  describe('adding assets to a memory', () => {
    it('rejects when caller lacks permission on the memory', async () => {
      const [targetMemoryId, candidateAssetId] = newUuids();
      const memRepo = mocks.memory;
      const call = sut.addAssets(factory.auth(), targetMemoryId, { ids: [candidateAssetId] });
      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      expect(memRepo.addAssetIds).not.toHaveBeenCalled();
    });

    it('reports no_permission for assets the caller cannot access', async () => {
      const forbiddenAssetId = newUuid();
      const record = MemoryFactory.create();
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
      memRepo.get.mockResolvedValue(getForMemory(record));
      memRepo.getAssetIds.mockResolvedValue(new Set());

      const outcomes = await sut.addAssets(factory.auth(), record.id, { ids: [forbiddenAssetId] });

      expect(outcomes).toEqual([{ error: 'no_permission', id: forbiddenAssetId, success: false }]);
      expect(memRepo.addAssetIds).not.toHaveBeenCalled();
    });

    it('reports duplicate when the asset is already linked to the memory', async () => {
      const existingAsset = AssetFactory.create();
      const record = MemoryFactory.from().asset(existingAsset).build();
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
      memRepo.get.mockResolvedValue(getForMemory(record));
      memRepo.getAssetIds.mockResolvedValue(new Set([existingAsset.id]));

      const outcomes = await sut.addAssets(factory.auth(), record.id, { ids: [existingAsset.id] });

      expect(outcomes).toEqual([{ error: 'duplicate', id: existingAsset.id, success: false }]);
      expect(memRepo.addAssetIds).not.toHaveBeenCalled();
    });

    it('attaches permitted new assets to the memory', async () => {
      const newAssetId = newUuid();
      const record = MemoryFactory.create();
      const mapped = getForMemory(record);
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([newAssetId]));
      memRepo.get.mockResolvedValue(mapped);
      memRepo.update.mockResolvedValue(mapped);
      memRepo.getAssetIds.mockResolvedValue(new Set());
      memRepo.addAssetIds.mockResolvedValue();

      const outcomes = await sut.addAssets(factory.auth(), record.id, { ids: [newAssetId] });

      expect(outcomes).toEqual([{ id: newAssetId, success: true }]);
      expect(memRepo.addAssetIds).toHaveBeenCalledWith(record.id, [newAssetId]);
    });
  });

  describe('removing assets from a memory', () => {
    it('rejects when caller lacks permission on the memory', async () => {
      const memRepo = mocks.memory;
      const call = sut.removeAssets(factory.auth(), 'missing-memory', { ids: ['asset-1'] });
      await expect(call).rejects.toBeInstanceOf(BadRequestException);
      expect(memRepo.removeAssetIds).not.toHaveBeenCalled();
    });

    it('reports not_found for assets absent from the memory', async () => {
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set(['memory-1']));
      memRepo.getAssetIds.mockResolvedValue(new Set());

      const outcomes = await sut.removeAssets(factory.auth(), 'memory-1', { ids: ['absent-asset'] });

      expect(outcomes).toEqual([{ error: 'not_found', id: 'absent-asset', success: false }]);
      expect(memRepo.removeAssetIds).not.toHaveBeenCalled();
    });

    it('detaches existing assets from the memory', async () => {
      const record = MemoryFactory.create();
      const linkedAsset = AssetFactory.create();
      const memRepo = mocks.memory;
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([linkedAsset.id]));
      memRepo.getAssetIds.mockResolvedValue(new Set([linkedAsset.id]));
      memRepo.removeAssetIds.mockResolvedValue();
      memRepo.update.mockResolvedValue(getForMemory(record));

      const outcomes = await sut.removeAssets(factory.auth(), record.id, { ids: [linkedAsset.id] });

      expect(outcomes).toEqual([{ id: linkedAsset.id, success: true }]);
      expect(memRepo.removeAssetIds).toHaveBeenCalledWith(record.id, [linkedAsset.id]);
    });
  });

  // ---------------------------------------------------------------------------------------
  // Private highlight export (FL-62)
  // ---------------------------------------------------------------------------------------

  const exportRun = (overrides: Record<string, unknown> = {}) => ({
    id: newUuid(),
    ownerId: newUuid(),
    memoryId: newUuid(),
    title: '2026',
    format: MemoryExportFormat.Archive,
    status: MemoryExportStatus.Pending,
    assetIds: [] as string[],
    assetCount: 0,
    processedAssets: 0,
    path: null,
    sizeInBytes: null,
    error: null,
    cancelRequestedAt: null,
    startedAt: null,
    finishedAt: null,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });

  describe('createExport', () => {
    it('should refuse a memory with no assets', async () => {
      const userId = newUuid();
      const memory = MemoryFactory.create({ ownerId: userId });

      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));

      await expect(sut.createExport(factory.auth({ user: { id: userId } }), memory.id, {})).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('should recheck the download permission and queue a durable job', async () => {
      const userId = newUuid();
      const asset = AssetFactory.create({ ownerId: userId });
      const memory = MemoryFactory.from({ ownerId: userId }).asset(asset).build();
      const run = exportRun({ ownerId: userId, memoryId: memory.id, assetIds: [asset.id], assetCount: 1 });

      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.memory.searchExports.mockResolvedValue([]);
      mocks.memory.createExport.mockResolvedValue(run as never);

      await expect(sut.createExport(factory.auth({ user: { id: userId } }), memory.id, {})).resolves.toMatchObject({
        id: run.id,
        status: MemoryExportStatus.Pending,
        isDownloadable: false,
      });

      // the asset access check is what stops a memory read standing in for a download right
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.MemoryExport, data: { id: run.id } });
    });

    it('should return the export already in flight instead of starting a second one', async () => {
      const userId = newUuid();
      const asset = AssetFactory.create({ ownerId: userId });
      const memory = MemoryFactory.from({ ownerId: userId }).asset(asset).build();
      const running = exportRun({ ownerId: userId, memoryId: memory.id, status: MemoryExportStatus.Running });

      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.memory.searchExports.mockResolvedValue([running] as never);

      await expect(sut.createExport(factory.auth({ user: { id: userId } }), memory.id, {})).resolves.toMatchObject({
        id: running.id,
      });

      expect(mocks.memory.createExport).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('highlight exports (FL-194)', () => {
    it("renders a highlight of the memory's items in the owner's order and under the owner's title", async () => {
      const userId = newUuid();
      const [first, second] = [AssetFactory.create({ ownerId: userId }), AssetFactory.create({ ownerId: userId })];
      const memory = MemoryFactory.from({ ownerId: userId }).asset(first).asset(second).build();
      const run = exportRun({ ownerId: userId, memoryId: memory.id, format: MemoryExportFormat.Highlight });

      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([first.id, second.id]));
      mocks.memory.getCurations.mockResolvedValue(
        new Map([
          [memory.id, { memoryId: memory.id, hiddenAt: null, title: 'Summer', assetOrder: [second.id] }],
        ]) as never,
      );
      highlights.create.mockResolvedValue(run);

      const options = { lengthSeconds: 30 };
      await expect(
        sut.createExport(factory.auth({ user: { id: userId } }), memory.id, {
          format: MemoryExportFormat.Highlight,
          highlight: options,
        }),
      ).resolves.toMatchObject({ id: run.id, format: MemoryExportFormat.Highlight });

      const [, target, passed] = highlights.create.mock.calls[0];
      expect(target.title).toBe('Summer');
      expect(target.assets.map((asset: { id: string }) => asset.id)).toEqual([second.id, first.id]);
      expect(passed).toBe(options);
      // the download right is rechecked as for an archive, and no archive job is queued
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('lets a highlight and an archive of the same memory run side by side, one of each', async () => {
      const userId = newUuid();
      const asset = AssetFactory.create({ ownerId: userId });
      const memory = MemoryFactory.from({ ownerId: userId }).asset(asset).build();
      const archive = exportRun({ ownerId: userId, memoryId: memory.id, status: MemoryExportStatus.Running });
      const highlight = exportRun({
        ownerId: userId,
        memoryId: memory.id,
        format: MemoryExportFormat.Highlight,
        status: MemoryExportStatus.Running,
      });

      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.memory.searchExports.mockResolvedValue([archive] as never);
      highlights.create.mockResolvedValue(highlight);

      const auth = factory.auth({ user: { id: userId } });
      await sut.createExport(auth, memory.id, { format: MemoryExportFormat.Highlight });
      expect(highlights.create).toHaveBeenCalledTimes(1);

      mocks.memory.searchExports.mockResolvedValue([archive, highlight] as never);
      await expect(sut.createExport(auth, memory.id, { format: MemoryExportFormat.Highlight })).resolves.toMatchObject({
        id: highlight.id,
      });
      expect(highlights.create).toHaveBeenCalledTimes(1);
    });

    it('routes reads, cancel, delete, download and save of a highlight to its render', async () => {
      const auth = factory.auth();
      const run = exportRun({ ownerId: auth.user.id, format: MemoryExportFormat.Highlight });
      mocks.memory.getExport.mockResolvedValue(run as never);
      highlights.cancel.mockResolvedValue(run);
      highlights.saveToLibrary.mockResolvedValue(run);

      await sut.getExport(auth, run.id);
      expect(highlights.refresh).toHaveBeenCalledWith(run);
      await sut.cancelExport(auth, run.id);
      expect(highlights.cancel).toHaveBeenCalledWith(auth, run);
      await sut.downloadExport(auth, run.id);
      expect(highlights.download).toHaveBeenCalledWith(auth, run);
      await sut.saveExportToLibrary(auth, run.id);
      expect(highlights.saveToLibrary).toHaveBeenCalledWith(auth, run);
      await sut.deleteExport(auth, run.id);
      expect(highlights.remove).toHaveBeenCalledWith(auth, run);
    });

    it('saves only a highlight to the library, and only the caller’s own', async () => {
      const auth = factory.auth();
      mocks.memory.getExport.mockResolvedValue(exportRun({ ownerId: auth.user.id }) as never);
      await expect(sut.saveExportToLibrary(auth, newUuid())).rejects.toBeInstanceOf(BadRequestException);

      mocks.memory.getExport.mockResolvedValue(undefined as never);
      await expect(sut.saveExportToLibrary(auth, newUuid())).rejects.toBeInstanceOf(BadRequestException);
      expect(highlights.saveToLibrary).not.toHaveBeenCalled();
    });

    it("removes a memory's highlights with it, and those of memories the cleanup deletes", async () => {
      const auth = factory.auth();
      const memoryId = newUuid();
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memoryId]));
      mocks.memory.searchExports.mockResolvedValue([
        exportRun({ ownerId: auth.user.id, memoryId, format: MemoryExportFormat.Highlight }),
      ] as never);
      mocks.memory.delete.mockResolvedValue();

      await sut.remove(auth, memoryId);
      expect(highlights.removeForMemory).toHaveBeenCalledWith(auth.user.id, memoryId);
      expect(mocks.memory.delete).toHaveBeenCalledWith(memoryId);

      mocks.memory.cleanup.mockResolvedValue([]);
      mocks.memory.getReclaimableExports.mockResolvedValue([]);
      await sut.onMemoriesCleanup();
      expect(highlights.removeForExpiredMemories).toHaveBeenCalled();
      expect(highlights.removeForExpiredMemories.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.memory.cleanup.mock.invocationCallOrder[0],
      );
    });

    it('delegates highlight deletion without unlinking its saved library result', async () => {
      const auth = factory.auth();
      const memoryId = newUuid();
      const savedPath = '/data/library/saved-highlight.mp4';
      const archivePath = '/data/exports/archive.zip';
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memoryId]));
      mocks.memory.delete.mockResolvedValue();
      mocks.memory.searchExports.mockResolvedValue([
        exportRun({ ownerId: auth.user.id, memoryId, format: MemoryExportFormat.Highlight, path: savedPath }),
        exportRun({ ownerId: auth.user.id, memoryId, path: archivePath }),
      ] as never);

      await sut.remove(auth, memoryId);

      expect(mocks.storage.unlink).not.toHaveBeenCalledWith(savedPath);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(archivePath);
      expect(highlights.removeForMemory).toHaveBeenCalledExactlyOnceWith(auth.user.id, memoryId);
      expect(highlights.removeForMemory.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.memory.delete.mock.invocationCallOrder[0],
      );
    });
  });

  describe('getExport', () => {
    it('should read an export scoped to the caller', async () => {
      const userId = newUuid();
      const run = exportRun({ ownerId: userId });

      mocks.memory.getExport.mockResolvedValue(run as never);

      await expect(sut.getExport(factory.auth({ user: { id: userId } }), run.id)).resolves.toMatchObject({
        id: run.id,
      });
      // owner scoping is the query, not a post-filter: another user simply gets nothing back
      expect(mocks.memory.getExport).toHaveBeenCalledWith(run.id, userId);
    });

    it("should not find another user's export", async () => {
      mocks.memory.getExport.mockResolvedValue(void 0);

      await expect(sut.getExport(factory.auth(), newUuid())).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('cancelExport', () => {
    it('should finish a queued export immediately', async () => {
      const userId = newUuid();
      const run = exportRun({ ownerId: userId, status: MemoryExportStatus.Pending });

      mocks.memory.getExport.mockResolvedValue(run as never);
      mocks.memory.requestExportCancel.mockResolvedValue({ ...run, cancelRequestedAt: new Date() } as never);
      mocks.memory.updateExport.mockResolvedValue({
        ...run,
        status: MemoryExportStatus.Cancelled,
        finishedAt: new Date(),
      } as never);

      await expect(sut.cancelExport(factory.auth({ user: { id: userId } }), run.id)).resolves.toMatchObject({
        status: MemoryExportStatus.Cancelled,
      });
    });

    it('should mark a running export as cancelling and leave the worker to finish it', async () => {
      const userId = newUuid();
      const run = exportRun({ ownerId: userId, status: MemoryExportStatus.Running });

      mocks.memory.getExport.mockResolvedValue(run as never);
      mocks.memory.requestExportCancel.mockResolvedValue({ ...run, cancelRequestedAt: new Date() } as never);
      mocks.memory.updateExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Cancelling } as never);

      await expect(sut.cancelExport(factory.auth({ user: { id: userId } }), run.id)).resolves.toMatchObject({
        status: MemoryExportStatus.Cancelling,
      });
      expect(mocks.memory.updateExport).toHaveBeenCalledWith(run.id, { status: MemoryExportStatus.Cancelling });
    });

    it('should leave a finished export alone', async () => {
      const userId = newUuid();
      const run = exportRun({ ownerId: userId, status: MemoryExportStatus.Ready, path: '/data/exports/a.zip' });

      mocks.memory.getExport.mockResolvedValue(run as never);

      await expect(sut.cancelExport(factory.auth({ user: { id: userId } }), run.id)).resolves.toMatchObject({
        status: MemoryExportStatus.Ready,
      });
      expect(mocks.memory.requestExportCancel).not.toHaveBeenCalled();
    });
  });

  describe('exports holding hidden items (FL-195 follow-up)', () => {
    it('hides an export from a session that may not see one of its items, as they stand now', async () => {
      const userId = newUuid();
      const [shown, hidden] = newUuids();
      const auth = factory.auth({ user: { id: userId } });
      const open = exportRun({ ownerId: userId, assetIds: [shown] });
      const withLocked = exportRun({
        ownerId: userId,
        assetIds: [shown, hidden],
        status: MemoryExportStatus.Ready,
        path: '/data/exports/a.zip',
        expiresAt: new Date(Date.now() + 60_000),
      });
      mocks.memory.searchExports.mockResolvedValue([open, withLocked] as never);
      mocks.memory.getExport.mockResolvedValue(withLocked as never);
      mocks.memory.getHiddenItemIds.mockResolvedValue(new Set([hidden]));

      await expect(sut.getExports(auth)).resolves.toEqual([expect.objectContaining({ id: open.id })]);
      await expect(sut.downloadExport(auth, withLocked.id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.deleteExport(auth, withLocked.id)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.memory.getHiddenItemIds).toHaveBeenCalledWith(expect.arrayContaining([shown, hidden]), {});
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();

      // the owner's unlocked session sees it
      mocks.memory.getHiddenItemIds.mockResolvedValue(new Set());
      const elevated = { ...auth, session: { id: 'session', hasElevatedPermission: true } } as typeof auth;
      await expect(sut.getExports(elevated)).resolves.toHaveLength(2);
      expect(mocks.memory.getHiddenItemIds).toHaveBeenLastCalledWith(expect.any(Array), {
        revealLockedOwnerId: userId,
      });
    });
  });

  describe('downloadExport', () => {
    it('should refuse an export that is not ready', async () => {
      const userId = newUuid();
      mocks.memory.getExport.mockResolvedValue(
        exportRun({ ownerId: userId, status: MemoryExportStatus.Running }) as never,
      );

      await expect(sut.downloadExport(factory.auth({ user: { id: userId } }), newUuid())).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should refuse an expired export rather than serving it late', async () => {
      const userId = newUuid();
      mocks.memory.getExport.mockResolvedValue(
        exportRun({
          ownerId: userId,
          status: MemoryExportStatus.Ready,
          path: '/data/exports/a.zip',
          expiresAt: new Date(Date.now() - 1000),
        }) as never,
      );

      await expect(sut.downloadExport(factory.auth({ user: { id: userId } }), newUuid())).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
    });

    it('should stream a ready export', async () => {
      const userId = newUuid();
      mocks.memory.getExport.mockResolvedValue(
        exportRun({
          ownerId: userId,
          status: MemoryExportStatus.Ready,
          path: '/data/exports/a.zip',
          expiresAt: new Date(Date.now() + 60_000),
          title: 'Lisbon, Portugal',
        }) as never,
      );
      mocks.storage.createReadStream.mockResolvedValue({ stream: new PassThrough(), length: 10 });

      await expect(sut.downloadExport(factory.auth({ user: { id: userId } }), newUuid())).resolves.toMatchObject({
        disposition: expect.stringContaining('Lisbon'),
      });
      expect(mocks.storage.createReadStream).toHaveBeenCalledWith('/data/exports/a.zip', 'application/zip');
    });
  });

  describe('handleMemoryExport', () => {
    beforeEach(() => {
      // The run row is the worker's only record of progress; every path writes to it.
      mocks.memory.updateExport.mockResolvedValue(void 0);
    });

    const givenZip = () => {
      const stream = new PassThrough();
      const addFile = vitest.fn();
      mocks.storage.createZipStream.mockReturnValue({
        stream,
        addFile,
        finalize: vitest.fn().mockImplementation(() => Promise.resolve(stream.end())),
      } as never);
      mocks.storage.createWriteStream.mockReturnValue(new PassThrough());
      return { addFile, stream };
    };

    it('should skip a run it cannot claim', async () => {
      mocks.memory.claimExport.mockResolvedValue(void 0);

      await expect(sut.handleMemoryExport({ id: newUuid() })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.storage.createZipStream).not.toHaveBeenCalled();
    });

    it('should cancel without writing when the owner asked before the worker started', async () => {
      const run = exportRun({ status: MemoryExportStatus.Running, cancelRequestedAt: new Date() });
      mocks.memory.claimExport.mockResolvedValue(run as never);

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.storage.createZipStream).not.toHaveBeenCalled();
      expect(mocks.memory.updateExport).toHaveBeenCalledWith(
        run.id,
        expect.objectContaining({ status: MemoryExportStatus.Cancelled }),
      );
    });

    it("should never write another user's asset into the archive", async () => {
      const ownerId = newUuid();
      const mine = AssetFactory.create({ ownerId });
      const theirs = AssetFactory.create({ ownerId: newUuid() });
      const run = exportRun({ ownerId, assetIds: [mine.id, theirs.id], assetCount: 2 });

      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.memory.getExportForJob.mockResolvedValue({ ...run, cancelRequestedAt: null } as never);
      mocks.asset.getByIds.mockResolvedValue([mine, theirs] as never);
      mocks.storage.stat.mockResolvedValue({ size: 42 } as never);
      const { addFile } = givenZip();

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Success);

      expect(addFile).toHaveBeenCalledTimes(1);
      expect(addFile).toHaveBeenCalledWith(mine.originalPath, expect.any(String));
      expect(mocks.memory.updateExport).toHaveBeenCalledWith(
        run.id,
        expect.objectContaining({ status: MemoryExportStatus.Ready, sizeInBytes: 42 }),
      );
    });

    it("writes another member's item of a shared space's memory while the owner can open it (FL-829)", async () => {
      const ownerId = newUuid();
      const [theirs, left] = [AssetFactory.create({ ownerId: newUuid() }), AssetFactory.create({ ownerId: newUuid() })];
      const run = exportRun({ ownerId, assetIds: [theirs.id, left.id], assetCount: 2 });
      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.memory.getExportForJob.mockResolvedValue({ ...run, cancelRequestedAt: null } as never);
      mocks.asset.getByIds.mockResolvedValue([theirs, left] as never);
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set([theirs.id]));
      mocks.storage.stat.mockResolvedValue({ size: 42 } as never);
      const { addFile } = givenZip();

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.access.asset.checkAlbumAccess).toHaveBeenCalledWith(ownerId, new Set([theirs.id, left.id]));
      expect(addFile).toHaveBeenCalledExactlyOnceWith(theirs.originalPath, expect.any(String));
    });

    it("writes the owner's revealed Locked items too: only a session that saw them could ask (FL-195)", async () => {
      const ownerId = newUuid();
      const locked = { ...AssetFactory.create({ ownerId }), isLocked: true };
      const run = exportRun({ ownerId, assetIds: [locked.id], assetCount: 1 });

      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.memory.getExportForJob.mockResolvedValue({ ...run, cancelRequestedAt: null } as never);
      mocks.asset.getByIds.mockResolvedValue([locked] as never);
      mocks.storage.stat.mockResolvedValue({ size: 1 } as never);
      const { addFile } = givenZip();

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Success);
      expect(addFile).toHaveBeenCalledWith(locked.originalPath, expect.any(String));
    });

    it('keeps every emitted filename unique when originals already contain generated suffixes', async () => {
      const ownerId = newUuid();
      const assets = ['photo.jpg', 'photo+1.jpg', 'photo.jpg', 'photo+2.jpg', 'photo.jpg'].map((originalFileName) =>
        AssetFactory.create({ ownerId, originalFileName }),
      );
      const run = exportRun({ ownerId, assetIds: assets.map(({ id }) => id), assetCount: assets.length });
      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.memory.getExportForJob.mockResolvedValue({ ...run, cancelRequestedAt: null } as never);
      mocks.asset.getByIds.mockResolvedValue(assets as never);
      mocks.storage.stat.mockResolvedValue({ size: 42 } as never);
      const { addFile } = givenZip();

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Success);
      expect(addFile.mock.calls.map(([, filename]) => filename)).toEqual([
        'photo.jpg',
        'photo+1.jpg',
        'photo+2.jpg',
        'photo+2+1.jpg',
        'photo+3.jpg',
      ]);
    });

    it('should rename the archive into place only once it is complete', async () => {
      const ownerId = newUuid();
      const asset = AssetFactory.create({ ownerId });
      const run = exportRun({ ownerId, assetIds: [asset.id], assetCount: 1 });

      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.memory.getExportForJob.mockResolvedValue({ ...run, cancelRequestedAt: null } as never);
      mocks.asset.getByIds.mockResolvedValue([asset] as never);
      mocks.storage.stat.mockResolvedValue({ size: 1 } as never);
      givenZip();

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Success);

      const [partial, target] = mocks.storage.rename.mock.calls[0];
      expect(partial).toBe(`${target}.partial`);
    });

    it('puts the run back to pending, not failed, while the job waits for the Locked key (FL-721)', async () => {
      const ownerId = newUuid();
      const asset = AssetFactory.create({ ownerId });
      const run = exportRun({ ownerId, assetIds: [asset.id], assetCount: 1 });
      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.asset.getByIds.mockResolvedValue([asset] as never);
      const { addFile, stream } = givenZip();
      addFile.mockImplementation(() => {
        const error = new LockedKeyUnavailableError([ownerId]);
        deferForLockedKey(error);
        throw error;
      });
      const execution = {
        claim: { id: 'job-1', attempt: 1, data: {} },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;

      try {
        await expect(
          queueExecution.run(execution, () => sut.handleMemoryExport({ id: run.id })),
        ).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      } finally {
        clearLockedDeferrals();
      }

      expect(execution.dependencyReason).toBe('locked-key-unavailable');
      // the open archive and its file are closed, not left behind on every deferral
      expect(stream.destroyed).toBe(true);
      expect(mocks.storage.unlink).toHaveBeenCalled();
      expect(mocks.memory.updateExport).toHaveBeenCalledWith(run.id, { status: MemoryExportStatus.Pending });
      expect(mocks.memory.updateExport).not.toHaveBeenCalledWith(
        run.id,
        expect.objectContaining({ status: MemoryExportStatus.Failed }),
      );
    });

    it('should fail the run and remove the partial file when writing throws', async () => {
      const ownerId = newUuid();
      const run = exportRun({ ownerId, assetIds: [newUuid()], assetCount: 1 });

      mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
      mocks.asset.getByIds.mockRejectedValue(new Error('database is gone'));

      await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Failed);
      expect(mocks.storage.unlink).toHaveBeenCalled();
      expect(mocks.memory.updateExport).toHaveBeenCalledWith(
        run.id,
        expect.objectContaining({ status: MemoryExportStatus.Failed, error: 'database is gone' }),
      );
    });

    describe('Locked encryption (FL-721)', () => {
      const ownerId = newUuid();
      let dir: string;
      let owner: ReturnType<typeof generateKeyPair>;

      const sealFile = async (name: string, bytes: Buffer) => {
        const path = join(dir, name);
        await fs.writeFile(`${path}.src`, bytes);
        await encryptFile(`${path}.src`, path, [{ publicKey: owner.publicKey }], {
          assetId: newUuid(),
          kind: 'other',
          originalFileName: name,
          mime: 'application/octet-stream',
        });
        return path;
      };

      beforeEach(async () => {
        dir = await fs.mkdtemp(join(tmpdir(), 'memory-locked-'));
        vi.stubEnv('FRAMELEAF_LOCKED_TMP', join(dir, 'shm'));
        vi.stubEnv('FRAMELEAF_LOCKED_TMP_ALLOW_DISK', 'true');
        resetLockedTmpCheck();
        clearLockedPathCache();
        owner = generateKeyPair();
        lockedKeys.load(ownerId, owner.publicKey, Buffer.from(owner.privateKey), null);
        mocks.memory.updateExport.mockResolvedValue(void 0);
      });

      afterEach(async () => {
        lockedKeys.clear();
        vi.unstubAllEnvs();
        resetLockedTmpCheck();
        await fs.rm(dir, { recursive: true, force: true });
      });

      it('builds an export of encrypted originals in the Locked folder and stores it encrypted', async () => {
        const asset = AssetFactory.create({
          ownerId,
          originalPath: await sealFile('IMG_1.jpg', Buffer.from('pixels')),
        });
        const run = exportRun({ ownerId, assetIds: [asset.id], assetCount: 1 });
        mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
        mocks.memory.getExportForJob.mockResolvedValue({ ...run, cancelRequestedAt: null } as never);
        mocks.asset.getByIds.mockResolvedValue([asset] as never);
        mocks.storage.realpath.mockImplementation((path: string) => Promise.resolve(path));
        mocks.storage.stat.mockResolvedValue({ size: 1 } as never);
        givenZip();
        const encrypt = vi.spyOn(sut['lockedEncryption'], 'encryptForOwner').mockResolvedValue();

        await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Success);

        const [plain] = mocks.storage.createWriteStream.mock.calls[0];
        expect(plain.startsWith(join(dir, 'shm'))).toBe(true);
        const [partial] = mocks.storage.rename.mock.calls[0];
        expect(encrypt).toHaveBeenCalledWith(
          plain,
          partial,
          ownerId,
          expect.objectContaining({ mime: 'application/zip' }),
        );
        expect(mocks.storage.unlinkDir).toHaveBeenCalledWith(dirname(plain), { recursive: true, force: true });
      });

      it('fails rather than write decrypted bytes to disk when an item is sealed after the scan', async () => {
        const path = join(dir, 'IMG_2.jpg');
        await fs.writeFile(path, 'pixels');
        const asset = AssetFactory.create({ ownerId, originalPath: path });
        const run = exportRun({ ownerId, assetIds: [asset.id], assetCount: 1 });
        mocks.memory.claimExport.mockResolvedValue({ ...run, status: MemoryExportStatus.Running } as never);
        mocks.asset.getByIds.mockResolvedValue([asset] as never);
        // the seal job replaces the original between the scan and the read
        mocks.storage.realpath.mockImplementation(async () => {
          await fs.rm(path);
          const sealed = await sealFile('IMG_2.jpg', Buffer.from('pixels'));
          clearLockedPathCache();
          return sealed;
        });
        const { addFile } = givenZip();

        await expect(sut.handleMemoryExport({ id: run.id })).resolves.toBe(JobStatus.Failed);

        expect(addFile).not.toHaveBeenCalled();
        expect(mocks.memory.updateExport).toHaveBeenCalledWith(
          run.id,
          expect.objectContaining({ error: expect.stringContaining('encrypted while the export ran') }),
        );
        expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringMatching(/\.zip\.partial$/));
      });

      it('serves an encrypted export only while the owner key is loaded', async () => {
        const path = await sealFile('export.zip', Buffer.from('zip bytes'));
        mocks.memory.getExport.mockResolvedValue(
          exportRun({
            ownerId,
            status: MemoryExportStatus.Ready,
            path,
            expiresAt: new Date(Date.now() + 60_000),
          }) as never,
        );
        const auth = factory.auth({ user: { id: ownerId } });

        const { stream } = await sut.downloadExport(auth, newUuid());
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(chunk as Buffer);
        }
        expect(Buffer.concat(chunks).toString()).toBe('zip bytes');
        expect(mocks.storage.createReadStream).not.toHaveBeenCalled();

        // Lock now: the archive asks for the PIN or passphrase again
        lockedKeys.clear();
        await expect(sut.downloadExport(auth, newUuid())).rejects.toMatchObject({ status: HttpStatus.LOCKED });
      });
    });
  });

  describe('curation (FL-62)', () => {
    it('leaves hidden memories out and applies the show-less rules', async () => {
      const [userId, hiddenId, personId, petId] = newUuids();
      mocks.memory.getHiddenMemoryIds.mockResolvedValue([hiddenId]);
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Type, value: MemoryType.Birthday, createdAt: new Date() },
        { kind: MemoryShowLessKind.Date, value: '09-25', createdAt: new Date() },
        { kind: MemoryShowLessKind.Person, value: personId, createdAt: new Date() },
        { kind: MemoryShowLessKind.Pet, value: petId, createdAt: new Date() },
      ]);
      mocks.memory.search.mockResolvedValue([]);

      await sut.search(factory.auth({ user: { id: userId } }), {});

      expect(mocks.memory.search).toHaveBeenCalledWith(
        userId,
        {},
        expect.objectContaining({
          excludeIds: [hiddenId],
          excludeTypes: [MemoryType.Birthday],
          excludeDates: ['09-25'],
          excludeSubjectIds: [personId, petId],
          excludePersonIds: [personId],
          excludePetIds: [petId],
        }),
      );
    });

    it('lists only the hidden memories, and nothing when none are hidden', async () => {
      const [userId, hiddenId] = newUuids();
      mocks.memory.search.mockResolvedValue([]);

      await expect(sut.search(factory.auth({ user: { id: userId } }), { isHidden: true })).resolves.toEqual([]);
      expect(mocks.memory.search).not.toHaveBeenCalled();

      mocks.memory.getHiddenMemoryIds.mockResolvedValue([hiddenId]);
      await sut.search(factory.auth({ user: { id: userId } }), { isHidden: true });
      expect(mocks.memory.search).toHaveBeenCalledWith(
        userId,
        { isHidden: true },
        expect.objectContaining({ onlyIds: [hiddenId] }),
      );
    });

    it('opens one memory by id whatever its curation', async () => {
      const [userId, memoryId] = newUuids();
      mocks.memory.getHiddenMemoryIds.mockResolvedValue([memoryId]);
      mocks.memory.search.mockResolvedValue([]);

      await sut.search(factory.auth({ user: { id: userId } }), { id: memoryId });

      expect(mocks.memory.search).toHaveBeenCalledWith(
        userId,
        { id: memoryId },
        { excludePersonIds: [], excludePetIds: [] },
      );
    });

    it("returns the owner's order, title and hidden state", async () => {
      const userId = newUuid();
      const first = AssetFactory.create();
      const second = AssetFactory.create();
      const memory = MemoryFactory.from({ ownerId: userId }).asset(first).asset(second).build();
      mocks.memory.search.mockResolvedValue([getForMemory(memory)]);
      mocks.memory.getCurations.mockResolvedValue(
        new Map([
          [memory.id, { memoryId: memory.id, hiddenAt: new Date(), title: 'Our summer', assetOrder: [second.id] }],
        ]),
      );

      const [result] = await sut.search(factory.auth({ user: { id: userId } }), {});

      expect(result.title).toBe('Our summer');
      expect(result.isHidden).toBe(true);
      expect(result.assets.map(({ id }) => id)).toEqual([second.id, first.id]);
    });

    it('hides a memory without touching its saved state', async () => {
      const userId = newUuid();
      const memory = MemoryFactory.create({ ownerId: userId });
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.memory.setCuration.mockResolvedValue();

      await sut.update(factory.auth({ user: { id: userId } }), memory.id, { isHidden: true });

      expect(mocks.memory.setCuration).toHaveBeenCalledWith(userId, memory.id, {
        hidden: true,
        title: undefined,
        assetOrder: undefined,
      });
      expect(mocks.memory.update).not.toHaveBeenCalled();
    });

    it("keeps only the memory's own items in a new order", async () => {
      const [userId, a, b, stranger] = newUuids();
      const memory = MemoryFactory.create({ ownerId: userId });
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.get.mockResolvedValue(getForMemory(memory));
      mocks.memory.getAssetIds.mockResolvedValue(new Set([a, b]));
      mocks.memory.setCuration.mockResolvedValue();

      await sut.update(factory.auth({ user: { id: userId } }), memory.id, { assetOrder: [b, stranger, a] });

      expect(mocks.memory.setCuration).toHaveBeenCalledWith(userId, memory.id, {
        hidden: undefined,
        title: undefined,
        assetOrder: [b, a],
      });
    });
  });

  describe('show less (FL-62)', () => {
    it('refuses an unknown memory type and an impossible date', async () => {
      await expect(
        sut.addShowLess(factory.auth(), { kind: MemoryShowLessKind.Type, value: 'nope' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.addShowLess(factory.auth(), { kind: MemoryShowLessKind.Date, value: '13-40' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.memory.addShowLess).not.toHaveBeenCalled();
    });

    it("refuses another owner's person", async () => {
      const personId = newUuid();
      mocks.memory.getOwnSubjectNames.mockResolvedValue(new Map());

      await expect(
        sut.addShowLess(factory.auth(), { kind: MemoryShowLessKind.Person, value: personId }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.memory.addShowLess).not.toHaveBeenCalled();
    });

    it('adds a rule for one of the owner’s people and returns the rules with names', async () => {
      const [userId, personId] = newUuids();
      const createdAt = new Date();
      mocks.memory.getOwnSubjectNames.mockImplementation((_owner, subject) =>
        Promise.resolve(subject === 'person' ? new Map([[personId, 'Ada']]) : new Map()),
      );
      mocks.memory.addShowLess.mockResolvedValue();
      mocks.memory.getShowLess.mockResolvedValue([{ kind: MemoryShowLessKind.Person, value: personId, createdAt }]);

      await expect(
        sut.addShowLess(factory.auth({ user: { id: userId } }), { kind: MemoryShowLessKind.Person, value: personId }),
      ).resolves.toEqual([{ kind: MemoryShowLessKind.Person, value: personId, name: 'Ada', createdAt }]);
      expect(mocks.memory.addShowLess).toHaveBeenCalledWith(userId, MemoryShowLessKind.Person, personId);
    });
    describe('in a locked session', () => {
      const [userId, personId, petId] = newUuids();
      const locked = () => ({
        ...factory.auth({ user: { id: userId } }),
        hideNsfwAssets: true,
        hiddenContent: {
          userId,
          includeNsfw: false,
          tagIds: [],
          personIds: [personId],
          petIds: [petId],
          scope: 'owned' as const,
        },
      });

      it('answers for a suppressed person or pet as if it did not exist', async () => {
        mocks.memory.getOwnSubjectNames.mockResolvedValue(new Map([[personId, 'Ada']]));

        await expect(sut.addShowLess(locked(), { kind: MemoryShowLessKind.Person, value: personId })).rejects.toThrow(
          'Not one of your people',
        );
        await expect(sut.addShowLess(locked(), { kind: MemoryShowLessKind.Pet, value: petId })).rejects.toThrow(
          'Not one of your pets',
        );
        expect(mocks.memory.addShowLess).not.toHaveBeenCalled();
      });

      it('never names a suppressed person or pet in the rules', async () => {
        const createdAt = new Date();
        mocks.memory.getOwnSubjectNames.mockImplementation((_owner, subject) =>
          Promise.resolve(subject === 'person' ? new Map([[personId, 'Ada']]) : new Map([[petId, 'Biscuit']])),
        );
        mocks.memory.getShowLess.mockResolvedValue([
          { kind: MemoryShowLessKind.Person, value: personId, createdAt },
          { kind: MemoryShowLessKind.Pet, value: petId, createdAt },
        ]);

        const rules = await sut.getShowLess(locked());

        expect(rules.map(({ name }) => name)).toEqual([null, null]);
      });
    });

    it('reads a single memory without the photos of people and pets shown less', async () => {
      const [userId, personId, petId] = newUuids();
      const memory = MemoryFactory.create({ ownerId: userId });
      mocks.access.memory.checkOwnerAccess.mockResolvedValue(new Set([memory.id]));
      mocks.memory.setCuration.mockResolvedValue();
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Person, value: personId, createdAt: new Date() },
        { kind: MemoryShowLessKind.Pet, value: petId, createdAt: new Date() },
      ]);
      mocks.memory.get.mockResolvedValue(getForMemory(memory));

      await sut.update(factory.auth({ user: { id: userId } }), memory.id, { isHidden: false });

      expect(mocks.memory.get).toHaveBeenCalledWith(memory.id, {
        excludePersonIds: [personId],
        excludePetIds: [petId],
      });
    });
  });

  describe('memories from shared spaces (FL-829)', () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const familyId = '00000000-0000-4000-8000-0000000000f1';
    const friendsId = '00000000-0000-4000-8000-0000000000f2';
    /** another member's item of a space, taken on 25 September of `year` */
    const item = (spaceId: string, id: string, year: number, hour = 9) => ({
      spaceId,
      spaceName: spaceId === familyId ? 'Family Space' : 'Friends',
      id,
      localDateTime: new Date(Date.UTC(year, 8, 25, hour)),
    });
    const spaceMemories = () =>
      mocks.memory.create.mock.calls
        .filter(([memory]) => !!memory.sourceSpaceId)
        .map(([memory, assetIds]) => ({
          spaceId: memory.sourceSpaceId,
          type: memory.type,
          year: (memory.data as OnThisDayData).year,
          ids: [...assetIds].toSorted(),
        }));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00.000Z'));
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      // only 25 September is left to make, so each space query runs once
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: '2026-09-24T00:00:00.000Z' });
      mocks.asset.getByDayOfYear.mockResolvedValue([]);
      mocks.asset.getEventStoryCandidates.mockResolvedValue([]);
      mocks.asset.getYearInReviewCandidates.mockResolvedValue([]);
      mocks.memory.getExistingMemoryDates.mockResolvedValue([]);
      mocks.memory.create.mockResolvedValue({} as never);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('removes the highlight videos of a left space before its memories', async () => {
      const removeForMemory = vi.spyOn(sut['highlights'], 'removeForMemory').mockResolvedValue();
      mocks.memory.getLeftSpaceMemories.mockResolvedValue([{ id: 'left', ownerId: userId }]);
      await sut.onMemoriesCreate();
      expect(removeForMemory).toHaveBeenCalledWith(userId, 'left');
      expect(mocks.memory.removeLeftSpaceMemories).toHaveBeenCalledWith(['left']);
    });

    const onlyOn25 = (items: ReturnType<typeof item>[]) =>
      mocks.memory.getSpaceOnThisDayCandidates.mockImplementation((_userId, target) =>
        Promise.resolve(target.month === 9 && target.day === 25 ? items : []),
      );

    it("makes one on-this-day memory per space from the other members' items, labelled with the space", async () => {
      onlyOn25([item(familyId, 'a', 2024), item(familyId, 'b', 2022), item(friendsId, 'c', 2021)]);

      await sut.onMemoriesCreate();

      expect(mocks.memory.getSpaceOnThisDayCandidates).toHaveBeenCalledWith(
        userId,
        { year: 2026, month: 9, day: 25 },
        expect.any(Number),
      );
      expect(spaceMemories()).toEqual([
        { spaceId: familyId, type: MemoryType.OnThisDay, year: 2024, ids: ['a', 'b'] },
        { spaceId: friendsId, type: MemoryType.OnThisDay, year: 2021, ids: ['c'] },
      ]);
      expect(mocks.memory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: userId,
          sourceSpaceId: familyId,
          memoryAt: '2024-09-25T00:00:00.000Z',
          showAt: '2026-09-25T00:00:00.000Z',
          hideAt: '2026-09-25T23:59:59.999Z',
        }),
        expect.any(Set),
      );
    });

    it("keeps only what the space shows, through the space's own visibility query, once per space", async () => {
      onlyOn25([item(familyId, 'shown', 2024), item(familyId, 'locked', 2024, 11)]);
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set(['shown']));

      await sut.onMemoriesCreate();

      expect(mocks.albumUser.filterVisibleSpaceAssetIds).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.filterVisibleSpaceAssetIds).toHaveBeenCalledWith(
        familyId,
        ['shown', 'locked'],
        expect.objectContaining({ excludeNsfw: true, othersRulesViewerId: null }),
        { inSpace: true },
      );
      expect(spaceMemories()).toEqual([{ spaceId: familyId, type: MemoryType.OnThisDay, year: 2024, ids: ['shown'] }]);
    });

    it('makes nothing for a space whose items the space no longer shows', async () => {
      onlyOn25([item(familyId, 'hidden', 2024)]);
      mocks.albumUser.filterVisibleSpaceAssetIds.mockResolvedValue(new Set());

      await sut.onMemoriesCreate();

      expect(spaceMemories()).toEqual([]);
    });

    it("never makes a space memory from the owner's own items or a space switched off: the query leaves them out", async () => {
      // the candidates query is the switch and the own-items rule (see the medium test); none means no memory
      onlyOn25([]);

      await sut.onMemoriesCreate();

      expect(mocks.albumUser.filterVisibleSpaceAssetIds).not.toHaveBeenCalled();
      expect(spaceMemories()).toEqual([]);
    });

    it('does not make a space memory twice for the same day', async () => {
      onlyOn25([item(familyId, 'a', 2024), item(friendsId, 'c', 2021)]);
      mocks.memory.getSpaceMemorySources.mockResolvedValue(new Set([familyId]));

      await sut.onMemoriesCreate();

      expect(spaceMemories()).toEqual([{ spaceId: friendsId, type: MemoryType.OnThisDay, year: 2021, ids: ['c'] }]);
    });

    it('follows show less for on this day and for the date', async () => {
      onlyOn25([item(familyId, 'a', 2024)]);
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Date, value: '09-25', createdAt: new Date() },
      ]);

      await sut.onMemoriesCreate();

      expect(spaceMemories()).toEqual([]);
    });

    it('removes the memories of spaces their owners left on every run', async () => {
      await sut.onMemoriesCreate();

      expect(mocks.memory.removeLeftSpaceMemories).toHaveBeenCalledTimes(1);
    });

    it('makes a year in review for a space with enough items the space shows', async () => {
      vi.setSystemTime(new Date('2026-01-10T12:00:00.000Z'));
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: '2026-01-13T00:00:00.000Z' });
      const many = (spaceId: string, count: number) =>
        Array.from({ length: count }, (_, index) => ({
          spaceId,
          spaceName: 'Family Space',
          id: `${spaceId}-${index}`,
          month: (index % 12) + 1,
        }));
      mocks.memory.getSpaceYearInReviewCandidates.mockResolvedValue([...many(familyId, 24), ...many(friendsId, 5)]);

      await sut.onMemoriesCreate();

      expect(mocks.memory.getSpaceYearInReviewCandidates).toHaveBeenCalledWith(userId, 2025);
      const recaps = spaceMemories().filter(({ type }) => type === MemoryType.YearInReview);
      expect(recaps).toHaveLength(1);
      expect(recaps[0]).toMatchObject({ spaceId: familyId, year: 2025 });
      expect(recaps[0].ids).toHaveLength(24);
    });
  });

  describe('on this day, small years and first imports (FL-1408)', () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const otherId = '00000000-0000-4000-8000-000000000009';
    /** `count` items of one year, an hour apart so none is a burst of another */
    const yearOf = (year: number, count: number) => ({
      year,
      assets: Array.from({ length: count }, (_, index) => ({
        id: `${year}-${index}`,
        localDateTime: new Date(Date.UTC(year, 8, 25, 9 + index)),
      })),
    });
    const onThisDay = () =>
      mocks.memory.create.mock.calls
        .filter(([memory]) => memory.type === MemoryType.OnThisDay)
        .map(([memory, assetIds]) => ({ year: (memory.data as OnThisDayData).year, ids: [...assetIds].toSorted() }));

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00.000Z'));
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.systemMetadata.get.mockResolvedValue(null);
      mocks.asset.getByDayOfYear.mockResolvedValue([]);
      mocks.asset.getEventStoryCandidates.mockResolvedValue([]);
      mocks.asset.getYearInReviewCandidates.mockResolvedValue([]);
      mocks.memory.getExistingMemoryDates.mockResolvedValue([]);
      mocks.memory.getBirthdaySubjects.mockResolvedValue([]);
      mocks.memory.hasSubjectMemory.mockResolvedValue(false);
      mocks.memory.hasAny.mockResolvedValue(true);
      mocks.memory.create.mockResolvedValue({} as never);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const onlyOn = (day: number, years: ReturnType<typeof yearOf>[]) =>
      mocks.asset.getByDayOfYear.mockImplementation((_owners, target) =>
        Promise.resolve((target.day === day ? years : []) as never),
      );

    it('gives years with a photo or two each one memory to share, and leaves a fuller year its own', async () => {
      onlyOn(25, [yearOf(2025, 1), yearOf(2024, 4), yearOf(2023, 2), yearOf(2019, 1)]);

      await sut.onMemoriesCreate();

      expect(onThisDay()).toEqual([
        { year: 2025, ids: ['2019-0', '2023-0', '2023-1', '2025-0'] },
        { year: 2024, ids: ['2024-0', '2024-1', '2024-2', '2024-3'] },
      ]);
      // an ordinary on-this-day memory, dated to the newest of its years and shown for the one day
      expect(mocks.memory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { year: 2025 },
          memoryAt: '2025-09-25T00:00:00.000Z',
          showAt: '2026-09-25T00:00:00.000Z',
          hideAt: '2026-09-25T23:59:59.999Z',
        }),
        expect.any(Set),
      );
    });

    it('leaves a single small year as its own memory', async () => {
      onlyOn(25, [yearOf(2025, 5), yearOf(2021, 2)]);

      await sut.onMemoriesCreate();

      expect(onThisDay()).toEqual([
        { year: 2025, ids: ['2025-0', '2025-1', '2025-2', '2025-3', '2025-4'] },
        { year: 2021, ids: ['2021-0', '2021-1'] },
      ]);
    });

    it('gives an owner with no memories the days the server has already passed', async () => {
      mocks.user.getList.mockResolvedValue([{ id: userId }, { id: otherId }] as never);
      // last night's run already reached every day of the window
      mocks.systemMetadata.get.mockResolvedValue({ lastOnThisDayDate: '2026-09-28T00:00:00.000Z' });
      mocks.memory.hasAny.mockImplementation((ownerId) => Promise.resolve(ownerId === userId));
      mocks.asset.getByDayOfYear.mockResolvedValue([yearOf(2020, 3)] as never);

      await sut.onMemoriesCreate();

      // the whole window, 22 to 28 September, for the new library only
      expect(mocks.asset.getByDayOfYear.mock.calls.map(([owners, target]) => [owners, target.day])).toEqual(
        [22, 23, 24, 25, 26, 27, 28].map((day) => [[otherId], day]),
      );
      expect(onThisDay()).toHaveLength(7);
      expect(mocks.memory.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: userId, type: MemoryType.OnThisDay }),
        expect.anything(),
      );
      expect(mocks.systemMetadata.set).not.toHaveBeenCalledWith(
        SystemMetadataKey.MemoriesState,
        expect.objectContaining({ lastOnThisDayDate: expect.not.stringContaining('2026-09-28') }),
      );
    });

    describe('statistics', () => {
      const auth = () => factory.auth({ user: { id: userId } });
      const config = (nightlyTasks: Record<string, boolean>, lastOnThisDayDate?: string) =>
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            (key === SystemMetadataKey.SystemConfig
              ? { nightlyTasks }
              : lastOnThisDayDate
                ? { lastOnThisDayDate }
                : null) as never,
          ),
        );

      beforeEach(() => {
        mocks.memory.statistics.mockResolvedValue({ total: 0 });
        mocks.memory.search.mockResolvedValue([]);
        mocks.memory.getSubjectMemories.mockResolvedValue([]);
        mocks.memory.hasAny.mockResolvedValue(false);
        mocks.memory.getFirstAssetCreatedAt.mockResolvedValue(new Date('2026-09-25T09:00:00.000Z'));
      });

      it('says memories are being prepared for a library whose first photos arrived after the last overnight run', async () => {
        // the run on 25 September made memories through the 28th; the import came later that day
        config({}, '2026-09-28T00:00:00.000Z');
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 0, preparing: true });
      });

      it('says so on a server that has never made memories', async () => {
        config({});
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 0, preparing: true });
      });

      it('stops once an overnight run has happened since', async () => {
        config({}, '2026-09-29T00:00:00.000Z');
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 0 });
      });

      it('never says so for an account with a memory of any kind, with no photos, or with memories turned off', async () => {
        config({}, '2026-09-28T00:00:00.000Z');
        mocks.memory.hasAny.mockResolvedValueOnce(true);
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 0 });

        mocks.memory.getFirstAssetCreatedAt.mockResolvedValueOnce(null);
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 0 });

        config({ generateMemories: false }, '2026-09-28T00:00:00.000Z');
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 0 });
      });

      it('does not look when there are memories to show', async () => {
        mocks.memory.statistics.mockResolvedValue({ total: 3 });
        await expect(sut.statistics(auth(), {})).resolves.toEqual({ total: 3 });
        expect(mocks.memory.hasAny).not.toHaveBeenCalled();
      });
    });
  });

  describe('birthdays and recaps (FL-62)', () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const personId = '00000000-0000-4000-8000-000000000002';
    const petId = '00000000-0000-4000-8000-000000000003';
    const otherPersonId = '00000000-0000-4000-8000-000000000004';

    const assetsOn = (count: number, start: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`,
        localDateTime: new Date(start + index * 86_400_000),
      }));

    beforeEach(() => {
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.systemMetadata.get.mockResolvedValue(null);
      mocks.asset.getByDayOfYear.mockResolvedValue([]);
      mocks.asset.getEventStoryCandidates.mockResolvedValue([]);
      mocks.asset.getYearInReviewCandidates.mockResolvedValue([]);
      mocks.memory.getExistingMemoryDates.mockResolvedValue([]);
      mocks.memory.hasSubjectMemory.mockResolvedValue(false);
      mocks.memory.create.mockResolvedValue({} as never);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("makes a birthday memory on the person's birthday, shown for that day in every time zone", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00.000Z'));
      mocks.memory.getBirthdaySubjects.mockImplementation((_owner, monthDays) =>
        Promise.resolve(
          monthDays.includes('09-25')
            ? [{ subject: 'person', id: personId, name: 'Ada', birthDate: '1990-09-25' }]
            : [],
        ),
      );
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2020, 0, 1)));

      await sut.onMemoriesCreate();

      expect(mocks.memory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: userId,
          type: MemoryType.Birthday,
          data: expect.objectContaining({
            kind: 'birthday',
            date: '2026-09-25',
            subject: 'person',
            subjectId: personId,
            name: 'Ada',
            age: 36,
          }),
          showAt: '2026-09-24T10:00:00.000Z',
          hideAt: '2026-09-26T11:59:59.999Z',
        }),
        expect.any(Set),
      );
    });

    it('makes no birthday memory for a person the owner asked to see less of', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00.000Z'));
      mocks.memory.getShowLess.mockResolvedValue([
        { kind: MemoryShowLessKind.Person, value: personId, createdAt: new Date() },
      ]);
      mocks.memory.getBirthdaySubjects.mockResolvedValue([
        { subject: 'person', id: personId, name: 'Ada', birthDate: '1990-09-25' },
      ]);
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2020, 0, 1)));

      await sut.onMemoriesCreate();

      expect(mocks.memory.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: MemoryType.Birthday }),
        expect.anything(),
      );
    });

    const birthdayMemories = () =>
      mocks.memory.create.mock.calls
        .map(([memory]) => memory)
        .filter((memory) => memory.type === MemoryType.Birthday)
        .map((memory) => memory.data as Record<string, unknown>);

    it('makes no birthday or anniversary memory for a date known only to its month or year (FL-1814)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
      mocks.memory.getBirthdaySubjects.mockImplementation((_owner, monthDays) =>
        Promise.resolve(
          monthDays.includes('01-01')
            ? [
                {
                  subject: 'person',
                  id: personId,
                  name: 'Ada',
                  birthDate: '1950-01-01',
                  birthDatePrecision: 'year',
                  deathDate: '2001-01-01',
                  deathDatePrecision: 'about',
                },
              ]
            : [],
        ),
      );
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2020, 0, 1)));

      await sut.onMemoriesCreate();

      expect(birthdayMemories()).toEqual([]);
    });

    it('makes a "Remembering" memory with no age on the birthday of a person who has passed (FL-864)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00.000Z'));
      mocks.memory.getBirthdaySubjects.mockImplementation((_owner, monthDays) =>
        Promise.resolve(
          monthDays.includes('09-25')
            ? [{ subject: 'person', id: personId, name: 'Ada', birthDate: '1990-09-25', deathDate: '2024-02-03' }]
            : [],
        ),
      );
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2020, 0, 1)));

      await sut.onMemoriesCreate();

      expect(birthdayMemories()).toEqual([
        expect.objectContaining({ kind: 'birthday', date: '2026-09-25', name: 'Ada', age: null, inMemoriam: true }),
      ]);
      expect(birthdayMemories()[0]).not.toHaveProperty('deathAnniversary');
    });

    it('keeps an ordinary birthday with an age while the date of passing is still ahead of that day (FL-864)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00.000Z'));
      mocks.memory.getBirthdaySubjects.mockImplementation((_owner, monthDays) =>
        Promise.resolve(
          monthDays.includes('09-25')
            ? [{ subject: 'person', id: personId, name: 'Ada', birthDate: '1990-09-25', deathDate: '2026-09-26' }]
            : [],
        ),
      );
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2020, 0, 1)));

      await sut.onMemoriesCreate();

      expect(birthdayMemories()).toEqual([expect.objectContaining({ date: '2026-09-25', age: 36 })]);
      expect(birthdayMemories()[0]).not.toHaveProperty('inMemoriam');
    });

    it('makes a "Remembering" memory on the anniversary of the passing, from the next year on (FL-864)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-04T12:00:00.000Z'));
      mocks.memory.getBirthdaySubjects.mockImplementation((_owner, monthDays) =>
        Promise.resolve(
          monthDays.includes('03-04')
            ? [
                { subject: 'person', id: personId, name: 'Ada', birthDate: '1990-09-25', deathDate: '2019-03-04' },
                { subject: 'person', id: otherPersonId, name: 'Bo', birthDate: null, deathDate: '2026-03-04' },
              ]
            : [],
        ),
      );
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2015, 0, 1)));

      await sut.onMemoriesCreate();

      expect(birthdayMemories()).toEqual([
        expect.objectContaining({
          date: '2026-03-04',
          subjectId: personId,
          age: null,
          inMemoriam: true,
          deathAnniversary: true,
        }),
      ]);
      expect(mocks.memory.hasSubjectMemory).toHaveBeenCalledWith(userId, MemoryType.Birthday, personId, 2026, true);
    });

    it('makes no anniversary memory when one was already made that year (FL-864)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-04T12:00:00.000Z'));
      mocks.memory.getBirthdaySubjects.mockResolvedValue([
        { subject: 'person', id: personId, name: 'Ada', birthDate: null, deathDate: '2019-03-04' },
      ]);
      mocks.memory.hasSubjectMemory.mockImplementation((_owner, _type, _id, _year, deathAnniversary) =>
        Promise.resolve(deathAnniversary === true),
      );
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(5, Date.UTC(2015, 0, 1)));

      await sut.onMemoriesCreate();

      expect(birthdayMemories()).toEqual([]);
    });

    it("makes last year's recap for a much-photographed pet", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-10T12:00:00.000Z'));
      mocks.memory.getRecapSubjects.mockResolvedValue([{ subject: 'pet', id: petId, name: 'Rex', count: 25 }]);
      mocks.memory.getSubjectAssets.mockResolvedValue(assetsOn(25, Date.UTC(2025, 0, 1)));

      await sut.onMemoriesCreate();

      expect(mocks.memory.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MemoryType.PersonRecap,
          data: { kind: 'person_recap', year: 2025, subject: 'pet', subjectId: petId, name: 'Rex', assetCount: 25 },
        }),
        expect.any(Set),
      );
      expect(mocks.memory.getSubjectAssets).toHaveBeenCalledWith(userId, 'pet', petId, {
        from: new Date('2025-01-01T00:00:00.000Z'),
        to: new Date('2026-01-01T00:00:00.000Z'),
      });
    });

    describe("Mother's Day and Father's Day (FL-880)", () => {
      const selfId = '00000000-0000-4000-8000-000000000010';
      const motherId = '00000000-0000-4000-8000-000000000011';
      const fatherId = '00000000-0000-4000-8000-000000000012';
      const childId = '00000000-0000-4000-8000-000000000013';
      const parentEdge = (parent: string, child: string, parentRole: string) => ({
        personGroupId: parent,
        relatedPersonGroupId: child,
        kind: 'parent',
        parentRole,
      });
      const named = (id: string, name: string, isHidden = false) => ({
        id,
        name,
        isHidden,
        birthDate: null,
        deathDate: null,
      });
      // photos a week apart, so the burst pass keeps them all
      const photos = (prefix: string, count: number) =>
        Array.from({ length: count }, (_, index) => ({
          id: `00000000-0000-4000-a${prefix}-${String(index).padStart(12, '0')}`,
          localDateTime: new Date(Date.UTC(2020, 0, 1 + index * 7)),
        }));
      const occasionCalls = () =>
        mocks.memory.create.mock.calls.filter(([memory]) => (memory as { occasion?: string }).occasion);
      const preferences = (memories: object) =>
        mocks.user.getMetadata.mockResolvedValue([{ key: 'preferences', value: { memories } }] as never);

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-05-10T12:00:00.000Z'));
        mocks.memory.getBirthdaySubjects.mockResolvedValue([]);
        mocks.memory.getRecapSubjects.mockResolvedValue([]);
        mocks.memory.getShowLess.mockResolvedValue([]);
        mocks.memory.hasOccasionMemory.mockResolvedValue(false);
        mocks.memory.getHiddenItemIds.mockResolvedValue(new Set());
        mocks.user.getMetadata.mockResolvedValue([]);
        mocks.person.getSelfPersonId.mockResolvedValue(selfId);
        mocks.person.getRelationships.mockResolvedValue([
          parentEdge(motherId, selfId, 'mother'),
          parentEdge(fatherId, selfId, 'father'),
        ]);
        mocks.memory.getStoryPeople.mockResolvedValue([named(motherId, 'Margaret'), named(fatherId, 'Robert')]);
        mocks.memory.getSubjectAssets.mockImplementation((_owner, _subject, id) =>
          Promise.resolve(id === selfId ? photos('000', 4) : photos('000', 5)),
        );
      });

      it('makes no memory and raises no error without a self-person', async () => {
        mocks.person.getSelfPersonId.mockResolvedValue(undefined);

        await expect(sut.onMemoriesCreate()).resolves.toBeUndefined();

        expect(occasionCalls()).toEqual([]);
        expect(mocks.person.getRelationships).not.toHaveBeenCalled();
      });

      it("makes a person recap of the mother on the regional Mother's Day, shown for that day", async () => {
        await sut.onMemoriesCreate();

        expect(occasionCalls()).toHaveLength(1);
        const [memory, assetIds] = occasionCalls()[0];
        expect(memory).toEqual({
          ownerId: userId,
          type: MemoryType.PersonRecap,
          occasion: 'mothers_day',
          data: {
            kind: 'person_recap',
            year: 2026,
            subject: 'person',
            subjectId: motherId,
            name: 'Margaret',
            assetCount: 4,
          },
          memoryAt: '2026-05-10T00:00:00.000Z',
          showAt: '2026-05-09T10:00:00.000Z',
          hideAt: '2026-05-11T11:59:59.999Z',
        });
        expect(assetIds).toEqual(new Set(photos('000', 4).map(({ id }) => id)));
      });

      it('asks only for items on the open timeline, so Locked ones are never included', async () => {
        await sut.onMemoriesCreate();

        expect(mocks.memory.getSubjectAssets).toHaveBeenCalledWith(userId, 'person', selfId, undefined, true);
        expect(mocks.memory.getSubjectAssets).toHaveBeenCalledWith(userId, 'person', motherId, undefined, true);
      });

      it("makes the father's memory on Father's Day and not the mother's", async () => {
        vi.setSystemTime(new Date('2026-06-21T12:00:00.000Z'));

        await sut.onMemoriesCreate();

        expect(occasionCalls().map(([memory]) => [memory.occasion, (memory.data as any).subjectId])).toEqual([
          ['fathers_day', fatherId],
        ]);
      });

      it("makes nothing on another country's day", async () => {
        preferences({ occasionRegion: 'uk-ie' });

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toEqual([]);
      });

      it('uses the chosen region', async () => {
        vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z'));
        preferences({ occasionRegion: 'uk-ie' });

        await sut.onMemoriesCreate();

        expect(occasionCalls().map(([memory]) => memory.memoryAt)).toEqual(['2026-03-15T00:00:00.000Z']);
      });

      it("follows the account's locale while the region is automatic", async () => {
        vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z'));
        mocks.user.getMetadata.mockResolvedValue([
          { key: 'preferences', value: { notifications: { locale: 'en-GB' } } },
        ] as never);

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toHaveLength(1);
      });

      it('makes nothing with the setting off', async () => {
        preferences({ occasions: false });

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toEqual([]);
      });

      it('makes a memory with each child for a self-person who is a mother', async () => {
        mocks.person.getRelationships.mockResolvedValue([parentEdge(selfId, childId, 'mother')]);
        mocks.memory.getStoryPeople.mockResolvedValue([named(childId, 'Sam')]);

        await sut.onMemoriesCreate();

        expect(occasionCalls().map(([memory]) => [memory.occasion, (memory.data as any).subjectId])).toEqual([
          ['mothers_day_child', childId],
        ]);
      });

      it("does not treat a father's children as Mother's Day memories", async () => {
        mocks.person.getRelationships.mockResolvedValue([parentEdge(selfId, childId, 'father')]);
        mocks.memory.getStoryPeople.mockResolvedValue([named(childId, 'Sam')]);

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toEqual([]);
      });

      it('ignores a parent recorded only as "parent"', async () => {
        mocks.person.getRelationships.mockResolvedValue([parentEdge(motherId, selfId, 'parent')]);

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toEqual([]);
      });

      it('needs the minimum number of photos', async () => {
        mocks.memory.getSubjectAssets.mockResolvedValue(photos('000', 2));

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toEqual([]);
      });

      it('uses all photos of the mother when too few show the two together', async () => {
        mocks.memory.getSubjectAssets.mockImplementation((_owner, _subject, id) =>
          Promise.resolve(id === selfId ? photos('000', 1) : photos('000', 5)),
        );

        await sut.onMemoriesCreate();

        expect(occasionCalls()[0][1]).toEqual(new Set(photos('000', 5).map(({ id }) => id)));
      });

      it('leaves out items hidden by a rule, and counts only what is left', async () => {
        const suppression = { tagIds: ['t'], personIds: [], petIds: [], scope: 'owned' };
        mocks.user.getMetadata.mockResolvedValue([
          { key: 'preferences', value: { privacy: { suppression } } },
        ] as never);
        const all = photos('000', 5);
        mocks.memory.getHiddenItemIds.mockResolvedValue(new Set([all[0].id, all[1].id, all[2].id]));

        await sut.onMemoriesCreate();

        expect(mocks.memory.getHiddenItemIds).toHaveBeenCalledWith(
          all.map(({ id }) => id),
          { hiddenContent: { userId, includeNsfw: false, ...suppression } },
        );
        // two left, under the minimum
        expect(occasionCalls()).toEqual([]);
      });

      it.each([
        ['the mother', { kind: 'person', value: motherId }],
        ['the owner', { kind: 'person', value: selfId }],
        ['the date', { kind: 'date', value: '05-10' }],
        ['recaps', { kind: 'type', value: MemoryType.PersonRecap }],
      ])('makes nothing with a show-less rule on %s', async (_name, rule) => {
        mocks.memory.getShowLess.mockResolvedValue([{ ...rule, createdAt: new Date() }] as never);

        await sut.onMemoriesCreate();

        expect(occasionCalls()).toEqual([]);
      });

      it('skips a hidden or unnamed parent', async () => {
        mocks.memory.getStoryPeople.mockResolvedValue([named(motherId, 'Margaret', true)]);
        await sut.onMemoriesCreate();
        expect(occasionCalls()).toEqual([]);

        mocks.memory.getStoryPeople.mockResolvedValue([named(motherId, '')]);
        await sut.onMemoriesCreate();
        expect(occasionCalls()).toEqual([]);
      });

      it('does not make a second memory for the same person and year', async () => {
        mocks.memory.hasOccasionMemory.mockResolvedValue(true);

        await sut.onMemoriesCreate();

        expect(mocks.memory.hasOccasionMemory).toHaveBeenCalledWith(userId, 'mothers_day', motherId, 2026);
        expect(occasionCalls()).toEqual([]);
      });

      it('returns the occasion beside ordinary recap data', async () => {
        const memory = getForMemory(
          MemoryFactory.from({
            ownerId: userId,
            type: MemoryType.PersonRecap,
            occasion: 'mothers_day',
            data: {
              kind: 'person_recap',
              year: 2026,
              subject: 'person',
              subjectId: motherId,
              name: 'Old',
              assetCount: 3,
            },
          })
            .asset(AssetFactory.create())
            .build(),
        );
        const auth = factory.auth({ user: { id: userId } });
        mocks.memory.search.mockResolvedValue([memory] as never);
        mocks.memory.getStoryPeople.mockResolvedValue([named(motherId, 'Margaret')]);

        const [response] = await sut.search(auth, {});

        expect(response.type).toBe(MemoryType.PersonRecap);
        expect(response.occasion).toEqual({ kind: 'mothers_day', personId: motherId });
        expect(response.data).toMatchObject({ kind: 'person_recap', name: 'Margaret' });
      });

      it('says whether anyone is recorded as a mother or father', async () => {
        const auth = factory.auth();
        await expect(sut.getOccasionsStatus(auth)).resolves.toEqual({ hasParent: true });

        mocks.person.getRelationships.mockResolvedValue([parentEdge(motherId, selfId, 'parent')]);
        await expect(sut.getOccasionsStatus(auth)).resolves.toEqual({ hasParent: false });
      });
    });
  });

  describe('historical backfill chunking', () => {
    const userId = '00000000-0000-4000-8000-000000000011';

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
      mocks.user.getList.mockResolvedValue([{ id: userId }] as never);
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          key === SystemMetadataKey.MemoriesState
            ? ({ lastOnThisDayDate: '2026-06-15T00:00:00.000Z', lastYearInReviewYear: 2025 } as never)
            : null,
        ),
      );
      mocks.asset.getByDayOfYear.mockResolvedValue([]);
      mocks.asset.getYearInReviewCandidates.mockResolvedValue([]);
      mocks.memory.getExistingMemoryDates.mockResolvedValue([]);
      mocks.memory.hasSubjectMemory.mockResolvedValue(false);
      mocks.memory.create.mockResolvedValue({} as never);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('scans historical backfill in bounded yearly slices without landmark subqueries and preserves cross-slice trips', async () => {
      // Until is 2026-05-16T00:00:00Z; yearly slice boundary falls at 2024-05-16T00:00:00Z.
      const boundaryTrip = [
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `trip-a-${index}`,
          localDateTime: new Date(Date.UTC(2024, 4, 15, 14 + index)),
          city: 'Kyoto',
          state: 'Kyoto',
          country: 'Japan',
          latitude: 35.01,
          longitude: 135.76,
        })),
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `trip-b-${index}`,
          localDateTime: new Date(Date.UTC(2024, 4, 16, 6 + index)),
          city: 'Kyoto',
          state: 'Kyoto',
          country: 'Japan',
          latitude: 35.01,
          longitude: 135.76,
        })),
      ];
      mocks.asset.getEventStoryCandidates.mockImplementation((_owner, from, to, options) => {
        if (options?.includeLandmarks !== false) {
          return Promise.resolve([] as never);
        }
        return Promise.resolve(
          boundaryTrip.filter(
            ({ localDateTime }) => localDateTime.getTime() >= from.getTime() && localDateTime.getTime() <= to.getTime(),
          ) as never,
        );
      });

      await sut.onMemoriesCreate();

      const backfillCalls = mocks.asset.getEventStoryCandidates.mock.calls.filter(
        (call) => call[3]?.includeLandmarks === false,
      );
      expect(backfillCalls).toHaveLength(10);
      for (const [, sliceFrom, sliceTo, options] of backfillCalls) {
        expect(sliceTo.getTime() - sliceFrom.getTime()).toBeLessThanOrEqual(366 * 86_400_000);
        expect(options).toEqual({ includeLandmarks: false, limit: 5000 });
      }
      const createdBackfills = mocks.memory.create.mock.calls
        .map(([memory, assets]) => ({ memory, assets }))
        .filter(({ memory }) => memory.type === MemoryType.EventStory);
      expect(createdBackfills).toHaveLength(1);
      expect(createdBackfills[0].memory.data).toMatchObject({
        startDate: '2024-05-15',
        endDate: '2024-05-16',
        dayCount: 2,
        assetCount: 10,
        storyCategory: 'backfill',
      });
      expect(createdBackfills[0].assets.size).toBe(10);
    });

    it('skips querying backfill candidates when owner already reached the backfill budget', async () => {
      mocks.systemMetadata.get.mockImplementation((key) => {
        if (key === SystemMetadataKey.MemoriesState) {
          return Promise.resolve({
            lastOnThisDayDate: '2026-06-15T00:00:00.000Z',
            lastYearInReviewYear: 2025,
          } as never);
        }
        return Promise.resolve({ completedUsers: {}, backfillCounts: { [userId]: 24 } } as never);
      });
      mocks.asset.getEventStoryCandidates.mockResolvedValue([] as never);

      await sut.onMemoriesCreate();

      const backfillCalls = mocks.asset.getEventStoryCandidates.mock.calls.filter(
        (call) => call[3]?.includeLandmarks === false,
      );
      expect(backfillCalls).toHaveLength(0);
    });

    it('preserves holiday priority over trips sharing a start time across slices while keeping ordinary trips', async () => {
      // Dec 23-24 2024 has 10 hourly captures (both a 2-day trip and Christmas starting at the exact same instant),
      // plus an ordinary May 2024 trip.
      const christmasTrip = [
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `xmas-23-${index}`,
          localDateTime: new Date(Date.UTC(2024, 11, 23, 10 + index)),
          city: 'Aspen',
          state: 'Colorado',
          country: 'United States',
          latitude: 39.19,
          longitude: -106.82,
        })),
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `xmas-24-${index}`,
          localDateTime: new Date(Date.UTC(2024, 11, 24, 10 + index)),
          city: 'Aspen',
          state: 'Colorado',
          country: 'United States',
          latitude: 39.19,
          longitude: -106.82,
        })),
      ];
      const ordinaryTrip = [
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `kyoto-1-${index}`,
          localDateTime: new Date(Date.UTC(2024, 4, 10, 10 + index)),
          city: 'Kyoto',
          state: 'Kyoto',
          country: 'Japan',
          latitude: 35.01,
          longitude: 135.76,
        })),
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `kyoto-2-${index}`,
          localDateTime: new Date(Date.UTC(2024, 4, 11, 10 + index)),
          city: 'Kyoto',
          state: 'Kyoto',
          country: 'Japan',
          latitude: 35.01,
          longitude: 135.76,
        })),
      ];
      const all = [...ordinaryTrip, ...christmasTrip];
      mocks.asset.getEventStoryCandidates.mockImplementation((_owner, from, to, options) => {
        if (options?.includeLandmarks !== false) {
          return Promise.resolve([] as never);
        }
        return Promise.resolve(
          all.filter(
            ({ localDateTime }) => localDateTime.getTime() >= from.getTime() && localDateTime.getTime() <= to.getTime(),
          ) as never,
        );
      });

      await sut.onMemoriesCreate();

      const created = mocks.memory.create.mock.calls
        .map(([memory]) => memory)
        .filter((memory) => memory.type === MemoryType.EventStory)
        .map((memory) => memory.data);
      expect(created).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ storyCategory: 'holiday', holidayKind: 'christmas', title: 'Christmas 2024' }),
          expect.objectContaining({ storyCategory: 'backfill', title: 'Kyoto, Japan' }),
        ]),
      );
      expect(created).toHaveLength(2);
    });

    it('advances keyset pagination at microsecond precision when a full page falls within one millisecond', async () => {
      const sameMs = new Date('2024-06-01T10:00:00.123Z');
      // 5,000 rows in the same millisecond (sub-millisecond microsecond cursors .123001Z .. .123500Z),
      // followed by a second page on June 2 that completes the 2-day trip.
      const page1 = Array.from({ length: 5000 }, (_, index) => ({
        id: `same-ms-${String(index).padStart(4, '0')}`,
        localDateTime: sameMs,
        localDateTimeCursor: `2024-06-01T10:00:00.${String(123_000 + Math.floor(index / 10)).padStart(6, '0')}Z`,
        city: 'Rome',
        state: 'Lazio',
        country: 'Italy',
        latitude: 41.9,
        longitude: 12.5,
      }));
      const page2 = Array.from({ length: 8 }, (_, index) => ({
        id: `day2-${index}`,
        localDateTime: new Date(Date.UTC(2024, 5, 2, 1 + index)),
        localDateTimeCursor: `2024-06-02T0${1 + index}:00:00.000000Z`,
        city: 'Rome',
        state: 'Lazio',
        country: 'Italy',
        latitude: 41.9,
        longitude: 12.5,
      }));
      const all = [...page1, ...page2];

      mocks.asset.getEventStoryCandidates.mockImplementation((_owner, from, to, options) => {
        if (options?.includeLandmarks !== false) {
          return Promise.resolve([] as never);
        }
        const filtered = all.filter((candidate) => {
          const ts = candidate.localDateTime.getTime();
          if (ts < from.getTime() || ts > to.getTime()) {
            return false;
          }
          if (!options.after) {
            return true;
          }
          return (
            candidate.localDateTimeCursor > options.after.localDateTime ||
            (candidate.localDateTimeCursor === options.after.localDateTime && candidate.id > options.after.id)
          );
        });
        return Promise.resolve(filtered.slice(0, options.limit) as never);
      });

      await sut.onMemoriesCreate();

      const pagedCalls = mocks.asset.getEventStoryCandidates.mock.calls.filter(
        (call) => call[3]?.includeLandmarks === false && call[3]?.after,
      );
      expect(pagedCalls).toHaveLength(1);
      expect(pagedCalls[0][3]?.after).toEqual({
        localDateTime: page1.at(-1)!.localDateTimeCursor,
        id: page1.at(-1)!.id,
      });
      const created = mocks.memory.create.mock.calls
        .map(([memory]) => memory)
        .filter((memory) => memory.type === MemoryType.EventStory);
      expect(created).toHaveLength(1);
      expect(created[0].data).toMatchObject({
        startDate: '2024-06-01',
        endDate: '2024-06-02',
        dayCount: 2,
        assetCount: 9,
        storyCategory: 'backfill',
      });
    });

    it('preserves full holiday prefix and continuous multi-page trips across >15,000 paged candidates', async () => {
      const xmasStart = Date.UTC(2024, 11, 25, 0, 0, 0);
      const christmas15001 = Array.from({ length: 15_001 }, (_, index) => {
        const dt = new Date(xmasStart + index * 1000);
        return {
          id: `xmas-${String(index).padStart(5, '0')}`,
          localDateTime: dt,
          localDateTimeCursor: `${dt.toISOString().slice(0, -1)}000Z`,
          city: 'Aspen',
          state: 'Colorado',
          country: 'United States',
          latitude: 39.19,
          longitude: -106.82,
        };
      });
      const tripStart = Date.UTC(2024, 5, 1, 0, 0, 0);
      const trip16000 = Array.from({ length: 16_000 }, (_, index) => {
        const dt = new Date(tripStart + index * 20_000);
        return {
          id: `trip-${String(index).padStart(5, '0')}`,
          localDateTime: dt,
          localDateTimeCursor: `${dt.toISOString().slice(0, -1)}000Z`,
          city: 'Kyoto',
          state: 'Kyoto',
          country: 'Japan',
          latitude: 35.01,
          longitude: 135.76,
        };
      });
      const all = [...trip16000, ...christmas15001];

      mocks.asset.getEventStoryCandidates.mockImplementation((_owner, from, to, options) => {
        if (options?.includeLandmarks !== false) {
          return Promise.resolve([] as never);
        }
        const filtered = all.filter((candidate) => {
          const ts = candidate.localDateTime.getTime();
          if (ts < from.getTime() || ts > to.getTime()) {
            return false;
          }
          if (!options.after) {
            return true;
          }
          return (
            candidate.localDateTimeCursor > options.after.localDateTime ||
            (candidate.localDateTimeCursor === options.after.localDateTime && candidate.id > options.after.id)
          );
        });
        return Promise.resolve(filtered.slice(0, options.limit) as never);
      });

      await sut.onMemoriesCreate();

      const created = mocks.memory.create.mock.calls
        .map(([memory, assets]) => ({ memory, assets }))
        .filter(({ memory }) => memory.type === MemoryType.EventStory);
      const christmas = created.find(
        ({ memory }) => (memory.data as { holidayKind?: string }).holidayKind === 'christmas',
      );
      const trip = created.find(
        ({ memory }) => (memory.data as { storyCategory?: string }).storyCategory === 'backfill',
      );

      expect(christmas?.memory.memoryAt).toBe(christmas15001[0].localDateTime.toISOString());
      expect(christmas?.memory.showAt).toBe(christmas15001[15_000].localDateTime.toISOString());
      expect(christmas?.memory.data).toMatchObject({ assetCount: 751, startDate: '2024-12-25', endDate: '2024-12-25' });
      expect(christmas?.assets.has(christmas15001[0].id)).toBe(true);

      expect(trip?.memory.memoryAt).toBe(trip16000[0].localDateTime.toISOString());
      expect(trip?.memory.showAt).toBe(trip16000[15_999].localDateTime.toISOString());
      expect(trip?.memory.data).toMatchObject({
        assetCount: 16_000,
        startDate: '2024-06-01',
        endDate: '2024-06-04',
        dayCount: 4,
      });
    });
  });
});
