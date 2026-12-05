import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, Server } from 'node:http';
import {
  RESERVED_BASE_PATHS,
  atRequestBase,
  installBasePath,
  isBareBasePath,
  parseBasePath,
  rebaseIndexHtml,
  requestBasePath,
  stripBasePath,
  withBasePath,
} from 'src/utils/base-path.js';

const request = (url: string) => ({ url }) as IncomingMessage;

describe('parseBasePath (FL-962)', () => {
  it('is empty when unset or blank', () => {
    expect(parseBasePath(undefined)).toBe('');
    expect(parseBasePath('')).toBe('');
    expect(parseBasePath('  ')).toBe('');
  });

  it('accepts one or more path parts', () => {
    expect(parseBasePath('/frameleaf')).toBe('/frameleaf');
    expect(parseBasePath(' /family/frameleaf ')).toBe('/family/frameleaf');
    expect(parseBasePath('/photos-home')).toBe('/photos-home');
    expect(parseBasePath('/my-photos_2.0~x')).toBe('/my-photos_2.0~x');
  });

  it.each([
    ['photos', /must start with a slash/],
    ['/photos/', /must not end with a slash/],
    ['/', /leave it unset/],
    ['/a//b', /empty part/],
    ['/a/../b', /\. or \.\. parts/],
    ['/photos?x=1', /only letters, digits/],
    ['/my photos', /only letters, digits/],
    ['/photos#top', /only letters, digits/],
    ['/api', /\/api is an address Frameleaf already uses/],
    ['/_app/x', /\/_app is an address Frameleaf already uses/],
    ['/.well-known', /already uses/],
    // the server still answers at the root, where /photos/<id> is a page of the app
    ['/photos', /\/photos is an address Frameleaf already uses; choose another, such as \/frameleaf/],
    ['/Albums/family', /already uses/],
  ])('refuses %j with the reason', (value, reason) => {
    expect(() => parseBasePath(value)).toThrow(reason);
    expect(() => parseBasePath(value)).toThrow(/FRAMELEAF_BASE_PATH .* is not valid: .*Use a path such as \/frameleaf/);
  });
});

describe('RESERVED_BASE_PATHS', () => {
  it('covers every top-level page of the web app', () => {
    const routes = join(import.meta.dirname, '../../../web/src/routes');
    const pages = [routes, join(routes, '(user)')].flatMap((folder) =>
      readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('('))
        .map((entry) => entry.name),
    );
    expect(pages.length).toBeGreaterThan(10);
    expect(pages.filter((page) => !RESERVED_BASE_PATHS.has(page))).toEqual([]);
  });
});

describe('stripBasePath', () => {
  it('takes the base path off and remembers it', () => {
    const req = request('/photos/api/server/ping?x=1');
    stripBasePath(req, '/photos');
    expect(req.url).toBe('/api/server/ping?x=1');
    expect(requestBasePath(req)).toBe('/photos');
    expect(isBareBasePath(req)).toBe(false);
  });

  it('marks the bare base path for a redirect to its slash', () => {
    const req = request('/photos?continue=1');
    stripBasePath(req, '/photos');
    expect(req.url).toBe('/?continue=1');
    expect(isBareBasePath(req)).toBe(true);
  });

  it('leaves root requests and look-alike paths alone', () => {
    for (const url of ['/api/server/ping', '/photos-old/x', '/photosx', '/']) {
      const req = request(url);
      stripBasePath(req, '/photos');
      expect(req.url).toBe(url);
      expect(requestBasePath(req)).toBe('');
    }
  });

  it('strips only once, so an app route named like the base path still works', () => {
    const req = request('/photos/photos/abc');
    stripBasePath(req, '/photos');
    stripBasePath(req, '/photos');
    expect(req.url).toBe('/photos/abc');
  });

  it('does nothing without a base path', () => {
    const req = request('/photos/x');
    stripBasePath(req, '');
    expect(req.url).toBe('/photos/x');
  });
});

describe('installBasePath', () => {
  it('strips ahead of listeners already attached, for requests and websocket upgrades', () => {
    const server = new EventEmitter() as unknown as Server;
    const seen: string[] = [];
    server.on('request', (req: IncomingMessage) => {
      seen.push(`request ${req.url}`);
    });
    server.on('upgrade', (req: IncomingMessage) => {
      seen.push(`upgrade ${req.url}`);
    });
    installBasePath(server, '/photos');
    server.emit('request', request('/photos/api/x'));
    server.emit('upgrade', request('/photos/api/socket.io/?EIO=4'));
    expect(seen).toEqual(['request /api/x', 'upgrade /api/socket.io/?EIO=4']);
  });

  it('adds nothing without a base path', () => {
    const server = new EventEmitter() as unknown as Server;
    installBasePath(server, '');
    expect(server.listenerCount('request')).toBe(0);
  });
});

describe('atRequestBase', () => {
  it('prefixes server paths for a request under the base path only', () => {
    const under = request('/photos/api/assets');
    stripBasePath(under, '/photos');
    expect(atRequestBase(under, '/api/assets/uploads/1')).toBe('/photos/api/assets/uploads/1');
    expect(atRequestBase(request('/api/assets'), '/api/assets/uploads/1')).toBe('/api/assets/uploads/1');
    expect(atRequestBase(under, 'https://example.com/x')).toBe('https://example.com/x');
    expect(atRequestBase(under, '//evil.example/x')).toBe('//evil.example/x');
  });
});

describe('withBasePath', () => {
  it('adds the base path to the public address', () => {
    expect(withBasePath('https://example.com', '/photos')).toBe('https://example.com/photos');
    expect(withBasePath('https://example.com/', '/photos')).toBe('https://example.com/photos');
  });

  it('keeps an address that already ends in it', () => {
    expect(withBasePath('https://example.com/photos', '/photos')).toBe('https://example.com/photos');
    expect(withBasePath('https://example.com/photos/', '/photos')).toBe('https://example.com/photos');
  });

  it('leaves the address as is at the root, when empty or unparsable', () => {
    expect(withBasePath('https://example.com', '')).toBe('https://example.com');
    expect(withBasePath('', '/photos')).toBe('');
    expect(withBasePath(undefined, '/photos')).toBeUndefined();
    expect(withBasePath('not a url', '/photos')).toBe('not a url');
  });
});

describe('rebaseIndexHtml', () => {
  const html = `<!doctype html><html><head>
<link rel="icon" href="/favicon.svg" /><link rel="preconnect" href="//cdn.example" />
<link rel="modulepreload" href="/_app/immutable/entry/start.js">
<script>font.href = '/_app/immutable/assets/font.ttf';</script>
</head><body><script>
__sveltekit_x = { base: "" };
Promise.all([import("/_app/immutable/entry/start.js"), import("/_app/immutable/entry/app.js")]);
const script_url = '/service-worker.js';
if (location.pathname === '/link') {}
</script></body></html>`;

  it('points every asset, the runtime base and the service worker under the base path', () => {
    const rebased = rebaseIndexHtml(html, '/photos');
    expect(rebased).toContain('href="/photos/favicon.svg"');
    expect(rebased).toContain('href="//cdn.example"');
    expect(rebased).toContain('href="/photos/_app/immutable/entry/start.js"');
    expect(rebased).toContain(`font.href = '/photos/_app/immutable/assets/font.ttf'`);
    expect(rebased).toContain('base: "/photos"');
    expect(rebased).toContain('import("/photos/_app/immutable/entry/start.js")');
    expect(rebased).toContain(`'/photos/service-worker.js'`);
    expect(rebased).toContain(`location.pathname === '/link'`);
  });

  it('changes nothing at the root', () => {
    expect(rebaseIndexHtml(html, '')).toBe(html);
  });
});
