import {
  Controller,
  Get,
  HttpCode,
  Next,
  Param,
  ParseFilePipe,
  Put,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AssetCompanionFileResponseDto, AssetCompanionParamDto } from 'src/dtos/asset-companion.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetCompanionService } from 'src/services/asset-companion.service.js';
import { MAX_ADJUSTMENT_DATA_BYTES } from 'src/utils/asset-companion.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Assets)
@Controller('assets')
export class AssetCompanionController {
  constructor(
    private service: AssetCompanionService,
    private logger: LoggingRepository,
  ) {}

  @Get(':id/companions')
  @Authenticated({ permission: Permission.AssetDownload })
  @Endpoint({
    summary: 'List the iPhone edit companions of an asset',
    description: 'The Photos adjustment data and unedited original kept with an iPhone photo. Owner only.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  getAssetCompanions(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<AssetCompanionFileResponseDto[]> {
    return this.service.getAll(auth, id);
  }

  @Put(':id/companions')
  @Authenticated({ permission: Permission.AssetUpload })
  @HttpCode(204)
  @UseInterceptors(FileInterceptor('adjustmentData', { limits: { files: 1, fileSize: MAX_ADJUSTMENT_DATA_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['adjustmentData'],
      properties: {
        adjustmentData: { type: 'string', format: 'binary', description: 'Photos adjustment data (AAE), at most 1 MB' },
      },
    },
  })
  @Endpoint({
    summary: 'Keep Photos adjustment data with an asset',
    description:
      'The AAE file copied off an iPhone or a Mac beside a photo already uploaded. Kept for the owner only, never read; ' +
      'one the asset already has is kept. Not for a Locked asset.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  attachAssetCompanions(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @UploadedFile(new ParseFilePipe()) file: Express.Multer.File,
  ): Promise<void> {
    return this.service.attachAdjustment(auth, id, file.buffer);
  }

  @Get(':id/companions/:kind')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetDownload })
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download an iPhone edit companion of an asset',
    description: 'Owner only.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  async downloadAssetCompanion(
    @Auth() auth: AuthDto,
    @Param() { id, kind }: AssetCompanionParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(res, next, () => this.service.download(auth, id, kind), this.logger);
  }
}
