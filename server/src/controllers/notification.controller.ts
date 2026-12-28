import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import {
  NotificationDeleteAllDto,
  NotificationDto,
  NotificationIdParamDto,
  NotificationRestoreDto,
  NotificationSearchDto,
  NotificationUpdateAllDto,
  NotificationUpdateDto,
} from 'src/dtos/notification.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { NotificationService } from 'src/services/notification.service.js';

@ApiTags(ApiTag.Notifications)
@Controller('notifications')
export class NotificationController {
  constructor(private readonly notificationService: NotificationService) {}

  // ---------------------------------------------------------------------------
  // Collection & Bulk Operations
  // ---------------------------------------------------------------------------

  @Get()
  @Authenticated({ permission: Permission.NotificationRead })
  @Endpoint({
    summary: 'Retrieve notifications',
    description: 'Retrieve a list of notifications.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getNotifications(@Auth() auth: AuthDto, @Query() query: NotificationSearchDto): Promise<NotificationDto[]> {
    return this.notificationService.search(auth, query);
  }

  @Put()
  @Authenticated({ permission: Permission.NotificationUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Update notifications',
    description: 'Update a list of notifications. Allows to bulk-set the read status of notifications.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateNotifications(@Auth() auth: AuthDto, @Body() body: NotificationUpdateAllDto): Promise<void> {
    return this.notificationService.updateAll(auth, body);
  }

  @Delete()
  @Authenticated({ permission: Permission.NotificationDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete notifications',
    description: 'Delete a list of notifications at once.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteNotifications(@Auth() auth: AuthDto, @Body() body: NotificationDeleteAllDto): Promise<void> {
    return this.notificationService.deleteAll(auth, body);
  }

  @Post('restore')
  @Authenticated({ permission: Permission.NotificationUpdate })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Bring back deleted notifications',
    description: 'Undo a delete. Deleted notifications can be brought back for three days.',
    history: new HistoryBuilder().added('v3.2.0').alpha('v3.2.0'),
  })
  restoreNotifications(@Auth() auth: AuthDto, @Body() body: NotificationRestoreDto): Promise<void> {
    return this.notificationService.restore(auth, body);
  }

  // ---------------------------------------------------------------------------
  // Single Notification Operations
  // ---------------------------------------------------------------------------

  @Get(':id')
  @Authenticated({ permission: Permission.NotificationRead })
  @Endpoint({
    summary: 'Get a notification',
    description: 'Retrieve a specific notification identified by id.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getNotification(@Auth() auth: AuthDto, @Param() params: NotificationIdParamDto): Promise<NotificationDto> {
    return this.notificationService.get(auth, params.id);
  }

  @Put(':id')
  @Authenticated({ permission: Permission.NotificationUpdate })
  @Endpoint({
    summary: 'Update a notification',
    description: 'Update a specific notification to set its read status.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  updateNotification(
    @Auth() auth: AuthDto,
    @Param() params: NotificationIdParamDto,
    @Body() body: NotificationUpdateDto,
  ): Promise<NotificationDto> {
    return this.notificationService.update(auth, params.id, body);
  }

  @Delete(':id')
  @Authenticated({ permission: Permission.NotificationDelete })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Endpoint({
    summary: 'Delete a notification',
    description: 'Delete a specific notification.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  deleteNotification(@Auth() auth: AuthDto, @Param() params: NotificationIdParamDto): Promise<void> {
    return this.notificationService.delete(auth, params.id);
  }
}
