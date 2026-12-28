/**
 * FL-2476: the free secure address every Frameleaf server has at home (FL-2371, the web's
 * `local-https.ts`): the home address a.b.c.d also answers at `https://a-b-c-d.<label>.frameleaf.net:<port>`,
 * with a certificate every browser trusts.
 */
export const SECURE_ADDRESS_GUIDE =
  'https://frameleaf.app/docs/guides/remote-access#secure-address-on-your-home-network-free';
/** How long the secure address has to answer, as on the web's sign-in page. */
export const SECURE_PROBE_MS = 3000;

const HOME_IPV4 = /^(10\.\d+|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/;
/**
 * The suffix is told over plain http, so anything on the network could answer it. Only a
 * Frameleaf name is accepted: a made-up one can't send a sign-in to another site.
 */
const SUFFIX = /^[a-z\d](?:[a-z\d-]*[a-z\d])?\.frameleaf\.net$/;

const pathOf = (url: URL) =>
  url.pathname.replace(/\/+$/, '').replace(/\/api$/, '');

/**
 * The plain address of a home-network server as typed ("192.168.1.10:2283", with or without
 * http://), or null for anything else: an https:// address is used exactly as typed, and names such
 * as nas.local have no secure address.
 */
export function plainHomeAddress(input: string): string | null {
  const typed = input.trim();
  if (/^[a-z][\d+.a-z-]*:\/\//i.test(typed) && !/^http:\/\//i.test(typed))
    return null;
  try {
    const url = new URL(/^http:\/\//i.test(typed) ? typed : `http://${typed}`);
    if (
      !HOME_IPV4.test(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    return url.origin + pathOf(url);
  } catch {
    return null;
  }
}

/** Whether `secure` is the secure address of the server at the plain home address `plain`. */
export function isSecureAddressOf(secure: string, plain: string): boolean {
  if (!plain.startsWith('http://') || plainHomeAddress(plain) !== plain)
    return false;
  try {
    const [to, from] = [new URL(secure), new URL(plain)];
    const label = `${from.hostname.replaceAll('.', '-')}.`;
    return (
      to.protocol === 'https:' &&
      to.hostname.startsWith(label) &&
      SUFFIX.test(to.hostname.slice(label.length)) &&
      pathOf(to) === pathOf(from)
    );
  } catch {
    return false;
  }
}

/** The home address behind a plain or secure one ("192.168.1.10/path"), or null for any other. */
export function homeServerOf(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol === 'http:')
      return HOME_IPV4.test(url.hostname) ? url.hostname + pathOf(url) : null;
    const [label] = url.hostname.split('.');
    const plain = `http://${label.replaceAll('-', '.')}${pathOf(url)}`;
    return isSecureAddressOf(origin, plain) ? homeServerOf(plain) : null;
  } catch {
    return null;
  }
}

export type SecureAddress =
  /** It answers from this computer. */
  | { state: 'found'; origin: string }
  /** The server has one, but this network doesn't let this computer reach it. */
  | { state: 'blocked' }
  /** The server answered and has none (turned off, not ready yet, or an older version). */
  | { state: 'none' }
  /** Frameleaf didn't answer at the plain address. */
  | { state: 'silent' };

/**
 * Asks the server at a plain home address for its secure one, and checks that it answers from here.
 * Nothing about you is sent. Needs access to the plain address (its reply isn't readable without).
 */
export async function findSecureAddress(
  plain: string,
  transport: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<SecureAddress> {
  const init: RequestInit = {
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  };
  let config: unknown;
  try {
    const response = await transport(`${plain}/api/server/config`, {
      ...init,
      signal: AbortSignal.timeout(5000),
    });
    config = response.ok ? await response.json() : null;
  } catch {
    // not reachable, or not a server that speaks plain http
  }
  if (!config || typeof config !== 'object') {
    return { state: 'silent' };
  }
  const local = (
    config as {
      frameleaf?: { localHttps?: { suffix?: unknown; port?: unknown } | null };
    } | null
  )?.frameleaf?.localHttps;
  const port = local?.port;
  if (
    typeof local?.suffix !== 'string' ||
    !Number.isInteger(port) ||
    (port as number) < 1 ||
    (port as number) > 65535
  )
    return { state: 'none' };
  const from = new URL(plain);
  const origin = `https://${from.hostname.replaceAll('.', '-')}.${local.suffix}${port === 443 ? '' : `:${String(port)}`}${pathOf(from)}`;
  if (!isSecureAddressOf(origin, plain)) return { state: 'none' };
  try {
    // An answer nobody can read is enough: the name resolved and the certificate was accepted.
    await transport(`${origin}/api/server/ping`, {
      ...init,
      mode: 'no-cors',
      // a no-cors request may only follow redirects; the reply is never read
      redirect: 'follow',
      signal: AbortSignal.timeout(SECURE_PROBE_MS),
    });
  } catch {
    return { state: 'blocked' };
  }
  return { state: 'found', origin };
}
