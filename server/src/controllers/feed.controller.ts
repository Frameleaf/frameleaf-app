import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  AssetReactionContextDto,
  AssetReactionQueryDto,
  AssetReactionUpsertDto,
  AssetReactionsResponseDto,
  FeedPageResponseDto,
  FeedSearchDto,
  FeedSeenDto,
  FeedUnseenCountResponseDto,
} from 'src/dtos/feed.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { FeedService } from 'src/services/feed.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Feed)
@Controller('feed')
export class FeedController {
  constructor(private service: FeedService) {}

  @Get()
  @Authenticated({ permission: Permission.ActivityRead })
  @Endpoint({
    summary: 'Read the family feed',
    description:
      'What other people did that you can see, newest first: new items in shared albums and spaces, partner arrivals, comments, likes and reactions. Your own actions are left out. Items are paged by a cursor, so new activity never shifts later pages. `kind` is an open set: skip kinds you do not know.',
    history: new HistoryBuilder().added('v3'),
  })
  getFeed(@Auth() auth: AuthDto, @Query() dto: FeedSearchDto): Promise<FeedPageResponseDto> {
    return this.service.getFeed(auth, dto);
  }

  @Get('unseen-count')
  @Authenticated({ permission: Permission.ActivityRead })
  @Endpoint({
    summary: 'Count unseen feed items',
    description: 'How many feed items are newer than your last seen mark, at most 100, for a badge.',
    history: new HistoryBuilder().added('v3'),
  })
  getFeedUnseenCount(@Auth() auth: AuthDto): Promise<FeedUnseenCountResponseDto> {
    return this.service.getUnseenCount(auth);
  }

  @Post('seen')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.ActivityRead })
  @Endpoint({
    summary: 'Mark the family feed as seen',
    description: 'Moves your seen mark forward to `seenAt`, or to now. The mark never moves back.',
    history: new HistoryBuilder().added('v3'),
  })
  markFeedSeen(@Auth() auth: AuthDto, @Body() dto: FeedSeenDto): Promise<void> {
    return this.service.markSeen(auth, dto);
  }
}

@ApiTags(ApiTag.Feed)
@Controller('assets')
export class AssetReactionController {
  constructor(private service: FeedService) {}

  @Get(':id/reactions')
  @Authenticated({ permission: Permission.ActivityRead })
  @Endpoint({
    summary: 'Read the reactions to an item',
    description:
      'The emoji reactions to this item in one album or space (`albumId`), from people who are still members; or, without `albumId`, the reactions on your own item or one shared with you directly.',
    history: new HistoryBuilder().added('v3'),
  })
  getAssetReactions(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: AssetReactionQueryDto,
  ): Promise<AssetReactionsResponseDto> {
    return this.service.getReactions(auth, id, dto);
  }

  @Put(':id/reactions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.ActivityCreate })
  @Endpoint({
    summary: 'React to an item',
    description:
      'Sets your emoji reaction to this item in the album or space you saw it in, replacing any earlier one there. You must be able to see the item in that album or space.',
    history: new HistoryBuilder().added('v3'),
  })
  upsertAssetReaction(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetReactionUpsertDto,
  ): Promise<void> {
    return this.service.upsertReaction(auth, id, dto);
  }

  @Delete(':id/reactions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ permission: Permission.ActivityDelete })
  @Endpoint({
    summary: 'Remove your reaction to an item',
    description: 'Removes your emoji reaction to this item in that album or space, or on the item itself.',
    history: new HistoryBuilder().added('v3'),
  })
  deleteAssetReaction(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: AssetReactionContextDto,
  ): Promise<void> {
    return this.service.deleteReaction(auth, id, dto);
  }
}
