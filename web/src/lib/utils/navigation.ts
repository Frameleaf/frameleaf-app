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

export const isPhotosRoute = (route?: string | null) => !!route?.startsWith('/(user)/photos/[[assetId=id]]');
const isRecentlyAddedRoute = (route?: string | null) => !!route?.startsWith('/(user)/recently-added/[[assetId=id]]');
const isSharedLinkSlugRoute = (route?: string | null) => !!route?.startsWith('/(user)/s/[slug]');
export const isSharedLinkRoute = (route?: string | null) =>
  !!route?.startsWith('/(user)/share/[key]') || isSharedLinkSlugRoute(route);
export const isAlbumsRoute = (route?: string | null) => !!route?.startsWith('/(user)/albums/[albumId=id]');
export const isPeopleRoute = (route?: string | null) => !!route?.startsWith('/(user)/people/[personId]');
export const isLockedFolderRoute = (route?: string | null) => !!route?.startsWith('/(user)/locked');

export const isAssetViewerRoute = (
  target?: { route?: { id?: RouteId | null }; params?: Record<string, string> | null } | null,
) => !!(target?.route?.id?.endsWith('/[[assetId=id]]') && 'assetId' in (target?.params || {}));

export async function getAssetInfoFromParam(params: { assetId?: string; key?: string; slug?: string }) {
  const { assetId, slug, key } = params;
  if (!assetId) {
    return;
  }
  try {
    return await assetCacheManager.getAsset({ id: assetId, slug, key }, false);
  } catch (error) {
    // FL-2098: access or the item changed while it loaded, so that answer was dropped. Ask again: the
    // server decides under the access there is now, and the page opens instead of its error page.
    if (error instanceof DOMException && error.name === 'AbortError') {
      return getAssetInfoFromParam(params);
    }
    throw error;
  }
}

/** FL-2129: a link led to an item that is gone; the (user) layout says so after the navigation. */
export const missingItemNotice = { due: false };

/**
 * FL-33: the page a deep link to `assetId` opens over, without the item (`/photos/<id>` → `/photos`,
 * `/albums/<a>/photos/<id>` → `/albums/<a>`), keeping the page's own query. Used when the linked
 * item is gone or no longer readable, so the library opens instead of an error page.
 */
export const libraryUrlWithoutAsset = (url: URL, assetId: string): string => {
  const suffixes = [`/photos/${assetId}`, `/${assetId}`];
  const suffix = suffixes.find((candidate) => url.pathname.endsWith(candidate));
  const pathname = suffix ? url.pathname.slice(0, -suffix.length) || Route.photos() : url.pathname;
  return `${appPath(pathname) === '/' ? Route.photos() : pathname}${url.search}`;
};

/** An item that is gone or that the session may no longer read: not found, forbidden or refused. */
export const isInaccessibleAssetError = (error: unknown) =>
  isHttpError(error) && [400, 403, 404].includes(error.status);

/**
 * Pages that open an item over themselves with `?assetId=`: the Command Center (FL-71), for utilities
 * and Trash alike, and Sharing, for the items shared with you one by one (FL-83 AL-30b).
 */
const QUERY_VIEWER_PATHS = new Set([COMMAND_CENTER_PATH, '/sharing']);
const isCommandCenter = () => QUERY_VIEWER_PATHS.has(appPath(page.url.pathname));

/** FL-1054: the viewer's address can open a video at a time with a person chosen; they belong to that one item. */
export const VIEWER_MOMENT_PARAMS = { time: 't', person: 'person' } as const;

/** The page's query without the open item's moment. */
const pageSearch = () => {
  const params = new URLSearchParams(page.url.search);
  if (!params.has(VIEWER_MOMENT_PARAMS.time) && !params.has(VIEWER_MOMENT_PARAMS.person)) {
    return page.url.search;
  }
  params.delete(VIEWER_MOMENT_PARAMS.time);
  params.delete(VIEWER_MOMENT_PARAMS.person);
  const text = params.toString();
  return text ? `?${text}` : '';
};

function currentUrlWithoutAsset() {
  if (isCommandCenter()) {
    const params = new URLSearchParams(page.url.search);
    params.delete('assetId');
    return `${page.url.pathname}?${params}`;
  }
  // This contains special casing for the /photos/:assetId route, which hangs directly
  // off / instead of a subpath, unlike every other asset-containing route.
  if (isPhotosRoute(page.route.id)) {
    return Route.photos() + pageSearch();
  }
  if (isRecentlyAddedRoute(page.route.id)) {
    return Route.recentlyAdded() + pageSearch();
  }
  return isSharedLinkSlugRoute(page.route.id)
    ? Route.viewSharedLink({ slug: page.data.slug, key: page.data.key }) + pageSearch()
    : withBase(appPath(page.url.pathname).replace(/(\/photos.*)$/, '')) + pageSearch();
}

export function currentUrlReplaceAssetId(assetId: string) {
  const params = new URLSearchParams(page.url.search);
  if (isCommandCenter()) {
    params.delete('at');
    params.set('assetId', assetId);
    return `${page.url.pathname}?${params}`;
  }
  // always remove the assetGridScrollTargetParams
  params.delete('at');
  params.delete(VIEWER_MOMENT_PARAMS.time);
  params.delete(VIEWER_MOMENT_PARAMS.person);
  const paramsString = params.toString();
  const searchparams = paramsString === '' ? '' : '?' + params.toString();
  // this contains special casing for the /photos/:assetId photos route, which hangs directly
  // off / instead of a subpath, unlike every other asset-containing route.
  if (isPhotosRoute(page.route.id)) {
    return `${Route.viewAsset({ id: assetId })}${searchparams}`;
  }

  if (isRecentlyAddedRoute(page.route.id)) {
    return `${Route.viewRecentlyAddedAsset({ id: assetId })}${searchparams}`;
  }

  return `${withBase(appPath(page.url.pathname).replace(/\/photos\/[^/]+$/, ''))}/photos/${assetId}${searchparams}`;
}

function replaceScrollTarget(url: string, searchParams?: AssetGridRouteSearchParams | null) {
  const parsed = new URL(url, page.url.href);

  const { at: assetId } = searchParams || { at: null };

  if (!assetId) {
    return parsed.pathname;
  }

  const params = new URLSearchParams(page.url.search);
  if (assetId) {
    params.set('at', assetId);
  }
  return parsed.pathname + '?' + params.toString();
}

function currentUrl() {
  const current = page.url;
  return current.pathname + current.search + current.hash;
}

interface Route {
  /**
   * The route to target, or 'current' to stay on current route.
   */
  targetRoute: string | 'current';
}

interface AssetRoute extends Route {
  targetRoute: 'current';
  assetId: string | null | undefined;
}
interface AssetGridRoute extends Route {
  targetRoute: 'current';
  assetId: string | null | undefined;
  assetGridRouteSearchParams: AssetGridRouteSearchParams | null | undefined;
}

type ImmichRoute = AssetRoute | AssetGridRoute;

type NavOptions = GotoOptions & { forceNavigate?: boolean };

/** Retain independent scroll/focus handling for the five callers that need only one reset. */
export async function gotoWithFocusAndScroll(
  href: string | URL,
  { keepFocus = false, noScroll = false, ...options }: GotoOptions & { keepFocus?: boolean; noScroll?: boolean } = {},
) {
  if (keepFocus === noScroll) {
    return goto(href, { ...options, reset: !keepFocus });
  }
  const target = new URL(href, page.url.href);
  if (!keepFocus && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
  const activeElement = document.activeElement;
  await goto(href, { ...options, reset: false });
  const fragment = target.hash
    ? document.querySelector<HTMLElement>(`#${CSS.escape(decodeURIComponent(target.hash.slice(1)))}`)
    : null;
  if (!noScroll) {
    if (fragment) {
      fragment.scrollIntoView();
    } else {
      scrollTo(0, 0);
    }
  }
  // As in Kit, preserve focus explicitly moved by the destination while it rendered.
  if (!keepFocus && (document.activeElement === activeElement || document.activeElement === document.body)) {
    const autofocus = document.querySelector<HTMLElement>('[autofocus]');
    if (autofocus) {
      autofocus.focus({ preventScroll: true });
    } else {
      const element = fragment ?? document.body;
      const tabindex = element.getAttribute('tabindex');
      element.setAttribute('tabindex', '-1');
      element.focus({ preventScroll: true, focusVisible: false });
      if (tabindex === null) {
        element.toggleAttribute('tabindex', false);
      } else {
        element.setAttribute('tabindex', tabindex);
      }
      const selection = getSelection();
      const ranges = selection
        ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
        : [];
      setTimeout(() => {
        if (!selection || selection.rangeCount !== ranges.length) {
          return;
        }
        if (
          ranges.every((range, i) => {
            const current = selection.getRangeAt(i);
            return (
              range.startContainer === current.startContainer &&
              range.endContainer === current.endContainer &&
              range.startOffset === current.startOffset &&
              range.endOffset === current.endOffset
            );
          })
        ) {
          selection.removeAllRanges();
        }
      }, 0);
    }
  }
}

function isAssetRoute(route: Route): route is AssetRoute {
  return route.targetRoute === 'current' && 'assetId' in route;
}

function isAssetGridRoute(route: Route): route is AssetGridRoute {
  return route.targetRoute === 'current' && 'assetId' in route && 'assetGridRouteSearchParams' in route;
}

async function navigateAssetRoute(route: AssetRoute, options?: NavOptions) {
  const { assetId } = route;
  const next = assetId ? currentUrlReplaceAssetId(assetId) : currentUrlWithoutAsset();
  const current = currentUrl();
  if (next !== current || options?.forceNavigate) {
    await goto(next, options);
  }
}

async function navigateAssetGridRoute(route: AssetGridRoute, options?: NavOptions) {
  const { assetId, assetGridRouteSearchParams: assetGridScrollTarget } = route;
  const assetUrl = assetId ? currentUrlReplaceAssetId(assetId) : currentUrlWithoutAsset();
  const next = replaceScrollTarget(assetUrl, assetGridScrollTarget);
  const current = currentUrl();
  if (next !== current || options?.forceNavigate) {
    await goto(next, options);
  }
}

export function navigate(change: ImmichRoute, options?: NavOptions): Promise<void> {
  if (isAssetGridRoute(change)) {
    return navigateAssetGridRoute(change, options);
  }
  if (isAssetRoute(change)) {
    return navigateAssetRoute(change, options);
  }
  // future navigation requests here
  throw `Invalid navigation: ${JSON.stringify(change)}`;
}
