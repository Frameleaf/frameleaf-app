import { describe, expect, it, vi } from 'vitest';
import { isPrivateIpv4, localHttpsOrigin, localHttpsPage, switchToLocalHttps } from '$lib/frameleaf/local-https';

const LOCAL = { suffix: 'u225vlzhsdlhwh4l.frameleaf.net', port: 2443 };
const SECURE = 'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443';

const place = (
  overrides: Partial<Record<'protocol' | 'hostname' | 'host' | 'pathname' | 'search' | 'hash', string>> = {},
) => ({
  protocol: 'http:',
  hostname: '192.168.1.10',
  host: `${overrides.hostname ?? '192.168.1.10'}:2283`,
  pathname: '/auth/login',
  search: '?continue=%2Falbums',
  hash: '#top',
  ...overrides,
});

const session = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
};

describe('secure address on the home network (FL-2371)', () => {
  it('knows a home-network IPv4 address from everything else', () => {
    for (const host of ['192.168.1.10', '10.0.0.7', '172.16.0.1', '172.31.255.254']) {
      expect(isPrivateIpv4(host)).toBe(true);
    }
    for (const host of [
      '172.32.0.1',
      '172.15.0.1',
      '8.8.8.8',
      '127.0.0.1',
      '192.168.1',
      '192.168.1.256',
      'localhost',
      'nas.local',
      '192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net',
      '[fd00::1]',
      '',
    ]) {
      expect(isPrivateIpv4(host)).toBe(false);
    }
  });

  it('names the secure address for a home address', () => {
    expect(localHttpsOrigin(LOCAL, '192.168.1.10')).toBe(SECURE);
    expect(localHttpsOrigin({ ...LOCAL, port: 443 }, '10.0.0.7')).toBe(
      'https://10-0-0-7.u225vlzhsdlhwh4l.frameleaf.net',
    );
    expect(localHttpsOrigin(null, '192.168.1.10')).toBeNull();
    expect(localHttpsOrigin(LOCAL, 'photos.example.com')).toBeNull();
    expect(localHttpsPage(LOCAL, place())).toBe(`${SECURE}/auth/login?continue=%2Falbums#top`);
    expect(localHttpsPage(LOCAL, place({ protocol: 'https:' }))).toBeNull();
  });

  it('moves to the same page at the secure address once it answers', async () => {
    const fetcher = vi.fn().mockResolvedValue({ type: 'opaque' });
    const replace = vi.fn();
    await expect(
      switchToLocalHttps(LOCAL, { place: place(), fetcher, replace, session: session(), base: '/api' }),
    ).resolves.toBe('switched');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe(`${SECURE}/api/server/ping`);
    expect(options).toMatchObject({ mode: 'no-cors', credentials: 'omit' });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(replace).toHaveBeenCalledWith(`${SECURE}/auth/login?continue=%2Falbums#top`);
  });

  it('pings under the base path the app is served at', async () => {
    const fetcher = vi.fn().mockResolvedValue({ type: 'opaque' });
    await switchToLocalHttps(LOCAL, {
      place: place({ pathname: '/photos/auth/login' }),
      fetcher,
      replace: vi.fn(),
      session: session(),
      base: '/photos/api',
    });
    expect(fetcher.mock.calls[0][0]).toBe(`${SECURE}/photos/api/server/ping`);
  });

  it('stays, and remembers for this tab, when the secure address does not answer', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const replace = vi.fn();
    const kept = session();
    const options = { place: place(), fetcher, replace, session: kept, base: '/api' };
    await expect(switchToLocalHttps(LOCAL, options)).resolves.toBe('unreachable');
    await expect(switchToLocalHttps(LOCAL, options)).resolves.toBe('unreachable');
    // asked once: the second page of the tab does not try again
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    // another home address of the same server is still tried
    await switchToLocalHttps(LOCAL, { ...options, place: place({ hostname: '10.0.0.7' }) });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['already on https', place({ protocol: 'https:', hostname: '192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net' }), LOCAL],
    ['https at the address itself', place({ protocol: 'https:' }), LOCAL],
    ['the server has no secure address', place(), null],
    ['the page is opened by name', place({ hostname: 'nas.local' }), LOCAL],
    ['the page is at a public address', place({ hostname: '203.0.113.7' }), LOCAL],
    ['a provider is returning a sign-in', place({ search: '?code=abc&state=def' }), LOCAL],
    ['a provider is returning an error', place({ search: '?state=def&error=access_denied' }), LOCAL],
    ['the remote address is handing a sign-in back', place({ hash: '#frameleafHandoff=abc' }), LOCAL],
  ])('never asks or moves when %s', async (_case, where, localHttps) => {
    const fetcher = vi.fn();
    const replace = vi.fn();
    await expect(
      switchToLocalHttps(localHttps, { place: where, fetcher, replace, session: session(), base: '/api' }),
    ).resolves.toBe('stay');
    expect(fetcher).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a whole address at this origin becomes its path, so the secure origin takes it',
      `?continue=${encodeURIComponent('http://192.168.1.10:2283/albums/1?view=grid#top')}&autoLaunch=0`,
      `?continue=${encodeURIComponent('/albums/1?view=grid#top')}&autoLaunch=0`,
    ],
    [
      'an address at another origin is left to be refused',
      `?continue=${encodeURIComponent('http://evil.example/albums')}`,
      `?continue=${encodeURIComponent('http://evil.example/albums')}`,
    ],
    [
      'the same address on another port is another origin',
      `?continue=${encodeURIComponent('http://192.168.1.10:9999/albums')}`,
      `?continue=${encodeURIComponent('http://192.168.1.10:9999/albums')}`,
    ],
    ['a path is carried as it is', '?continue=%2Falbums', '?continue=%2Falbums'],
    ['a protocol-relative target is not touched', '?continue=%2F%2Fevil.example', '?continue=%2F%2Fevil.example'],
    ['no target', '', ''],
  ])('carries where the sign-in goes next: %s', async (_case, search, carried) => {
    const replace = vi.fn();
    await switchToLocalHttps(LOCAL, {
      place: place({ search, hash: '' }),
      fetcher: vi.fn().mockResolvedValue({ type: 'opaque' }),
      replace,
      session: session(),
      base: '/api',
    });
    expect(replace).toHaveBeenCalledWith(`${SECURE}/auth/login${carried}`);
    expect(localHttpsPage(LOCAL, place({ search, hash: '' }))).toBe(`${SECURE}/auth/login${carried}`);
  });

  it('never moves, and remembers nothing, once the page that asked is gone', async () => {
    const abort = new AbortController();
    const replace = vi.fn();
    const kept = session();
    // the answer arrives after the page left
    let answer!: (value: unknown) => void;
    const late = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    const asked = switchToLocalHttps(LOCAL, {
      place: place(),
      fetcher: late as never,
      replace,
      session: kept,
      base: '/api',
      signal: abort.signal,
    });
    abort.abort();
    answer({ type: 'opaque' });
    await expect(asked).resolves.toBe('stay');
    expect(replace).not.toHaveBeenCalled();

    // the check itself is cancelled with the page, and that is not a failure of the address
    const fetcher = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    const second = new AbortController();
    const cancelled = switchToLocalHttps(LOCAL, {
      place: place(),
      fetcher: fetcher as never,
      replace,
      session: kept,
      base: '/api',
      signal: second.signal,
    });
    second.abort();
    await expect(cancelled).resolves.toBe('stay');
    expect(kept.values.size).toBe(0);
    expect(replace).not.toHaveBeenCalled();

    // and a page already gone asks nothing at all
    const never = vi.fn();
    await expect(
      switchToLocalHttps(LOCAL, { place: place(), fetcher: never, replace, session: kept, signal: second.signal }),
    ).resolves.toBe('stay');
    expect(never).not.toHaveBeenCalled();
  });

  it('still works when the browser gives the page no storage', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(
      switchToLocalHttps(LOCAL, { place: place(), fetcher, replace: vi.fn(), session: null, base: '/api' }),
    ).resolves.toBe('unreachable');
  });
});
