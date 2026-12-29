import {
  AssetMediaSize,
  AssetTypeEnum,
  finishOAuth,
  getAssetOriginalPath,
  getAssetPlaybackPath,
  getAssetThumbnailPath,
  getBaseUrl,
  getPeopleThumbnailPath,
  getUserProfileImagePath,
  linkOAuthAccount,
  startOAuth,
  unlinkOAuthAccount,
  type AssetResponseDto,
  type MemoryResponseDto,
  type PersonResponseDto,
  type ServerVersionResponseDto,
  type SharedLinkResponseDto,
  type UserResponseDto,
} from '@frameleaf/sdk';
import { toastManager, type ActionItem, type IfLike } from '@frameleaf/ui';
import { init, t } from 'svelte-i18n';
import { derived, get } from 'svelte/store';
import { defaultLang, locales } from '$lib/constants';
import { recordOAuthRequest } from '$lib/frameleaf/auth-session-preference';
import { formatDate as formatDisplayDate, formatTime as formatDisplayTime } from '$lib/frameleaf/date-format';
import { memoryHeadline as buildMemoryHeadline } from '$lib/frameleaf/memory-stories';
import { mayHaveDevelopPlaybackRevision, playbackCacheKey } from '$lib/frameleaf/playback-revision.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { alwaysLoadOriginalFile, lang, locale } from '$lib/stores/preferences.store';
import { isWebCompatibleImage } from '$lib/utils/asset-utils';
import { handleError } from '$lib/utils/handle-error';
import { handleMissingMessage, languageCodeFor, loadMessages, resolveLocaleAlias } from '$lib/utils/i18n';

interface DateFormatter {
  formatDate: (date: Date) => string;
  formatTime: (date: Date) => string;
  formatDateTime: (date: Date) => string;
}

interface UploadRequestOptions {
  url: string;
  method?: 'POST' | 'PUT';
  data: FormData | Blob;
  headers?: Record<string, string>;
  onUploadProgress?: (event: ProgressEvent<XMLHttpRequestEventTarget>) => void;
}

type AssetUrlOptions = {
  id: string;
  cacheKey?: string | null;
  edited?: boolean;
  size?: AssetMediaSize;
  dynamicRange?: 'auto' | 'sdr' | 'hdr';
  format?: 'sdr-jpeg' | 'hdr-jpeg' | 'hdr-heic' | 'document-pdf' | 'jpeg' | 'web';
};

/** FL-1797: load only the active locale's core message bundle during startup. */
export const initLanguage = async (): Promise<void> => {
  // A saved language that no longer ships goes back to English, so plurals and dates follow the words on screen.
  if (get(lang) !== 'dev' && !languageCodeFor(get(lang))) {
    lang.set(defaultLang.code);
  }
  const activeLocale = resolveLocaleAlias(get(lang));
  await loadMessages('core', activeLocale);
  await init({
    fallbackLocale: activeLocale === 'dev' ? 'dev' : defaultLang.code,
    initialLocale: activeLocale,
    handleMissingMessage,
  });
};

export class AbortError extends Error {
  override name = 'AbortError';
}

export class ApiError extends Error {
  override name = 'ApiError';

  constructor(
    public override message: string,
    public statusCode: number,
    public details: string,
  ) {
    super(message);
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

let nextUploadToken = 0;
const inflightUploads = new Map<number, () => void>();

const registerUploadAbort = (abort: () => void): (() => void) => {
  const token = nextUploadToken++;
  inflightUploads.set(token, abort);
  return () => {
    inflightUploads.delete(token);
  };
};

export const cancelUploadRequests = (): void => {
  for (const abort of Array.from(inflightUploads.values())) {
    abort();
  }
};

export const uploadRequest = async <T>(options: UploadRequestOptions): Promise<{ data: T; status: number }> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const unregister = registerUploadAbort(() => xhr.abort());

    xhr.addEventListener('error', (event) => {
      unregister();
      reject(event);
    });

    xhr.addEventListener('abort', () => {
      unregister();
      reject(new AbortError());
    });

    xhr.addEventListener('load', () => {
      unregister();
      if (xhr.readyState === 4 && xhr.status >= 200 && xhr.status < 300) {
        resolve({ data: xhr.response as T, status: xhr.status });
      } else {
        reject(new ApiError(xhr.statusText, xhr.status, xhr.response));
      }
    });

    if (options.onUploadProgress) {
      const reportProgress = options.onUploadProgress;
      xhr.upload.addEventListener('progress', (event) => reportProgress(event));
    }

    try {
      xhr.open(options.method ?? 'POST', options.url);
      for (const [header, value] of Object.entries(options.headers ?? {})) {
        xhr.setRequestHeader(header, value);
      }
      xhr.responseType = 'json';
      xhr.send(options.data);
    } catch (error) {
      unregister();
      reject(error);
    }
  });

let activeSharedLink: SharedLinkResponseDto | undefined;
let sharedLinkVersion = 0;

export const setSharedLink = (sharedLink: SharedLinkResponseDto | undefined) => {
  sharedLinkVersion += 1;
  activeSharedLink = sharedLink;
  return activeSharedLink;
};

export const getSharedLink = (): SharedLinkResponseDto | undefined => activeSharedLink;

export const captureSharedLinkRequest = () => {
  const token = ++sharedLinkVersion;
  return (sharedLink: SharedLinkResponseDto) => {
    if (token === sharedLinkVersion) {
      setSharedLink(sharedLink);
    }
  };
};

const buildApiUrl = (path: string, query?: Record<string, unknown>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) {
      search.set(key, String(value));
    }
  }
  const resolved = new URL(path, 'https://example.com');
  resolved.search = search.toString();
  return `${getBaseUrl()}${resolved.pathname}${resolved.search}${resolved.hash}`;
};

/** FL-2080: detects HDR images currently served via their SDR fallback preview. */
export const showsSdrForHdr = (asset: AssetResponseDto, dynamicRange?: AssetUrlOptions['dynamicRange']): boolean =>
  dynamicRange === 'auto' &&
  asset.imageEncoding?.dynamicRange === 'hdr' &&
  asset.imageEncoding.reconstructionAvailable &&
  asset.imageRenditions?.hdrPreview === false;

const isAnimatedImage = (asset: AssetResponseDto): boolean =>
  asset.type === AssetTypeEnum.Image && Boolean(asset.duration);

export const targetImageSize = (asset: AssetResponseDto, forceOriginal: boolean): AssetMediaSize => {
  if (forceOriginal || get(alwaysLoadOriginalFile) || isAnimatedImage(asset)) {
    if (asset.type === AssetTypeEnum.Image && mayHaveDevelopPlaybackRevision(asset)) {
      return AssetMediaSize.Fullsize;
    }
    return asset.type === AssetTypeEnum.Video || isWebCompatibleImage(asset)
      ? AssetMediaSize.Original
      : AssetMediaSize.Fullsize;
  }
  return AssetMediaSize.Preview;
};

export const getAssetMediaUrl = (options: AssetUrlOptions): string => {
  const { id, size, cacheKey: c, edited = true, dynamicRange, format } = options;
  const isOriginal = size === AssetMediaSize.Original;
  const endpoint = isOriginal ? getAssetOriginalPath(id) : getAssetThumbnailPath(id);
  const supportsDynamicRange = !isOriginal && (size === AssetMediaSize.Preview || size === AssetMediaSize.Fullsize);

  return buildApiUrl(endpoint, {
    ...authManager.params,
    size: isOriginal ? undefined : size,
    format: isOriginal ? format : undefined,
    c,
    edited,
    dynamicRange: supportsDynamicRange ? dynamicRange : undefined,
  });
};

export const getAssetUrl = ({
  asset,
  sharedLink,
  forceOriginal = false,
  dynamicRange,
}: {
  asset: AssetResponseDto | undefined;
  sharedLink?: SharedLinkResponseDto;
  forceOriginal?: boolean;
  dynamicRange?: AssetUrlOptions['dynamicRange'];
}): string | undefined => {
  if (!asset) {
    return undefined;
  }

  // FL-115: derive cache key from playback revision and tag SDR fallbacks separately.
  const effectiveRange = asset.type === AssetTypeEnum.Image && !asset.duration ? dynamicRange : undefined;
  const baseKey = playbackCacheKey(asset);
  const cacheKey = showsSdrForHdr(asset, effectiveRange) ? `${baseKey ?? ''}-sdr` : baseKey;

  if (sharedLink && (!sharedLink.allowDownload || !sharedLink.showMetadata)) {
    return getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey, dynamicRange: effectiveRange });
  }

  const chosen = targetImageSize(asset, forceOriginal);
  const size = effectiveRange && chosen === AssetMediaSize.Original ? AssetMediaSize.Fullsize : chosen;
  return getAssetMediaUrl({ id: asset.id, size, cacheKey, dynamicRange: effectiveRange });
};

export function getAssetUrls(
  asset: AssetResponseDto,
  sharedLink?: SharedLinkResponseDto,
  dynamicRange?: AssetUrlOptions['dynamicRange'],
) {
  return {
    thumbnail: getAssetMediaUrl({ id: asset.id, cacheKey: asset.thumbhash, size: AssetMediaSize.Thumbnail }),
    preview: getAssetUrl({ asset, sharedLink, dynamicRange })!,
    original: getAssetUrl({ asset, sharedLink, forceOriginal: true, dynamicRange })!,
  };
}

export const getAssetPlaybackUrl = (options: AssetUrlOptions): string => {
  const { id, cacheKey: c, edited } = options;
  return buildApiUrl(getAssetPlaybackPath(id), {
    ...authManager.params,
    c,
    edited: edited === false ? false : undefined,
  });
};

/** FL-650: video filmstrip sprite endpoint for a given variant and version. */
export const getAssetFilmstripSpriteUrl = (
  id: string,
  options: { count: number; height: number; version: string },
): string => buildApiUrl(`/assets/${id}/filmstrip/sprite`, { ...authManager.params, ...options });

/** FL-97: Studio HDR intermediate video stream for HDR originals. */
export const getStudioHdrVideoUrl = (id: string): string =>
  buildApiUrl(`/assets/${id}/video/studio-hdr`, { ...authManager.params });

/** FL-103 / FL-105: same-origin Studio project import asset path authenticated via session cookie only. */
export const getStudioProjectImportUrl = (projectId: string, importId: string): string =>
  buildApiUrl(`/studio/projects/${projectId}/imports/${importId}/file`);

export const getAssetHlsUrl = (id: string): string =>
  buildApiUrl(`/assets/${id}/video/stream/main.m3u8`, authManager.params);

export const getAssetHlsSessionUrl = (id: string, sessionId: string, params = authManager.params): string =>
  buildApiUrl(`/assets/${id}/video/stream/${sessionId}`, params);

export const getProfileImageUrl = (user: UserResponseDto): string =>
  buildApiUrl(getUserProfileImagePath(user.id), { updatedAt: user.profileChangedAt });

export const getPeopleThumbnailUrl = (
  person: Pick<PersonResponseDto, 'id' | 'updatedAt'>,
  updatedAt?: string,
): string => buildApiUrl(getPeopleThumbnailPath(person.id), { updatedAt: updatedAt ?? person.updatedAt });

const canonicalJsonReplacer = (_key: string, value: unknown): unknown => {
  if (value instanceof Object && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  }
  return value;
};

/**
 * Puts text on the clipboard, or throws. Browsers offer it to a page only on https and localhost, so a home server at
 * a plain http address copies the old way: from a field nobody sees, in the open dialog if there is one, which would
 * take the focus back from anywhere else.
 */
export const writeToClipboard = async (text: string) => {
  let refusal: unknown;
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (error) {
    refusal = error;
  }
  const focused = document.activeElement as HTMLElement | null;
  const dialog =
    focused?.closest('dialog, [role="dialog"], [role="alertdialog"]') ??
    [...document.querySelectorAll('dialog[open], [aria-modal="true"]')].at(-1);
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position: fixed; inset: 0 auto auto 0; opacity: 0;';
  (dialog ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand('copy')) {
      throw refusal;
    }
  } finally {
    field.remove();
    focused?.focus({ preventScroll: true });
  }
};

export const copyToClipboard = async (secret: string | unknown): Promise<boolean> => {
  const translate = get(t);
  try {
    const serialized = typeof secret === 'string' ? secret : JSON.stringify(secret, canonicalJsonReplacer, 2);
    await writeToClipboard(serialized);
    toastManager.info(translate('copied_to_clipboard'));
    return true;
  } catch (error) {
    handleError(error, translate('errors.unable_to_copy_to_clipboard'));
    return false;
  }
};

export const downloadUrl = (url: string, filename: string): void => {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();

  // Keep blob URLs alive briefly so Safari finishes starting the download after click returns.
  if (url.startsWith('blob:')) {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
};

export const downloadUrlPost = (
  url: string,
  assetIds: string[],
  archiveName: string,
  edited?: boolean,
  fields: Record<string, string> = {},
): void => {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = url;
  form.target = '_blank';

  const appendField = (name: string, value: string): void => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  };

  appendField('assetIds', assetIds.join(','));
  appendField('archiveName', archiveName);
  if (edited !== undefined) {
    appendField('edited', String(edited));
  }
  for (const [name, value] of Object.entries(fields)) {
    appendField(name, value);
  }

  document.body.append(form);
  form.submit();
  form.remove();
};

export const downloadBlob = (data: Blob, filename: string): void => downloadUrl(URL.createObjectURL(data), filename);

export const downloadJson = (data: unknown, filename: string): void => {
  const json = JSON.stringify(data, canonicalJsonReplacer, 2);
  downloadBlob(new Blob([json], { type: 'application/json' }), filename);
  toastManager.info(get(t)('downloading_filename', { values: { filename } }));
};

const OAUTH_DISABLE_FLAGS = ['autoLaunch=0', 'password=1', 'password=true'] as const;

export const oauth = {
  isCallback: (loc: Location): boolean => loc.search.includes('code=') || loc.search.includes('error='),
  isAutoLaunchDisabled: (loc: Location): boolean => OAUTH_DISABLE_FLAGS.some((flag) => loc.search.includes(flag)),
  isAutoLaunchEnabled: (loc: Location): boolean => loc.search.includes('autoLaunch=1'),
  /** `reauthenticate` asks the provider for a new sign-in now, not the one it already has. */
  authorize: async (
    loc: Pick<Location, 'href'>,
    isCurrent?: () => boolean,
    reauthenticate?: boolean,
  ): Promise<boolean> => {
    const translate = get(t);
    try {
      const redirectUri = loc.href.split('?', 1)[0];
      const { url } = await startOAuth({ oAuthConfigDto: { redirectUri, reauthenticate } });
      if (isCurrent && !isCurrent()) {
        return false;
      }
      // FL-80: persist sign-in preferences in case the OAuth callback returns in a different tab.
      recordOAuthRequest(url, undefined, reauthenticate);
      location.assign(url);
      return true;
    } catch (error) {
      if (!isCurrent || isCurrent()) {
        handleError(error, translate('errors.unable_to_login_with_oauth'));
      }
      return false;
    }
  },
  login: (loc: Location, rememberMe = true) => finishOAuth({ oAuthCallbackDto: { url: loc.href, rememberMe } }),
  link: (loc: Location) => linkOAuthAccount({ oAuthCallbackDto: { url: loc.href } }),
  unlink: () => unlinkOAuthAccount(),
};

export const findLocale = (code: string | undefined) => {
  const matched = locales.find((entry) => entry.code === code);
  return { code: matched?.code, name: matched?.name };
};

export const asyncTimeout = (ms: number): Promise<void> => sleep(ms);

export const handlePromiseError = <T>(promise: Promise<T>): void => {
  promise.catch((error) => console.error(`[utils.ts]:handlePromiseError ${error}`, error));
};

/** FL-62: reactive formatter producing the display headline and subtitle for a memory story. */
export const memoryHeadline = derived([t, locale], ([$t, $locale]) => {
  return (memory: MemoryResponseDto) =>
    buildMemoryHeadline(memory, {
      t: $t as Parameters<typeof buildMemoryHeadline>[1]['t'],
      locale: $locale ?? undefined,
    });
});

export const withError = async <T>(fn: () => Promise<T>): Promise<[undefined, T] | [unknown, undefined]> => {
  try {
    return [undefined, await fn()];
  } catch (error) {
    return [error, undefined];
  }
};

// eslint-disable-next-line unicorn/prefer-code-point
export const decodeBase64 = (data: string): Uint8Array => Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));

const DATE_PARTS: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
const TIME_PARTS: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit' };

export function createDateFormatter(localeCode: string | undefined): DateFormatter {
  return {
    // FL-783: route through the shared display formatter so user date/time preferences apply.
    formatDate: (date: Date): string => formatDisplayDate(date, DATE_PARTS, localeCode),
    formatTime: (date: Date): string => formatDisplayTime(date, TIME_PARTS, localeCode),
    formatDateTime: (date: Date): string =>
      `${formatDisplayDate(date, DATE_PARTS, localeCode)} ${formatDisplayTime(date, TIME_PARTS, localeCode)}`,
  };
}

/** FL-80: formats a server version DTO using its full prerelease label when present. */
export const semverToName = ({ major, minor, patch, prerelease, prereleaseName }: ServerVersionResponseDto): string => {
  const tag = prereleaseName ? `-${prereleaseName}` : prerelease === null ? '' : `-rc.${prerelease}`;
  return `v${major}.${minor}.${patch}${tag}`;
};

export const withoutIcons = (actions: ActionItem[]): ActionItem[] =>
  actions.map((item) => ({ ...item, icon: undefined }));

export const isEnabled = ({ $if }: IfLike): boolean => $if?.() ?? true;
