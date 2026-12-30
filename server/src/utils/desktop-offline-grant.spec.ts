import {
  DESKTOP_OFFLINE_GRANT_PREFIX,
  isAllowedDesktopOfflineRoute,
  isDesktopOfflineGrantToken,
} from 'src/utils/desktop-offline-grant.js';

const UUID = '11111111-2222-4333-8444-555555555555';
const VALID_TOKEN = `${DESKTOP_OFFLINE_GRANT_PREFIX}${'A'.repeat(43)}`;

describe('desktop-offline-grant helpers', () => {
  describe('isDesktopOfflineGrantToken', () => {
    it('accepts properly formatted flo_ tokens and rejects session, OAuth, and malformed tokens', () => {
      expect(isDesktopOfflineGrantToken(VALID_TOKEN)).toBe(true);
      expect(isDesktopOfflineGrantToken(`${DESKTOP_OFFLINE_GRANT_PREFIX}${'aZ09_-'.repeat(7)}a`)).toBe(true);
      expect(isDesktopOfflineGrantToken(`fla_${'A'.repeat(43)}`)).toBe(false);
      expect(isDesktopOfflineGrantToken('plain-session-token')).toBe(false);
      expect(isDesktopOfflineGrantToken(`${DESKTOP_OFFLINE_GRANT_PREFIX}short`)).toBe(false);
      expect(isDesktopOfflineGrantToken(`${DESKTOP_OFFLINE_GRANT_PREFIX}${'A'.repeat(44)}`)).toBe(false);
      expect(isDesktopOfflineGrantToken(`${DESKTOP_OFFLINE_GRANT_PREFIX}${'A'.repeat(42)}+`)).toBe(false);
      expect(isDesktopOfflineGrantToken(null)).toBe(false);
      expect(isDesktopOfflineGrantToken(undefined)).toBe(false);
    });
  });

  describe('isAllowedDesktopOfflineRoute', () => {
    it.each([
      ['GET', '/api/desktop/capabilities'],
      ['GET', '/api/users/me'],
      ['GET', '/api/albums'],
      ['GET', `/api/albums/${UUID}`],
      ['GET', `/api/albums/${UUID.toUpperCase()}/items`],
      ['POST', '/api/search/metadata'],
      ['GET', `/api/assets/${UUID}`],
      ['GET', `/api/assets/${UUID}/original`],
    ])('allows %s %s', (method, uri) => {
      expect(isAllowedDesktopOfflineRoute(method, uri)).toBe(true);
      expect(isAllowedDesktopOfflineRoute(method.toLowerCase(), uri)).toBe(true);
    });

    it.each([
      ['POST', '/api/auth/session/unlock'],
      ['POST', '/api/auth/session/lock'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/auth/status'],
      ['POST', '/api/desktop/offline-grant'],
      ['POST', '/api/desktop/devices/session'],
      ['POST', '/api/albums'],
      ['DELETE', `/api/albums/${UUID}`],
      ['PUT', `/api/assets/${UUID}`],
      ['DELETE', '/api/assets'],
      ['POST', '/api/assets'],
      ['GET', `/api/assets/${UUID}/thumbnail`],
      ['GET', '/api/people'],
      ['GET', '/api/timeline/buckets'],
      ['GET', '/api/admin/users'],
      ['GET', '/api/socket.io'],
      ['GET', `/api/albums/${UUID}/../admin`],
      ['GET', '/api/albums/not-a-uuid'],
      ['GET', '/api/search/metadata'],
      ['POST', '/api/albums'],
      [undefined, '/api/albums'],
      ['HEAD', `/api/assets/${UUID}/original`],
    ])('refuses %s %s', (method, uri) => {
      expect(isAllowedDesktopOfflineRoute(method, uri)).toBe(false);
    });
  });
});
