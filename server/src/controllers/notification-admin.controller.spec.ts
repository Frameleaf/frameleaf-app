import request from 'supertest';
import { NotificationAdminController } from 'src/controllers/notification-admin.controller.js';
import { NotificationAdminService } from 'src/services/notification-admin.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(NotificationAdminController.name, () => {
  let ctx: ControllerContext;
  const adminNotificationService = mockBaseService(NotificationAdminService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(NotificationAdminController, [
      { provide: NotificationAdminService, useValue: adminNotificationService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    adminNotificationService.resetAllMocks();
    ctx.reset();
  });

  describe('POST /admin/notifications', () => {
    it('forwards null readAt when creating a notification', async () => {
      await client().post('/admin/notifications').send({
        title: 'Test',
        userId: factory.uuid(),
        readAt: null,
      });

      expect(adminNotificationService.create).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ readAt: null }),
      );
    });
  });
});
