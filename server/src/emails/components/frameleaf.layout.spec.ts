import { render } from '@react-email/render';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { Text } from 'react-email';
import { describe, expect, it } from 'vitest';
import AlbumInviteEmail from 'src/emails/album-invite.email.js';
import AlbumUpdateEmail from 'src/emails/album-update.email.js';
import AutomationMessageEmail from 'src/emails/automation-message.email.js';
import { FrameleafLayout } from 'src/emails/components/frameleaf.layout.js';
import GalleryInviteEmail from 'src/emails/gallery-invite.email.js';
import ItemShareEmail from 'src/emails/item-share.email.js';
import LegacyContactEmail from 'src/emails/legacy-contact.email.js';
import { NewSignInEmail } from 'src/emails/new-sign-in.email.js';
import PasswordLinkEmail from 'src/emails/password-link.email.js';
import { PhotographyCampaignEmail } from 'src/emails/photography-campaign.email.js';
import PhotographyContractEmail from 'src/emails/photography-contract.email.js';
import MiniSessionEmail from 'src/emails/photography-mini-session.email.js';
import PrintSaleEmail from 'src/emails/photography-print-sale.email.js';
import ReviewRequestEmail from 'src/emails/photography-review-request.email.js';
import { RestoreReportEmail } from 'src/emails/restore-report.email.js';
import SignInReminderEmail from 'src/emails/sign-in-reminder.email.js';
import StudioInquiryEmail from 'src/emails/studio-inquiry.email.js';
import TestEmail from 'src/emails/test.email.js';
import WelcomeEmail from 'src/emails/welcome.email.js';

const EMAILS_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

const EXTERNAL_FONT_HOSTS = [
  /fonts\.gstatic\.com/i,
  /fonts\.googleapis\.com/i,
  /fonts\.bunny\.net/i,
  /use\.typekit\.net/i,
  /use\.fontawesome\.com/i,
];

const EXTERNAL_FONT_PATTERNS = [
  ...EXTERNAL_FONT_HOSTS,
  /@font-face/i,
  /url\(\s*['"]?https?:\/\//i,
  /<link\b[^>]*rel\s*=\s*['"]?stylesheet/i,
  /https?:\/\/[^\s'"<>)]+\.(?:woff2?|ttf|otf|eot)(?:[?#][^\s'"<>)]*)?/i,
];

const collectEmailSourceFiles = (dir: string): string[] => {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectEmailSourceFiles(fullPath));
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.spec.ts')) {
      results.push(fullPath);
    }
  }
  return results;
};

describe('FrameleafLayout fonts (FL-2518)', () => {
  it('uses local/system sans and monospace font stacks without loading external fonts', async () => {
    const html = await render(
      createElement(FrameleafLayout, {
        preview: 'Preview',
        baseUrl: 'https://photos.example.com',
        children: [
          createElement(Text, { key: 'sans', className: 'font-sans' }, 'Body text'),
          createElement(Text, { key: 'mono', className: 'font-mono' }, 'Code text'),
        ],
      }),
    );

    expect(html).toContain('-apple-system');
    expect(html).toContain('sans-serif');
    expect(html).toContain('ui-monospace');
    expect(html).toContain('monospace');
    expect(html).not.toMatch(/overpass/i);

    for (const pattern of EXTERNAL_FONT_PATTERNS) {
      expect(html).not.toMatch(pattern);
    }
  });

  it.each([
    ['TestEmail', createElement(TestEmail, { displayName: 'Ada', baseUrl: 'https://photos.example.com' })],
    [
      'WelcomeEmail',
      createElement(WelcomeEmail, { displayName: 'Ada', username: 'ada', baseUrl: 'https://photos.example.com' }),
    ],
    [
      'AlbumInviteEmail',
      createElement(AlbumInviteEmail, {
        albumName: 'Holiday',
        albumId: 'album-1',
        senderName: 'Sam',
        recipientName: 'Ada',
        baseUrl: 'https://photos.example.com',
      }),
    ],
    [
      'AlbumUpdateEmail',
      createElement(AlbumUpdateEmail, {
        albumName: 'Holiday',
        albumId: 'album-1',
        recipientName: 'Ada',
        baseUrl: 'https://photos.example.com',
      }),
    ],
    [
      'ItemShareEmail',
      createElement(ItemShareEmail, {
        senderName: 'Sam',
        recipientName: 'Ada',
        count: 3,
        baseUrl: 'https://photos.example.com',
        link: 'https://photos.example.com/sharing',
      }),
    ],
    [
      'PasswordLinkEmail',
      createElement(PasswordLinkEmail, {
        displayName: 'Ada',
        username: 'ada',
        senderName: 'Sam',
        isNew: true,
        baseUrl: 'https://photos.example.com',
        link: 'https://photos.example.com/auth/choose-password',
      }),
    ],
    [
      'SignInReminderEmail',
      createElement(SignInReminderEmail, {
        displayName: 'Ada',
        senderName: 'Sam',
        baseUrl: 'https://photos.example.com',
        link: 'https://photos.example.com/settings',
      }),
    ],
    [
      'NewSignInEmail',
      createElement(NewSignInEmail, {
        kind: 'new-device',
        device: 'Safari on iOS',
        place: 'Home',
        time: '2026-11-09T21:30:00.000Z',
        baseUrl: 'https://photos.example.com',
      }),
    ],
    [
      'AutomationMessageEmail',
      createElement(AutomationMessageEmail, {
        title: 'Backup completed',
        message: 'All photos backed up.',
        baseUrl: 'https://photos.example.com',
      }),
    ],
    [
      'RestoreReportEmail',
      createElement(RestoreReportEmail, {
        baseUrl: 'https://photos.example.com',
        result: 'passed',
        source: 'Frameleaf Cloud',
        ranAt: 'Sunday, November 8, 2026 at 3:40 AM',
        backupFrom: 'Sunday, November 8, 2026 at 2:00 AM',
        sample: 500,
        matched: 500,
        duration: '6 minutes 12 seconds',
        failure: null,
        stoppedAt: null,
        link: '/user-settings?area=backups&section=restore&drill=abc',
      }),
    ],
    [
      'StudioInquiryEmail',
      createElement(StudioInquiryEmail, {
        studioName: 'Cedar & Light',
        kind: 'inquiry',
        name: 'Ada',
        email: 'ada@example.com',
        date: '2026-12-01',
        type: 'Portrait',
        message: 'Hello',
        baseUrl: 'https://photos.example.com',
      }),
    ],
    [
      'GalleryInviteEmail',
      createElement(GalleryInviteEmail, {
        studioName: 'Cedar & Light',
        recipientName: 'Ada',
        galleryTitle: 'Autumn',
        link: 'https://photos.example.com/photography/gallery/1',
        baseUrl: 'https://photos.example.com',
      }),
    ],
    [
      'LegacyContactEmail',
      createElement(LegacyContactEmail, {
        baseUrl: 'https://photos.example.com',
        title: 'test_preview',
        body: 'test_body',
        values: {},
      }),
    ],
    [
      'PhotographyCampaignEmail',
      createElement(PhotographyCampaignEmail, {
        studioName: 'Cedar & Light',
        subject: 'Autumn sessions',
        body: 'Book now.',
        color: '#4250AF',
        unsubscribeUrl: 'https://photos.example.com/api/photography/unsubscribe/token',
      }),
    ],
    [
      'MiniSessionEmail',
      createElement(MiniSessionEmail, {
        studioName: 'Cedar & Light',
        subject: 'Mini sessions',
        body: 'Book now.',
        color: '#4250AF',
        unsubscribeUrl: 'https://photos.example.com/api/photography/unsubscribe/token',
      }),
    ],
    [
      'PrintSaleEmail',
      createElement(PrintSaleEmail, {
        studioName: 'Cedar & Light',
        subject: 'Print sale',
        body: 'Order prints.',
        color: '#4250AF',
        unsubscribeUrl: 'https://photos.example.com/api/photography/unsubscribe/token',
      }),
    ],
    [
      'ReviewRequestEmail',
      createElement(ReviewRequestEmail, {
        studioName: 'Cedar & Light',
        subject: 'Leave a review',
        body: 'Share feedback.',
        color: '#4250AF',
        unsubscribeUrl: 'https://photos.example.com/api/photography/unsubscribe/token',
      }),
    ],
    [
      'PhotographyContractEmail',
      createElement(PhotographyContractEmail, {
        studioName: 'Cedar & Light',
        color: '#4250AF',
        heading: 'Portrait agreement',
        body: 'Review and sign.',
        button: 'Review and sign',
        url: 'https://photos.example.com/photography/sign/token',
      }),
    ],
  ])('renders %s with no external font URLs or Overpass references', async (_name, element) => {
    const html = await render(element);
    expect(html).not.toMatch(/overpass/i);
    for (const pattern of EXTERNAL_FONT_PATTERNS) {
      expect(html).not.toMatch(pattern);
    }
  });

  it('contains no external font URLs or webFont loaders in any email template source file', () => {
    const files = collectEmailSourceFiles(EMAILS_DIR);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const pattern of [...EXTERNAL_FONT_PATTERNS, /\bwebFont\b/, /<Font\b/]) {
        expect(source, file).not.toMatch(pattern);
      }
    }
  });
});
