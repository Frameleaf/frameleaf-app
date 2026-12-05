import { OAuthClient } from '@frameleaf/e2e-auth-server';
import { createHash, randomBytes } from 'node:crypto';
import { makeRandomImage } from 'src/generators.js';
import { utils } from 'src/utils.js';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * FL-962 against `docker-compose.base-path.yml`: the server runs with `FRAMELEAF_BASE_PATH=/frameleaf`
 * behind Caddy (2291) and nginx (2292), set up as the reverse-proxy docs describe. The web app, API,
 * uploads, playback, shared links, sign-in with a provider and the websocket all work under the path;
 * the server still answers at the root (2285) for the direct address and the relay.
 */
const DIRECT = 'http://127.0.0.1:2285';
const AUTH_SERVER = { internal: 'http://e2e-auth-server:2286', external: 'http://127.0.0.1:2286' };
const PROXIES = [
  { name: 'Caddy', origin: 'http://127.0.0.1:2291' },
  { name: 'nginx', origin: 'http://127.0.0.1:2292' },
];
const UNDER_PATH = /; Path=\/frameleaf(?:;|$)/;

const admin = { email: 'admin@frameleaf.test', password: 'admin', name: 'Admin' };

const json = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    throw new Error(`${response.url}: HTTP ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
};

const cookiesOf = (response: Response) => response.headers.getSetCookie();
const statusOf = async (url: string) => {
  const response = await fetch(url);
  return response.status;
};
const textOf = async (url: string, init?: RequestInit) => {
  const response = await fetch(url, init);
  return response.text();
};
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

/** One step of the provider's sign-in pages, without following its redirect. */
const visit = async (target: string, cookies: string[] = [], form?: Record<string, string>) => {
  const response = await fetch(target, {
    method: form ? 'POST' : 'GET',
    redirect: 'manual',
    headers: {
      Cookie: cookies.map((cookie) => cookie.split(';', 1)[0]).join('; '),
      ...(form && FORM),
    },
    body: form ? new URLSearchParams(form) : undefined,
  });
  return { location: response.headers.get('location') ?? '', cookies: cookiesOf(response) };
};

describe.each(PROXIES)('Frameleaf under /frameleaf behind $name (FL-962)', ({ origin }) => {
  const base = `${origin}/frameleaf`;
  const api = `${base}/api`;
  let token: string;
  let assetId: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    await utils.resetDatabase();
    await json(
      await fetch(`${api}/auth/admin-sign-up`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(admin),
      }),
    );
  });

  it('signs in with cookies that belong to the path', async () => {
    const login = await fetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: admin.password }),
    });
    const cookies = cookiesOf(login);
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(UNDER_PATH);
    }
    const body = await json<{ accessToken: string }>(login);
    token = body.accessToken;
  });

  it('sends the bare path to its slash, and leaves the rest of the site alone', async () => {
    const bare = await fetch(`${base}?from=link`, { redirect: 'manual' });
    expect(bare.status).toBe(308);
    expect(bare.headers.get('location')).toBe('/frameleaf/?from=link');
    expect(await textOf(`${origin}/albums`)).toBe('another site');
  });

  it('serves the web app with its assets, service worker and runtime base under the path', async () => {
    const page = await fetch(`${base}/albums`, { headers: { Accept: 'text/html' } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('base: "/frameleaf"');
    expect(html).toContain(`'/frameleaf/service-worker.js'`);
    expect(html).not.toMatch(/(?:href|src)="\/(?!\/|frameleaf\/)/);
    const entry = /import\("(\/frameleaf\/_app\/immutable\/entry\/start\.[^"]+\.js)"\)/.exec(html)?.[1];
    expect(entry).toBeDefined();
    expect(await statusOf(`${origin}${entry}`)).toBe(200);
    expect(await statusOf(`${base}/service-worker.js`)).toBe(200);
    expect(await statusOf(`${base}/manifest.json`)).toBe(200);
  });

  it('answers the API and names the base path in the server config', async () => {
    expect(await json(await fetch(`${api}/server/ping`))).toEqual({ res: 'pong' });
    const config = await json<{ basePath?: string }>(await fetch(`${api}/server/config`));
    expect(config.basePath).toBe('/frameleaf');
  });

  it('uploads, and streams the original in ranges as video playback does', async () => {
    const form = new FormData();
    form.append('assetData', new Blob([new Uint8Array(makeRandomImage(64, 64))]), 'base-path.png');
    form.append('fileCreatedAt', new Date().toISOString());
    form.append('fileModifiedAt', new Date().toISOString());
    const upload = await json<{ id: string }>(
      await fetch(`${api}/assets`, { method: 'POST', headers: auth(), body: form }),
    );
    assetId = upload.id;

    const original = await fetch(`${api}/assets/${assetId}/original`, { headers: { ...auth(), Range: 'bytes=0-9' } });
    expect(original.status).toBe(206);
    const bytes = await original.arrayBuffer();
    expect(bytes.byteLength).toBe(10);
  });

  it('opens a shared link with its preview under the path', async () => {
    const link = await json<{ key: string }>(
      await fetch(`${api}/shared-links`, {
        method: 'POST',
        headers: { ...auth(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'INDIVIDUAL', assetIds: [assetId] }),
      }),
    );
    const page = await fetch(`${base}/share/${link.key}`, { headers: { Accept: 'text/html' } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('base: "/frameleaf"');
    expect(html).toMatch(/<meta property="og:image" content="http:\/\/127\.0\.0\.1:\d+\/frameleaf\/api\//);
  });

  it('opens the websocket under the path', async () => {
    const polling = await fetch(`${api}/socket.io/?EIO=4&transport=polling`, { headers: auth() });
    expect(polling.status).toBe(200);
    expect(await polling.text()).toMatch(/^0\{"sid"/);

    const opened = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(`${api.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`);
      const timer = setTimeout(() => reject(new Error('websocket did not open')), 10_000);
      socket.addEventListener('message', (event) => {
        clearTimeout(timer);
        socket.close();
        resolve(String(event.data));
      });
      socket.addEventListener('error', () => reject(new Error('websocket failed')));
    });
    expect(opened).toMatch(/^0\{"sid"/);
  });

  it('signs in with a provider and comes back under the path', async () => {
    const config = await json<Record<string, unknown> & { oauth: Record<string, unknown> }>(
      await fetch(`${api}/system-config`, { headers: auth() }),
    );
    await json(
      await fetch(`${api}/system-config`, {
        method: 'PUT',
        headers: { ...auth(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...config,
          oauth: {
            ...config.oauth,
            enabled: true,
            autoRegister: true,
            clientId: OAuthClient.DEFAULT,
            clientSecret: OAuthClient.DEFAULT,
            issuerUrl: `${AUTH_SERVER.internal}/.well-known/openid-configuration`,
            allowInsecureRequests: true,
          },
        }),
      }),
    );

    const redirectUri = `${base}/auth/login`;
    const state = randomBytes(16).toString('base64url');
    const codeVerifier = randomBytes(64).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const start = await fetch(`${api}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirectUri, state, codeChallenge }),
    });
    for (const cookie of cookiesOf(start)) {
      expect(cookie).toMatch(UNDER_PATH);
    }
    const { url } = await json<{ url: string }>(start);
    expect(new URL(url).searchParams.get('redirect_uri')).toBe(redirectUri);

    const first = await visit(url.replace(AUTH_SERVER.internal, () => AUTH_SERVER.external));
    const signedIn = await visit(AUTH_SERVER.external + first.location, first.cookies, {
      prompt: 'login',
      login: 'oauth-base-path',
      password: 'password',
    });
    const consent = await visit(signedIn.location, first.cookies);
    const approved = await visit(AUTH_SERVER.external + consent.location, consent.cookies, { prompt: 'consent' });
    const back = await visit(approved.location, consent.cookies.slice(1));
    expect(back.location.startsWith(`${redirectUri}?`)).toBe(true);

    const callback = await fetch(`${api}/oauth/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: back.location, state, codeVerifier }),
    });
    expect(callback.status).toBe(201);
    const session = cookiesOf(callback).find((cookie) => cookie.startsWith('immich_access_token='));
    expect(session).toMatch(UNDER_PATH);
  });

  it('still answers at the root of the direct address', async () => {
    expect(await json(await fetch(`${DIRECT}/api/server/ping`))).toEqual({ res: 'pong' });
    const html = await textOf(`${DIRECT}/albums`, { headers: { Accept: 'text/html' } });
    expect(html).toContain('base: ""');
    const login = await fetch(`${DIRECT}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: admin.email, password: admin.password }),
    });
    expect(login.status).toBe(201);
    for (const cookie of cookiesOf(login)) {
      expect(cookie).toMatch(/; Path=\/(?:;|$)/);
    }
  });
});
