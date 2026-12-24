import { Body, Controller, Get, HttpCode, HttpStatus, Next, Param, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  HolidayMessageQueryDto,
  HolidayMessageResponseDto,
  HolidayMessageUpdateDto,
  HolidayPhotoChangeDto,
  HolidayPhotoDto,
  HolidayPhotoQueryDto,
} from 'src/dtos/holiday-message.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated, FileResponse } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { HolidayMessageService } from 'src/services/holiday-message.service.js';
import { sendFile } from 'src/utils/file.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Memories)
@Controller('holiday-message')
export class HolidayMessageController {
  constructor(
    private readonly service: HolidayMessageService,
    private readonly logger: LoggingRepository,
  ) {}

  @Get('photos/:id')
  @FileResponse()
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Get a photo of the holiday message',
    description: 'A photo of the holiday message, enhanced for it.',
    history: new HistoryBuilder().added('v3'),
  })
  async getHolidayPhoto(
    @Auth() auth: AuthDto,
    @Param() { id }: UUIDParamDto,
    @Query() _: HolidayPhotoQueryDto,
    @Res() response: Response,
    @Next() next: NextFunction,
  ): Promise<void> {
    await sendFile(response, next, () => this.service.getPhoto(auth, id), this.logger);
  }

  @Put('photos')
  @Authenticated({ permission: Permission.MemoryUpdate })
  @Endpoint({
    summary: 'Change a photo of the holiday message',
    description: "Shows another of the viewer's own photos in one place of the message, this season.",
    history: new HistoryBuilder().added('v3'),
  })
  changeHolidayPhoto(@Auth() auth: AuthDto, @Body() dto: HolidayPhotoChangeDto): Promise<HolidayPhotoDto> {
    return this.service.changePhoto(auth, dto);
  }

  @Get()
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Get the holiday message',
    description:
      'Whether to play the holiday message over the library, and the photos of past holidays to play it with. It is shown once each holiday unless the viewer asks to see it again or replays it.',
    history: new HistoryBuilder().added('v3'),
  })
  getHolidayMessage(@Auth() auth: AuthDto, @Query() dto: HolidayMessageQueryDto): Promise<HolidayMessageResponseDto> {
    return this.service.get(auth, dto);
  }

  @Put()
  @Authenticated({ permission: Permission.MemoryUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Mark the holiday message as seen',
    description: 'Records that the message was seen this holiday, and whether to play it again on the next visit.',
    history: new HistoryBuilder().added('v3'),
  })
  updateHolidayMessage(@Auth() auth: AuthDto, @Body() dto: HolidayMessageUpdateDto): Promise<void> {
    return this.service.update(auth, dto);
  }
}
