/**
 * The OAuth redirect URI the Frameleaf app signs in with (FL-131), for the Authentication settings to
 * show what an identity provider must allow.
 *
 * Mirrors the server (`frameleafRedirectUri` in `server/src/services/auth.service.ts`): without the
 * mobile redirect override the app uses its custom-scheme callback. With the override, an address
 * that is this server's `…/oauth/frameleaf-mobile-redirect` is used as is, and an older
 * `…/oauth/mobile-redirect` maps to that sibling. For any other address the server refuses app
 * sign-in with setup guidance, so the page says so (undefined) before anyone tries.
 */

export const FRAMELEAF_APP_CALLBACK = 'frameleaf-auth:///oauth-callback';

const FRAMELEAF_MOBILE_REDIRECT_PATH = '/oauth/frameleaf-mobile-redirect';
const LEGACY_MOBILE_REDIRECT_PATH = /\/oauth\/mobile-redirect\/?$/;

export function appCallback(overrideEnabled: boolean, mobileRedirectUri: string): string | undefined {
  // Like the server (`resolveRedirectUri`), an override with no address is not applied.
  if (!overrideEnabled || !mobileRedirectUri) {
    return FRAMELEAF_APP_CALLBACK;
  }

  let url: URL | undefined;
  try {
    url = new URL(mobileRedirectUri);
  } catch {
    return undefined;
  }
  if (url.pathname.replace(/\/$/, '').endsWith(FRAMELEAF_MOBILE_REDIRECT_PATH)) {
    // already the forwarder
  } else if (LEGACY_MOBILE_REDIRECT_PATH.test(url.pathname)) {
    url.pathname = url.pathname.replace(LEGACY_MOBILE_REDIRECT_PATH, () => FRAMELEAF_MOBILE_REDIRECT_PATH);
  } else {
    return undefined;
  }
  url.search = '';
  url.hash = '';
  return url.href;
}

/** FL-2298: an address a person is sent to. Only http(s) is kept by the server and offered to people. */
export const isWebAddress = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
};

export type OAuthAddressField = 'issuerUrl' | 'endSessionEndpoint' | 'accountManagementUrl';

/**
 * FL-2298: the sign-in addresses typed in a form the server would refuse, so the page marks them before
 * Review changes. An empty one is left to the page (the provider address is needed, the others are optional).
 */
export const oauthAddressProblems = (oauth: {
  issuerUrl: string;
  endSessionEndpoint: string;
  accountManagementUrl?: string | null;
}): OAuthAddressField[] =>
  (['issuerUrl', 'endSessionEndpoint', 'accountManagementUrl'] as const).filter((field) => {
    const value = oauth[field] ?? '';
    return value !== '' && !isWebAddress(value);
  });
