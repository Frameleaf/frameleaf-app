import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Res, StreamableFile } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { StudioSendBackDto, StudioSendBackFileDto } from 'src/dtos/studio-send-back.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { StudioSendBackService } from 'src/services/studio-send-back.service.js';
import { asStreamableFile } from 'src/utils/file.js';
import { UUIDv7ParamDto } from 'src/validation.js';

/**
 * Send a Studio project to another video editor (FL-1566, Beta). Owner only: a project that is not
 * yours answers `404`, exactly like one that does not exist, and a reviewer is told `403`.
 */
@ApiTags(ApiTag.StudioProjects)
@Controller('studio/projects')
export class StudioSendBackController {
  constructor(private service: StudioSendBackService) {}

  @Get(':id/send-back')
  @Authenticated()
  @Endpoint({
    summary: 'See what another editor would get',
    description:
      'Owner only. For the saved project: the file each editor would be sent, what that kind of file cannot carry (naming the clips), and how much media an archive with the media would hold.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  getStudioSendBack(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<StudioSendBackDto> {
    return this.service.describe(auth, id);
  }

  @Post(':id/send-back')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @FileResponse()
  @Endpoint({
    summary: 'Download a Studio project for another editor',
    description:
      'Owner only. Writes the saved project as Final Cut Pro 7 XML (Premiere Pro), OpenTimelineIO (DaVinci Resolve), Final Cut Pro XML, AAF (Media Composer, Pro Tools) or an edit decision list. Files are named by their file name; the other editor finds them on its own disk. The project is not changed.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  async downloadStudioSendBack(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Body() dto: StudioSendBackFileDto,
  ): Promise<StreamableFile> {
    return asStreamableFile(await this.service.file(auth, id, dto.target));
  }

  @Post(':id/send-back/archive')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @OriginalTransfer()
  @FileResponse()
  @Endpoint({
    summary: 'Download a Studio project with its media for another editor',
    description:
      'Owner only. An OpenTimelineIO archive (.otioz) of the saved project with the original files it plays. Only your own files go in; a Locked item, or one that is someone else’s, is written as missing media.',
    history: new HistoryBuilder().added('v3.5.0').beta('v3.5.0'),
  })
  async downloadStudioSendBackArchive(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const archive = await this.service.archive(auth, id);
    // A client that goes away must not leave the archive, and the file it is reading, open.
    const abandon = () => {
      if (!archive.stream.readableEnded) {
        archive.stream.destroy();
      }
    };
    res.once('close', abandon);
    if (res.destroyed || res.writableEnded) {
      abandon();
    }
    return asStreamableFile(archive);
  }
}
