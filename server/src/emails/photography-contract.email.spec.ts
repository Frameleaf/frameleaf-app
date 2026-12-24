import { render } from '@react-email/render';
import { createElement } from 'react';
import { clientPlainText } from 'src/emails/components/plain-text.js';
import GalleryInviteEmail from 'src/emails/gallery-invite.email.js';
import { PhotographyCampaignEmail } from 'src/emails/photography-campaign.email.js';
import PhotographyContractEmail from 'src/emails/photography-contract.email.js';
import { GalleryInviteEmailProps } from 'src/repositories/email.repository.js';

// FL-2059: a client's private token may sit inside a link's address, never in text the reader can see.
const token = 'f0'.repeat(32);
const visible = (html: string) => {
  let stripped = html;
  let previous = '';
  while (stripped !== previous) {
    previous = stripped;
    stripped = stripped.replaceAll(/<(style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  }
  previous = '';
  while (stripped !== previous) {
    previous = stripped;
    stripped = stripped.replaceAll(/<[^>]*>/g, ' ');
  }
  return stripped.replaceAll(/&[^;]+;/g, ' ');
};

it.each([
  [
    'contract',
    createElement(PhotographyContractEmail, {
      studioName: 'Cedar & Light',
      color: '#577059',
      heading: 'Portrait agreement',
      body: 'Review the agreement and sign it online.',
      button: 'Review and sign',
      url: `https://photos.example.test/photography/sign/${token}`,
    }),
  ],
  [
    'invoice',
    createElement(PhotographyContractEmail, {
      studioName: 'Cedar & Light',
      color: '#577059',
      heading: 'Invoice INV-0001',
      body: '$100.00 is due by January 1, 2027.',
      button: 'View invoice',
      url: `https://photos.example.test/photography/pay/${token}`,
    }),
  ],
  [
    'gallery invite',
    createElement(GalleryInviteEmail, {
      ...(GalleryInviteEmail as unknown as { PreviewProps: GalleryInviteEmailProps }).PreviewProps,
      link: `https://photos.example.test/photography/gallery/00000000-0000-4000-8000-000000000001#invitation=${token}`,
    }),
  ],
  [
    'campaign',
    createElement(PhotographyCampaignEmail, {
      studioName: 'Cedar & Light',
      subject: 'Mini sessions',
      body: 'Book a spot.',
      color: '#577059',
      unsubscribeUrl: `https://photos.example.test/api/photography/unsubscribe/${token}`,
    }),
  ],
])('keeps the %s token inside the link, out of the visible HTML and the plain text', async (_name, email) => {
  const html = await render(email);
  expect(html).toContain(`${token}"`);
  expect(visible(html)).not.toContain(token);
  const text = clientPlainText(html);
  expect(text).not.toContain(token);
  expect(text).not.toMatch(/https?:\/\//);
});
