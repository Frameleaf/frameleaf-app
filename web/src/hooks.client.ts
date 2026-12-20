import { isHttpError, setBaseUrl, type ApiHttpError } from '@frameleaf/sdk';
import type { ClientInit, HandleClientError } from '@sveltejs/kit/hooks';
import { dev } from '$app/env';
import { apiBase } from '$lib/utils/base-path';

const FALLBACK_ERROR_MESSAGE = 'Something went wrong. Try again in a moment.';

/** FL-962: point the SDK client at the deployment's base-path API endpoint. */
export const init: ClientInit = () => {
  setBaseUrl(apiBase());
};

const extractReason = (payload: unknown): string | undefined => {
  const candidate = (payload as { reason?: unknown } | undefined)?.reason;
  return typeof candidate === 'string' ? candidate : undefined;
};

const normalizeHttpError = (httpError: ApiHttpError) => {
  const code = httpError?.status || httpError?.data?.statusCode || 500;
  const message =
    httpError?.data?.message ||
    (httpError?.data && String(httpError.data)) ||
    httpError?.message ||
    FALLBACK_ERROR_MESSAGE;

  if (dev) {
    console.log({ status: code, response: httpError?.data || 'No data' });
  }

  return {
    message,
    code,
    reason: extractReason(httpError?.data),
    stack: httpError?.stack,
  };
};

const normalizeClientError = (error: unknown, fallbackStatus: number, fallbackMessage: string) => {
  if (isHttpError(error)) {
    return normalizeHttpError(error);
  }
  return {
    message: (error as Error | undefined)?.message || fallbackMessage || FALLBACK_ERROR_MESSAGE,
    code: fallbackStatus,
  };
};

export const handleError: HandleClientError = ({ error, kind }) => {
  const fallbackStatus = kind === 'unknown' ? 500 : error.status;
  const fallbackMessage = kind === 'unknown' ? FALLBACK_ERROR_MESSAGE : error.message;
  const normalized = normalizeClientError(error, fallbackStatus, fallbackMessage);

  if (dev || !isHttpError(error)) {
    console.error(`[hooks.client.ts]:handleError ${normalized.message}`, error);
  } else {
    console.error(`[hooks.client.ts]:handleError ${normalized.code} ${normalized.message}`);
  }

  return { ...normalized, status: normalized.code };
};
