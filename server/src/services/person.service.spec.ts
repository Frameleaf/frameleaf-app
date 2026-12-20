import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { QueueExecution } from 'src/queue/types.js';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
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
import { AssetFaceFactory } from 'test/factories/asset-face.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { PersonGroupFactory } from 'test/factories/person-group.factory.js';
import { PersonFactory } from 'test/factories/person.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { systemConfigStub } from 'test/fixtures/system-config.stub.js';
import {
  getAsDetectedFace,
  getForAsset,
  getForAssetFace,
  getForDetectedFaces,
  getForFaceSearch,
  getForFacialRecognitionJob,
} from 'test/mappers.js';
import { newDate, newUuid } from 'test/small.factory.js';
import { ServiceMocks, makeStream, newTestService } from 'test/utils.js';

/** A selection mock the service may call `clearOrderBy()` on before queuing it. */
const orderable = <T extends object>(value: T) => {
  const query: T & { clearOrderBy: () => unknown } = { ...value, clearOrderBy: () => query };
  return query;
};

describe(PersonService.name, () => {
  let sut: PersonService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(PersonService));
    // FL-57 defaults: no recorded decisions, and recognition's assignment lands
    mocks.person.getReferenceFaces.mockResolvedValue([]);
    mocks.person.getAssetIdsForPeople.mockResolvedValue([]);
    mocks.person.getOrphanedFaceCorrections.mockResolvedValue([]);
    mocks.person.getFaceDecisionChecksums.mockResolvedValue(new Map());
    mocks.person.moveDetectedFace.mockResolvedValue([]);
    // imported faces arrive without an embedding
    mocks.person.getUnembeddedFaceIds.mockImplementation((ids) => Promise.resolve(new Set(ids)));
    mocks.person.recordFaceCorrections.mockResolvedValue([]);
    // FL-326: no person copies follow anyone unless a test says so
    mocks.partnerOrigin.getPersonFollowers.mockResolvedValue([]);
    mocks.partnerOrigin.withOriginEdit.mockImplementation(async (_kind, _ids, _fields, write) => write());
    mocks.partnerOrigin.withPersonOrigin.mockImplementation(async (_owner, _group, write) => write(undefined));
    mocks.person.hasFaces.mockResolvedValue(true);
    mocks.person.reassignFaces.mockResolvedValue(1);
    mocks.person.withMergeWrite.mockImplementation(async (write) => write());
    mocks.person.reanchorMergeVerdicts.mockResolvedValue(0);
  });

  it('should be defined', () => {
    expect(sut).toBeDefined();
  });

  describe('getAll', () => {
    it('should get all hidden and visible people with thumbnails', async () => {
      const auth = AuthFactory.create();
      const [person, hiddenPerson] = [PersonFactory.create(), PersonFactory.create({ isHidden: true })];
      const family = newUuid();

      mocks.person.getAllForUser.mockResolvedValue({
        items: [
          {
            ...person,
            categoryIds: [family],
            deathDate: null,
            notes: null,
            birthDatePrecision: null,
            deathDatePrecision: null,
            assetCount: 3,
            lastSeenAt: new Date('2026-01-02T03:04:05.000Z'),
          },
          {
            ...hiddenPerson,
            categoryIds: [],
            deathDate: null,
            notes: null,
            birthDatePrecision: null,
            deathDatePrecision: null,
            assetCount: 1,
            lastSeenAt: new Date('2025-06-07T08:09:10.000Z'),
          },
        ],
        hasNextPage: false,
      });
      mocks.person.getListedTotals.mockResolvedValue({ total: 2, hidden: 1 });
      await expect(sut.getAll(auth, { withHidden: true, page: 1, size: 10 })).resolves.toEqual({
        hasNextPage: false,
        total: 2,
        hidden: 1,
        people: [
          expect.objectContaining({
            id: person.personGroupId,
            isHidden: false,
            categoryIds: [family],
            assetCount: 3,
            lastSeenAt: '2026-01-02T03:04:05.000Z',
          }),
          expect.objectContaining({
            id: hiddenPerson.personGroupId,
            isHidden: true,
            categoryIds: [],
            assetCount: 1,
            lastSeenAt: '2025-06-07T08:09:10.000Z',
          }),
        ],
      });
      expect(mocks.person.getAllForUser).toHaveBeenCalledWith(
        { skip: 0, take: 10 },
        auth.user.id,
        { withHidden: true },
        undefined,
      );
    });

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

    it('lists people for a picker with only what a row needs (FL-1789)', async () => {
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
      expect(mocks.person.getPickerPage).toHaveBeenCalledWith({ skip: 0, take: 100 }, auth.user.id, {
        withHidden: false,
        name: 'ad',
        sort: 'name',
      });
    });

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

    it('should get all visible people and favorites should be first in the array', async () => {
      const auth = AuthFactory.create();
      const [isFavorite, person] = [PersonFactory.create({ isFavorite: true }), PersonFactory.create()];

      mocks.person.getAllForUser.mockResolvedValue({
        items: [
          {
            ...isFavorite,
            categoryIds: [],
            deathDate: null,
            notes: null,
            birthDatePrecision: null,
            deathDatePrecision: null,
            assetCount: 2,
            lastSeenAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          {
            ...person,
            categoryIds: [],
            deathDate: null,
            notes: null,
            birthDatePrecision: null,
            deathDatePrecision: null,
            assetCount: 5,
            lastSeenAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
        hasNextPage: false,
      });
      mocks.person.getListedTotals.mockResolvedValue({ total: 2, hidden: 1 });
      await expect(sut.getAll(auth, { withHidden: false, page: 1, size: 10 })).resolves.toEqual({
        hasNextPage: false,
        total: 2,
        hidden: 1,
        people: [
          expect.objectContaining({
            id: isFavorite.personGroupId,
            isFavorite: true,
          }),
          expect.objectContaining({ id: person.personGroupId, isFavorite: false }),
        ],
      });
      expect(mocks.person.getAllForUser).toHaveBeenCalledWith(
        { skip: 0, take: 10 },
        auth.user.id,
        { withHidden: false },
        undefined,
      );
    });
  });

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

  describe('getById', () => {
    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.getById(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should throw not found when person is not found', async () => {
      const auth = AuthFactory.create();
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set(['unknown']));
      await expect(sut.getById(auth, 'unknown')).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set(['unknown']));
    });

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

    it('should get a person by id', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      await expect(sut.getById(auth, person.personGroupId)).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId }),
      );
      expect(mocks.person.getByGroupId).toHaveBeenCalledWith({
        ownerId: auth.user.id,
        personGroupId: person.personGroupId,
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });
  });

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

  describe('getThumbnail', () => {
    it('withholds a stale thumbnail whose featured face is outside personal media', async () => {
      const person = PersonFactory.create({ faceAssetId: newUuid() });
      const auth = AuthFactory.create();
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getFeaturedAsset.mockResolvedValue(undefined);
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
    });
    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should throw an error when personId is invalid', async () => {
      const auth = AuthFactory.create();

      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set(['unknown']));
      await expect(sut.getThumbnail(auth, 'unknown')).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set(['unknown']));
    });

    it('should throw an error when person has no thumbnail', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ thumbnailPath: '' });

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      await expect(sut.getThumbnail(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.storage.createReadStream).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should serve the thumbnail', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      await expect(sut.getThumbnail(auth, person.personGroupId)).resolves.toEqual(
        new FileDownloadResponse({
          path: person.thumbnailPath,
          contentType: 'image/jpeg',
          cacheControl: CacheControl.PrivateWithoutCache,
        }),
      );
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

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
  });

  describe('update', () => {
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

    it('should require person.write permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.update(auth, person.personGroupId, { name: 'Person 1' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should throw an error when personId is invalid', async () => {
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.update(authStub.admin, 'person-1', { name: 'Person 1' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set(['person-1']));
    });

    it("should update a person's name", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ name: 'Person 1' });

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { name: 'Person 1' })).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId, name: 'Person 1' }),
      );

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        name: 'Person 1',
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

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

    it("should update a person's date of birth", async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ birthDate: new Date('1976-06-30') });

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { birthDate: '1976-06-30' })).resolves.toEqual({
        id: person.personGroupId,
        name: person.name,
        birthDate: '1976-06-30',
        thumbnailPath: person.thumbnailPath,
        isHidden: false,
        isFavorite: false,
        updatedAt: expect.any(String),
        featuredAssetId: null,
        deathDate: null,
        birthDatePrecision: null,
        deathDatePrecision: null,
      });
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        birthDate: '1976-06-30',
      });
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should update a person visibility', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ isHidden: true });

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { isHidden: true })).resolves.toEqual(
        expect.objectContaining({ isHidden: true }),
      );

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        isHidden: true,
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should update a person favorite status', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create({ isFavorite: true });

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { isFavorite: true })).resolves.toEqual(
        expect.objectContaining({ isFavorite: true }),
      );

      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        isFavorite: true,
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it("should update a person's thumbnailPath", async () => {
      const face = AssetFaceFactory.create();
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.update.mockResolvedValue(person);
      mocks.person.getForFeatureFaceUpdate.mockResolvedValue({
        id: face.id,
        ownerId: auth.user.id,
        visibility: AssetVisibility.Timeline,
      });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([face.assetId]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: face.assetId })).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId }),
      );

      // FL-1383: a featured photo the owner picked is marked, so a better-looking face never replaces it
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: face.id,
        isFeaturedFaceManual: true,
      });
      expect(mocks.person.getForFeatureFaceUpdate).toHaveBeenCalledWith({
        assetId: face.assetId,
        personGroupId: person.personGroupId,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.PersonGenerateThumbnail,
        data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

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

    it('should throw an error when the face feature assetId is invalid', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(sut.update(auth, person.personGroupId, { featureFaceAssetId: '-1' })).rejects.toThrow(
        BadRequestException,
      );
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });
  });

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

  describe('updateAll', () => {
    it('should throw an error when personId is invalid', async () => {
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.updateAll(authStub.admin, { people: [{ id: 'person-1', name: 'Person 1' }] })).resolves.toEqual([
        { error: BulkIdErrorReason.UNKNOWN, id: 'person-1', success: false },
      ]);
      expect(mocks.person.update).not.toHaveBeenCalled();
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set(['person-1']));
    });
  });

  describe('reassignFaces', () => {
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

    it('should throw an error if user has no access to the person', async () => {
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(
        sut.reassignFaces(AuthFactory.create(), 'person-id', {
          data: [{ personId: 'asset-face-1', assetId: '' }],
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should reassign a face', async () => {
      const face = AssetFaceFactory.create();
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFacesByIds.mockResolvedValue([getForAssetFace(face)]);
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getBestFace.mockResolvedValue({ id: newUuid(), poor: false });
      mocks.person.refreshFaces.mockResolvedValue();
      mocks.person.reassignFace.mockResolvedValue(5);
      mocks.person.update.mockResolvedValue(person);

      await expect(
        sut.reassignFaces(auth, person.personGroupId, {
          data: [{ personId: person.personGroupId, assetId: face.assetId }],
        }),
      ).resolves.toBeDefined();

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
        },
      ]);
    });
  });

  describe('handlePersonMigration', () => {
    it('should not move person files', async () => {
      await expect(sut.handlePersonMigration(PersonFactory.create())).resolves.toBe(JobStatus.Failed);
    });
  });

  describe('getFacesById', () => {
    it('should get the bounding boxes for an asset', async () => {
      const auth = AuthFactory.create();
      const face = AssetFaceFactory.create();
      const asset = AssetFactory.from({ id: face.assetId }).exif().build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.person.getFaces.mockResolvedValue([getForAssetFace(face)]);
      mocks.asset.getForFaces.mockResolvedValue({ edits: [], ...asset.exifInfo });
      await expect(sut.getFacesById(auth, { id: face.assetId })).resolves.toStrictEqual([
        mapFaces(getForAssetFace(face), auth),
      ]);
    });

    it('should reject if the user has not access to the asset', async () => {
      const face = AssetFaceFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.person.getFaces.mockResolvedValue([getForAssetFace(face)]);
      await expect(sut.getFacesById(AuthFactory.create(), { id: face.assetId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('createFace', () => {
    it('refuses face placement while a develop revision owns the displayed preview', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.asset.getCurrentDevelop.mockResolvedValue({ id: 'current-develop' } as never);
      mocks.person.getByGroupId.mockResolvedValue(person);

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageWidth: 200,
          imageHeight: 150,
          x: 50,
          y: 25,
          width: 10,
          height: 20,
          expectedSourceRevision: getFaceSourceRevision(getForAsset(asset)),
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.person.createAssetFace).not.toHaveBeenCalled();
      await expect(sut.getFaceSource(auth, { id: asset.id })).rejects.toBeInstanceOf(ConflictException);
    });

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

    it('should create a manual face and initialize the person feature photo creation', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ faceAssetId: null });
      const featureFace = AssetFaceFactory.create({
        assetId: asset.id,
        personGroupId: person.personGroupId,
        sourceType: SourceType.Manual,
      });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getBestFace.mockResolvedValue({ id: featureFace.id, poor: false });
      mocks.person.update.mockResolvedValue({ ...person, faceAssetId: featureFace.id });
      mocks.person.getFaceForCorrection.mockResolvedValue(getForAssetFace(featureFace));
      mocks.asset.getForFaces.mockResolvedValue({
        edits: [],
        exifImageHeight: 500,
        exifImageWidth: 400,
        orientation: null,
      });

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageHeight: 500,
          imageWidth: 400,
          x: 10,
          y: 20,
          width: 100,
          height: 110,
        }),
      ).resolves.toEqual(expect.objectContaining({ id: featureFace.id, sourceType: SourceType.Manual }));

      expect(mocks.asset.getById).toHaveBeenCalledWith(asset.id, { edits: true, exifInfo: true });
      expect(mocks.person.createAssetFace).toHaveBeenCalledWith({
        id: 'random-uuid',
        assetId: asset.id,
        personGroupId: person.personGroupId,
        imageHeight: 500,
        imageWidth: 400,
        boundingBoxX1: 10,
        boundingBoxX2: 110,
        boundingBoxY1: 20,
        boundingBoxY2: 130,
        sourceType: SourceType.Manual,
      });
      expect(mocks.person.getBestFace).toHaveBeenCalledWith(person.personGroupId, person.ownerId);
      expect(mocks.person.update).toHaveBeenCalledWith({
        ownerId: person.ownerId,
        personGroupId: person.personGroupId,
        faceAssetId: featureFace.id,
        isFeaturedFaceManual: false,
      });
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
        },
      ]);
    });

    it('should not update the person feature photo if one already exists', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ faceAssetId: newUuid() });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getFaceForCorrection.mockResolvedValue(
        getForAssetFace(AssetFaceFactory.create({ assetId: asset.id, sourceType: SourceType.Manual })),
      );
      mocks.asset.getForFaces.mockResolvedValue({
        edits: [],
        exifImageHeight: 500,
        exifImageWidth: 400,
        orientation: null,
      });

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageHeight: 500,
          imageWidth: 400,
          x: 10,
          y: 20,
          width: 100,
          height: 110,
        }),
      ).resolves.toEqual(expect.objectContaining({ sourceType: SourceType.Manual }));

      expect(mocks.person.createAssetFace).toHaveBeenCalledOnce();
      expect(mocks.person.getBestFace).not.toHaveBeenCalled();
      expect(mocks.person.update).not.toHaveBeenCalled();
      // FL-927: only the face sidecar refresh is queued, no feature photo job
      expect(mocks.job.queueAll).toHaveBeenCalledExactlyOnceWith([
        { name: JobName.SidecarWrite, data: { id: asset.id, facesOnly: true } },
      ]);
    });

    it('should reject creating a face on an asset the user does not own', async () => {
      const auth = AuthFactory.create();
      const asset = AssetFactory.create();
      const person = PersonFactory.create({ faceAssetId: null });

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));

      await expect(
        sut.createFace(auth, {
          assetId: asset.id,
          personId: person.personGroupId,
          imageHeight: 500,
          imageWidth: 400,
          x: 10,
          y: 20,
          width: 100,
          height: 110,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.person.createAssetFace).not.toHaveBeenCalled();
    });
  });

  describe('createNewFeaturePhoto', () => {
    it('should change person feature photo', async () => {
      const person = PersonFactory.create();

      mocks.person.getBestFace.mockResolvedValue({ id: newUuid(), poor: false });
      await sut.createNewFeaturePhoto([person]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: person.ownerId, personGroupId: person.personGroupId },
        },
      ]);
    });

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
  });

  describe('reassignFacesById', () => {
    it('reassigns a face and refreshes its generated identity text', async () => {
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create();
      const auth = AuthFactory.create();

      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.access.person.checkFaceOwnerAccess.mockResolvedValue(new Set([face.id]));
      mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.reassignFacesById(auth, person.personGroupId, { id: face.id })).resolves.toEqual({
        birthDate: person.birthDate,
        isHidden: person.isHidden,
        isFavorite: person.isFavorite,
        id: person.personGroupId,
        name: person.name,
        thumbnailPath: person.thumbnailPath,
        updatedAt: expect.any(String),
      });

      expect(mocks.person.reassignFace).toHaveBeenCalledWith(face.id, person.personGroupId);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.PersonIdentityRefresh,
        data: { ownerId: auth.user.id, assetIds: [face.assetId] },
      });
      // FL-1790: a moved face asks for the owner's merge suggestions to be worked out again
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: auth.user.id } },
      ]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('should fail if user has not the correct permissions on the asset', async () => {
      const face = AssetFaceFactory.create();
      const person = PersonFactory.create();

      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getFaceById.mockResolvedValue(getForAssetFace(face));
      mocks.person.reassignFace.mockResolvedValue(1);
      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(
        sut.reassignFacesById(AuthFactory.create(), person.personGroupId, {
          id: face.id,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('createPerson', () => {
    it('should create a new person in a new group', async () => {
      const auth = AuthFactory.create();
      const group = PersonGroupFactory.create();

      mocks.person.createGroup.mockResolvedValue(group);
      mocks.person.create.mockResolvedValue(PersonFactory.create({ personGroupId: group.id }));
      await expect(sut.create(auth, {})).resolves.toBeDefined();

      expect(mocks.person.createGroup).toHaveBeenCalledWith(auth.user.id);
      expect(mocks.person.create).toHaveBeenCalledWith({ ownerId: auth.user.id, personGroupId: group.id });
    });
  });

  describe('handlePersonCleanup', () => {
    it('should delete people without faces', async () => {
      const person = PersonFactory.create();

      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);
      mocks.person.getPeopleWithPoorMainPhoto.mockResolvedValue([]);
      mocks.person.getPersonOwnerIds.mockResolvedValue([]);
      mocks.person.getPeopleForSplitCheck.mockResolvedValue([]);

      await sut.handlePersonCleanup();

      expect(mocks.person.delete).toHaveBeenCalledWith([person.personGroupId], undefined);
      expect(mocks.person.deleteEmptyGroups).toHaveBeenCalledWith();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(person.thumbnailPath);
      expect(mocks.person.reanchorMergeVerdicts).toHaveBeenCalledWith(undefined);
    });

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
  });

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
      expect(merge).toHaveBeenCalledWith(auth, { ids: [person.personGroupId, 'new-person'] });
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

      expect(merge).toHaveBeenCalledWith(auth, { ids: [person.personGroupId, 'new-person'] });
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

  describe('merge-suggestion verdict cleanup (FL-57)', () => {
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

    it('should skip the cleanup during a database handoff', async () => {
      mocks.person.deleteForkPeopleData.mockRejectedValue(new ConflictException('handoff'));
      await expect(sut.onUserDelete(UserFactory.create({ id: 'user-1' }))).resolves.toBeUndefined();
    });
  });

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

  describe('handleQueueDetectFaces', () => {
    it('should skip if machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleQueueDetectFaces({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.assetJob.selectionForDetectFacesJob).not.toHaveBeenCalled();
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.get).toHaveBeenCalled();
    });

    it('should queue missing assets', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [asset] }) as never);

      await sut.handleQueueDetectFaces({ force: false });

      expect(mocks.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(false);
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        mocks.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
    });

    it('should queue all assets', async () => {
      const asset = AssetFactory.create();
      const person = PersonFactory.create();

      mocks.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [asset] }) as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);

      await sut.handleQueueDetectFaces({ force: true });

      expect(mocks.person.deleteFaces).not.toHaveBeenCalled();
      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.person.deleteEmptyGroups).not.toHaveBeenCalled();
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(true);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        mocks.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
    });

    it('should refresh all assets', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [asset] }) as never);

      await sut.handleQueueDetectFaces({ force: undefined });

      expect(mocks.person.deleteGroups).not.toHaveBeenCalled();
      expect(mocks.person.deleteFaces).not.toHaveBeenCalled();
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(undefined);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        mocks.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.PersonCleanup });
    });

    it('preserves existing people and explicit face decisions when forced', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.from().person().build();
      const person = PersonFactory.create();

      mocks.person.getAll.mockReturnValue(makeStream([face.person!, person]));
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [face] }) }),
      } as never);
      mocks.assetJob.selectionForDetectFacesJob.mockReturnValue(orderable({ selected: [asset] }) as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);
      mocks.person.deleteFaces.mockResolvedValue();

      await sut.handleQueueDetectFaces({ force: true });

      expect(mocks.assetJob.selectionForDetectFacesJob).toHaveBeenCalledWith(true);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetDetectFaces,
        mocks.assetJob.selectionForDetectFacesJob.mock.results[0].value,
      );
      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.person.deleteEmptyGroups).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
    });
  });

  describe('handleQueueRecognizeFaces', () => {
    it('should skip if machine learning is disabled', async () => {
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleQueueRecognizeFaces({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.person.selectionForFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.get).toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('materializes its own selection even when other recognition work is waiting', async () => {
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [] }) }),
      } as never);
      await expect(sut.handleQueueRecognizeFaces({})).resolves.toBe(JobStatus.Success);
      expect(mocks.job.queueSelection).toHaveBeenCalledOnce();
      expect(mocks.job.getJobCounts).not.toHaveBeenCalled();
    });

    it('should queue missing assets', async () => {
      const face = AssetFaceFactory.create();
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [face] }) }),
      } as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);

      await sut.handleQueueRecognizeFaces({});

      expect(mocks.person.selectionForFaces).toHaveBeenCalledWith({
        personGroupId: null,
        sourceType: SourceType.MachineLearning,
      });
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), {
        deferred: false,
        force: false,
      });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: expect.any(String),
      });
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
    });

    it('should queue all assets', async () => {
      const face = AssetFaceFactory.create();
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAll.mockReturnValue(makeStream());
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [face] }) }),
      } as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);

      await sut.handleQueueRecognizeFaces({ force: true });

      expect(mocks.person.selectionForFaces).toHaveBeenCalledWith({
        clusterGroupId: undefined,
        sourceType: SourceType.MachineLearning,
      });
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), {
        deferred: false,
        force: true,
      });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: expect.any(String),
      });
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
    });

    it('should run nightly if new face has been added since last run', async () => {
      const face = AssetFaceFactory.create();
      mocks.person.getLatestFaceDate.mockResolvedValue(new Date().toISOString());
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [face] }) }),
      } as never);
      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAll.mockReturnValue(makeStream());
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [face] }) }),
      } as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);
      mocks.person.unassignFaces.mockResolvedValue();

      await sut.handleQueueRecognizeFaces({ force: false, nightly: true });

      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState);
      expect(mocks.person.getLatestFaceDate).toHaveBeenCalledOnce();
      expect(mocks.person.selectionForFaces).toHaveBeenCalledWith({
        personGroupId: null,
        sourceType: SourceType.MachineLearning,
      });
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), {
        deferred: false,
        force: false,
      });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState, {
        lastRun: expect.any(String),
      });
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
    });

    it('should skip nightly if no new face has been added since last run', async () => {
      const lastRun = new Date();

      mocks.systemMetadata.get.mockResolvedValue({ lastRun: lastRun.toISOString() });
      mocks.person.getLatestFaceDate.mockResolvedValue(new Date(lastRun.getTime() - 1).toISOString());
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [AssetFaceFactory.create()] }) }),
      } as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([]);

      await sut.handleQueueRecognizeFaces({ force: true, nightly: true });

      expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.FacialRecognitionState);
      expect(mocks.person.getLatestFaceDate).toHaveBeenCalledOnce();
      expect(mocks.person.selectionForFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
    });

    it('preserves existing people when recognition is forced', async () => {
      const face = AssetFaceFactory.from().person().build();
      const person = PersonFactory.create();

      mocks.job.getJobCounts.mockResolvedValue({
        active: 1,
        waiting: 0,
        paused: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      mocks.person.getAll.mockReturnValue(makeStream([face.person!, person]));
      mocks.person.selectionForFaces.mockReturnValue({
        clearSelect: () => ({ select: () => ({ selected: [face] }) }),
      } as never);
      mocks.person.getAllWithoutFaces.mockResolvedValue([person]);
      mocks.person.delete.mockResolvedValue([person]);
      mocks.person.unassignFaces.mockResolvedValue();

      await sut.handleQueueRecognizeFaces({ force: true });

      expect(mocks.person.deleteFaces).not.toHaveBeenCalled();
      expect(mocks.person.unassignFaces).not.toHaveBeenCalled();
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.FacialRecognition, expect.anything(), {
        deferred: false,
        force: true,
      });
      expect(mocks.person.delete).not.toHaveBeenCalled();
      expect(mocks.person.deleteEmptyGroups).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
      expect(mocks.person.vacuum).not.toHaveBeenCalled();
    });
  });

  describe('handleQueueFaceEyeScores', () => {
    it("queues a Clients shoot's photos before the rest of the library", async () => {
      mocks.machineLearning.hasLocalEyeScoreWorker.mockReturnValue(true);
      mocks.assetJob.selectionForFaceEyeScores.mockImplementation(({ inShoot }) => ({ inShoot }) as never);

      await expect(sut.handleQueueFaceEyeScores({})).resolves.toBe(JobStatus.Success);

      expect(mocks.job.queueSelection.mock.calls).toEqual([
        [JobName.FaceEyeScore, { inShoot: true }, {}, undefined, `${JobName.FaceEyeScore}:shoot`],
        [JobName.FaceEyeScore, { inShoot: false }, {}, undefined, `${JobName.FaceEyeScore}:library`],
      ]);
      expect(mocks.assetJob.selectionForFaceEyeScores).toHaveBeenCalledWith({
        force: undefined,
        inShoot: true,
        version: EYE_SCORE_VERSION,
      });
    });

    it('skips while eye scores are off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { eyeScores: { enabled: false } } });

      await expect(sut.handleQueueFaceEyeScores({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
    });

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
  });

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

  describe('handleDetectFaces', () => {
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

    it('should skip if machine learning is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);

      await expect(sut.handleDetectFaces({ id: 'foo' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.assetJob.getForDetectFacesJob).not.toHaveBeenCalled();
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.get).toHaveBeenCalled();
    });

    it('should skip when no resize path', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      await sut.handleDetectFaces({ id: asset.id });
      expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
    });

    it('should handle no results', async () => {
      const start = Date.now();
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();

      mocks.machineLearning.detectFaces.mockResolvedValue({ imageHeight: 500, imageWidth: 400, faces: [] });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      await sut.handleDetectFaces({ id: asset.id });
      expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
        expect.objectContaining({ destinationId: expect.any(String), workload: expect.any(String) }),
        asset.files[0].path,
        expect.objectContaining({ minScore: 0.7, modelName: 'buffalo_l' }),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();

      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: asset.id,
        facesRecognizedAt: expect.any(Date),
      });
      const facesRecognizedAt = mocks.asset.upsertJobStatus.mock.calls[0][0].facesRecognizedAt as Date;
      expect(facesRecognizedAt.getTime()).toBeGreaterThan(start);
    });

    it('should create a face with no person and queue recognition job', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.search.searchFaces.mockResolvedValue([getForFaceSearch(face, 0.7)]);
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: face.id } }]);
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should delete an existing face not among the new detected faces', async () => {
      const asset = AssetFactory.from().face().file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue({ faces: [], imageHeight: 500, imageWidth: 400 });
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith([], [asset.faces[0].id], []);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should add new face and delete an existing face not among the new detected faces', async () => {
      const assetId = newUuid();
      const face = AssetFaceFactory.create({
        assetId,
        boundingBoxX1: 200,
        boundingBoxX2: 300,
        boundingBoxY1: 200,
        boundingBoxY2: 300,
      });
      const asset = AssetFactory.from({ id: assetId }).face().file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.crypto.randomUUID.mockReturnValue(face.id);
      mocks.person.refreshFaces.mockResolvedValue();

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [asset.faces[0].id],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: face.id } }]);
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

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

    it('should add embedding to matching metadata face', async () => {
      const face = AssetFaceFactory.create({ sourceType: SourceType.Exif });
      const asset = AssetFactory.from().face(face).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.person.refreshFaces.mockResolvedValue();
      mocks.assetJob.getOwnerId.mockResolvedValue(asset.ownerId);

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith([], [], [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }]);
      // FL-1790: a face found again has a new embedding, so the owner's stored pairs are measured again
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: asset.ownerId } },
      ]);
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should not add embedding to non-matching metadata face', async () => {
      const assetId = newUuid();
      const face = AssetFaceFactory.create({ assetId, sourceType: SourceType.Exif });
      const asset = AssetFactory.from({ id: assetId }).file({ type: AssetFileType.Preview }).exif().build();
      mocks.machineLearning.detectFaces.mockResolvedValue(getAsDetectedFace(face));
      mocks.assetJob.getForDetectFacesJob.mockResolvedValue(getForDetectedFaces(asset));
      mocks.crypto.randomUUID.mockReturnValue(face.id);

      await sut.handleDetectFaces({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ id: face.id, assetId: asset.id })],
        [],
        [{ faceId: face.id, embedding: '[1, 2, 3, 4]' }],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.FacialRecognition, data: { id: face.id } }]);
      expect(mocks.person.reassignFace).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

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
  });

  describe('handleRecognizeFaces', () => {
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

    it('should skip if face does not exist', async () => {
      expect(await sut.handleRecognizeFaces({ id: 'unknown-face' })).toBe(JobStatus.Skipped);

      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.person.create).not.toHaveBeenCalled();
    });

    it('should skip if face does not have asset', async () => {
      const face = AssetFaceFactory.create();
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, null));

      expect(await sut.handleRecognizeFaces({ id: face.id })).toBe(JobStatus.Skipped);

      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.person.create).not.toHaveBeenCalled();
    });

    it('should skip if face already has an assigned person', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.from({ assetId: asset.id }).person().build();
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));

      expect(await sut.handleRecognizeFaces({ id: face.id })).toBe(JobStatus.Skipped);

      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
      expect(mocks.person.create).not.toHaveBeenCalled();
    });

    it('should match existing person', async () => {
      const asset = AssetFactory.create();

      const [noPerson1, noPerson2, primaryFace, face] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.create(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
      ];

      const faces = [
        getForFaceSearch(noPerson1, 0),
        getForFaceSearch(primaryFace, 0.2),
        getForFaceSearch(noPerson2, 0.3),
        getForFaceSearch(face, 0.4),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.getByGroupId.mockResolvedValue(primaryFace.person!);
      mocks.person.create.mockResolvedValue(primaryFace.person!);

      await sut.handleRecognizeFaces({ id: noPerson1.id });

      // FL-1790: a recognized face asks for the owner's merge suggestions to be worked out again
      expect(mocks.job.queueOutsideRun).toHaveBeenCalledWith([
        { name: JobName.PersonCleanup, data: { mergeCandidatesOwnerId: asset.ownerId } },
      ]);
      expect(mocks.person.create).not.toHaveBeenCalled();
      // joining a person who exists runs alongside other faces, without the creation lock
      expect(mocks.person.lockPersonCreation).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.arrayContaining([noPerson1.id]),
        newPersonGroupId: primaryFace.person!.personGroupId,
        onlyUndecided: true,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.not.arrayContaining([face.id]),
        newPersonGroupId: primaryFace.person!.personGroupId,
        onlyUndecided: true,
      });
    });

    it('should match existing person if their birth date is unknown', async () => {
      const asset = AssetFactory.create();
      const [noPerson, face, faceWithBirthDate] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId, birthDate: newDate() }).build(),
      ];

      const faces = [
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(face, 0.2),
        getForFaceSearch(faceWithBirthDate, 0.3),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getByGroupId.mockResolvedValue(face.person!);
      mocks.person.create.mockResolvedValue(face.person!);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.arrayContaining([noPerson.id]),
        newPersonGroupId: face.person!.personGroupId,
        onlyUndecided: true,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.not.arrayContaining([face.id]),
        newPersonGroupId: face.person!.personGroupId,
        onlyUndecided: true,
      });
    });

    it('should match existing person if their birth date is before file creation', async () => {
      const asset = AssetFactory.create();
      const [noPerson, face, faceWithBirthDate] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId }).build(),
        AssetFaceFactory.from().person({ ownerId: asset.ownerId, birthDate: newDate() }).build(),
      ];

      const faces = [
        getForFaceSearch(noPerson, 0),
        getForFaceSearch(faceWithBirthDate, 0.2),
        getForFaceSearch(face, 0.3),
      ];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.getByGroupId.mockResolvedValue(faceWithBirthDate.person!);
      mocks.person.create.mockResolvedValue(face.person!);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.arrayContaining([noPerson.id]),
        newPersonGroupId: faceWithBirthDate.person!.personGroupId,
        onlyUndecided: true,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: expect.not.arrayContaining([face.id]),
        newPersonGroupId: faceWithBirthDate.person!.personGroupId,
        onlyUndecided: true,
      });
    });

    it('should create a new person if the face is a core point with no person', async () => {
      const asset = AssetFactory.create();
      const [noPerson1, noPerson2] = [AssetFaceFactory.create({ assetId: asset.id }), AssetFaceFactory.create()];
      const person = PersonFactory.create();

      const faces = [getForFaceSearch(noPerson1, 0), getForFaceSearch(noPerson2, 0.3)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.createGroup.mockResolvedValue(PersonGroupFactory.create({ id: person.personGroupId }));
      mocks.person.create.mockResolvedValue(person);

      await sut.handleRecognizeFaces({ id: noPerson1.id });

      expect(mocks.person.createGroup).toHaveBeenCalledWith(asset.ownerId);
      // creating waits for the cluster group's creation lock first, so a face recognised alongside it finds this person
      expect(mocks.person.lockPersonCreation).toHaveBeenCalledOnce();
      expect(mocks.person.lockPersonCreation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.person.createGroup.mock.invocationCallOrder[0],
      );
      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        faceAssetId: noPerson1.id,
        personGroupId: person.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: [noPerson1.id],
        newPersonGroupId: person.personGroupId,
        onlyUndecided: true,
      });
    });

    it('should create a person in the matched group when the match belongs to another user', async () => {
      const asset = AssetFactory.create();
      const [noPerson, otherOwnerFace] = [
        AssetFaceFactory.create({ assetId: asset.id }),
        AssetFaceFactory.from().person().build(),
      ];
      const person = PersonFactory.create({
        ownerId: asset.ownerId,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });

      const faces = [getForFaceSearch(noPerson, 0), getForFaceSearch(otherOwnerFace, 0.2)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 1 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson, asset));
      mocks.person.create.mockResolvedValue(person);

      await sut.handleRecognizeFaces({ id: noPerson.id });

      expect(mocks.person.createGroup).not.toHaveBeenCalled();
      expect(mocks.person.create).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        faceAssetId: noPerson.id,
        personGroupId: otherOwnerFace.person!.personGroupId,
      });
      expect(mocks.person.reassignFaces).toHaveBeenCalledWith({
        faceIds: [noPerson.id],
        newPersonGroupId: otherOwnerFace.person!.personGroupId,
        onlyUndecided: true,
      });
    });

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

    it('should not queue face with no matches', async () => {
      const asset = AssetFactory.create();
      const face = AssetFaceFactory.create({ assetId: asset.id });
      const faces = [getForFaceSearch(face, 0)];

      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(face, asset));
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: face.id });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should defer non-core faces to end of queue', async () => {
      const asset = AssetFactory.create();
      const [noPerson1, noPerson2] = [AssetFaceFactory.create({ assetId: asset.id }), AssetFaceFactory.create()];

      const faces = [getForFaceSearch(noPerson1, 0), getForFaceSearch(noPerson2, 0.4)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 3 } } });
      mocks.search.searchFaces.mockResolvedValue(faces);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: noPerson1.id });

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FacialRecognition,
        data: { id: noPerson1.id, deferred: true },
      });
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(1);
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

    it('should not assign person to deferred non-core face with no matching person', async () => {
      const asset = AssetFactory.create();
      const [noPerson1, noPerson2] = [AssetFaceFactory.create({ assetId: asset.id }), AssetFaceFactory.create()];

      const faces = [getForFaceSearch(noPerson1, 0), getForFaceSearch(noPerson2, 0.4)];

      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { facialRecognition: { minFaces: 3 } } });
      mocks.search.searchFaces.mockResolvedValueOnce(faces).mockResolvedValueOnce([]);
      mocks.person.getFaceForFacialRecognitionJob.mockResolvedValue(getForFacialRecognitionJob(noPerson1, asset));
      mocks.person.create.mockResolvedValue(PersonFactory.create());

      await sut.handleRecognizeFaces({ id: noPerson1.id, deferred: true });

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.search.searchFaces).toHaveBeenCalledTimes(2);
      expect(mocks.person.create).not.toHaveBeenCalled();
      expect(mocks.person.reassignFaces).not.toHaveBeenCalled();
    });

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
      mocks.person.reassignFaces.mockResolvedValue(1);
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
        mocks.person.reassignFaces.mockResolvedValue(1);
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
  });

  describe('getStatistics', () => {
    it('should get correct number of person', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      mocks.person.getStatistics.mockResolvedValue({ assets: 3, photos: 2, videos: 1 });
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      await expect(sut.getStatistics(auth, person.personGroupId)).resolves.toEqual({ assets: 3, photos: 2, videos: 1 });
      expect(mocks.person.getStatistics).toHaveBeenCalledWith(person.personGroupId, auth.user.id, {
        othersRulesViewerId: auth.user.id,
      });
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });

    it('should require person.read permission', async () => {
      const auth = AuthFactory.create();
      const person = PersonFactory.create();

      mocks.person.getByGroupId.mockResolvedValue(person);
      await expect(sut.getStatistics(auth, person.personGroupId)).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });
  });

  describe('a person suppressed while the session is locked (owner decision, September 22, 2026)', () => {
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

    it('works normally once the session is unlocked', async () => {
      const person = PersonFactory.create();
      const { hiddenContent, ...unlocked } = lockedAuth(person.personGroupId);
      const auth = { ...unlocked, hideNsfwAssets: undefined, suppressedContent: hiddenContent };
      mocks.access.person.checkOwnerAccess.mockResolvedValue(new Set([person.personGroupId]));
      mocks.person.getByGroupId.mockResolvedValue(person);

      await expect(sut.getById(auth, person.personGroupId)).resolves.toEqual(
        expect.objectContaining({ id: person.personGroupId }),
      );
      expect(mocks.access.person.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set([person.personGroupId]));
    });
  });

  describe('mapFace', () => {
    it('should map a face', () => {
      const user = UserFactory.create();
      const auth = AuthFactory.create({ id: user.id });
      const person = PersonFactory.create({ ownerId: user.id });
      const face = AssetFaceFactory.from().person(person).build();

      expect(mapFaces(getForAssetFace(face), auth)).toEqual({
        boundingBoxX1: 100,
        boundingBoxX2: 200,
        boundingBoxY1: 100,
        boundingBoxY2: 200,
        id: face.id,
        imageHeight: 500,
        imageWidth: 400,
        sourceType: SourceType.MachineLearning,
        revision: face.updateId,
        correctedAt: null,
        hiddenAt: null,
        person: mapPerson(person),
      });
    });

    it('should not map person if person is null', () => {
      expect(mapFaces(getForAssetFace(AssetFaceFactory.create()), AuthFactory.create()).person).toBeNull();
    });
  });
});
