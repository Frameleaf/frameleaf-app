/**
 * The secure address on the home network (FL-2371): every server answers
 * `https://<a-b-c-d>.<suffix>:<port>` for its home address a.b.c.d, with a certificate of its own.
 * A page opened at the plain, unencrypted address a.b.c.d checks that the secure one works from this
 * device, and moves there before a password is typed.
 */
import { apiBase } from '$lib/utils/base-path';

export type LocalHttps = { suffix: string; port: number } | null | undefined;

export const LOCAL_HTTPS_GUIDE =
  'https://frameleaf.app/docs/guides/remote-access#secure-address-on-your-home-network-free';

/** How long the check waits for the secure address to answer. */
export const LOCAL_HTTPS_PROBE_MS = 3000;

const UNREACHABLE_KEY = 'frameleaf.localHttpsUnreachable';

/** A home-network IPv4 address as typed in the address bar (10/8, 172.16/12, 192.168/16). */
export const isPrivateIpv4 = (hostname: string): boolean => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) {
    return false;
  }
  const [a, b, c, d] = match.slice(1).map(Number);
  if ([a, b, c, d].some((part) => part > 255)) {
    return false;
  }
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};

/** The secure origin for a home address, or null when the address is not one or there is none. */
export const localHttpsOrigin = (localHttps: LocalHttps, hostname: string): string | null =>
  localHttps && isPrivateIpv4(hostname)
    ? `https://${hostname.replaceAll('.', '-')}.${localHttps.suffix}${localHttps.port === 443 ? '' : `:${localHttps.port}`}`
    : null;

type Place = Pick<Location, 'protocol' | 'hostname' | 'pathname' | 'search' | 'hash'>;

/** The page this one is, at the secure address; null when this page is not at a plain home address. */
export const localHttpsPage = (localHttps: LocalHttps, place: Place): string | null => {
  const origin = place.protocol === 'http:' ? localHttpsOrigin(localHttps, place.hostname) : null;
  return origin ? `${origin}${place.pathname}${place.search}${place.hash}` : null;
};

/**
 * A sign-in that is coming back from somewhere (a provider's `code`, a handoff from the remote
 * address) finishes where it started: what it kept for the return is kept per address.
 */
const isReturning = (place: Place) =>
  /[?&](code|error)=/.test(place.search) || place.hash.includes('frameleafHandoff=');

const storage = () => {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
};

export type LocalHttpsSwitch = 'switched' | 'unreachable' | 'stay';

export type LocalHttpsSwitchOptions = {
  place?: Place;
  fetcher?: typeof fetch;
  replace?: (url: string) => void;
  session?: Pick<Storage, 'getItem' | 'setItem'> | null;
  base?: string;
};

/**
 * Move this page to the secure address when it answers from this device. An opaque answer to the
 * ping is enough: it means the name resolved, the certificate was accepted and the server is there.
 * A failure is remembered for this tab, so the address is not tried again on every page.
 */
export const switchToLocalHttps = async (
  localHttps: LocalHttps,
  {
    place = location,
    fetcher = fetch,
    replace = (url) => location.replace(url),
    session = storage(),
    base = apiBase(),
  }: LocalHttpsSwitchOptions = {},
): Promise<LocalHttpsSwitch> => {
  const origin = place.protocol === 'http:' ? localHttpsOrigin(localHttps, place.hostname) : null;
  if (!origin || isReturning(place)) {
    return 'stay';
  }
  if (session?.getItem(UNREACHABLE_KEY) === origin) {
    return 'unreachable';
  }
  try {
    await fetcher(`${origin}${base}/server/ping`, {
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(LOCAL_HTTPS_PROBE_MS),
    });
  } catch {
    try {
      session?.setItem(UNREACHABLE_KEY, origin);
    } catch {
      // without storage the address is tried again on the next page
    }
    return 'unreachable';
  }
  replace(`${origin}${place.pathname}${place.search}${place.hash}`);
  return 'switched';
};
