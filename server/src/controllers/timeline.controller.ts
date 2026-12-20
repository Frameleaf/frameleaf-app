import { Controller, Get, Header, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  TimeBucketAssetDto,
  TimeBucketAssetResponseDto,
  TimeBucketDto,
  TimelineDatesToCheckDto,
  TimelineDatesToCheckResponseDto,
  TimelineHighlightResponseDto,
  TimelineHighlightsDto,
  TimelineOrderedDto,
} from 'src/dtos/time-bucket.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { TimelineService } from 'src/services/timeline.service.js';

@ApiTags(ApiTag.Timeline)
@Controller('timeline')
export class TimelineController {
  constructor(private readonly timelineService: TimelineService) {}

  // ---------------------------------------------------------------------------
  // Time Buckets & Flat Ordering
  // ---------------------------------------------------------------------------

  @Get('buckets')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @Endpoint({
    summary: 'Get time buckets',
    description: 'Retrieve a list of all minimal time buckets.',
    history: new HistoryBuilder().added('v1').internal('v1'),
  })
  getTimeBuckets(@Auth() auth: AuthDto, @Query() query: TimeBucketDto) {
    return this.timelineService.getTimeBuckets(auth, query);
  }

  @Get('bucket')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @ApiOkResponse({ type: TimeBucketAssetResponseDto })
  @Header('Content-Type', 'application/json')
  @Endpoint({
    summary: 'Get time bucket',
    description: 'Retrieve a string of all asset ids in a given time bucket.',
    history: new HistoryBuilder().added('v1').internal('v1'),
  })
  getTimeBucket(@Auth() auth: AuthDto, @Query() query: TimeBucketAssetDto) {
    return this.timelineService.getTimeBucket(auth, query);
  }

  // Shared album links may read custom album order; metadata-sensitive sorts are gated in the service.
  @Get('ordered')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @ApiOkResponse({ type: TimeBucketAssetResponseDto })
  @Header('Content-Type', 'application/json')
  @Endpoint({
    summary: 'Get the timeline in a flat order',
    description:
      'One page of the assets the time buckets would show for the same filters, ordered by file name or by rating instead of by date, in the time bucket response shape.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getTimelineOrdered(@Auth() auth: AuthDto, @Query() query: TimelineOrderedDto) {
    return this.timelineService.getTimelineOrdered(auth, query);
  }

  // ---------------------------------------------------------------------------
  // Curated Highlights & Date Diagnostics
  // ---------------------------------------------------------------------------

  @Get('highlights')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @ApiOkResponse({ type: TimelineHighlightResponseDto, isArray: true })
  @Endpoint({
    summary: 'Get timeline highlights',
    description:
      'Curated Years and Months cards for the same filters as the time buckets: per year or month the count, a key photo (highest Best Photos score, then rating, then most recent), highlights for months and the top three places.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  getTimelineHighlights(
    @Auth() auth: AuthDto,
    @Query() query: TimelineHighlightsDto,
  ): Promise<TimelineHighlightResponseDto[]> {
    return this.timelineService.getTimelineHighlights(auth, query);
  }

  @Get('dates-to-check')
  @Authenticated({ permission: Permission.AssetRead, sharedLink: true })
  @ApiOkResponse({ type: TimelineDatesToCheckResponseDto })
  @Endpoint({
    summary: 'Get the dates to check',
    description:
      'For the same filters as the time buckets: how many of the photos have a date that cannot be right (not happened yet, or a camera reset date nobody set by hand), the years those dates claim and the months to read them from. A timeline asks its buckets with datesToCheck=exclude and shows these photos apart, at its end.',
    history: new HistoryBuilder().added('v3.2.1').alpha('v3.2.1'),
  })
  getTimelineDatesToCheck(
    @Auth() auth: AuthDto,
    @Query() query: TimelineDatesToCheckDto,
  ): Promise<TimelineDatesToCheckResponseDto> {
    return this.timelineService.getDatesToCheck(auth, query);
  }
}
