import { toPlainText } from '@react-email/render';

/**
 * FL-2059: the plain-text part of a client email. Its links carry the client's private token (sign, pay,
 * gallery invitation, unsubscribe), which belongs inside the link alone: plain text keeps a link's words and
 * leaves its address out, so the token is never readable in a text view or an inbox preview.
 */
export const clientPlainText = (html: string) =>
  toPlainText(html, { selectors: [{ selector: 'a', options: { ignoreHref: true } }] });
