import { Injectable } from '@nestjs/common';
import { render, toPlainText } from '@react-email/render';
import { createTransport } from 'nodemailer';
import React, { createElement } from 'react';
import type { EmailImageAttachment } from 'src/types.js';
import { AlbumInviteEmail } from 'src/emails/album-invite.email.js';
import { AlbumUpdateEmail } from 'src/emails/album-update.email.js';
import { AutomationMessageEmail } from 'src/emails/automation-message.email.js';
import { EmailLocaleContext, emailLocale } from 'src/emails/components/email-locale.js';
import { clientPlainText } from 'src/emails/components/plain-text.js';
import { GalleryInviteEmail } from 'src/emails/gallery-invite.email.js';
import { ItemShareEmail } from 'src/emails/item-share.email.js';
import { NewSignInEmail } from 'src/emails/new-sign-in.email.js';
import { PasswordLinkEmail } from 'src/emails/password-link.email.js';
import { RestoreReportEmail } from 'src/emails/restore-report.email.js';
import { SignInReminderEmail } from 'src/emails/sign-in-reminder.email.js';
import { StudioInquiryEmail } from 'src/emails/studio-inquiry.email.js';
import { TestEmail } from 'src/emails/test.email.js';
import { WelcomeEmail } from 'src/emails/welcome.email.js';
import { MailSignInProvider } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export type SmtpOptions = {
  host: string;
  port?: number;
  secure?: boolean;
  username?: string;
  password?: string;
  ignoreCert?: boolean;
};

export type SendEmailOptions = {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  imageAttachments?: EmailImageAttachment[];
  headers?: Record<string, string>;
  smtp: SmtpOptions;
};

export type MailAccount = {
  provider: MailSignInProvider;
  accessToken: string;
};

export type SendAccountEmailOptions = Omit<SendEmailOptions, 'smtp'> & {
  account: MailAccount;
};

export type SendEmailResponse = {
  messageId: string;
  response: any;
};

export const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
export const GRAPH_SEND_URL = 'https://graph.microsoft.com/v1.0/me/sendMail';
export const GRAPH_ME_URL = 'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName';

const API_REQUEST_TIMEOUT_MS = 30_000;
const SMTP_CONNECT_TIMEOUT_MS = 5000;
const MAX_ERROR_MESSAGE_LEN = 300;
const MAX_REASON_CODE_LEN = 100;

export class MailApiError extends Error {
  constructor(
    readonly provider: MailSignInProvider,
    readonly status: number | null,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly reasonCode?: string,
  ) {
    super(message);
    this.name = 'MailApiError';
  }
}

export enum EmailTemplate {
  TEST_EMAIL = 'test',
  WELCOME = 'welcome',
  RESET_PASSWORD = 'reset-password',
  PASSWORD_LINK = 'password-link',
  FRAMELEAF_SIGN_IN_REMINDER = 'frameleaf-sign-in-reminder',
  NEW_SIGN_IN = 'new-sign-in',
  RESTORE_REPORT = 'restore-report',
  ALBUM_INVITE = 'album-invite',
  ALBUM_UPDATE = 'album-update',
  ITEM_SHARE = 'item-share',
  AUTOMATION_MESSAGE = 'automation-message',
  STUDIO_INQUIRY = 'studio-inquiry',
  GALLERY_INVITE = 'gallery-invite',
}

interface BaseEmailProps {
  locale?: string;
  baseUrl?: string;
  customTemplate?: string;
  showBranding?: boolean;
}

interface InvitationEmailProps {
  firstLine?: string;
}

export interface TestEmailProps extends BaseEmailProps {
  displayName: string;
}

export interface WelcomeEmailProps extends BaseEmailProps {
  displayName: string;
  username: string;
  password?: string;
}

export interface PasswordLinkEmailProps extends BaseEmailProps {
  displayName: string;
  username: string;
  link: string;
  senderName: string;
  isNew: boolean;
}

export interface AlbumInviteEmailProps extends BaseEmailProps, InvitationEmailProps {
  albumName: string;
  albumId: string;
  senderName: string;
  recipientName: string;
  cid?: string;
}

export interface ItemShareEmailProps extends BaseEmailProps, InvitationEmailProps {
  senderName: string;
  recipientName: string;
  count: number;
  link?: string;
}

export interface SignInReminderEmailProps extends BaseEmailProps {
  displayName: string;
  senderName: string;
  link: string;
}

export interface GalleryInviteEmailProps extends BaseEmailProps {
  reminder?: 'selection' | 'payment' | 'expiry';
  studioName: string;
  recipientName: string;
  galleryTitle: string;
  welcomeMessage?: string;
  password?: string;
  link: string;
  expiresAt?: string;
}

export interface StudioInquiryEmailProps extends BaseEmailProps {
  studioName: string;
  kind: 'inquiry' | 'gallery-link';
  name: string;
  email: string;
  date: string;
  type: string;
  message: string;
  link?: string;
}

export interface AlbumUpdateEmailProps extends BaseEmailProps {
  albumName: string;
  albumId: string;
  recipientName: string;
  cid?: string;
}

export interface AutomationMessageEmailProps extends BaseEmailProps {
  title: string;
  message: string;
}

export type NewSignInEmailProps = BaseEmailProps &
  ({ kind: 'attempts' } | { kind: 'new-device'; device: string; place: string; time: string });

export type RestoreReportEmailProps = BaseEmailProps & {
  result: 'passed' | 'failed';
  source: string;
  ranAt: string;
  backupFrom: string | null;
  sample: number;
  matched: number;
  duration: string;
  failure: string | null;
  stoppedAt: string | null;
  link: string;
};

export type EmailRenderRequest =
  | { template: EmailTemplate.NEW_SIGN_IN; data: NewSignInEmailProps; customTemplate?: string }
  | { template: EmailTemplate.AUTOMATION_MESSAGE; data: AutomationMessageEmailProps; customTemplate?: string }
  | { template: EmailTemplate.RESTORE_REPORT; data: RestoreReportEmailProps; customTemplate?: string }
  | { template: EmailTemplate.TEST_EMAIL; data: TestEmailProps; customTemplate: string }
  | { template: EmailTemplate.WELCOME; data: WelcomeEmailProps; customTemplate: string }
  | { template: EmailTemplate.ALBUM_INVITE; data: AlbumInviteEmailProps; customTemplate: string }
  | { template: EmailTemplate.ALBUM_UPDATE; data: AlbumUpdateEmailProps; customTemplate: string }
  | { template: EmailTemplate.ITEM_SHARE; data: ItemShareEmailProps; customTemplate: string }
  | { template: EmailTemplate.PASSWORD_LINK; data: PasswordLinkEmailProps; customTemplate?: string }
  | { template: EmailTemplate.FRAMELEAF_SIGN_IN_REMINDER; data: SignInReminderEmailProps; customTemplate: string }
  | { template: EmailTemplate.STUDIO_INQUIRY; data: StudioInquiryEmailProps; customTemplate?: string }
  | { template: EmailTemplate.GALLERY_INVITE; data: GalleryInviteEmailProps; customTemplate?: string };

const formatProviderLabel = (provider: MailSignInProvider): string =>
  provider === MailSignInProvider.Gmail ? 'Gmail' : 'Microsoft';

const mapAttachments = (items?: EmailImageAttachment[]) =>
  items?.map(({ filename, path, cid }) => ({ filename, path, cid }));

const parseRetryAfterHeader = (headerValue: string | null): number | undefined => {
  if (!headerValue) {
    return undefined;
  }
  const numericSeconds = Number(headerValue);
  if (Number.isFinite(numericSeconds)) {
    return Math.max(0, numericSeconds);
  }
  return Math.max(0, (Date.parse(headerValue) - Date.now()) / 1000);
};

const extractMailApiFailureDetails = (
  payload: { error?: { message?: unknown; code?: unknown; errors?: unknown; details?: unknown } } | null,
) => {
  const nestedItems: unknown[] = [payload?.error?.errors, payload?.error?.details].flatMap((entry) =>
    Array.isArray(entry) ? entry : [],
  );

  const nestedReason = nestedItems
    .map((entry) => (entry && typeof entry === 'object' && 'reason' in entry ? entry.reason : undefined))
    .find((entry): entry is string => typeof entry === 'string');

  const rawCode = nestedReason ?? (typeof payload?.error?.code === 'string' ? payload.error.code : undefined);
  const messageSuffix =
    typeof payload?.error?.message === 'string' ? `: ${payload.error.message.slice(0, MAX_ERROR_MESSAGE_LEN)}` : '';

  return {
    reasonCode: rawCode?.slice(0, MAX_REASON_CODE_LEN),
    messageSuffix,
  };
};

@Injectable()
export class EmailRepository {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(EmailRepository.name);
  }

  async verifySmtp(options: SmtpOptions): Promise<true> {
    const transporter = this.openSmtpTransport(options);
    try {
      return await transporter.verify();
    } finally {
      transporter.close();
    }
  }

  async renderEmail(request: EmailRenderRequest): Promise<{ html: string; text: string }> {
    const tree = createElement(
      EmailLocaleContext.Provider,
      { value: emailLocale(request.data.locale) },
      this.createTemplateElement(request),
    );
    const html = await render(tree, { pretty: false });
    const text = request.template === EmailTemplate.GALLERY_INVITE ? clientPlainText(html) : toPlainText(html);
    return { html, text };
  }

  async sendEmail(options: SendEmailOptions): Promise<SendEmailResponse> {
    const { to, from, replyTo, subject, html, text, smtp, imageAttachments, headers } = options;
    this.logger.debug(`Sending email to ${to} with subject: ${subject}`);

    const transporter = this.openSmtpTransport(smtp);
    try {
      return await transporter.sendMail({
        to,
        from,
        replyTo,
        subject,
        html,
        text,
        attachments: mapAttachments(imageAttachments),
        headers,
      });
    } finally {
      transporter.close();
    }
  }

  async buildMessage(options: Omit<SendEmailOptions, 'smtp'>): Promise<{ messageId: string; mime: Buffer }> {
    const { to, from, replyTo, subject, html, text, imageAttachments, headers } = options;
    const bufferTransport = createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
    const result = await bufferTransport.sendMail({
      to,
      from,
      replyTo,
      subject,
      html,
      text,
      attachments: mapAttachments(imageAttachments),
      headers,
    });
    return { messageId: result.messageId, mime: result.message as Buffer };
  }

  async sendEmailWithAccount({ account, ...message }: SendAccountEmailOptions): Promise<SendEmailResponse> {
    const label = formatProviderLabel(account.provider);
    this.logger.debug(`Sending email to ${message.to} through ${label}`);

    const { messageId, mime } = await this.buildMessage(message);
    const isGmail = account.provider === MailSignInProvider.Gmail;

    const response = await this.invokeMailApi(account, isGmail ? GMAIL_SEND_URL : GRAPH_SEND_URL, {
      method: 'POST',
      headers: { 'Content-Type': isGmail ? 'application/json' : 'text/plain' },
      body: isGmail ? JSON.stringify({ raw: mime.toString('base64url') }) : mime.toString('base64'),
    });

    await response.body?.cancel();
    return { messageId, response: `${label} accepted the message (${response.status})` };
  }

  async readMicrosoftAddress(accessToken: string): Promise<string> {
    const account: MailAccount = { provider: MailSignInProvider.Microsoft, accessToken };
    const response = await this.invokeMailApi(account, GRAPH_ME_URL, { method: 'GET' });
    const body = (await response.json().catch(() => null)) as {
      mail?: unknown;
      userPrincipalName?: unknown;
    } | null;

    const resolvedAddress = [body?.mail, body?.userPrincipalName].find(
      (candidate): candidate is string => typeof candidate === 'string' && candidate.includes('@'),
    );

    if (!resolvedAddress) {
      throw new MailApiError(account.provider, response.status, 'Microsoft did not say which address signed in');
    }

    return resolvedAddress;
  }

  private async invokeMailApi(account: MailAccount, endpoint: string, init: RequestInit): Promise<Response> {
    const label = formatProviderLabel(account.provider);
    let response: Response;

    try {
      response = await fetch(endpoint, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          Authorization: `Bearer ${account.accessToken}`,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new MailApiError(account.provider, null, `${label} did not answer: ${detail}`);
    }

    if (!response.ok) {
      const errorPayload = (await response.json().catch(() => null)) as {
        error?: { message?: unknown; code?: unknown; errors?: unknown; details?: unknown };
      } | null;
      const { reasonCode, messageSuffix } = extractMailApiFailureDetails(errorPayload);
      const retryAfterSeconds = parseRetryAfterHeader(response.headers.get('Retry-After'));

      throw new MailApiError(
        account.provider,
        response.status,
        `${label} refused (${response.status})${messageSuffix}`,
        retryAfterSeconds,
        reasonCode,
      );
    }

    return response;
  }

  private createTemplateElement(request: EmailRenderRequest): React.FunctionComponentElement<any> {
    switch (request.template) {
      case EmailTemplate.TEST_EMAIL: {
        return createElement(TestEmail, { ...request.data, customTemplate: request.customTemplate });
      }
      case EmailTemplate.NEW_SIGN_IN: {
        return createElement(NewSignInEmail, request.data);
      }
      case EmailTemplate.AUTOMATION_MESSAGE: {
        return createElement(AutomationMessageEmail, request.data);
      }
      case EmailTemplate.RESTORE_REPORT: {
        return createElement(RestoreReportEmail, request.data);
      }
      case EmailTemplate.WELCOME: {
        return createElement(WelcomeEmail, { ...request.data, customTemplate: request.customTemplate });
      }
      case EmailTemplate.ALBUM_INVITE: {
        return createElement(AlbumInviteEmail, { ...request.data, customTemplate: request.customTemplate });
      }
      case EmailTemplate.ALBUM_UPDATE: {
        return createElement(AlbumUpdateEmail, { ...request.data, customTemplate: request.customTemplate });
      }
      case EmailTemplate.ITEM_SHARE: {
        return createElement(ItemShareEmail, { ...request.data, customTemplate: request.customTemplate });
      }
      case EmailTemplate.PASSWORD_LINK: {
        return createElement(PasswordLinkEmail, request.data);
      }
      case EmailTemplate.FRAMELEAF_SIGN_IN_REMINDER: {
        return createElement(SignInReminderEmail, request.data);
      }
      case EmailTemplate.STUDIO_INQUIRY: {
        return createElement(StudioInquiryEmail, request.data);
      }
      case EmailTemplate.GALLERY_INVITE: {
        return createElement(GalleryInviteEmail, request.data);
      }
    }
  }

  private openSmtpTransport(options: SmtpOptions) {
    const hasCredentials = Boolean(options.username || options.password);
    return createTransport({
      host: options.host,
      port: options.port,
      tls: { rejectUnauthorized: !options.ignoreCert },
      secure: options.secure,
      auth: hasCredentials ? { user: options.username, pass: options.password } : undefined,
      connectionTimeout: SMTP_CONNECT_TIMEOUT_MS,
    });
  }
}
