import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { SystemConfigSmtpDto } from 'src/dtos/config.dto.js';
import {
  NotificationCreateDto,
  NotificationDto,
  TemplateDto,
  TemplateResponseDto,
  TestEmailResponseDto,
} from 'src/dtos/notification.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { EmailTemplate } from 'src/repositories/email.repository.js';
import { NotificationAdminService } from 'src/services/notification-admin.service.js';

@ApiTags(ApiTag.NotificationsAdmin)
@Controller('admin/notifications')
export class NotificationAdminController {
  constructor(private readonly notificationAdminService: NotificationAdminService) {}

  // ---------------------------------------------------------------------------
  // Notification Dispatch & Email Testing
  // ---------------------------------------------------------------------------

  @Post()
  @Authenticated({ admin: true })
  @Endpoint({
    summary: 'Create a notification',
    description: 'Create a new notification for a specific user.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  createNotification(@Auth() auth: AuthDto, @Body() body: NotificationCreateDto): Promise<NotificationDto> {
    return this.notificationAdminService.create(auth, body);
  }

  @Post('test-email')
  @Authenticated({ admin: true })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Send test email',
    description: 'Send a test email using the provided SMTP configuration.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  sendTestEmailAdmin(@Auth() auth: AuthDto, @Body() body: SystemConfigSmtpDto): Promise<TestEmailResponseDto> {
    return this.notificationAdminService.sendTestEmail(auth.user.id, body);
  }

  // ---------------------------------------------------------------------------
  // Email Template Previews
  // ---------------------------------------------------------------------------

  @Post('templates/:name')
  @Authenticated({ admin: true })
  @HttpCode(HttpStatus.OK)
  @Endpoint({
    summary: 'Render email template',
    description: 'Retrieve a preview of the provided email template.',
    history: new HistoryBuilder().added('v1').beta('v1').stable('v2'),
  })
  getNotificationTemplateAdmin(
    @Auth() _auth: AuthDto,
    @Param('name') name: EmailTemplate,
    @Body() body: TemplateDto,
  ): Promise<TemplateResponseDto> {
    return this.notificationAdminService.getTemplate(name, body.template);
  }
}
