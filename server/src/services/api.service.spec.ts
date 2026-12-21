import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiService, render } from 'src/services/api.service.js';
import { stripBasePath } from 'src/utils/base-path.js';
// ApiService unit suite
describe('ApiService', runApiServiceSpecs);
function runApiServiceSpecs() {
  describe('ssr', () => {
    const site = {
      metadataTags: vi.fn((slug: string) =>
        slug === 'cedar-and-light'
          ? Promise.resolve({ title: 'Cedar & Light', description: 'Portraits', imageUrl: 'https://x/cover.jpg' })
          : Promise.reject(new Error('not found')),
      ),
    };
    const sent = { status: 0, html: '' };
    const serve = async (url: string, { indexHtml = '/nonexistent/index.html', basePath = '' } = {}) => {
      const config = { getEnv: () => ({ resourcePaths: { web: { indexHtml } }, basePath }) };
      const logger = { setContext: vi.fn(), warn: vi.fn() };
      const service = new ApiService({} as never, {} as never, site as never, config as never, logger as never);
      const headers: Record<string, string> = {};
      const res = {
        status: (code: number) => {
          sent.status = code;
          return res;
        },
        type: () => res,
        header: (name: string, value: string) => {
          headers[name] = value;
          return res;
        },
        append: (name: string, value: string) => {
          headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
          return res;
        },
        send: (html: string) => {
          sent.html = html;
        },
      };
      const request = {
        method: 'GET',
        url,
        path: url.split('?', 1)[0],
        accepts: () => 'text/html',
        header: () => {},
        protocol: 'https',
        host: 'photos.example',
      };
      // as the HTTP server does before Express sees the request (FL-962)
      stripBasePath(request as never, basePath);
      request.path = request.url.split('?', 1)[0];
      await service.ssr([])(request as never, res as never, vi.fn());
      return headers;
    };

    it('sends /link with no referrer, so nothing in its address leaves in a Referer (CLD-004)', async () => {
      expect((await serve('/link?target=frameleaf_license&linkCode=flc_x'))['Referrer-Policy']).toBe('no-referrer');
      expect((await serve('/photos'))['Referrer-Policy']).toBeUndefined();
    });

    it('never lets another site frame the Allow pages (FL-780 TM-4)', async () => {
      for (const path of ['/auth/allow-app?client_id=x&state=y', '/auth/allow-app/', '/auth/allow-extension']) {
        const headers = await serve(path);
        expect(headers['X-Frame-Options']).toBe('DENY');
        expect(headers['Content-Security-Policy']).toBe("frame-ancestors 'none'");
      }
      for (const path of ['/photos', '/auth/login', '/auth/allow-apps']) {
        const headers = await serve(path);
        expect(headers['X-Frame-Options']).toBeUndefined();
        expect(headers['Content-Security-Policy']).toBeUndefined();
      }
    });

    it('gives a studio website its own title, description and share image (FL-702)', async () => {
      await serve('/studio/cedar-and-light');
      expect(sent.status).toBe(200);
      expect(site.metadataTags).toHaveBeenCalledWith('cedar-and-light', 'https://photos.example');
      await serve('/studio/unknown');
      expect(sent.status).toBe(404);
      await serve('/studio');
      expect(sent.status).toBe(200);
      expect(site.metadataTags).toHaveBeenCalledTimes(2);
    });

    it('serves the Studio project library as the app, never looked up as a website (FL-711)', async () => {
      site.metadataTags.mockClear();
      for (const path of ['/studio/projects', '/studio/projects/', '/studio/projects?shelf=archived']) {
        await serve(path);
        expect(sent.status).toBe(200);
      }
      expect(site.metadataTags).not.toHaveBeenCalled();
    });

    describe('under FRAMELEAF_BASE_PATH (FL-962)', () => {
      const indexHtml = join(mkdtempSync(join(tmpdir(), 'fl962-')), 'index.html');
      writeFileSync(
        indexHtml,
        '<!-- metadata:tags --><link rel="icon" href="/favicon.svg" /><script>x = { base: "" }; import("/_app/immutable/entry/start.js");</script>',
      );

      it('serves the page with its assets and runtime base under the base path', async () => {
        await serve('/photos/albums', { indexHtml, basePath: '/photos' });
        expect(sent.status).toBe(200);
        expect(sent.html).toContain('href="/photos/favicon.svg"');
        expect(sent.html).toContain('base: "/photos"');
        expect(sent.html).toContain('import("/photos/_app/immutable/entry/start.js")');
      });

      it('keeps serving the root page at the root (direct address and relay)', async () => {
        await serve('/albums', { indexHtml, basePath: '/photos' });
        expect(sent.html).toContain('href="/favicon.svg"');
        expect(sent.html).toContain('base: ""');
      });

      it('builds share metadata on the address under the base path', async () => {
        site.metadataTags.mockClear();
        await serve('/photos/studio/cedar-and-light', { indexHtml, basePath: '/photos' });
        expect(site.metadataTags).toHaveBeenCalledWith('cedar-and-light', 'https://photos.example/photos');
        expect(sent.html).toContain('<meta property="og:title" content="Cedar &amp; Light" />');
        expect(sent.html).toContain('href="/photos/favicon.svg"');
      });
    });
  });

  describe('render() metadata tags', runRenderSpecs);
}

function runRenderSpecs() {
  const placeholder = '<!-- metadata:tags -->';

  it('injects Open Graph title, description, and image meta elements', () => {
    const html = render(placeholder, {
      title: 'Album Title',
      description: 'Shared memories',
      imageUrl: 'https://photos.example/api/assets/123',
    });

    expect(html).toContain('<meta property="og:title" content="Album Title" />');
    expect(html).toContain('<meta property="og:description" content="Shared memories" />');
    expect(html).toContain('<meta property="og:image" content="https://photos.example/api/assets/123" />');
  });

  it.each([
    {
      label: 'HTML tags and single quotes',
      rawTitle: "<script>console.log('hello')</script>Test",
      escapedTitle: '&lt;script&gt;console.log(&#39;hello&#39;)&lt;/script&gt;Test',
    },
    {
      label: 'double quotes in attributes',
      rawTitle: '0;url=https://example.com" http-equiv="refresh',
      escapedTitle: '0;url=https://example.com&quot; http-equiv=&quot;refresh',
    },
  ])('escapes $label inside rendered meta attributes', ({ rawTitle, escapedTitle }) => {
    const html = render(placeholder, { title: rawTitle, description: 'summary' });
    expect(html).toContain(`<meta property="og:title" content="${escapedTitle}" />`);
  });
}
