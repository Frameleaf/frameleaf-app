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
  Put,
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
  FramePairOfferResponseDto,
  FramePairOfferStatusDto,
  FramePairPollDto,
  FramePairPollResponseDto,
  FramePairRedeemDto,
  FramePairRedeemResponseDto,
  FramePairStartDto,
  FramePairStartResponseDto,
  FrameSettingsDto,
  FrameSettingsLookDto,
} from 'src/dtos/frame.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { requestVia } from 'src/middleware/frameleaf-via.middleware.js';
import { RATE_LIMITS, RateLimited } from 'src/middleware/rate-limit.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService } from 'src/services/auth.service.js';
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
    private authService: AuthService,
    private logger: LoggingRepository,
  ) {}

  @Get('feed')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Read the frame feed',
    description:
      'A page of up to 50 photos picked for a photo frame, best first: Best Photos score, named people, recent photos, memories and anniversaries. Of a ten-minute burst a page keeps the best photo, and photos of one day are spread out. Of a stack only the top photo shows. Videos, screenshots, documents, archived, trashed, sensitive and Locked items never show, nor items your Locked rules hide. The feed starts over when it runs out. Without `sources` it shows the household mix from frame settings, and their “Also left out” switches always apply.',
    history: new HistoryBuilder().added('v3'),
  })
  getFrameFeed(@Auth() auth: AuthDto, @Query() dto: FrameFeedQueryDto): Promise<FrameFeedResponseDto> {
    return this.service.getFeed(auth, dto);
  }

  @Get('settings')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Read the household’s frame settings',
    description:
      'What every frame of the household shows, what it leaves out and how it looks. Anyone signed in can read them.',
    history: new HistoryBuilder().added('v3'),
  })
  getFrameSettings(): Promise<FrameSettingsDto> {
    return this.service.getSettings();
  }

  @Put('settings')
  @Authenticated({ permission: false })
  @Endpoint({
    summary: 'Change the household’s frame settings',
    description:
      'Signed in with a session (never a key). Administrators and adults only: child and guest accounts get 403. Albums and people must be ones you can open.',
    history: new HistoryBuilder().added('v3'),
  })
  updateFrameSettings(@Auth() auth: AuthDto, @Body() dto: FrameSettingsDto): Promise<FrameSettingsDto> {
    return this.service.updateSettings(auth, dto);
  }

  @Post('pair/claim')
  @Authenticated({ permission: false })
  @RateLimited(RATE_LIMITS.framePair)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Pair a frame with its code',
    description:
      'Signed in with a session (never a key), as an administrator or an adult: child and guest accounts get 403. Enter the six-character code a frame shows, and optionally a name and what it shows (left out: the household mix). A code works once and for ten minutes. A household pairs up to 10 frames; past that, 409 with the code `frame_limit`.',
    history: new HistoryBuilder().added('v3'),
  })
  claimFramePairing(@Auth() auth: AuthDto, @Body() dto: FramePairClaimDto): Promise<FrameDeviceDto> {
    return this.service.claimPairing(auth, dto);
  }

  @Post('pair/offer')
  @Authenticated({ permission: false })
  @RateLimited(RATE_LIMITS.framePair)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Make a code for a frame to enter',
    description:
      'Signed in with a session (never a key), as an administrator or an adult. A six-character code to type, or scan, on the frame; it works once and for ten minutes. Poll `frames/pair/offer/{offerId}` to learn when the frame entered it. 409 `frame_limit` when the household has 10 frames.',
    history: new HistoryBuilder().added('v3'),
  })
  createFramePairOffer(@Auth() auth: AuthDto): Promise<FramePairOfferResponseDto> {
    return this.service.createOffer(auth);
  }

  @Get('pair/offer/:id')
  @Authenticated({ permission: false })
  @RateLimited(RATE_LIMITS.frameRead)
  @Endpoint({
    summary: 'Ask whether a frame entered the code',
    description:
      'Signed in with the session that made the code. `pending` until the frame entered it, then `paired` with the frame; `expired` once it ran out.',
    history: new HistoryBuilder().added('v3'),
  })
  getFramePairOffer(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<FramePairOfferStatusDto> {
    return this.service.getOffer(auth, id);
  }

  @Get('devices')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List paired frames',
    description:
      'The household’s paired frames, oldest first: name, what kind of device, who paired it and when, and when it last asked for photos.',
    history: new HistoryBuilder().added('v3'),
  })
  getFrameDevices(): Promise<FrameDeviceDto[]> {
    return this.service.getDevices();
  }

  @Patch('devices/:id')
  @Authenticated({ permission: false })
  @Endpoint({
    summary: 'Rename a frame or change what it shows',
    description:
      'Signed in with a session (never a key), as an administrator or an adult; any of them can change any frame. A name has at most 40 characters; `sources: null` returns the frame to the household mix.',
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
      'Signed in with a session (never a key), as an administrator or an adult; any of them can remove any frame. The frame’s next request gets 410 with the code `frame_removed`, and it has to be paired again.',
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
      'Public, for the frame itself, which may say what it is (`kind`). Returns a six-character code to show on the frame and a poll id to keep. An adult types the code into Settings within ten minutes.',
    history: new HistoryBuilder().added('v3'),
  })
  startFramePairing(@Body() dto: FramePairStartDto): Promise<FramePairStartResponseDto> {
    return this.service.startPairing(dto);
  }

  @Post('v1/pair/redeem')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.framePair)
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Pair a frame with a code from Settings',
    description:
      'Public, for the frame itself: the code Settings shows, typed or scanned, what the frame is (`kind`) and optionally a name. Returns the frame token; send it as `x-frameleaf-frame-token`. 400 when the code is wrong, used or out of time; 409 `frame_limit` when the household has 10 frames.',
    history: new HistoryBuilder().added('v3'),
  })
  redeemFramePairCode(@Body() dto: FramePairRedeemDto): Promise<FramePairRedeemResponseDto> {
    return this.service.redeemCode(dto);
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
      'For the frame itself, with its token in `x-frameleaf-frame-token`. A page of up to 50 photos from the library of whoever paired it, from what this frame shows or else the household mix (Highlights and Memories), picked as the frame feed is; `sources` is ignored. Each item says why it was chosen (`reason`). Fetch each photo from `frames/v1/assets/{id}/image`. 410 with the code `frame_removed` once the frame was removed; 401 for a token that never paired. Through Frameleaf’s relay a frame is served only when the server’s plan includes the relay.',
    history: new HistoryBuilder().added('v3'),
  })
  getPairedFrameFeed(
    @Headers(FRAME_TOKEN_HEADER) token: string | undefined,
    @Req() req: Request,
    @Query() dto: FrameFeedQueryDto,
  ): Promise<FrameFeedResponseDto> {
    return this.service.getDeviceFeed(token, requestVia(req), dto.cursor);
  }

  @Get('v1/look')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameRead)
  @FrameToken()
  @Endpoint({
    summary: 'Read how a paired frame should look',
    description:
      'For the frame itself, with its token in `x-frameleaf-frame-token`: the household’s pace, clock, captions, night hours and motion. Answers 401, 403 and 410 as the feed does.',
    history: new HistoryBuilder().added('v3'),
  })
  getPairedFrameLook(
    @Headers(FRAME_TOKEN_HEADER) token: string | undefined,
    @Req() req: Request,
  ): Promise<FrameSettingsLookDto> {
    return this.service.getDeviceLook(token, requestVia(req));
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
    // before sendFile, which answers 404 for anything thrown in it: the frame needs the 401, 403 or 410 itself
    const file = await this.service.getDeviceImage(token, requestVia(req), id, dto.size);
    await sendFile(res, next, () => file, this.logger);
  }

  @Get('assets/:id/depth')
  @Authenticated({ public: true })
  @RateLimited(RATE_LIMITS.frameRead)
  @ApiHeader({
    name: FRAME_TOKEN_HEADER,
    required: false,
    description: 'The frame token (when called by a paired frame instead of an owner session)',
  })
  @FileResponse('image/png')
  @Endpoint({
    summary: 'Read a frame photo depth map',
    description:
      'Returns the 8-bit 256-px-long-edge PNG depth map for a photo in a frame feed, served to the owner session or a paired frame token whose feed includes the photo. Locked items never have a depth map.',
    history: new HistoryBuilder().added('v3'),
  })
  async getFrameAssetDepth(
    @Headers(FRAME_TOKEN_HEADER) token: string | undefined,
    @Req() req: Request,
    @Param() { id }: UUIDParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    const via = requestVia(req);
    const file = token
      ? await this.service.getDeviceDepthMap(token, via, id)
      : await this.service.getOwnerDepthMap(
          await this.authService.authenticate({
            headers: req.headers,
            queryParams: req.query as Record<string, string>,
            metadata: {
              adminRoute: false,
              sharedLinkRoute: false,
              permission: Permission.AssetRead,
              uri: req.path,
              method: req.method,
              via,
            },
          }),
          id,
        );
    await sendFile(res, next, () => file, this.logger);
  }
}
