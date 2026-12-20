import { focusable, isTabbable, tabbable, type CheckOptions, type TabbableOptions } from 'tabbable';

type TabbableConfig = TabbableOptions & CheckOptions;

let sharedTabbableConfig: TabbableConfig = {
  includeContainer: false,
};

export const setDefaultTabbleOptions = (options: TabbableConfig): void => {
  sharedTabbableConfig = options;
};

export const getTabbable = (container: Element, includeContainer = false) =>
  tabbable(container, { ...sharedTabbableConfig, includeContainer });

const findNextTabbableTarget = (
  candidates: Array<HTMLElement | SVGElement>,
  startIndex: number,
  step: 1 | -1,
  predicate: (element: HTMLElement | SVGElement) => boolean,
): HTMLElement | SVGElement | undefined => {
  const total = candidates.length;
  for (let distance = 1; distance <= total; distance++) {
    const index = (startIndex + step * distance + total) % total;
    const target = candidates[index];
    if (predicate(target) && isTabbable(target)) {
      return target;
    }
  }
  return undefined;
};

export const moveFocus = (
  selector: (element: HTMLElement | SVGElement) => boolean,
  direction: 'previous' | 'next',
): void => {
  const candidates = focusable(document.body, { includeContainer: true });
  if (candidates.length === 0) {
    return;
  }

  const activeIndex = candidates.indexOf(document.activeElement as HTMLElement);
  if (activeIndex === -1) {
    const initialTarget = candidates.find((candidate) => selector(candidate)) ?? candidates[0];
    initialTarget.focus();
    return;
  }

  const nextTarget = findNextTabbableTarget(candidates, activeIndex, direction === 'next' ? 1 : -1, selector);
  nextTarget?.focus();
};
