import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Next,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiHeader, ApiTags } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  FrameDeviceDto,
  FrameDeviceUpdateDto,
  FrameFeedQueryDto,
  FrameFeedResponseDto,
  FrameImageQueryDto,
  FramePairClaimDto,
  FramePairPollDto,
  FramePairPollResponseDto,
  FramePairStartResponseDto,
} from 'src/dtos/frame.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { requestVia } from 'src/middleware/frameleaf-via.middleware.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FrameService } from 'src/services/frame.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

const FRAME_TOKEN_HEADER = 'x-frameleaf-frame-token';
const FrameToken = () => ApiHeader({ name: FRAME_TOKEN_HEADER, required: true, description: 'The frame token' });

// ponytail: listed under Memories; a Frames tag would edit src/enum.ts, which the schema catalog pins
@ApiTags(ApiTag.Memories)
@Controller('frames')
export class FrameController {
  constructor(
    private service: FrameService,
    private logger: LoggingRepository,
  ) {}

  @Get('feed')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Read the frame feed',
    description:
      'A page of up to 50 photos picked for a photo frame, best first: Best Photos score, named people, recent photos, memories and anniversaries. Of a ten-minute burst a page keeps the best photo, and photos of one day are spread out. Of a stack only the top photo shows. Videos, screenshots, documents, archived, trashed, sensitive and Locked items never show, nor items your Locked rules hide. The feed starts over when it runs out.',
    history: new HistoryBuilder().added('v3'),
  })
  getFrameFeed(@Auth() auth: AuthDto, @Query() dto: FrameFeedQueryDto): Promise<FrameFeedResponseDto> {
    return this.service.getFeed(auth, dto);
  }

  @Post('pair/claim')
  @Authenticated({ permission: false })
  @RateLimited(RATE_LIMITS.framePair)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Pair a frame with its code',
    description:
      'Signed in with a session (never a key). Enter the eight-character code a frame shows, name the frame and choose what it shows. A code works once and for ten minutes.',
    history: new HistoryBuilder().added('v3'),
  })
  claimFramePairing(@Auth() auth: AuthDto, @Body() dto: FramePairClaimDto): Promise<FrameDeviceDto> {
    return this.service.claimPairing(auth, dto);
  }

  @Get('devices')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List paired frames',
    description: 'Your paired frames, oldest first, with what each shows and when it last asked for photos.',
    history: new HistoryBuilder().added('v3'),
  })
  getFrameDevices(@Auth() auth: AuthDto): Promise<FrameDeviceDto[]> {
    return this.service.getDevices(auth);
  }

  @Patch('devices/:id')
  @Authenticated({ permission: false })
  @Endpoint({
    summary: 'Rename a frame or change what it shows',
    description: 'Signed in with a session (never a key).',
    history: new HistoryBuilder().added('v3'),
  })
  updateFrameDevice(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: FrameDeviceUpdateDto,
  ): Promise<FrameDeviceDto> {
    return this.service.updateDevice(auth, id, dto);
  }

  @Delete('devices/:id')
  @Authenticated({ permission: false })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Remove a frame',
    description:
      'Signed in with a session (never a key). The frame stops getting photos with its next request and has to be paired again.',
    history: new HistoryBuilder().added('v3'),
  })
  revokeFrameDevice(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.revokeDevice(auth, id);
  }

  @Post('v1/pair/start')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.framePair)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Start pairing a frame',
    description:
      'Public, for the frame itself. Returns an eight-character code to show on the frame and a poll id to keep. The owner types the code into Frameleaf within ten minutes.',
    history: new HistoryBuilder().added('v3'),
  })
  startFramePairing(): Promise<FramePairStartResponseDto> {
    return this.service.startPairing();
  }

  @Post('v1/pair/poll')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameRead)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Ask whether a frame was paired',
    description:
      'Public, for the frame itself: ask every few seconds. Once the owner entered the code the answer carries the frame token, one time only; keep it and send it as `x-frameleaf-frame-token`. 404 when the pairing ran out.',
    history: new HistoryBuilder().added('v3'),
  })
  pollFramePairing(@Body() dto: FramePairPollDto): Promise<FramePairPollResponseDto> {
    return this.service.pollPairing(dto.pollId);
  }

  @Get('v1/feed')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameRead)
  @FrameToken()
  @Endpoint({
    summary: 'Read a paired frame’s feed',
    description:
      'For the frame itself, with its token in `x-frameleaf-frame-token`. A page of up to 50 photos from what the owner chose for this frame, picked as the frame feed is; `sources` is ignored. Fetch each photo from `frames/v1/assets/{id}/image`. 401 once the owner removed the frame. Through Frameleaf’s relay a frame is served only when the server’s plan includes the relay.',
    history: new HistoryBuilder().added('v3'),
  })
  getPairedFrameFeed(
    @Headers(FRAME_TOKEN_HEADER) token: string | undefined,
    @Req() req: Request,
    @Query() dto: FrameFeedQueryDto,
  ): Promise<FrameFeedResponseDto> {
    return this.service.getDeviceFeed(token, requestVia(req), dto.cursor);
  }

  @Get('v1/assets/:id/image')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameRead)
  @FrameToken()
  @FileResponse()
  @Endpoint({
    summary: 'Read a photo of a paired frame’s feed',
    description:
      'For the frame itself, with its token in `x-frameleaf-frame-token`. The preview (screen size) or thumbnail of a photo this frame may show; any other photo is 404. Never the original file.',
    history: new HistoryBuilder().added('v3'),
  })
  async getPairedFrameImage(
    @Headers(FRAME_TOKEN_HEADER) token: string | undefined,
    @Req() req: Request,
    @Param() { id }: UUIDParamDto,
    @Query() dto: FrameImageQueryDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    await sendFile(res, next, () => this.service.getDeviceImage(token, requestVia(req), id, dto.size), this.logger);
  }
}
