import { ForbiddenException } from '@nestjs/common';
import request from 'supertest';
import { MaintenanceController } from 'src/controllers/maintenance.controller.js';
import { MaintenanceAction } from 'src/enum.js';
import { MaintenanceService } from 'src/services/maintenance.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(MaintenanceController.name, () => {
  let ctx: ControllerContext;
  const maintenanceService = mockBaseService(MaintenanceService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(MaintenanceController, [{ provide: MaintenanceService, useValue: maintenanceService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    maintenanceService.resetAllMocks();
    ctx.reset();
  });

  describe('POST /admin/maintenance', () => {
    it('requires restoreBackupFilename when action is restore_database', async () => {
      const res = await client().post('/admin/maintenance').send({ action: MaintenanceAction.RestoreDatabase });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorDto.validationError([
          { path: ['restoreBackupFilename'], message: 'Backup filename is required when action is restore_database' },
        ]),
      );
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it.each(['start', 'select_database_restore'] as const)(
      'requires recent confirmation before starting %s action',
      async (action) => {
        ctx.authenticate.mockResolvedValue(AuthFactory.create());
        const requireConfirmed = ctx.getAuthService().requireConfirmedRecently as unknown as {
          mockRejectedValueOnce: (err: Error) => void;
        };
        requireConfirmed.mockRejectedValueOnce(new ForbiddenException('confirmation_required'));

        const res = await client().post('/admin/maintenance').send({ action });

        expect(res.status).toBe(403);
        expect(maintenanceService.startMaintenance).not.toHaveBeenCalled();
      },
    );

    it('verifies recent confirmation and strips confirmation credentials before forwarding restore payload', async () => {
      ctx.authenticate.mockResolvedValue(AuthFactory.create());
      maintenanceService.startMaintenance.mockResolvedValue({ jwt: 'maintenance-token' } as never);
      const confirmation = { password: 'secret-password', code: '123456' };

      const res = await client().post('/admin/maintenance').send({
        action: MaintenanceAction.RestoreDatabase,
        restoreBackupFilename: 'backup.sql.gz',
        confirmation,
      });

      expect(res.status).toBeLessThan(300);
      expect(ctx.getAuthService().requireConfirmedRecently).toHaveBeenCalledWith(
        expect.anything(),
        confirmation,
        expect.anything(),
      );
      const [forwardedPayload] = maintenanceService.startMaintenance.mock.calls[0];
      expect(forwardedPayload).not.toHaveProperty('confirmation');
      expect(forwardedPayload).toMatchObject({ restoreBackupFilename: 'backup.sql.gz' });
    });
  });
});
