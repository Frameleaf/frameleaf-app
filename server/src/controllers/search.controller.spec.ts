import { Readable } from 'node:stream';
import request from 'supertest';
import { SearchController } from 'src/controllers/search.controller.js';
import { SEARCH_FACET_MAX_LIMIT, SearchFacetField } from 'src/dtos/search.dto.js';
import { MultilingualSearchService } from 'src/services/multilingual-search.service.js';
import { SearchService } from 'src/services/search.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createSearchHarness() {
  const searchService = mockBaseService(SearchService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(SearchController, [
      { provide: SearchService, useValue: searchService },
      { provide: MultilingualSearchService, useValue: mockBaseService(MultilingualSearchService) },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    searchService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { authenticate, client, dispose, init, reset, searchService };
}

describe('SearchController', () => {
  const harness = createSearchHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /search/smart/model/:name', () => {
    it('sends the file whole, and only files phones are offered', async () => {
      harness.searchService.getSmartSearchModelFile.mockResolvedValue({
        stream: Readable.from([Buffer.from('abc')]),
        size: 3,
      });
      const { status, headers, body } = await harness
        .client()
        .get('/search/smart/model/model.data')
        .responseType('blob');
      expect(status).toBe(200);
      expect(harness.authenticate()).toHaveBeenCalled();
      expect(headers['content-length']).toBe('3');
      expect((body as Buffer).toString()).toBe('abc');
      expect(harness.searchService.getSmartSearchModelFile).toHaveBeenCalledWith('model.data');
      const refused = await harness.client().get('/search/smart/model/files.json');
      expect(refused.status).toBe(400);
    });
  });

  describe('POST /search/everywhere', () => {
    it('is signed in only, trims the words and asks for 100 by default', async () => {
      const response = await harness.client().post('/search/everywhere').send({ query: ' beach ' });
      expect(response.status).toBe(200);
      expect(harness.authenticate()).toHaveBeenCalled();
      expect(harness.searchService.searchEverywhere).toHaveBeenCalledWith(undefined, { query: 'beach', size: 100 });
    });

    it.each([
      { query: '  ' },
      { query: 'beach', size: 501 },
      { query: 'beach', foundIn: [] },
      { query: 'beach', foundIn: ['anywhere'] },
    ])('refuses %j', async (payload) => {
      expect((await harness.client().post('/search/everywhere').send(payload)).status).toBe(400);
    });
  });

  describe('POST /search/metadata', () => {
    it.each([
      {
        label: 'non-numeric page',
        payload: { page: 'abc' },
        path: ['page'],
        message: 'Invalid input: expected number, received string',
      },
      {
        label: 'negative page',
        payload: { page: -10 },
        path: ['page'],
        message: 'Too small: expected number to be >=1',
      },
      {
        label: 'zero page',
        payload: { page: 0 },
        path: ['page'],
        message: 'Too small: expected number to be >=1',
      },
      {
        label: 'non-numeric size',
        payload: { size: 'abc' },
        path: ['size'],
        message: 'Invalid input: expected number, received string',
      },
      {
        label: 'negative size',
        payload: { size: -1 },
        path: ['size'],
        message: 'Too small: expected number to be >=1',
      },
      {
        label: 'unknown visibility enum',
        payload: { visibility: 'unsupported' },
        path: ['visibility'],
        message: expect.stringContaining('Invalid option: expected one of'),
      },
      {
        label: 'non-boolean isFavorite',
        payload: { isFavorite: 'yes' },
        path: ['isFavorite'],
        message: 'Invalid input: expected boolean, received string',
      },
      {
        label: 'non-boolean isEncoded',
        payload: { isEncoded: 'yes' },
        path: ['isEncoded'],
        message: 'Invalid input: expected boolean, received string',
      },
      {
        label: 'non-boolean isOffline',
        payload: { isOffline: 'yes' },
        path: ['isOffline'],
        message: 'Invalid input: expected boolean, received string',
      },
      {
        label: 'non-boolean isMotion',
        payload: { isMotion: 'yes' },
        path: ['isMotion'],
        message: 'Invalid input: expected boolean, received string',
      },
      {
        label: 'deprecated top-level filter combined with structured filter',
        payload: { filter: {}, city: 'Oslo' },
        path: ['city'],
        message: 'Deprecated field city cannot be combined with filter',
      },
      {
        label: 'unknown key inside structured filter',
        payload: { filter: { previewPath: { eq: 'preview.webp' } } },
        path: ['filter'],
        message: 'Unrecognized key: "previewPath"',
      },
      {
        label: 'nested logical or branch',
        payload: { filter: { or: [{ or: [{ city: { eq: 'Oslo' } }] }] } },
        path: ['filter', 'or', 0],
        message: 'Unrecognized key: "or"',
      },
      {
        label: 'empty logical or branch',
        payload: { filter: { or: [{}] } },
        path: ['filter', 'or', 0],
        message: 'At least one filter condition is required',
      },
    ])('rejects $label', async ({ payload, path, message }) => {
      const response = await harness.client().post('/search/metadata').send(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path, message }]));
    });
  });

  describe('POST /search/random', () => {
    it.each(['withStacked', 'withPeople'] as const)('rejects non-boolean %s flag', async (flag) => {
      const response = await harness
        .client()
        .post('/search/random')
        .send({ [flag]: 'yes' });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: [flag], message: 'Invalid input: expected boolean, received string' }]),
      );
    });
  });

  describe('authentication and query validation routes', () => {
    it('enforces authentication on POST /search/smart', async () => {
      await harness.client().post('/search/smart');

      expect(harness.authenticate()).toHaveBeenCalled();
    });

    it('enforces authentication on POST /search/ask', async () => {
      await harness.client().post('/search/ask').send({ query: 'photos of Alice' });

      expect(harness.authenticate()).toHaveBeenCalled();
    });

    it('requires query string on POST /search/ask', async () => {
      const response = await harness.client().post('/search/ask').send({});

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['query'], message: 'Invalid input: expected string, received undefined' }]),
      );
    });

    it('enforces authentication on GET /search/explore', async () => {
      await harness.client().get('/search/explore');

      expect(harness.authenticate()).toHaveBeenCalled();
    });

    it.each(['/search/person', '/search/places'] as const)('requires name parameter on GET %s', async (routePath) => {
      const response = await harness.client().get(routePath).send({});

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['name'], message: 'Invalid input: expected string, received undefined' }]),
      );
    });

    it('requires type parameter on GET /search/suggestions', async () => {
      const response = await harness.client().get('/search/suggestions').send({});

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['type'], message: expect.stringContaining('Invalid option: expected one of') },
        ]),
      );
    });
  });

  describe('facets, histogram, and smart statistics', () => {
    it('forwards structured filter and facet options on POST /search/facets', async () => {
      const response = await harness
        .client()
        .post('/search/facets')
        .send({ filter: { isFavorite: { eq: true } }, facets: ['people', 'city'], facetLimit: 5 });

      expect(response.status).toBe(200);
      expect(harness.searchService.searchFacets).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ facets: ['people', 'city'], facetLimit: 5 }),
      );
    });

    it.each([
      { label: 'unknown facet field', payload: { facets: ['iso'] } },
      {
        label: 'flat field mixed with structured filter',
        payload: { city: 'Lisbon', filter: { isFavorite: { eq: true } } },
      },
      { label: 'facetLimit above maximum', payload: { facetLimit: SEARCH_FACET_MAX_LIMIT + 1 } },
      {
        label: 'more facet entries than defined facet fields',
        payload: { facets: Array.from({ length: Object.values(SearchFacetField).length + 1 }, () => 'city') },
      },
    ])('rejects POST /search/facets with $label', async ({ payload }) => {
      const response = await harness.client().post('/search/facets').send(payload);

      expect(response.status).toBe(400);
    });

    it('defaults POST /search/histogram granularity to month and rejects unsupported granularity', async () => {
      const accepted = await harness.client().post('/search/histogram').send({});
      expect(accepted.status).toBe(200);
      expect(harness.searchService.searchHistogram).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ granularity: 'month' }),
      );

      const rejected = await harness.client().post('/search/histogram').send({ granularity: 'week' });
      expect(rejected.status).toBe(400);
    });

    it('forwards smart search body on POST /search/smart/statistics', async () => {
      const response = await harness.client().post('/search/smart/statistics').send({ query: 'beach' });

      expect(response.status).toBe(200);
      expect(harness.searchService.searchSmartStatistics).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ query: 'beach' }),
      );
    });
  });
});
