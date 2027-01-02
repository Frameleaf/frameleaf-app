import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { QueueExecution } from 'src/queue/types.js';
import * as assetIdsMod from 'src/dtos/asset-ids.response.dto.js';
import { SystemConfig, UserVisibility } from 'src/dtos/config.dto.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { PERSON_NOTES_MAX_LENGTH, PeopleUpdateDto, PersonUpdateDto, mapFaces, mapPerson } from 'src/dtos/person.dto.js';
import {
  AssetFileType,
  AssetVisibility,
  CacheControl,
  JobName,
  JobStatus,
  MlWorkload,
  SourceType,
  SystemMetadataKey,
  UserMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { EyeScoresUnavailableError } from 'src/repositories/machine-learning.repository.js';
import { EYE_SCORE_VERSION, PersonService } from 'src/services/person.service.js';
import { getFaceSourceRevision } from 'src/utils/face-source.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { emptyHiddenContentFilter } from 'src/utils/hidden-content.js';
import * as assetFaceFactoryMod from 'test/factories/asset-face.factory.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as personGroupFactoryMod from 'test/factories/person-group.factory.js';
import * as personFactoryMod from 'test/factories/person.factory.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import * as authFixtureMod from 'test/fixtures/auth.stub.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import * as configStubMod from 'test/fixtures/system-config.stub.js';
import * as testMappersMod from 'test/mappers.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const { BulkIdErrorReason } = assetIdsMod;
const { AssetFaceFactory } = assetFaceFactoryMod;
const { AssetFactory } = assetFactoryMod;
const { AuthFactory } = authFactoryMod;
const { PersonFactory } = personFactoryMod;
const { PersonGroupFactory } = personGroupFactoryMod;
const { UserFactory } = userFactoryMod;
const { authStub } = authFixtureMod;
const { systemConfigStub } = configStubMod;
const { getAsDetectedFace, getForAsset, getForAssetFace } = testMappersMod;
const { getForDetectedFaces, getForFaceSearch, getForFacialRecognitionJob } = testMappersMod;
const { newDate, newUuid } = smallFactoryMod;

/** Wraps a query selection fixture with a chainable `clearOrderBy()` stub. */
const orderable = <T extends object>(selection: T) => {
  const handle: T & { clearOrderBy: () => unknown } = { ...selection, clearOrderBy: () => handle };
  return handle;
};

const emptyProfileFields = {
  deathDate: null,
  notes: null,
  birthDatePrecision: null,
  deathDatePrecision: null,
};
const idleJobCounts = { active: 1, waiting: 0, paused: 0, completed: 0, failed: 0, delayed: 0 };
const wrapFaceSelection = (selected: unknown[]) => ({
  clearSelect: () => ({ select: () => ({ selected }) }),
});
describe('PersonService suite', suiteBlock_1);
function suiteBlock_1() {
  let sut: PersonService, mocks: ServiceMocks;
  let service: PersonService, deps: ServiceMocks;
  const initHarness = () => {
    const harness = newTestService(PersonService);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    // FL-57 defaults: no recorded decisions, and recognition's assignment lands
    deps.person.getReferenceFaces.mockResolvedValue([]);
    deps.person.getAssetIdsForPeople.mockResolvedValue([]);
    deps.person.getOrphanedFaceCorrections.mockResolvedValue([]);
    deps.person.getFaceDecisionChecksums.mockResolvedValue(new Map());
    deps.person.moveDetectedFace.mockResolvedValue([]);
    // imported faces arrive without an embedding
    deps.person.getUnembeddedFaceIds.mockImplementation((ids) => Promise.resolve(new Set(ids)));
    deps.person.recordFaceCorrections.mockResolvedValue([]);
    // FL-326: no person copies follow anyone unless a test says so
    deps.partnerOrigin.getPersonFollowers.mockResolvedValue([]);
    deps.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => write());
    deps.partnerOrigin.withPersonOrigin.mockImplementation(async (_owner, _group, write) => write(undefined));
    deps.person.hasFaces.mockResolvedValue(true);
    deps.person.reassignFaces.mockResolvedValue({ faceIds: ['face'], videoFaceIds: [] });
    deps.person.withMergeWrite.mockImplementation(async (write) => write());
    deps.person.createRelationships.mockResolvedValue([]);
    deps.person.reanchorMergeVerdicts.mockResolvedValue(0);
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);

  it('finishes naming the other people when one fails (names from iCloud)', async () => {
    mocks.partnerOrigin.getPersonFollowers.mockResolvedValue([]);
    mocks.person.getAssetIdsForPeople.mockResolvedValue(['photo']);
    mocks.event.emit.mockRejectedValueOnce(new Error('database away'));

    await sut.onPeopleNamed('owner', ['one', 'two']);

    expect(mocks.event.emit).toHaveBeenCalledWith('PersonNamed', { ownerId: 'owner', personGroupId: 'two' });
    expect(mocks.partnerOrigin.getPersonFollowers).toHaveBeenCalledWith('owner', 'two');
    expect(mocks.job.queueAll).toHaveBeenCalledWith([
      { name: JobName.SidecarWrite, data: { id: 'photo', facesOnly: true } },
    ]);
    expect(mocks.job.queue).toHaveBeenCalledWith({
      name: JobName.PersonIdentityRefresh,
      data: { ownerId: 'owner', personGroupIds: ['one', 'two'] },
    });
  });
  function specCase_2() {
    expect(service).toBeDefined();
  }

  describe('listing people (getAll)', suiteBlock_3);
  function suiteBlock_3() {
    it('returns both visible and hidden people alongside categories and counts', specCase_4);
    async function specCase_4() {
      const caller = AuthFactory.create();
      const visibleEntry = PersonFactory.create();
      const hiddenEntry = PersonFactory.create({ isHidden: true });
      const categoryId = newUuid();

      const pagePayload = {
        hasNextPage: false,
        items: [
          {
            ...visibleEntry,
            ...emptyProfileFields,
            categoryIds: [categoryId],
            assetCount: 3,
            lastSeenAt: new Date('2026-01-02T03:04:05.000Z'),
          },
          {
            ...hiddenEntry,
            ...emptyProfileFields,
            categoryIds: [],
            assetCount: 1,
            lastSeenAt: new Date('2025-06-07T08:09:10.000Z'),
          },
        ],
      };
      deps.person.getAllForUser.mockResolvedValue(pagePayload);
      deps.person.getListedTotals.mockResolvedValue({ total: 2, hidden: 1 });

      const listing = await service.getAll(caller, { withHidden: true, page: 1, size: 10 });
      expect(listing).toMatchObject({ hasNextPage: false, hidden: 1, total: 2 });
      expect(listing.people).toEqual([
        expect.objectContaining({
          id: visibleEntry.personGroupId,
          isHidden: false,
          categoryIds: [categoryId],
          assetCount: 3,
          lastSeenAt: '2026-01-02T03:04:05.000Z',
        }),
        expect.objectContaining({
          assetCount: 1,
          categoryIds: [],
          id: hiddenEntry.personGroupId,
          isHidden: true,
          lastSeenAt: '2025-06-07T08:09:10.000Z',
        }),
      ]);
      expect(deps.person.getAllForUser).toHaveBeenCalledWith(
        { skip: 0, take: 10 },
        caller.user.id,
        { withHidden: true },
        undefined,
      );
    }

    it('passes a name search and a sort to the list, bringing the counts up to date once (FL-1789)', async () => {
      const auth = AuthFactory.create();
      mocks.person.getAllForUser.mockResolvedValue({ items: [], hasNextPage: false });
      mocks.person.getListedTotals.mockResolvedValue({ total: 3, hidden: 0 });
      mocks.person.syncSummaries.mockResolvedValue('variant-key');

      await sut.getAll(auth, { page: 2, size: 10, name: 'ada', sort: 'recent' });

      expect(mocks.person.getAllForUser).toHaveBeenCalledWith(
        { skip: 10, take: 10 },
        auth.user.id,
        { withHidden: false, name: 'ada', sort: 'recent' },
        'variant-key',
      );
      // the stored counts are brought up to date once, and both reads use that key
      expect(mocks.person.syncSummaries).toHaveBeenCalledOnce();
      expect(mocks.person.getListedTotals).toHaveBeenCalledWith(auth.user.id, {}, 'variant-key');
      expect(mocks.person.getNumberOfPeople).not.toHaveBeenCalled();
    });

    it('lists people for a picker with only what a row needs (FL-1789)', specCase_5);
    async function specCase_5() {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ name: 'Ada', updatedAt: new Date('2026-11-26T10:00:00.000Z') });
      mocks.person.getPickerPage.mockResolvedValue({
        items: [{ personGroupId: person.personGroupId, name: 'Ada', updatedAt: person.updatedAt, assetCount: 7 }],
        hasNextPage: true,
      });

      await expect(sut.getPicker(auth, { page: 1, size: 100, name: 'ad', sort: 'name' })).resolves.toEqual({
        people: [{ id: person.personGroupId, name: 'Ada', updatedAt: '2026-11-26T10:00:00.000Z', assetCount: 7 }],
        hasNextPage: true,
      });
      const pickerFilter = { withHidden: false, name: 'ad', sort: 'name' };
      expect(mocks.person.getPickerPage).toHaveBeenCalledWith({ skip: 0, take: 100 }, auth.user.id, pickerFilter);
    }
    // FL-1408 (M9): an empty People page can say the first scan is still running
    it('says face recognition is still working when nobody has been found and photos still wait', async () => {
      const auth = AuthFactory.create();
      mocks.person.getAllForUser.mockResolvedValue({ items: [], hasNextPage: false });
      mocks.person.getListedTotals.mockResolvedValue({ total: 0, hidden: 0 });
      mocks.assetJob.hasFacesToDetect.mockResolvedValue(true);

      await expect(sut.getAll(auth, { withHidden: true, page: 1, size: 10 })).resolves.toEqual({
        hasNextPage: false,
        total: 0,
        hidden: 0,
        people: [],
        scanning: true,
      });
      expect(mocks.assetJob.hasFacesToDetect).toHaveBeenCalledWith(auth.user.id);

      mocks.assetJob.hasFacesToDetect.mockResolvedValue(false);
      await expect(sut.getAll(auth, { withHidden: true, page: 1, size: 10 })).resolves.toEqual({
        hasNextPage: false,
        total: 0,
        hidden: 0,
        people: [],
      });
    });

    it('does not say so with face recognition turned off, or once somebody has been found', async () => {
      const auth = AuthFactory.create();
      mocks.person.getAllForUser.mockResolvedValue({ items: [], hasNextPage: false });
      mocks.person.getListedTotals.mockResolvedValue({ total: 0, hidden: 0 });
      mocks.assetJob.hasFacesToDetect.mockResolvedValue(true);
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { enabled: false } });
      await expect(sut.getAll(auth, { withHidden: true, page: 1, size: 10 })).resolves.not.toHaveProperty('scanning');

      mocks.systemMetadata.get.mockResolvedValue({});
      mocks.person.getListedTotals.mockResolvedValue({ total: 0, hidden: 1 });
      await expect(sut.getAll(auth, { withHidden: true, page: 1, size: 10 })).resolves.not.toHaveProperty('scanning');
      expect(mocks.assetJob.hasFacesToDetect).not.toHaveBeenCalled();
    });

    it('returns visible people ordered with favorites first', specCase_6);
    async function specCase_6() {
      const caller = AuthFactory.create();
      const starred = PersonFactory.create({ isFavorite: true });
      const regular = PersonFactory.create();
      const orderedPage = {
        hasNextPage: false,
        items: [
          {
            ...starred,
            ...emptyProfileFields,
            categoryIds: [],
            assetCount: 2,
            lastSeenAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          {
            ...regular,
            ...emptyProfileFields,
            categoryIds: [],
            assetCount: 5,
            lastSeenAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
      };
      deps.person.getAllForUser.mockResolvedValue(orderedPage);
      deps.person.getListedTotals.mockResolvedValue({ total: 2, hidden: 1 });

      const listing = await service.getAll(caller, { withHidden: false, page: 1, size: 10 });
      expect(listing).toMatchObject({ hasNextPage: false, total: 2, hidden: 1 });
      expect(listing.people).toEqual([
        expect.objectContaining({ id: starred.personGroupId, isFavorite: true }),
        expect.objectContaining({ id: regular.personGroupId, isFavorite: false }),
      ]);
      expect(deps.person.getAllForUser).toHaveBeenCalledWith(
        { skip: 0, take: 10 },
        caller.user.id,
        { withHidden: false },
        undefined,
      );
    }
  }
  describe('setMergeVerdict', () => {
    const low = '00000000-0000-4000-8000-000000000001';
    const high = '00000000-0000-4000-8000-000000000002';

    it('should store the pair in id order whichever way it is given', async () => {
      const auth = AuthFactory.create();
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set([high]));
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set([low]));
      mocks.person.setMergeVerdict.mockResolvedValue({ verdict: 'later', createdAt: new Date('2026-09-24T00:00:00Z') });

      await expect(sut.setMergeVerdict(auth, { personId: high, suggestionId: low, verdict: 'later' })).resolves.toEqual(
        {
          personId: low,
          suggestionId: high,
          verdict: 'later',
          createdAt: '2026-09-24T00:00:00.000Z',
        },
      );
      expect(mocks.person.setMergeVerdict).toHaveBeenCalledWith(auth.user.id, low, high, 'later');
    });

    it('should require access to both people', async () => {
      const auth = AuthFactory.create();
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set([low]));
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set());

      await expect(
        sut.setMergeVerdict(auth, { personId: low, suggestionId: high, verdict: 'different' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.person.setMergeVerdict).not.toHaveBeenCalled();
    });

    it('should reject a pair of the same person', async () => {
      const auth = AuthFactory.create();
      await expect(
        sut.setMergeVerdict(auth, { personId: low, suggestionId: low, verdict: 'different' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should store "ignore" as the person paired with itself', async () => {
      const auth = AuthFactory.create();
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set([low]));
      mocks.person.setMergeVerdict.mockResolvedValue({
        verdict: 'ignore',
        createdAt: new Date('2026-09-24T00:00:00Z'),
      });

      await expect(sut.setMergeVerdict(auth, { personId: low, suggestionId: low, verdict: 'ignore' })).resolves.toEqual(
        { personId: low, suggestionId: low, verdict: 'ignore', createdAt: '2026-09-24T00:00:00.000Z' },
      );
      expect(mocks.person.setMergeVerdict).toHaveBeenCalledWith(auth.user.id, low, low, 'ignore');
    });
  });

  describe('deleteMergeVerdict', () => {
    it('should answer 404 when there was no verdict', async () => {
      const auth = AuthFactory.create();
      const [low, high] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set([low]));
      mocks.access.person.checkOwnerAccess.mockResolvedValueOnce(new Set([high]));
      mocks.person.deleteMergeVerdict.mockResolvedValue(false);

      await expect(sut.deleteMergeVerdict(auth, { personId: low, suggestionId: high })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.deleteMergeVerdict).toHaveBeenCalledWith(auth.user.id, low, high);
    });
  });

  describe('getMergeSuggestions', () => {
    it('should suggest pairs under the facial-recognition distance and drop the rest', async () => {
      const auth = AuthFactory.create();
      const [alice, bob] = [
        PersonFactory.create({ name: 'Alice', ownerId: auth.user.id }),
        PersonFactory.create({ name: 'Bob', ownerId: auth.user.id }),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { maxDistance: 0.5 } } });
      mocks.person.getMergeSuggestions.mockResolvedValue([
        { personId: alice.personGroupId, suggestionId: bob.personGroupId, distance: 0.42 },
      ]);
      mocks.person.getForMergePerson.mockResolvedValue([alice, bob]);

      await expect(sut.getMergeSuggestions(auth)).resolves.toEqual({
        suggestions: [
          {
            person: expect.objectContaining({ id: alice.personGroupId, name: 'Alice' }),
            suggestion: expect.objectContaining({ id: bob.personGroupId, name: 'Bob' }),
            distance: 0.42,
            personEvidence: null,
            suggestionEvidence: null,
          },
        ],
      });
      expect(mocks.person.getMergeSuggestions).toHaveBeenCalledWith(auth.user.id, { maxDistance: 0.5, limit: 20 });
      // FL-1790: reading writes nothing; the pairs are worked out by a job
      expect(mocks.person.refreshMergeCandidates).not.toHaveBeenCalled();
      expect(mocks.person.reanchorMergeVerdicts).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueOutsideRun).not.toHaveBeenCalled();
    });

    it('reads every reference photo for the face boxes in one query (FL-1790)', async () => {
      const auth = AuthFactory.create();
      const [alice, bob] = [
        PersonFactory.create({ ownerId: auth.user.id }),
        PersonFactory.create({ ownerId: auth.user.id }),
      ];
      const [aliceAssetId, bobAssetId] = [newUuid(), newUuid()];
      const box = {
        imageWidth: 100,
        imageHeight: 100,
        boundingBoxX1: 10,
        boundingBoxY1: 20,
        boundingBoxX2: 30,
        boundingBoxY2: 40,
      };
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { maxDistance: 0.5 } } });
      mocks.person.getMergeSuggestions.mockResolvedValue([
        { personId: alice.personGroupId, suggestionId: bob.personGroupId, distance: 0.42 },
      ]);
      mocks.person.getForMergePerson.mockResolvedValue([alice, bob]);
      mocks.person.getReferenceFaces.mockResolvedValue([
        { personGroupId: alice.personGroupId, faceId: newUuid(), assetId: aliceAssetId, ...box },
        { personGroupId: bob.personGroupId, faceId: newUuid(), assetId: bobAssetId, ...box },
      ]);
      mocks.person.getAssetsForFaceBoxes.mockResolvedValue(
        [aliceAssetId, bobAssetId].map((id) => ({
          id,
          exifImageWidth: 100,
          exifImageHeight: 100,
          orientation: null,
          edits: [],
        })),
      );

      const { suggestions } = await sut.getMergeSuggestions(auth);

      expect(mocks.person.getAssetsForFaceBoxes).toHaveBeenCalledExactlyOnceWith([aliceAssetId, bobAssetId]);
      expect(mocks.asset.getForFaces).not.toHaveBeenCalled();
      expect(suggestions[0].personEvidence).toMatchObject({ assetId: aliceAssetId, box: { x: 0.1, y: 0.2 } });
      expect(suggestions[0].suggestionEvidence).toMatchObject({
        assetId: bobAssetId,
        box: { width: 0.2, height: 0.2 },
      });
    });

    it('should return no suggestions when nothing is close enough', async () => {
      const auth = AuthFactory.create();
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { maxDistance: 0.5 } } });
      mocks.person.getMergeSuggestions.mockResolvedValue([]);

      await expect(sut.getMergeSuggestions(auth)).resolves.toEqual({ suggestions: [] });
      expect(mocks.person.getForMergePerson).not.toHaveBeenCalled();
    });
  });

  describe('undo origin admission', () => {
    it.each(['busy', 'undone', 'already-undone', 'face-changed'] as const)(
      'handles %s undo inside origin admission',
      async (outcome) => {
        const face = AssetFaceFactory.create({ personGroupId: null, deletedAt: null });
        const asset = AssetFactory.create({ id: face.assetId });
        const auth = AuthFactory.create();
        const id = newUuid();
        mocks.person.getFaceCorrection.mockResolvedValue({
          id,
          ownerId: auth.user.id,
          actorId: auth.user.id,
          action: 'unassign',
          faceId: face.id,
          assetId: asset.id,
          assetChecksum: asset.checksum,
          boxX1: 0.1,
          boxY1: 0.2,
          boxX2: 0.3,
          boxY2: 0.4,
          fromPersonId: null,
          toPersonId: null,
          fromPersonName: null,
          toPersonName: null,
          createdAt: newDate(),
          undoneAt: null,
        });
        mocks.asset.getById.mockResolvedValue(getForAsset(asset));
        mocks.person.getAllFacesOfAsset.mockResolvedValue([face]);
        mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
        mocks.person.undoFaceCorrection.mockResolvedValue(outcome === 'busy' ? 'undone' : outcome);
        mocks.person.getVisibleEvidenceAssetIds.mockResolvedValue(new Set([asset.id]));
        let committed = false;
        mocks.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => {
          if (outcome === 'busy') throw new Error('origin busy');
          const result = await write();
          expect(mocks.partnerOrigin.markOverridden).toHaveBeenCalledWith('asset', [asset.id], ['faces'], auth.user.id);
          committed = true;
          return result;
        });
        mocks.job.queue.mockImplementation(() => {
          expect(committed).toBe(true);
          return Promise.resolve(undefined as never);
        });
        if (outcome === 'undone') {
          await expect(sut.undoCorrection(auth, id)).resolves.toMatchObject({ id, undoneAt: expect.any(String) });
          expect(committed).toBe(true);
          expect(mocks.job.queue).toHaveBeenCalled();
        } else {
          if (outcome === 'busy') {
            await expect(sut.undoCorrection(auth, id)).rejects.toThrow('origin busy');
            expect(mocks.person.undoFaceCorrection).not.toHaveBeenCalled();
          } else await expect(sut.undoCorrection(auth, id)).rejects.toBeInstanceOf(ConflictException);
          expect(mocks.partnerOrigin.markOverridden).not.toHaveBeenCalled();
          expect(mocks.job.queue).not.toHaveBeenCalled();
        }
      },
    );
  });

  describe('getCorrectionHistory', () => {
    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      await expect(sut.getCorrectionHistory(auth, person.personGroupId, { page: 1, size: 25 })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it("should page the owner's decisions and leave out evidence that can no longer be shown", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, name: 'Alice' });
      const shown = newUuid();
      const revoked = newUuid();
      const entry = (assetId: string, id = newUuid()) => ({
        id,
        ownerId: auth.user.id,
        actorId: auth.user.id,
        action: 'reassign' as const,
        faceId: newUuid(),
        assetId,
        assetChecksum: null,
        boxX1: 0.1,
        boxY1: 0.2,
        boxX2: 0.3,
        boxY2: 0.4,
        fromPersonId: null,
        toPersonId: person.personGroupId,
        fromPersonName: null,
        toPersonName: 'Alice',
        createdAt: newDate(),
        undoneAt: null,
      });

      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getFaceCorrections.mockResolvedValue({ items: [entry(shown), entry(revoked)], hasNextPage: true });
      mocks.person.getForMergePerson.mockResolvedValue([person]);
      mocks.person.getVisibleEvidenceAssetIds.mockResolvedValue(new Set([shown]));
      mocks.asset.getForFaces.mockResolvedValue({
        exifImageWidth: 1000,
        exifImageHeight: 1000,
        orientation: null,
        edits: [],
      } as never);

      const result = await sut.getCorrectionHistory(auth, person.personGroupId, { page: 2, size: 2 });
      expect(mocks.person.getFaceCorrections).toHaveBeenCalledWith(auth.user.id, person.personGroupId, {
        take: 2,
        skip: 2,
      });
      expect(result.hasNextPage).toBe(true);
      expect(result.corrections[0]).toEqual(
        expect.objectContaining({
          action: 'reassign',
          toPerson: { id: person.personGroupId, name: 'Alice', exists: true },
          evidence: expect.objectContaining({ assetId: shown }),
          evidenceRevoked: false,
          undoable: true,
        }),
      );
      expect(result.corrections[1]).toEqual(expect.objectContaining({ evidence: null, evidenceRevoked: true }));
    });
  });

  describe('face origin admission', () => {
    it('commits a correction and its override before dispatching follow-ups', async () => {
      const face = AssetFaceFactory.create();
      const auth = AuthFactory.create();
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceForCorrection.mockResolvedValue(getForAssetFace(face));
      mocks.person.correctFace.mockResolvedValue(1);
      mocks.asset.getForFaces.mockResolvedValue({
        edits: [],
        exifImageWidth: 100,
        exifImageHeight: 100,
        orientation: '1',
      });
      let committed = false;
      mocks.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => {
        const result = await write();
        expect(mocks.person.correctFace).toHaveBeenCalled();
        expect(mocks.person.recordFaceCorrections).toHaveBeenCalled();
        expect(mocks.partnerOrigin.markOverridden).toHaveBeenCalledWith(
          'asset',
          [face.assetId],
          ['faces'],
          auth.user.id,
        );
        committed = true;
        return result;
      });
      mocks.job.queue.mockImplementation(() => {
        expect(committed).toBe(true);
        return Promise.resolve(undefined as never);
      });
      await sut.correctFace(auth, face.id, { expectedRevision: face.updateId, hidden: true });
      expect(committed).toBe(true);
      expect(mocks.job.queue).toHaveBeenCalled();
    });

    it.each(['create', 'correct', 'soft delete', 'force delete'] as const)(
      'admits %s before face mutations',
      async (action) => {
        const face = AssetFaceFactory.create();
        const asset = AssetFactory.create({ id: face.assetId });
        const person = PersonFactory.create();
        const auth = AuthFactory.create();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
        mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
        mocks.asset.getById.mockResolvedValue(getForAsset(asset));
        mocks.person.getByGroupId.mockResolvedValue(person);
        mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
        mocks.person.getFaceForCorrection.mockResolvedValue(getForAssetFace(face));
        mocks.person.correctFace.mockResolvedValue(1);
        mocks.partnerOrigin.withOriginEdit.mockRejectedValue(new Error('origin busy'));
        const edit =
          action === 'create'
            ? sut.createFace(auth, {
                assetId: asset.id,
                personId: person.personGroupId,
                imageWidth: 100,
                imageHeight: 100,
                x: 10,
                y: 10,
                width: 10,
                height: 10,
              })
            : action === 'correct'
              ? sut.correctFace(auth, face.id, { expectedRevision: face.updateId, hidden: true })
              : sut.deleteFace(auth, face.id, { force: action === 'force delete' });
        await expect(edit).rejects.toThrow('origin busy');
        expect(mocks.person.createAssetFace).not.toHaveBeenCalled();
        expect(mocks.person.correctFace).not.toHaveBeenCalled();
        expect(mocks.person.softDeleteAssetFaces).not.toHaveBeenCalled();
        expect(mocks.person.deleteAssetFace).not.toHaveBeenCalled();
        expect(mocks.person.recordFaceCorrections).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      },
    );
  });

  describe('deleteFace', () => {
    it("should check the caller's own face access with the session's elevation", async () => {
      const face = AssetFaceFactory.create();
      const ordinary = AuthFactory.create();
      const elevated = AuthFactory.from().session({ hasElevatedPermission: true }).build();

      await expect(sut.deleteFace(ordinary, face.id, { force: false })).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.person.checkFaceOwnerAccess).toHaveBeenLastCalledWith(
        ordinary.user.id,
        new Set([face.id]),
        undefined,
        false,
      );

      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceById.mockResolvedValue({ ...face, person: null });
      await expect(sut.deleteFace(elevated, face.id, { force: false })).resolves.toBeUndefined();
      expect(mocks.access.person.checkFaceOwnerAccess).toHaveBeenLastCalledWith(
        elevated.user.id,
        new Set([face.id]),
        undefined,
        true,
      );
      expect(mocks.person.softDeleteAssetFaces).toHaveBeenCalledWith(face.id);
    });

    it("makes a partner copy's faces its owner's own (FL-326)", async () => {
      const face = AssetFaceFactory.create();
      const auth = AuthFactory.create();
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceById.mockResolvedValue({ ...face, person: null });
      mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue([face.assetId]);

      await sut.deleteFace(auth, face.id, { force: false });

      expect(mocks.partnerOrigin.markOverridden).toHaveBeenCalledWith('asset', [face.assetId], ['faces'], auth.user.id);
      expect(mocks.partnerOrigin.markOverridden).toHaveBeenCalledOnce();
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PartnerPropagate, data: { kind: 'asset', sourceId: face.assetId, fields: ['faces'] } },
      ]);
    });
  });

  describe('fetching a single person (getById)', suiteBlock_7);
  function suiteBlock_7() {
    it('enforces owner read access on getById', specCase_8);
    async function specCase_8() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      deps.person.getByGroupId.mockResolvedValue(target);
      await expect(service.getById(caller, target.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }

    it('throws NotFoundException when the person record is missing', specCase_9);
    async function specCase_9() {
      const caller = AuthFactory.create();
      const missingId = 'missing-person';
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([missingId]));

      await expect(service.getById(caller, missingId)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([missingId]));
    }
    it("returns the owner's categories for their own person (FL-874)", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });
      const categoryIds = [newUuid()];
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getPersonCategoryIds.mockResolvedValue(categoryIds);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ categoryIds });
      expect(mocks.person.getPersonCategoryIds).toHaveBeenCalledWith(person);
    });

    it('never returns categories for a person the caller does not own (FL-874)', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: newUuid() });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getPersonCategoryIds.mockResolvedValue([newUuid()]);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      const result = await sut.getById(auth, person.personGroupId);
      expect(result).not.toHaveProperty('categoryIds');
      expect(mocks.person.getPersonCategoryIds).not.toHaveBeenCalled();
    });

    it("carries the person's family on the single-person read only (FL-842)", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });
      const mum = PersonFactory.create({ ownerId: auth.user.id, name: 'Mum' });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getRelationships.mockResolvedValue([
        {
          personGroupId: mum.personGroupId,
          relatedPersonGroupId: person.personGroupId,
          kind: 'parent',
          parentRole: 'mother',
        },
      ]);
      mocks.person.getOwnPeople.mockResolvedValue([mum]);
      mocks.access.person.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));

      const result = await sut.getById(auth, person.personGroupId);

      expect(result.relationships?.parents).toEqual([
        { person: expect.objectContaining({ id: mum.personGroupId, name: 'Mum' }), parentRole: 'mother' },
      ]);
    });

    it('returns the mapped person DTO for an authorized lookup', specCase_10);
    async function specCase_10() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      const result = await service.getById(caller, target.personGroupId);
      expect(result).toEqual(expect.objectContaining({ id: target.personGroupId }));
      expect(deps.person.getByGroupId).toHaveBeenCalledWith({
        ownerId: caller.user.id,
        personGroupId: target.personGroupId,
      });
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
  }
  // FL-37: the featured-photo picker marks the photo the person's featured face is in
  describe('featuredAssetId', () => {
    const setup = (asset: { deletedAt?: Date | null; visibility?: AssetVisibility } | undefined) => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ faceAssetId: 'face-1' });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getFeaturedAsset.mockResolvedValue(
        asset && ({ id: 'asset-1', visibility: AssetVisibility.Timeline, deletedAt: null, ...asset } as never),
      );
      return { auth, person };
    };

    it("names the photo of the owner's featured face", async () => {
      const { auth, person } = setup({});
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: 'asset-1' });
      // only a photo the person's owner owns (the repository filters on it)
      expect(mocks.person.getFeaturedAsset).toHaveBeenCalledWith('face-1', person.ownerId);
    });

    it("names no photo when the featured face is on another account's photo", async () => {
      // a person group spans a cluster's accounts; the owner-filtered read finds nothing
      const { auth, person } = setup(undefined);
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: null });
      expect(mocks.person.getFeaturedAsset).toHaveBeenCalledWith('face-1', person.ownerId);
    });

    it('names no photo the session hides as NSFW, as the thumbnail does', async () => {
      const { person } = setup({});
      const auth = { ...AuthFactory.create(), hideNsfwAssets: true };
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: null });
      expect(mocks.access.person.checkFaceOwnerAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set(['face-1']),
        auth.hiddenContent ?? true,
      );

      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set(['face-1']));
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: 'asset-1' });
    });

    it('names an archived photo too', async () => {
      const { auth, person } = setup({ visibility: AssetVisibility.Archive });
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: 'asset-1' });
    });

    it('names no photo that was trashed, hidden or moved to Locked, and none without a featured face', async () => {
      for (const asset of [
        { deletedAt: new Date() },
        { visibility: AssetVisibility.Hidden },
        { visibility: AssetVisibility.Locked },
        undefined,
      ]) {
        const { auth, person } = setup(asset);
        await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: null });
      }
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ faceAssetId: null });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getFeaturedAsset.mockClear();
      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({ featuredAssetId: null });
      expect(mocks.person.getFeaturedAsset).not.toHaveBeenCalled();
    });

    it("answers another account's person as missing, never with its featured photo", async () => {
      const { auth, person } = setup({});
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.getById(auth, person.personGroupId)).rejects.toThrow();
      expect(mocks.person.getFeaturedAsset).not.toHaveBeenCalled();
    });

    it('names the newly chosen photo after a featured-photo change', async () => {
      const { auth, person } = setup({});
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.person.getForFeatureFaceUpdate.mockResolvedValue({
        id: 'face-1',
        ownerId: auth.user.id,
        visibility: AssetVisibility.Timeline,
      } as never);
      mocks.person.update.mockResolvedValue({ ...person, faceAssetId: 'face-1' });

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: asset.id })).resolves.toMatchObject({
        featuredAssetId: 'asset-1',
      });
    });
  });

  describe('serving thumbnails (getThumbnail)', suiteBlock_11);
  function suiteBlock_11() {
    it('withholds a stale thumbnail whose featured face is outside personal media', async () => {
      const person = PersonFactory.create({ faceAssetId: newUuid() });
      const auth = AuthFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getFeaturedAsset.mockResolvedValue(undefined);
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
    });
    it('rejects thumbnail downloads without owner read access', specCase_12);
    async function specCase_12() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      deps.person.getByGroupId.mockResolvedValue(target);
      await expect(service.getThumbnail(caller, target.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.storage.createReadStream).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
    it('throws NotFoundException when thumbnail lookup misses the person', specCase_13);
    async function specCase_13() {
      const caller = AuthFactory.create();
      const missingId = 'missing-thumb';
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([missingId]));
      await expect(service.getThumbnail(caller, missingId)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.storage.createReadStream).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([missingId]));
    }
    it('throws NotFoundException when thumbnailPath is empty', specCase_14);
    async function specCase_14() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create({ thumbnailPath: '' });
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      await expect(service.getThumbnail(caller, target.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.storage.createReadStream).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }

    it('returns a JPEG FileDownloadResponse for an existing thumbnail', specCase_15);
    async function specCase_15() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();

      deps.person.getByGroupId.mockResolvedValue(target);
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));

      const response = await service.getThumbnail(caller, target.personGroupId);
      const expected = new FileDownloadResponse({
        cacheControl: CacheControl.PrivateWithoutCache,
        contentType: 'image/jpeg',
        path: target.thumbnailPath,
      });
      expect(response).toEqual(expected);
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }

    it('serves it as immutable only when the URL carries the current updatedAt (FL-1788)', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ updatedAt: new Date('2026-11-26T10:00:00.000Z') });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      const cacheControlFor = async (updatedAt?: string) =>
        (await sut.getThumbnail(auth, person.personGroupId, { updatedAt })).cacheControl;
      await expect(cacheControlFor('2026-11-26T10:00:00.000Z')).resolves.toBe(CacheControl.PrivateImmutable);
      // an older URL (the featured photo changed since) and a bare URL keep revalidating
      await expect(cacheControlFor('2026-11-25T10:00:00.000Z')).resolves.toBe(CacheControl.PrivateWithoutCache);
      await expect(cacheControlFor()).resolves.toBe(CacheControl.PrivateWithoutCache);
    });
  }
  describe('updating a person (update)', suiteBlock_16);
  function suiteBlock_16() {
    describe('linking to an account (FL-856)', () => {
      const setup = (linkedUserId: string | null = null) => {
        const auth = AuthFactory.create();
        const person = PersonFactory.create({ ownerId: auth.user.id, linkedUserId, name: 'Alex' });
        mocks.person.getByGroupId.mockResolvedValue(person);
        mocks.person.update.mockImplementation((value) => Promise.resolve({ ...person, ...value } as never));
        mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
        mocks.person.getLinkedPersonGroupId.mockResolvedValue(undefined);
        mocks.smartAlbum.getPersonAlbum.mockResolvedValue(undefined);
        return { auth, person };
      };

      it('links the person to a visible account and returns its name and picture, never its email', async () => {
        const { auth, person } = setup();
        const alex = UserFactory.create({ name: 'Alex T', email: 'alex@example.com' });
        mocks.user.get.mockResolvedValue(alex as never);
        mocks.systemMetadata.get.mockResolvedValue({ server: { userVisibility: UserVisibility.Everyone } });

        const result = await sut.update(auth, person.personGroupId, { linkedUserId: alex.id });

        expect(mocks.person.update).toHaveBeenCalledWith(expect.objectContaining({ linkedUserId: alex.id }));
        expect(result.linkedUser).toEqual({
          id: alex.id,
          name: 'Alex T',
          profileImagePath: alex.profileImagePath,
          avatarColor: expect.any(String),
          profileChangedAt: expect.any(String),
        });
        expect(JSON.stringify(result)).not.toContain('alex@example.com');
      });

      it('links the person to the owner themselves, whoever else they can see', async () => {
        const { auth, person } = setup();
        mocks.user.get.mockResolvedValue(UserFactory.create({ id: auth.user.id }) as never);
        mocks.systemMetadata.get.mockResolvedValue({ server: { userVisibility: UserVisibility.Nobody } });

        await sut.update(auth, person.personGroupId, { linkedUserId: auth.user.id });

        expect(mocks.person.update).toHaveBeenCalledWith(expect.objectContaining({ linkedUserId: auth.user.id }));
      });

      it('refuses an account the owner cannot see on this server', async () => {
        const { auth, person } = setup();
        const stranger = UserFactory.create();
        mocks.user.get.mockResolvedValue(stranger as never);
        mocks.user.getVisibleUsers.mockResolvedValue([]);
        mocks.systemMetadata.get.mockResolvedValue({ server: { userVisibility: UserVisibility.SharedWith } });

        await expect(sut.update(auth, person.personGroupId, { linkedUserId: stranger.id })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(mocks.person.update).not.toHaveBeenCalled();
      });

      it("refuses an account already linked to another of the owner's people", async () => {
        const { auth, person } = setup();
        const alex = UserFactory.create();
        mocks.user.get.mockResolvedValue(alex as never);
        mocks.systemMetadata.get.mockResolvedValue({ server: { userVisibility: UserVisibility.Everyone } });
        mocks.person.getLinkedPersonGroupId.mockResolvedValue(newUuid());

        await expect(sut.update(auth, person.personGroupId, { linkedUserId: alex.id })).rejects.toThrow(
          'already linked',
        );
        expect(mocks.person.update).not.toHaveBeenCalled();
      });

      it("refuses a link from anyone but the person's owner", async () => {
        const auth = AuthFactory.create();
        const person = PersonFactory.create({ ownerId: newUuid() });
        mocks.person.getByGroupId.mockResolvedValue(person);
        mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

        await expect(sut.update(auth, person.personGroupId, { linkedUserId: auth.user.id })).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(mocks.person.update).not.toHaveBeenCalled();
      });

      it('asks for a choice before unlinking while the photos are shared', async () => {
        const { auth, person } = setup(newUuid());
        mocks.user.get.mockResolvedValue(undefined);
        mocks.smartAlbum.getPersonAlbum.mockResolvedValue({ id: newUuid(), albumId: newUuid() });

        await expect(sut.update(auth, person.personGroupId, { linkedUserId: null })).rejects.toThrow(
          'Choose whether to keep the shared album',
        );
        expect(mocks.person.update).not.toHaveBeenCalled();
      });

      it('unlinks and keeps the shared album, which stops updating', async () => {
        const { auth, person } = setup(newUuid());
        const album = { id: newUuid(), albumId: newUuid() };
        mocks.smartAlbum.getPersonAlbum.mockResolvedValue(album);

        const result = await sut.update(auth, person.personGroupId, { linkedUserId: null, keepSharedAlbum: true });

        expect(mocks.smartAlbum.freezePersonAlbum).toHaveBeenCalledWith(album.id);
        expect(mocks.album.deleteCollection).not.toHaveBeenCalled();
        expect(mocks.person.update).toHaveBeenCalledWith(expect.objectContaining({ linkedUserId: null }));
        expect(result.linkedUser).toBeNull();
      });

      it('unlinks and stops sharing: the shared album goes', async () => {
        const { auth, person } = setup(newUuid());
        const album = { id: newUuid(), albumId: newUuid() };
        mocks.smartAlbum.getPersonAlbum.mockResolvedValue(album);

        await sut.update(auth, person.personGroupId, { linkedUserId: null, keepSharedAlbum: false });

        expect(mocks.album.deleteCollection).toHaveBeenCalledWith(album.albumId);
        expect(mocks.smartAlbum.freezePersonAlbum).not.toHaveBeenCalled();
      });

      it('leaves the link alone when it is not sent', async () => {
        const { auth, person } = setup(newUuid());
        mocks.user.get.mockResolvedValue(undefined);

        await sut.update(auth, person.personGroupId, { name: 'Alex' });

        expect(mocks.smartAlbum.getPersonAlbum).not.toHaveBeenCalled();
        expect(mocks.person.update).toHaveBeenCalledWith(expect.objectContaining({ linkedUserId: undefined }));
      });
    });

    it('does not notify workflows when the same birthday is read as separate date objects', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ birthDate: new Date('2000-01-15') });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue({ ...person, birthDate: new Date('2000-01-15') });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      await sut.update(auth, person.personGroupId, { birthDate: '2000-01-15' });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('PersonChanged', expect.anything());
    });
    it('notifies matching workflows after an identity change without depending on enrichment', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ name: 'Before' });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue({ ...person, name: 'After' });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      await sut.update(auth, person.personGroupId, { name: 'After' });
      expect(mocks.event.emit).toHaveBeenCalledWith('PersonChanged', {
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
      });
      mocks.event.emit.mockClear();
      mocks.person.update.mockResolvedValue(person);
      await sut.update(auth, person.personGroupId, { name: person.name });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('PersonChanged', expect.anything());
    });
    it('commits the person value and override before identity jobs', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ name: 'Before' });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue({ ...person, name: 'After' });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      let committed = false;
      mocks.partnerOrigin.withPersonOrigin.mockImplementation(async (_owner, _group, write) => {
        const value = await write(undefined);
        expect(mocks.person.update).toHaveBeenCalled();
        expect(mocks.partnerOrigin.markPersonOverridden).toHaveBeenCalledWith(
          person.ownerId,
          [person.personGroupId],
          ['name'],
        );
        expect(mocks.job.queue).not.toHaveBeenCalled();
        committed = true;
        return value;
      });
      mocks.job.queue.mockImplementation(() => {
        expect(committed).toBe(true);
        return Promise.resolve(undefined as never);
      });
      await sut.update(auth, person.personGroupId, { name: 'After' });
      expect(committed).toBe(true);
      expect(mocks.job.queue).toHaveBeenCalled();
    });

    it('admits the person origin before writing values or override markers', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.partnerOrigin.withPersonOrigin.mockRejectedValue(new Error('origin busy'));
      await expect(sut.update(auth, person.personGroupId, { name: 'Owner choice' })).rejects.toThrow('origin busy');
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.markPersonOverridden).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('enforces owner write permission before updating', specCase_17);
    async function specCase_17() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      deps.person.getByGroupId.mockResolvedValue(target);
      const deniedAttempt = service.update(caller, target.personGroupId, { name: 'Renamed Person' });
      await expect(deniedAttempt).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.person.update).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
    it('rejects updates for an unknown person identifier', specCase_18);
    async function specCase_18() {
      const missingId = 'missing-person-id';
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set());
      const missingAttempt = service.update(authStub.admin, missingId, { name: 'Renamed Person' });
      await expect(missingAttempt).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.person.update).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set([missingId]));
    }
    it('persists a name change for an authorized owner', specCase_19);
    async function specCase_19() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create({ name: 'Renamed Person' });
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.person.update.mockResolvedValue(target);
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      const updated = await service.update(caller, target.personGroupId, { name: 'Renamed Person' });
      expect(updated).toEqual(expect.objectContaining({ id: target.personGroupId, name: 'Renamed Person' }));
      expect(deps.person.update).toHaveBeenCalledWith({
        ownerId: target.ownerId,
        personGroupId: target.personGroupId,
        name: 'Renamed Person',
      });
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
    it("records the owner's edit on a partner copy and pushes it to that person's own copies (FL-326)", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ name: 'Emma' });
      const follower = { ownerId: newUuid(), personGroupId: newUuid(), overriddenFields: [] };
      mocks.partnerOrigin.withPersonOrigin.mockImplementation(async (ownerId, personGroupId, write) =>
        write({
          ...follower,
          ownerId,
          personGroupId,
          sourceOwnerId: person.ownerId,
          sourcePersonGroupId: person.personGroupId,
          following: true,
        } as never),
      );

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue({ ...person, name: 'Em' });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.partnerOrigin.getPersonFollowers.mockImplementation((ownerId) =>
        Promise.resolve(ownerId === person.ownerId ? ([follower] as never) : []),
      );

      await sut.update(auth, person.personGroupId, { name: 'Em' });

      expect(mocks.partnerOrigin.markPersonOverridden).toHaveBeenCalledWith(
        person.ownerId,
        [person.personGroupId],
        ['name'],
      );
      expect(mocks.person.update).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: follower.ownerId, personGroupId: follower.personGroupId }),
      );
    });

    it('does not push a cover or favorite change to copies (FL-326)', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await sut.update(auth, person.personGroupId, { isFavorite: true });

      expect(mocks.partnerOrigin.markPersonOverridden).toHaveBeenCalledWith(
        person.ownerId,
        [person.personGroupId],
        ['favorite'],
      );
      expect(mocks.partnerOrigin.getPersonFollowers).not.toHaveBeenCalled();
    });

    it('persists birthDate without queueing background jobs', specCase_20);
    async function specCase_20() {
      const caller = AuthFactory.create();
      const dob = '1978-04-19';
      const target = PersonFactory.create({ birthDate: new Date(dob) });

      deps.person.getByGroupId.mockResolvedValue(target);
      deps.person.update.mockResolvedValue(target);
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));

      const updated = await service.update(caller, target.personGroupId, { birthDate: dob });
      const expectedFlags = { isHidden: false, isFavorite: false };
      const expectedDto = {
        ...expectedFlags,
        id: target.personGroupId,
        name: target.name,
        birthDate: dob,
        thumbnailPath: target.thumbnailPath,
        featuredAssetId: null,
        deathDate: null,
        birthDatePrecision: null,
        deathDatePrecision: null,
        updatedAt: expect.any(String),
      };
      expect(updated).toEqual(expectedDto);
      const expectedUpdate = { ownerId: target.ownerId, personGroupId: target.personGroupId, birthDate: dob };
      expect(deps.person.update).toHaveBeenCalledWith(expectedUpdate);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
    const flagUpdateCases = [
      { field: 'isHidden', patch: { isHidden: true } },
      { field: 'isFavorite', patch: { isFavorite: true } },
    ];
    for (const { field, patch } of flagUpdateCases) {
      it(`persists boolean flag ${field} on update`, runFlagUpdateCase);
      async function runFlagUpdateCase() {
        const caller = AuthFactory.create();
        const target = PersonFactory.create(patch);
        deps.person.getByGroupId.mockResolvedValue(target);
        deps.person.update.mockResolvedValue(target);
        deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
        const expectedPatch = expect.objectContaining(patch);
        await expect(service.update(caller, target.personGroupId, patch)).resolves.toEqual(expectedPatch);
        const expectedWrite = { ownerId: target.ownerId, personGroupId: target.personGroupId, ...patch };
        expect(deps.person.update).toHaveBeenCalledWith(expectedWrite);
        expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(
          caller.user.id,
          new Set([target.personGroupId]),
        );
      }
    }
    it('updates featureFaceAssetId, marks it manual, and queues thumbnail regeneration', specCase_21);
    async function specCase_21() {
      const selectedFace = AssetFaceFactory.create();
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.person.update.mockResolvedValue(target);
      deps.person.getForFeatureFaceUpdate.mockResolvedValue({
        id: selectedFace.id,
        ownerId: caller.user.id,
        visibility: AssetVisibility.Timeline,
      });
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([selectedFace.assetId]));
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      await expect(
        service.update(caller, target.personGroupId, { featureFaceAssetId: selectedFace.assetId }),
      ).resolves.toEqual(expect.objectContaining({ id: target.personGroupId }));
      // FL-1383: a featured photo the owner picked is marked, so a better-looking face never replaces it
      const expectedFeaturePatch = {
        ownerId: target.ownerId,
        personGroupId: target.personGroupId,
        faceAssetId: selectedFace.id,
        isFeaturedFaceManual: true,
      };
      expect(deps.person.update).toHaveBeenCalledWith(expectedFeaturePatch);
      const lookupArgs = { assetId: selectedFace.assetId, personGroupId: target.personGroupId };
      expect(deps.person.getForFeatureFaceUpdate).toHaveBeenCalledWith(lookupArgs);
      const thumbJobName = JobName.PersonGenerateThumbnail;
      const expectedThumbJob = {
        name: thumbJobName,
        data: { ownerId: target.ownerId, personGroupId: target.personGroupId, onDemand: true },
      };
      expect(deps.job.queue).toHaveBeenCalledWith(expectedThumbJob);
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
    it("should refuse the caller's own Locked photo as a featured face (FL-53)", async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getForFeatureFaceUpdate.mockResolvedValue({
        id: face.id,
        ownerId: auth.user.id,
        visibility: AssetVisibility.Locked,
      });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([face.assetId]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: face.assetId })).rejects.toThrow(
        'A Locked photo cannot be a featured photo',
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it("should refuse another person's Locked photo as a featured face without saying it is Locked", async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getForFeatureFaceUpdate.mockResolvedValue({
        id: face.id,
        ownerId: newUuid(),
        visibility: AssetVisibility.Locked,
      });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([face.assetId]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: face.assetId })).rejects.toThrow(
        'Invalid assetId for feature face or asset is offline',
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
    });

    it('rejects an invalid featureFaceAssetId with BadRequestException', specCase_22);
    async function specCase_22() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      const pending = service.update(caller, target.personGroupId, { featureFaceAssetId: '-1' });
      await expect(pending).rejects.toThrow(BadRequestException);
      expect(deps.person.update).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(caller.user.id, new Set([target.personGroupId]));
    }
  }
  // FL-864: date of passing; FL-941: private notes. Both live in `person_profile`.
  describe('date of passing and notes', () => {
    const setup = (
      personValues: Parameters<typeof PersonFactory.create>[0] = {},
      profile?: { deathDate: string | null; notes: string | null },
    ) => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, ...personValues });
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockImplementation((values) => Promise.resolve({ ...person, ...values } as never));
      mocks.person.getProfile.mockResolvedValue(profile);
      mocks.person.upsertProfile.mockImplementation((_id, values) =>
        Promise.resolve({
          deathDate: values.deathDate === undefined ? (profile?.deathDate ?? null) : values.deathDate,
          notes: values.notes === undefined ? (profile?.notes ?? null) : values.notes,
        }),
      );
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      return { auth, person };
    };

    it('returns the date of passing and the notes to the owner', async () => {
      const { auth, person } = setup({}, { deathDate: '2021-06-07', notes: 'Loved the sea' });

      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({
        deathDate: '2021-06-07',
        notes: 'Loved the sea',
      });
      expect(mocks.person.getProfile).toHaveBeenCalledWith(person);
    });

    it('returns null for both when none were kept', async () => {
      const { auth, person } = setup();

      await expect(sut.getById(auth, person.personGroupId)).resolves.toMatchObject({
        deathDate: null,
        notes: null,
      });
    });

    it('sets a date of passing after the date of birth', async () => {
      const { auth, person } = setup({ birthDate: new Date('1940-02-03') });

      await expect(sut.update(auth, person.personGroupId, { deathDate: '2020-05-06' })).resolves.toMatchObject({
        deathDate: '2020-05-06',
      });
      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(
        { ownerId: person.ownerId, personGroupId: person.personGroupId },
        { deathDate: '2020-05-06', notes: undefined, birthDatePrecision: undefined, deathDatePrecision: null },
      );
    });

    // FL-1814: how much of each date is known
    it('keeps a month or a year with its date, and makes a date sent alone exact again', async () => {
      const { auth, person } = setup();

      await sut.update(auth, person.personGroupId, { birthDate: '1987-03-01', birthDatePrecision: 'month' });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(
        { ownerId: person.ownerId, personGroupId: person.personGroupId },
        expect.objectContaining({ birthDatePrecision: 'month', deathDatePrecision: undefined }),
      );

      await sut.update(auth, person.personGroupId, { deathDate: '2020-01-01', deathDatePrecision: 'about' });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          deathDate: '2020-01-01',
          deathDatePrecision: 'about',
          birthDatePrecision: undefined,
        }),
      );

      await sut.update(auth, person.personGroupId, { birthDate: '1987-03-14' });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ birthDatePrecision: null }),
      );
    });

    it('returns the precisions it saved, so a client reads them back (FL-1814)', async () => {
      const { auth, person } = setup();
      mocks.person.upsertProfile.mockResolvedValue({
        deathDate: null,
        notes: null,
        birthDatePrecision: 'month',
        deathDatePrecision: null,
      });

      await expect(
        sut.update(auth, person.personGroupId, { birthDate: '1987-03-01', birthDatePrecision: 'month' }),
      ).resolves.toMatchObject({ birthDatePrecision: 'month', deathDatePrecision: null });
    });

    it.each([
      [{ deathDate: null, deathDatePrecision: 'month' as const }],
      [{ birthDate: '1987-03-14', birthDatePrecision: 'month' as const }],
      [{ birthDate: '1987-03-01', birthDatePrecision: 'year' as const }],
      [{ deathDate: '2020-06-01', deathDatePrecision: 'about' as const }],
      [{ birthDatePrecision: 'year' as const }],
    ])('refuses a precision without its date or off the start of its period (%o)', async (dto) => {
      const { auth, person } = setup();

      await expect(sut.update(auth, person.personGroupId, dto)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.person.update).not.toHaveBeenCalled();
    });

    it('refuses a date of passing before the stored date of birth', async () => {
      const { auth, person } = setup({ birthDate: new Date('1990-02-03') });

      await expect(sut.update(auth, person.personGroupId, { deathDate: '1989-12-31' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.person.upsertProfile).not.toHaveBeenCalled();
    });

    it('refuses a date of passing before the date of birth sent with it', async () => {
      const { auth, person } = setup();

      await expect(
        sut.update(auth, person.personGroupId, { birthDate: '2000-01-02', deathDate: '2000-01-01' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.person.upsertProfile).not.toHaveBeenCalled();
    });

    it('refuses a date of birth after the stored date of passing', async () => {
      const { auth, person } = setup({}, { deathDate: '2010-03-04', notes: null });

      await expect(sut.update(auth, person.personGroupId, { birthDate: '2011-01-01' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
    });

    it('allows the same day for birth and passing, and any birth date once the date of passing is cleared', async () => {
      const { auth, person } = setup({}, { deathDate: '2010-03-04', notes: null });

      await expect(sut.update(auth, person.personGroupId, { birthDate: '2010-03-04' })).resolves.toBeDefined();
      await expect(
        sut.update(auth, person.personGroupId, { birthDate: '2011-01-01', deathDate: null }),
      ).resolves.toMatchObject({ deathDate: null });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(
        { ownerId: person.ownerId, personGroupId: person.personGroupId },
        { deathDate: null, notes: undefined, birthDatePrecision: null, deathDatePrecision: null },
      );
    });

    it('stores notes, and clears them for an empty string or null', async () => {
      const { auth, person } = setup({}, { deathDate: null, notes: 'old' });
      const id = { ownerId: person.ownerId, personGroupId: person.personGroupId };

      await expect(sut.update(auth, person.personGroupId, { notes: 'Grandma Rose' })).resolves.toMatchObject({
        notes: 'Grandma Rose',
      });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(id, { deathDate: undefined, notes: 'Grandma Rose' });

      await expect(sut.update(auth, person.personGroupId, { notes: '' })).resolves.toMatchObject({ notes: null });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(id, { deathDate: undefined, notes: null });

      await sut.update(auth, person.personGroupId, { notes: ' '.repeat(3) });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(id, { deathDate: undefined, notes: null });

      await sut.update(auth, person.personGroupId, { notes: null });
      expect(mocks.person.upsertProfile).toHaveBeenLastCalledWith(id, { deathDate: undefined, notes: null });
    });

    it('leaves the profile alone when neither is sent', async () => {
      const { auth, person } = setup();

      await sut.update(auth, person.personGroupId, { name: 'Rose' });

      expect(mocks.person.upsertProfile).not.toHaveBeenCalled();
    });

    it('limits notes to 2000 characters', () => {
      expect(PersonUpdateDto.schema.safeParse({ notes: 'a'.repeat(PERSON_NOTES_MAX_LENGTH) }).success).toBe(true);
      expect(PersonUpdateDto.schema.safeParse({ notes: 'a'.repeat(PERSON_NOTES_MAX_LENGTH + 1) }).success).toBe(false);
      expect(
        PeopleUpdateDto.schema.safeParse({
          people: [{ id: newUuid(), notes: 'a'.repeat(PERSON_NOTES_MAX_LENGTH + 1) }],
        }).success,
      ).toBe(false);
    });

    it('refuses a date of passing in the future', () => {
      expect(PersonUpdateDto.schema.safeParse({ deathDate: '2999-01-01' }).success).toBe(false);
      expect(PersonUpdateDto.schema.safeParse({ deathDate: null }).success).toBe(true);
    });

    it('passes the date of passing and notes through the bulk update', async () => {
      const { auth, person } = setup();

      await expect(
        sut.updateAll(auth, { people: [{ id: person.personGroupId, deathDate: '2020-01-02', notes: 'n' }] }),
      ).resolves.toEqual([{ id: person.personGroupId, success: true }]);
      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(
        { ownerId: person.ownerId, personGroupId: person.personGroupId },
        { deathDate: '2020-01-02', notes: 'n', deathDatePrecision: null },
      );
    });

    it('takes how sure each date is through the bulk update too (FL-1814)', async () => {
      const { auth, person } = setup();

      await sut.updateAll(auth, {
        people: [{ id: person.personGroupId, birthDate: '1987-01-01', birthDatePrecision: 'year' }],
      });
      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(
        { ownerId: person.ownerId, personGroupId: person.personGroupId },
        expect.objectContaining({ birthDatePrecision: 'year' }),
      );
    });

    it("gives a partner's copy the date of passing but never the notes (FL-326)", async () => {
      const { auth, person } = setup();
      const follower = { ownerId: newUuid(), personGroupId: newUuid(), overriddenFields: [] };
      mocks.partnerOrigin.withPersonOrigin.mockImplementation(async (ownerId, personGroupId, write) =>
        write({
          ...follower,
          ownerId,
          personGroupId,
          sourceOwnerId: person.ownerId,
          sourcePersonGroupId: person.personGroupId,
          following: true,
        } as never),
      );
      mocks.partnerOrigin.getPersonFollowers.mockImplementation((ownerId) =>
        Promise.resolve(ownerId === person.ownerId ? ([follower] as never) : []),
      );
      mocks.person.getProfile.mockImplementation(({ ownerId }) =>
        Promise.resolve(
          ownerId === person.ownerId ? { deathDate: '2020-01-02', notes: 'private to the owner' } : undefined,
        ),
      );

      await sut.update(auth, person.personGroupId, { deathDate: '2020-01-02', notes: 'private to the owner' });

      expect(mocks.partnerOrigin.markPersonOverridden).toHaveBeenCalledWith(
        person.ownerId,
        [person.personGroupId],
        ['deathDate'],
      );
      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: follower.ownerId, personGroupId: follower.personGroupId }),
        { deathDate: '2020-01-02' },
      );
      for (const [id, values] of mocks.person.upsertProfile.mock.calls) {
        if (id.ownerId === follower.ownerId) {
          expect(values).not.toHaveProperty('notes');
        }
      }
    });

    it("does not touch a partner's copies for a notes-only edit", async () => {
      const { auth, person } = setup();
      mocks.partnerOrigin.getPersonFollowers.mockResolvedValue([
        { ownerId: newUuid(), personGroupId: newUuid(), overriddenFields: [] } as never,
      ]);

      await sut.update(auth, person.personGroupId, { notes: 'mine' });

      expect(mocks.partnerOrigin.getPersonFollowers).not.toHaveBeenCalled();
      expect(mocks.person.upsertProfile).toHaveBeenCalledTimes(1);
    });
  });

  describe('bulk updates (updateAll)', suiteBlock_23);
  function suiteBlock_23() {
    it('reports UNKNOWN error entries for inaccessible person IDs', specCase_24);
    async function specCase_24() {
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      const outcomes = await service.updateAll(authStub.admin, { people: [{ id: 'person-1', name: 'Person 1' }] });
      expect(outcomes).toEqual([{ error: BulkIdErrorReason.UNKNOWN, id: 'person-1', success: false }]);
      expect(deps.person.update).not.toHaveBeenCalled();
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set(['person-1']));
    }
  }

  describe('face reassignment (reassignFaces)', suiteBlock_25);
  function suiteBlock_25() {
    it.each(['bulk', 'single'] as const)('admits %s reassignment before face writes', async (action) => {
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create();
      const auth = AuthFactory.create();
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getFacesByIds.mockResolvedValue([getForAssetFace(face)]);
      mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
      mocks.partnerOrigin.withOriginEdit.mockRejectedValue(new Error('origin busy'));
      const edit =
        action === 'bulk'
          ? sut.reassignFaces(auth, person.personGroupId, {
              data: [{ personId: person.personGroupId, assetId: face.assetId }],
            })
          : sut.reassignFacesById(auth, person.personGroupId, { id: face.id });
      await expect(edit).rejects.toThrow('origin busy');
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.recordFaceCorrections).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('rejects reassignment when the caller lacks access to the target person', specCase_26);
    async function specCase_26() {
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set());
      const request = { data: [{ personId: 'face-ref-1', assetId: '' }] };

      const pending = service.reassignFaces(AuthFactory.create(), 'person-ref', request);
      await expect(pending).rejects.toBeInstanceOf(NotFoundException);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
    }

    it('reassigns a face and schedules thumbnail generation for the target person', specCase_27);
    async function specCase_27() {
      const targetFace = AssetFaceFactory.create();
      const caller = AuthFactory.create();
      const destination = PersonFactory.create();

      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([destination.personGroupId]));
      deps.person.getByGroupId.mockResolvedValue(destination);
      deps.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([targetFace.id]));
      deps.person.getFacesByIds.mockResolvedValue([getForAssetFace(targetFace)]);
      deps.person.reassignFace.mockResolvedValue(5);
      deps.person.getBestFace.mockResolvedValue({ id: newUuid(), poor: false });
      deps.person.refreshFaces.mockResolvedValue();
      deps.person.update.mockResolvedValue(destination);

      const response = await service.reassignFaces(caller, destination.personGroupId, {
        data: [{ personId: destination.personGroupId, assetId: targetFace.assetId }],
      });
      expect(response).toBeDefined();
      const thumbJobName = JobName.PersonGenerateThumbnail;
      const queuedJobs = [
        { data: { ownerId: destination.ownerId, personGroupId: destination.personGroupId }, name: thumbJobName },
      ];
      expect(deps.job.queueAll).toHaveBeenCalledWith(queuedJobs);
    }
  }

  describe('legacy migration handler (handlePersonMigration)', suiteBlock_28);
  function suiteBlock_28() {
    it('returns Failed because person files are not migrated', specCase_29);
    async function specCase_29() {
      const outcome = await service.handlePersonMigration(PersonFactory.create());
      expect(outcome).toBe(JobStatus.Failed);
    }
  }

  describe('fetching asset faces (getFacesById)', suiteBlock_30);
  function suiteBlock_30() {
    it('returns mapped face bounding boxes for an accessible asset', specCase_31);
    async function specCase_31() {
      const caller = AuthFactory.create();
      const detected = AssetFaceFactory.create();
      const photo = AssetFactory.from({ id: detected.assetId }).exif().build();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([photo.id]));
      deps.person.getFaces.mockResolvedValue([getForAssetFace(detected)]);
      deps.asset.getForFaces.mockResolvedValue({ edits: [], ...photo.exifInfo });

      const result = await service.getFacesById(caller, { id: detected.assetId });
      expect(result).toStrictEqual([mapFaces(getForAssetFace(detected), caller)]);
    }

    it('throws BadRequestException when the caller lacks access to the asset', specCase_32);
    async function specCase_32() {
      const detected = AssetFaceFactory.create();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      deps.person.getFaces.mockResolvedValue([getForAssetFace(detected)]);

      const attempt = service.getFacesById(AuthFactory.create(), { id: detected.assetId });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    }
  }

  describe('manual face creation (createFace)', suiteBlock_33);
  function suiteBlock_33() {
    it('refuses face placement while a develop revision owns the displayed preview', specCase_1);
    async function specCase_1() {
      const caller = AuthFactory.create();
      const asset = AssetFactory.create();
      const subject = PersonFactory.create();
      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([subject.personGroupId]));
      deps.asset.getById.mockResolvedValue(getForAsset(asset));
      deps.asset.getCurrentDevelop.mockResolvedValue({ id: 'current-develop' } as never);
      deps.person.getByGroupId.mockResolvedValue(subject);
      const createAttempt = service.createFace(caller, {
        assetId: asset.id,
        personId: subject.personGroupId,
        imageWidth: 200,
        imageHeight: 150,
        x: 50,
        y: 25,
        width: 10,
        height: 20,
        expectedSourceRevision: getFaceSourceRevision(getForAsset(asset)),
      });
      await expect(createAttempt).rejects.toBeInstanceOf(ConflictException);
      expect(deps.person.createAssetFace).not.toHaveBeenCalled();
      await expect(service.getFaceSource(caller, { id: asset.id })).rejects.toBeInstanceOf(ConflictException);
    }

    it('maps a revision-checked crop and rotation box to the original pixels', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.from({ width: 200, height: 150 })
        .exif({ exifImageWidth: 200, exifImageHeight: 200, orientation: '1' })
        .build();
      const edits = [
        { action: AssetEditAction.Crop, parameters: { x: 50, y: 0, width: 150, height: 200 } },
        { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
      ] as const;
      const faceSource = { ...getForAsset(asset), edits: [...edits] };
      const person = PersonFactory.create({ faceAssetId: newUuid() });
      const createdFace = AssetFaceFactory.create({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        sourceType: SourceType.Manual,
      });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.asset.getById.mockResolvedValue(faceSource);
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getFaceForCorrection.mockResolvedValue(getForAssetFace(createdFace));
      mocks.asset.getForFaces.mockResolvedValue({
        edits: [],
        exifImageHeight: 200,
        exifImageWidth: 200,
        orientation: '1',
      });

      await sut.createFace(auth, {
        assetId: asset.id,
        personId: person.personGroupId,
        imageWidth: 200,
        imageHeight: 150,
        x: 50,
        y: 25,
        width: 10,
        height: 20,
        expectedSourceRevision: getFaceSourceRevision(faceSource),
      });

      expect(mocks.person.createAssetFace).toHaveBeenCalledWith(
        expect.objectContaining({
          imageWidth: 200,
          imageHeight: 200,
          boundingBoxX1: 75,
          boundingBoxY1: 140,
          boundingBoxX2: 95,
          boundingBoxY2: 150,
        }),
      );
    });

    const manualFaceInput = (assetId: string, personId: string) => ({
      assetId,
      personId,
      imageHeight: 500,
      imageWidth: 400,
      x: 15,
      y: 25,
      width: 90,
      height: 105,
    });
    it('creates a manual face and selects a featured face when none exists', specCase_34);
    async function specCase_34() {
      const caller = AuthFactory.create();
      const photo = AssetFactory.create();
      const target = PersonFactory.create({ faceAssetId: null });
      const manualSource = SourceType.Manual;
      const createdFace = AssetFaceFactory.create({
        assetId: photo.id,
        personGroupId: target.personGroupId,
        sourceType: manualSource,
      });

      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([photo.id]));
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      deps.asset.getById.mockResolvedValue(getForAsset(photo));
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.person.getBestFace.mockResolvedValue({ id: createdFace.id, poor: false });
      deps.person.update.mockResolvedValue({ ...target, faceAssetId: createdFace.id });
      deps.person.getFaceForCorrection.mockResolvedValue(getForAssetFace(createdFace));
      deps.asset.getForFaces.mockResolvedValue({
        edits: [],
        exifImageHeight: 500,
        exifImageWidth: 400,
        orientation: null,
      });
      const saved = await service.createFace(caller, manualFaceInput(photo.id, target.personGroupId));
      expect(saved).toEqual(expect.objectContaining({ id: createdFace.id, sourceType: manualSource }));
      expect(deps.asset.getById).toHaveBeenCalledWith(photo.id, { edits: true, exifInfo: true });
      const expectedBox = { boundingBoxX1: 15, boundingBoxX2: 105, boundingBoxY1: 25, boundingBoxY2: 130 };
      const frameDims = { imageHeight: 500, imageWidth: 400 };
      const expectedFaceRow = {
        assetId: photo.id,
        ...expectedBox,
        ...frameDims,
        id: 'random-uuid',
        personGroupId: target.personGroupId,
        sourceType: manualSource,
      };
      expect(deps.person.createAssetFace).toHaveBeenCalledWith(expectedFaceRow);
      expect(deps.person.getBestFace).toHaveBeenCalledWith(target.personGroupId, target.ownerId);
      const expectedPersonPatch = {
        faceAssetId: createdFace.id,
        isFeaturedFaceManual: false,
        ownerId: target.ownerId,
        personGroupId: target.personGroupId,
      };
      expect(deps.person.update).toHaveBeenCalledWith(expectedPersonPatch);
      const thumbJob = {
        data: { ownerId: target.ownerId, personGroupId: target.personGroupId },
        name: JobName.PersonGenerateThumbnail,
      };
      expect(deps.job.queueAll).toHaveBeenCalledWith([thumbJob]);
    }

    it('keeps the existing featured photo when adding another manual face', specCase_35);
    async function specCase_35() {
      const caller = AuthFactory.create();
      const photo = AssetFactory.create();
      const target = PersonFactory.create({ faceAssetId: newUuid() });

      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([photo.id]));
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      deps.asset.getById.mockResolvedValue(getForAsset(photo));
      deps.person.getByGroupId.mockResolvedValue(target);
      deps.person.getFaceForCorrection.mockResolvedValue(
        getForAssetFace(AssetFaceFactory.create({ assetId: photo.id, sourceType: SourceType.Manual })),
      );
      deps.asset.getForFaces.mockResolvedValue({
        edits: [],
        exifImageHeight: 500,
        exifImageWidth: 400,
        orientation: null,
      });
      const saved = await service.createFace(caller, manualFaceInput(photo.id, target.personGroupId));
      expect(saved).toEqual(expect.objectContaining({ sourceType: SourceType.Manual }));
      expect(deps.person.createAssetFace).toHaveBeenCalledOnce();
      expect(deps.person.getBestFace).not.toHaveBeenCalled();
      expect(deps.person.update).not.toHaveBeenCalled();
      // FL-927: only the face sidecar refresh is queued, no feature photo job
      const sidecarJobs = [{ name: JobName.SidecarWrite, data: { id: photo.id, facesOnly: true } }];
      expect(deps.job.queueAll).toHaveBeenCalledExactlyOnceWith(sidecarJobs);
    }

    it('rejects manual face creation on an asset not owned by the caller', specCase_36);
    async function specCase_36() {
      const caller = AuthFactory.create();
      const photo = AssetFactory.create();
      const target = PersonFactory.create({ faceAssetId: null });

      deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));

      const attempt = service.createFace(caller, manualFaceInput(photo.id, target.personGroupId));
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.person.createAssetFace).not.toHaveBeenCalled();
    }
  }

  describe('featured photo selection (createNewFeaturePhoto)', suiteBlock_37);
  function suiteBlock_37() {
    it('queues thumbnail regeneration when a qualifying best face is found', specCase_38);
    async function specCase_38() {
      const target = PersonFactory.create();
      deps.person.getBestFace.mockResolvedValue({ id: newUuid(), poor: false });

      await service.createNewFeaturePhoto([target]);
      const thumbJob = {
        data: { ownerId: target.ownerId, personGroupId: target.personGroupId },
        name: JobName.PersonGenerateThumbnail,
      };
      expect(deps.job.queueAll).toHaveBeenCalledWith([thumbJob]);
    }

    it('clears the featured face when no other face qualifies, e.g. only archived ones are left (FL-795)', async () => {
      const person = PersonFactory.create();
      mocks.person.getBestFace.mockResolvedValue(undefined);

      await sut.createNewFeaturePhoto([person]);

      expect(mocks.person.getBestFace).toHaveBeenCalledWith(person.personGroupId, person.ownerId);
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: null,
        thumbnailPath: '',
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });
  }

  describe('single-face reassignment (reassignFacesById)', suiteBlock_39);
  function suiteBlock_39() {
    it('moves a face by id and queues identity text and merge candidate refreshes', specCase_40);
    async function specCase_40() {
      const targetFace = AssetFaceFactory.create();
      const destination = PersonFactory.create();
      const caller = AuthFactory.create();

      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([destination.personGroupId]));
      deps.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([targetFace.id]));
      deps.person.getFaceById.mockResolvedValue(getForAssetFace(targetFace));
      deps.person.reassignFace.mockResolvedValue(1);
      deps.person.getByGroupId.mockResolvedValue(destination);

      const result = await service.reassignFacesById(caller, destination.personGroupId, { id: targetFace.id });
      expect(result).toEqual({
        birthDate: destination.birthDate,
        id: destination.personGroupId,
        isFavorite: destination.isFavorite,
        isHidden: destination.isHidden,
        name: destination.name,
        thumbnailPath: destination.thumbnailPath,
        updatedAt: expect.any(String),
      });
      expect(deps.person.reassignFace).toHaveBeenCalledWith(targetFace.id, destination.personGroupId);
      expect(deps.job.queue).toHaveBeenCalledWith({
        data: { ownerId: caller.user.id, assetIds: [targetFace.assetId] },
        name: JobName.PersonIdentityRefresh,
      });
      // FL-1790: a moved face asks for the owner's merge suggestions to be worked out again
      expect(deps.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: caller.user.id } },
      ]);
      expect(deps.job.queueAll).toHaveBeenCalledWith([]);
    }

    it('rejects single-face reassignment when the caller lacks asset permission', specCase_41);
    async function specCase_41() {
      const targetFace = AssetFaceFactory.create();
      const destination = PersonFactory.create();

      deps.access.person.checkOwnerAccess.mockResolvedValue(new Set([destination.personGroupId]));
      deps.person.getFaceById.mockResolvedValue(getForAssetFace(targetFace));
      deps.person.reassignFace.mockResolvedValue(1);
      deps.person.getByGroupId.mockResolvedValue(destination);

      const attempt = service.reassignFacesById(AuthFactory.create(), destination.personGroupId, { id: targetFace.id });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
    }
  }

  describe('creating people (create)', suiteBlock_42);
  function suiteBlock_42() {
    it('creates a person inside a newly allocated person group', specCase_43);
    async function specCase_43() {
      const caller = AuthFactory.create();
      const createdGroup = PersonGroupFactory.create();

      deps.person.createGroup.mockResolvedValue(createdGroup);
      deps.person.create.mockResolvedValue(PersonFactory.create({ personGroupId: createdGroup.id }));

      await expect(service.create(caller, {})).resolves.toBeDefined();
      expect(deps.person.createGroup).toHaveBeenCalledWith(caller.user.id);
      expect(deps.person.create).toHaveBeenCalledWith({ ownerId: caller.user.id, personGroupId: createdGroup.id });
    }
  }

  describe('person cleanup job (handlePersonCleanup)', suiteBlock_44);
  function suiteBlock_44() {
    it('removes faceless people, queues their thumbnails for deletion, and cleans empty groups', specCase_45);
    async function specCase_45() {
      const orphan = PersonFactory.create();

      deps.person.getAllWithoutFaces.mockResolvedValue([orphan]);
      deps.person.delete.mockResolvedValue([orphan]);
      deps.person.getPeopleWithPoorMainPhoto.mockResolvedValue([]);
      deps.person.getPersonOwnerIds.mockResolvedValue([]);
      deps.person.getPeopleForSplitCheck.mockResolvedValue([]);

      await service.handlePersonCleanup();

      expect(deps.person.delete).toHaveBeenCalledWith([orphan.personGroupId], undefined);
      expect(deps.person.deleteEmptyGroups).toHaveBeenCalledWith();
      expect(deps.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [orphan.thumbnailPath] },
      });
      expect(deps.person.reanchorMergeVerdicts).toHaveBeenCalledWith(undefined);
    }

    it("works out one owner's merge suggestions again when asked to, and nothing else (FL-1790)", async () => {
      const ownerId = newUuid();
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { maxDistance: 0.5 } } });

      await expect(sut.handlePersonCleanup({ mergeCandidatesOwnerId: ownerId })).resolves.toBe(JobStatus.Success);

      expect(mocks.person.reanchorMergeVerdicts).toHaveBeenCalledWith(ownerId);
      expect(mocks.person.refreshMergeCandidates).toHaveBeenCalledExactlyOnceWith(ownerId, 0.5);
      expect(mocks.person.getAllWithoutFaces).not.toHaveBeenCalled();
    });

    describe('poor main photos (FL-1383)', () => {
      const poor = (overrides: { manual?: boolean; sideways?: boolean } = {}) => ({
        ownerId: newUuid(),
        personGroupId: newUuid(),
        faceId: newUuid(),
        manual: false,
        sideways: false,
        ...overrides,
      });
      const thumbnailJob = ({ ownerId, personGroupId }: { ownerId: string; personGroupId: string }) => ({
        name: JobName.PersonGenerateThumbnail,
        data: { ownerId, personGroupId },
      });

      beforeEach(() => {
        mocks.person.getAllWithoutFaces.mockResolvedValue([]);
        mocks.person.getPersonOwnerIds.mockResolvedValue([]);
        mocks.person.getPeopleForSplitCheck.mockResolvedValue([]);
        // the one-time upright pass has already run, unless a test says otherwise
        mocks.systemMetadata.get.mockResolvedValue({ uprightPassAt: '2026-11-10T00:00:00.000Z' });
      });

      it('replaces a poor automatic main photo with the best face when that one is good', async () => {
        const person = poor();
        const best = { id: newUuid(), poor: false };
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([person]);
        mocks.person.getBestFace.mockResolvedValue(best);
        mocks.person.replaceAutomaticFeaturedFace.mockResolvedValue(true);

        await sut.handlePersonCleanup();

        expect(mocks.person.replaceAutomaticFeaturedFace).toHaveBeenCalledWith(
          { ownerId: person.ownerId, personGroupId: person.personGroupId },
          person.faceId,
          best.id,
        );
        expect(mocks.job.queueAll).toHaveBeenCalledWith([thumbnailJob(person)]);
      });

      it('leaves a main photo the owner picked while the pass was running', async () => {
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([poor()]);
        mocks.person.getBestFace.mockResolvedValue({ id: newUuid(), poor: false });
        mocks.person.replaceAutomaticFeaturedFace.mockResolvedValue(false);

        await sut.handlePersonCleanup();

        expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
      });

      it('keeps the main photo when the best face is poor too', async () => {
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([poor({ sideways: true })]);
        mocks.person.getBestFace.mockResolvedValue({ id: newUuid(), poor: true });

        await sut.handlePersonCleanup();

        expect(mocks.person.replaceAutomaticFeaturedFace).not.toHaveBeenCalled();
        expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
      });

      it('never replaces a main photo the owner picked', async () => {
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([poor({ manual: true })]);

        await sut.handlePersonCleanup();

        expect(mocks.person.getBestFace).not.toHaveBeenCalled();
        expect(mocks.person.replaceAutomaticFeaturedFace).not.toHaveBeenCalled();
      });

      it('makes sideways thumbnails again once, so they can be turned upright', async () => {
        const picked = poor({ manual: true, sideways: true });
        const onlySideways = poor({ sideways: true });
        const cutOff = poor();
        mocks.systemMetadata.get.mockResolvedValue(null);
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([picked, onlySideways, cutOff]);
        mocks.person.getBestFace.mockResolvedValue(undefined);

        await sut.handlePersonCleanup();

        expect(mocks.person.replaceAutomaticFeaturedFace).not.toHaveBeenCalled();
        expect(mocks.job.queueAll).toHaveBeenCalledWith([thumbnailJob(picked), thumbnailJob(onlySideways)]);
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.PeopleCareState, {
          uprightPassAt: expect.any(String),
        });
      });

      it('keeps the one pass for later while faces are turned off, since nothing could turn a thumbnail', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { enabled: false } });
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([poor({ sideways: true })]);
        mocks.person.getBestFace.mockResolvedValue(undefined);

        await sut.handlePersonCleanup();

        expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
        expect(mocks.systemMetadata.set).not.toHaveBeenCalledWith(
          SystemMetadataKey.PeopleCareState,
          expect.objectContaining({ uprightPassAt: expect.any(String) }),
        );
      });
    });

    describe('merge candidates (FL-1384)', () => {
      const lastRun = '2026-11-10T00:00:00.000Z';

      beforeEach(() => {
        mocks.person.getAllWithoutFaces.mockResolvedValue([]);
        mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([]);
        mocks.person.getPeopleForSplitCheck.mockResolvedValue([]);
      });

      it("works out every account's pairs with the recognition distance, the first night", async () => {
        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { maxDistance: 0.4 } } });
        mocks.person.getPersonOwnerIds.mockResolvedValue(['owner-1', 'owner-2']);
        mocks.person.refreshMergeCandidates.mockResolvedValue(3);

        await sut.handlePersonCleanup();

        expect(mocks.person.refreshMergeCandidates).toHaveBeenCalledWith('owner-1', 0.4);
        expect(mocks.person.refreshMergeCandidates).toHaveBeenCalledWith('owner-2', 0.4);
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(
          SystemMetadataKey.PeopleCareState,
          expect.objectContaining({ mergeCandidatesAt: expect.any(String) }),
        );
      });

      it('leaves the pairs alone on a night no face changed since the last run', async () => {
        mocks.systemMetadata.get.mockResolvedValue({
          uprightPassAt: lastRun,
          mergeCandidatesAt: lastRun,
          mergeCandidatesDistance: 0.5,
        });
        mocks.person.hasFaceChangesSince.mockResolvedValue(false);

        await sut.handlePersonCleanup();

        // five minutes back, to cover the gap between this server's clock and the database's
        expect(mocks.person.hasFaceChangesSince).toHaveBeenCalledWith(new Date('2026-11-09T23:55:00.000Z'));
        expect(mocks.person.refreshMergeCandidates).not.toHaveBeenCalled();
      });

      it('works them out again when the recognition distance was widened, even with no face changed', async () => {
        mocks.systemMetadata.get.mockResolvedValue({
          uprightPassAt: lastRun,
          mergeCandidatesAt: lastRun,
          mergeCandidatesDistance: 0.4,
        });
        mocks.person.hasFaceChangesSince.mockResolvedValue(false);
        mocks.person.getPersonOwnerIds.mockResolvedValue(['owner-1']);
        mocks.person.refreshMergeCandidates.mockResolvedValue(0);

        await sut.handlePersonCleanup();

        expect(mocks.person.refreshMergeCandidates).toHaveBeenCalledWith('owner-1', 0.5);
        expect(mocks.systemMetadata.set).toHaveBeenCalledWith(
          SystemMetadataKey.PeopleCareState,
          expect.objectContaining({ mergeCandidatesDistance: 0.5 }),
        );
      });

      it('works them out again once a face changed since, scoped to changed owners only', async () => {
        mocks.systemMetadata.get.mockResolvedValue({
          uprightPassAt: lastRun,
          mergeCandidatesAt: lastRun,
          mergeCandidatesDistance: 0.5,
        });
        mocks.person.hasFaceChangesSince.mockResolvedValue(true);
        mocks.person.getPersonOwnerIdsWithFaceChangesSince.mockResolvedValue(['owner-1']);
        mocks.person.refreshMergeCandidates.mockResolvedValue(0);

        await sut.handlePersonCleanup();

        expect(mocks.person.getPersonOwnerIdsWithFaceChangesSince).toHaveBeenCalledWith(
          new Date('2026-11-09T23:55:00.000Z'),
        );
        expect(mocks.person.getPersonOwnerIds).not.toHaveBeenCalled();
        expect(mocks.person.refreshMergeCandidates).toHaveBeenCalledTimes(1);
        expect(mocks.person.refreshMergeCandidates).toHaveBeenCalledWith('owner-1', 0.5);
      });
    });
  }

  describe('split candidates (FL-1385)', () => {
    const lastRun = '2026-11-10T00:00:00.000Z';
    const unit = (index: number, mix: number) => {
      const vector = Array.from({ length: 16 }, () => 0);
      vector[index] = 1;
      vector[8 + mix] = 0.3;
      return `[${vector}]`;
    };
    const faces = (identities: number[]) =>
      identities.map((identity, mix) => ({ id: `face-${mix}`, embedding: unit(identity, mix % 8) }));
    const person = { ownerId: 'owner-1', personGroupId: 'person-1' };

    beforeEach(() => {
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);
      mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([]);
      mocks.person.getPersonOwnerIds.mockResolvedValue([]);
      mocks.systemMetadata.get.mockResolvedValue({ uprightPassAt: lastRun, mergeCandidatesAt: lastRun });
      mocks.person.hasFaceChangesSince.mockResolvedValue(false);
      mocks.person.getPeopleForSplitCheck.mockResolvedValue([person]);
    });

    it('stores every face nearer the smaller group when a person holds two different people', async () => {
      mocks.person.getFaceEmbeddings.mockResolvedValue(faces([0, 0, 0, 0, 0, 0, 1, 1, 1]));
      mocks.person.getFacesNearerTo.mockResolvedValue(['face-6', 'face-7', 'face-8', 'face-900']);

      await sut.handlePersonCleanup();

      // the first night everyone is checked: there is no earlier run to compare with
      expect(mocks.person.getPeopleForSplitCheck).toHaveBeenCalledWith(6, undefined);
      expect(mocks.person.getFaceEmbeddings).toHaveBeenCalledWith('person-1', 200);
      expect(mocks.person.upsertSplitCandidate).toHaveBeenCalledWith({
        ownerId: 'owner-1',
        personId: 'person-1',
        faceIds: ['face-6', 'face-7', 'face-8', 'face-900'],
        distance: expect.any(Number),
      });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.PeopleCareState,
        expect.objectContaining({ splitCandidatesAt: expect.any(String) }),
      );
    });

    it('forgets an unanswered candidate once the person is one person again', async () => {
      mocks.person.getFaceEmbeddings.mockResolvedValue(faces([0, 0, 0, 0, 0, 0, 0, 0]));

      await sut.handlePersonCleanup();

      expect(mocks.person.upsertSplitCandidate).not.toHaveBeenCalled();
      expect(mocks.person.deleteSplitCandidate).toHaveBeenCalledWith('owner-1', 'person-1', { keepAnswered: true });
    });

    it('checks only people whose faces changed, and nobody on a night nothing changed', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        uprightPassAt: lastRun,
        mergeCandidatesAt: lastRun,
        mergeCandidatesDistance: 0.5,
        splitCandidatesAt: lastRun,
        splitCandidatesDistance: 0.5,
      });

      await sut.handlePersonCleanup();
      expect(mocks.person.getPeopleForSplitCheck).not.toHaveBeenCalled();

      mocks.person.hasFaceChangesSince.mockResolvedValue(true);
      mocks.person.getPersonOwnerIdsWithFaceChangesSince.mockResolvedValue([]);
      mocks.person.getFaceEmbeddings.mockResolvedValue([]);
      await sut.handlePersonCleanup();
      expect(mocks.person.getPeopleForSplitCheck).toHaveBeenCalledWith(6, new Date('2026-11-09T23:55:00.000Z'));
    });
  });

  describe('getSplitSuggestions (FL-1385)', () => {
    it('batches people, face counts, split evidence and face-box assets across multiple candidates without N+1 queries', async () => {
      const auth = AuthFactory.create();
      const person1 = PersonFactory.create({ ownerId: auth.user.id, name: 'Alice' });
      const person2 = PersonFactory.create({ ownerId: auth.user.id, name: 'Bob' });
      const suppressed = PersonFactory.create({ ownerId: auth.user.id, name: 'Hidden' });
      const stale = PersonFactory.create({ ownerId: auth.user.id, name: 'Stale' });
      const authWithSuppression = {
        ...auth,
        hiddenContent: {
          ...emptyHiddenContentFilter(auth.user.id),
          personIds: [suppressed.personGroupId],
        },
      };

      mocks.person.getSplitCandidates.mockResolvedValue([
        { personId: person1.personGroupId, faceIds: ['f1', 'f2', 'f3'], distance: 0.9 },
        { personId: suppressed.personGroupId, faceIds: ['s1', 's2', 's3'], distance: 0.85 },
        { personId: stale.personGroupId, faceIds: ['x1', 'x2', 'x3'], distance: 0.8 },
        { personId: person2.personGroupId, faceIds: ['b1', 'b2', 'b3', 'b4'], distance: 0.75 },
      ]);
      // Include suppressed in mocked DB responses so the test fails if suppression filtering is broken.
      mocks.person.getForMergePerson.mockResolvedValue([person1, person2, stale, suppressed]);
      mocks.person.getSplitFaceCountsBatch.mockResolvedValue(
        new Map([
          [person1.personGroupId, { total: 8, faceIds: ['f1', 'f2', 'f3'] }],
          [suppressed.personGroupId, { total: 8, faceIds: ['s1', 's2', 's3'] }],
          // Below FACE_SPLIT_MIN_FACES (3) on the smaller side: excluded
          [stale.personGroupId, { total: 8, faceIds: ['x1'] }],
          [person2.personGroupId, { total: 10, faceIds: ['b1', 'b2', 'b3', 'b4'] }],
        ]),
      );
      const makeFace = (personGroupId: string, faceId: string, assetId: string) => ({
        personGroupId,
        faceId,
        assetId,
        imageWidth: 1000,
        imageHeight: 1000,
        boundingBoxX1: 100,
        boundingBoxY1: 100,
        boundingBoxX2: 300,
        boundingBoxY2: 300,
      });
      mocks.person.getSplitEvidenceBatch.mockResolvedValue(
        new Map([
          [
            person1.personGroupId,
            {
              person: [makeFace(person1.personGroupId, 'p1-main', 'asset-1')],
              other: [makeFace(person1.personGroupId, 'f1', 'asset-2')],
            },
          ],
          [
            person2.personGroupId,
            {
              person: [makeFace(person2.personGroupId, 'p2-main', 'asset-2')],
              other: [makeFace(person2.personGroupId, 'b1', 'asset-3')],
            },
          ],
        ]),
      );
      mocks.person.getAssetsForFaceBoxes.mockResolvedValue([
        { id: 'asset-1', exifImageWidth: 1000, exifImageHeight: 1000, orientation: null, edits: [] },
        { id: 'asset-2', exifImageWidth: 1000, exifImageHeight: 1000, orientation: null, edits: [] },
        { id: 'asset-3', exifImageWidth: 1000, exifImageHeight: 1000, orientation: null, edits: [] },
      ] as never);

      const { suggestions } = await sut.getSplitSuggestions(authWithSuppression);

      expect(suggestions).toHaveLength(2);
      expect(suggestions.map((s) => s.person.id)).toEqual([person1.personGroupId, person2.personGroupId]);
      expect(suggestions[0]).toMatchObject({ faceCount: 3, totalFaceCount: 8, distance: 0.9 });
      expect(suggestions[1]).toMatchObject({ faceCount: 4, totalFaceCount: 10, distance: 0.75 });
      expect(mocks.person.getForMergePerson).toHaveBeenCalledTimes(1);
      expect(mocks.person.getForMergePerson).toHaveBeenCalledWith([
        person1.personGroupId,
        stale.personGroupId,
        person2.personGroupId,
      ]);
      expect(mocks.person.getSplitFaceCountsBatch).toHaveBeenCalledTimes(1);
      expect(mocks.person.getSplitFaceCountsBatch).toHaveBeenCalledWith([
        { personGroupId: person1.personGroupId, faceIds: ['f1', 'f2', 'f3'] },
        { personGroupId: stale.personGroupId, faceIds: ['x1', 'x2', 'x3'] },
        { personGroupId: person2.personGroupId, faceIds: ['b1', 'b2', 'b3', 'b4'] },
      ]);
      expect(mocks.person.getSplitEvidenceBatch).toHaveBeenCalledTimes(1);
      expect(mocks.person.getAssetsForFaceBoxes).toHaveBeenCalledExactlyOnceWith(['asset-1', 'asset-2', 'asset-3']);
      expect(mocks.person.getByGroupId).not.toHaveBeenCalled();
      expect(mocks.person.getSplitFaceCounts).not.toHaveBeenCalled();
      expect(mocks.person.getSplitEvidence).not.toHaveBeenCalled();
      expect(mocks.asset.getForFaces).not.toHaveBeenCalled();
    });

    it('falls back to raw fraction boxes when batch face-box metadata lookup rejects', async () => {
      const auth = AuthFactory.create();
      const person1 = PersonFactory.create({ ownerId: auth.user.id, name: 'Alice' });
      mocks.person.getSplitCandidates.mockResolvedValue([
        { personId: person1.personGroupId, faceIds: ['f1', 'f2', 'f3'], distance: 0.9 },
      ]);
      mocks.person.getForMergePerson.mockResolvedValue([person1]);
      mocks.person.getSplitFaceCountsBatch.mockResolvedValue(
        new Map([[person1.personGroupId, { total: 8, faceIds: ['f1', 'f2', 'f3'] }]]),
      );
      const face = {
        personGroupId: person1.personGroupId,
        faceId: 'p1-main',
        assetId: 'asset-1',
        imageWidth: 1000,
        imageHeight: 1000,
        boundingBoxX1: 100,
        boundingBoxY1: 200,
        boundingBoxX2: 300,
        boundingBoxY2: 400,
      };
      mocks.person.getSplitEvidenceBatch.mockResolvedValue(
        new Map([[person1.personGroupId, { person: [face], other: [] }]]),
      );
      mocks.person.getAssetsForFaceBoxes.mockRejectedValue(new Error('db timeout'));
      mocks.asset.getForFaces.mockRejectedValue(new Error('db timeout'));

      const { suggestions } = await sut.getSplitSuggestions(auth);

      expect(suggestions).toHaveLength(1);
      expect(suggestions[0].personEvidence).toEqual([
        {
          assetId: 'asset-1',
          faceId: 'p1-main',
          box: { x: 0.1, y: 0.2, width: 0.2, height: 0.2 },
        },
      ]);
    });
  });

  describe('setSplitVerdict (FL-1385)', () => {
    const setupSplit = () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id, name: 'Jamie' });
      const faceIds = ['face-1', 'face-2', 'face-3'];
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set(faceIds));
      mocks.person.getSplitCandidate.mockResolvedValue({
        ownerId: auth.user.id,
        personId: person.personGroupId,
        faceIds,
        distance: 0.9,
        dismissedUntil: null,
        open: true,
      });
      mocks.person.getSplitFaceCounts.mockResolvedValue({ total: 9, faceIds });
      vi.spyOn(sut, 'create').mockResolvedValue({ id: 'new-person' } as never);
      const merge = vi.spyOn(sut, 'mergePeople').mockResolvedValue([{ id: 'new-person', success: true }]);
      const remove = vi.spyOn(sut, 'delete').mockResolvedValue();
      return { auth, person, merge, remove };
    };

    it('puts the moved faces back when a split fails halfway, and keeps the suggestion', async () => {
      const { auth, person, merge, remove } = setupSplit();
      mocks.person.hasFaces.mockResolvedValue(true);
      vi.spyOn(sut, 'reassignFacesById')
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new Error('the second face could not move'));

      await expect(sut.setSplitVerdict(auth, { personId: person.personGroupId, verdict: 'split' })).rejects.toThrow(
        'the second face could not move',
      );

      // merging the new person into the one the faces came from is the way back
      expect(merge).toHaveBeenCalledWith(auth, { ids: [person.personGroupId, 'new-person'] }, { unlimited: true });
      expect(remove).not.toHaveBeenCalled();
      expect(mocks.person.deleteSplitCandidate).not.toHaveBeenCalled();
    });

    it('puts a face back when its move failed after the face was written', async () => {
      const { auth, person, merge, remove } = setupSplit();
      // the very first move throws, but its write had already happened
      mocks.person.hasFaces.mockResolvedValue(true);
      vi.spyOn(sut, 'reassignFacesById').mockRejectedValue(new Error('failed after the write'));

      await expect(sut.setSplitVerdict(auth, { personId: person.personGroupId, verdict: 'split' })).rejects.toThrow(
        'failed after the write',
      );

      expect(merge).toHaveBeenCalledWith(auth, { ids: [person.personGroupId, 'new-person'] }, { unlimited: true });
      expect(remove).not.toHaveBeenCalled();
    });

    it('removes the new person when no face reached it', async () => {
      const { auth, person, merge, remove } = setupSplit();
      mocks.person.hasFaces.mockResolvedValue(false);
      vi.spyOn(sut, 'reassignFacesById').mockRejectedValue(new Error('no face could move'));

      await expect(sut.setSplitVerdict(auth, { personId: person.personGroupId, verdict: 'split' })).rejects.toThrow(
        'no face could move',
      );

      expect(remove).toHaveBeenCalledWith(auth, 'new-person');
      expect(merge).not.toHaveBeenCalled();
    });

    it('reports what moved when the faces cannot be put back, so the page can offer its Undo', async () => {
      const { auth, person, merge } = setupSplit();
      mocks.person.hasFaces.mockResolvedValue(true);
      merge.mockResolvedValue([{ id: 'new-person', success: false }]);
      vi.spyOn(sut, 'reassignFacesById')
        .mockResolvedValueOnce({} as never)
        .mockRejectedValueOnce(new Error('the second face could not move'));
      // the faces of the reviewed person are counted first, then those left with the new person
      mocks.person.getSplitFaceCounts
        .mockResolvedValueOnce({ total: 9, faceIds: ['face-1', 'face-2', 'face-3'] })
        .mockResolvedValueOnce({ total: 1, faceIds: [] });

      await expect(sut.setSplitVerdict(auth, { personId: person.personGroupId, verdict: 'split' })).resolves.toEqual({
        personId: person.personGroupId,
        verdict: 'split',
        newPersonId: 'new-person',
        movedFaceCount: 1,
      });

      expect(mocks.person.getSplitFaceCounts).toHaveBeenLastCalledWith('new-person', []);
      // the suggestion stays, for the faces that did not move
      expect(mocks.person.deleteSplitCandidate).not.toHaveBeenCalled();
    });

    it('moves every face and forgets the suggestion when all goes well', async () => {
      const { auth, person, merge } = setupSplit();
      const move = vi.spyOn(sut, 'reassignFacesById').mockResolvedValue({} as never);

      await expect(sut.setSplitVerdict(auth, { personId: person.personGroupId, verdict: 'split' })).resolves.toEqual({
        personId: person.personGroupId,
        verdict: 'split',
        newPersonId: 'new-person',
        movedFaceCount: 3,
      });

      expect(move).toHaveBeenCalledTimes(3);
      expect(merge).not.toHaveBeenCalled();
      expect(mocks.person.deleteSplitCandidate).toHaveBeenCalledWith(auth.user.id, person.personGroupId);
    });
  });

  describe('merge mapping authority', () => {
    const setupMerge = () => {
      const auth = AuthFactory.create();
      const survivor = PersonFactory.create({ ownerId: auth.user.id, name: 'Alice' });
      const removed = PersonFactory.create({ ownerId: auth.user.id, name: 'Alicia' });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([survivor.personGroupId, removed.personGroupId]));
      mocks.person.getForMergePerson.mockResolvedValue([survivor, removed]);
      mocks.person.getByGroupId.mockImplementation(({ personGroupId }) =>
        Promise.resolve(personGroupId === survivor.personGroupId ? survivor : removed),
      );
      mocks.person.delete.mockResolvedValue([removed]);
      return { auth, survivor, removed };
    };

    it('reevaluates all photos affected by a merge even without identity captions', async () => {
      const { auth, survivor, removed } = setupMerge();
      const assetId = AssetFactory.create().id;
      mocks.person.getAssetIdsForPeople.mockResolvedValue([assetId]);
      await sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] });
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetsChanged', { assetIds: [assetId] });
    });

    it("keeps the merged-away person's categories on the person who stays, before deleting them (FL-874)", async () => {
      const { auth, survivor, removed } = setupMerge();
      await expect(sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] })).resolves.toEqual([
        { id: removed.personGroupId, success: true },
      ]);
      expect(mocks.person.copyCategoryMembers).toHaveBeenCalledWith(
        auth.user.id,
        removed.personGroupId,
        survivor.personGroupId,
      );
      expect(mocks.person.copyCategoryMembers.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.person.delete.mock.invocationCallOrder[0],
      );
    });

    it('preserves the mapping when identity-refresh admission fails', async () => {
      const { auth, survivor, removed } = setupMerge();
      mocks.job.queue.mockRejectedValueOnce(new Error('queue failed'));
      await expect(sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] })).resolves.toEqual([
        { id: removed.personGroupId, success: true },
      ]);
      expect(mocks.person.repointPartnerPersonLinks).toHaveBeenCalledWith(
        auth.user.id,
        removed.personGroupId,
        survivor.personGroupId,
      );
      expect(mocks.person.repointPartnerPersonLinks.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.job.queue.mock.invocationCallOrder[0],
      );
    });

    it("answers for the caller's own person when another owner's copy cannot be merged", async () => {
      const { auth, survivor, removed } = setupMerge();
      const other = AuthFactory.create().user.id;
      const people = [
        { ...survivor, ownerId: other, name: '' },
        { ...removed, ownerId: other, name: '' },
        survivor,
        removed,
      ];
      mocks.person.getForMergePerson.mockResolvedValue(people);
      mocks.person.getByGroupId.mockImplementation(({ ownerId, personGroupId }) =>
        Promise.resolve(people.find((row) => row.ownerId === ownerId && row.personGroupId === personGroupId)),
      );
      mocks.person.repointPartnerPersonLinks.mockRejectedValueOnce(new Error('mapping failed'));
      await expect(sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] })).resolves.toEqual([
        { id: removed.personGroupId, success: true },
      ]);
    });

    it('refuses the merge before deletion and jobs when mapping persistence fails', async () => {
      const { auth, survivor, removed } = setupMerge();
      mocks.person.repointPartnerPersonLinks.mockRejectedValueOnce(new Error('mapping failed'));
      const result = await sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] });
      expect(result).toEqual([{ id: removed.personGroupId, success: false, error: BulkIdErrorReason.UNKNOWN }]);
      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('finishes the database merge before thumbnail removal or identity jobs', async () => {
      const { auth, survivor, removed } = setupMerge();
      let committed = false;
      mocks.person.withMergeWrite.mockImplementation(async (write) => {
        const result = await write();
        expect(mocks.person.reassignFaces).toHaveBeenCalled();
        expect(mocks.person.repointPartnerPersonLinks).toHaveBeenCalled();
        expect(mocks.person.delete).toHaveBeenCalled();
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
        committed = true;
        return result;
      });
      mocks.storage.unlink.mockImplementation(() => {
        expect(committed).toBe(true);
        return Promise.resolve(undefined as never);
      });
      mocks.job.queue.mockImplementation(() => {
        expect(committed).toBe(true);
        return Promise.resolve(undefined as never);
      });
      await sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] });
      expect(committed).toBe(true);
    });
  });

  // FL-864, FL-941: a merge keeps the survivor's date of passing and notes and fills in what it lacks
  describe('merge carries the person profile', () => {
    type Profile = { deathDate: string | null; notes: string | null };
    const setupMerge = (survivorProfile?: Profile, removedProfile?: Profile, birthDate: Date | null = null) => {
      const auth = AuthFactory.create();
      const survivor = PersonFactory.create({ ownerId: auth.user.id, name: 'Rose', birthDate });
      const removed = PersonFactory.create({ ownerId: auth.user.id, name: 'Rosie' });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([survivor.personGroupId, removed.personGroupId]));
      mocks.person.getForMergePerson.mockResolvedValue([survivor, removed]);
      mocks.person.getByGroupId.mockImplementation(({ personGroupId }) =>
        Promise.resolve(personGroupId === survivor.personGroupId ? survivor : removed),
      );
      mocks.person.getProfile.mockImplementation(({ personGroupId }) =>
        Promise.resolve(personGroupId === survivor.personGroupId ? survivorProfile : removedProfile),
      );
      mocks.person.delete.mockResolvedValue([removed]);
      const merge = () => sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] });
      const id = { ownerId: auth.user.id, personGroupId: survivor.personGroupId };
      return { merge, id };
    };

    it('fills a missing date of passing and notes from the merged-away person, before deleting them', async () => {
      const { merge, id } = setupMerge(undefined, { deathDate: '2020-05-06', notes: 'Loved gardens' });

      await expect(merge()).resolves.toEqual([expect.objectContaining({ success: true })]);

      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(expect.objectContaining(id), {
        deathDate: '2020-05-06',
        notes: 'Loved gardens',
      });
      expect(mocks.person.upsertProfile.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.person.delete.mock.invocationCallOrder[0],
      );
    });

    it("keeps the survivor's own date of passing and appends the other notes after a blank line", async () => {
      const { merge, id } = setupMerge(
        { deathDate: '2021-01-02', notes: 'Grandma' },
        { deathDate: '2020-05-06', notes: 'Loved gardens' },
      );

      await merge();

      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(expect.objectContaining(id), {
        notes: 'Grandma\n\nLoved gardens',
      });
    });

    it('keeps the joined notes within the limit', async () => {
      const { merge } = setupMerge(
        { deathDate: null, notes: 'a'.repeat(PERSON_NOTES_MAX_LENGTH - 5) },
        { deathDate: null, notes: 'b'.repeat(50) },
      );

      await merge();

      const [[, values]] = mocks.person.upsertProfile.mock.calls;
      expect(values.notes).toHaveLength(PERSON_NOTES_MAX_LENGTH);
      expect(values.notes).toBe(`${'a'.repeat(PERSON_NOTES_MAX_LENGTH - 5)}\n\nbbb`);
    });

    it('changes nothing when the merged-away person has no profile', async () => {
      const { merge } = setupMerge({ deathDate: '2021-01-02', notes: 'Grandma' }, undefined);

      await merge();

      expect(mocks.person.upsertProfile).not.toHaveBeenCalled();
    });

    // FL-1814
    const setupBirthMerge = (survivorBirth: Date | null, survivorPrecision: string | null) => {
      const auth = AuthFactory.create();
      const survivor = PersonFactory.create({ ownerId: auth.user.id, name: 'Rose', birthDate: survivorBirth });
      const removed = PersonFactory.create({ ownerId: auth.user.id, name: 'Rosie', birthDate: new Date('1987-03-01') });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([survivor.personGroupId, removed.personGroupId]));
      mocks.person.getForMergePerson.mockResolvedValue([survivor, removed]);
      mocks.person.update.mockResolvedValue({ ...survivor, birthDate: removed.birthDate });
      mocks.person.getByGroupId.mockImplementation(({ personGroupId }) =>
        Promise.resolve(personGroupId === survivor.personGroupId ? survivor : removed),
      );
      const profile = (birthDatePrecision: string | null) => ({ deathDate: null, notes: null, birthDatePrecision });
      mocks.person.getProfile.mockImplementation(({ personGroupId }) =>
        Promise.resolve(
          (personGroupId === survivor.personGroupId ? profile(survivorPrecision) : profile('month')) as never,
        ),
      );
      mocks.person.delete.mockResolvedValue([removed]);
      return () => sut.mergePeople(auth, { ids: [survivor.personGroupId, removed.personGroupId] });
    };

    it('writes a date of birth taken over inside the merge, with its precision', async () => {
      const merge = setupBirthMerge(null, null);

      await expect(merge()).resolves.toEqual([expect.objectContaining({ success: true })]);

      expect(mocks.person.update).toHaveBeenCalledWith(expect.objectContaining({ birthDate: new Date('1987-03-01') }));
      expect(mocks.person.withMergeWrite.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.person.update.mock.invocationCallOrder[0],
      );
      expect(mocks.person.upsertProfile).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ birthDatePrecision: 'month' }),
      );
    });

    it('keeps an exact date of birth the survivor already had, even on the same day', async () => {
      const merge = setupBirthMerge(new Date('1987-03-01'), null);

      await merge();

      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.person.upsertProfile).not.toHaveBeenCalled();
    });

    it("does not take a date of passing before the survivor's date of birth", async () => {
      const { merge } = setupMerge(undefined, { deathDate: '1980-01-01', notes: null }, new Date('1990-02-03'));

      await merge();

      expect(mocks.person.upsertProfile).not.toHaveBeenCalled();
    });
  });

  describe('merge-suggestion verdict cleanup (FL-57)', suiteBlock_46);
  function suiteBlock_46() {
    it("should drop the owner's stale verdicts when a person is deleted", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ ownerId: auth.user.id });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.delete.mockResolvedValue([person]);

      await sut.delete(auth, person.personGroupId);

      expect(mocks.person.reanchorMergeVerdicts).toHaveBeenCalledWith(auth.user.id);
    });

    it("should drop a deleted account's verdicts and correction history", async () => {
      await sut.onUserDelete(UserFactory.create({ id: 'user-1' }));
      expect(mocks.person.deleteForkPeopleData).toHaveBeenCalledWith('user-1');
    });

    it('should skip the cleanup during a database handoff', specCase_47);
    async function specCase_47() {
      mocks.person.deleteForkPeopleData.mockRejectedValue(new ConflictException('handoff'));
      await expect(sut.onUserDelete(UserFactory.create({ id: 'user-1' }))).resolves.toBeUndefined();
    }
  }
  describe('face model change', () => {
    const config = (modelName: string, enabled = true) =>
      ({ machineLearning: { enabled, facialRecognition: { enabled, modelName } } }) as SystemConfig;
    const findEverythingAgain = { name: JobName.AssetDetectFacesQueueAll, data: { force: true } };

    it('finds every face again when the saved model differs from the one faces were found with', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ modelName: 'buffalo_l' });

      await sut.onConfigUpdate({ newConfig: config('antelopev2'), oldConfig: config('buffalo_l') });

      expect(mocks.job.queue).toHaveBeenCalledWith(findEverythingAgain);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FaceModelState, {
        modelName: 'antelopev2',
      });
    });

    it('finds every face again at start-up when a config file or a restore changed the model', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ modelName: 'buffalo_l' });

      await sut.onConfigInit({ newConfig: config('antelopev2') });

      expect(mocks.job.queue).toHaveBeenCalledWith(findEverythingAgain);
    });

    it('does nothing while the model is the one faces were found with', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ modelName: 'buffalo_l' });

      await sut.onConfigUpdate({ newConfig: config('buffalo_l'), oldConfig: config('buffalo_l') });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('only remembers the model on a server that has none remembered yet', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);

      await sut.onConfigInit({ newConfig: config('buffalo_l') });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FaceModelState, {
        modelName: 'buffalo_l',
      });
    });

    it('waits while face recognition is off, so turning it on later still finds faces again', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ modelName: 'buffalo_l' });

      await sut.onConfigUpdate({ newConfig: config('antelopev2', false), oldConfig: config('buffalo_l') });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });
  });

  describe('queueing face detection (handleQueueDetectFaces)', suiteBlock_48);
  function suiteBlock_48() {
    it('skips queueing when machine learning is turned off', specCase_49);
    async function specCase_49() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);
      const status = await service.handleQueueDetectFaces({});
      expect(status).toBe(JobStatus.Skipped);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.assetJob.selectionForDetectFacesJob).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).not.toHaveBeenCalled();
      expect(deps.systemMetadata.get).toHaveBeenCalled();
    }

    it('queues missing assets when force is false', specCase_50);
    async function specCase_50() {
      const candidate = AssetFactory.create();
      deps.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [candidate] }) as never);

      await service.handleQueueDetectFaces({ force: false });

      expect(deps.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(false);
      expect(deps.person.vacuum).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        deps.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
    }

    it('queues every asset when forced without tearing down existing people', specCase_51);
    async function specCase_51() {
      const candidate = AssetFactory.create();
      const existing = PersonFactory.create();

      deps.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [candidate] }) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([existing]);
      deps.person.delete.mockResolvedValue([existing]);

      await service.handleQueueDetectFaces({ force: true });

      expect(deps.person.deleteFaces).not.toHaveBeenCalled();
      expect(deps.person.delete).not.toHaveBeenCalled();
      expect(deps.person.deleteEmptyGroups).not.toHaveBeenCalled();
      expect(deps.person.vacuum).not.toHaveBeenCalled();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
      expect(deps.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(true);
      expect(deps.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        deps.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
    }
    it('refreshes assets and schedules person cleanup when force is omitted', specCase_52);
    async function specCase_52() {
      const candidate = AssetFactory.create();
      deps.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [candidate] }) as never);
      await service.handleQueueDetectFaces({ force: undefined });
      expect(deps.person.deleteGroups).not.toHaveBeenCalled();
      expect(deps.person.deleteFaces).not.toHaveBeenCalled();
      expect(deps.person.vacuum).not.toHaveBeenCalled();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
      expect(deps.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(undefined);
      expect(deps.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        deps.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.PersonCleanup });
    }

    it('preserves existing people and explicit face decisions when forced', specCase_53);
    async function specCase_53() {
      const candidate = AssetFactory.create();
      const assignedFace = AssetFaceFactory.from().person().build();
      const existing = PersonFactory.create();

      deps.person.getAll.mockReturnValue(makeStream([assignedFace.person!, existing]));
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([assignedFace]) as never);
      deps.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [candidate] }) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([existing]);
      deps.person.delete.mockResolvedValue([existing]);
      deps.person.deleteFaces.mockResolvedValue();

      await service.handleQueueDetectFaces({ force: true });

      expect(deps.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(true);
      expect(deps.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        deps.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
      expect(deps.person.delete).not.toHaveBeenCalled();
      expect(deps.person.deleteEmptyGroups).not.toHaveBeenCalled();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
      expect(deps.person.vacuum).not.toHaveBeenCalled();
    }
  }

  describe('queueing face recognition (handleQueueRecognizeFaces)', suiteBlock_54);
  function suiteBlock_54() {
    it('skips queueing recognition when machine learning is turned off', specCase_55);
    async function specCase_55() {
      deps.job.getJobCounts.mockResolvedValue(idleJobCounts);
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(service.handleQueueRecognizeFaces({})).resolves.toBe(JobStatus.Skipped);
      expect(deps.person.selectionForFaces).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).not.toHaveBeenCalled();
      expect(deps.systemMetadata.get).toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }

    it('materializes its own selection even when other recognition work is waiting', specCase_56);
    async function specCase_56() {
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([]) as never);
      await expect(service.handleQueueRecognizeFaces({})).resolves.toBe(JobStatus.Success);
      expect(deps.job.queueSelection).toHaveBeenCalledOnce();
      expect(deps.job.getJobCounts).not.toHaveBeenCalled();
    }

    it('queues unassigned ML faces when force is not set', specCase_57);
    async function specCase_57() {
      const pendingFace = AssetFaceFactory.create();
      deps.job.getJobCounts.mockResolvedValue(idleJobCounts);
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([pendingFace]) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([]);

      await service.handleQueueRecognizeFaces({});

      const unassignedMl = { personGroupId: null, sourceType: SourceType.MachineLearning };
      expect(deps.person.selectionForFaces).toHaveBeenCalledWith(unassignedMl);
      const defaultOpts = { deferred: false, force: false };
      expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), defaultOpts);
      const anyStamp = expect.any(String);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: anyStamp,
      });
      expect(deps.person.vacuum).not.toHaveBeenCalled();
    }
    it('queues all ML faces when forced', specCase_58);
    async function specCase_58() {
      const pendingFace = AssetFaceFactory.create();
      deps.job.getJobCounts.mockResolvedValue(idleJobCounts);
      deps.person.getAll.mockReturnValue(makeStream());
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([pendingFace]) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([]);
      await service.handleQueueRecognizeFaces({ force: true });
      const mlSource = SourceType.MachineLearning;
      const forcedSelection = { clusterGroupId: undefined, sourceType: mlSource };
      expect(deps.person.selectionForFaces).toHaveBeenCalledWith(forcedSelection);
      const forcedOpts = { deferred: false, force: true };
      expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), forcedOpts);
      const anyStamp = expect.any(String);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: anyStamp,
      });
      expect(deps.person.vacuum).not.toHaveBeenCalled();
    }

    it('runs nightly recognition when new faces arrived since the prior run', specCase_59);
    async function specCase_59() {
      const recentFace = AssetFaceFactory.create();
      deps.person.getLatestFaceDate.mockResolvedValue(new Date().toISOString());
      deps.job.getJobCounts.mockResolvedValue(idleJobCounts);
      deps.person.getAll.mockReturnValue(makeStream());
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([recentFace]) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([]);
      deps.person.unassignFaces.mockResolvedValue();

      await service.handleQueueRecognizeFaces({ force: false, nightly: true });

      expect(deps.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState);
      expect(deps.person.getLatestFaceDate).toHaveBeenCalledOnce();
      const unassignedMl = { personGroupId: null, sourceType: SourceType.MachineLearning };
      expect(deps.person.selectionForFaces).toHaveBeenCalledWith(unassignedMl);
      const defaultOpts = { deferred: false, force: false };
      expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), defaultOpts);
      const anyStamp = expect.any(String);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: anyStamp,
      });
      expect(deps.person.vacuum).not.toHaveBeenCalled();
    }

    it('does not count one group’s run as a run over everything', async () => {
      deps.job.getJobCounts.mockResolvedValue(idleJobCounts);
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([]) as never);
      await service.handleQueueRecognizeFaces({ force: true, clusterGroupId: 'group' });
      expect(deps.job.queueSelection).toHaveBeenCalledOnce();
      expect(deps.systemMetadata.set).not.toHaveBeenCalledWith(
        SystemMetadataKey.FacialRecognitionState,
        expect.anything(),
      );
    });

    it('skips nightly recognition when no new faces appeared after lastRun', specCase_60);
    async function specCase_60() {
      const previousRun = new Date();

      deps.systemMetadata.get.mockResolvedValue({ lastRun: previousRun.toISOString() });
      deps.person.getLatestFaceDate.mockResolvedValue(new Date(previousRun.getTime() - 1).toISOString());
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([AssetFaceFactory.create()]) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([]);

      await service.handleQueueRecognizeFaces({ force: true, nightly: true });

      expect(deps.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState);
      expect(deps.person.getLatestFaceDate).toHaveBeenCalledOnce();
      expect(deps.person.selectionForFaces).not.toHaveBeenCalled();
      expect(deps.job.queueSelection).not.toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.person.vacuum).not.toHaveBeenCalled();
    }

    it('retains existing people and assignments during forced recognition queueing', specCase_61);
    async function specCase_61() {
      const assignedFace = AssetFaceFactory.from().person().build();
      const existing = PersonFactory.create();

      deps.job.getJobCounts.mockResolvedValue(idleJobCounts);
      deps.person.getAll.mockReturnValue(makeStream([assignedFace.person!, existing]));
      deps.person.selectionForFaces.mockReturnValue(wrapFaceSelection([assignedFace]) as never);
      deps.person.getAllWithoutFaces.mockResolvedValue([existing]);
      deps.person.delete.mockResolvedValue([existing]);
      deps.person.unassignFaces.mockResolvedValue();

      await service.handleQueueRecognizeFaces({ force: true });

      expect(deps.person.deleteFaces).not.toHaveBeenCalled();
      expect(deps.person.unassignFaces).not.toHaveBeenCalled();
      const forcedOpts = { deferred: false, force: true };
      expect(deps.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), forcedOpts);
      expect(deps.person.delete).not.toHaveBeenCalled();
      expect(deps.person.deleteEmptyGroups).not.toHaveBeenCalled();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
      expect(deps.person.vacuum).not.toHaveBeenCalled();
    }
  }
  describe('handleQueueFaceEyeScores', suiteBlock_2);
  function suiteBlock_2() {
    it("queues a Clients shoot's photos before the rest of the library", specCase_3);
    async function specCase_3() {
      mocks.machineLearning.hasLocalEyeScoreWorker.mockReturnValue(true);
      mocks.assetJob.selectionForFaceEyeScores.mockImplementation(({ inShoot }) => ({ inShoot }) as never);
      await expect(sut.handleQueueFaceEyeScores({})).resolves.toBe(JobStatus.Success);
      expect(mocks.job.queueSelection.mock.calls).toEqual([
        [JobName.FaceEyeScore, { inShoot: true }, {}, undefined, `${JobName.FaceEyeScore}:shoot`],
        [JobName.FaceEyeScore, { inShoot: false }, {}, undefined, `${JobName.FaceEyeScore}:library`],
      ]);
      const expectedEyeQuery = { force: undefined, inShoot: true, version: EYE_SCORE_VERSION };
      expect(mocks.assetJob.selectionForFaceEyeScores).toHaveBeenCalledWith(expectedEyeQuery);
    }
    it('skips while eye scores are off', specCase_eyeOff);
    async function specCase_eyeOff() {
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { eyeScores: { enabled: false } } });
      await expect(sut.handleQueueFaceEyeScores({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
    }
    it('skips when neither a local ML worker nor a ready desktop helper can score eyes', async () => {
      mocks.machineLearning.hasLocalEyeScoreWorker.mockReturnValue(false);
      mocks.user.getList.mockResolvedValue([{ id: 'owner-1' }] as never);
      mocks.machineLearning.selectV3DesktopPool.mockResolvedValue({ desktopTask: undefined } as never);

      await expect(sut.handleQueueFaceEyeScores({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.machineLearning.selectV3DesktopPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          workloadKey: 'face-eye-score',
          modelName: 'buffalo_l-landmarks',
          ownerId: 'owner-1',
          requireReady: true,
        }),
      );
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
    });

    it('queues eye scores on desktop-only installs when an active owner has a ready desktop helper', async () => {
      mocks.machineLearning.hasLocalEyeScoreWorker.mockReturnValue(false);
      mocks.user.getList.mockResolvedValue([{ id: 'owner-1' }, { id: 'owner-2' }] as never);
      mocks.assetJob.selectionForFaceEyeScores.mockImplementation(({ inShoot }) => ({ inShoot }) as never);
      mocks.machineLearning.selectV3DesktopPool.mockImplementation((selection, options) =>
        Promise.resolve({
          ...selection,
          ...(options.ownerId === 'owner-2' ? { desktopTask: vi.fn() } : {}),
        }),
      );

      await expect(sut.handleQueueFaceEyeScores({})).resolves.toBe(JobStatus.Success);
      expect(mocks.machineLearning.selectV3DesktopPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ownerId: 'owner-1', requireReady: true }),
      );
      expect(mocks.machineLearning.selectV3DesktopPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ownerId: 'owner-2', requireReady: true }),
      );
      expect(mocks.job.queueSelection).toHaveBeenCalledTimes(2);
    });
  }

  describe('handleFaceEyeScore', () => {
    const withFaces = () =>
      AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif()
        .face({
          imageWidth: 400,
          imageHeight: 500,
          boundingBoxX1: 100,
          boundingBoxY1: 100,
          boundingBoxX2: 200,
          boundingBoxY2: 250,
        })
        .face({
          imageWidth: 400,
          imageHeight: 500,
          boundingBoxX1: 10,
          boundingBoxY1: 20,
          boundingBoxX2: 30,
          boundingBoxY2: 40,
        })
        .build();

    it('scores each face from its stored box, scaled to the preview', async () => {
      const asset = withFaces();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 800, height: 1000, isTransparent: false });
      mocks.machineLearning.faceEyeScoresLocal.mockResolvedValue([
        { eyesOpen: 0.9, eyeSharpness: 0.7 },
        { eyesOpen: null, eyeSharpness: null },
      ]);

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.machineLearning.faceEyeScoresLocal).toHaveBeenCalledWith(asset.files[0].path, [
        [200, 200, 400, 500],
        [20, 40, 60, 80],
      ]);
      expect(mocks.person.updateEyeScores).toHaveBeenCalledWith(
        [
          { id: asset.faces[0].id, eyesOpen: 0.9, eyeSharpness: 0.7 },
          { id: asset.faces[1].id, eyesOpen: null, eyeSharpness: null },
        ],
        EYE_SCORE_VERSION,
      );
    });

    it('records the photo before reading it and names it to the desktops', async () => {
      const asset = withFaces();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 800, height: 1000, isTransparent: false });
      vi.spyOn(sut as any, 'selectRoutedMlDestination').mockResolvedValue({});
      mocks.machineLearning.selectV3DesktopPool.mockResolvedValue({ desktopTask: vi.fn() } as never);
      mocks.machineLearning.faceEyeScores.mockResolvedValue([
        { eyesOpen: 0.9, eyeSharpness: 0.7 },
        { eyesOpen: 0.8, eyeSharpness: 0.6 },
      ]);

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.job.guardAssetSource).toHaveBeenCalledWith(asset.id, { derivatives: false });
      expect(mocks.job.guardAssetSource.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.assetJob.getForDetectFacesJob.mock.invocationCallOrder[0],
      );
      expect(mocks.machineLearning.selectV3DesktopPool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ workloadKey: 'face-eye-score', sourceAssetId: asset.id }),
      );
      expect(mocks.machineLearning.faceEyeScoresLocal).not.toHaveBeenCalled();
    });

    it('falls back to local eye scoring when desktop scoring fails and a local worker is available', async () => {
      const asset = withFaces();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 800, height: 1000, isTransparent: false });
      vi.spyOn(sut as any, 'selectRoutedMlDestination').mockResolvedValue({});
      mocks.machineLearning.selectV3DesktopPool.mockResolvedValue({ desktopTask: vi.fn() } as never);
      mocks.machineLearning.faceEyeScores.mockRejectedValue(new Error('desktop_inference_failed'));
      mocks.machineLearning.hasLocalEyeScoreWorker.mockReturnValue(true);
      mocks.machineLearning.faceEyeScoresLocal.mockResolvedValue([
        { eyesOpen: 0.9, eyeSharpness: 0.7 },
        { eyesOpen: 0.8, eyeSharpness: 0.6 },
      ]);

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.machineLearning.faceEyeScoresLocal).toHaveBeenCalledWith(asset.files[0].path, [
        [200, 200, 400, 500],
        [20, 40, 60, 80],
      ]);
      expect(mocks.person.updateEyeScores).toHaveBeenCalledWith(
        [
          { id: asset.faces[0].id, eyesOpen: 0.9, eyeSharpness: 0.7 },
          { id: asset.faces[1].id, eyesOpen: 0.8, eyeSharpness: 0.6 },
        ],
        EYE_SCORE_VERSION,
      );
    });

    it('leaves faces that are already scored', async () => {
      const asset = withFaces();
      for (const face of asset.faces) Object.assign(face, { eyeScoreVersion: EYE_SCORE_VERSION });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.machineLearning.faceEyeScoresLocal).not.toHaveBeenCalled();
    });

    it('keeps the faces unscored when the worker cannot score eyes yet', async () => {
      const asset = withFaces();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 400, height: 500, isTransparent: false });
      mocks.machineLearning.faceEyeScoresLocal.mockRejectedValue(new EyeScoresUnavailableError('404'));

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.person.updateEyeScores).not.toHaveBeenCalled();
    });

    it('stamps faces with degenerate bounding boxes so they are not re-queued every night', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif()
        .face({
          imageWidth: 400,
          imageHeight: 500,
          boundingBoxX1: 200,
          boundingBoxY1: 100,
          boundingBoxX2: 200,
          boundingBoxY2: 250,
        })
        .build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 400, height: 500, isTransparent: false });

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.machineLearning.faceEyeScoresLocal).not.toHaveBeenCalled();
      expect(mocks.person.updateEyeScores).toHaveBeenCalledWith(
        [{ id: asset.faces[0].id, eyesOpen: null, eyeSharpness: null }],
        EYE_SCORE_VERSION,
      );
    });

    it('stamps degenerate boxes alongside valid faces in the same photo', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif()
        .face({
          imageWidth: 400,
          imageHeight: 500,
          boundingBoxX1: 100,
          boundingBoxY1: 100,
          boundingBoxX2: 200,
          boundingBoxY2: 250,
        })
        .face({
          imageWidth: 400,
          imageHeight: 500,
          boundingBoxX1: 50,
          boundingBoxY1: 50,
          boundingBoxX2: 50,
          boundingBoxY2: 50,
        })
        .build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 400, height: 500, isTransparent: false });
      mocks.machineLearning.faceEyeScoresLocal.mockResolvedValue([{ eyesOpen: 0.85, eyeSharpness: 0.65 }]);

      await expect(sut.handleFaceEyeScore({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.person.updateEyeScores).toHaveBeenCalledWith(
        [
          { id: asset.faces[0].id, eyesOpen: 0.85, eyeSharpness: 0.65 },
          { id: asset.faces[1].id, eyesOpen: null, eyeSharpness: null },
        ],
        EYE_SCORE_VERSION,
      );
    });
  });

  describe('face detection job (handleDetectFaces)', suiteBlock_62);
  function suiteBlock_62() {
    it.each([false, true])(
      'preserves both competing identities before overlap preference (imported=%s)',
      async (preserveImportedFaces) => {
        const asset = AssetFactory.from()
          .file({ type: AssetFileType.Preview })
          .exif()
          .face({
            imageWidth: 400,
            imageHeight: 500,
            boundingBoxX1: 100,
            boundingBoxY1: 100,
            boundingBoxX2: 200,
            boundingBoxY2: 200,
            personGroupId: newUuid(),
          })
          .face({
            imageWidth: 400,
            imageHeight: 500,
            boundingBoxX1: 120,
            boundingBoxY1: 120,
            boundingBoxX2: 220,
            boundingBoxY2: 220,
            personGroupId: newUuid(),
          })
          .build();
        mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
        await sut.publishDetectedFaces(
          asset.id,
          {
            previewPath: asset.files[0].path,
            checksum: asset.checksum.toString('hex'),
            imageWidth: 400,
            imageHeight: 500,
            faces: [
              { boundingBox: { x1: 105, y1: 105, x2: 205, y2: 205 }, embedding: '[1,2,3]' },
              { boundingBox: { x1: 90, y1: 90, x2: 190, y2: 190 }, embedding: '[4,5,6]' },
            ],
          },
          preserveImportedFaces,
        );
        expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
          [],
          [],
          [
            { faceId: asset.faces[1].id, embedding: '[1,2,3]' },
            { faceId: asset.faces[0].id, embedding: '[4,5,6]' },
          ],
        );
        expect(mocks.job.queueAll).not.toHaveBeenCalled();
      },
    );

    it.each(
      [false, true].flatMap((preserveImportedFaces) =>
        [false, true].flatMap((overlap) =>
          [false, true].map((reverse) => ({ preserveImportedFaces, overlap, reverse })),
        ),
      ),
    )(
      'matches each retained face once in its own frame (imported=$preserveImportedFaces, overlap=$overlap, reverse=$reverse)',
      async ({ preserveImportedFaces, overlap, reverse }) => {
        const asset = AssetFactory.from()
          .file({ type: AssetFileType.Preview })
          .exif()
          .face({
            imageWidth: 800,
            imageHeight: 1000,
            boundingBoxX1: 200,
            boundingBoxY1: 200,
            boundingBoxX2: 400,
            boundingBoxY2: 400,
            personGroupId: newUuid(),
          })
          .face({
            imageWidth: 200,
            imageHeight: 250,
            boundingBoxX1: overlap ? 55 : 125,
            boundingBoxY1: overlap ? 55 : 125,
            boundingBoxX2: overlap ? 105 : 175,
            boundingBoxY2: overlap ? 105 : 175,
            personGroupId: newUuid(),
          })
          .build();
        const retained = [...asset.faces];
        if (reverse) asset.faces.reverse();
        mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
        const embeddings = ['[1,2,3]', '[4,5,6]'];
        const boxes = [
          { x1: 100, y1: 100, x2: 200, y2: 200 },
          overlap ? { x1: 110, y1: 110, x2: 210, y2: 210 } : { x1: 250, y1: 250, x2: 350, y2: 350 },
        ];
        await sut.publishDetectedFaces(
          asset.id,
          {
            previewPath: asset.files[0].path,
            checksum: asset.checksum.toString('hex'),
            imageWidth: 400,
            imageHeight: 500,
            faces: boxes.map((boundingBox, index) => ({ boundingBox, embedding: embeddings[index] })),
          },
          preserveImportedFaces,
        );
        expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
          [],
          [],
          retained.map((face, index) => ({
            faceId: face.id,
            embedding: embeddings[index],
          })),
        );
        expect(mocks.job.queueAll).not.toHaveBeenCalled();
      },
    );

    it("never detects a partner copy that follows its source's faces, and asks the source for them", async () => {
      const copy = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(copy));
      mocks.partnerOrigin.getOrigin.mockResolvedValue({
        id: copy.id,
        sourceId: 'source',
        ownerId: 'partner',
        rootOwnerId: 'owner',
        partnerSharedById: 'owner',
        overriddenFields: [],
        following: true,
      });
      mocks.partnerOrigin.getLiveSourceId.mockResolvedValue('source');
      mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue(['source']);

      await expect(sut.handleDetectFaces({ id: copy.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
      expect(mocks.partnerOrigin.getIdsWithFollowers).toHaveBeenCalledWith('asset', ['source']);
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PartnerPropagate, data: { kind: 'asset', sourceId: 'source', fields: ['faces'] } },
      ]);

      // a copy whose owner changed its faces detects its own
      mocks.partnerOrigin.getOrigin.mockResolvedValue({
        id: copy.id,
        sourceId: 'source',
        ownerId: 'partner',
        rootOwnerId: 'owner',
        partnerSharedById: 'owner',
        overriddenFields: ['faces'],
        following: true,
      });
      mocks.machineLearning.detectFaces.mockResolvedValue({ imageHeight: 1, imageWidth: 1, faces: [] });
      await sut.handleDetectFaces({ id: copy.id });
      expect(mocks.machineLearning.detectFaces).toHaveBeenCalled();
    });

    it('marks a following partner copy that already has faces as recognized so overnight checks do not loop', async () => {
      const copy = AssetFactory.from()
        .file({ type: AssetFileType.Preview })
        .exif()
        .face({
          imageWidth: 400,
          imageHeight: 500,
          boundingBoxX1: 10,
          boundingBoxY1: 10,
          boundingBoxX2: 100,
          boundingBoxY2: 100,
        })
        .build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(copy));
      mocks.partnerOrigin.getOrigin.mockResolvedValue({
        id: copy.id,
        sourceId: 'source',
        ownerId: 'partner',
        rootOwnerId: 'owner',
        partnerSharedById: 'owner',
        overriddenFields: [],
        following: true,
      });
      mocks.partnerOrigin.getLiveSourceId.mockResolvedValue('source');

      await expect(sut.handleDetectFaces({ id: copy.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueOutsideRun).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: copy.id,
        facesRecognizedAt: expect.any(Date),
      });
    });

    it('waits for a missing preview only while one can still arrive, and never for a hidden asset', async () => {
      const execution = {
        claim: { id: 'job', token: 'token', data: {} },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;
      const detect = (id: string) => queueExecution.run(execution, () => sut.handleDetectFaces({ id }));
      // A Live Photo's motion part is hidden and never gets a preview.
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(
        getForDetectedFaces(AssetFactory.from({ visibility: AssetVisibility.Hidden }).exif().build()),
      );
      await expect(detect('hidden')).resolves.toBe(JobStatus.Skipped);

      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(AssetFactory.from().exif().build()));
      await expect(detect('pending')).rejects.toThrow(JobDependencyUnavailable);
      // The run's thumbnail item for this damaged original has ended without a preview.
      mocks.job.previewMayArrive.mockResolvedValue(false);
      await expect(detect('damaged')).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.previewMayArrive).toHaveBeenCalledWith('damaged');
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
    });

    it('keeps face rows and recognition intents unpublished until acceptance, refusing changed previews', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      const execution: QueueExecution = {
        claim: {
          id: 'claim',
          token: 'token',
          name: 'fixture',
          queue: 'fixture',
          workerId: 'worker',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
          data: {},
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };
      await queueExecution.run(execution, () => sut.handleDetectFaces({ id: asset.id }));
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      const changed = getForDetectedFaces(asset);
      changed.files = changed.files.map((file) => ({ ...file, path: '/replacement-preview' }));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(changed);
      await expect(execution.adoptions[0]({} as never)).rejects.toThrow('Face source changed');
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
    });

    it('publishes prepared faces and recognition intents after accepted source verification', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      const execution: QueueExecution = {
        claim: {
          id: 'claim',
          token: 'token',
          name: 'fixture',
          queue: 'fixture',
          workerId: 'worker',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
          data: {},
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };
      await queueExecution.run(execution, () => sut.handleDetectFaces({ id: asset.id }));
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      await execution.adoptions[0]({} as never);
      expect(mocks.person.refreshFaces).toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: asset.id,
        facesRecognizedAt: expect.any(Date),
      });
    });

    it('leaves a photo routed to Frameleaf Cloud for a batch, detecting nothing here (FL-455)', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.assetJob.getForImageEnrichment.mockResolvedValue({ id: asset.id, ownerId: asset.ownerId } as never);
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.frameleafCloudConsented);

      await expect(sut.handleDetectFaces({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
    });

    it("makes a refused Frameleaf Cloud result on this server's own machine learning (FL-455)", async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.machineLearning.detectFaces.mockResolvedValue({ imageHeight: 500, imageWidth: 400, faces: [] });
      mocks.mlDestination.getById.mockImplementation((id) =>
        Promise.resolve(
          id === mlDestinationStub.local.id ? mlDestinationStub.local : mlDestinationStub.frameleafCloudConsented,
        ),
      );
      mocks.mlDestination.getAll.mockResolvedValue([
        mlDestinationStub.frameleafCloudConsented,
        mlDestinationStub.local,
      ]);
      mocks.mlDestination.getRoute.mockResolvedValue({
        workload: MlWorkload.Face,
        destinationId: mlDestinationStub.frameleafCloudConsented.id,
        modelId: null,
        updatedAt: new Date(),
      } as never);

      await sut.handleDetectFaces({ id: asset.id, onThisServer: true });

      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: mlDestinationStub.local.id }),
        expect.any(String),
        expect.anything(),
      );
    });

    it('refuses Frameleaf Cloud faces found in another preview or original (FL-455)', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      const detection = { checksum: asset.checksum.toString('hex'), imageWidth: 400, imageHeight: 500, faces: [] };
      const execution = {
        claim: { id: 'claim', token: 'token' },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      } as unknown as QueueExecution;

      await queueExecution.run(execution, () =>
        sut.publishDetectedFaces(asset.id, { ...detection, previewPath: '/elsewhere' }),
      );
      await expect(execution.adoptions[0]({} as never)).rejects.toThrow('Face source changed');
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
    });

    it('skips detection when machine learning is disabled', specCase_63);
    async function specCase_63() {
      deps.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);
      await expect(service.handleDetectFaces({ id: 'disabled-asset' })).resolves.toBe(JobStatus.Skipped);
      expect(deps.assetJob.getForDetectFacesJob).not.toHaveBeenCalled();
      expect(deps.machineLearning.detectFaces).not.toHaveBeenCalled();
      expect(deps.person.refreshFaces).not.toHaveBeenCalled();
      expect(deps.systemMetadata.get).toHaveBeenCalled();
    }
    it('skips detection when the asset has no preview file', specCase_64);
    async function specCase_64() {
      const withoutPreview = AssetFactory.from().exif().build();
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(withoutPreview));
      await service.handleDetectFaces({ id: withoutPreview.id });
      expect(deps.machineLearning.detectFaces).not.toHaveBeenCalled();
    }
    it('records facesRecognizedAt when detection yields zero faces', specCase_65);
    async function specCase_65() {
      const before = Date.now();
      const photo = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      deps.machineLearning.detectFaces.mockResolvedValue({ faces: [], imageHeight: 500, imageWidth: 400 });
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(photo));
      await service.handleDetectFaces({ id: photo.id });
      const expectedDest = expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) });
      const expectedModel = expect.objectContaining({ modelName: 'buffalo_l', minScore: 0.7 });
      expect(deps.machineLearning.detectFaces).toHaveBeenCalledWith(expectedDest, photo.files[0].path, expectedModel);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
      const anyDate = expect.any(Date);
      expect(deps.asset.upsertJobStatus).toHaveBeenCalledWith({ assetId: photo.id, facesRecognizedAt: anyDate });
      const stamped = deps.asset.upsertJobStatus.mock.calls[0][0].facesRecognizedAt as Date;
      expect(stamped.getTime()).toBeGreaterThan(before);
    }

    it('persists a newly detected face and schedules facial recognition', specCase_66);
    async function specCase_66() {
      const photo = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const detected = AssetFaceFactory.create({ assetId: photo.id });
      deps.crypto.randomUUID.mockReturnValue(detected.id);
      deps.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(detected));
      deps.search.searchFaces.mockResolvedValue([getForFaceSearch(detected, 0.7)]);
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(photo));
      deps.person.refreshFaces.mockResolvedValue();

      await service.handleDetectFaces({ id: photo.id });

      const newFaces = [expect.objectContaining({ id: detected.id, assetId: photo.id })];
      const emptyRemovals: string[] = [];
      const newEmbeddings = [{ faceId: detected.id, embedding: '[1, 2, 3, 4]' }];
      expect(deps.person.refreshFaces).toHaveBeenCalledWith(newFaces, emptyRemovals, newEmbeddings);
      expect(deps.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: detected.id } }]);
      expect(deps.person.reassignFace).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('removes stale faces absent from the new detection output', specCase_67);
    async function specCase_67() {
      const photo = AssetFactory.from().face().file({ type: AssetFileType.Preview }).exif().build();
      deps.machineLearning.detectFaces.mockResolvedValue({ imageWidth: 400, imageHeight: 500, faces: [] });
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(photo));

      await service.handleDetectFaces({ id: photo.id });

      expect(deps.person.refreshFaces).toHaveBeenCalledWith([], [photo.faces[0].id], []);
      expect(deps.job.queueAll).not.toHaveBeenCalled();
      expect(deps.person.reassignFace).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('inserts new faces while dropping unmatched prior faces', specCase_68);
    async function specCase_68() {
      const photoId = newUuid();
      const shiftedBox = { boundingBoxX1: 210, boundingBoxX2: 310, boundingBoxY1: 210, boundingBoxY2: 310 };
      const freshFace = AssetFaceFactory.create({ assetId: photoId, ...shiftedBox });
      const photo = AssetFactory.from({ id: photoId }).face().file({ type: AssetFileType.Preview }).exif().build();
      deps.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(freshFace));
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(photo));
      deps.crypto.randomUUID.mockReturnValue(freshFace.id);
      deps.person.refreshFaces.mockResolvedValue();

      await service.handleDetectFaces({ id: photo.id });

      const addedFaces = [expect.objectContaining({ id: freshFace.id, assetId: photo.id })];
      const removedIds = [photo.faces[0].id];
      const embeddings = [{ faceId: freshFace.id, embedding: '[1, 2, 3, 4]' }];
      expect(deps.person.refreshFaces).toHaveBeenCalledWith(addedFaces, removedIds, embeddings);
      expect(deps.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: freshFace.id } }]);
      expect(deps.person.reassignFace).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }
    it.each([true, false])(
      'keeps an unmatched imported face and still adds the new one (imported=%s)',
      async (imported) => {
        const assetId = newUuid();
        const face = AssetFaceFactory.create({
          assetId,
          boundingBoxX1: 200,
          boundingBoxX2: 300,
          boundingBoxY1: 200,
          boundingBoxY2: 300,
        });
        const asset = AssetFactory.from({ id: assetId })
          .face({ sourceType: SourceType.MachineLearning, correctedAt: null, personGroupId: newUuid() })
          .file({ type: AssetFileType.Preview })
          .exif()
          .build();
        mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
        mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
        mocks.crypto.randomUUID.mockReturnValue(face.id);
        mocks.person.refreshFaces.mockResolvedValue();
        // a face detected here has an embedding, so it is cleaned up as usual
        if (!imported) mocks.person.getUnembeddedFaceIds.mockResolvedValue(new Set());

        await expect(sut.handleDetectFaces({ id: asset.id, preserveImportedFaces: true })).resolves.toBe(
          JobStatus.Success,
        );

        expect(mocks.person.getUnembeddedFaceIds).toHaveBeenCalledWith([asset.faces[0].id]);
        expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
          [expect.objectContaining({ id: face.id, assetId: asset.id })],
          imported ? [] : [asset.faces[0].id],
          [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
        );
        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: face.id } }]);
        expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({ assetId, facesRecognizedAt: expect.any(Date) });
      },
    );

    it('repairs a matched imported ML face only at publication without replacing its identity', async () => {
      const face = AssetFaceFactory.create({
        sourceType: SourceType.MachineLearning,
        correctedAt: null,
        deletedAt: null,
        personGroupId: newUuid(),
      });
      const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      const execution: QueueExecution = {
        claim: {} as never,
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };

      await queueExecution.run(execution, () => sut.handleDetectFaces({ id: asset.id }));
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      await execution.adoptions[0]({} as never);

      expect(mocks.person.refreshFaces).toHaveBeenCalledExactlyOnceWith(
        [],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.crypto.randomUUID).not.toHaveBeenCalled();
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    describe('where a detected face is stored (FL-1387)', () => {
      // found again 10 px to the right of the stored box (100..200 in a 400 x 500 preview)
      const foundAgain = (face: ReturnType<typeof AssetFaceFactory.create>) => {
        const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
        const detection = getAsDetectedFace({ ...face, boundingBoxX1: 110, boundingBoxX2: 210 });
        mocks.machineLearning.detectFaces.mockResolvedValue(detection);
        mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
        return asset;
      };
      const moved = {
        imageWidth: 400,
        imageHeight: 500,
        boundingBoxX1: 110,
        boundingBoxY1: 100,
        boundingBoxX2: 210,
        boundingBoxY2: 200,
        isVisible: true,
      };

      it('gives a face found again the box the detector finds now', async () => {
        const face = AssetFaceFactory.create({ personGroupId: newUuid() });
        const asset = foundAgain(face);

        await sut.handleDetectFaces({ id: asset.id });

        expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
          [],
          [],
          [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
        );
        expect(mocks.person.moveDetectedFace).toHaveBeenCalledExactlyOnceWith(face.id, moved);
        expect(mocks.job.queueAll).not.toHaveBeenCalled();
      });

      it("makes a person's main photo again when the face it is cut from moves", async () => {
        const featured = { ownerId: newUuid(), personGroupId: newUuid() };
        const face = AssetFaceFactory.create({ personGroupId: featured.personGroupId });
        const asset = foundAgain(face);
        mocks.person.moveDetectedFace.mockResolvedValue([featured]);

        await sut.handleDetectFaces({ id: asset.id });

        expect(mocks.job.queueAll).toHaveBeenCalledExactlyOnceWith([
          { name: JobName.PersonGenerateThumbnail, data: featured },
        ]);
      });

      it.each([
        ['a person decided about', { correctedAt: newDate() }, {}],
        ['read from the file', { sourceType: SourceType.Exif }, {}],
        ['whose import is being completed', {}, { preserveImportedFaces: true }],
      ])('leaves the box of a face %s', async (_name, dto, job) => {
        const asset = foundAgain(AssetFaceFactory.create(dto));

        await sut.handleDetectFaces({ id: asset.id, ...job });

        expect(mocks.person.refreshFaces).toHaveBeenCalled();
        expect(mocks.person.moveDetectedFace).not.toHaveBeenCalled();
      });

      it('writes nothing for a face found exactly where it is stored', async () => {
        const face = AssetFaceFactory.create();
        const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
        mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
        mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

        await sut.handleDetectFaces({ id: asset.id });

        expect(mocks.person.moveDetectedFace).not.toHaveBeenCalled();
      });

      it.each([
        ['shows a new face inside the crop', { x: 100, y: 100, width: 400, height: 400 }, true],
        ['hides a new face the crop leaves out', { x: 400, y: 0, width: 400, height: 1000 }, false],
      ])('%s', async (_name, parameters, isVisible) => {
        // an 800 x 1000 photo with a 400 x 500 preview: the face at 100..200 is at 200..400 in the photo
        const asset = AssetFactory.from()
          .file({ type: AssetFileType.Preview })
          .exif({ exifImageWidth: 800, exifImageHeight: 1000 })
          .edit({ action: AssetEditAction.Crop, parameters })
          .build();
        const face = AssetFaceFactory.create({ assetId: asset.id });
        mocks.crypto.randomUUID.mockReturnValue(face.id);
        mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
        mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

        await sut.handleDetectFaces({ id: asset.id });

        expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
          [expect.objectContaining({ id: face.id, boundingBoxX1: 100, imageWidth: 400, isVisible })],
          [],
          [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
        );
      });
    });

    it('attaches a fresh embedding to an overlapping EXIF face and schedules merge refresh', specCase_69);
    async function specCase_69() {
      const exifFace = AssetFaceFactory.create({ sourceType: SourceType.Exif });
      const photo = AssetFactory.from().face(exifFace).file({ type: AssetFileType.Preview }).exif().build();
      deps.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(exifFace));
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(photo));
      deps.person.refreshFaces.mockResolvedValue();
      deps.assetJob.getOwnerId.mockResolvedValue(photo.ownerId);
      await service.handleDetectFaces({ id: photo.id });
      const emptyInserts: unknown[] = [];
      const emptyDeletes: string[] = [];
      const updatedEmbeds = [{ faceId: exifFace.id, embedding: '[1, 2, 3, 4]' }];
      expect(deps.person.refreshFaces).toHaveBeenCalledWith(emptyInserts, emptyDeletes, updatedEmbeds);
      // FL-1790: a face found again has a new embedding, so the owner's stored pairs are measured again
      expect(deps.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: photo.ownerId } },
      ]);
      expect(deps.job.queueAll).not.toHaveBeenCalled();
      expect(deps.person.reassignFace).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('creates a separate face when no existing EXIF face matches the detection', specCase_70);
    async function specCase_70() {
      const photoId = newUuid();
      const exifFace = AssetFaceFactory.create({ assetId: photoId, sourceType: SourceType.Exif });
      const photo = AssetFactory.from({ id: photoId }).file({ type: AssetFileType.Preview }).exif().build();
      deps.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(exifFace));
      deps.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(photo));
      deps.crypto.randomUUID.mockReturnValue(exifFace.id);

      await service.handleDetectFaces({ id: photo.id });

      const createdExif = [expect.objectContaining({ id: exifFace.id, assetId: photo.id })];
      const noneRemoved: string[] = [];
      const exifEmbeds = [{ faceId: exifFace.id, embedding: '[1, 2, 3, 4]' }];
      expect(deps.person.refreshFaces).toHaveBeenCalledWith(createdExif, noneRemoved, exifEmbeds);
      expect(deps.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: exifFace.id } }]);
      expect(deps.person.reassignFace).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('requests and persists inline eye scores for both new and matched faces', async () => {
      const existingFace = AssetFaceFactory.create({
        sourceType: SourceType.Exif,
        imageWidth: 400,
        imageHeight: 400,
        boundingBoxX1: 10,
        boundingBoxY1: 10,
        boundingBoxX2: 90,
        boundingBoxY2: 90,
      });
      const newFaceId = newUuid();
      const asset = AssetFactory.from().face(existingFace).file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.assetJob.getOwnerId.mockResolvedValue(asset.ownerId);
      mocks.crypto.randomUUID.mockReturnValue(newFaceId);
      mocks.person.refreshFaces.mockResolvedValue();
      mocks.person.updateEyeScores.mockResolvedValue();
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 400,
        imageWidth: 400,
        faces: [
          {
            boundingBox: { x1: 10, y1: 10, x2: 90, y2: 90 },
            embedding: '[1, 2, 3, 4]',
            score: 0.99,
            eyesOpen: 0.92,
            eyeSharpness: 0.81,
          },
          {
            boundingBox: { x1: 200, y1: 200, x2: 280, y2: 280 },
            embedding: '[5, 6, 7, 8]',
            score: 0.98,
            eyesOpen: null,
            eyeSharpness: 0.45,
          },
        ],
      });

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ eyeScores: true }),
      );
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            id: newFaceId,
            eyesOpen: null,
            eyeSharpness: 0.45,
            eyeScoreVersion: expect.any(Number),
          }),
        ],
        [],
        [
          { faceId: existingFace.id, embedding: '[1, 2, 3, 4]' },
          { faceId: newFaceId, embedding: '[5, 6, 7, 8]' },
        ],
      );
      expect(mocks.person.updateEyeScores).toHaveBeenCalledWith(
        [{ id: existingFace.id, eyesOpen: 0.92, eyeSharpness: 0.81 }],
        expect.any(Number),
      );
    });

    it('keeps retained face scores untouched when the stored box differs from the detector box', async () => {
      const retainedFace = AssetFaceFactory.create({
        sourceType: SourceType.Exif,
        imageWidth: 400,
        imageHeight: 400,
        boundingBoxX1: 10,
        boundingBoxY1: 10,
        boundingBoxX2: 95,
        boundingBoxY2: 95,
      });
      const asset = AssetFactory.from().face(retainedFace).file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.assetJob.getOwnerId.mockResolvedValue(asset.ownerId);
      mocks.person.refreshFaces.mockResolvedValue();
      mocks.person.updateEyeScores.mockResolvedValue();
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 400,
        imageWidth: 400,
        faces: [
          {
            boundingBox: { x1: 10, y1: 10, x2: 90, y2: 90 },
            embedding: '[1, 2, 3, 4]',
            score: 0.99,
            eyesOpen: null,
            eyeSharpness: null,
          },
        ],
      });

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.updateEyeScores).not.toHaveBeenCalled();
    });

    it('rejects out-of-contract inline eye scores at publication', async () => {
      const newFaceId = newUuid();
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.assetJob.getOwnerId.mockResolvedValue(asset.ownerId);
      mocks.crypto.randomUUID.mockReturnValue(newFaceId);
      mocks.person.refreshFaces.mockResolvedValue();
      mocks.machineLearning.detectFaces.mockResolvedValue({
        imageHeight: 400,
        imageWidth: 400,
        faces: [
          {
            boundingBox: { x1: 10, y1: 10, x2: 90, y2: 90 },
            embedding: '[1, 2, 3, 4]',
            score: 0.99,
            eyesOpen: 2.5,
            eyeSharpness: 0.5,
          },
        ],
      });

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.not.objectContaining({ eyeScoreVersion: expect.anything() })],
        [],
        [{ faceId: newFaceId, embedding: '[1, 2, 3, 4]' }],
      );
    });
  }
  describe('face recognition job (handleRecognizeFaces)', suiteBlock_71);
  function suiteBlock_71() {
    it('honors a manual correction observed at acceptance even for a forced queued recognition', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      const execution: QueueExecution = {
        claim: {
          id: 'fixture',
          queue: 'fixture',
          name: 'fixture',
          data: {},
          token: 'fixture',
          workerId: 'fixture',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };
      await queueExecution.run(execution, () => sut.handleRecognizeFaces({ id: face.id, force: true }));
      expect(mocks.person.getFaceForFacialRecognitionJob).not.toHaveBeenCalled();
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue({
        ...getForFacialRecognitionJob(face, asset),
        correctedAt: new Date(),
      });
      await execution.adoptions[0]({} as never);
      expect(mocks.person.setFacePerson).not.toHaveBeenCalled();
      expect(mocks.person.resetFaceRecognition).not.toHaveBeenCalled();
      expect(mocks.person.createGroup).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('skips a refused forced reset before searching, assigning or queuing recognition work', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.from({ assetId: asset.id }).person().build();
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));
      mocks.person.resetFaceRecognition.mockResolvedValue(false);
      mocks.search.searchFaces.mockResolvedValue([]);

      await expect(sut.handleRecognizeFaces({ id: face.id, force: true })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.person.resetFaceRecognition).toHaveBeenCalledExactlyOnceWith(face.id);
      expect(mocks.person.setFacePerson).not.toHaveBeenCalled();
      expect(mocks.search.searchFaces).not.toHaveBeenCalled();
      expect(mocks.person.createGroup).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'face record is absent',
        prepare: () => 'unknown-face',
      },
      {
        label: 'face has no linked asset',
        prepare: () => {
          const detached = AssetFaceFactory.create();
          mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(detached, null));
          return detached.id;
        },
      },
      {
        label: 'face is already assigned to a person',
        prepare: () => {
          const photo = AssetFactory.create();
          const assigned = AssetFaceFactory.from({ assetId: photo.id }).person().build();
          mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(assigned, photo));
          return assigned.id;
        },
      },
    ])('skips recognition when $label', async ({ prepare }) => {
      const faceId = prepare();

      await expect(service.handleRecognizeFaces({ id: faceId })).resolves.toBe(JobStatus.Skipped);
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
      expect(deps.person.create).not.toHaveBeenCalled();
    });

    it('matches the closest existing person and triggers merge-candidate refresh', specCase_72);
    async function specCase_72() {
      const photo = AssetFactory.create();
      const queryFace = AssetFaceFactory.create({ assetId: photo.id });
      const unassignedNeighbor = AssetFaceFactory.create();
      const closestMatch = AssetFaceFactory.from().person({ ownerId: photo.ownerId }).build();
      const fartherMatch = AssetFaceFactory.from().person({ ownerId: photo.ownerId }).build();

      deps.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      deps.search.searchFaces.mockResolvedValue([
        getForFaceSearch(queryFace, 0),
        getForFaceSearch(closestMatch, 0.2),
        getForFaceSearch(unassignedNeighbor, 0.3),
        getForFaceSearch(fartherMatch, 0.4),
      ]);
      deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(queryFace, photo));
      deps.person.getByGroupId.mockResolvedValue(closestMatch.person!);
      deps.person.create.mockResolvedValue(closestMatch.person!);
      await service.handleRecognizeFaces({ id: queryFace.id });
      // FL-1790: a recognized face asks for the owner's merge suggestions to be worked out again
      expect(deps.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: photo.ownerId } },
      ]);
      expect(deps.person.create).not.toHaveBeenCalled();
      // joining a person who exists runs alongside other faces, without the creation lock
      expect(deps.person.lockPersonCreation).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).toHaveBeenCalledTimes(1);
      const includeQuery = {
        faceIds: expect.arrayContaining([queryFace.id]),
        newPersonGroupId: closestMatch.person!.personGroupId,
        onlyUndecided: true,
      };
      const excludeFarther = {
        faceIds: expect.not.arrayContaining([fartherMatch.id]),
        newPersonGroupId: closestMatch.person!.personGroupId,
        onlyUndecided: true,
      };
      expect(deps.person.reassignFaces).toHaveBeenCalledWith(includeQuery);
      expect(deps.person.reassignFaces).toHaveBeenCalledWith(excludeFarther);
    }
    const birthDateMatchCases = [
      { scenario: 'birth date is unknown', datedCloser: false },
      { scenario: 'birth date precedes asset creation', datedCloser: true },
    ];
    for (const { scenario, datedCloser } of birthDateMatchCases) {
      it(`matches an existing person when their ${scenario}`, runBirthDateMatchCase);
      async function runBirthDateMatchCase() {
        const photo = AssetFactory.create();
        const queryFace = AssetFaceFactory.create({ assetId: photo.id });
        const undatedFace = AssetFaceFactory.from().person({ ownerId: photo.ownerId }).build();
        const datedFace = AssetFaceFactory.from().person({ ownerId: photo.ownerId, birthDate: newDate() }).build();
        const preferred = datedCloser ? datedFace : undatedFace;
        const secondary = datedCloser ? undatedFace : datedFace;
        deps.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
        deps.search.searchFaces.mockResolvedValue([
          getForFaceSearch(queryFace, 0),
          getForFaceSearch(preferred, 0.2),
          getForFaceSearch(secondary, 0.3),
        ]);
        deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(queryFace, photo));
        deps.person.getByGroupId.mockResolvedValue(preferred.person!);
        deps.person.create.mockResolvedValue(undatedFace.person!);
        await service.handleRecognizeFaces({ id: queryFace.id });
        expect(deps.person.create).not.toHaveBeenCalled();
        expect(deps.person.reassignFaces).toHaveBeenCalledTimes(1);
        const expectedInc = {
          faceIds: expect.arrayContaining([queryFace.id]),
          newPersonGroupId: preferred.person!.personGroupId,
          onlyUndecided: true,
        };
        const expectedExc = {
          faceIds: expect.not.arrayContaining([undatedFace.id]),
          newPersonGroupId: preferred.person!.personGroupId,
          onlyUndecided: true,
        };
        expect(deps.person.reassignFaces).toHaveBeenCalledWith(expectedInc);
        expect(deps.person.reassignFaces).toHaveBeenCalledWith(expectedExc);
      }
    }
    it('acquires the creation lock and creates a new person for an unassigned core face', specCase_73);
    async function specCase_73() {
      const photo = AssetFactory.create();
      const coreFace = AssetFaceFactory.create({ assetId: photo.id });
      const neighbor = AssetFaceFactory.create();
      const created = PersonFactory.create();
      deps.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      deps.search.searchFaces.mockResolvedValue([getForFaceSearch(coreFace, 0), getForFaceSearch(neighbor, 0.3)]);
      deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(coreFace, photo));
      deps.person.createGroup.mockResolvedValue(PersonGroupFactory.create({ id: created.personGroupId }));
      deps.person.create.mockResolvedValue(created);
      await service.handleRecognizeFaces({ id: coreFace.id });
      expect(deps.person.createGroup).toHaveBeenCalledWith(photo.ownerId);
      // creating waits for the cluster group's creation lock first, so a face recognised alongside it finds this person
      expect(deps.person.lockPersonCreation).toHaveBeenCalledOnce();
      expect(deps.person.lockPersonCreation.mock.invocationCallOrder[0]).toBeLessThan(
        deps.person.createGroup.mock.invocationCallOrder[0],
      );
      expect(deps.person.create).toHaveBeenCalledWith({
        ownerId: photo.ownerId,
        faceAssetId: coreFace.id,
        personGroupId: created.personGroupId,
      });
      const expectedAssign = { faceIds: [coreFace.id], newPersonGroupId: created.personGroupId, onlyUndecided: true };
      expect(deps.person.reassignFaces).toHaveBeenCalledWith(expectedAssign);
    }
    it('joins the matched cross-user person group instead of creating a new group', specCase_74);
    async function specCase_74() {
      const photo = AssetFactory.create();
      const queryFace = AssetFaceFactory.create({ assetId: photo.id });
      const externalFace = AssetFaceFactory.from().person().build();
      const sharedGroupId = externalFace.person!.personGroupId;
      const localPerson = PersonFactory.create({ ownerId: photo.ownerId, personGroupId: sharedGroupId });
      deps.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      deps.search.searchFaces.mockResolvedValue([getForFaceSearch(queryFace, 0), getForFaceSearch(externalFace, 0.2)]);
      deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(queryFace, photo));
      deps.person.getFaceGroup.mockResolvedValue(sharedGroupId);
      deps.person.create.mockResolvedValue(localPerson);
      await service.handleRecognizeFaces({ id: queryFace.id });
      expect(deps.person.createGroup).not.toHaveBeenCalled();
      expect(deps.person.create).toHaveBeenCalledWith({
        ownerId: photo.ownerId,
        faceAssetId: queryFace.id,
        personGroupId: sharedGroupId,
      });
      const expectedAssign = { faceIds: [queryFace.id], newPersonGroupId: sharedGroupId, onlyUndecided: true };
      expect(deps.person.reassignFaces).toHaveBeenCalledWith(expectedAssign);
    }
    it('should not make a face on a Locked photo the thumbnail of a person it creates (FL-53)', async () => {
      const asset = AssetFactory.create({ visibility: AssetVisibility.Locked });
      const [lockedFace, otherOwnerFace] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person().build(),
      ];
      const personGroupId = otherOwnerFace.person!.personGroupId;
      const nextFace = AssetFaceFactory.create({ personGroupId });

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue([
        getForFaceSearch(lockedFace, 0),
        getForFaceSearch(otherOwnerFace, 0.2),
      ]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(lockedFace, asset));
      mocks.person.getFaceGroup.mockResolvedValue(personGroupId);
      mocks.person.create.mockResolvedValue(PersonFactory.create({ ownerId: asset.ownerId, personGroupId }));
      mocks.person.getBestFace.mockResolvedValue({ id: nextFace.id, poor: false });

      await sut.handleRecognizeFaces({ id: lockedFace.id, deferred: true });

      expect(mocks.person.create).toHaveBeenCalledWith({ ownerId: asset.ownerId, faceAssetId: null, personGroupId });
      expect(mocks.job.queue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: JobName.PersonGenerateThumbnail }),
      );
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: [lockedFace.id],
        newPersonGroupId: personGroupId,
        onlyUndecided: true,
      });
      expect(mocks.person.getBestFace).toHaveBeenCalledWith(personGroupId, asset.ownerId);
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        personGroupId,
        faceAssetId: nextFace.id,
        isFeaturedFaceManual: false,
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.PersonGenerateThumbnail, data: { ownerId: asset.ownerId, personGroupId } },
      ]);
    });

    it.each([
      { includeArchived: false, featured: false },
      { includeArchived: true, featured: true },
    ])(
      'should feature an archived face for a person it creates only when the owner includes archived photos ($includeArchived) (FL-1365)',
      async ({ includeArchived, featured }) => {
        const asset = AssetFactory.create({ visibility: AssetVisibility.Archive });
        const [archivedFace, otherOwnerFace] = [
          AssetFaceFactory.create({ assetId: asset.id }),
          AssetFaceFactory.from().person().build(),
        ];
        const personGroupId = otherOwnerFace.person!.personGroupId;

        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
        mocks.search.searchFaces.mockResolvedValue([
          getForFaceSearch(archivedFace, 0),
          getForFaceSearch(otherOwnerFace, 0.2),
        ]);
        mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(archivedFace, asset));
        mocks.user.getMetadata.mockResolvedValue([
          { key: UserMetadataKey.Preferences, value: { people: { includeArchived } } },
        ] as never);
        mocks.person.getFaceGroup.mockResolvedValue(personGroupId);
        mocks.person.create.mockResolvedValue(PersonFactory.create({ ownerId: asset.ownerId, personGroupId }));
        mocks.person.getBestFace.mockResolvedValue(undefined);

        await sut.handleRecognizeFaces({ id: archivedFace.id, deferred: true });

        expect(mocks.person.create).toHaveBeenCalledWith({
          ownerId: asset.ownerId,
          faceAssetId: featured ? archivedFace.id : null,
          personGroupId,
        });
        expect(mocks.person.getBestFace).toHaveBeenCalledTimes(featured ? 0 : 1);
      },
    );

    it('leaves isolated faces unassigned without queueing follow-up work', specCase_75);
    async function specCase_75() {
      const photo = AssetFactory.create();
      const soloFace = AssetFaceFactory.create({ assetId: photo.id });

      deps.search.searchFaces.mockResolvedValue([getForFaceSearch(soloFace, 0)]);
      deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(soloFace, photo));
      deps.person.create.mockResolvedValue(PersonFactory.create());

      await service.handleRecognizeFaces({ id: soloFace.id });

      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(deps.person.create).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('defers non-core faces to the back of the recognition queue', specCase_76);
    async function specCase_76() {
      const photo = AssetFactory.create();
      const candidate = AssetFaceFactory.create({ assetId: photo.id });
      const neighbor = AssetFaceFactory.create();

      deps.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 3 } } });
      deps.search.searchFaces.mockResolvedValue([getForFaceSearch(candidate, 0), getForFaceSearch(neighbor, 0.4)]);
      deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(candidate, photo));
      deps.person.create.mockResolvedValue(PersonFactory.create());

      await service.handleRecognizeFaces({ id: candidate.id });

      const deferredJob = { name: JobName.FacialRecognition, data: { id: candidate.id, deferred: true } };
      expect(deps.job.queue).toHaveBeenCalledWith(deferredJob);
      expect(deps.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(deps.person.create).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('drops deferred non-core faces when a second search finds no matching person', specCase_77);
    async function specCase_77() {
      const photo = AssetFactory.create();
      const candidate = AssetFaceFactory.create({ assetId: photo.id });
      const neighbor = AssetFaceFactory.create();

      deps.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 3 } } });
      deps.search.searchFaces
        .mockResolvedValueOnce([getForFaceSearch(candidate, 0), getForFaceSearch(neighbor, 0.4)])
        .mockResolvedValueOnce([]);
      deps.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(candidate, photo));
      deps.person.create.mockResolvedValue(PersonFactory.create());

      await service.handleRecognizeFaces({ id: candidate.id, deferred: true });

      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.search.searchFaces).toHaveBeenCalledTimes(2);
      expect(deps.person.create).not.toHaveBeenCalled();
      expect(deps.person.reassignFaces).not.toHaveBeenCalled();
    }

    it('defers and debounces merge-candidate refreshes via afterJobCommit during queued facial recognition', async () => {
      const asset = AssetFactory.create();
      const [face1, face2] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.create({ assetId: asset.id }),
      ];
      const existingPerson = PersonFactory.create({ ownerId: asset.ownerId });
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 2 } } });
      mocks.search.searchFaces.mockResolvedValue([
        getForFaceSearch(face1, 0),
        { id: 'match', personGroupId: existingPerson.personGroupId, distance: 0.2 },
      ]);
      mocks.person.getByGroupId.mockResolvedValue(existingPerson);
      mocks.person.reassignFaces.mockResolvedValue({ faceIds: ['face'], videoFaceIds: [] });
      const reads = [getForFacialRecognitionJob(face1, asset), getForFacialRecognitionJob(face2, asset)];
      mocks.person.getFaceForFacialRecognitionJob.mockImplementation((id) =>
        Promise.resolve(reads.find((read) => read.id === id)),
      );

      const makeExecution = (): QueueExecution => ({
        claim: {
          id: 'fixture',
          queue: 'fixture',
          name: 'fixture',
          data: {},
          token: 'fixture',
          workerId: 'fixture',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        afterCommit: [],
        buffering: false,
      });

      const first = makeExecution();
      await queueExecution.run(first, () => sut.handleRecognizeFaces({ id: face1.id }));
      await queueExecution.run(first, () => first.adoptions[0]({} as never));
      // FL-2211: the shared feed has one lock for the whole server, so it is told once the faces are committed
      expect(mocks.event.emit).not.toHaveBeenCalledWith('HouseholdFeedAssets', expect.anything());
      // Not queued inside the publication transaction (avoids serializing concurrent workers on one job row)
      expect(mocks.job.queueOutsideRun).not.toHaveBeenCalled();
      for (const notify of first.afterCommit ?? []) await notify();
      expect(mocks.event.emit).toHaveBeenCalledWith('HouseholdFeedAssets', { assetIds: [asset.id] });
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledTimes(1);

      const second = makeExecution();
      await queueExecution.run(second, () => sut.handleRecognizeFaces({ id: face2.id }));
      await queueExecution.run(second, () => second.adoptions[0]({} as never));
      for (const notify of second.afterCommit ?? []) await notify();
      // Debounced within the 30s window for the same owner
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledTimes(1);
    });

    it('schedules a bounded independent retry when post-commit merge-candidate enqueue fails', async () => {
      vi.useFakeTimers();
      try {
        const asset = AssetFactory.create();
        const face = AssetFaceFactory.create({ assetId: asset.id });
        const existingPerson = PersonFactory.create({ ownerId: asset.ownerId });
        mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 2 } } });
        mocks.search.searchFaces.mockResolvedValue([
          getForFaceSearch(face, 0),
          { id: 'match', personGroupId: existingPerson.personGroupId, distance: 0.2 },
        ]);
        mocks.person.getByGroupId.mockResolvedValue(existingPerson);
        mocks.person.reassignFaces.mockResolvedValue({ faceIds: ['face'], videoFaceIds: [] });
        mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));
        mocks.job.queueOutsideRun
          .mockRejectedValueOnce(new Error('transient db failure'))
          .mockResolvedValueOnce(undefined);

        const execution: QueueExecution = {
          claim: {
            id: 'fixture',
            queue: 'fixture',
            name: 'fixture',
            data: {},
            token: 'fixture',
            workerId: 'fixture',
            attempt: 1,
            runId: null,
            itemKey: null,
            deadlineMs: 600_000,
            startedAt: new Date(),
          },
          signal: new AbortController().signal,
          progress: vi.fn(),
          progressUnits: 0,
          adoptions: [],
          followups: [],
          afterCommit: [],
          buffering: false,
        };

        await queueExecution.run(execution, () => sut.handleRecognizeFaces({ id: face.id }));
        await queueExecution.run(execution, () => execution.adoptions[0]({} as never));
        await expect(execution.afterCommit!.at(-1)!()).rejects.toThrow('transient db failure');
        expect(mocks.job.queueOutsideRun).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.job.queueOutsideRun).toHaveBeenCalledTimes(2);
        expect(mocks.job.queueOutsideRun).toHaveBeenLastCalledWith([
          { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: asset.ownerId } },
        ]);
      } finally {
        await sut.onShutdownFlushCloudLibraryQueue();
        vi.useRealTimers();
      }
    });

    it('decides from the photo as it is under the lock when it was Locked while the face was searched (FL-2214)', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      const before = getForFacialRecognitionJob(face, asset);
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 2 } } });
      mocks.person.getFaceForFacialRecognitionJob
        .mockResolvedValueOnce(before)
        .mockResolvedValue({ ...before, asset: { ...before.asset!, visibility: AssetVisibility.Locked } });
      mocks.search.searchFaces.mockResolvedValue([
        getForFaceSearch(face, 0),
        { id: 'match', personGroupId: null, distance: 0.2 },
      ] as never);
      mocks.person.createGroup.mockResolvedValue({ id: 'group' } as never);
      const execution = {
        claim: { id: 'fixture', deadlineMs: 600_000, startedAt: new Date() },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        afterCommit: [],
        buffering: false,
      } as unknown as QueueExecution;

      await queueExecution.run(execution, () => sut.handleRecognizeFaces({ id: face.id }));
      await queueExecution.run(execution, () => execution.adoptions[0]({} as never));

      // a Locked photo is not a reason to create a person, and its face is never a person's picture
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.createGroup).not.toHaveBeenCalled();
    });

    it('runs initial HNSW searchFaces outside deferJobAdoption and skips adoption for isolated faces (FL-2206)', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 2 } } });
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));
      mocks.search.searchFaces.mockResolvedValue([getForFaceSearch(face, 0)]);

      const execution: QueueExecution = {
        claim: {
          id: 'fixture',
          queue: 'fixture',
          name: 'fixture',
          data: {},
          token: 'fixture',
          workerId: 'fixture',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        afterCommit: [],
        buffering: false,
      };

      const status = await queueExecution.run(execution, () => sut.handleRecognizeFaces({ id: face.id }));
      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(execution.adoptions).toHaveLength(0);
    });
  }
  describe('person asset statistics (getStatistics)', suiteBlock_78);
  function suiteBlock_78() {
    it('returns photo, video, and total asset counts for an accessible person', specCase_79);
    async function specCase_79() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(target);
      mocks.person.getStatistics.mockResolvedValue({ assets: 3, photos: 2, videos: 1 });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([target.personGroupId]));
      const stats = await sut.getStatistics(caller, target.personGroupId);
      expect(stats).toEqual({ assets: 3, photos: 2, videos: 1 });
      expect(mocks.person.getStatistics).toHaveBeenCalledWith(target.personGroupId, caller.user.id, {
        othersRulesViewerId: caller.user.id,
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(
        caller.user.id,
        new Set([target.personGroupId]),
      );
    }
    it('rejects statistics lookup when the caller lacks owner access', specCase_80);
    async function specCase_80() {
      const caller = AuthFactory.create();
      const target = PersonFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(target);
      await expect(sut.getStatistics(caller, target.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(
        caller.user.id,
        new Set([target.personGroupId]),
      );
    }
  }

  describe('a person suppressed while the session is locked (owner decision, September 22, 2026)', suiteBlock_81);
  function suiteBlock_81() {
    const lockedAuth = (personGroupId: string) => {
      const auth = AuthFactory.create();
      return {
        ...auth,
        hideNsfwAssets: true,
        hiddenContent: {
          userId: auth.user.id,
          includeNsfw: false,
          tagIds: [],
          personIds: [personGroupId],
          petIds: [],
          scope: 'owned' as const,
        },
      };
    };

    it('hands the suppression filter to the access check, which leaves the person out', async () => {
      const person = PersonFactory.create();
      const auth = lockedAuth(person.personGroupId);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.getById(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set([person.personGroupId]),
        auth.hiddenContent,
      );
    });

    it('answers exactly like an id that does not exist', async () => {
      const person = PersonFactory.create();
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      const suppressedAuth = lockedAuth(person.personGroupId);
      const suppressed = await sut.getById(suppressedAuth, person.personGroupId).catch((error: unknown) => error);
      const missing = await sut.getById(AuthFactory.create(), newUuid()).catch((error: unknown) => error);

      expect(suppressed).toBeInstanceOf(NotFoundException);
      expect(missing).toBeInstanceOf(NotFoundException);
      expect((suppressed as NotFoundException).getResponse()).toEqual((missing as NotFoundException).getResponse());
    });

    it('answers its statistics, thumbnail and corrections with 404', async () => {
      const person = PersonFactory.create();
      const auth = lockedAuth(person.personGroupId);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.getStatistics(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.getCorrectionHistory(auth, person.personGroupId, { page: 1, size: 25 })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.getStatistics).not.toHaveBeenCalled();
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.person.getFaceCorrections).not.toHaveBeenCalled();
    });

    it('answers writes with 404 and changes nothing', async () => {
      const person = PersonFactory.create();
      const auth = lockedAuth(person.personGroupId);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.update(auth, person.personGroupId, { name: 'Renamed' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(sut.delete(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.mergePerson(auth, person.personGroupId, { ids: [newUuid()] })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('does not use a suppressed person to order the people list', async () => {
      const person = PersonFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(person);

      await expect(
        sut.getAll(lockedAuth(person.personGroupId), {
          closestPersonId: person.personGroupId,
          withHidden: false,
          page: 1,
          size: 10,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.person.getByGroupId).not.toHaveBeenCalled();
    });

    it('leaves merge suggestions that name the person out', async () => {
      const person = PersonFactory.create();
      const auth = lockedAuth(person.personGroupId);
      person.ownerId = auth.user.id;
      const other = PersonFactory.create({ ownerId: auth.user.id });
      const third = PersonFactory.create({ ownerId: auth.user.id });
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { maxDistance: 0.5 } } });
      mocks.person.getMergeSuggestions.mockResolvedValue([
        { personId: person.personGroupId, suggestionId: other.personGroupId, distance: 0.3 },
        { personId: other.personGroupId, suggestionId: third.personGroupId, distance: 0.4 },
      ]);
      mocks.person.getForMergePerson.mockResolvedValue([person, other, third]);

      const { suggestions } = await sut.getMergeSuggestions(auth);

      expect(suggestions.map((pair) => [pair.person.id, pair.suggestion.id])).toEqual([
        [other.personGroupId, third.personGroupId],
      ]);
    });

    it('works normally once the session is unlocked', specCase_82);
    async function specCase_82() {
      const person = PersonFactory.create();
      const { hiddenContent, ...unlocked } = lockedAuth(person.personGroupId);
      const auth = { ...unlocked, hideNsfwAssets: undefined, suppressedContent: hiddenContent };
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getByGroupId.mockResolvedValue(person);

      await expect(sut.getById(auth, person.personGroupId)).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId }),
      );
      expect(deps.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    }
  }

  describe('face DTO mapping (mapFaces)', suiteBlock_83);
  function suiteBlock_83() {
    it('serializes face geometry, metadata, and nested person DTO', specCase_84);
    function specCase_84() {
      const owner = UserFactory.create();
      const caller = AuthFactory.create({ id: owner.id });
      const subject = PersonFactory.create({ ownerId: owner.id });
      const detected = AssetFaceFactory.from().person(subject).build();

      const dto = mapFaces(getForAssetFace(detected), caller);
      const [x1, x2, y1, y2, imgH, imgW] = [100, 200, 100, 200, 500, 400];
      expect(dto).toEqual({
        boundingBoxX1: x1,
        boundingBoxX2: x2,
        boundingBoxY1: y1,
        boundingBoxY2: y2,
        imageHeight: imgH,
        imageWidth: imgW,
        id: detected.id,
        sourceType: detected.sourceType,
        revision: detected.updateId,
        correctedAt: null,
        hiddenAt: null,
        person: mapPerson(subject),
      });
    }
    it('maps person to null when the face has no assigned person', specCase_85);
    function specCase_85() {
      const dto = mapFaces(getForAssetFace(AssetFaceFactory.create()), AuthFactory.create());
      expect(dto.person).toBeNull();
    }
  }
}
