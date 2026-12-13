import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  PersonVideoAppearancesQueryDto,
  PersonVideoAppearancesResponseDto,
  VideoChapterDto,
  VideoChapterParamDto,
  VideoChapterUpdateDto,
  VideoFaceNameDto,
  VideoFaceNameResponseDto,
  VideoSceneSearchQueryDto,
  VideoSceneSearchResponseDto,
  VideoUnderstandingResponseDto,
} from 'src/dtos/video-understanding.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { VideoUnderstandingService } from 'src/services/video-understanding.service.js';
import { UUIDParamDto } from 'src/validation.js';

/**
 * FL-1022 / FL-1044: people and scene chapters in videos. Reads follow the video's own access; lists and scene
 * search read only your own library, Locked videos only in an unlocked session.
 */
@ApiTags(ApiTag.VideoUnderstanding)
@Controller()
export class VideoUnderstandingController {
  constructor(private service: VideoUnderstandingService) {}

  @Get('assets/:id/video-understanding')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Get the people and chapters of a video',
    description:
      'How far Frameleaf has read the video (waiting, reading, ready, short or failed), the people in it with the times they appear, and for videos of two minutes or more its chapters. While it is being read, what was found so far.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getVideoUnderstanding(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<VideoUnderstandingResponseDto> {
    return this.service.get(auth, id);
  }

  @Post('assets/:id/video-understanding/retry')
  @HttpCode(HttpStatus.OK)
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Read a video again',
    description: 'Asks Frameleaf to read the video again from the start, for example after it could not be read.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  retryVideoUnderstanding(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
  ): Promise<VideoUnderstandingResponseDto> {
    return this.service.retry(auth, id);
  }

  @Patch('assets/:id/video-chapters/:chapterId')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Rename a video chapter',
    description:
      'Renames a chapter; null puts Frameleaf’s title back. Captions cannot be changed. A renamed title is what scene search matches.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  updateVideoChapter(
    @Auth() auth: AuthDto,
    @Param() { id, chapterId }: VideoChapterParamDto,
    @Body() dto: VideoChapterUpdateDto,
  ): Promise<VideoChapterDto> {
    return this.service.renameChapter(auth, id, chapterId, dto);
  }

  @Put('assets/:id/video-faces/name')
  @Authenticated({ permission: Permission.AssetUpdate })
  @Endpoint({
    summary: 'Name an unknown face in a video',
    description:
      'Names everyone in the face group as one of your people, or as a new person, then looks for them among the unnamed faces in your other videos.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  nameVideoFace(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Body() dto: VideoFaceNameDto,
  ): Promise<VideoFaceNameResponseDto> {
    return this.service.nameFace(auth, id, dto);
  }

  @Get('people/:id/video-appearances')
  @Authenticated({ permission: Permission.PersonRead })
  @Endpoint({
    summary: 'Get the videos a person is in',
    description:
      'A page of your videos the person is found in, newest first, with the times they appear, and how many of your videos Frameleaf has still to read.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getPersonVideoAppearances(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() dto: PersonVideoAppearancesQueryDto,
  ): Promise<PersonVideoAppearancesResponseDto> {
    return this.service.getPersonAppearances(auth, id, dto);
  }

  @Get('search/video-scenes')
  @Authenticated({ permission: Permission.AssetRead })
  @Endpoint({
    summary: 'Search video scenes',
    description:
      'Chapters of your videos whose title (a rename wins over Frameleaf’s) or caption has the words, with where each starts.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  searchVideoScenes(
    @Auth() auth: AuthDto,
    @Query() dto: VideoSceneSearchQueryDto,
  ): Promise<VideoSceneSearchResponseDto> {
    return this.service.searchScenes(auth, dto);
  }
}
