/** Returns a new array containing only entries currently flagged as in or near the viewport. */
export function filterIsInOrNearViewport<T extends { isInOrNearViewport: boolean }>(items: T[]): T[] {
  return items.filter((entry) => entry.isInOrNearViewport);
}
