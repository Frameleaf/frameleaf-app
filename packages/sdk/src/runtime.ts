/**
 * Native zero-dependency Fetch runtime for @frameleaf/sdk.
 */

export type HeaderSource =
  | HeadersInit
  | Record<string, string | number | boolean | null | undefined>
  | undefined;

export interface RequestOpts extends RequestInit {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** When true, ignore module-level global `defaults` (baseUrl, headers, fetch, RequestInit). */
  isolateDefaults?: boolean;
}

export interface ClientDefaults extends RequestOpts {
  baseUrl: string;
  headers: Record<string, string>;
}

export interface ApiResponse<S extends number = number, D = unknown> {
  status: S;
  statusText?: string;
  headers?: Headers;
  data?: D;
}

export type OkStatus = 200 | 201 | 202 | 203 | 204 | 205 | 206 | 207 | 208 | 226;

export type OkData<T> = T extends { status: OkStatus }
  ? T extends { data: infer D }
    ? D
    : unknown
  : never;

export class HttpError extends Error {
  override name = 'HttpError';

  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly headers: Headers,
    readonly data: any,
  ) {
    super(statusText ? `${status} ${statusText}` : `HTTP ${status}`);
  }
}

export const servers = {
  server1: '/api',
} as const;

export const defaults: ClientDefaults = {
  headers: {},
  baseUrl: servers.server1,
};

export function mergeHeaders(...sources: HeaderSource[]): Record<string, string> {
  const result: Record<string, string> = {};
  const canonicalKey = new Map<string, string>();

  const set = (key: string, rawValue: unknown) => {
    if (rawValue === undefined || rawValue === null) {
      return;
    }
    const value = String(rawValue);
    const lower = key.toLowerCase();
    const existing = canonicalKey.get(lower);
    if (existing !== undefined && existing !== key) {
      delete result[existing];
    }
    canonicalKey.set(lower, key);
    result[key] = value;
  };

  for (const source of sources) {
    if (!source) {
      continue;
    }
    if (source instanceof Headers) {
      source.forEach((value, key) => set(key, value));
    } else if (Array.isArray(source)) {
      for (const [key, value] of source) {
        set(key, value);
      }
    } else {
      for (const [key, value] of Object.entries(source)) {
        set(key, value);
      }
    }
  }

  return result;
}

export function joinUrl(baseUrl: string, path: string): string {
  if (!path) {
    return baseUrl;
  }
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  if (!baseUrl) {
    return path;
  }
  let base = baseUrl;
  while (base.endsWith('/')) {
    base = base.slice(0, -1);
  }
  if (path.startsWith('?') || path.startsWith('#')) {
    return `${base}${path}`;
  }
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${cleanPath}`;
}

function formatQueryScalar(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

export function encodeQuery(params: Record<string, unknown>): string {
  const pairs: string[] = [];

  const append = (key: string, value: unknown) => {
    if (value === undefined || value === null) {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) {
          continue;
        }
        pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(formatQueryScalar(item))}`);
      }
      return;
    }
    if (value instanceof Date) {
      pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value.toISOString())}`);
      return;
    }
    if (typeof value === 'object') {
      for (const [subKey, subValue] of Object.entries(value as Record<string, unknown>)) {
        append(subKey, subValue);
      }
      return;
    }
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(formatQueryScalar(value))}`);
  };

  for (const [key, value] of Object.entries(params)) {
    append(key, value);
  }

  return pairs.length > 0 ? `?${pairs.join('&')}` : '';
}

export type JsonRequestOpts = Omit<RequestOpts, 'body'> & { body?: unknown };

export function jsonRequest({ body, headers, ...rest }: JsonRequestOpts): RequestOpts {
  return {
    ...rest,
    headers: mergeHeaders({ 'Content-Type': 'application/json' }, headers),
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export type MultipartRequestOpts = Omit<RequestOpts, 'body'> & {
  body?: Record<string, any> | FormData;
};

export function multipartRequest({ body, ...rest }: MultipartRequestOpts): RequestOpts {
  if (body === undefined || body instanceof FormData) {
    return { ...rest, body };
  }
  const formData = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) {
          continue;
        }
        if (item instanceof Blob) {
          formData.append(key, item);
        } else if (typeof item === 'object') {
          formData.append(key, JSON.stringify(item));
        } else {
          formData.append(key, String(item));
        }
      }
    } else if (value instanceof Blob) {
      formData.append(key, value);
    } else if (typeof value === 'object') {
      formData.append(key, JSON.stringify(value));
    } else {
      formData.append(key, String(value));
    }
  }
  return { ...rest, body: formData };
}

export type FormRequestOpts = Omit<RequestOpts, 'body'> & {
  body?: Record<string, any> | URLSearchParams;
};

export function formRequest({ body, headers, ...rest }: FormRequestOpts): RequestOpts {
  let encoded: string | undefined;
  if (body instanceof URLSearchParams) {
    encoded = body.toString();
  } else if (body !== undefined) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined || value === null) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) {
            params.append(key, String(item));
          }
        }
      } else {
        params.append(key, String(value));
      }
    }
    encoded = params.toString();
  }
  return {
    ...rest,
    headers: mergeHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, headers),
    body: encoded,
  };
}

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  return /^[^/\s]+\/(?:json|[^/\s]+\+json)$/i.test(contentType.split(';', 1)[0].trim());
}

function buildFetchCall(
  base: ClientDefaults,
  path: string,
  opts: RequestOpts | undefined,
  defaultAccept?: string,
): { url: string; init: RequestInit; fetchImpl: typeof fetch } {
  const {
    baseUrl: optBaseUrl,
    fetch: optFetch,
    headers: optHeaders,
    isolateDefaults,
    ...restOpts
  } = opts ?? {};
  if (isolateDefaults) {
    const url = joinUrl(optBaseUrl ?? servers.server1, path);
    const headers = mergeHeaders(defaultAccept ? { Accept: defaultAccept } : undefined, optHeaders);
    const init: RequestInit = {
      ...restOpts,
      headers,
    };
    const fetchImpl = optFetch ?? globalThis.fetch;
    return { url, init, fetchImpl };
  }
  const { baseUrl: defaultBaseUrl, fetch: defaultFetch, headers: defaultHeaders, ...restDefaults } = base;
  const url = joinUrl(optBaseUrl ?? defaultBaseUrl, path);
  const headers = mergeHeaders(
    defaultAccept ? { Accept: defaultAccept } : undefined,
    defaultHeaders,
    optHeaders,
  );
  const init: RequestInit = {
    ...restDefaults,
    ...restOpts,
    headers,
  };
  const fetchImpl = optFetch ?? defaultFetch ?? globalThis.fetch;
  return { url, init, fetchImpl };
}

async function parseErrorBody(res: Response): Promise<unknown> {
  if (res.status === 204) {
    return '';
  }
  const text = await res.text();
  if (text.length === 0) {
    return '';
  }
  if (isJsonContentType(res.headers.get('content-type'))) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

async function executeFetchJson<T extends ApiResponse>(
  base: ClientDefaults,
  path: string,
  opts?: RequestOpts,
): Promise<T> {
  const { url, init, fetchImpl } = buildFetchCall(base, path, opts, 'application/json');
  const res = await fetchImpl(url, init);
  let data: unknown = '';
  if (res.status !== 204) {
    const text = await res.text();
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
  }
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    data,
  } as unknown as T;
}

async function executeFetchText(
  base: ClientDefaults,
  path: string,
  opts?: RequestOpts,
): Promise<{ status: number; statusText: string; headers: Headers; data: string }> {
  const { url, init, fetchImpl } = buildFetchCall(base, path, opts);
  const res = await fetchImpl(url, init);
  const data = res.ok
    ? res.status === 204
      ? ''
      : await res.text()
    : ((await parseErrorBody(res)) as string);
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    data,
  };
}

async function executeFetchBlob<T extends ApiResponse>(
  base: ClientDefaults,
  path: string,
  opts?: RequestOpts,
): Promise<T> {
  const { url, init, fetchImpl } = buildFetchCall(base, path, opts);
  const res = await fetchImpl(url, init);
  const data = res.ok
    ? res.status === 204
      ? new Blob()
      : await res.blob()
    : await parseErrorBody(res);
  return {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    data,
  } as unknown as T;
}

export function fetchJson<T extends ApiResponse>(path: string, opts?: RequestOpts): Promise<T> {
  return executeFetchJson<T>(defaults, path, opts);
}

export function fetchText(
  path: string,
  opts?: RequestOpts,
): Promise<{ status: number; statusText: string; headers: Headers; data: string }> {
  return executeFetchText(defaults, path, opts);
}

export function fetchBlob<T extends ApiResponse>(path: string, opts?: RequestOpts): Promise<T> {
  return executeFetchBlob<T>(defaults, path, opts);
}

export async function unwrap<T extends ApiResponse>(promise: Promise<T>): Promise<OkData<T>> {
  const res = await promise;
  if (res.status >= 200 && res.status < 300) {
    return res.data as OkData<T>;
  }
  throw new HttpError(res.status, res.statusText ?? '', res.headers ?? new Headers(), res.data);
}

export interface FrameleafTransport {
  readonly defaults: ClientDefaults;
  fetchJson: <T extends ApiResponse>(path: string, opts?: RequestOpts) => Promise<T>;
  fetchText: (
    path: string,
    opts?: RequestOpts,
  ) => Promise<{ status: number; statusText: string; headers: Headers; data: string }>;
  fetchBlob: <T extends ApiResponse>(path: string, opts?: RequestOpts) => Promise<T>;
  unwrap: typeof unwrap;
  jsonRequest: typeof jsonRequest;
  multipartRequest: typeof multipartRequest;
  formRequest: typeof formRequest;
  mergeHeaders: typeof mergeHeaders;
  joinUrl: typeof joinUrl;
  encodeQuery: typeof encodeQuery;
}

export function createFrameleafTransport(overrides?: Partial<ClientDefaults>): FrameleafTransport {
  // every other option (redirect, cache, signal, credentials…) is kept, so a client asked not to follow redirects does not
  const { baseUrl, headers, fetch: customFetch, ...rest } = overrides ?? {};
  const clientDefaults: ClientDefaults = {
    ...rest,
    baseUrl: baseUrl ?? '/api',
    headers: headers ? { ...headers } : {},
    ...(customFetch && { fetch: customFetch }),
  };

  return {
    defaults: clientDefaults,
    fetchJson: <T extends ApiResponse>(path: string, opts?: RequestOpts) =>
      executeFetchJson<T>(clientDefaults, path, opts),
    fetchText: (path: string, opts?: RequestOpts) => executeFetchText(clientDefaults, path, opts),
    fetchBlob: <T extends ApiResponse>(path: string, opts?: RequestOpts) =>
      executeFetchBlob<T>(clientDefaults, path, opts),
    unwrap,
    jsonRequest,
    multipartRequest,
    formRequest,
    mergeHeaders,
    joinUrl,
    encodeQuery,
  };
}
