import { createZoomImageWheel } from '@zoom-image/core';
import { prefersReducedMotion } from '$lib/frameleaf/motion';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';

interface TouchLikeEvent {
  touches: Iterable<{ clientX: number; clientY: number }> & { length: number };
  targetTouches: ArrayLike<unknown>;
}

interface ZoomImageOptions {
  zoomTarget?: HTMLElement;
}

const MAX_ZOOM_FACTOR = 10;
/** Default zoom level toggled by double-clicking or double-tapping a fitted photo. */
export const POINT_ZOOM = 2;

const POINT_ZOOM_DURATION_MS = 300;
const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_RADIUS_PX = 32;
const WHEEL_ZOOM_STEP_RATIO = 0.1;
const MAX_WHEEL_DELTA = 0.5;
const ZOOM_EPSILON = 1e-6;
const OVERLAY_SELECTOR = '[data-overlay-interactive]';

const toTouchLike = (event: Event): TouchLikeEvent => event as unknown as TouchLikeEvent;

const easeOutQuart = (progress: number): number => 1 - (1 - progress) ** 4;

const isTargetOverlay = (event: Event): boolean =>
  Boolean((event.target as HTMLElement | null)?.closest(OVERLAY_SELECTOR));

const isPointOnOverlay = (x: number, y: number): boolean =>
  Boolean(document.elementFromPoint(x, y)?.closest(OVERLAY_SELECTOR));

/**
 * Computes uniform synthetic wheel `deltaY` steps that scale zoom from `from` to `to`
 * while respecting `@zoom-image/core`'s per-event wheel delta ceiling.
 */
export function wheelDeltasForZoom(from: number, to: number): number[] {
  if (!(from > 0) || !(to > 0) || Math.abs(to - from) < ZOOM_EPSILON) {
    return [];
  }

  const ratio = to / from;
  const direction = ratio > 1 ? 1 : -1;
  const maxStepMultiplier = 1 + direction * MAX_WHEEL_DELTA * WHEEL_ZOOM_STEP_RATIO;
  const stepCount = Math.max(1, Math.ceil(Math.log(ratio) / Math.log(maxStepMultiplier) - 1e-9));
  const perStepMultiplier = ratio ** (1 / stepCount);
  const deltaY = -(perStepMultiplier - 1) / WHEEL_ZOOM_STEP_RATIO;

  return Array.from({ length: stepCount }, () => deltaY);
}

/**
 * Binds pan/zoom wheel, pinch, double-click, and double-tap behavior to an image container
 * while allowing interactive overlays (such as selectable OCR text) to receive native input.
 */
export function zoomImageAction(node: HTMLElement, options?: ZoomImageOptions) {
  const zoomController = createZoomImageWheel(node, {
    maxZoom: MAX_ZOOM_FACTOR,
    wheelZoomRatio: WHEEL_ZOOM_STEP_RATIO,
    initialState: assetViewerManager.zoomState,
    zoomTarget: options?.zoomTarget,
  });

  const controller = new AbortController();
  const { signal } = controller;
  const captureOpts: AddEventListenerOptions = { capture: true, signal };

  let animationFrameId: number | null = null;
  let dispatchingSyntheticWheel = false;

  const stopPointZoom = () => {
    if (animationFrameId !== null) {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = null;
    }
  };

  const applyZoomAtPoint = (targetZoom: number, clientX: number, clientY: number) => {
    dispatchingSyntheticWheel = true;
    try {
      for (const deltaY of wheelDeltasForZoom(zoomController.getState().currentZoom, targetZoom)) {
        node.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX, clientY, cancelable: true }));
      }
    } finally {
      dispatchingSyntheticWheel = false;
    }
  };

  const togglePointZoom = (clientX: number, clientY: number) => {
    assetViewerManager.cancelZoomAnimation();
    stopPointZoom();

    const startZoom = zoomController.getState().currentZoom;
    const goalZoom = startZoom > 1 ? 1 : POINT_ZOOM;

    if (prefersReducedMotion()) {
      applyZoomAtPoint(goalZoom, clientX, clientY);
      return;
    }

    const startTimestamp = performance.now();
    const tickFrame = (now: number) => {
      const progress = Math.min((now - startTimestamp) / POINT_ZOOM_DURATION_MS, 1);
      const nextZoom = progress < 1 ? startZoom + (goalZoom - startZoom) * easeOutQuart(progress) : goalZoom;
      applyZoomAtPoint(nextZoom, clientX, clientY);
      animationFrameId = progress < 1 ? requestAnimationFrame(tickFrame) : null;
    };

    animationFrameId = requestAnimationFrame(tickFrame);
  };

  const subscriptions = [
    assetViewerManager.on({
      ZoomChange: (state) => {
        stopPointZoom();
        zoomController.setState(state);
      },
    }),
    zoomController.subscribe(({ state }) => assetViewerManager.onZoomChange(state)),
  ];

  // Track pointer gestures that originate on interactive overlays so zoom/pan stays out of the way.
  const activeOverlayPointers = new Set<number>();
  const blockedPointers = new Set<number>();
  let lastPointerWasTouch = false;

  const handlePointerDown = (event: PointerEvent) => {
    lastPointerWasTouch = event.pointerType === 'touch';
    assetViewerManager.cancelZoomAnimation();
    stopPointZoom();

    if (isTargetOverlay(event) || isPointOnOverlay(event.clientX, event.clientY)) {
      activeOverlayPointers.add(event.pointerId);
      blockedPointers.add(event.pointerId);
      event.stopPropagation();
    } else if (activeOverlayPointers.size > 0) {
      blockedPointers.add(event.pointerId);
      event.stopPropagation();
    }
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (blockedPointers.has(event.pointerId)) {
      event.stopPropagation();
    }
  };

  const handlePointerEnd = (event: PointerEvent) => {
    activeOverlayPointers.delete(event.pointerId);
    if (blockedPointers.delete(event.pointerId)) {
      event.stopPropagation();
    }
  };

  // Track touch gestures crossing overlays or container boundaries until all fingers lift.
  let touchBlocked = false;
  let previousTap: { time: number; x: number; y: number } | null = null;

  const interceptTouchForOverlay = (event: Event) => {
    if (touchBlocked) {
      event.stopPropagation();
      return;
    }

    const { touches, targetTouches } = toTouchLike(event);
    if (touches && targetTouches) {
      if (touches.length > targetTouches.length) {
        touchBlocked = true;
        event.stopPropagation();
        return;
      }
      for (const point of touches) {
        if (isPointOnOverlay(point.clientX, point.clientY)) {
          touchBlocked = true;
          event.stopPropagation();
          return;
        }
      }
    } else if (isTargetOverlay(event)) {
      event.stopPropagation();
    }
  };

  const handleTouchStart = (event: Event) => {
    interceptTouchForOverlay(event);

    const { touches } = toTouchLike(event);
    const [firstTouch] = touches;
    if (touchBlocked || touches.length !== 1 || !firstTouch) {
      previousTap = null;
      return;
    }

    const currentTap = { time: event.timeStamp, x: firstTouch.clientX, y: firstTouch.clientY };
    const matchedDoubleTap =
      previousTap !== null &&
      currentTap.time - previousTap.time <= DOUBLE_TAP_WINDOW_MS &&
      Math.hypot(currentTap.x - previousTap.x, currentTap.y - previousTap.y) <= DOUBLE_TAP_RADIUS_PX;

    // Suppress library double-tap max-zoom handling while keeping drag and pinch intact.
    event.stopImmediatePropagation();

    if (!matchedDoubleTap) {
      previousTap = currentTap;
      return;
    }

    previousTap = null;
    togglePointZoom(currentTap.x, currentTap.y);
  };

  const handleTouchRelease = (event: Event) => {
    if (toTouchLike(event).touches.length === 0) {
      touchBlocked = false;
    }
  };

  const handleWheel = (event: WheelEvent) => {
    if (dispatchingSyntheticWheel) {
      return;
    }
    stopPointZoom();
    if (isTargetOverlay(event)) {
      event.stopPropagation();
    }
  };

  const handleDoubleClick = (event: MouseEvent) => {
    if (lastPointerWasTouch || isTargetOverlay(event)) {
      event.stopImmediatePropagation();
      return;
    }
    togglePointZoom(event.clientX, event.clientY);
  };

  node.addEventListener('pointerdown', handlePointerDown, captureOpts);
  node.addEventListener('pointermove', handlePointerMove, captureOpts);
  node.addEventListener('pointerup', handlePointerEnd, captureOpts);
  node.addEventListener('pointerleave', handlePointerEnd, captureOpts);
  node.addEventListener('touchstart', handleTouchStart, captureOpts);
  node.addEventListener('touchmove', interceptTouchForOverlay, captureOpts);
  node.addEventListener('touchend', handleTouchRelease, captureOpts);
  node.addEventListener('touchcancel', handleTouchRelease, captureOpts);
  node.addEventListener('wheel', handleWheel, captureOpts);
  node.addEventListener('dblclick', handleDoubleClick, captureOpts);

  node.style.overflow = 'visible';
  node.style.touchAction = 'none';

  return {
    update(nextOptions?: ZoomImageOptions) {
      options = nextOptions;
      if (nextOptions?.zoomTarget !== undefined) {
        zoomController.setState({ zoomTarget: nextOptions.zoomTarget });
      }
    },
    destroy() {
      stopPointZoom();
      controller.abort();
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
      zoomController.cleanup();
    },
  };
}
