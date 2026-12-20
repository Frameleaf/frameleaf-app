import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res, StreamableFile } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { DownloadArchiveDto, DownloadInfoDto, DownloadResponseDto } from 'src/dtos/download.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, GetLoginDetails, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { DownloadService } from 'src/services/download.service.js';
import { asStreamableFile } from 'src/utils/file.js';
import { sessionTokenOf } from 'src/utils/shared-link-activity.js';

@ApiTags(ApiTag.Download)
@Controller('download')
export class DownloadController {
  constructor(private readonly downloadService: DownloadService) {}

  // =========================================================================
  // Download Planning & Archive Streaming
  // =========================================================================

  @Post('info')
  @Authenticated({ permission: Permission.AssetDownload, sharedLink: true })
  @Endpoint({
    summary: 'Retrieve download information',
    description:
      'Retrieve information about how to request a download for the specified assets or album. The response includes groups of assets that can be downloaded together.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getDownloadInfo(@Auth() auth: AuthDto, @Body() payload: DownloadInfoDto): Promise<DownloadResponseDto> {
    return this.downloadService.getDownloadInfo(auth, payload);
  }

  @Post('archive')
  @Authenticated({ permission: Permission.AssetDownload, sharedLink: true })
  @OriginalTransfer()
  @FileResponse()
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Download asset archive',
    description:
      'Download a ZIP archive containing the specified assets. The assets must have been previously requested via the "getDownloadInfo" endpoint.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async downloadArchive(
    @Auth() auth: AuthDto,
    @Body() payload: DownloadArchiveDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @GetLoginDetails() loginDetails: LoginDetails,
  ): Promise<StreamableFile> {
    const archive = await this.downloadService.downloadArchive(auth, payload, {
      address: loginDetails.securityClientIp || loginDetails.clientIp || undefined,
      sessionToken: sessionTokenOf(request),
    });

    const cancelOnDisconnect = () => {
      if (!archive.stream.readableEnded) {
        archive.stream.destroy();
      }
    };

    response.once('close', cancelOnDisconnect);
    if (response.destroyed || response.writableEnded) {
      cancelOnDisconnect();
    }

    return asStreamableFile(archive);
  }
}
