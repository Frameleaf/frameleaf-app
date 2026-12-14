import {
  allowedOrigins,
  cookieRequestAllowed,
  requestHosts,
  websocketOriginAllowed,
} from 'src/utils/websocket-origin.js';

describe('websocket origin allow-list (FL-161)', () => {
  const origins = allowedOrigins([
    'https://photos.example.com/',
    'https://r.k3v9.frameleaf.net',
    null,
    '',
    'not a url',
    'ftp://files.example.com',
  ]);
  const hosts = requestHosts({ host: '192.168.1.10:2283' });

  it('normalizes the configured origins and drops what is not an http address', () => {
    expect(origins).toEqual(['https://photos.example.com', 'https://r.k3v9.frameleaf.net']);
  });

  it('accepts a page on the address the request was sent to', () => {
    expect(websocketOriginAllowed('http://192.168.1.10:2283', { hosts, origins })).toBe(true);
  });

  it('accepts the external domain and the published Frameleaf names', () => {
    expect(websocketOriginAllowed('https://photos.example.com', { hosts, origins })).toBe(true);
    expect(websocketOriginAllowed('https://r.k3v9.frameleaf.net', { hosts, origins })).toBe(true);
  });

  it('accepts the host a reverse proxy forwarded', () => {
    const proxied = requestHosts({ host: 'frameleaf-server:2283', 'x-forwarded-host': 'Photos.Home.Lan' });
    expect(websocketOriginAllowed('https://photos.home.lan', { hosts: proxied, origins: [] })).toBe(true);
  });

  it('refuses any other page, a null origin and a look-alike', () => {
    expect(websocketOriginAllowed('https://evil.example', { hosts, origins })).toBe(false);
    expect(websocketOriginAllowed('null', { hosts, origins })).toBe(false);
    expect(websocketOriginAllowed('https://photos.example.com.evil.example', { hosts, origins })).toBe(false);
    // eslint-disable-next-line unicorn/prefer-https -- the page's own host over plain HTTP is another origin, refused
    expect(websocketOriginAllowed('http://photos.example.com', { hosts, origins })).toBe(false);
    expect(websocketOriginAllowed('http://192.168.1.10:9999', { hosts, origins })).toBe(false);
  });

  it('leaves a handshake without an origin (an app, not a web page) to authentication', () => {
    expect(websocketOriginAllowed(undefined, { hosts, origins })).toBe(true);
  });
});

describe('cookieRequestAllowed', () => {
  const host = '192.168.1.10:2283';
  const nas = 'nas.home';
  const origins = ['https://photos.example.com'];

  it.each([
    ['the app itself over HTTP', { host, origin: `http://${host}` }],
    [
      'the app itself behind a proxy that rewrites the host',
      { host: 'app:2283', origin: 'https://a.example', 'sec-fetch-site': 'same-origin' },
    ],
    ['an HTTP proxy that drops the port', { host: 'nas.home', origin: `http://${nas}:8080`, 'x-forwarded-for': '::1' }],
    ['the external domain', { host: 'app:2283', origin: 'https://photos.example.com', 'sec-fetch-site': 'same-site' }],
    ['an address typed in', { host, 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' }],
    ['a link followed from another site', { host, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }],
    ['an app or a script', { host }],
  ])('lets through %s', (_, headers) => {
    expect(cookieRequestAllowed(headers, origins)).toBe(true);
  });

  it.each([
    ['another site', { host, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }],
    [
      'another site that navigates with a write',
      { host, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    ],
    ['another app on the same home server', { host, origin: 'http://192.168.1.10:9000' }],
    ['another port when the server itself is on port 80', { host: 'nas.home', origin: `http://${nas}:9000` }],
    [
      'another port behind a proxy that keeps the port',
      { host: 'nas.home:8080', origin: `http://${nas}:9000`, 'x-forwarded-for': '::1' },
    ],
    [
      'another subdomain',
      { host: 'photos.home.example', origin: 'https://other.home.example', 'sec-fetch-site': 'same-site' },
    ],
    [
      'another port over HTTPS',
      { host: 'home.example', origin: 'https://home.example:8443', 'sec-fetch-site': 'same-site' },
    ],
    ['a sandboxed page', { host, origin: 'null', 'sec-fetch-site': 'cross-site' }],
    ['a picture or frame on another site', { host, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }],
  ])('refuses %s', (_, headers) => {
    expect(cookieRequestAllowed(headers, origins)).toBe(false);
  });
});
