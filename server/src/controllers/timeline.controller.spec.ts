import request from 'supertest';
import { TimelineController } from 'src/controllers/timeline.controller.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createTimelineHarness() {
  const timelineService = mockBaseService(TimelineService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(TimelineController, [{ provide: TimelineService, useValue: timelineService }]);
  };

  const dispose = () => context.close();
  const reset = () => {
    timelineService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, reset, timelineService };
}

describe('TimelineController', () => {
  const harness = createTimelineHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /timeline/buckets', () => {
    it('parses four-coordinate bbox query string into west/south/east/north', async () => {
      const response = await harness
        .client()
        .get('/timeline/buckets')
        .query({ bbox: '11.075683,49.416711,11.117589,49.454875' });

      expect(response.status).toBe(200);
      expect(harness.timelineService.getTimeBuckets).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          bbox: { west: 11.075683, south: 49.416711, east: 11.117589, north: 49.454875 },
        }),
      );
    });

    it('forwards dateType=added query filter', async () => {
      const response = await harness.client().get('/timeline/buckets').query({ dateType: 'added' });

      expect(response.status).toBe(200);
      expect(harness.timelineService.getTimeBuckets).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ dateType: 'added' }),
      );
    });

    it.each([
      {
        label: 'unknown dateType',
        query: { dateType: 'modified' },
        path: ['dateType'],
        message: 'Invalid option: expected one of "added"|"taken"',
      },
      {
        label: 'bbox with fewer than four coordinates',
        query: { bbox: '1,2,3' },
        path: ['bbox'],
        message: 'bbox must have 4 comma-separated numbers: west,south,east,north',
      },
      {
        label: 'bbox with non-numeric coordinate',
        query: { bbox: '1,2,3,invalid' },
        path: ['bbox'],
        message: 'bbox parts must be valid numbers',
      },
    ])('rejects $label', async ({ query, path, message }) => {
      const response = await harness.client().get('/timeline/buckets').query(query);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path, message }]));
    });
  });

  describe('GET /timeline/bucket', () => {
    it.each([
      '1970-02-01',
      '12345-01-01',
      '012345-01-01',
      '-000001-01-01',
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00+05:30',
    ])('accepts valid timeBucket format %s', async (timeBucket) => {
      const response = await harness.client().get('/timeline/bucket').query({ timeBucket });

      expect(response.status).toBe(200);
    });

    it.each(['foo', '2026', '2026-02-30', '2026-13-01'])('rejects malformed timeBucket %s', async (timeBucket) => {
      const response = await harness.client().get('/timeline/bucket').query({ timeBucket });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: ['timeBucket'], message: 'Invalid time bucket format' }]),
      );
    });
  });

  describe('GET /timeline/highlights', () => {
    it('defaults grouping to month and coerces numeric highlightCount', async () => {
      const response = await harness.client().get('/timeline/highlights').query({ highlightCount: '3' });

      expect(response.status).toBe(200);
      expect(harness.timelineService.getTimelineHighlights).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ grouping: 'month', highlightCount: 3 }),
      );
    });

    it.each([
      { label: 'unsupported grouping', query: { grouping: 'day' } },
      { label: 'highlightCount above limit', query: { highlightCount: '13' } },
    ])('rejects $label', async ({ query }) => {
      const response = await harness.client().get('/timeline/highlights').query(query);

      expect(response.status).toBe(400);
    });
  });

  describe('dates-to-check filtering', () => {
    it('accepts datesToCheck=exclude on buckets and rejects unrecognized modes', async () => {
      const accepted = await harness.client().get('/timeline/buckets').query({ datesToCheck: 'exclude' });
      expect(accepted.status).toBe(200);
      expect(harness.timelineService.getTimeBuckets).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ datesToCheck: 'exclude' }),
      );

      const rejected = await harness.client().get('/timeline/buckets').query({ datesToCheck: 'some' });
      expect(rejected.status).toBe(400);
    });

    it('forwards bucket filters on GET /timeline/dates-to-check while stripping datesToCheck', async () => {
      const response = await harness
        .client()
        .get('/timeline/dates-to-check')
        .query({ isFavorite: 'true', datesToCheck: 'exclude' });

      expect(response.status).toBe(200);
      expect(harness.timelineService.getDatesToCheck).toHaveBeenCalledWith(undefined, { isFavorite: true });
    });
  });
});
