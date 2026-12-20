import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig, SystemConfigSmtpDto } from 'src/dtos/config.dto.js';
import type { NotificationCreateDto } from 'src/dtos/notification.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import { emailText } from 'src/emails/components/email-locale.js';
import { NotificationLevel, NotificationType } from 'src/enum.js';
import { EmailTemplate, MailApiError } from 'src/repositories/email.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import {
  MailAccountNotConnectedError,
  MailNeedsSignInError,
  MailSignInUnavailableError,
  sendConnectedEmail,
  signInProviderOf,
} from 'src/utils/mail-connection.js';
import { localeOf } from 'src/utils/preferences.js';

type EmailTemplatesConfig = SystemConfig['templates']['email'];
type SmtpTransportConfig = SystemConfigSmtpDto['transport'];

const isActionableConnectedMailError = (error: unknown): error is Error =>
  error instanceof MailNeedsSignInError ||
  error instanceof MailAccountNotConnectedError ||
  error instanceof MailSignInUnavailableError ||
  error instanceof MailApiError ||
  error instanceof FrameleafCloudError;

const matchesStoredSmtpEndpoint = (stored: SmtpTransportConfig, candidate: SmtpTransportConfig): boolean =>
  stored.host === candidate.host &&
  stored.port === candidate.port &&
  stored.username === candidate.username &&
  stored.secure === candidate.secure &&
  stored.ignoreCert === candidate.ignoreCert;

@Injectable()
export class NotificationAdminService extends BaseService {
  async create(_auth: AuthDto, payload: NotificationCreateDto) {
    const created = await this.notificationRepository.create({
      userId: payload.userId,
      type: payload.type ?? NotificationType.Custom,
      level: payload.level ?? NotificationLevel.Info,
      title: payload.title,
      description: payload.description,
      data: payload.data,
    });

    return mapNotification(created);
  }

  async sendTestEmail(userId: string, smtpConfig: SystemConfigSmtpDto, draftTemplate?: string) {
    const recipient = await this.userRepository.get(userId, { withDeleted: false });
    if (!recipient) {
      throw new Error('User not found');
    }
    if (!recipient.email) {
      throw new BadRequestException('Your account has no email address, so a test email cannot be sent to you');
    }

    // FL-379: connected OAuth mail providers are verified directly on send; SMTP transports verify beforehand.
    const connectedProvider = signInProviderOf(smtpConfig.transport.type);
    const effectiveTransport = connectedProvider
      ? smtpConfig.transport
      : await this.resolveSmtpTransportPassword(smtpConfig.transport);

    if (!connectedProvider) {
      await this.verifySmtpOrThrow(effectiveTransport);
    }

    const { server, templates } = await this.getConfig({ withCache: false });
    const recipientLocale = localeOf(recipient.metadata);
    const rendered = await this.emailRepository.renderEmail({
      template: EmailTemplate.TEST_EMAIL,
      data: {
        locale: recipientLocale,
        baseUrl: await this.getPublicUrl(server),
        displayName: recipient.name,
        showBranding: templates.email.showBranding,
      },
      customTemplate: draftTemplate!,
    });

    const outboundMessage = {
      to: recipient.email,
      subject: emailText(recipientLocale, 'test_subject'),
      html: rendered.html,
      text: rendered.text,
      from: smtpConfig.from,
      replyTo: smtpConfig.replyTo || smtpConfig.from,
    };

    if (!connectedProvider) {
      const delivery = await this.emailRepository.sendEmail({ ...outboundMessage, smtp: effectiveTransport });
      return { messageId: delivery.messageId };
    }

    try {
      const delivery = await sendConnectedEmail(this.mailDeps, connectedProvider, outboundMessage);
      return { messageId: delivery.messageId };
    } catch (error) {
      if (isActionableConnectedMailError(error)) {
        // Expose actionable admin-facing errors without leaking credentials or tokens.
        throw new BadRequestException(error.message, { cause: error });
      }
      throw error;
    }
  }

  async getTemplate(templateName: EmailTemplate, overrideTemplate: string) {
    const { server, templates } = await this.getConfig({ withCache: false });
    const html = await this.renderPreviewHtml(templateName, overrideTemplate, server, templates.email);
    return { name: templateName, html };
  }

  private async verifySmtpOrThrow(transport: SmtpTransportConfig): Promise<void> {
    try {
      await this.emailRepository.verifySmtp(transport);
    } catch (error) {
      throw new BadRequestException('Failed to verify SMTP configuration', { cause: error });
    }
  }

  /**
   * FL-67: reuses the stored write-only SMTP password when a draft leaves it blank,
   * provided every server, account, and security field still matches the stored transport.
   */
  private async resolveSmtpTransportPassword(candidate: SmtpTransportConfig): Promise<SmtpTransportConfig> {
    if (candidate.password !== '') {
      return candidate;
    }

    const { notifications } = await this.getConfig({ withCache: false });
    const stored = notifications.smtp.transport;
    if (!stored.password || !matchesStoredSmtpEndpoint(stored, candidate)) {
      return candidate;
    }

    return { ...candidate, password: stored.password };
  }

  private async renderPreviewHtml(
    templateName: EmailTemplate,
    overrideTemplate: string,
    server: SystemConfig['server'],
    emailTemplates: EmailTemplatesConfig,
  ): Promise<string> {
    if (templateName === EmailTemplate.WELCOME) {
      const rendered = await this.emailRepository.renderEmail({
        template: EmailTemplate.WELCOME,
        data: {
          baseUrl: await this.getPublicUrl(server),
          displayName: 'John Doe',
          username: 'john@doe.com',
          password: 'thisIsAPassword123',
          showBranding: emailTemplates.showBranding,
        },
        customTemplate: overrideTemplate || emailTemplates.welcomeTemplate,
      });
      return rendered.html;
    }

    if (templateName === EmailTemplate.ALBUM_UPDATE) {
      const rendered = await this.emailRepository.renderEmail({
        template: EmailTemplate.ALBUM_UPDATE,
        data: {
          baseUrl: await this.getPublicUrl(server),
          albumId: '1',
          albumName: 'Favorite Photos',
          recipientName: 'Jane Doe',
          cid: undefined,
          showBranding: emailTemplates.showBranding,
        },
        customTemplate: overrideTemplate || emailTemplates.albumUpdateTemplate,
      });
      return rendered.html;
    }

    if (templateName === EmailTemplate.ALBUM_INVITE) {
      const rendered = await this.emailRepository.renderEmail({
        template: EmailTemplate.ALBUM_INVITE,
        data: {
          baseUrl: await this.getPublicUrl(server),
          albumId: '1',
          albumName: "John Doe's Favorites",
          senderName: 'John Doe',
          recipientName: 'Jane Doe',
          cid: undefined,
          showBranding: emailTemplates.showBranding,
          firstLine: emailTemplates.invitationFirstLine,
        },
        customTemplate: overrideTemplate || emailTemplates.albumInviteTemplate,
      });
      return rendered.html;
    }

    return '';
  }
}
