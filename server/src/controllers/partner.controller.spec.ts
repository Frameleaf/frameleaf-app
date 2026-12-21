import request from 'supertest';
import { PartnerController } from 'src/controllers/partner.controller.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerLockedNoticeService } from 'src/services/partner-locked-notice.service.js';
import { PartnerService } from 'src/services/partner.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

function createPartnerHarness() {
  const partnerService = mockBaseService(PartnerService);
  const lockedNoticeService = mockBaseService(PartnerLockedNoticeService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(PartnerController, [
      { provide: PartnerService, useValue: partnerService },
      { provide: PartnerLockedNoticeService, useValue: lockedNoticeService },
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    partnerService.resetAllMocks();
    lockedNoticeService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { authenticate, client, dispose, init, lockedNoticeService, partnerService, reset };
}

describe('PartnerController', () => {
  const harness = createPartnerHarness();
  const authHeader = 'Bearer token';

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('locked notice routes', () => {
    it('enforces authentication on GET /partners/locked-notice', async () => {
      await harness.client().get('/partners/locked-notice');

      expect(harness.authenticate()).toHaveBeenCalled();
    });

    it('matches GET /partners/locked-notice ahead of dynamic partner ID routes', async () => {
      const notice = { show: true, flaggedAt: '2026-10-03T00:00:00.000Z' };
      harness.lockedNoticeService.getNotice.mockResolvedValue(notice);

      const response = await harness.client().get('/partners/locked-notice').set('Authorization', authHeader);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(notice);
    });

    it('routes PUT /partners/locked-notice to dismiss without invoking partner updates', async () => {
      harness.lockedNoticeService.dismiss.mockResolvedValue({
        show: false,
        flaggedAt: '2026-10-03T00:00:00.000Z',
      });

      const response = await harness.client().put('/partners/locked-notice').set('Authorization', authHeader);

      expect(response.status).toBe(200);
      expect(harness.lockedNoticeService.dismiss).toHaveBeenCalled();
      expect(harness.partnerService.update).not.toHaveBeenCalled();
    });
  });

  describe('GET /partners', () => {
    it.each([
      { label: 'missing direction', query: {} },
      { label: 'unsupported direction value', query: { direction: 'invalid' } },
    ])('rejects $label with a validation error', async ({ query }) => {
      const response = await harness.client().get('/partners').query(query).set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([
          { path: ['direction'], message: expect.stringContaining('Invalid option: expected one of') },
        ]),
      );
    });
  });

  describe('partner UUID validation', () => {
    it('rejects non-UUID sharedWithId on POST /partners', async () => {
      const response = await harness
        .client()
        .post('/partners')
        .send({ sharedWithId: 'invalid' })
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['sharedWithId'], message: 'Invalid UUID' }]));
    });

    it('rejects non-UUID partner id on PUT /partners/:id', async () => {
      const response = await harness
        .client()
        .put('/partners/invalid')
        .send({ inTimeline: true })
        .set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('rejects non-UUID partner id on DELETE /partners/:id', async () => {
      const response = await harness.client().delete('/partners/invalid').set('Authorization', authHeader);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });
});
