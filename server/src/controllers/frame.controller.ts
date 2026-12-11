import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { FrameFeedQueryDto, FrameFeedResponseDto } from 'src/dtos/frame.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { FrameService } from 'src/services/frame.service.js';

// ponytail: listed under Memories; a Frames tag would edit src/enum.ts, which the schema catalog pins
@ApiTags(ApiTag.Memories)
@Controller('frames')
export class FrameController {
  constructor(private service: FrameService) {}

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
}
