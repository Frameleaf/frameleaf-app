import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fromChecksum, getAppVersionFromUA, getUserAgentDetails } from 'src/utils/request.js';

describe('request utilities', () => {
  describe('fromChecksum', () => {
    const digestSha1 = createHash('sha1').update('hello').digest();
    const digestSha256 = createHash('sha256').update('hello').digest();

    const decodingCases: Array<{
      label: string;
      encoded: string;
      expected: Buffer;
      byteLength: number;
    }> = [
      { label: 'SHA-1 hex (40 chars)', encoded: digestSha1.toString('hex'), expected: digestSha1, byteLength: 20 },
      {
        label: 'SHA-1 base64 (28 chars)',
        encoded: digestSha1.toString('base64'),
        expected: digestSha1,
        byteLength: 20,
      },
      {
        label: 'SHA-256 hex (64 chars)',
        encoded: digestSha256.toString('hex'),
        expected: digestSha256,
        byteLength: 32,
      },
      {
        label: 'SHA-256 base64 (44 chars)',
        encoded: digestSha256.toString('base64'),
        expected: digestSha256,
        byteLength: 32,
      },
    ];

    it.each(decodingCases)('decodes $label into a $byteLength-byte buffer', ({ encoded, expected, byteLength }) => {
      const decoded = fromChecksum(encoded);
      expect(decoded.equals(expected)).toBe(true);
      expect(decoded.length).toBe(byteLength);
    });

    it('keeps SHA-1 and SHA-256 digests distinct', () => {
      expect(fromChecksum(digestSha1.toString('hex')).equals(digestSha256)).toBe(false);
      expect(fromChecksum(digestSha256.toString('hex')).equals(digestSha1)).toBe(false);
    });
  });

  describe('getAppVersionFromUA', () => {
    it.each(['android', 'ios', 'unknown'])('extracts the Frameleaf version for %s', (platform) => {
      expect(getAppVersionFromUA(`frameleaf-${platform}/3.2.0`)).toBe('3.2.0');
    });

    const rejectedAgents = [
      '',
      'frameleaf-ios/',
      'frameleaf-desktop/3.2.0',
      'Frameleaf-ios/3.2.0',
      'frameleaf-iOS/3.2.0',
      'prefix frameleaf-ios/3.2.0',
      'frameleaf-ios/3.2.0\nextra',
      'immich-ios/',
      'immich-iOS/3.2.0',
      'Immich_ios_3.2.0',
    ];

    it.each(rejectedAgents)('returns null for unsupported user agent %j', (ua) => {
      expect(getAppVersionFromUA(ua)).toBeNull();
    });

    it.each(['android', 'ios', 'unknown'])('extracts version from slash-delimited compat UA for %s', (platform) => {
      expect(getAppVersionFromUA(`immich-${platform}/1.123.4`)).toBe('1.123.4');
    });

    it.each(['Android', 'iOS', 'Unknown'])(
      'extracts version from underscore-delimited legacy UA for %s',
      (platform) => {
        expect(getAppVersionFromUA(`Immich_${platform}_1.123.4`)).toBe('1.123.4');
      },
    );
  });

  describe('getUserAgentDetails', () => {
    it('parses Frameleaf user-agent version alongside fallback device headers', () => {
      expect(
        getUserAgentDetails({ 'user-agent': 'frameleaf-ios/3.2.0', devicemodel: 'phone', devicetype: 'iOS' }),
      ).toEqual({
        deviceType: 'phone',
        deviceOS: 'iOS',
        appVersion: '3.2.0',
        browserFamily: undefined,
        deviceOSFamily: 'iOS',
      });
    });

    it.each([
      ['immich-ios/1.123.4', 'iOS'],
      ['immich-android/1.123.4', 'Android'],
    ])('detects OS family for %s', (ua, expectedFamily) => {
      expect(getUserAgentDetails({ 'user-agent': ua }).deviceOSFamily).toBe(expectedFamily);
    });

    it('returns empty device fields when headers are omitted', () => {
      expect(getUserAgentDetails({})).toEqual({
        deviceType: '',
        deviceOS: '',
        appVersion: null,
        browserFamily: undefined,
        deviceOSFamily: undefined,
      });
    });
  });
});
