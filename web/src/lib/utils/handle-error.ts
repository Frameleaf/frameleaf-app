import { isHttpError } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { pausedRefusalMessage } from '$lib/frameleaf/cloud-paused';
import { refusedByLibraryMove } from '$lib/frameleaf/library-move-refusal';
import { handledLockedKeyError } from '$lib/frameleaf/locked-key-prompt';
import { withBase } from '$lib/utils/base-path';
import { revokeSessionView } from '$lib/utils/session-privacy';

type UnauthorizedCallback = (showFallbackToast: () => void) => void;

const FORBIDDEN_REASON_REMOTE_SIGN_IN = 'frameleaf_sign_in_required';
const FORBIDDEN_REASON_PASSWORD_CHANGE = 'password_change_required';
const FORBIDDEN_REASON_CONFIRMATION = 'confirmation_required';
/** FL-2513: a link or a share named something Locked, or hidden by one of the owner's Locked rules. */
const LOCKED_NOT_SHARED = 'locked_not_shared';

let activeUnauthorizedHandler: UnauthorizedCallback | undefined;

const readErrorCode = (error: unknown): unknown =>
  isHttpError(error) ? (error.data as { code?: unknown } | undefined)?.code : undefined;

/** FL-161: remote access rejected a non-Frameleaf session and requires signing in again. */
export const isFrameleafSignInRequired = (error: unknown): boolean =>
  isHttpError(error) && error.status === 403 && readErrorCode(error) === FORBIDDEN_REASON_REMOTE_SIGN_IN;

/** FL-2100: an administrator mandated a password update while this view was active. */
const isPasswordChangeRequired = (error: unknown): boolean =>
  isHttpError(error) && error.status === 403 && readErrorCode(error) === FORBIDDEN_REASON_PASSWORD_CHANGE;

/** The action needs a sign-in from the last 10 minutes (restore, maintenance mode, removing a person). */
const isConfirmationRequired = (error: unknown): boolean =>
  isHttpError(error) && error.status === 403 && readErrorCode(error) === FORBIDDEN_REASON_CONFIRMATION;

const parseHttpPayload = (rawData: unknown): Record<string, unknown> | undefined => {
  let candidate = rawData;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  return candidate && typeof candidate === 'object' ? (candidate as Record<string, unknown>) : undefined;
};

const formatIssuePath = (path: unknown[]): string | null => {
  let formatted = '';
  for (let i = 0; i < path.length; i++) {
    const part = path[i];
    if (typeof part === 'number') {
      formatted += `[${part}]`;
    } else if (typeof part === 'string') {
      formatted += i === 0 ? part : `.${part}`;
    } else {
      return null;
    }
  }
  return formatted;
};

const collectValidationDetails = (issues: unknown): string[] => {
  if (!Array.isArray(issues)) {
    return [];
  }
  const summaries: string[] = [];
  for (const item of issues) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const { path, message } = item as { path?: unknown; message?: unknown };
    if (!Array.isArray(path) || typeof message !== 'string') {
      continue;
    }
    const field = formatIssuePath(path);
    if (field !== null) {
      summaries.push(field ? `${field}: ${message}` : message);
    }
  }
  return summaries;
};

/** The dotted paths of the fields a validation error (400) names, for example `config.oauth.issuerUrl`. */
export function getValidationIssuePaths(error: unknown): string[] {
  if (!isHttpError(error)) {
    return [];
  }
  const issues = parseHttpPayload(error.data)?.errors;
  if (!Array.isArray(issues)) {
    return [];
  }
  const paths: string[] = [];
  for (const item of issues) {
    const path = item && typeof item === 'object' ? (item as { path?: unknown }).path : undefined;
    const formatted = Array.isArray(path) ? formatIssuePath(path) : null;
    if (formatted && !paths.includes(formatted)) {
      paths.push(formatted);
    }
  }
  return paths;
}

export function getServerErrorMessage(error: unknown): string | undefined {
  if (!isHttpError(error)) {
    return undefined;
  }

  const payload = parseHttpPayload(error.data);
  const serverMessage = typeof payload?.message === 'string' ? payload.message : undefined;
  const details = collectValidationDetails(payload?.errors);

  if (details.length > 0) {
    return `${serverMessage ?? error.message}: ${details.join(', ')}`;
  }
  return serverMessage || error.message;
}

export function standardizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * FL-56: public share pages register a callback for 401 refusals so revoked or expired links
 * transition cleanly instead of showing a raw error toast.
 */
export const setUnauthorizedHandler = (handler: UnauthorizedCallback | undefined): void => {
  activeUnauthorizedHandler = handler;
};

const extractStatusCode = (error: unknown): number | undefined =>
  isHttpError(error) ? error.status : (error as { statusCode?: number } | undefined)?.statusCode;

const isUnauthorizedFailure = (error: unknown): boolean => {
  if (isHttpError(error)) {
    return error.status === 401;
  }
  return error instanceof Error && error.name === 'ApiError' && (error as { statusCode?: number }).statusCode === 401;
};

const translateStatusReason = (error: unknown): string | undefined => {
  const status = extractStatusCode(error);
  if (status === undefined) {
    return undefined;
  }

  const translate = get(t);
  if (status === 401 || status === 403) {
    return translate('frameleaf_error_forbidden_title');
  }
  if (status === 404) {
    return translate('frameleaf_error_reason_not_found');
  }
  if (status === 413) {
    return translate('frameleaf_error_reason_too_large');
  }
  if (status === 429 || status >= 500) {
    return translate('frameleaf_error_reason_try_later');
  }
  return undefined;
};

const resolveReasonDetail = (error: unknown): string | undefined => {
  // FL-2031: refresh library-move status immediately when an operation is blocked by an active move
  const moveKind = refusedByLibraryMove(error);
  if (moveKind) {
    void import('$lib/frameleaf/library-move.svelte').then(({ libraryMove }) => libraryMove.refresh());
    return get(t)(moveKind === 'upload' ? 'frameleaf_libmove_refused_upload' : 'frameleaf_libmove_refused');
  }
  if (readErrorCode(error) === LOCKED_NOT_SHARED) {
    return get(t)('frameleaf_share_refused_locked');
  }
  // FC-62: surface Frameleaf Cloud pause notices verbatim
  return pausedRefusalMessage(error) ?? translateStatusReason(error);
};

const dispatchErrorToast = (error: unknown, localizedMessage: string, shouldNotify: boolean): string => {
  try {
    const detail = resolveReasonDetail(error);
    const fullMessage = detail ? `${localizedMessage}\n${detail}` : localizedMessage;
    if (shouldNotify) {
      toastManager.danger(fullMessage);
    }
    return fullMessage;
  } catch (toastError) {
    console.error(toastError);
    return localizedMessage;
  }
};

export function handleError(error: unknown, localizedMessage: string, options?: { notify?: boolean }) {
  const shouldNotify = options?.notify ?? true;
  const normalized = standardizeError(error);
  if (normalized.name === 'AbortError') {
    return;
  }

  console.error(`[handleError]: ${normalized}`, error, normalized.stack);

  if (isFrameleafSignInRequired(error)) {
    revokeSessionView(withBase('/auth/logout'));
    return localizedMessage;
  }

  if (isPasswordChangeRequired(error)) {
    const continueTo = `${location.pathname}${location.search}`;
    revokeSessionView(`${withBase('/auth/change-password?')}continue=${encodeURIComponent(continueTo)}`);
    return localizedMessage;
  }

  const showFallback = () => dispatchErrorToast(error, localizedMessage, shouldNotify);

  if (shouldNotify && isConfirmationRequired(error)) {
    void import('$lib/frameleaf/confirm-its-you')
      .then(({ offerProviderSignIn }) => offerProviderSignIn(showFallback))
      .catch(showFallback);
    return localizedMessage;
  }

  // FL-721: locked-folder actions prompt for passphrase or PIN before falling back to a toast
  if (handledLockedKeyError(error, showFallback)) {
    return localizedMessage;
  }

  if (activeUnauthorizedHandler && isUnauthorizedFailure(error)) {
    activeUnauthorizedHandler(showFallback);
    return localizedMessage;
  }

  return showFallback();
}

export async function handleErrorAsync<T>(fn: () => Promise<T>, localizedMessage: string): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error: unknown) {
    handleError(error, localizedMessage);
    return undefined;
  }
}
