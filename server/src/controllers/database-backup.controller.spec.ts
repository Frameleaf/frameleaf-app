import { BadRequestException } from '@nestjs/common';
import request from 'supertest';
import { DatabaseBackupController } from 'src/controllers/database-backup.controller.js';
import { Permission } from 'src/enum.js';
import { BackupSequenceService } from 'src/services/backup-sequence.service.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { MaintenanceService } from 'src/services/maintenance.service.js';
import { errorDto } from 'test/medium/responses.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

describe(DatabaseBackupController.name, () => {
  let ctx: ControllerContext;
  const backupService = automock(DatabaseBackupService, { args: [{ setContext: () => {} }], strict: false });
  const maintenanceService = mockBaseService(MaintenanceService);
  const sequenceService = { getSchedule: vi.fn() };

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(DatabaseBackupController, [
      { provide: DatabaseBackupService, useValue: backupService },
      { provide: MaintenanceService, useValue: maintenanceService },
      { provide: BackupSequenceService, useValue: sequenceService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    backupService.resetAllMocks();
    maintenanceService.resetAllMocks();
    sequenceService.getSchedule.mockReset();
    ctx.reset();
  });

  describe('GET /admin/database-backups/schedule', () => {
    it('routes to the backup schedule handler instead of treating schedule as a filename', async () => {
      sequenceService.getSchedule.mockResolvedValue({ cronExpression: '0 2 * * *' });

      const res = await client().get('/admin/database-backups/schedule');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ cronExpression: '0 2 * * *' });
      expect(ctx.authenticate).toHaveBeenCalled();
      expect(backupService.downloadBackup).not.toHaveBeenCalled();
    });
  });

  describe('POST /admin/database-backups/start-restore', () => {
    it('bypasses authentication, enforces setup availability, and starts restore flow with client metadata', async () => {
      maintenanceService.startRestoreFlow.mockResolvedValue({ jwt: 'jwt' });

      const res = await client().post('/admin/database-backups/start-restore');

      expect(res.status).toBe(201);
      expect(ctx.authenticate).not.toHaveBeenCalled();
      expect(ctx.requireSetupAvailable).toHaveBeenCalled();
      expect(maintenanceService.startRestoreFlow).toHaveBeenCalledWith(
        expect.objectContaining({ ip: expect.any(String) }),
      );
    });

    it('rejects start-restore when setup is closed', async () => {
      ctx.requireSetupAvailable.mockRejectedValue(new BadRequestException('Admin setup is not available'));

      const res = await client().post('/admin/database-backups/start-restore');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.badRequest('Admin setup is not available'));
      expect(maintenanceService.startRestoreFlow).not.toHaveBeenCalled();
    });
  });

  describe('restore verification endpoints', () => {
    it('serves restore verification status with Maintenance admin permission ahead of filename route', async () => {
      backupService.getRestoreVerification.mockResolvedValue({
        metadataVerifiedAt: null,
        originalsVerifiedAt: null,
        verifiedBy: null,
        overdue: true,
        dueAt: null,
        drillReportId: null,
        intervalDays: 90,
      });

      const res = await client().get('/admin/database-backups/restore-verification');

      expect(res.status).toBe(200);
      expect(backupService.getRestoreVerification).toHaveBeenCalled();
      expect(backupService.downloadBackup).not.toHaveBeenCalled();
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ adminRoute: true, permission: Permission.Maintenance }),
        }),
      );
    });

    it('rejects empty verification records and forwards valid verification flags', async () => {
      const invalidRes = await client()
        .post('/admin/database-backups/restore-verification')
        .send({ metadata: false, originals: false });
      expect(invalidRes.status).toBe(400);

      await client().post('/admin/database-backups/restore-verification').send({ metadata: true, originals: true });
      expect(backupService.recordRestoreVerification).toHaveBeenCalledWith(undefined, {
        metadata: true,
        originals: true,
      });
    });
  });
});
