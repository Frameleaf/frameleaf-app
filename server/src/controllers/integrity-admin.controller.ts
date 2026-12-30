import { Controller, Delete, Get, HttpCode, HttpStatus, Next, Param, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { pipeline } from 'node:stream/promises';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  IntegrityCheckOneResponseDto,
  IntegrityCheckRunsResponseDto,
  IntegrityFindingAssetsDto,
  IntegrityFindingAssetsResponseDto,
  IntegrityGetReportDto,
  IntegrityOverviewResponseDto,
  IntegrityRemakeMissingResponseDto,
  IntegrityReportClearResponseDto,
  IntegrityReportResponseDto,
  IntegrityReportSummaryResponseDto,
  IntegrityReportTypeParamDto,
} from 'src/dtos/integrity.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { IntegrityService } from 'src/services/integrity.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto, UUIDv7ParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Maintenance)
@Controller('admin/integrity')
export class IntegrityAdminController {
  constructor(
    private readonly logger: LoggingRepository,
    private readonly integrityService: IntegrityService,
  ) {}

  // =========================================================================
  // Overview, Runs & Check Execution
  // =========================================================================

  @Get('summary')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get integrity report summary',
    description: 'Get a count of the items flagged in each integrity report',
    history: new HistoryBuilder().added('v3.0.0').alpha('v3.0.0'),
  })
  getIntegrityReportSummary(): Promise<IntegrityReportSummaryResponseDto> {
    return this.integrityService.getIntegrityReportSummary();
  }

  @Get('runs')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get integrity check runs',
    description: 'Get when each integrity check last completed a full run',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getIntegrityCheckRuns(): Promise<IntegrityCheckRunsResponseDto> {
    return this.integrityService.getIntegrityCheckRuns();
  }

  @Get('overview')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get the file checks overview',
    description:
      'One count per kind of problem across the file checks and the Library care scanner (a photo both report is counted once), the folders of originals that cannot be reached, the checks running now and the most recent checks.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getIntegrityOverview(): Promise<IntegrityOverviewResponseDto> {
    return this.integrityService.getIntegrityOverview();
  }

  @Get('assets')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get the photos behind missing or damaged findings',
    description:
      'The photos still in the library whose files are missing or damaged, from both checkers, at most 10,000: what "Restore from a backup" restores.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getIntegrityFindingAssets(@Query() query: IntegrityFindingAssetsDto): Promise<IntegrityFindingAssetsResponseDto> {
    return this.integrityService.getFindingAssetIds(query);
  }

  @Post('assets/:id/check')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Check one original file now',
    description:
      "Read one photo's original and compare it with its checksum, now, as the overnight damage check would. A damaged file is listed in Library care; a file that passes leaves the list.",
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  checkIntegrityOne(@Param() params: UUIDParamDto): Promise<IntegrityCheckOneResponseDto> {
    return this.integrityService.checkOne(params.id);
  }

  @Post('stop')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Stop the file checks',
    description:
      'Stop the file checks in progress and take waiting ones off the queue. Findings so far are kept; the damage check carries on from where it stopped at the next overnight run.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  stopIntegrityChecks(): Promise<IntegrityOverviewResponseDto> {
    return this.integrityService.stopIntegrityChecks();
  }

  // =========================================================================
  // Findings Reports, Exports & Disposition
  // =========================================================================

  @Get('report')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Get integrity report by type',
    description: 'Get all flagged items by integrity report type',
    history: new HistoryBuilder().added('v3.0.0').alpha('v3.0.0'),
  })
  getIntegrityReport(
    @Auth() auth: AuthDto,
    @Query() query: IntegrityGetReportDto,
  ): Promise<IntegrityReportResponseDto> {
    return this.integrityService.getIntegrityReport(query, auth);
  }

  @Get('report/:id/file')
  @FileResponse()
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download flagged file',
    description: 'Download the untracked/broken file if one exists',
    history: new HistoryBuilder().added('v3.0.0').alpha('v3.0.0'),
  })
  async getIntegrityReportFile(
    @Auth() auth: AuthDto,
    @Param() params: UUIDv7ParamDto,
    @Res() response: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    await sendFile(response, next, () => this.integrityService.getIntegrityReportFile(auth, params.id), this.logger);
  }

  @Delete('report/:id')
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Delete integrity report item',
    description: 'Delete a given report item and perform corresponding deletion (e.g. trash asset, delete file)',
    history: new HistoryBuilder().added('v3.0.0').alpha('v3.0.0'),
  })
  async deleteIntegrityReport(@Auth() auth: AuthDto, @Param() params: UUIDv7ParamDto): Promise<void> {
    await this.integrityService.deleteIntegrityReport(auth.user.id, params.id);
  }

  @Post('report/:id/dismiss')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Remove one finding from its list',
    description:
      'Forget one integrity finding without acting on it: no file is deleted and no photo is moved to the trash. The next check reports it again if the problem remains.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  async dismissIntegrityReport(@Param() params: UUIDv7ParamDto): Promise<void> {
    await this.integrityService.dismissIntegrityReport(params.id);
  }

  @Post('report/:type/clear')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Clear the list of one integrity check',
    description:
      'Empty the findings of one integrity check without acting on them: no file is deleted and no photo is moved to the trash. The next check reports what is still wrong.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  clearIntegrityReports(@Param() params: IntegrityReportTypeParamDto): Promise<IntegrityReportClearResponseDto> {
    return this.integrityService.clearIntegrityReports(params.type);
  }

  @Post('missing/remake')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Make missing previews and playback copies again',
    description:
      'Queue preview generation and video playback transcoding for missing derived files, skipping every photo whose original is missing or damaged and every folder that cannot be reached.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  remakeMissingDerivedFiles(): Promise<IntegrityRemakeMissingResponseDto> {
    return this.integrityService.remakeMissingDerivedFiles();
  }

  @Get('report/:type/csv')
  @FileResponse()
  @Authenticated({ permission: Permission.Maintenance, admin: true })
  @Endpoint({
    summary: 'Export integrity report by type as CSV',
    description: 'Get all integrity report entries for a given type as a CSV',
    history: new HistoryBuilder().added('v3.0.0').alpha('v3.0.0'),
  })
  async getIntegrityReportCsv(@Param() params: IntegrityReportTypeParamDto, @Res() response: Response): Promise<void> {
    const filename = encodeURIComponent(`${Date.now()}-${params.type}.csv`);
    response.header({
      'Content-Type': 'text/csv',
      'Cache-Control': 'private, no-cache, no-transform',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });

    await pipeline(this.integrityService.getIntegrityReportCsv(params.type), response);
  }
}
