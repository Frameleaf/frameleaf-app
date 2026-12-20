export type Align = 'middle' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export type ContextMenuPosition = { x: number; y: number };

const ANCHOR_RATIOS: Record<Align, readonly [number, number]> = {
  middle: [0.5, 0.5],
  'top-left': [0, 0],
  'top-right': [1, 0],
  'bottom-left': [0, 1],
  'bottom-right': [1, 1],
};

const measureEventAnchor = (event: MouseEvent | KeyboardEvent): DOMRect | undefined => {
  const source = (event.currentTarget ?? event.target) as Partial<Element> | null;
  if (typeof source?.getBoundingClientRect !== 'function') {
    return undefined;
  }
  return source.getBoundingClientRect() ?? undefined;
};

export const getContextMenuPositionFromBoundingRect = (rect: DOMRect, align: Align = 'middle'): ContextMenuPosition => {
  const [rx, ry] = ANCHOR_RATIOS[align];
  return {
    x: rx === 0 ? rect.x : rect.x + rect.width * rx,
    y: ry === 0 ? rect.y : rect.y + rect.height * ry,
  };
};

export const getContextMenuPositionFromEvent = (
  event: MouseEvent | KeyboardEvent,
  align: Align = 'middle',
): ContextMenuPosition => {
  const rect = measureEventAnchor(event);
  if (rect) {
    return getContextMenuPositionFromBoundingRect(rect, align);
  }
  return {
    x: 'x' in event ? event.x : 0,
    y: 'y' in event ? event.y : 0,
  };
};
