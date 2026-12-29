/** Whether a key asks for the menu that a right-click opens. */
export const opensMenu = (event: KeyboardEvent) =>
  event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');

/** Where a Menu's `at` opens: at the pointer for a right-click, else under what asked for it. */
export const menuPoint = (event: MouseEvent | KeyboardEvent) => {
  if (event instanceof MouseEvent && event.type === 'contextmenu' && (event.clientX || event.clientY)) {
    return { x: event.clientX, y: event.clientY };
  }
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: box.left, y: Math.min(box.bottom, box.top + 40) };
};
