import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  ProviderHttp,
  type ProviderHttpOptions,
  discard,
  watchedDownload,
} from 'src/import-connectors/provider-http.js';
import {
  type RemoteFolder,
  type RemoteItem,
  type RemoteItemDetails,
  type RemoteListing,
  type RemoteScanBatch,
  type RemoteSource,
  RemoteSourceAuthError,
  RemoteSourceError,
  type RemoteSourceProvider,
  type RemoteSourceSession,
} from 'src/import-connectors/remote-source.js';
import { TakeoutStagingError } from 'src/repositories/takeout-staging.repository.js';
import { mimeTypes } from 'src/utils/mime-types.js';

/**
 * SmugMug as an import source (FL-1047). It only reads: every request is a GET of the account, the
 * folder tree, a gallery's images or an original file, sent to SmugMug's own hosts and nowhere else,
 * with redirects followed by hand and only to those hosts. What SmugMug says in an error is never
 * passed on, and no message or log here holds a key, a token or a signature.
 *
 * Requests are signed with OAuth 1.0a (HMAC-SHA1). The four values that takes are the same whether a
 * sign-in through Frameleaf Cloud or the owner's own SmugMug API key supplied them, so how people
 * connect can be decided later without touching this file.
 */
export const SMUGMUG_PROVIDER = 'smugmug';

/** Set to `1` or `true` to offer SmugMug on this server. Off by default until its sign-in screens exist. */
export const SMUGMUG_FLAG = 'FRAMELEAF_IMPORT_SMUGMUG';
export const smugmugEnabled = (env: Record<string, string | undefined> = process.env) =>
  ['1', 'true'].includes(env[SMUGMUG_FLAG]?.trim().toLowerCase() ?? '');

const API = 'https://api.smugmug.com';
const OAUTH_REQUEST_TOKEN = 'https://secure.smugmug.com/services/oauth/1.0a/getRequestToken';
const OAUTH_AUTHORIZE = 'https://secure.smugmug.com/services/oauth/1.0a/authorize';
const OAUTH_ACCESS_TOKEN = 'https://secure.smugmug.com/services/oauth/1.0a/getAccessToken';
const PAGE_SIZE = 100;
const BATCH_SIZE = 500;
const MAX_DEPTH = 32;
const MAX_REDIRECTS = 3;
const MAX_TAGS = 100;
const SECRET_MIN = 8;
const SECRET_MAX = 512;
/** Node ids, gallery keys and image keys as they may appear in an address. */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;

export type SmugMugCredentials = {
  /** The OAuth consumer key and secret: SmugMug calls them the API key and secret. */
  apiKey: string;
  apiSecret: string;
  /** The account's access token and its secret. */
  accessToken: string;
  accessTokenSecret: string;
};

export type SmugMugOptions = ProviderHttpOptions & {
  /** Hidden images go into Locked. Off leaves them as normal items. */
  lockPrivate?: boolean;
  nonce?: () => string;
};

/** RFC 3986 unreserved characters stay; everything else is `%XX` in upper case (RFC 5849, 3.6). */
export const oauthPercentEncode = (value: string) =>
  encodeURIComponent(value).replaceAll(/[!'()*]/g, (c) => `%${c.codePointAt(0)!.toString(16).toUpperCase()}`);

export type SmugMugOAuthCredentials = {
  apiKey: string;
  apiSecret: string;
  accessToken?: string;
  accessTokenSecret?: string;
};

/**
 * The OAuth 1.0a `Authorization` header for one request (RFC 5849, HMAC-SHA1). The address's query
 * and `body` (a form-encoded body's fields) are signed with the protocol's own parameters.
 */
export const oauth1Header = (
  method: string,
  address: string,
  credentials: SmugMugOAuthCredentials,
  {
    nonce,
    timestamp,
    body = [],
    extra = [],
  }: { nonce: string; timestamp: number; body?: Array<[string, string]>; extra?: Array<[string, string]> },
) => {
  const url = new URL(address);
  const oauth: Array<[string, string]> = [
    ...extra,
    ['oauth_consumer_key', credentials.apiKey],
    ['oauth_nonce', nonce],
    ['oauth_signature_method', 'HMAC-SHA1'],
    ['oauth_timestamp', String(timestamp)],
    ...(credentials.accessToken ? ([['oauth_token', credentials.accessToken]] as Array<[string, string]>) : []),
    ['oauth_version', '1.0'],
  ];
  const parameters = [...url.searchParams, ...body, ...oauth]
    .map(([key, value]) => [oauthPercentEncode(key), oauthPercentEncode(value)])
    .toSorted(([a, x], [b, y]) => (a === b ? (x < y ? -1 : Number(x > y)) : a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  // `URL` has already lower-cased the scheme and host and dropped a default port.
  const base = [method.toUpperCase(), `${url.origin}${url.pathname}`, parameters]
    .map((part) => oauthPercentEncode(part))
    .join('&');
  const key = `${oauthPercentEncode(credentials.apiSecret)}&${oauthPercentEncode(credentials.accessTokenSecret ?? '')}`;
  const signature = createHmac('sha1', key).update(base).digest('base64');
  return `OAuth ${[...oauth, ['oauth_signature', signature]]
    .map(([name, value]) => `${name}="${oauthPercentEncode(value)}"`)
    .join(', ')}`;
};

/** An address on SmugMug's own hosts over HTTPS: the only place a signed request is ever sent. */
export const isSmugMugUrl = (address: unknown): address is string => {
  if (typeof address !== 'string') {
    return false;
  }
  try {
    const url = new URL(address);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      (url.hostname === 'smugmug.com' || url.hostname.endsWith('.smugmug.com'))
    );
  } catch {
    return false;
  }
};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const count = (value: unknown) => {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
};
const dateOf = (...values: unknown[]) => {
  for (const value of values) {
    const date = typeof value === 'string' && value ? new Date(value) : undefined;
    if (date && !Number.isNaN(date.getTime())) {
      return date;
    }
  }
  return new Date(NaN);
};

/** A link in an answer is an object with a `Uri`, or the address itself in SmugMug's terse form. */
const uriOf = (value: unknown) => (isObject(value) ? text(value.Uri) : text(value));
const lastKey = (uri: string, kind: string) => {
  const key = new RegExp(`/${kind}/([^/!?]+)`).exec(uri)?.[1] ?? '';
  return KEY.test(key) ? key : undefined;
};

/** A folder, gallery or file name as one path segment. */
const segment = (name: unknown, fallback: string) =>
  text(name)
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[/\\\u{0}-\u{1F}\u{7F}]/gu, '-')
    .trim()
    .replace(/^\.+$/, '') || fallback;

const idsOf = (path: string) => {
  const ids = path.split('/').filter(Boolean);
  if (ids.some((id) => !KEY.test(id))) {
    throw new RemoteSourceError('That folder is no longer in SmugMug');
  }
  return ids;
};

/** The folders to walk: one inside another chosen folder is already covered by it. */
export const smugmugRoots = (roots: string[]) => {
  const cleaned = [...new Set(roots.map((root) => root.split('/').filter(Boolean).join('/')))];
  if (cleaned.length === 0 || cleaned.includes('')) {
    return [''];
  }
  return cleaned.filter((root) => cleaned.every((other) => !root.startsWith(`${other}/`)));
};

/** The title and the caption together: either alone, or the title above the caption. */
export const smugmugCaption = (title: unknown, caption: unknown) => {
  const [heading, body] = [text(title).trim(), text(caption).trim()];
  if (heading && body && heading !== body) {
    return `${heading}\n\n${body}`;
  }
  return body || heading || undefined;
};

/** Keywords as SmugMug lists them, or its older single string split on `;` and `,`. */
export const smugmugKeywords = (image: Json) => {
  const listed = Array.isArray(image.KeywordArray) ? image.KeywordArray : text(image.Keywords).split(/[;,]/);
  const keywords = listed.flatMap((keyword) => (typeof keyword === 'string' && keyword.trim() ? [keyword.trim()] : []));
  return [...new Set(keywords)].slice(0, MAX_TAGS);
};

/** One image of a gallery as a file to import. Null for what is not a photo or video with a key. */
export const smugmugItem = (image: Json, album: string[]): RemoteItem | null => {
  const key = text(image.ImageKey);
  const name = segment(image.FileName, '');
  if (!KEY.test(key) || !name || !mimeTypes.isAsset(name)) {
    return null;
  }
  const tags = smugmugKeywords(image);
  return {
    remoteId: key,
    path: [...album, name].join('/'),
    // Neither size fails the framework's check, so the file is counted as rejected rather than guessed at.
    size: count(image.ArchivedSize) ?? count(image.OriginalSize) ?? -1,
    modifiedAt: dateOf(image.LastUpdated, image.DateTimeUploaded, image.Date),
    contentHash: text(image.ArchivedMD5) || undefined,
    albumHint: album.length > 0 ? album.join('/') : null,
    caption: smugmugCaption(image.Title, image.Caption),
    ...(tags.length > 0 && { tags }),
    ...(image.Hidden === true && { private: true }),
  };
};

/** A folder further down that SmugMug would not show: the scan goes past it. */
class SmugMugRefused extends RemoteSourceError {}

type Node = { id: string; type: string; name: string; albumKey?: string };
const changed = () => new TakeoutStagingError('The file changed in SmugMug while it was downloading');
const gone = () => new RemoteSourceError('The file is no longer in SmugMug');

export class SmugMugSource implements RemoteSource {
  #http: ProviderHttp;
  #lockPrivate: boolean;
  #now: () => number;
  #root?: Promise<{ nick: string; name: string; nodeId: string }>;
  /** Image records read for a download, so the keywords and hidden flag cost no second request. */
  #images = new Map<string, Json>();
  /** Per gallery: whether it or a folder above it is not Public. */
  #galleries = new Map<string, Promise<boolean>>();

  constructor(credentials: SmugMugCredentials, accountId: string, options: SmugMugOptions = {}) {
    const http = options.http ?? ((url, init) => fetch(url, init));
    const now = options.now ?? Date.now;
    const nonce = options.nonce ?? (() => randomBytes(16).toString('hex'));
    this.#now = now;
    this.#lockPrivate = options.lockPrivate === true;
    this.#http = new ProviderHttp('SmugMug', { get: () => Promise.resolve('') }, accountId, {
      ...options,
      // Signed here, so every try of a request carries its own nonce and time.
      http: async (url, init) => {
        const response = await http(url, {
          ...init,
          headers: {
            ...init.headers,
            Authorization: oauth1Header(init.method ?? 'GET', url, credentials, {
              nonce: nonce(),
              timestamp: Math.floor(now() / 1000),
            }),
          },
        });
        return this.withRetryAfter(response);
      },
    });
  }

  /** SmugMug's own rate headers say when the limit resets; the shared loop reads `Retry-After`. */
  private async withRetryAfter(response: Response) {
    const reset = count(response.headers.get('x-ratelimit-reset'));
    if (response.status !== 429 || response.headers.has('retry-after') || reset === undefined) {
      return response;
    }
    await discard(response);
    const nowSeconds = Math.floor(this.#now() / 1000);
    // Either the moment it resets or how long until then.
    const seconds = reset > 1_000_000_000 ? Math.max(0, reset - nowSeconds) : reset;
    return new Response(null, { status: 429, headers: { 'retry-after': String(seconds) } });
  }

  /** One answer of the API. Null when what was asked for is not there. */
  private async api(path: string, signal: AbortSignal, account = false): Promise<Json | null> {
    const response = await this.#http.send(
      `${API}${path}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      signal,
      { authorized: false },
    );
    if (response.status === 401 || (account && response.status === 403)) {
      await discard(response);
      throw new RemoteSourceAuthError('SmugMug no longer accepts this sign-in. Sign in again.');
    }
    if (response.status === 404) {
      await discard(response);
      return null;
    }
    if (!response.ok) {
      await discard(response);
      throw response.status === 403
        ? new SmugMugRefused('SmugMug would not show this folder')
        : new RemoteSourceError('SmugMug would not answer this request');
    }
    const body = (await response.json().catch(() => null)) as Json | null;
    if (!isObject(body) || !isObject(body.Response)) {
      throw new RemoteSourceError('SmugMug sent an answer that could not be read');
    }
    return body.Response;
  }

  /** Every page of a list, following SmugMug's own "next page" for as long as it stays on the API. */
  private async *pages(first: string, locators: string[], signal: AbortSignal): AsyncGenerator<Json[]> {
    const asked = new Set<string>();
    for (let next: string | undefined = first; next && !asked.has(next);) {
      asked.add(next);
      const body = await this.api(next, signal);
      if (!body) {
        return;
      }
      const list = locators.map((locator) => body[locator]).find((value) => Array.isArray(value)) as unknown[];
      yield (list ?? []).filter((entry) => isObject(entry));
      const following = isObject(body.Pages) ? text(body.Pages.NextPage) : '';
      next = following.startsWith('/api/v2/') && new URL(following, API).origin === API ? following : undefined;
    }
  }

  /** Who the credentials belong to, and the top of their folder tree. Asked once per source. */
  account(signal: AbortSignal) {
    this.#root ??= (async () => {
      const body = await this.api('/api/v2!authuser', signal, true);
      const user = isObject(body?.User) ? body.User : {};
      const nodeId = lastKey(uriOf(isObject(user.Uris) ? user.Uris.Node : undefined), 'node');
      const nick = text(user.NickName);
      if (!nodeId || !nick) {
        throw new RemoteSourceError('SmugMug did not say which account this is');
      }
      return { nick, name: text(user.Name).trim() || nick, nodeId };
    })();
    // A failure is not remembered: the next call asks again.
    void this.#root.catch(() => (this.#root = undefined));
    return this.#root;
  }

  private toNode(entry: Json): Node | null {
    const id = text(entry.NodeID);
    const type = text(entry.Type);
    if (!KEY.test(id) || (type !== 'Folder' && type !== 'Album')) {
      return null;
    }
    const albumKey = lastKey(uriOf(isObject(entry.Uris) ? entry.Uris.Album : undefined), 'album');
    return { id, type, name: segment(entry.Name, text(entry.UrlName) || id), albumKey };
  }

  private children(nodeId: string, signal: AbortSignal) {
    return this.pages(`/api/v2/node/${nodeId}!children?start=1&count=${PAGE_SIZE}`, ['Node'], signal);
  }

  async listFolders(path: string): Promise<RemoteListing> {
    const signal = AbortSignal.timeout(5 * 60_000);
    const ids = idsOf(path);
    const nodeId = ids.at(-1) ?? (await this.account(signal)).nodeId;
    const folders: RemoteFolder[] = [];
    for await (const page of this.children(nodeId, signal)) {
      for (const entry of page) {
        const node = this.toNode(entry);
        if (node) {
          folders.push({ path: [...ids, node.id].join('/'), name: node.name });
        }
      }
    }
    return { folders: folders.toSorted((a, b) => a.name.localeCompare(b.name)) };
  }

  /** A chosen folder or gallery, with the names of the folders above it for its album path. */
  private async chosen(root: string, signal: AbortSignal): Promise<{ node: Node; album: string[] }> {
    if (!root) {
      const { nodeId } = await this.account(signal);
      return { node: { id: nodeId, type: 'Folder', name: '' }, album: [] };
    }
    const nodes: Node[] = [];
    for (const id of idsOf(root)) {
      const body = await this.api(`/api/v2/node/${id}`, signal);
      const node = isObject(body?.Node) ? this.toNode(body.Node) : null;
      if (!node) {
        // Otherwise a folder that has gone would look like a scan that found nothing new.
        throw new RemoteSourceError('The chosen folders are no longer in SmugMug. Choose them again.');
      }
      nodes.push(node);
    }
    return { node: nodes.at(-1)!, album: nodes.map(({ name }) => name) };
  }

  /**
   * Walks the chosen folders and lists each gallery's images. SmugMug has no "what changed since", so
   * everything is listed again and the framework leaves out what it has already seen: an image keeps
   * its key for life, which is what makes a second scan offer only what is new.
   */
  async *scan(roots: string[], _cursor: unknown, signal: AbortSignal): AsyncGenerator<RemoteScanBatch> {
    const visited = new Set<string>();
    let skippedFolders = 0;
    let batch: RemoteItem[] = [];

    for (const root of smugmugRoots(roots)) {
      const start = await this.chosen(root, signal);
      const stack = [{ ...start, depth: 0 }];
      while (stack.length > 0) {
        signal.throwIfAborted();
        const { node, album, depth } = stack.pop()!;
        if (visited.has(node.id)) {
          continue;
        }
        visited.add(node.id);
        try {
          if (node.type === 'Album') {
            if (!node.albumKey) {
              skippedFolders++;
              continue;
            }
            const first = `/api/v2/album/${node.albumKey}!images?start=1&count=${PAGE_SIZE}`;
            for await (const page of this.pages(first, ['AlbumImage', 'Image'], signal)) {
              batch.push(...page.flatMap((image) => smugmugItem(image, album) ?? []));
              if (batch.length >= BATCH_SIZE) {
                yield { items: batch };
                batch = [];
              }
            }
            continue;
          }
          if (depth >= MAX_DEPTH) {
            throw new RemoteSourceError('These folders are nested too deeply to import. Choose a folder further down.');
          }
          for await (const page of this.children(node.id, signal)) {
            for (const entry of page) {
              const child = this.toNode(entry);
              if (child) {
                stack.push({ node: child, album: [...album, child.name], depth: depth + 1 });
              }
            }
          }
        } catch (error) {
          // One folder SmugMug will not show does not cost the rest; it is looked at again next time.
          if (depth > 0 && error instanceof SmugMugRefused) {
            skippedFolders++;
            continue;
          }
          throw error;
        }
      }
    }
    yield { items: batch, cursor: { listedAt: new Date(this.#now()).toISOString() }, skippedFolders };
  }

  /** The image as SmugMug has it now: where its original is, and what the scan's size and digest should match. */
  private async image(remoteId: string, signal: AbortSignal): Promise<Json> {
    if (!KEY.test(remoteId)) {
      throw gone();
    }
    // An image's address ends in a serial number, 0 for all but the oldest accounts' images.
    for (const id of /-\d+$/.test(remoteId) ? [remoteId] : [`${remoteId}-0`, remoteId]) {
      const body = await this.api(`/api/v2/image/${id}`, signal);
      if (isObject(body?.Image)) {
        this.#images.set(remoteId, body.Image);
        return body.Image;
      }
    }
    throw gone();
  }

  async details(remoteId: string, signal: AbortSignal): Promise<RemoteItemDetails> {
    const image = this.#images.get(remoteId) ?? (await this.image(remoteId, signal));
    this.#images.delete(remoteId);
    const locked = this.#lockPrivate && (image.Hidden === true || (await this.galleryPrivate(image, signal)));
    return { tags: smugmugKeywords(image), locked };
  }

  /**
   * Whether the image's gallery, or any folder above it, is anything but Public (Unlisted or Private).
   * Asked once per gallery. What cannot be read throws, so the file fails rather than coming in unlocked.
   */
  private galleryPrivate(image: Json, signal: AbortSignal): Promise<boolean> {
    const albumUri = uriOf(isObject(image.Uris) ? image.Uris.ImageAlbum : undefined);
    const albumKey = lastKey(albumUri, 'album');
    if (!albumKey) {
      return Promise.reject(new RemoteSourceError('SmugMug did not say which gallery this file is in'));
    }
    let answer = this.#galleries.get(albumKey);
    if (!answer) {
      answer = (async () => {
        const body = await this.api(`/api/v2/album/${albumKey}`, signal);
        const album = isObject(body?.Album) ? body.Album : null;
        if (!album) {
          throw new RemoteSourceError('SmugMug did not say whether this gallery is private');
        }
        if (text(album.Privacy) !== 'Public') {
          return true;
        }
        const nodeId = lastKey(uriOf(isObject(album.Uris) ? album.Uris.Node : undefined), 'node');
        if (!nodeId) {
          return false;
        }
        for await (const page of this.pages(
          `/api/v2/node/${nodeId}!parents?start=1&count=${PAGE_SIZE}`,
          ['Node'],
          signal,
        )) {
          // The account's own top folder has no Privacy of its own to go by.
          if (page.some((node) => node.Privacy !== undefined && text(node.Privacy) !== 'Public')) {
            return true;
          }
        }
        return false;
      })();
      // A failure is not remembered: the next file asks again.
      void answer.catch(() => this.#galleries.delete(albumKey));
      this.#galleries.set(albumKey, answer);
    }
    return answer;
  }

  async open(
    remoteId: string,
    { start, contentHash, size }: { start: number; contentHash?: string; size?: number },
    signal: AbortSignal,
  ): Promise<Readable> {
    const image = await this.image(remoteId, signal);
    const archivedSize = count(image.ArchivedSize);
    if (
      start > 0 &&
      ((contentHash && text(image.ArchivedMD5) !== contentHash) ||
        (size !== undefined && archivedSize !== undefined && archivedSize !== size))
    ) {
      // Thrown as a staging failure so the partial file is dropped and the next try starts from the top.
      throw changed();
    }

    let address: unknown = image.ArchivedUri;
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isSmugMugUrl(address)) {
        throw new RemoteSourceError('SmugMug offered this file from an address Frameleaf does not trust');
      }
      response = await this.#http.send(
        address,
        { method: 'GET', headers: start > 0 ? { Range: `bytes=${start}-` } : {} },
        signal,
        { stream: true, authorized: false },
      );
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        break;
      }
      const location = response.headers.get('location');
      await discard(response);
      response = undefined;
      address = location && URL.canParse(location, address) ? new URL(location, address).href : undefined;
    }
    if (!response) {
      throw new RemoteSourceError('SmugMug would not hand over this file');
    }
    if (response.status === 404) {
      await discard(response);
      throw gone();
    }
    if (start > 0 && response.status === 416) {
      await discard(response);
      throw changed();
    }
    if (!response.ok || !response.body) {
      await discard(response);
      throw new RemoteSourceError('SmugMug would not hand over this file');
    }
    if (start > 0) {
      const range = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(response.headers.get('content-range')?.trim() ?? '');
      if (
        response.status !== 206 ||
        Number(range?.[1]) !== start ||
        (size !== undefined && range?.[2] !== '*' && Number(range?.[2]) !== size)
      ) {
        await discard(response);
        throw changed();
      }
    } else if (response.status === 206) {
      await discard(response);
      throw new RemoteSourceError('SmugMug sent part of a file that was asked for whole');
    }
    return watchedDownload(Readable.fromWeb(response.body as WebReadableStream), 'SmugMug');
  }
}

/** Names an account that has no name yet in the shared rate-limit pause, without holding its token. */
const pauseKey = ({ accessToken }: SmugMugCredentials) =>
  createHash('sha256').update(accessToken).digest('hex').slice(0, 16);

const NAMES: Array<[keyof SmugMugCredentials, string]> = [
  ['apiKey', 'API key'],
  ['apiSecret', 'API secret'],
  ['accessToken', 'access token'],
  ['accessTokenSecret', 'access token secret'],
];

const validateSecret = (value: unknown, label: string, fail: (label: string) => Error) => {
  const trimmed = text(value).trim();
  if (trimmed.length < SECRET_MIN || trimmed.length > SECRET_MAX || !/^[!-~]+$/.test(trimmed)) {
    throw fail(label);
  }
  return trimmed;
};

/** The four values, or a message that names the one that is wrong without repeating any of them. */
const readCredentials = (input: Record<string, unknown>, fail: (label: string) => Error): SmugMugCredentials => {
  const values = {} as SmugMugCredentials;
  for (const [key, label] of NAMES) {
    values[key] = validateSecret(input[key], label, fail);
  }
  return values;
};

const readOAuthForm = async (response: Response, authMessage: string, failMessage: string) => {
  if (response.status === 401 || response.status === 403) {
    await discard(response);
    throw new RemoteSourceError(authMessage);
  }
  if (!response.ok) {
    await discard(response);
    throw new RemoteSourceError(failMessage);
  }
  const params = new URLSearchParams(await response.text());
  const token = params.get('oauth_token')?.trim() ?? '';
  const tokenSecret = params.get('oauth_token_secret')?.trim() ?? '';
  if (!token || !tokenSecret) {
    throw new RemoteSourceError(failMessage);
  }
  return { token, tokenSecret };
};

/**
 * Step 1 of OAuth 1.0a PIN-based authorization with the owner's own SmugMug API key and secret (FL-1047).
 * Requests a temporary token with `oauth_callback=oob` and returns SmugMug's read-only authorize URL.
 */
export const smugmugRequestToken = async (
  rawApiKey: string,
  rawApiSecret: string,
  options: SmugMugOptions = {},
): Promise<{ requestToken: string; requestTokenSecret: string; authorizationUrl: string }> => {
  const apiKey = validateSecret(
    rawApiKey,
    'API key',
    (label) => new RemoteSourceError(`Enter a valid SmugMug ${label}`),
  );
  const apiSecret = validateSecret(
    rawApiSecret,
    'API secret',
    (label) => new RemoteSourceError(`Enter a valid SmugMug ${label}`),
  );
  const http = options.http ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const nonce = options.nonce ?? (() => randomBytes(16).toString('hex'));
  let response: Response;
  try {
    response = await http(OAUTH_REQUEST_TOKEN, {
      method: 'POST',
      headers: {
        Authorization: oauth1Header(
          'POST',
          OAUTH_REQUEST_TOKEN,
          { apiKey, apiSecret },
          { nonce: nonce(), timestamp: Math.floor(now() / 1000), extra: [['oauth_callback', 'oob']] },
        ),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new RemoteSourceError('Could not reach SmugMug. Try again in a moment.');
  }
  const { token: requestToken, tokenSecret: requestTokenSecret } = await readOAuthForm(
    response,
    'SmugMug did not accept that API key and secret. Check them and try again.',
    'SmugMug could not start signing in. Try again in a moment.',
  );
  const authorizationUrl = `${OAUTH_AUTHORIZE}?oauth_token=${encodeURIComponent(requestToken)}&Access=Full&Permissions=Read`;
  return { requestToken, requestTokenSecret, authorizationUrl };
};

/**
 * Step 2 of OAuth 1.0a PIN-based authorization (FL-1047): exchanges the temporary token and the
 * 6-digit verification code from SmugMug for a read-only access token and secret.
 */
export const smugmugAccessToken = async (
  rawApiKey: string,
  rawApiSecret: string,
  requestToken: string,
  requestTokenSecret: string,
  rawVerifier: string,
  options: SmugMugOptions = {},
): Promise<{ accessToken: string; accessTokenSecret: string }> => {
  const apiKey = validateSecret(
    rawApiKey,
    'API key',
    (label) => new RemoteSourceError(`Enter a valid SmugMug ${label}`),
  );
  const apiSecret = validateSecret(
    rawApiSecret,
    'API secret',
    (label) => new RemoteSourceError(`Enter a valid SmugMug ${label}`),
  );
  const verifier = text(rawVerifier).trim();
  if (!verifier || verifier.length > 128 || !/^[!-~]+$/.test(verifier)) {
    throw new RemoteSourceError('Enter the verification code shown by SmugMug');
  }
  const http = options.http ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const nonce = options.nonce ?? (() => randomBytes(16).toString('hex'));
  let response: Response;
  try {
    response = await http(OAUTH_ACCESS_TOKEN, {
      method: 'POST',
      headers: {
        Authorization: oauth1Header(
          'POST',
          OAUTH_ACCESS_TOKEN,
          { apiKey, apiSecret, accessToken: requestToken, accessTokenSecret: requestTokenSecret },
          { nonce: nonce(), timestamp: Math.floor(now() / 1000), extra: [['oauth_verifier', verifier]] },
        ),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new RemoteSourceError('Could not reach SmugMug. Try again in a moment.');
  }
  const { token: accessToken, tokenSecret: accessTokenSecret } = await readOAuthForm(
    response,
    'SmugMug did not accept that verification code. Check the code and try again.',
    'SmugMug could not finish signing in. Start again.',
  );
  return { accessToken, accessTokenSecret };
};

/**
 * SmugMug as a provider. `credentials` takes `{ apiKey, apiSecret, accessToken, accessTokenSecret }`
 * and the option `lockPrivate`, checks them with one request for the account, and returns what is
 * sealed. There is no `signIn` yet: a sign-in through Frameleaf Cloud would end in the same four values.
 */
export const smugmugRemoteSourceProvider = (
  options: SmugMugOptions = {},
): Omit<RemoteSourceProvider, 'open'> & {
  open(credentials: Record<string, unknown>, session?: RemoteSourceSession): SmugMugSource;
} => ({
  provider: SMUGMUG_PROVIDER,
  async credentials(input) {
    const credentials = readCredentials(input, (label) => new RemoteSourceError(`Enter a valid SmugMug ${label}`));
    let account;
    try {
      account = await new SmugMugSource(credentials, pauseKey(credentials), options).account(
        AbortSignal.timeout(60_000),
      );
    } catch (error) {
      if (error instanceof RemoteSourceAuthError) {
        throw new RemoteSourceError('SmugMug did not accept these details. Check them and try again.');
      }
      throw error;
    }
    return { ...credentials, accountId: account.nick, lockPrivate: input.lockPrivate === true };
  },
  open(saved) {
    const credentials = readCredentials(
      saved,
      () => new RemoteSourceAuthError('The saved sign-in can no longer be read. Sign in again.'),
    );
    return new SmugMugSource(credentials, text(saved.accountId) || pauseKey(credentials), {
      ...options,
      lockPrivate: saved.lockPrivate === true,
    });
  },
});
