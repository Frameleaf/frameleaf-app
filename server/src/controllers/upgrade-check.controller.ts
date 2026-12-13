import { Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { UpgradeCheckResponseDto } from 'src/dtos/upgrade-check.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { UpgradeCheckService } from 'src/services/upgrade-check.service.js';

@ApiTags(ApiTag.Attention)
@Controller('admin/upgrade-check')
export class UpgradeCheckController {
  constructor(private service: UpgradeCheckService) {}

  // FL-954: read by the Overview and by Frameleaf Manager after an update.
  @Get()
  @Authenticated({ permission: Permission.ServerStatistics, admin: true })
  @Endpoint({
    summary: 'Get the library check after the last upgrade',
    description:
      'After each upgrade the server compares the library with how it was just before: how many photos and videos there are, when the newest was added, the folders they are in and whether each drive is mounted. This returns the latest comparison: everything where it was, or each difference found.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getUpgradeCheck(): Promise<UpgradeCheckResponseDto> {
    return this.service.getUpgradeCheck();
  }

  // FL-2032: "Check again" on the report, once a drive is plugged back in.
  @Post()
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.ServerStatistics, admin: true })
  @Endpoint({
    operationId: 'repeatUpgradeCheck',
    summary: 'Repeat the library check after the last upgrade',
    description:
      'Counts the library again and compares it with how it was just before the last upgrade. It changes no photo and no setting.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  repeatUpgradeCheck(): Promise<UpgradeCheckResponseDto> {
    return this.service.checkAgain();
  }
}
