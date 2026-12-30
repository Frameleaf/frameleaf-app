import { Body, Controller, Get, HttpCode, HttpStatus, Next, Param, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  SamePhotoAnswerDto,
  SamePhotoAnsweredListResponseDto,
  SamePhotoAnsweredQueryDto,
  SamePhotoConfirmStrongResponseDto,
  SamePhotoDecisionDto,
  SamePhotoListQueryDto,
  SamePhotoPairListResponseDto,
  SamePhotoSummaryResponseDto,
  SamePhotoUndoBatchResponseDto,
  SamePhotoUndoResponseDto,
} from 'src/dtos/same-photo.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated, FileResponse, OriginalTransfer } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SamePhotoService } from 'src/services/same-photo.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto, UUIDv7ParamDto } from 'src/validation.js';

/** FL-2467: Library Care's Same Photo? workflow for every signed-in account. */
@ApiTags(ApiTag.MediaHealth)
@Controller('same-photo')
export class SamePhotoController {
  constructor(
    private logger: LoggingRepository,
    private service: SamePhotoService,
  ) {}

  @Get('summary')
  @Authenticated()
  @Endpoint({
    summary: 'Get Same Photo? summary',
    description:
      'Counts of waiting Strong, Likely, and Possible matches for the signed-in account, plus anonymized other-people counts for administrators.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getSamePhotoSummary(@Auth() auth: AuthDto): Promise<SamePhotoSummaryResponseDto> {
    return this.service.getSummary(auth);
  }

  @Get('pairs')
  @Authenticated()
  @Endpoint({
    summary: 'List Same Photo? candidate pairs',
    description:
      'One page of missing photos paired with likely matching found files from the signed-in account’s own folders.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getSamePhotoPairs(@Auth() auth: AuthDto, @Query() dto: SamePhotoListQueryDto): Promise<SamePhotoPairListResponseDto> {
    return this.service.listPairs(auth, dto);
  }

  @Get('answered')
  @Authenticated()
  @Endpoint({
    summary: 'List answered Same Photo? decisions',
    description:
      'Active confirmations, rejections, and strong-match batches for the signed-in account, each with Undo.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  getSamePhotoAnswered(
    @Auth() auth: AuthDto,
    @Query() dto: SamePhotoAnsweredQueryDto,
  ): Promise<SamePhotoAnsweredListResponseDto> {
    return this.service.listAnswered(auth, dto);
  }

  @Get('files/:id/file')
  @FileResponse()
  @Authenticated()
  @OriginalTransfer()
  @Endpoint({
    summary: 'Download a found file preview for Same Photo?',
    description:
      'The found file itself, to compare side by side. Refused for any file that does not belong to the signed-in account.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  async downloadSamePhotoFile(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDv7ParamDto,
    @Res() res: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    await sendFile(res, next, () => this.service.getFoundFilePicture(auth, id), this.logger);
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Confirm a Same Photo? match',
    description: 'Give a missing photo its found file back, keeping its albums, people, and edits.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  confirmSamePhoto(@Auth() auth: AuthDto, @Body() dto: SamePhotoAnswerDto): Promise<SamePhotoDecisionDto> {
    return this.service.confirm(auth, dto);
  }

  @Post('reject')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Reject a Same Photo? match',
    description: 'Mark a found file as not the same photo so Frameleaf does not suggest it again.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  rejectSamePhoto(@Auth() auth: AuthDto, @Body() dto: SamePhotoAnswerDto): Promise<SamePhotoDecisionDto> {
    return this.service.reject(auth, dto);
  }

  @Post('confirm-strong')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Confirm all 1-to-1 strong matches',
    description: 'Confirm every unblocked strong match where one file fits only one photo, as one undoable batch.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  confirmAllStrongSamePhotos(@Auth() auth: AuthDto): Promise<SamePhotoConfirmStrongResponseDto> {
    return this.service.confirmStrong(auth);
  }

  @Post('decisions/:id/undo')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Undo a Same Photo? decision',
    description: 'Undo a single Confirm or Not the same answer for its owner.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  undoSamePhotoDecision(@Auth() auth: AuthDto, @Param() { id }: UUIDv7ParamDto): Promise<SamePhotoUndoResponseDto> {
    return this.service.undoDecision(auth, id);
  }

  @Post('batches/:id/undo')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @Endpoint({
    summary: 'Undo a confirmed strong-matches batch',
    description: 'Undo every match confirmed together in one Confirm all strong matches batch.',
    history: new HistoryBuilder().added('v3').alpha('v3'),
  })
  undoSamePhotoBatch(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<SamePhotoUndoBatchResponseDto> {
    return this.service.undoBatch(auth, id);
  }
}
