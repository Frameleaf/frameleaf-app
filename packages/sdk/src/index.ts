import {
  createFrameleafTransport,
  defaults,
  encodeQuery,
  HttpError,
  joinUrl,
  mergeHeaders,
  servers,
  type ClientDefaults,
  type FrameleafTransport,
  type RequestOpts,
} from './runtime.js';
import type { streamServerLogs as generatedStreamServerLogs } from './generated/operations/server.js';
import { uploadTakeoutArchiveChunk as generatedUploadTakeoutArchiveChunk } from './generated/operations/assets.js';
import * as generatedOperations from './generated/operations/index.js';
import { MalformedResponseError } from './fetch-errors.js';
import { listDurableJobRunItems, listDurableJobRuns } from './job-runs.js';

export * from './runtime.js';
export * from './generated/index.js';
export * from './fetch-errors.js';
export * from './job-runs.js';
export * from './resumable-upload.js';

export const streamServerLogs = (
  { level, q, since, worker }: Parameters<typeof generatedStreamServerLogs>[0],
  opts?: Parameters<typeof generatedStreamServerLogs>[1],
): Promise<Response> => {
  const { isolateDefaults, ...restOpts } = opts ?? {};
  const { baseUrl, fetch: request = fetch, ...init } = isolateDefaults
    ? { baseUrl: servers.server1, ...restOpts }
    : { ...defaults, ...restOpts };
  const headers = new Headers(
    isolateDefaults ? mergeHeaders(restOpts.headers) : mergeHeaders(defaults.headers, restOpts.headers),
  );
  headers.set('Accept', 'text/event-stream');
  return request(joinUrl(baseUrl, `/admin/logs/stream${encodeQuery({ level, q, since, worker })}`), {
    ...init,
    headers,
  });
};

// Raw Blob operations do not impose a fixed Content-Type in generated code.
// Keep the octet-stream default here with global-then-per-request header precedence.
export const uploadTakeoutArchiveChunk: typeof generatedUploadTakeoutArchiveChunk = (params, opts) =>
  generatedUploadTakeoutArchiveChunk(params, {
    ...opts,
    headers: mergeHeaders(
      mergeHeaders({ 'Content-Type': 'application/octet-stream' }, defaults.headers),
      opts?.headers,
    ),
  });

export interface InitOptions {
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  /** The fetch every generated call uses, for a client that must control how requests are sent. */
  fetch?: typeof fetch;
}

export const init = ({
  baseUrl,
  apiKey,
  headers,
  fetch: request,
}: InitOptions) => {
  setBaseUrl(baseUrl);
  setApiKey(apiKey);
  if (headers) {
    setHeaders(headers);
  }
  if (request) {
    defaults.fetch = request;
  }
};

export const getBaseUrl = () => defaults.baseUrl;

export const setBaseUrl = (baseUrl: string) => {
  defaults.baseUrl = baseUrl;
};

export const setApiKey = (apiKey: string) => {
  defaults.headers = defaults.headers || {};
  defaults.headers['x-api-key'] = apiKey;
};

export const setHeader = (key: string, value: string) => {
  assertNoApiKey(key);
  defaults.headers = defaults.headers || {};
  defaults.headers[key] = value;
};

export const setHeaders = (headers: Record<string, string>) => {
  defaults.headers = defaults.headers || {};
  for (const [key, value] of Object.entries(headers)) {
    assertNoApiKey(key);
    defaults.headers[key] = value;
  }
};

const assertNoApiKey = (headerKey: string) => {
  if (headerKey.toLowerCase() === 'x-api-key') {
    throw new Error('The API key header can only be set using setApiKey().');
  }
};

const isJsonMediaType = (value: string) =>
  /^[^/\s]+\/(?:json|[^/\s]+\+json)$/i.test(value.split(';', 1)[0].trim());

export const jsonOnly =
  (impl?: typeof fetch): typeof fetch =>
  async (input, options) => {
    const response = await (impl ?? fetch)(input, options);
    if (response.status === 204) {
      return response;
    }

    const headers =
      options?.headers ??
      (input instanceof Request ? input.headers : undefined);
    const accept = new Headers(headers).get('accept');
    if (!accept?.split(',').some(isJsonMediaType)) {
      return response;
    }

    const contentType = response.headers.get('content-type');
    if (!contentType || !isJsonMediaType(contentType)) {
      throw new MalformedResponseError(
        'Expected a JSON response',
        response.url,
        response.status,
        contentType,
      );
    }

    return response;
  };

export const setFetch = (impl: typeof fetch) => {
  defaults.fetch = jsonOnly(impl);
};

defaults.fetch = jsonOnly();

export interface FrameleafClientOptions extends Partial<ClientDefaults> {
  apiKey?: string;
}

type GeneratedOperationsMap = typeof generatedOperations;

export type FrameleafClient = Omit<
  GeneratedOperationsMap,
  'streamServerLogs' | 'uploadTakeoutArchiveChunk'
> & {
  readonly defaults: ClientDefaults;
  readonly transport: FrameleafTransport;
  getBaseUrl: () => string;
  setBaseUrl: (baseUrl: string) => void;
  setApiKey: (apiKey: string) => void;
  setHeader: (key: string, value: string) => void;
  setHeaders: (headers: Record<string, string>) => void;
  setFetch: (impl: typeof fetch) => void;
  streamServerLogs: typeof streamServerLogs;
  uploadTakeoutArchiveChunk: typeof uploadTakeoutArchiveChunk;
  listDurableJobRuns: typeof listDurableJobRuns;
  listDurableJobRunItems: typeof listDurableJobRunItems;
};

export function createFrameleafClient(options: FrameleafClientOptions = {}): FrameleafClient {
  const { apiKey, headers: initialHeaders, fetch: customFetch, baseUrl, ...rest } = options;
  const mergedHeaders = mergeHeaders(
    initialHeaders,
    apiKey !== undefined ? { 'x-api-key': apiKey } : undefined,
  );
  const transport = createFrameleafTransport({
    ...rest,
    baseUrl: baseUrl ?? servers.server1,
    headers: mergedHeaders,
    fetch: customFetch ? jsonOnly(customFetch) : jsonOnly(),
  });
  const clientDefaults = transport.defaults;

  const mergeCallOpts = (callOpts?: RequestOpts): RequestOpts => ({
    ...clientDefaults,
    ...callOpts,
    isolateDefaults: true,
    baseUrl: callOpts?.baseUrl ?? clientDefaults.baseUrl,
    fetch: callOpts?.fetch ?? clientDefaults.fetch,
    headers: mergeHeaders(clientDefaults.headers, callOpts?.headers),
  });

  const baseClient = {
    defaults: clientDefaults,
    transport,
    getBaseUrl: () => clientDefaults.baseUrl,
    setBaseUrl: (nextBaseUrl: string) => {
      clientDefaults.baseUrl = nextBaseUrl;
    },
    setApiKey: (nextApiKey: string) => {
      clientDefaults.headers = clientDefaults.headers || {};
      clientDefaults.headers['x-api-key'] = nextApiKey;
    },
    setHeader: (key: string, value: string) => {
      assertNoApiKey(key);
      clientDefaults.headers = clientDefaults.headers || {};
      clientDefaults.headers[key] = value;
    },
    setHeaders: (nextHeaders: Record<string, string>) => {
      clientDefaults.headers = clientDefaults.headers || {};
      for (const [key, value] of Object.entries(nextHeaders)) {
        assertNoApiKey(key);
        clientDefaults.headers[key] = value;
      }
    },
    setFetch: (impl: typeof fetch) => {
      clientDefaults.fetch = jsonOnly(impl);
    },
    streamServerLogs: (
      params: Parameters<typeof streamServerLogs>[0],
      opts?: Parameters<typeof streamServerLogs>[1],
    ) => streamServerLogs(params, mergeCallOpts(opts)),
    uploadTakeoutArchiveChunk: (
      params: Parameters<typeof uploadTakeoutArchiveChunk>[0],
      opts?: Parameters<typeof uploadTakeoutArchiveChunk>[1],
    ) =>
      generatedUploadTakeoutArchiveChunk(params, {
        ...mergeCallOpts(opts),
        headers: mergeHeaders(
          { 'Content-Type': 'application/octet-stream' },
          clientDefaults.headers,
          opts?.headers,
        ),
      }),
    listDurableJobRuns: (
      params?: Parameters<typeof listDurableJobRuns>[0],
      opts?: RequestOpts,
    ) => listDurableJobRuns(params, mergeCallOpts(opts)),
    listDurableJobRunItems: (
      params: Parameters<typeof listDurableJobRunItems>[0],
      opts?: RequestOpts,
    ) => listDurableJobRunItems(params, mergeCallOpts(opts)),
  };

  const boundCache = new Map<string | symbol, unknown>();

  return new Proxy(baseClient as unknown as FrameleafClient, {
    get(target, prop, receiver) {
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (boundCache.has(prop)) {
        return boundCache.get(prop);
      }
      const op = (generatedOperations as Record<string | symbol, unknown>)[prop];
      if (typeof op === 'function') {
        const bound =
          op.length <= 1
            ? (callOpts?: RequestOpts) => (op as (opts?: RequestOpts) => unknown)(mergeCallOpts(callOpts))
            : (params: unknown, callOpts?: RequestOpts) =>
                (op as (params: unknown, opts?: RequestOpts) => unknown)(params, mergeCallOpts(callOpts));
        boundCache.set(prop, bound);
        return bound;
      }
      return undefined;
    },
  });
}

export { HttpError };

export const getAssetOriginalPath = (id: string) => `/assets/${id}/original`;

export const getAssetThumbnailPath = (id: string) => `/assets/${id}/thumbnail`;

export const getAssetPlaybackPath = (id: string) =>
  `/assets/${id}/video/playback`;

export const getUserProfileImagePath = (userId: string) =>
  `/users/${userId}/profile-image`;

export const getPeopleThumbnailPath = (personId: string) =>
  `/people/${personId}/thumbnail`;
