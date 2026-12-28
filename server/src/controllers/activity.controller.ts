import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  ActivityCreateDto,
  ActivityDto,
  ActivityResponseDto,
  ActivitySearchDto,
  ActivityStatisticsResponseDto,
  ActivityUpdateDto,
} from 'src/dtos/activity.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { ActivityService } from 'src/services/activity.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Activities)
@Controller('activities')
export class ActivityController {
  constructor(private readonly activityService: ActivityService) {}

  // =========================================================================
  // Query & Statistics
  // =========================================================================

  @Get()
  @Authenticated({ permission: Permission.ActivityRead })
  @Endpoint({
    summary: 'List all activities',
    description:
      'Returns a list of activities for the selected asset or album. The activities are returned in sorted order, with the oldest activities appearing first.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getActivities(@Auth() auth: AuthDto, @Query() query: ActivitySearchDto): Promise<ActivityResponseDto[]> {
    return this.activityService.getAll(auth, query);
  }

  @Get('statistics')
  @Authenticated({ permission: Permission.ActivityStatistics })
  @Endpoint({
    summary: 'Retrieve activity statistics',
    description: 'Returns the number of likes and comments for a given album or asset in an album.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getActivityStatistics(@Auth() auth: AuthDto, @Query() query: ActivityDto): Promise<ActivityStatisticsResponseDto> {
    return this.activityService.getStatistics(auth, query);
  }

  // =========================================================================
  // Mutations
  // =========================================================================

  @Post()
  @Authenticated({ permission: Permission.ActivityCreate })
  @Endpoint({
    summary: 'Create an activity',
    description:
      'Create a like or a comment for an album, or an asset in an album. Reply to a comment with `parentId`: a reply to a reply joins the same thread under its top-level comment, and that comment’s author is notified. Mention a member with `@{userId}`: every mention must name a current member (400 otherwise), and each mentioned member other than the author is notified.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  async createActivity(
    @Auth() auth: AuthDto,
    @Body() payload: ActivityCreateDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ActivityResponseDto> {
    const outcome = await this.activityService.create(auth, payload);
    if (outcome.duplicate) {
      response.status(HttpStatus.OK);
    }
    return outcome.value;
  }

  @Put(':id')
  @Authenticated({ permission: Permission.ActivityUpdate })
  @Endpoint({
    summary: 'Edit a comment',
    description:
      'Change what a comment says. Only its author may, while a member of the album. Mentions are read again from the new text, and members newly mentioned are notified.',
    history: new HistoryBuilder().added('v3'),
  })
  updateActivity(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: ActivityUpdateDto,
  ): Promise<ActivityResponseDto> {
    return this.activityService.update(auth, id, dto);
  }

  @Put(':id/like')
  @Authenticated({ permission: Permission.ActivityCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Like a comment',
    description:
      'Like a comment in an album or a shared space the caller is a member of, while its comments and likes are on. Liking it again changes nothing.',
    history: new HistoryBuilder().added('v3'),
  })
  likeActivityComment(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.activityService.like(auth, id);
  }

  @Delete(':id/like')
  @Authenticated({ permission: Permission.ActivityCreate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Take back a like on a comment',
    description: 'Take back the caller’s own like on a comment.',
    history: new HistoryBuilder().added('v3'),
  })
  unlikeActivityComment(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<void> {
    return this.activityService.unlike(auth, id);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.ActivityDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete an activity',
    description:
      'Removes a like or comment from a given album or asset in an album. Removing a comment removes its replies.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteActivity(@Auth() auth: AuthDto, @Param() params: UUIDParamDto): Promise<void> {
    return this.activityService.delete(auth, params.id);
  }
}
