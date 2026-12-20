import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverVersion as appVersion } from 'src/constants.js';
import { configureUserAgent as installUserAgent } from 'src/utils/fetch.js';

const dispatchWithAgent = async (input: RequestInfo | URL, init?: RequestInit) => {
  const fetchSpy = vi.fn().mockResolvedValue(new Response());
  vi.stubGlobal('fetch', fetchSpy);
  installUserAgent();
  await fetch(input, init);
  return fetchSpy;
};

describe('configureUserAgent', () => {
  const expectedDefaultUA = `frameleaf-server/${appVersion}`;

  afterEach(() => vi.unstubAllGlobals());

  it('attaches the default Frameleaf user-agent header on plain URL requests', async () => {
    const fetchSpy = await dispatchWithAgent('https://example.test');
    const forwardedHeaders: Headers = fetchSpy.mock.calls[0][1].headers;
    expect(forwardedHeaders.get('User-Agent')).toBe(expectedDefaultUA);
  });

  it.each([undefined, { headers: undefined }])(
    'keeps existing Request headers intact without reading the body when init is %s',
    async (initArg) => {
      const outgoing = new Request('https://example.test', {
        method: 'POST',
        headers: { Authorization: 'Bearer fixture-only', 'Content-Type': 'text/plain' },
        body: 'fixture body',
      });
      const fetchSpy = await dispatchWithAgent(outgoing, initArg);

      const [forwardedRequest, forwardedInit] = fetchSpy.mock.calls[0];
      expect(forwardedRequest).toBe(outgoing);
      expect(forwardedInit.headers.get('Authorization')).toBe('Bearer fixture-only');
      expect(forwardedInit.headers.get('Content-Type')).toBe('text/plain');
      expect(forwardedInit.headers.get('User-Agent')).toBe(expectedDefaultUA);
      expect(outgoing.headers.has('User-Agent')).toBe(false);
      expect(outgoing.bodyUsed).toBe(false);
      expect(await outgoing.text()).toBe('fixture body');
    },
  );

  it('keeps an explicit user-agent already present on a Request instance', async () => {
    const outgoing = new Request('https://example.test', { headers: { 'User-Agent': 'fixture-client' } });
    const fetchSpy = await dispatchWithAgent(outgoing);
    expect(fetchSpy.mock.calls[0][1].headers.get('User-Agent')).toBe('fixture-client');
  });

  it.each<[HeadersInit]>([
    [{}],
    [{ Authorization: 'Bearer replacement-only' }],
    [new Headers({ 'User-Agent': 'fixture-override' })],
  ])('overrides Request headers when explicit init.headers are provided (%s)', async (overrideHeaders) => {
    const outgoing = new Request('https://example.test', {
      headers: { Authorization: 'Bearer original-only', 'X-Request-Only': 'original' },
    });
    const abortSignal = new AbortController().signal;
    const fetchSpy = await dispatchWithAgent(outgoing, {
      headers: overrideHeaders,
      signal: abortSignal,
      redirect: 'manual',
    });

    const forwardedInit = fetchSpy.mock.calls[0][1];
    const normalizedInput = new Headers(overrideHeaders);
    expect(forwardedInit.headers.get('X-Request-Only')).toBeNull();
    expect(forwardedInit.headers.get('Authorization')).toBe(normalizedInput.get('Authorization'));
    expect(forwardedInit.headers.get('User-Agent')).toBe(normalizedInput.get('User-Agent') ?? expectedDefaultUA);
    expect(forwardedInit.signal).toBe(abortSignal);
    expect(forwardedInit.redirect).toBe('manual');
    expect(outgoing.headers.get('Authorization')).toBe('Bearer original-only');
    expect(normalizedInput.has('User-Agent')).toBe(overrideHeaders instanceof Headers);
  });
});
