import { text } from 'node:stream/consumers';
import { forgetProviderPauses } from 'src/import-connectors/provider-http.js';
import {
  type RemoteItem,
  RemoteSourceAuthError,
  RemoteSourceError,
  RemoteSourceUnavailableError,
} from 'src/import-connectors/remote-source.js';
import {
  SMUGMUG_FLAG,
  type SmugMugSource,
  isSmugMugUrl,
  oauth1Header,
  oauthPercentEncode,
  smugmugAccessToken,
  smugmugCaption,
  smugmugEnabled,
  smugmugRemoteSourceProvider,
  smugmugRequestToken,
  smugmugRoots,
} from 'src/import-connectors/smugmug.source.js';
import { TakeoutStagingError } from 'src/repositories/takeout-staging.repository.js';

/**
 * Every SmugMug answer here is a hand-written fixture shaped from SmugMug's API v2 documentation, not a
 * recording: the account, names, keys and files are made up, and no request leaves the process.
 */
const API = 'https://api.smugmug.com';
const PHOTOS = 'https://photos.smugmug.com';

const SECRETS = {
  apiKey: 'example-api-key-0001',
  apiSecret: 'example-api-secret-0002',
  accessToken: 'example-access-token-0003',
  accessTokenSecret: 'example-token-secret-0004',
};

type Call = { url: string; method?: string; headers: Record<string, string>; redirect?: string };
type Handler = (call: Call) => Response;
type Routes = Record<string, Handler | Handler[]>;

const envelope = (locator: string, value: unknown, pages?: Record<string, unknown>) => ({
  Response: { Locator: locator, [locator]: value, ...(pages && { Pages: pages }) },
  Code: 200,
  Message: 'Ok',
});
const answer =
  (locator: string, value: unknown, nextPage?: string): Handler =>
  () =>
    Response.json(envelope(locator, value, nextPage ? { NextPage: nextPage } : { Total: 1 }));
const status =
  (code: number, headers: Record<string, string> = {}): Handler =>
  () =>
    Response.json({ Code: code, Message: `refused ${SECRETS.accessToken}` }, { status: code, headers });

const user = answer('User', {
  NickName: 'example',
  Name: 'Example Person',
  Uris: { Node: { Uri: '/api/v2/node/ROOT1', Locator: 'Node' } },
});
const folder = (id: string, name: string) => ({ NodeID: id, Name: name, Type: 'Folder', UrlName: id });
const gallery = (id: string, name: string, albumKey: string) => ({
  NodeID: id,
  Name: name,
  Type: 'Album',
  UrlName: id,
  Uris: { Album: { Uri: `/api/v2/album/${albumKey}`, Locator: 'Album' } },
});
const image = (key: string, fileName: string, extra: Record<string, unknown> = {}) => ({
  ImageKey: key,
  FileName: fileName,
  Title: '',
  Caption: '',
  KeywordArray: [],
  Hidden: false,
  ArchivedUri: `${PHOTOS}/photos/i-${key}/0/example/O/i-${key}.jpg`,
  ArchivedSize: 10,
  ArchivedMD5: `md5-${key}`,
  LastUpdated: '2024-06-01T10:00:00+00:00',
  DateTimeUploaded: '2024-05-01T10:00:00+00:00',
  ...extra,
});

const children = (id: string, start = 1) => `/api/v2/node/${id}!children?start=${start}&count=100`;
const images = (albumKey: string, start = 1) => `/api/v2/album/${albumKey}!images?start=${start}&count=100`;

const rome = image('IMGrome', 'rome.jpg', {
  Title: 'Rome',
  Caption: 'The forum at dusk',
  KeywordArray: ['Italy', 'Rome', ' Italy '],
});
const pisa = image('IMGpisa', 'pisa.JPG', { Title: 'Only a title' });
const clip = image('IMGclip', 'clip.mov', {
  Caption: 'Only a caption',
  Keywords: 'video; travel, Italy',
  KeywordArray: undefined,
  ArchivedSize: undefined,
  OriginalSize: 4096,
  ArchivedMD5: '',
  LastUpdated: undefined,
});
const secret = image('IMGhide', 'hidden.jpg', { Hidden: true });

/**
 * Example Person's account: Travel (Italy 2019 and, a folder down, Summer), Family, and a folder and a
 * gallery whose names are not ASCII.
 */
const library = (): Routes => ({
  '/api/v2!authuser': user,
  [children('ROOT1')]: answer(
    'Node',
    [folder('TRAV1', 'Travel'), gallery('FAMI1', 'Family', 'AKfam')],
    children('ROOT1', 101),
  ),
  [children('ROOT1', 101)]: answer('Node', [
    folder('UNIC1', 'Reise nach Köln 日本'),
    { NodeID: 'PAGE1', Name: 'About', Type: 'Page' },
  ]),
  [children('TRAV1')]: answer('Node', [gallery('ITAL1', 'Italy 2019', 'AKita'), folder('DEEP1', 'Hikes/Alps')]),
  [children('DEEP1')]: answer('Node', [gallery('ALPS1', 'Summer', 'AKalp')]),
  [children('UNIC1')]: answer('Node', [gallery('SAKU1', '桜 🌸', 'AKsak')]),
  [images('AKita')]: answer('AlbumImage', [rome, pisa], images('AKita', 101)),
  [images('AKita', 101)]: answer('AlbumImage', [clip, image('IMGnote', 'notes.txt')]),
  [images('AKalp')]: answer('AlbumImage', [image('IMGalps', 'alps.jpg')]),
  [images('AKsak')]: answer('AlbumImage', [image('IMGsaku', 'さくら.jpg')]),
  // A gallery with nothing in it answers without the list at all.
  [images('AKfam')]: () => Response.json({ Response: { Locator: 'AlbumImage' }, Code: 200, Message: 'Ok' }),
  '/api/v2/node/TRAV1': answer('Node', folder('TRAV1', 'Travel')),
  '/api/v2/node/ITAL1': answer('Node', gallery('ITAL1', 'Italy 2019', 'AKita')),
});

const setup = (routes: Routes, { lockPrivate = false } = {}) => {
  const calls: Call[] = [];
  const waits: number[] = [];
  let clock = Date.parse('2027-02-01T08:00:00.000Z');
  let nonce = 0;
  const http = (url: string, init: RequestInit) => {
    const call = { url, method: init.method, headers: init.headers as Record<string, string>, redirect: init.redirect };
    calls.push(call);
    const key = url.startsWith(API) ? url.slice(API.length) : url;
    const route = routes[key];
    const handler = Array.isArray(route) ? (route.length > 1 ? route.shift() : route[0]) : route;
    if (!handler) {
      throw new Error(`unexpected request to ${url}`);
    }
    return Promise.resolve(handler(call));
  };
  const provider = smugmugRemoteSourceProvider({
    http,
    now: () => clock,
    nonce: () => `nonce-${++nonce}`,
    wait: (ms: number) => {
      waits.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  });
  const source = provider.open({ ...SECRETS, accountId: 'example', lockPrivate });
  return { calls, waits, provider, source, routes };
};

const collect = async (source: SmugMugSource, roots: string[] = []) => {
  const items: RemoteItem[] = [];
  let skippedFolders = 0;
  let cursor: unknown;
  for await (const batch of source.scan(roots, null, new AbortController().signal)) {
    items.push(...batch.items);
    skippedFolders += batch.skippedFolders ?? 0;
    cursor = batch.cursor ?? cursor;
  }
  return { items, skippedFolders, cursor };
};

const thrown = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
};

const holdsNoSecret = (value: string) => Object.values(SECRETS).every((secret) => !value.includes(secret));

describe('SmugMug source', () => {
  const signal = new AbortController().signal;

  beforeEach(() => forgetProviderPauses());

  describe('OAuth 1.0a signing', () => {
    it('percent-encodes as RFC 5849 section 3.6 says', () => {
      expect(oauthPercentEncode('Ladies + Gentlemen')).toBe('Ladies%20%2B%20Gentlemen');
      expect(oauthPercentEncode('An encoded string!')).toBe('An%20encoded%20string%21');
      expect(oauthPercentEncode('Dogs, Cats & Mice')).toBe('Dogs%2C%20Cats%20%26%20Mice');
      expect(oauthPercentEncode("-._~!*'()")).toBe('-._~%21%2A%27%28%29');
      expect(oauthPercentEncode('☃')).toBe('%E2%98%83');
    });

    it('signs the well-known example request to the published signature', () => {
      // The worked example in the X (Twitter) developer documentation, "Creating a signature".
      const header = oauth1Header(
        'post',
        'https://api.twitter.com/1.1/statuses/update.json?include_entities=true',
        {
          apiKey: 'xvz1evFS4wEEPTGEFPHBog',
          apiSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
          accessToken: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
          accessTokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
        },
        {
          nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
          timestamp: 1_318_622_958,
          body: [['status', 'Hello Ladies + Gentlemen, a signed OAuth request!']],
        },
      );
      expect(header).toContain(`oauth_signature="${oauthPercentEncode('hCtSmYh+iHYCEqBWrE7C7hYmtUk=')}"`);
      expect(header).toMatch(/^OAuth oauth_consumer_key="xvz1evFS4wEEPTGEFPHBog", oauth_nonce="/);
      expect(header).toContain('oauth_signature_method="HMAC-SHA1"');
      expect(header).toContain('oauth_version="1.0"');
    });

    it('signs every request afresh with the query in the signature, and never sends a secret', async () => {
      const { source, calls } = setup(library());
      await source.listFolders('');

      expect(calls).toHaveLength(3);
      const [first, second] = calls.map(({ headers }) => headers.Authorization);
      expect(first).toContain('oauth_nonce="nonce-1"');
      expect(second).toContain('oauth_nonce="nonce-2"');
      expect(first).toContain('oauth_timestamp="1801468800"');
      expect(second).toBe(
        oauth1Header('GET', `${API}${children('ROOT1')}`, SECRETS, { nonce: 'nonce-2', timestamp: 1_801_468_800 }),
      );
      // A different page is a different signature: the query is part of what is signed.
      expect(/oauth_signature="([^"]+)"/.exec(second)![1]).not.toBe(
        /oauth_signature="([^"]+)"/.exec(
          oauth1Header('GET', `${API}${children('ROOT1', 101)}`, SECRETS, {
            nonce: 'nonce-2',
            timestamp: 1_801_468_800,
          }),
        )![1],
      );
      for (const { headers } of calls) {
        expect(headers.Authorization).not.toContain(SECRETS.apiSecret);
        expect(headers.Authorization).not.toContain(SECRETS.accessTokenSecret);
      }
    });
  });

  it('trusts only SmugMug hosts over https', () => {
    expect(isSmugMugUrl(`${PHOTOS}/photos/i-1/0/a/O/i-1.jpg`)).toBe(true);
    expect(isSmugMugUrl('https://smugmug.com/a.jpg')).toBe(true);
    // eslint-disable-next-line unicorn/prefer-https
    expect(isSmugMugUrl('http://photos.smugmug.com/a.jpg')).toBe(false);
    expect(isSmugMugUrl('https://photos.smugmug.com.example.test/a.jpg')).toBe(false);
    expect(isSmugMugUrl('https://notsmugmug.com/a.jpg')).toBe(false);
    expect(isSmugMugUrl('https://user:pass@photos.smugmug.com/a.jpg')).toBe(false);
    expect(isSmugMugUrl('https://photos.smugmug.com:8443/a.jpg')).toBe(false);
    expect(isSmugMugUrl(undefined)).toBe(false);
  });

  it('is offered only where the server switches it on', () => {
    expect(SMUGMUG_FLAG).toBe('FRAMELEAF_IMPORT_SMUGMUG');
    expect(smugmugEnabled({})).toBe(false);
    expect(smugmugEnabled({ [SMUGMUG_FLAG]: '0' })).toBe(false);
    expect(smugmugEnabled({ [SMUGMUG_FLAG]: '1' })).toBe(true);
    expect(smugmugEnabled({ [SMUGMUG_FLAG]: ' True ' })).toBe(true);
  });

  it('puts the title above the caption, or uses whichever there is', () => {
    expect(smugmugCaption('Rome', 'The forum at dusk')).toBe('Rome\n\nThe forum at dusk');
    expect(smugmugCaption('Rome', '')).toBe('Rome');
    expect(smugmugCaption(undefined, ' The forum ')).toBe('The forum');
    expect(smugmugCaption('Same', 'Same')).toBe('Same');
    expect(smugmugCaption('', null)).toBeUndefined();
  });

  it('drops a chosen folder another chosen folder covers', () => {
    expect(smugmugRoots(['TRAV1', 'TRAV1/ITAL1', '/FAMI1/', 'TRAV1'])).toEqual(['TRAV1', 'FAMI1']);
    expect(smugmugRoots(['TRAV1', ''])).toEqual(['']);
    expect(smugmugRoots([])).toEqual(['']);
  });

  describe('folders', () => {
    it('lists the folders and galleries at the top, across pages', async () => {
      const { source, calls } = setup(library());
      await expect(source.listFolders('')).resolves.toEqual({
        folders: [
          { path: 'FAMI1', name: 'Family' },
          { path: 'UNIC1', name: 'Reise nach Köln 日本' },
          { path: 'TRAV1', name: 'Travel' },
        ],
      });
      expect(calls.map(({ url }) => url)).toEqual([
        `${API}/api/v2!authuser`,
        `${API}${children('ROOT1')}`,
        `${API}${children('ROOT1', 101)}`,
      ]);
      expect(calls.every(({ method, redirect }) => method === 'GET' && redirect === 'manual')).toBe(true);
    });

    it('lists inside a folder by its own id, with a path that leads back to it', async () => {
      const { source, calls } = setup(library());
      await expect(source.listFolders('TRAV1')).resolves.toEqual({
        folders: [
          { path: 'TRAV1/DEEP1', name: 'Hikes-Alps' },
          { path: 'TRAV1/ITAL1', name: 'Italy 2019' },
        ],
      });
      expect(calls.map(({ url }) => url)).toEqual([`${API}${children('TRAV1')}`]);
    });

    it('refuses a path that is not made of SmugMug ids', async () => {
      const { source, calls } = setup(library());
      await expect(source.listFolders('TRAV1/../../user')).rejects.toThrow(RemoteSourceError);
      await expect(source.listFolders('a?b')).rejects.toThrow(RemoteSourceError);
      expect(calls).toEqual([]);
    });
  });

  describe('scan', () => {
    it('walks nested folders into matching album paths, page by page', async () => {
      const { source, calls } = setup(library());
      const { items, cursor, skippedFolders } = await collect(source);

      expect(Object.fromEntries(items.map((item) => [item.remoteId, item.albumHint]))).toEqual({
        IMGrome: 'Travel/Italy 2019',
        IMGpisa: 'Travel/Italy 2019',
        IMGclip: 'Travel/Italy 2019',
        IMGalps: 'Travel/Hikes-Alps/Summer',
        IMGsaku: 'Reise nach Köln 日本/桜 🌸',
      });
      expect(items.find(({ remoteId }) => remoteId === 'IMGsaku')!.path).toBe('Reise nach Köln 日本/桜 🌸/さくら.jpg');
      // Both pages of the gallery were read, and what is not a photo or video was left out.
      expect(calls.map(({ url }) => url)).toContain(`${API}${images('AKita', 101)}`);
      expect(items.some(({ path }) => path.endsWith('notes.txt'))).toBe(false);
      expect(skippedFolders).toBe(0);
      expect(cursor).toEqual({ listedAt: '2027-02-01T08:00:00.000Z' });
      // Importing only reads, from SmugMug's API and nowhere else.
      expect(calls.every(({ url, method }) => url.startsWith(`${API}/api/v2`) && method === 'GET')).toBe(true);
    });

    it('reads each image into what the import keeps', async () => {
      const { source } = setup({ ...library(), [images('AKfam')]: answer('AlbumImage', [secret]) });
      const { items } = await collect(source);
      const byId = Object.fromEntries(items.map((item) => [item.remoteId, item]));

      expect(byId.IMGrome).toEqual({
        remoteId: 'IMGrome',
        path: 'Travel/Italy 2019/rome.jpg',
        size: 10,
        modifiedAt: new Date('2024-06-01T10:00:00Z'),
        contentHash: 'md5-IMGrome',
        albumHint: 'Travel/Italy 2019',
        caption: 'Rome\n\nThe forum at dusk',
        tags: ['Italy', 'Rome'],
      });
      expect(byId.IMGpisa).toMatchObject({ path: 'Travel/Italy 2019/pisa.JPG', caption: 'Only a title' });
      expect(byId.IMGpisa.tags).toBeUndefined();
      expect(byId.IMGpisa.private).toBeUndefined();
      // A video: the original's size and upload time stand in, and the older keyword string is split.
      expect(byId.IMGclip).toMatchObject({
        size: 4096,
        modifiedAt: new Date('2024-05-01T10:00:00Z'),
        caption: 'Only a caption',
        tags: ['video', 'travel', 'Italy'],
      });
      expect(byId.IMGclip.contentHash).toBeUndefined();
      expect(byId.IMGhide).toMatchObject({ albumHint: 'Family', private: true });
    });

    it('scans only what was chosen, under the names of the folders above it', async () => {
      const { source, calls } = setup(library());
      const { items } = await collect(source, ['TRAV1/ITAL1', 'TRAV1/ITAL1']);

      expect(items.map(({ remoteId }) => remoteId)).toEqual(['IMGrome', 'IMGpisa', 'IMGclip']);
      expect(new Set(items.map(({ albumHint }) => albumHint))).toEqual(new Set(['Travel/Italy 2019']));
      expect(calls.map(({ url }) => url.slice(API.length))).toEqual([
        '/api/v2/node/TRAV1',
        '/api/v2/node/ITAL1',
        images('AKita'),
        images('AKita', 101),
      ]);
    });

    it('says so when a chosen folder has gone, instead of finding nothing new', async () => {
      const { source } = setup({ ...library(), '/api/v2/node/ITAL1': status(404) });
      const error = await thrown(() => collect(source, ['TRAV1/ITAL1']));
      expect(error).toBeInstanceOf(RemoteSourceError);
      expect(error.message).toBe('The chosen folders are no longer in SmugMug. Choose them again.');
    });

    it('lists the same ids and change marks again, so a second scan offers only what is new', async () => {
      const { source, routes } = setup(library());
      const first = await collect(source);
      // What the framework compares with the files it has seen: the id, and the size, date and digest.
      const marks = ({ remoteId, size, modifiedAt, contentHash }: RemoteItem) =>
        `${remoteId}|${size}|${modifiedAt.toISOString()}|${contentHash}`;

      routes[images('AKalp')] = answer('AlbumImage', [image('IMGalps', 'alps.jpg'), image('IMGnew1', 'new.jpg')]);
      const second = await collect(source);

      const seen = new Set(first.items.map((item) => marks(item)));
      expect(first.items.every((item) => second.items.some((again) => marks(again) === marks(item)))).toBe(true);
      expect(second.items.filter((item) => !seen.has(marks(item))).map(({ remoteId }) => remoteId)).toEqual([
        'IMGnew1',
      ]);
      expect(new Set(first.items.map(({ remoteId }) => remoteId)).size).toBe(first.items.length);
    });

    it('goes past a folder further down that SmugMug will not show, and counts it', async () => {
      const { source } = setup({ ...library(), [children('DEEP1')]: status(403) });
      const { items, skippedFolders } = await collect(source);
      expect(skippedFolders).toBe(1);
      expect(items.map(({ remoteId }) => remoteId).toSorted()).toEqual(['IMGclip', 'IMGpisa', 'IMGrome', 'IMGsaku']);
    });

    it('stops following pages that lead off the API or back on themselves', async () => {
      const { source, calls } = setup({
        ...library(),
        [images('AKalp')]: answer('AlbumImage', [image('IMGalps', 'alps.jpg')], 'https://example.test/api/v2/next'),
        [images('AKsak')]: answer('AlbumImage', [image('IMGsaku', 'さくら.jpg')], images('AKsak')),
      });
      const { items } = await collect(source);
      expect(items).toHaveLength(5);
      expect(calls.every(({ url }) => url.startsWith(`${API}/`))).toBe(true);
      expect(calls.filter(({ url }) => url === `${API}${images('AKsak')}`)).toHaveLength(1);
    });
  });

  describe('rate limits and refusals', () => {
    it('stops as unavailable when SmugMug asks for a long wait', async () => {
      const { source, calls, waits } = setup({
        ...library(),
        [children('TRAV1')]: status(429, { 'retry-after': '3600' }),
      });
      const error = await thrown(() => collect(source));
      expect(error).toBeInstanceOf(RemoteSourceUnavailableError);
      expect(holdsNoSecret(error.message)).toBe(true);
      expect(waits).toEqual([]);
      // Nothing more is sent to the account while the pause lasts.
      const sent = calls.length;
      await expect(source.listFolders('')).rejects.toThrow(RemoteSourceUnavailableError);
      expect(calls).toHaveLength(sent);
    });

    it("reads SmugMug's own reset header when there is no Retry-After", async () => {
      const reset = String(Date.parse('2027-02-01T10:00:00.000Z') / 1000);
      const { source } = setup({ ...library(), [children('ROOT1')]: status(429, { 'x-ratelimit-reset': reset }) });
      await expect(collect(source)).rejects.toThrow(RemoteSourceUnavailableError);
    });

    it('waits out a short limit and carries on', async () => {
      const { source, waits } = setup({
        ...library(),
        [children('TRAV1')]: [status(429, { 'retry-after': '30' }), library()[children('TRAV1')] as Handler],
      });
      const { items } = await collect(source);
      expect(items).toHaveLength(5);
      expect(waits).toEqual([30_000]);
    });

    it('asks for a new sign-in when the token is refused', async () => {
      for (const routes of [
        { ...library(), '/api/v2!authuser': status(401) },
        { ...library(), '/api/v2!authuser': status(403) },
        { ...library(), [images('AKita')]: status(401) },
      ]) {
        const error = await thrown(() => collect(setup(routes).source));
        expect(error).toBeInstanceOf(RemoteSourceAuthError);
        expect(holdsNoSecret(error.message)).toBe(true);
      }
    });

    it('never repeats what SmugMug said, or a secret, in a failure', async () => {
      const failures = [
        { ...library(), [children('ROOT1')]: status(500) },
        { ...library(), [children('ROOT1')]: status(400) },
        { ...library(), [children('ROOT1')]: () => new Response(`<html>${SECRETS.apiSecret}</html>`) },
        { ...library(), '/api/v2!authuser': answer('User', { NickName: 'example' }) },
      ];
      for (const routes of failures) {
        const error = await thrown(() => collect(setup(routes).source));
        expect(error).toBeInstanceOf(RemoteSourceError);
        expect(holdsNoSecret(error.message)).toBe(true);
        expect(error.message).not.toContain('refused');
      }
    });
  });

  describe('download', () => {
    const record = (extra: Record<string, unknown> = {}) => answer('Image', image('IMGrome', 'rome.jpg', extra));
    const original = `${PHOTOS}/photos/i-IMGrome/0/example/O/i-IMGrome.jpg`;

    it('downloads the original, signed, from the address SmugMug gives for it', async () => {
      const { source, calls } = setup({
        '/api/v2/image/IMGrome-0': record(),
        [original]: () => new Response('0123456789'),
      });
      await expect(text(await source.open('IMGrome', { start: 0 }, signal))).resolves.toBe('0123456789');
      expect(calls.map(({ url }) => url)).toEqual([`${API}/api/v2/image/IMGrome-0`, original]);
      expect(calls[1].headers.Range).toBeUndefined();
      expect(calls[1].headers.Authorization).toMatch(/^OAuth /);
      expect(calls[1].redirect).toBe('manual');
    });

    it('resumes with a range when the file is still the one the scan saw', async () => {
      const { source, calls } = setup({
        '/api/v2/image/IMGrome-0': record(),
        [original]: () => new Response('456789', { status: 206, headers: { 'content-range': 'bytes 4-9/10' } }),
      });
      const stream = await source.open('IMGrome', { start: 4, contentHash: 'md5-IMGrome', size: 10 }, signal);
      await expect(text(stream)).resolves.toBe('456789');
      expect(calls[1].headers.Range).toBe('bytes=4-');
    });

    it('refuses to splice a file whose digest or size changed since the scan', async () => {
      const changed = 'The file changed in SmugMug while it was downloading';
      const digest = setup({ '/api/v2/image/IMGrome-0': record({ ArchivedMD5: 'md5-other' }) });
      await expect(
        digest.source.open('IMGrome', { start: 4, contentHash: 'md5-IMGrome', size: 10 }, signal),
      ).rejects.toThrow(new TakeoutStagingError(changed));
      const size = setup({ '/api/v2/image/IMGrome-0': record({ ArchivedSize: 11 }) });
      await expect(
        size.source.open('IMGrome', { start: 4, contentHash: 'md5-IMGrome', size: 10 }, signal),
      ).rejects.toThrow(new TakeoutStagingError(changed));
      // Neither asked for a single byte of the file.
      expect([...digest.calls, ...size.calls].map(({ url }) => url)).toEqual([
        `${API}/api/v2/image/IMGrome-0`,
        `${API}/api/v2/image/IMGrome-0`,
      ]);

      for (const reply of [
        () => new Response('0123456789'),
        () => new Response('', { status: 416 }),
        () => new Response('56789', { status: 206, headers: { 'content-range': 'bytes 5-9/10' } }),
        () => new Response('456789', { status: 206, headers: { 'content-range': 'bytes 4-9/12' } }),
      ]) {
        const { source } = setup({ '/api/v2/image/IMGrome-0': record(), [original]: reply });
        await expect(
          source.open('IMGrome', { start: 4, contentHash: 'md5-IMGrome', size: 10 }, signal),
        ).rejects.toThrow(new TakeoutStagingError(changed));
      }
    });

    it('follows a redirect only to SmugMug, and downloads from nowhere else', async () => {
      const moved = `${PHOTOS}/photos/moved/i-IMGrome.jpg`;
      const followed = setup({
        '/api/v2/image/IMGrome-0': record(),
        [original]: () => new Response(null, { status: 302, headers: { location: '/photos/moved/i-IMGrome.jpg' } }),
        [moved]: () => new Response('0123456789'),
      });
      await expect(text(await followed.source.open('IMGrome', { start: 0 }, signal))).resolves.toBe('0123456789');

      const elsewhere = setup({
        '/api/v2/image/IMGrome-0': record(),
        [original]: () => new Response(null, { status: 302, headers: { location: 'https://example.test/i.jpg' } }),
      });
      await expect(elsewhere.source.open('IMGrome', { start: 0 }, signal)).rejects.toThrow(RemoteSourceError);
      expect(elsewhere.calls.map(({ url }) => url)).toEqual([`${API}/api/v2/image/IMGrome-0`, original]);

      const offered = setup({ '/api/v2/image/IMGrome-0': record({ ArchivedUri: 'https://example.test/i.jpg' }) });
      await expect(offered.source.open('IMGrome', { start: 0 }, signal)).rejects.toThrow(
        'SmugMug offered this file from an address Frameleaf does not trust',
      );
      expect(offered.calls).toHaveLength(1);
    });

    it('reports a file that has gone, and one SmugMug will not hand over', async () => {
      const gone = setup({ '/api/v2/image/IMGrome-0': status(404), '/api/v2/image/IMGrome': status(404) });
      await expect(gone.source.open('IMGrome', { start: 0 }, signal)).rejects.toThrow(
        'The file is no longer in SmugMug',
      );
      const refused = setup({ '/api/v2/image/IMGrome-0': record(), [original]: status(403) });
      const error = await thrown(() => refused.source.open('IMGrome', { start: 0 }, signal));
      expect(error).toBeInstanceOf(RemoteSourceError);
      expect(error).not.toBeInstanceOf(RemoteSourceAuthError);
      expect(holdsNoSecret(error.message)).toBe(true);
      await expect(gone.source.open('../user', { start: 0 }, signal)).rejects.toThrow(RemoteSourceError);
    });

    it('finds an image under its bare key when the numbered address is not there', async () => {
      const { source } = setup({
        '/api/v2/image/IMGrome-0': status(404),
        '/api/v2/image/IMGrome': record(),
        [original]: () => new Response('0123456789'),
      });
      await expect(text(await source.open('IMGrome', { start: 0 }, signal))).resolves.toBe('0123456789');
    });
  });

  describe('keywords and hidden images', () => {
    const hidden = answer(
      'Image',
      image('IMGhide', 'hidden.jpg', { Hidden: true, KeywordArray: ['Family', 'Private'] }),
    );
    const original = `${PHOTOS}/photos/i-IMGhide/0/example/O/i-IMGhide.jpg`;

    it('gives the keywords as tags from what the download already read', async () => {
      const { source, calls } = setup({
        '/api/v2/image/IMGhide-0': hidden,
        [original]: () => new Response('0123456789'),
      });
      await text(await source.open('IMGhide', { start: 0 }, signal));
      await expect(source.details('IMGhide', signal)).resolves.toEqual({ tags: ['Family', 'Private'], locked: false });
      expect(calls).toHaveLength(2);
    });

    it('puts a hidden image in Locked only on a connection that asks for it', async () => {
      const asked = setup({ '/api/v2/image/IMGhide-0': hidden }, { lockPrivate: true });
      await expect(asked.source.details('IMGhide', signal)).resolves.toMatchObject({ locked: true });
      const visible = setup({ ...inGallery('Public', ['Public']) }, { lockPrivate: true });
      await expect(visible.source.details('IMGrome', signal)).resolves.toEqual({ tags: [], locked: false });
    });

    const inGallery = (albumPrivacy: string, folders: string[]): Routes => ({
      '/api/v2/image/IMGrome-0': answer(
        'Image',
        image('IMGrome', 'rome.jpg', { Uris: { ImageAlbum: { Uri: '/api/v2/album/AKrome' } } }),
      ),
      '/api/v2/album/AKrome': answer('Album', {
        Privacy: albumPrivacy,
        Uris: { Node: { Uri: '/api/v2/node/NDrome' } },
      }),
      '/api/v2/node/NDrome!parents?start=1&count=100': answer('Node', [
        { NodeID: 'ROOT1' },
        ...folders.map((Privacy, index) => ({ NodeID: `FD${index}`, Privacy })),
      ]),
    });

    it('puts an image of a gallery that is not Public, or under a folder that is not, in Locked', async () => {
      for (const [album, folders] of [
        ['Private', ['Public']],
        ['Unlisted', ['Public']],
        ['Public', ['Public', 'Private']],
      ] as const) {
        const { source } = setup(inGallery(album, [...folders]), { lockPrivate: true });
        await expect(source.details('IMGrome', signal)).resolves.toMatchObject({ locked: true });
      }
    });

    it('asks once per gallery, and fails a file whose gallery cannot be read rather than import it unlocked', async () => {
      const { source, calls } = setup(inGallery('Private', []), { lockPrivate: true });
      await source.details('IMGrome', signal);
      await source.details('IMGrome', signal);
      expect(calls.filter(({ url }) => url.includes('/album/'))).toHaveLength(1);

      const lost = setup({ ...inGallery('Public', []), '/api/v2/album/AKrome': status(404) }, { lockPrivate: true });
      await expect(lost.source.details('IMGrome', signal)).rejects.toThrow(RemoteSourceError);
    });

    it('reads no gallery when the connection does not ask for Locked', async () => {
      const { source, calls } = setup(inGallery('Private', []));
      await expect(source.details('IMGrome', signal)).resolves.toMatchObject({ locked: false });
      expect(calls).toHaveLength(1);
    });
  });

  describe('provider', () => {
    it('is named smugmug and has no sign-in of its own yet', () => {
      const provider = smugmugRemoteSourceProvider();
      expect(provider.provider).toBe('smugmug');
      expect(provider.signIn).toBeUndefined();
      expect(provider.revoke).toBeUndefined();
    });

    it('checks the four values with one request and returns what is sealed', async () => {
      const { provider, calls } = setup(library());
      await expect(
        provider.credentials({ ...SECRETS, apiKey: ` ${SECRETS.apiKey} `, extra: 'dropped' }),
      ).resolves.toEqual({
        ...SECRETS,
        accountId: 'example',
        lockPrivate: false,
      });
      await expect(provider.credentials({ ...SECRETS, lockPrivate: true })).resolves.toMatchObject({
        lockPrivate: true,
      });
      expect(calls.map(({ url }) => url)).toEqual([`${API}/api/v2!authuser`, `${API}/api/v2!authuser`]);
    });

    it('refuses values that are missing or implausible without repeating them', async () => {
      const { provider, calls } = setup(library());
      const wrong: Array<[Record<string, unknown>, string]> = [
        [{ ...SECRETS, apiKey: undefined }, 'Enter a valid SmugMug API key'],
        [{ ...SECRETS, apiSecret: 'short' }, 'Enter a valid SmugMug API secret'],
        [{ ...SECRETS, accessToken: 'has a space in it' }, 'Enter a valid SmugMug access token'],
        [{ ...SECRETS, accessTokenSecret: 'x'.repeat(513) }, 'Enter a valid SmugMug access token secret'],
        [{ ...SECRETS, accessTokenSecret: 42 }, 'Enter a valid SmugMug access token secret'],
      ];
      for (const [input, message] of wrong) {
        const error = await thrown(() => Promise.resolve(provider.credentials(input)));
        expect(error).toBeInstanceOf(RemoteSourceError);
        expect(error.message).toBe(message);
      }
      expect(calls).toEqual([]);
    });

    it('says the details were not accepted when SmugMug refuses them, and nothing more', async () => {
      const { provider } = setup({ '/api/v2!authuser': status(401) });
      const error = await thrown(() => Promise.resolve(provider.credentials(SECRETS)));
      expect(error).toBeInstanceOf(RemoteSourceError);
      expect(error).not.toBeInstanceOf(RemoteSourceAuthError);
      expect(error.message).toBe('SmugMug did not accept these details. Check them and try again.');
    });

    it('asks for a new sign-in when what was saved cannot be used', () => {
      const { provider } = setup(library());
      const error = (() => {
        try {
          provider.open({ ...SECRETS, accessTokenSecret: undefined });
        } catch (error_) {
          return error_ as Error;
        }
      })();
      expect(error).toBeInstanceOf(RemoteSourceAuthError);
      expect(holdsNoSecret(error!.message)).toBe(true);
    });
  });

  describe('OAuth 1.0a PIN sign-in', () => {
    it('requests a temporary token and returns SmugMug read-only authorize URL', async () => {
      const seen: Array<{ url: string; auth: string }> = [];
      const result = await smugmugRequestToken(SECRETS.apiKey, SECRETS.apiSecret, {
        http: (url, init) => {
          seen.push({ url, auth: String((init.headers as Record<string, string>)?.Authorization ?? '') });
          return Promise.resolve(
            new Response('oauth_token=REQ_TOKEN_123&oauth_token_secret=REQ_SECRET_456&oauth_callback_confirmed=true', {
              status: 200,
            }),
          );
        },
        now: () => 1_700_000_000_000,
        nonce: () => 'fixed-nonce',
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('https://secure.smugmug.com/services/oauth/1.0a/getRequestToken');
      expect(seen[0].auth).toContain('oauth_callback="oob"');
      expect(seen[0].auth).not.toContain('oauth_token=');
      expect(result).toEqual({
        requestToken: 'REQ_TOKEN_123',
        requestTokenSecret: 'REQ_SECRET_456',
        authorizationUrl:
          'https://secure.smugmug.com/services/oauth/1.0a/authorize?oauth_token=REQ_TOKEN_123&Access=Full&Permissions=Read',
      });
    });

    it('exchanges the request token and verifier for an access token', async () => {
      const seen: Array<{ url: string; auth: string }> = [];
      const result = await smugmugAccessToken(
        SECRETS.apiKey,
        SECRETS.apiSecret,
        'REQ_TOKEN_123',
        'REQ_SECRET_456',
        ' 654321 ',
        {
          http: (url, init) => {
            seen.push({ url, auth: String((init.headers as Record<string, string>)?.Authorization ?? '') });
            return Promise.resolve(
              new Response('oauth_token=ACC_TOKEN_789&oauth_token_secret=ACC_SECRET_000', { status: 200 }),
            );
          },
          now: () => 1_700_000_000_000,
          nonce: () => 'fixed-nonce',
        },
      );
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('https://secure.smugmug.com/services/oauth/1.0a/getAccessToken');
      expect(seen[0].auth).toContain('oauth_verifier="654321"');
      expect(seen[0].auth).toContain('oauth_token="REQ_TOKEN_123"');
      expect(result).toEqual({ accessToken: 'ACC_TOKEN_789', accessTokenSecret: 'ACC_SECRET_000' });
    });

    it('rejects bad API keys and invalid verifiers cleanly', async () => {
      await expect(smugmugRequestToken('short', SECRETS.apiSecret)).rejects.toThrow('Enter a valid SmugMug API key');
      await expect(
        smugmugRequestToken(SECRETS.apiKey, SECRETS.apiSecret, {
          http: () => Promise.resolve(new Response('nope', { status: 401 })),
        }),
      ).rejects.toThrow('SmugMug did not accept that API key and secret. Check them and try again.');
      await expect(
        smugmugAccessToken(SECRETS.apiKey, SECRETS.apiSecret, 'REQ_TOKEN_123', 'REQ_SECRET_456', ' '.repeat(3)),
      ).rejects.toThrow('Enter the verification code shown by SmugMug');
      await expect(
        smugmugAccessToken(SECRETS.apiKey, SECRETS.apiSecret, 'REQ_TOKEN_123', 'REQ_SECRET_456', '123456', {
          http: () => Promise.resolve(new Response('nope', { status: 401 })),
        }),
      ).rejects.toThrow('SmugMug did not accept that verification code. Check the code and try again.');
    });
  });
});
