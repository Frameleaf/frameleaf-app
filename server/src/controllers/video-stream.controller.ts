import { Controller, Delete, Get, Header, Headers, HttpCode, HttpStatus, Next, Param, Res } from '@nestjs/common';
import { ApiProduces, ApiTags } from '@nestjs/swagger';
import { ZodValidationException } from 'nestjs-zod';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { HLS_PLAYLIST_CONTENT_TYPE } from 'src/constants.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  HlsPlaylistHeaderDto,
  HlsSegmentHeaderDto,
  HlsSegmentParamDto,
  HlsSessionParamDto,
  HlsVariantParamDto,
} from 'src/dtos/streaming.dto.js';
import { ApiTag, Permission, RequestHeader, RouteKey } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { HlsService } from 'src/services/hls.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

const validateHeaders = <T>(parse: (input: T) => T, rawHeaders: T): T => {
  try {
    return parse(rawHeaders);
  } catch (error) {
    throw new ZodValidationException(error);
  }
};

@ApiTags(ApiTag.Assets)
@Controller(RouteKey.Asset)
export class VideoStreamController {
  constructor(
    private readonly logger: LoggingRepository,
    private readonly hlsService: HlsService,
  ) {}

  // ---------------------------------------------------------------------------
  // HLS Playlists
  // ---------------------------------------------------------------------------

  @Get(':id/video/stream/main.m3u8')
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  @Header('Cache-Control', 'no-cache')
  @Header('Content-Type', HLS_PLAYLIST_CONTENT_TYPE)
  @ApiProduces(HLS_PLAYLIST_CONTENT_TYPE)
  @Endpoint({
    summary: 'Get HLS main playlist',
    description: 'Returns an HLS main playlist with all available variants for the asset.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getMainPlaylist(@Auth() auth: AuthDto, @Param() params: UUIDParamDto) {
    return this.hlsService.getMainPlaylist(auth, params.id);
  }

  @Get(':id/video/stream/:sessionId/:variantIndex/playlist.m3u8')
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  @Header('Cache-Control', 'no-cache')
  @Header('Content-Type', HLS_PLAYLIST_CONTENT_TYPE)
  @ApiProduces(HLS_PLAYLIST_CONTENT_TYPE)
  @Endpoint({
    summary: 'Get HLS media playlist',
    description: 'Returns an HLS media playlist for one variant of the streaming session.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getMediaPlaylist(
    @Auth() auth: AuthDto,
    @Param() params: HlsVariantParamDto,
    @Headers() headers: HlsPlaylistHeaderDto,
  ) {
    const parsedHeaders = validateHeaders((input) => HlsPlaylistHeaderDto.create(input), headers);
    return this.hlsService.getMediaPlaylist(
      auth,
      params.id,
      params.sessionId,
      params.variantIndex,
      parsedHeaders[RequestHeader.HlsPosition],
    );
  }

  // ---------------------------------------------------------------------------
  // HLS Media Segments & Session Teardown
  // ---------------------------------------------------------------------------

  @Get(':id/video/stream/:sessionId/:variantIndex/:filename')
  @FileResponse()
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  @Endpoint({
    summary: 'Get HLS segment or init file',
    description: 'Streams an HLS init segment (init.mp4) or media segment (seg_N.m4s).',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  async getSegment(
    @Auth() auth: AuthDto,
    @Param() params: HlsSegmentParamDto,
    @Headers() headers: HlsSegmentHeaderDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    const parsedHeaders = validateHeaders((input) => HlsSegmentHeaderDto.create(input), headers);
    await sendFile(
      res,
      next,
      () =>
        this.hlsService.getSegment(
          auth,
          params.id,
          params.sessionId,
          params.variantIndex,
          params.filename,
          parsedHeaders[RequestHeader.HlsInitSegment],
        ),
      this.logger,
    );
  }

  @Delete(':id/video/stream/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.AssetView, sharedLink: true })
  @Endpoint({
    summary: 'End HLS streaming session',
    description: 'Releases server resources for the streaming session.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  async endSession(@Auth() auth: AuthDto, @Param() params: HlsSessionParamDto): Promise<void> {
    await this.hlsService.endSession(auth, params.id, params.sessionId);
  }
}
