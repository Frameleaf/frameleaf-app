import request from 'supertest';
import { PersonController } from 'src/controllers/person.controller.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FaceFolderExclusionService } from 'src/services/face-folder-exclusion.service.js';
import { GedcomService } from 'src/services/gedcom.service.js';
import { PersonCategoryService } from 'src/services/person-category.service.js';
import { PersonLinkService } from 'src/services/person-link.service.js';
import { PersonRelationshipService } from 'src/services/person-relationship.service.js';
import { PersonResetService } from 'src/services/person-reset.service.js';
import { PersonService } from 'src/services/person.service.js';
import { errorDto } from 'test/medium/responses.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

function createPersonHarness() {
  const personService = mockBaseService(PersonService);
  const categoryService = mockBaseService(PersonCategoryService);
  const exclusionService = mockBaseService(FaceFolderExclusionService);
  const relationshipService = mockBaseService(PersonRelationshipService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(PersonController, [
      { provide: PersonService, useValue: personService },
      { provide: PersonCategoryService, useValue: categoryService },
      { provide: PersonRelationshipService, useValue: relationshipService },
      { provide: GedcomService, useValue: mockBaseService(GedcomService) },
      { provide: PersonLinkService, useValue: mockBaseService(PersonLinkService) },
      { provide: PersonResetService, useValue: mockBaseService(PersonResetService) },
      { provide: FaceFolderExclusionService, useValue: exclusionService },
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    personService.resetAllMocks();
    categoryService.resetAllMocks();
    exclusionService.resetAllMocks();
    relationshipService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { categoryService, client, dispose, exclusionService, init, personService, relationshipService, reset };
}

describe('PersonController', () => {
  const harness = createPersonHarness();
  const authHeader = 'Bearer token';

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /people', () => {
    it.each(['closestPersonId', 'closestAssetId'] as const)(
      'rejects non-UUID %s query parameter',
      async (queryField) => {
        const response = await harness
          .client()
          .get('/people')
          .query({ [queryField]: 'invalid' })
          .set('Authorization', authHeader);

        expect(response.status).toBe(400);
        expect(response.body).toEqual(errorDto.validationError([{ path: [queryField], message: 'Invalid UUID' }]));
      },
    );
  });

  describe('face folder exclusions', () => {
    it('routes GET /people/face-exclusions without matching :id', async () => {
      harness.exclusionService.getAll.mockResolvedValue([]);

      const response = await harness.client().get('/people/face-exclusions');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
      expect(harness.personService.getById).not.toHaveBeenCalled();
    });

    it('requires pathPrefix on GET /people/face-exclusions/preview', async () => {
      const response = await harness.client().get('/people/face-exclusions/preview');

      expect(response.status).toBe(400);
      expect(harness.exclusionService.preview).not.toHaveBeenCalled();
    });

    it('forwards pathPrefix to preview service on GET /people/face-exclusions/preview', async () => {
      harness.exclusionService.preview.mockResolvedValue({
        pathPrefix: '/photos/scans/',
        assetCount: 2,
        removableFaceCount: 3,
        keptFaceCount: 1,
      });

      const response = await harness
        .client()
        .get('/people/face-exclusions/preview')
        .query({ pathPrefix: '/photos/scans' });

      expect(response.status).toBe(200);
      expect(harness.exclusionService.preview.mock.calls[0][1]).toEqual({ pathPrefix: '/photos/scans' });
    });

    it.each([
      { label: 'empty string', payload: { pathPrefix: '' } },
      { label: 'non-string value', payload: { pathPrefix: 3 } },
    ])('rejects POST /people/face-exclusions with $label', async ({ payload }) => {
      const response = await harness.client().post('/people/face-exclusions').send(payload);

      expect(response.status).toBe(400);
      expect(harness.exclusionService.create).not.toHaveBeenCalled();
    });

    it('rejects non-UUID id on DELETE /people/face-exclusions/:id', async () => {
      const response = await harness.client().delete('/people/face-exclusions/123');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(harness.exclusionService.delete).not.toHaveBeenCalled();
    });

    it('deletes an exclusion rule and returns 204 without deleting a person', async () => {
      const exclusionId = factory.uuid();

      const response = await harness.client().delete(`/people/face-exclusions/${exclusionId}`);

      expect(response.status).toBe(204);
      expect(harness.exclusionService.delete.mock.calls[0][1]).toBe(exclusionId);
      expect(harness.personService.delete).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /people', () => {
    it('rejects non-UUID entries in bulk delete body', async () => {
      const response = await harness
        .client()
        .delete('/people')
        .send({ ids: ['invalid'] });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
    });

    it('returns 204 for a valid bulk delete request', async () => {
      const response = await harness
        .client()
        .delete('/people')
        .send({ ids: [factory.uuid()] });

      expect(response.status).toBe(204);
      expect(harness.personService.deleteAll).toHaveBeenCalled();
    });
  });

  describe('PUT /people/:id', () => {
    it('rejects non-UUID route id without invoking update', async () => {
      const response = await harness.client().put('/people/123').send({ name: 'Person' });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(harness.personService.update).not.toHaveBeenCalled();
    });

    it('rejects null name without invoking update', async () => {
      const response = await harness
        .client()
        .put(`/people/${factory.uuid()}`)
        .send({ name: null })
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['name'], message: 'Invalid input: expected string, received null' }]),
      );
      expect(harness.personService.update).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'invalid featureFaceAssetId UUID',
        body: { featureFaceAssetId: 'invalid' },
        path: ['featureFaceAssetId'],
        message: 'Invalid UUID',
      },
      {
        label: 'non-boolean isFavorite',
        body: { isFavorite: 'invalid' },
        path: ['isFavorite'],
        message: 'Invalid input: expected boolean, received string',
      },
      {
        label: 'non-boolean isHidden',
        body: { isHidden: 'invalid' },
        path: ['isHidden'],
        message: 'Invalid input: expected boolean, received string',
      },
      {
        label: 'boolean birthDate',
        body: { birthDate: false },
        path: ['birthDate'],
        message: 'Invalid input: expected string, received boolean',
      },
      {
        label: 'numeric birthDate',
        body: { birthDate: 123_456 },
        path: ['birthDate'],
        message: 'Invalid input: expected string, received number',
      },
      {
        label: 'future birthDate',
        body: { birthDate: '9999-01-01' },
        path: ['birthDate'],
        message: 'Birth date cannot be in the future',
      },
    ])('rejects $label', async ({ body, path, message }) => {
      const response = await harness
        .client()
        .put(`/people/${factory.uuid()}`)
        .send(body)
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path, message }]));
    });
  });

  describe('DELETE /people/:id', () => {
    it('rejects non-UUID person id', async () => {
      const response = await harness.client().delete('/people/invalid');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('deletes a person and responds with 204', async () => {
      const response = await harness.client().delete(`/people/${factory.uuid()}`);

      expect(response.status).toBe(204);
      expect(harness.personService.delete).toHaveBeenCalled();
    });
  });

  describe('merge suggestions and verdicts', () => {
    it('resolves GET /people/merge-suggestions before dynamic :id routing', async () => {
      harness.personService.getMergeSuggestions.mockResolvedValue({ suggestions: [] });

      const response = await harness.client().get('/people/merge-suggestions');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ suggestions: [] });
      expect(harness.personService.getMergeSuggestions).toHaveBeenCalled();
    });

    it('rejects unsupported merge verdicts', async () => {
      const response = await harness
        .client()
        .put('/people/merge-suggestions/verdicts')
        .send({ personId: factory.uuid(), suggestionId: factory.uuid(), verdict: 'maybe' });

      expect(response.status).toBe(400);
      expect(harness.personService.setMergeVerdict).not.toHaveBeenCalled();
    });

    it('records the "different" verdict', async () => {
      const payload = { personId: factory.uuid(), suggestionId: factory.uuid(), verdict: 'different' as const };
      harness.personService.setMergeVerdict.mockResolvedValue({
        ...payload,
        createdAt: '2026-09-24T00:00:00.000Z',
      });

      const response = await harness.client().put('/people/merge-suggestions/verdicts').send(payload);

      expect(response.status).toBe(200);
      expect(harness.personService.setMergeVerdict).toHaveBeenCalledWith(undefined, payload);
    });

    it.each(['ignore', 'same'] as const)('records the "%s" verdict', async (verdict) => {
      const payload = { personId: factory.uuid(), suggestionId: factory.uuid(), verdict };

      const response = await harness.client().put('/people/merge-suggestions/verdicts').send(payload);

      expect(response.status).toBe(200);
      expect(harness.personService.setMergeVerdict).toHaveBeenCalledWith(undefined, payload);
    });

    it('rejects invalid UUIDs when deleting a merge verdict', async () => {
      const response = await harness
        .client()
        .delete('/people/merge-suggestions/verdicts')
        .send({ personId: 'invalid', suggestionId: factory.uuid() });

      expect(response.status).toBe(400);
    });

    it('deletes a merge verdict and responds with 204', async () => {
      const payload = { personId: factory.uuid(), suggestionId: factory.uuid() };

      const response = await harness.client().delete('/people/merge-suggestions/verdicts').send(payload);

      expect(response.status).toBe(204);
      expect(harness.personService.deleteMergeVerdict).toHaveBeenCalledWith(undefined, payload);
    });

    it('forwards ordered person merges on POST /people/merge', async () => {
      const ids = [factory.uuid(), factory.uuid()];
      harness.personService.mergePeople.mockResolvedValue([{ id: ids[1], success: true }]);

      const response = await harness.client().post('/people/merge').send({ ids });

      expect(response.status).toBe(200);
      expect(harness.personService.mergePeople).toHaveBeenLastCalledWith(undefined, { ids });
    });
  });

  describe('GET /people/family-tree', () => {
    const emptyTree = { rootId: null, selfId: null, nodes: [], edges: [], truncated: false };

    it('matches family-tree before :id and defaults to four generations', async () => {
      harness.relationshipService.getFamilyTree.mockResolvedValue(emptyTree);

      const response = await harness.client().get('/people/family-tree');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(emptyTree);
      expect(harness.relationshipService.getFamilyTree).toHaveBeenCalledWith(undefined, { generations: 4 });
      expect(harness.personService.getById).not.toHaveBeenCalled();
    });

    it('forwards rootId, generations, and withHidden filters', async () => {
      const rootId = factory.uuid();
      harness.relationshipService.getFamilyTree.mockResolvedValue(emptyTree);

      const response = await harness
        .client()
        .get('/people/family-tree')
        .query({ rootId, generations: 2, withHidden: true });

      expect(response.status).toBe(200);
      expect(harness.relationshipService.getFamilyTree).toHaveBeenCalledWith(undefined, {
        rootId,
        generations: 2,
        withHidden: true,
      });
    });

    it.each([{ rootId: 'me' }, { generations: 11 }, { generations: 0 }])(
      'rejects invalid family-tree query %j',
      async (query) => {
        const response = await harness.client().get('/people/family-tree').query(query);

        expect(response.status).toBe(400);
        expect(harness.relationshipService.getFamilyTree).not.toHaveBeenCalled();
      },
    );
  });

  describe('correction history and undo', () => {
    it('rejects non-UUID person id on GET /people/:id/corrections', async () => {
      const response = await harness.client().get('/people/invalid/corrections');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('returns requested page and size for correction history', async () => {
      const personId = factory.uuid();
      harness.personService.getCorrectionHistory.mockResolvedValue({ corrections: [], hasNextPage: false });

      const response = await harness.client().get(`/people/${personId}/corrections?page=2&size=10`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ corrections: [], hasNextPage: false });
      expect(harness.personService.getCorrectionHistory).toHaveBeenCalledWith(undefined, personId, {
        page: 2,
        size: 10,
      });
    });

    it('defaults correction history pagination to page 1 size 25 and rejects size above 100', async () => {
      const personId = factory.uuid();
      harness.personService.getCorrectionHistory.mockResolvedValue({ corrections: [], hasNextPage: false });

      await harness.client().get(`/people/${personId}/corrections`);
      expect(harness.personService.getCorrectionHistory).toHaveBeenCalledWith(undefined, personId, {
        page: 1,
        size: 25,
      });

      const oversized = await harness.client().get(`/people/${personId}/corrections?size=101`);
      expect(oversized.status).toBe(400);
    });

    it('rejects non-UUID correction id on POST /people/corrections/:id/undo', async () => {
      const response = await harness.client().post('/people/corrections/invalid/undo');

      expect(response.status).toBe(400);
    });

    it('undoes a single correction by UUID', async () => {
      const correctionId = factory.uuid();
      harness.personService.undoCorrection.mockResolvedValue({} as never);

      const response = await harness.client().post(`/people/corrections/${correctionId}/undo`);

      expect(response.status).toBe(200);
      expect(harness.personService.undoCorrection).toHaveBeenCalledWith(undefined, correctionId);
    });
  });

  describe('person categories', () => {
    it('routes GET /people/categories to the category service instead of :id', async () => {
      harness.categoryService.getAll.mockResolvedValue([]);

      const response = await harness.client().get('/people/categories');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([]);
      expect(harness.categoryService.getAll).toHaveBeenCalledWith(undefined);
      expect(harness.personService.getById).not.toHaveBeenCalled();
    });

    it('trims category name and normalizes optional hex color on POST /people/categories', async () => {
      const response = await harness
        .client()
        .post('/people/categories')
        .send({ name: ' Neighbours ', color: 'ff0000' });

      expect(response.status).toBe(201);
      expect(harness.categoryService.create).toHaveBeenCalledWith(undefined, {
        name: 'Neighbours',
        color: '#ff0000',
      });
      expect(harness.personService.create).not.toHaveBeenCalled();
    });

    it('rejects blank category names', async () => {
      const response = await harness.client().post('/people/categories').send({ name: '  ' });

      expect(response.status).toBe(400);
      expect(harness.categoryService.create).not.toHaveBeenCalled();
    });

    it('updates a category when fields are provided and rejects an empty patch body', async () => {
      const categoryId = factory.uuid();

      const updated = await harness
        .client()
        .patch(`/people/categories/${categoryId}`)
        .send({ name: 'Kin', color: null, order: 2 });

      expect(updated.status).toBe(200);
      expect(harness.categoryService.update).toHaveBeenCalledWith(undefined, categoryId, {
        name: 'Kin',
        color: null,
        order: 2,
      });
      expect(harness.personService.update).not.toHaveBeenCalled();

      const emptyPatch = await harness.client().patch(`/people/categories/${categoryId}`).send({});
      expect(emptyPatch.status).toBe(400);
    });

    it('deletes a category by id with 204 without touching person deletion', async () => {
      const categoryId = factory.uuid();

      const response = await harness.client().delete(`/people/categories/${categoryId}`);

      expect(response.status).toBe(204);
      expect(harness.categoryService.delete).toHaveBeenCalledWith(undefined, categoryId);
      expect(harness.personService.delete).not.toHaveBeenCalled();
    });

    it('validates and assigns category UUIDs for a person', async () => {
      const personId = factory.uuid();
      const categoryIds = [factory.uuid(), factory.uuid()];

      const validResponse = await harness.client().put(`/people/${personId}/categories`).send({ categoryIds });
      expect(validResponse.status).toBe(200);
      expect(harness.categoryService.setPersonCategories).toHaveBeenCalledWith(undefined, personId, { categoryIds });

      const invalidResponse = await harness
        .client()
        .put(`/people/${personId}/categories`)
        .send({ categoryIds: ['family'] });
      expect(invalidResponse.status).toBe(400);
      expect(harness.categoryService.setPersonCategories).toHaveBeenCalledTimes(1);
    });
  });
});
