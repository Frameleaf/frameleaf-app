import { Body, Controller, Get, HttpCode, HttpStatus, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  HolidayMessageQueryDto,
  HolidayMessageResponseDto,
  HolidayMessageUpdateDto,
} from 'src/dtos/holiday-message.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { HolidayMessageService } from 'src/services/holiday-message.service.js';

@ApiTags(ApiTag.Memories)
@Controller('holiday-message')
export class HolidayMessageController {
  constructor(private readonly service: HolidayMessageService) {}

  @Get()
  @Authenticated({ permission: Permission.MemoryRead })
  @Endpoint({
    summary: 'Get the holiday message',
    description:
      'Whether to play the holiday message over the library, and the photos of past holidays to play it with. It is shown once each holiday unless the viewer asks to see it again.',
    history: new HistoryBuilder().added('v3'),
  })
  getHolidayMessage(
    @Auth() auth: AuthDto,
    @Query() { year }: HolidayMessageQueryDto,
  ): Promise<HolidayMessageResponseDto> {
    return this.service.get(auth, year);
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
