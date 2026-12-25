import { BadRequestException as BadReqErr } from '@nestjs/common';
import { expect, suite, test } from 'vitest';
import { decodeSearchCursor as decodeCursor, encodeSearchCursor as encodeCursor } from 'src/utils/search-cursor.js';

const toBase64UrlJson = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString('base64url');

suite('search cursor utilities', () => {
  suite('encodeSearchCursor', () => {
    test('outputs a URL-safe base64 token', () => expect(encodeCursor(250)).toMatch(/^[\w-]+$/));
    test('round-trips non-negative integer offsets', () => {
      for (const offset of [0, 1, 250, 1_000_000]) {
        expect(decodeCursor(encodeCursor(offset))).toEqual({ offset });
      }
    });
  });
  test('carries the size of the first page', () =>
    expect(decodeCursor(encodeCursor(120, 90))).toEqual({ offset: 120, lead: 90 }));
  suite('decodeSearchCursor', () => {
    test('defaults to offset 0 when cursor is omitted', () => expect(decodeCursor(undefined)).toEqual({ offset: 0 }));
    const malformedCursors: Array<[string, string]> = [
      ['an empty string', ''],
      ['non-base64url characters', '!!!not-base64!!!'],
      ['base64url encoding non-JSON bytes', Buffer.from('not json').toString('base64url')],
      ['a JSON object missing offset', toBase64UrlJson({})],
      ['a primitive JSON number', toBase64UrlJson(42)],
      ['a JSON null payload', toBase64UrlJson(null)],
      ['a negative offset value', toBase64UrlJson({ offset: -1 })],
      ['a non-integer offset value', toBase64UrlJson({ offset: 1.5 })],
      ['a first page of no results', toBase64UrlJson({ offset: 5, lead: 0 })],
      ['a string offset value', toBase64UrlJson({ offset: '5' })],
    ];
    test.each(malformedCursors)('throws BadRequestException for %s', (_description, rawCursor) =>
      expect(() => decodeCursor(rawCursor)).toThrowError(new BadReqErr('Invalid cursor')),
    );
  });
});
