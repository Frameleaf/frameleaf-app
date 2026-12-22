import { appCallback, FRAMELEAF_APP_CALLBACK, oauthAddressProblems } from '$lib/frameleaf/oauth-callbacks';

describe('appCallback (FL-131)', () => {
  it('uses the app scheme without an applied override', () => {
    expect(appCallback(false, 'https://photos.example.com/api/oauth/frameleaf-mobile-redirect')).toBe(
      FRAMELEAF_APP_CALLBACK,
    );
    expect(appCallback(true, '')).toBe(FRAMELEAF_APP_CALLBACK);
  });

  it('uses a Frameleaf forwarder override as is', () => {
    expect(appCallback(true, 'https://photos.example.com/api/oauth/frameleaf-mobile-redirect?x=1#y')).toBe(
      'https://photos.example.com/api/oauth/frameleaf-mobile-redirect',
    );
  });

  it('maps an older mobile-redirect override to its Frameleaf sibling', () => {
    expect(appCallback(true, 'https://photos.example.com/api/oauth/mobile-redirect/?x=1#y')).toBe(
      'https://photos.example.com/api/oauth/frameleaf-mobile-redirect',
    );
  });

  it('refuses any other override, like the server', () => {
    expect(appCallback(true, 'https://auth.example.com/callback')).toBeUndefined();
    expect(appCallback(true, ' '.repeat(3))).toBeUndefined();
  });
});

describe('oauthAddressProblems (FL-2298)', () => {
  const oauth = { issuerUrl: 'https://id.example.com', endSessionEndpoint: '', accountManagementUrl: '' };

  it('accepts http(s) addresses and leaves empty ones to the page', () => {
    expect(oauthAddressProblems(oauth)).toEqual([]);
    expect(oauthAddressProblems({ ...oauth, issuerUrl: '' })).toEqual([]);
  });

  it('marks addresses the server refuses or never offers', () => {
    expect(
      oauthAddressProblems({
        issuerUrl: 'not a url',
        endSessionEndpoint: 'javascript:alert(1)',
        accountManagementUrl: 'ftp://example.com/x',
      }),
    ).toEqual(['issuerUrl', 'endSessionEndpoint', 'accountManagementUrl']);
  });
});
