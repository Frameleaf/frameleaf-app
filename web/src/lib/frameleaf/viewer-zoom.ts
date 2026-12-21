import { tick } from 'svelte';
import { prefersReducedMotion } from '$lib/frameleaf/motion';
import { isAssetViewerRoute } from '$lib/utils/navigation';

/**
 * The thumbnail-to-viewer zoom (FL-35), ported from the September 24 template's
 * `viewerTransition` (interactions.js:17-36) and `apple-style.css:333-352`.
 *
 * The template pairs the grid thumbnail with the viewer image under one
 * `view-transition-name`, so the photo grows out of its tile and shrinks back into it. Production's
 * viewer is route-driven (`[[assetId=id]]`), so the pairing runs from SvelteKit's `onNavigate`:
 * the old state is the tile (opening) or the viewer image (closing), and the new state is named
 * once the navigation has rendered.
 *
 * It degrades to an instant change when the browser has no View Transitions API, when Reduce
 * Motion is on (checked here in JavaScript as well as in CSS), when the navigation is not an open or
 * a close, or when there is no on-screen tile to grow from.
 */

/** The shared name, as `apple-style.css:334` gives `.mv-image`. */
export const HERO_TRANSITION_NAME = 'fl-hero';

/** The root property `app.css` reads for the hero's timing function. */
export const HERO_EASING_PROPERTY = '--fl-hero-easing';

/** Marks a lightbox zoom transition on `<html>` so `app.css` uses non-bouncy easing and chrome layering. */
export const VIEWER_TRANSITION_ATTRIBUTE = 'data-fl-transition';
export const VIEWER_TRANSITION_KIND = 'viewer';

export const VIEWER_HEADER_TRANSITION_NAME = 'fl-viewer-header';
export const VIEWER_FOOTER_TRANSITION_NAME = 'fl-viewer-footer';
export const VIEWER_STRIPS_TRANSITION_NAME = 'fl-viewer-strips';

const VIEWER_SELECTOR = '#frameleaf-asset-viewer';

/** The part of a SvelteKit navigation target the zoom reads. */
export type ZoomNavigationTarget = {
  route?: { id?: string | null } | null;
  params?: Record<string, string> | null;
} | null;

export type ZoomNavigation = {
  from: ZoomNavigationTarget;
  to: ZoomNavigationTarget;
  complete: Promise<void>;
};

export type ZoomDirection = { kind: 'open' | 'close'; assetId: string };

/** Opening (grid → viewer) or closing (viewer → grid); `null` for anything else, such as next/previous. */
export const zoomDirection = (from: ZoomNavigationTarget, to: ZoomNavigationTarget): ZoomDirection | null => {
  const fromViewer = isAssetViewerRoute(from as Parameters<typeof isAssetViewerRoute>[0]);
  const toViewer = isAssetViewerRoute(to as Parameters<typeof isAssetViewerRoute>[0]);
  if (!fromViewer && toViewer && to?.params?.assetId) {
    return { kind: 'open', assetId: to.params.assetId };
  }
  if (fromViewer && !toViewer && from?.params?.assetId) {
    return { kind: 'close', assetId: from.params.assetId };
  }
  return null;
};

const isOnScreen = (element: Element) => {
  const box = element.getBoundingClientRect();
  return (
    box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth
  );
};

/** The visible grid thumbnail for an asset: a Frameleaf tile (`data-asset-id`) or a legacy one (`data-asset`). */
export const findTileImage = (assetId: string, root: ParentNode = document): HTMLElement | null => {
  const tiles = root.querySelectorAll(
    `[data-asset-id="${CSS.escape(assetId)}"], [data-asset="${CSS.escape(assetId)}"]`,
  );
  for (const tile of tiles) {
    if (tile.closest(VIEWER_SELECTOR)) {
      continue;
    }
    const image = tile.querySelector<HTMLElement>('img');
    if (image && isOnScreen(image)) {
      return image;
    }
  }
  return null;
};

/** The viewer's fitted image box (`AdaptiveImage` marks it) or its video. */
export const findViewerHero = (root: ParentNode = document): HTMLElement | null => {
  const hero = root.querySelector<HTMLElement>(
    `${VIEWER_SELECTOR} [data-viewer-hero], ${VIEWER_SELECTOR} [data-viewer-content] video`,
  );
  return hero && isOnScreen(hero) ? hero : null;
};

type TaggedChrome = { element: HTMLElement; name: string };

const hasFixedMobileToolbar = (header: HTMLElement) => {
  const toolbar = header.querySelector<HTMLElement>('.fl-viewer-toolbar');
  return !!toolbar && getComputedStyle(toolbar).position === 'fixed';
};

/**
 * Visible lightbox chrome bars that should stay layered above the zooming photo during a view
 * transition so the photo enters and exits beneath them rather than painting over them.
 */
export const findViewerChrome = (root: ParentNode = document): TaggedChrome[] => {
  const viewer = root.querySelector<HTMLElement>(VIEWER_SELECTOR);
  if (!viewer || viewer.classList.contains('chrome-hidden')) {
    return [];
  }
  const candidates: Array<{ element: HTMLElement | null; name: string; skip?: boolean }> = [
    {
      element: viewer.querySelector<HTMLElement>('[data-viewer-chrome="header"]'),
      name: VIEWER_HEADER_TRANSITION_NAME,
    },
    {
      element: viewer.querySelector<HTMLElement>('[data-viewer-footer]'),
      name: VIEWER_FOOTER_TRANSITION_NAME,
    },
    {
      element: viewer.querySelector<HTMLElement>('.fl-viewer-strips'),
      name: VIEWER_STRIPS_TRANSITION_NAME,
    },
  ];
  const tagged: TaggedChrome[] = [];
  for (const candidate of candidates) {
    if (!candidate.element || !isOnScreen(candidate.element)) {
      continue;
    }
    if (candidate.name === VIEWER_HEADER_TRANSITION_NAME && hasFixedMobileToolbar(candidate.element)) {
      continue;
    }
    tagged.push({ element: candidate.element, name: candidate.name });
  }
  return tagged;
};

/**
 * How long an opening zoom waits for the viewer's photo box. The viewer mounts that box on its
 * first frame, but the viewer itself is a lazily loaded chunk: on a cold first open the box can
 * arrive a few frames after the navigation completes. The old page stays frozen while waiting, so
 * this is kept short; past it the tile simply fades.
 */
export const HERO_WAIT_MS = 400;
/** Short settle window when closing back to a tile that just scrolled into view. */
export const TILE_WAIT_MS = 120;
const HERO_POLL_MS = 16;

const waitForElement = async (find: () => HTMLElement | null, timeoutMs: number): Promise<HTMLElement | null> => {
  const deadline = performance.now() + timeoutMs;
  let found = find();
  while (!found && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, HERO_POLL_MS));
    found = find();
  }
  return found;
};

const waitForViewerHero = () => waitForElement(findViewerHero, HERO_WAIT_MS);
const waitForTileImage = (assetId: string) => waitForElement(() => findTileImage(assetId), TILE_WAIT_MS);

const TILE_SELECTOR = '[data-asset-id], [data-asset]';
const WARM_EVENTS = ['pointerover', 'touchstart', 'focusin'] as const;

/**
 * Loads the viewer's chunk the first time a grid tile is pointed at, touched or focused, so the
 * first open is not a cold import with nothing for the zoom to land on. Runs once per page load.
 */
const warmViewerOnIntent = () => {
  const warm = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest(TILE_SELECTOR) || target.closest(VIEWER_SELECTOR)) {
      return;
    }
    for (const type of WARM_EVENTS) {
      document.removeEventListener(type, warm, true);
    }
    void import('$lib/components/asset-viewer/AssetViewer.svelte').catch(() => {
      // Offline or a failed chunk: the open itself reports it.
    });
  };
  for (const type of WARM_EVENTS) {
    document.addEventListener(type, warm, { capture: true, passive: true });
  }
};

if (typeof document !== 'undefined' && import.meta.env.MODE !== 'test') {
  warmViewerOnIntent();
}

type StartViewTransition = (update: () => Promise<void>) => { finished: Promise<unknown> };

const viewTransitionStarter = (): StartViewTransition | undefined => {
  if (typeof document === 'undefined') {
    return undefined;
  }
  const start = Reflect.get(document, 'startViewTransition') as StartViewTransition | undefined;
  return typeof start === 'function' ? start.bind(document) : undefined;
};

const setName = (element: HTMLElement | null, name: string) => {
  if (element) {
    if (name) {
      element.style.setProperty('view-transition-name', name);
    } else {
      element.style.removeProperty('view-transition-name');
    }
  }
};

const readViewerEasing = (element: HTMLElement): string => {
  const styles = getComputedStyle(element);
  return styles.getPropertyValue('--fl-snappy').trim() || styles.getPropertyValue('--fl-ease').trim();
};

let activeTransitionId = 0;
let activeCleanup: (() => void) | undefined;

const prepareViewerTransition = (direction: ZoomDirection, before: HTMLElement) => {
  // Clean up any previous transition before tagging elements for its successor so a late
  // `finished` callback from an interrupted open/close cannot strip the new transition's state.
  activeCleanup?.();
  const id = ++activeTransitionId;
  const root = document.documentElement;
  let after: HTMLElement | null = null;
  const beforeChrome = direction.kind === 'close' ? findViewerChrome() : [];
  let afterChrome: TaggedChrome[] = [];

  const clear = () => {
    if (id !== activeTransitionId) {
      return;
    }
    if (activeCleanup === clear) {
      activeCleanup = undefined;
    }
    setName(before, '');
    setName(after, '');
    for (const entry of beforeChrome) {
      setName(entry.element, '');
    }
    for (const entry of afterChrome) {
      setName(entry.element, '');
    }
    root.style.removeProperty(HERO_EASING_PROPERTY);
    if (root.getAttribute(VIEWER_TRANSITION_ATTRIBUTE) === VIEWER_TRANSITION_KIND) {
      root.removeAttribute(VIEWER_TRANSITION_ATTRIBUTE);
    }
  };
  activeCleanup = clear;

  // The pseudo-elements live on <html>, outside the .frameleaf roots that define the motion tokens.
  const easing = readViewerEasing(before);
  if (easing) {
    root.style.setProperty(HERO_EASING_PROPERTY, easing);
  }
  root.setAttribute(VIEWER_TRANSITION_ATTRIBUTE, VIEWER_TRANSITION_KIND);
  setName(before, HERO_TRANSITION_NAME);
  for (const entry of beforeChrome) {
    setName(entry.element, entry.name);
  }

  const settleAfter = async () => {
    // The viewer mounts through a portal and measures itself in effects: let both settle.
    await tick();
    await tick();
    if (id !== activeTransitionId) {
      return;
    }
    setName(before, '');
    for (const entry of beforeChrome) {
      setName(entry.element, '');
    }
    const candidate = direction.kind === 'open' ? await waitForViewerHero() : await waitForTileImage(direction.assetId);
    if (id !== activeTransitionId) {
      return;
    }
    after = candidate;
    setName(after, HERO_TRANSITION_NAME);
    if (direction.kind === 'open') {
      afterChrome = findViewerChrome();
      for (const entry of afterChrome) {
        setName(entry.element, entry.name);
      }
    }
  };

  return { clear, settleAfter };
};

/**
 * `onNavigate` handler: returns a promise that resolves once the old state is captured (so
 * SvelteKit then renders the new page inside the transition), or nothing for an instant change.
 */
export const viewerZoomTransition = (navigation: ZoomNavigation): Promise<void> | undefined => {
  const direction = zoomDirection(navigation.from, navigation.to);
  const start = viewTransitionStarter();
  if (!direction || !start || prefersReducedMotion()) {
    return;
  }

  const before = direction.kind === 'open' ? findTileImage(direction.assetId) : findViewerHero();
  if (!before) {
    return;
  }

  const { clear, settleAfter } = prepareViewerTransition(direction, before);
  return new Promise<void>((resolve) => {
    try {
      const transition = start(async () => {
        resolve();
        try {
          await navigation.complete;
        } catch {
          // A cancelled or failed navigation leaves the page as it was; the transition just settles.
        }
        await settleAfter();
      });
      void transition.finished.then(clear).catch(clear);
    } catch {
      clear();
      resolve();
    }
  });
};

/**
 * Runs the same thumbnail-to-viewer zoom for pages that open or close the viewer in place without
 * changing the route (for example, Explore's "Recent captures").
 */
export const viewerZoomInPlace = async (
  direction: ZoomDirection,
  update: () => void | Promise<void>,
): Promise<void> => {
  const start = viewTransitionStarter();
  if (!start || prefersReducedMotion()) {
    await update();
    return;
  }

  const before = direction.kind === 'open' ? findTileImage(direction.assetId) : findViewerHero();
  if (!before) {
    await update();
    return;
  }

  const { clear, settleAfter } = prepareViewerTransition(direction, before);
  let updated = false;
  const runUpdate = async () => {
    if (updated) {
      return;
    }
    updated = true;
    await update();
  };
  return new Promise<void>((resolve, reject) => {
    try {
      const transition = start(async () => {
        try {
          await runUpdate();
          resolve();
        } catch (error) {
          reject(error);
          return;
        }
        await settleAfter();
      });
      void transition.finished.then(clear).catch(clear);
    } catch {
      clear();
      void runUpdate().then(resolve).catch(reject);
    }
  });
};
