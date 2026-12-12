import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  TidyAssetIdsDto,
  TidyCountDto,
  TidyDateQueryDto,
  TidyLanePageDto,
  TidyLaneParamDto,
  TidyLaneQueryDto,
  TidyRewindDecideDto,
  TidyRewindDto,
  TidySummaryDto,
} from 'src/dtos/tidy.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { TidyService } from 'src/services/tidy.service.js';

const history = () => new HistoryBuilder().added('v3.4.0').alpha('v3.4.0');

/**
 * FL-971, FL-975, FL-992 Tidy: the daily Rewind, cleanup queues and clutter lanes. Every list is the signed-in
 * account's own photos; nothing is deleted, only moved to trash (30 days) when the person asks.
 */
@ApiTags(ApiTag.MediaHealth)
@Controller('tidy')
export class TidyController {
  constructor(private service: TidyService) {}

  @Get('summary')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get Tidy',
    description:
      "Today's Rewind (photos taken on this date in earlier years, and what was decided), each cleanup queue with the space it could free, and the space Tidy has freed so far.",
    history: history(),
  })
  getTidySummary(@Auth() auth: AuthDto, @Query() { date }: TidyDateQueryDto): Promise<TidySummaryDto> {
    return this.service.getSummary(auth, date);
  }

  @Get('rewind')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get Rewind',
    description:
      'Your own photos taken on this day and month in earlier years, newest year first, with what you decided about each today. Never Locked, archived or hidden photos.',
    history: history(),
  })
  getTidyRewind(@Auth() auth: AuthDto, @Query() { date }: TidyDateQueryDto): Promise<TidyRewindDto> {
    return this.service.getRewind(auth, date);
  }

  @Post('rewind/decisions')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Decide in Rewind',
    description:
      'Keep, favourite or move to trash, applied at once; undo puts back what Rewind did to these photos today.',
    history: history(),
  })
  decideTidyRewind(@Auth() auth: AuthDto, @Body() dto: TidyRewindDecideDto): Promise<TidyCountDto> {
    return this.service.decideRewind(auth, dto);
  }

  @Get('lanes/:lane')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'List a Tidy pile',
    description:
      'Screenshots, receipts and documents, memes and downloads, blurry shots, large videos or similar bursts, with the space they hold. Never favourites, photos with stars, Locked photos or photos in an album.',
    history: history(),
  })
  getTidyLane(
    @Auth() auth: AuthDto,
    @Param() { lane }: TidyLaneParamDto,
    @Query() dto: TidyLaneQueryDto,
  ): Promise<TidyLanePageDto> {
    return this.service.getLane(auth, lane, dto);
  }

  @Post('trash')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetDelete })
  @Endpoint({
    summary: 'Move Tidy photos to trash',
    description: 'Moves photos to trash, where they stay 30 days; nothing is removed from a phone.',
    history: history(),
  })
  trashTidyAssets(@Auth() auth: AuthDto, @Body() { assetIds }: TidyAssetIdsDto): Promise<TidyCountDto> {
    return this.service.trash(auth, assetIds);
  }

  @Post('restore')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetDelete })
  @Endpoint({
    summary: 'Put back Tidy photos',
    description: 'Takes photos Tidy moved to trash out of the trash again.',
    history: history(),
  })
  restoreTidyAssets(@Auth() auth: AuthDto, @Body() { assetIds }: TidyAssetIdsDto): Promise<TidyCountDto> {
    return this.service.restore(auth, assetIds);
  }
}
