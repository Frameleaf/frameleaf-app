import { isHttpError } from '@frameleaf/sdk';
import { goto, type GotoOptions } from '$app/navigation';
import { page } from '$app/state';
import type { RouteId } from '$app/types';
import { COMMAND_CENTER_PATH } from '$lib/frameleaf/settings-areas';
import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
import { Route } from '$lib/route';
import { appPath, withBase } from '$lib/utils/base-path';

export type AssetGridRouteSearchParams = {
  at: string | null | undefined;
};

/** FL-1054: query parameters scoped to a single opened video moment. */
export const VIEWER_MOMENT_PARAMS = { time: 't', person: 'person' } as const;

/** FL-2129: flags that a deep link pointed to an absent item so the layout can notify once. */
export const missingItemNotice = { due: false };

const INACCESSIBLE_STATUS_CODES = new Set([400, 403, 404]);
const QUERY_VIEWER_PATHS = new Set([COMMAND_CENTER_PATH, '/sharing']);

const isRecentlyAddedRoute = (route?: string | null): boolean =>
  Boolean(route?.startsWith('/(user)/recently-added/[[assetId=id]]'));
const isSharedLinkSlugRoute = (route?: string | null): boolean => Boolean(route?.startsWith('/(user)/s/[slug]'));

export const isPhotosRoute = (route?: string | null): boolean =>
  Boolean(route?.startsWith('/(user)/photos/[[assetId=id]]'));
export const isSharedLinkRoute = (route?: string | null): boolean =>
  Boolean(route?.startsWith('/(user)/share/[key]')) || isSharedLinkSlugRoute(route);
export const isAlbumsRoute = (route?: string | null): boolean =>
  Boolean(route?.startsWith('/(user)/albums/[albumId=id]'));
export const isPeopleRoute = (route?: string | null): boolean =>
  Boolean(route?.startsWith('/(user)/people/[personId]'));
export const isLockedFolderRoute = (route?: string | null): boolean => Boolean(route?.startsWith('/(user)/locked'));

export const isAssetViewerRoute = (
  target?: { route?: { id?: RouteId | null }; params?: Record<string, string> | null } | null,
): boolean => Boolean(target?.route?.id?.endsWith('/[[assetId=id]]') && 'assetId' in (target.params ?? {}));

export async function getAssetInfoFromParam(params: { assetId?: string; key?: string; slug?: string }) {
  const { assetId, slug, key } = params;
  if (!assetId) {
    return undefined;
  }
  try {
    return await assetCacheManager.getAsset({ id: assetId, slug, key }, false);
  } catch (error) {
    // FL-2098: retry when an in-flight read was aborted due to a concurrent access or asset update
    if (error instanceof DOMException && error.name === 'AbortError') {
      return getAssetInfoFromParam(params);
    }
    throw error;
  }
}

/**
 * FL-33: strips the trailing asset segment from a deep link while preserving the page query,
 * falling back to the main library route when stripping reaches root.
 */
export const libraryUrlWithoutAsset = (url: URL, assetId: string): string => {
  const tail = [`/photos/${assetId}`, `/${assetId}`].find((candidate) => url.pathname.endsWith(candidate));
  const stripped = tail ? url.pathname.slice(0, -tail.length) || Route.photos() : url.pathname;
  const targetPath = appPath(stripped) === '/' ? Route.photos() : stripped;
  return `${targetPath}${url.search}`;
};

export const isInaccessibleAssetError = (error: unknown): boolean =>
  isHttpError(error) && INACCESSIBLE_STATUS_CODES.has(error.status);

const usesQueryAssetViewer = (): boolean => QUERY_VIEWER_PATHS.has(appPath(page.url.pathname));

const buildSearchWithoutViewerMoment = (): string => {
  const params = new URLSearchParams(page.url.search);
  if (!params.has(VIEWER_MOMENT_PARAMS.time) && !params.has(VIEWER_MOMENT_PARAMS.person)) {
    return page.url.search;
  }
  params.delete(VIEWER_MOMENT_PARAMS.time);
  params.delete(VIEWER_MOMENT_PARAMS.person);
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
};

const currentUrlWithoutAsset = (): string => {
  if (usesQueryAssetViewer()) {
    const params = new URLSearchParams(page.url.search);
    params.delete('assetId');
    return `${page.url.pathname}?${params}`;
  }

  const cleanSearch = buildSearchWithoutViewerMoment();
  if (isPhotosRoute(page.route.id)) {
    return `${Route.photos()}${cleanSearch}`;
  }
  if (isRecentlyAddedRoute(page.route.id)) {
    return `${Route.recentlyAdded()}${cleanSearch}`;
  }
  if (isSharedLinkSlugRoute(page.route.id)) {
    return `${Route.viewSharedLink({ slug: page.data.slug, key: page.data.key })}${cleanSearch}`;
  }
  const basePath = withBase(appPath(page.url.pathname).replace(/(\/photos.*)$/, ''));
  return `${basePath}${cleanSearch}`;
};

export function currentUrlReplaceAssetId(assetId: string): string {
  const params = new URLSearchParams(page.url.search);
  params.delete('at');

  if (usesQueryAssetViewer()) {
    params.set('assetId', assetId);
    return `${page.url.pathname}?${params}`;
  }

  params.delete(VIEWER_MOMENT_PARAMS.time);
  params.delete(VIEWER_MOMENT_PARAMS.person);
  const serialized = params.toString();
  const suffix = serialized ? `?${serialized}` : '';

  if (isPhotosRoute(page.route.id)) {
    return `${Route.viewAsset({ id: assetId })}${suffix}`;
  }
  if (isRecentlyAddedRoute(page.route.id)) {
    return `${Route.viewRecentlyAddedAsset({ id: assetId })}${suffix}`;
  }

  const basePath = withBase(appPath(page.url.pathname).replace(/\/photos\/[^/]+$/, ''));
  return `${basePath}/photos/${assetId}${suffix}`;
}

const applyScrollTargetParam = (url: string, searchParams?: AssetGridRouteSearchParams | null): string => {
  const parsed = new URL(url, page.url.href);
  const scrollTarget = searchParams?.at;
  if (!scrollTarget) {
    return parsed.pathname;
  }

  const params = new URLSearchParams(page.url.search);
  params.set('at', scrollTarget);
  return `${parsed.pathname}?${params.toString()}`;
};

const currentRelativeUrl = (): string => `${page.url.pathname}${page.url.search}${page.url.hash}`;

interface RouteChange {
  targetRoute: string | 'current';
}

interface AssetRoute extends RouteChange {
  targetRoute: 'current';
  assetId: string | null | undefined;
}

interface AssetGridRoute extends RouteChange {
  targetRoute: 'current';
  assetId: string | null | undefined;
  assetGridRouteSearchParams: AssetGridRouteSearchParams | null | undefined;
}

type NavigationTarget = AssetRoute | AssetGridRoute;
type NavOptions = GotoOptions & { forceNavigate?: boolean };

const findHashTarget = (hash: string): HTMLElement | null => {
  if (!hash) {
    return null;
  }
  return document.querySelector<HTMLElement>(`#${CSS.escape(decodeURIComponent(hash.slice(1)))}`);
};

const clearUnchangedSelectionDeferred = (): void => {
  const selection = getSelection();
  const snapshot = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange())
    : [];

  setTimeout(() => {
    if (!selection || selection.rangeCount !== snapshot.length) {
      return;
    }
    const unchanged = snapshot.every((saved, index) => {
      const live = selection.getRangeAt(index);
      return (
        saved.startContainer === live.startContainer &&
        saved.endContainer === live.endContainer &&
        saved.startOffset === live.startOffset &&
        saved.endOffset === live.endOffset
      );
    });
    if (unchanged) {
      selection.removeAllRanges();
    }
  }, 0);
};

const resetFocusToDestination = (fragment: HTMLElement | null): void => {
  const autofocusTarget = document.querySelector<HTMLElement>('[autofocus]');
  if (autofocusTarget) {
    autofocusTarget.focus({ preventScroll: true });
    return;
  }

  const target = fragment ?? document.body;
  const previousTabIndex = target.getAttribute('tabindex');
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true, focusVisible: false });
  if (previousTabIndex === null) {
    target.removeAttribute('tabindex');
    clearUnchangedSelectionDeferred();
    return;
  }
  target.setAttribute('tabindex', previousTabIndex);
  clearUnchangedSelectionDeferred();
};

/** Supports independent focus and scroll reset flags on top of SvelteKit's `goto`. */
export async function gotoWithFocusAndScroll(
  href: string | URL,
  { keepFocus = false, noScroll = false, ...options }: GotoOptions & { keepFocus?: boolean; noScroll?: boolean } = {},
) {
  if (keepFocus === noScroll) {
    return goto(href, { ...options, reset: !keepFocus });
  }

  const destination = new URL(href, page.url.href);
  if (!keepFocus && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }

  const elementBeforeNav = document.activeElement;
  await goto(href, { ...options, reset: false });

  const fragment = findHashTarget(destination.hash);
  if (!noScroll) {
    if (fragment) {
      fragment.scrollIntoView();
    } else {
      scrollTo(0, 0);
    }
  }

  const destinationDidNotClaimFocus =
    document.activeElement === elementBeforeNav || document.activeElement === document.body;
  if (!keepFocus && destinationDidNotClaimFocus) {
    resetFocusToDestination(fragment);
  }
}

const isAssetRoute = (route: RouteChange): route is AssetRoute => route.targetRoute === 'current' && 'assetId' in route;

const isAssetGridRoute = (route: RouteChange): route is AssetGridRoute =>
  isAssetRoute(route) && 'assetGridRouteSearchParams' in route;

async function commitNavigation(nextUrl: string, options?: NavOptions): Promise<void> {
  if (nextUrl !== currentRelativeUrl() || options?.forceNavigate) {
    await goto(nextUrl, options);
  }
}

export function navigate(change: NavigationTarget, options?: NavOptions): Promise<void> {
  if (isAssetGridRoute(change)) {
    const assetUrl = change.assetId ? currentUrlReplaceAssetId(change.assetId) : currentUrlWithoutAsset();
    const targetUrl = applyScrollTargetParam(assetUrl, change.assetGridRouteSearchParams);
    return commitNavigation(targetUrl, options);
  }
  if (isAssetRoute(change)) {
    const targetUrl = change.assetId ? currentUrlReplaceAssetId(change.assetId) : currentUrlWithoutAsset();
    return commitNavigation(targetUrl, options);
  }
  throw `Invalid navigation: ${JSON.stringify(change)}`;
}
