import request from 'supertest';
import { NotificationController } from 'src/controllers/notification.controller.js';
import { NotificationService } from 'src/services/notification.service.js';
import { errorDto } from 'test/medium/responses.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

const deterministicNotificationId = '26dfe682-8885-5051-b518-176a1140f1b7';

describe(NotificationController.name, () => {
  let ctx: ControllerContext;
  const notificationService = mockBaseService(NotificationService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(NotificationController, [
      { provide: NotificationService, useValue: notificationService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    notificationService.resetAllMocks();
    ctx.reset();
  });

  describe('GET /notifications', () => {
    it('rejects an unrecognized notification level filter', async () => {
      const res = await client().get('/notifications').query({ level: 'invalid' }).set('Authorization', 'Bearer token');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorDto.validationError([
          { path: ['level'], message: expect.stringContaining('Invalid option: expected one of') },
        ]),
      );
    });
  });

  describe('PUT /notifications', () => {
    it.each([
      {
        label: 'non-array ids value',
        payload: { ids: true },
        expected: [{ path: ['ids'], message: 'Invalid input: expected array, received boolean' }],
      },
      {
        label: 'non-string element inside ids array',
        payload: { ids: [true] },
        expected: [{ path: ['ids', 0], message: 'Invalid input: expected string, received boolean' }],
      },
    ])('rejects bulk update with $label', async ({ payload, expected }) => {
      const res = await client().put('/notifications').send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError(expected));
    });

    it('forwards random v4 UUIDs to updateAll', async () => {
      const id = factory.uuid();

      await client()
        .put('/notifications')
        .send({ ids: [id] });

      expect(notificationService.updateAll).toHaveBeenCalledWith(undefined, expect.objectContaining({ ids: [id] }));
    });

    it('accepts deterministic v5 notification UUIDs on bulk update', async () => {
      const res = await client()
        .put('/notifications')
        .send({ ids: [deterministicNotificationId] });

      expect(res.status).toBe(204);
      expect(notificationService.updateAll).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ ids: [deterministicNotificationId] }),
      );
    });
  });

  describe('DELETE /notifications and DELETE /notifications/:id', () => {
    it('accepts deterministic v5 UUIDs on bulk delete', async () => {
      const res = await client()
        .delete('/notifications')
        .send({ ids: [deterministicNotificationId] });

      expect(res.status).toBe(204);
      expect(notificationService.deleteAll).toHaveBeenCalledWith(undefined, { ids: [deterministicNotificationId] });
    });

    it('accepts deterministic v5 UUIDs on single delete', async () => {
      const res = await client().delete(`/notifications/${deterministicNotificationId}`);

      expect(res.status).toBe(204);
      expect(notificationService.delete).toHaveBeenCalledWith(undefined, deterministicNotificationId);
    });
  });

  describe('GET and PUT /notifications/:id', () => {
    it('rejects a non-UUID id on GET /notifications/:id', async () => {
      const res = await client().get('/notifications/bad-id');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it.each([
      { label: 'random v4 UUID', id: factory.uuid() },
      { label: 'deterministic v5 UUID', id: deterministicNotificationId },
    ])('forwards null readAt on PUT /notifications/:id for $label', async ({ id }) => {
      await client().put(`/notifications/${id}`).send({ readAt: null });

      expect(notificationService.update).toHaveBeenCalledWith(undefined, id, expect.objectContaining({ readAt: null }));
    });
  });
});
