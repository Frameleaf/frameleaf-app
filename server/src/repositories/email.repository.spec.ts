import { render as renderEmailComponent, toPlainText } from '@react-email/render';
import { createTransport } from 'nodemailer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailRenderRequest } from 'src/repositories/email.repository.js';
import enStrings from 'src/emails/translations/en.json' with { type: 'json' };
import localeStrings from 'src/emails/translations/locales.json' with { type: 'json' };
import { EmailRepository as MailRepo, EmailTemplate as MailTemplate } from 'src/repositories/email.repository.js';
import { LoggingRepository as LoggerRepo } from 'src/repositories/logging.repository.js';
import { automock as buildAutoMock } from 'test/utils.js';

vi.mock('@react-email/render', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@react-email/render')>();
  return { ...actual, render: vi.fn(actual.render) };
});

vi.mock('nodemailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('nodemailer')>();
  return { ...actual, createTransport: vi.fn(actual.createTransport) };
});

describe('EmailRepository', () => {
  let repo: MailRepo;

  const initRepo = () => {
    vi.mocked(renderEmailComponent).mockClear();
    const loggerArgs: unknown[] = [undefined, { getEnv: () => ({}) }];
    repo = new MailRepo(buildAutoMock(LoggerRepo, { args: loggerArgs as never, strict: false }));
  };

  beforeEach(initRepo);

  type OptionalCustomTemplate<T> = T extends { customTemplate: string }
    ? Omit<T, 'customTemplate'> & { customTemplate?: string }
    : T;
  type EmailRenderInput = OptionalCustomTemplate<EmailRenderRequest>;

  const renderTemplate = (req: EmailRenderInput) =>
    repo.renderEmail({ customTemplate: '', ...req } as EmailRenderRequest);

  describe('SMTP delivery and MIME headers', () => {
    it.each(['replies@example.com', undefined])('handles Reply-To header (%s) in generated MIME', async (replyTo) => {
      const mockTransport = createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
      const closeSpy = vi.spyOn(mockTransport, 'close');
      const sendSpy = vi.spyOn(mockTransport, 'sendMail');
      vi.mocked(createTransport).mockReturnValueOnce(mockTransport);

      await repo.sendEmail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        replyTo,
        subject: 'Fixture',
        html: '<p>Fixture</p>',
        text: 'Fixture',
        smtp: { host: 'unused.example.com' },
      });

      const rawMime = (await sendSpy.mock.results[0].value).message.toString();
      if (replyTo) {
        expect(rawMime).toContain(`Reply-To: ${replyTo}\r\n`);
      } else {
        expect(rawMime).not.toContain('Reply-To:');
      }
      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('includes campaign List-Unsubscribe headers in built MIME messages', async () => {
      const { mime } = await repo.buildMessage({
        from: 'studio@example.test',
        to: 'client@example.test',
        subject: 'Prints',
        html: '<p>Prints</p>',
        text: 'Prints',
        headers: {
          'List-Unsubscribe': '<https://photos.example.test/api/photography/unsubscribe/token>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      const serialized = mime.toString();
      expect(serialized).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
      expect(serialized).toContain('List-Unsubscribe:');
    });
  });

  describe('template rendering', () => {
    it('invokes React Email render once and derives matching plain text from the HTML', async () => {
      const rendered = await renderTemplate({ template: MailTemplate.TEST_EMAIL, data: { displayName: 'Ada' } });
      expect(renderEmailComponent).toHaveBeenCalledOnce();
      expect(rendered.text).toBe(toPlainText(rendered.html));
    });

    it('avoids double-encoding entities in custom template previews', async () => {
      const cases: EmailRenderRequest[] = [
        {
          template: MailTemplate.WELCOME,
          data: { displayName: 'Ada & Bob', username: 'user' },
          customTemplate: '<strong>{displayName}</strong>',
        },
        {
          template: MailTemplate.ALBUM_INVITE,
          data: { albumName: 'Ada & Bob', albumId: 'album', senderName: 'Ada', recipientName: 'Jane' },
          customTemplate: '<strong>{albumName}</strong>',
        },
        {
          template: MailTemplate.ALBUM_UPDATE,
          data: { albumName: 'Ada & Bob', albumId: 'album', recipientName: 'Jane' },
          customTemplate: '<strong>{albumName}</strong>',
        },
      ];

      for (const req of cases) {
        const { html, text } = await repo.renderEmail(req);
        expect(html).not.toContain('&amp;amp;');
        expect(html).not.toContain('&lt;strong&gt;');
        expect(text).toContain('Ada & Bob');
      }
    });

    it('preserves custom HTML tags while escaping untrusted variable substitutions', async () => {
      const untrusted = '<img src="https://attacker.example/pixel"> & "';
      const cases: EmailRenderRequest[] = [
        {
          template: MailTemplate.WELCOME,
          data: { displayName: untrusted, username: 'user' },
          customTemplate: '<strong>{displayName}</strong>',
        },
        {
          template: MailTemplate.ALBUM_INVITE,
          data: { albumName: untrusted, albumId: 'album', senderName: untrusted, recipientName: 'Jane' },
          customTemplate: '<strong>{senderName}: {albumName}</strong>',
        },
        {
          template: MailTemplate.ALBUM_UPDATE,
          data: { albumName: untrusted, albumId: 'album', recipientName: 'Jane' },
          customTemplate: '<strong>{albumName}</strong>',
        },
      ];

      for (const req of cases) {
        const { html, text } = await repo.renderEmail(req);
        expect(html).toContain('<strong>');
        expect(html).not.toContain('src="https://attacker.example/pixel"');
        expect(text).toContain(untrusted);
      }
    });

    it('renders new-device sign-in notices both with an account link and without a baseUrl', async () => {
      const baseData = {
        kind: 'new-device' as const,
        device: 'Safari on iOS',
        place: 'Home network',
        time: '2026-11-09T21:30:00.000Z',
      };

      const withLink = await repo.renderEmail({
        template: MailTemplate.NEW_SIGN_IN,
        data: { ...baseData, baseUrl: 'https://photos.example.com' },
      });
      expect(withLink.text).toContain('Safari on iOS');
      expect(withLink.text).toContain('Home network');
      expect(withLink.html).toContain(
        'https://photos.example.com/user-settings?area=privacy&amp;section=authorized-devices',
      );

      const withoutLink = await repo.renderEmail({ template: MailTemplate.NEW_SIGN_IN, data: baseData });
      expect(withoutLink.text).toContain('change your password');
      expect(withoutLink.html).not.toContain('href=');
    });

    it('renders passed and failed restore drill reports (FL-900)', async () => {
      const drillData = {
        baseUrl: 'https://photos.example.com',
        result: 'passed' as const,
        source: 'Frameleaf Cloud',
        ranAt: 'Sunday, November 8, 2026 at 3:40 AM',
        backupFrom: 'Sunday, November 8, 2026 at 2:00 AM',
        sample: 500,
        matched: 500,
        duration: '6 minutes 12 seconds',
        failure: null,
        stoppedAt: null,
        link: '/user-settings?area=backups&section=restore&drill=abc',
      };

      const passedReport = await repo.renderEmail({ template: MailTemplate.RESTORE_REPORT, data: drillData });
      expect(passedReport.text).toContain('Your backup works');
      expect(passedReport.text).toContain('500 of 500 matched');
      expect(passedReport.html).toContain(
        'https://photos.example.com/user-settings?area=backups&amp;section=restore&amp;drill=abc',
      );
      expect(passedReport.text).not.toMatch(/immich|pg_restore|job/i);

      const failedReport = await repo.renderEmail({
        template: MailTemplate.RESTORE_REPORT,
        data: {
          ...drillData,
          result: 'failed',
          matched: 0,
          failure: 'The recovery key on this server didn’t unlock the backup.',
          stoppedAt: 'Unlock it with your recovery key',
        },
      });
      expect(failedReport.text).toContain('The recovery key on this server didn’t unlock the backup.');
      expect(failedReport.text).toContain('Stopped at “Unlock it with your recovery key”');
      expect(failedReport.text).toContain('Check the recovery key');
    });

    it('renders the TEST_EMAIL template with Frameleaf styling and typography', async () => {
      const rendered = await renderTemplate({
        template: MailTemplate.TEST_EMAIL,
        data: { displayName: 'Ada Lovelace', baseUrl: 'http://localhost' },
      });

      expect(rendered.html).toContain('<!DOCTYPE html PUBLIC');
      expect(rendered.text).toContain('test email');
      expect(rendered.html).toContain('font-size:16px');
      expect(rendered.html).toContain('padding:48px');
      expect(rendered.html).toContain('-apple-system');
      expect(rendered.html).not.toContain('Overpass');
      expect(rendered.html).not.toContain('fonts.gstatic.com');
      expect(rendered.html).not.toContain('fonts.googleapis.com');
      expect(rendered.html).toContain('Frameleaf');
    });

    it('loads the Frameleaf header logo from the configured server baseUrl', async () => {
      const rendered = await renderTemplate({
        template: MailTemplate.TEST_EMAIL,
        data: { displayName: 'Ada Lovelace', baseUrl: 'https://photos.example.com/' },
      });

      expect(rendered.html).toContain('src="https://photos.example.com/frameleaf/frameleaf-logo-light.png"');
      expect(rendered.html).toContain('alt="Frameleaf"');
      expect(rendered.html).not.toContain('immich-logo');
      expect(rendered.html).not.toContain('raw.githubusercontent.com');
    });

    it('omits legacy product branding and third-party app-store badges from rendered emails', async () => {
      const requests: EmailRenderInput[] = [
        { template: MailTemplate.TEST_EMAIL, data: { displayName: 'Ada Lovelace', baseUrl: 'http://localhost' } },
        {
          template: MailTemplate.WELCOME,
          data: { displayName: 'Ada Lovelace', username: 'lovelace', baseUrl: 'http://localhost' },
        },
      ];

      for (const req of requests) {
        const { html, text } = await renderTemplate(req);
        for (const content of [html, text]) {
          expect(content).not.toMatch(/immich/i);
          expect(content).not.toContain('play.google.com');
          expect(content).not.toContain('apps.apple.com');
        }
        expect(text).toContain('Frameleaf');
      }
    });

    it('omits links and instructs recipients to open Frameleaf when baseUrl is unset (FL-190)', async () => {
      const albumData = { albumName: 'Holiday', albumId: '123', recipientName: 'Jane' };
      const cases: Array<[EmailRenderInput, string]> = [
        [{ template: MailTemplate.TEST_EMAIL, data: { displayName: 'Ada Lovelace' } }, enStrings.no_link_test],
        [
          { template: MailTemplate.WELCOME, data: { displayName: 'Ada Lovelace', username: 'lovelace' } },
          enStrings.no_link_sign_in,
        ],
        [{ template: MailTemplate.ALBUM_INVITE, data: { ...albumData, senderName: 'John' } }, enStrings.no_link_album],
        [{ template: MailTemplate.ALBUM_UPDATE, data: albumData }, enStrings.no_link_album],
      ];

      for (const [req, expectedNotice] of cases) {
        const { html, text } = await renderTemplate(req);
        expect(text).toContain(expectedNotice);
        expect(html).not.toContain('href=');
        expect(html).not.toContain('undefined');
        expect(html).not.toMatch(/immich/i);
        expect(html).not.toContain('frameleaf-logo-light.png');
        expect(text).toContain('Frameleaf');
      }
    });

    it('strips the {baseUrl} placeholder from custom templates when baseUrl is unset (FL-190)', async () => {
      const { html, text } = await repo.renderEmail({
        template: MailTemplate.ALBUM_INVITE,
        data: { albumName: 'Holiday', albumId: '123', recipientName: 'Jane', senderName: 'John' },
        customTemplate: '{senderName} shared {albumName}: {baseUrl}/albums/{albumId}',
      });

      expect(text).toContain('John shared Holiday: /albums/123');
      expect(html).not.toContain('{baseUrl}');
      expect(text).toContain(enStrings.no_link_album);
    });

    describe('branding and custom greeting options (FL-426)', () => {
      const baseInvite = {
        albumName: 'Holiday',
        albumId: '123',
        recipientName: 'Jane',
        senderName: 'John',
        baseUrl: 'https://photos.example.com',
      };

      it('hides Frameleaf header branding across templates when showBranding is false', async () => {
        const requests: EmailRenderInput[] = [
          { template: MailTemplate.TEST_EMAIL, data: { displayName: 'Jane', baseUrl: baseInvite.baseUrl } },
          {
            template: MailTemplate.WELCOME,
            data: { displayName: 'Jane', username: 'jane', baseUrl: baseInvite.baseUrl },
          },
          { template: MailTemplate.ALBUM_INVITE, data: baseInvite },
          { template: MailTemplate.ALBUM_UPDATE, data: baseInvite },
          {
            template: MailTemplate.ITEM_SHARE,
            data: { ...baseInvite, count: 2, link: `${baseInvite.baseUrl}/sharing` },
          },
        ];

        for (const req of requests) {
          const withBranding = await renderTemplate(req);
          expect(withBranding.html).toContain('frameleaf-logo-light.png');

          const withoutBranding = await renderTemplate({
            ...req,
            data: { ...req.data, showBranding: false },
          } as EmailRenderInput);
          expect(withoutBranding.html).not.toContain('frameleaf-logo-light.png');
          expect(withoutBranding.html).not.toContain('alt="Frameleaf"');
        }

        const unbrandedNoUrl = await renderTemplate({
          template: MailTemplate.TEST_EMAIL,
          data: { displayName: 'Jane', showBranding: false },
        });
        expect(unbrandedNoUrl.html).not.toContain('text-2xl');
      });

      it('interpolates a custom firstLine as escaped plain text for invitations and item shares', async () => {
        const firstLine = 'Hi {recipientName}, <b>{senderName}</b> has  something\nfor you';
        const requests: EmailRenderInput[] = [
          { template: MailTemplate.ALBUM_INVITE, data: { ...baseInvite, firstLine } },
          { template: MailTemplate.ITEM_SHARE, data: { ...baseInvite, count: 1, firstLine } },
        ];

        for (const req of requests) {
          const { html, text } = await renderTemplate(req);
          expect(text).toContain('Hi Jane, <b>John</b> has something for you');
          expect(html).toContain('&lt;b&gt;John&lt;/b&gt;');
          expect(text).not.toContain('Hey Jane!');
        }
      });

      it('falls back to the standard greeting for blank firstLine and lets customTemplate take precedence', async () => {
        const blankFirstLine = await renderTemplate({
          template: MailTemplate.ALBUM_INVITE,
          data: { ...baseInvite, firstLine: ' \n ' },
        });
        expect(blankFirstLine.text).toContain('Hey Jane!');

        const customBody = await repo.renderEmail({
          template: MailTemplate.ALBUM_INVITE,
          data: { ...baseInvite, firstLine: 'Hi there' },
          customTemplate: 'Dear {recipientName}, see {albumName}',
        });
        expect(customBody.text).toContain('Dear Jane, see Holiday');
        expect(customBody.text).not.toContain('Hi there');
      });
    });

    it('renders the WELCOME template', async () => {
      const rendered = await renderTemplate({
        template: MailTemplate.WELCOME,
        data: { displayName: 'Ada Lovelace', username: 'lovelace', baseUrl: 'http://localhost' },
      });

      expect(rendered.html).toContain('<!DOCTYPE html PUBLIC');
      expect(rendered.text).toContain('A new account has been created for you');
    });

    it('renders the ALBUM_INVITE template', async () => {
      const invitePayload = {
        albumName: 'Summer Trip',
        albumId: 'album-99',
        senderName: 'Sam',
        recipientName: 'Alex',
        baseUrl: 'http://localhost',
      };
      const rendered = await renderTemplate({ template: MailTemplate.ALBUM_INVITE, data: invitePayload });

      expect(rendered.html).toContain('<!DOCTYPE html PUBLIC');
      expect(rendered.text).toContain('Summer Trip');
    });

    it('renders the ALBUM_UPDATE template', async () => {
      const updatePayload = {
        albumName: 'Winter Break',
        albumId: 'album-42',
        recipientName: 'Alex',
        baseUrl: 'http://localhost',
      };
      const rendered = await renderTemplate({ template: MailTemplate.ALBUM_UPDATE, data: updatePayload });

      expect(rendered.html).toContain('<!DOCTYPE html PUBLIC');
      expect(rendered.text).toContain('Winter Break');
    });

    describe('localized email catalogues (FL-1437)', () => {
      const catalogues: Record<string, Record<string, string>> = localeStrings;
      const basePayload = { baseUrl: undefined, displayName: 'Alice', showBranding: true };

      it('renders emails in a supported locale and falls back to English otherwise', async () => {
        const french = await renderTemplate({
          template: MailTemplate.TEST_EMAIL,
          data: { ...basePayload, locale: 'fr' },
        });
        expect(french.html).toContain('lang="fr"');
        expect(french.html).toContain('dir="ltr"');
        expect(french.text).toContain(catalogues.fr.test_body);
        expect(french.text).not.toContain(enStrings.test_body);

        for (const rtlLocale of ['ar', 'fa', 'ur']) {
          const rtl = await renderTemplate({
            template: MailTemplate.TEST_EMAIL,
            data: { ...basePayload, locale: rtlLocale },
          });
          expect(rtl.html).toContain(`lang="${rtlLocale}"`);
          expect(rtl.html).toContain('dir="rtl"');
          expect(rtl.text).toContain(catalogues[rtlLocale].test_body);
        }

        for (const unsupportedLocale of ['is', 'fr-CA', 'not a locale', undefined]) {
          const fallback = await renderTemplate({
            template: MailTemplate.TEST_EMAIL,
            data: { ...basePayload, locale: unsupportedLocale },
          });
          expect(fallback.html).toContain('lang="en"');
          expect(fallback.text).toContain(enStrings.test_body);
        }
      });

      it.each([
        'fr',
        'es',
        'de',
        'it',
        'pt',
        'nl',
        'pl',
        'sv',
        'da',
        'nb-NO',
        'zh-Hans',
        'hi',
        'ar',
        'bn',
        'ru',
        'id',
        'ur',
        'ja',
        'mr',
        'vi',
        'te',
        'tr',
        'sw',
        'fil',
        'ta',
        'zh-Hant',
        'fa',
        'ko',
        'ms',
        'th',
      ])('provides non-empty translations with matching placeholders for locale %s', (locale) => {
        const extractPlaceholders = (message: string) =>
          Array.from(message.matchAll(/\{(\w+)\}/g), ([, name]) => name).sort();

        for (const [key, sourceText] of Object.entries(enStrings)) {
          const localizedText = catalogues[locale]?.[key] ?? '';
          expect(localizedText.trim(), `${locale}.${key}`).not.toBe('');
          expect(extractPlaceholders(localizedText), `${locale}.${key}`).toEqual(extractPlaceholders(sourceText));
        }
      });
    });
  });
});
