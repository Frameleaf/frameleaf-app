import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  BackupRestoreVerificationRecordDto,
  BackupRestoreVerificationResponseDto,
  BackupScheduleResponseDto,
  DatabaseBackupDeleteDto,
  DatabaseBackupListResponseDto,
  DatabaseBackupUploadDto,
} from 'src/dtos/database-backup.dto.js';
import { ApiTag, AuthCookie, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, GetLoginDetails, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { BackupSequenceService } from 'src/services/backup-sequence.service.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { MaintenanceService } from 'src/services/maintenance.service.js';
import { sendFile } from 'src/utils/file.js';
import { respondWithCookie } from 'src/utils/response.js';
import { FilenameParamDto } from 'src/validation.js';

@ApiTags(ApiTag.DatabaseBackups)
@Controller('admin/database-backups')
export class DatabaseBackupController {
  constructor(
    private readonly logger: LoggingRepository,
    private readonly backupService: DatabaseBackupService,
    private readonly sequenceService: BackupSequenceService,
    private readonly maintenanceService: MaintenanceService,
  ) {}

  // =========================================================================
  // Backup Listing, Schedule & Restore Verification
  // =========================================================================

  @Get()
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'List database backups',
    description: 'Get the list of the successful and failed backups',
    history: new HistoryBuilder().added('v2.5.0').alpha('v2.5.0'),
  })
  listDatabaseBackups(): Promise<DatabaseBackupListResponseDto> {
    return this.backupService.listBackups();
  }

  /** Static schedule route declared ahead of `:filename` to prevent route shadowing. */
  @Get('schedule')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get the backup schedule',
    description: 'The schedule backups start on, the places a run visits one after another, and the run in progress',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getBackupSchedule(): Promise<BackupScheduleResponseDto> {
    return this.sequenceService.getSchedule();
  }

  /** Static verification route declared ahead of `:filename` to prevent route shadowing. */
  @Get('restore-verification')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get backup restore verification',
    description: 'When restoring the database and the original files was last proved, and whether a test is due',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getBackupRestoreVerification(): Promise<BackupRestoreVerificationResponseDto> {
    return this.backupService.getRestoreVerification();
  }

  @Post('restore-verification')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Record a backup restore test',
    description: 'Records that restoring the database, the original files or both was proved just now',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  recordBackupRestoreVerification(
    @Auth() auth: AuthDto,
    @Body() payload: BackupRestoreVerificationRecordDto,
  ): Promise<BackupRestoreVerificationResponseDto> {
    return this.backupService.recordRestoreVerification(auth, payload);
  }

  // =========================================================================
  // Backup File Transfer, Deletion & Restore Bootstrap
  // =========================================================================

  @Get(':filename')
  @FileResponse()
  @Authenticated({ permission: Permission.BackupDownload, admin: true })
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download database backup',
    description: 'Downloads the database backup file',
    history: new HistoryBuilder().added('v2.5.0').alpha('v2.5.0'),
  })
  async downloadDatabaseBackup(
    @Param() params: FilenameParamDto,
    @Res() response: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    await sendFile(response, next, () => this.backupService.downloadBackup(params.filename), this.logger);
  }

  @Post('upload')
  @Authenticated({ permission: Permission.BackupUpload, admin: true })
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ description: 'Backup Upload', type: DatabaseBackupUploadDto })
  @Endpoint({
    summary: 'Upload database backup',
    description: 'Uploads .sql/.sql.gz file to restore backup from',
    history: new HistoryBuilder().added('v2.5.0').alpha('v2.5.0'),
  })
  uploadDatabaseBackup(@UploadedFile() file: Express.Multer.File): Promise<void> {
    return this.backupService.uploadBackup(file);
  }

  @Delete()
  @Authenticated({ permission: Permission.BackupDelete, admin: true })
  @Endpoint({
    summary: 'Delete database backup',
    description: 'Delete a backup by its filename',
    history: new HistoryBuilder().added('v2.5.0').alpha('v2.5.0'),
  })
  deleteDatabaseBackup(@Body() payload: DatabaseBackupDeleteDto): Promise<void> {
    return this.backupService.deleteBackup(payload.backups);
  }

  @Post('start-restore')
  @RateLimited(RATE_LIMITS.frameleafSetup)
  @Authenticated({ public: true, setup: true })
  @Endpoint({
    summary: 'Start database backup restore flow',
    description: 'Put Frameleaf into maintenance mode to restore a backup (Frameleaf must not be configured)',
    history: new HistoryBuilder().added('v2.5.0').alpha('v2.5.0'),
  })
  async startDatabaseRestoreFlow(
    @GetLoginDetails() loginDetails: LoginDetails,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const { jwt } = await this.maintenanceService.startRestoreFlow({
      ip: loginDetails.clientIp,
      via: loginDetails.via ?? null,
    });

    return respondWithCookie(response, undefined, {
      isSecure: loginDetails.isSecure,
      values: [{ key: AuthCookie.MaintenanceToken, value: jwt }],
    });
  }
}
