/**
 * FL-2243: what floats on the viewer's bottom corner (the emoji reactions) must clear a video's
 * control bar. The bar's height is not fixed: a chapter row, a touch screen's taller controls or a
 * narrow window each change it, and it sits wherever the video's frame ends. So it is measured.
 */

/** Marks the video's bottom controls, which the viewer's floating chrome keeps clear of. */
export const VIDEO_CONTROLS_SELECTOR = '[data-video-controls]';

/** How far up from the container's bottom edge the controls reach, in whole pixels; 0 without any. */
export const controlsClearance = (container: HTMLElement): number => {
  const controls = container.querySelector(VIDEO_CONTROLS_SELECTOR);
  if (!controls) {
    return 0;
  }
  const box = controls.getBoundingClientRect();
  if (box.height <= 0) {
    return 0;
  }
  return Math.max(0, Math.round(container.getBoundingClientRect().bottom - box.top));
};

/**
 * Report the clearance now and whenever the container or the controls change size, or controls
 * appear (the video viewer loads lazily). Returns the cleanup.
 */
export const trackVideoControlsClear = (container: HTMLElement, onChange: (pixels: number) => void): (() => void) => {
  let last = -1;
  const measure = () => {
    const next = controlsClearance(container);
    if (next !== last) {
      last = next;
      onChange(next);
    }
  };
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  resize?.observe(container);
  let observed: Element | null = null;
  const follow = () => {
    const controls = container.querySelector(VIDEO_CONTROLS_SELECTOR);
    if (controls !== observed) {
      if (observed) {
        resize?.unobserve(observed);
      }
      observed = controls;
      if (controls) {
        resize?.observe(controls);
      }
      measure();
    }
  };
  const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(follow);
  mutations?.observe(container, { childList: true, subtree: true });
  follow();
  measure();
  return () => {
    resize?.disconnect();
    mutations?.disconnect();
  };
};
