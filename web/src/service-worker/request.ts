/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

type TrackedRequest = {
  controller: AbortController;
  promise?: Promise<Response>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  generation: number;
  activeCallers: number;
  absorbedCancels: number;
};

const ABORT_REASON = 'Request canceled by application';
const STREAM_CLEANUP_DELAY_MS = 5 * 60 * 1000;
const MAX_ABSORBED_CANCELS = 8;
const MAX_AUTHORIZED_URLS = 50_000;

const inflightRequests = new Map<string, TrackedRequest>();

/**
 * FL-1595: tracks URLs authorized with 200 under the current access generation so the browser
 * HTTP cache may serve repeat hits until access changes. Shared-link URLs are excluded.
 */
const authorizedUrls = new Set<string>();
const accessState = { generation: 0 };

export const handleAccessChange = (): void => {
  accessState.generation += 1;
  authorizedUrls.clear();
};

const isSharedLinkUrl = (url: URL): boolean => url.searchParams.has('key') || url.searchParams.has('slug');

const requestUrlKey = (request: URL | Request): string => (request instanceof URL ? request.href : request.url);

const resolveCachePolicy = (request: URL | Request, key: string, isShared: boolean): RequestCache => {
  if (request instanceof Request && request.cache === 'no-store') {
    return 'no-store';
  }
  return !isShared && authorizedUrls.has(key) ? 'default' : 'no-cache';
};

const cloneResponsePromise = (pending: Promise<Response>): Promise<Response> =>
  // eslint-disable-next-line unicorn/prefer-await
  pending.then((response) => response.clone());

export const handleFetch = async (request: URL | Request): Promise<Response> => {
  const key = requestUrlKey(request);
  const current = inflightRequests.get(key);

  // FL-137: deduplicate only against an unsettled request from the same access generation.
  if (current && !current.settled && current.promise && current.generation === accessState.generation) {
    current.activeCallers += 1;
    return cloneResponsePromise(current.promise);
  }

  if (current?.cleanupTimer) {
    clearTimeout(current.cleanupTimer);
  }

  const generation = accessState.generation;
  const entry: TrackedRequest = {
    controller: new AbortController(),
    settled: false,
    generation,
    activeCallers: 1,
    absorbedCancels: current ? Math.min(current.activeCallers + current.absorbedCancels, MAX_ABSORBED_CANCELS) : 0,
  };
  inflightRequests.set(key, entry);

  const isShared = isSharedLinkUrl(new URL(key));
  const cache = resolveCachePolicy(request, key, isShared);

  const networkPromise = fetch(request, { signal: entry.controller.signal, cache })
    // eslint-disable-next-line unicorn/prefer-await
    .then((response) => {
      if (response.status !== 200) {
        authorizedUrls.delete(key);
      } else if (!isShared && generation === accessState.generation) {
        if (authorizedUrls.size >= MAX_AUTHORIZED_URLS) {
          authorizedUrls.clear();
        }
        authorizedUrls.add(key);
      }
      return response;
    })
    // eslint-disable-next-line unicorn/prefer-await
    .catch((error: unknown) => {
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (normalized.name === 'AbortError' || normalized.message === ABORT_REASON) {
        return new Response(undefined, { status: 204 });
      }
      throw normalized;
    });

  entry.promise = networkPromise;
  const callerResponse = cloneResponsePromise(networkPromise);

  void networkPromise
    .catch(() => {})
    .finally(() => {
      entry.settled = true;
      entry.promise = undefined;
      // Release the original unread body once all callers hold their own clones.
      void networkPromise.then((original) => original.body?.cancel()).catch(() => {});
      entry.cleanupTimer = setTimeout(() => {
        if (inflightRequests.get(key) === entry) {
          inflightRequests.delete(key);
        }
      }, STREAM_CLEANUP_DELAY_MS);
    });

  return callerResponse;
};

export const handleCancel = (url: URL): void => {
  const key = requestUrlKey(url);
  const entry = inflightRequests.get(key);
  if (!entry) {
    return;
  }

  if (entry.absorbedCancels > 0) {
    entry.absorbedCancels -= 1;
    return;
  }

  entry.activeCallers -= 1;
  if (entry.activeCallers > 0) {
    return;
  }

  entry.controller.abort(ABORT_REASON);
  if (entry.cleanupTimer) {
    clearTimeout(entry.cleanupTimer);
  }
  inflightRequests.delete(key);
};
