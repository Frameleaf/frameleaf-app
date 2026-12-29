/**
 * Where a menu opens for this event: at the pointer, or under `holder` for the menu key and Shift+F10. Nothing for
 * any other key.
 */
export const menuPoint = (event: MouseEvent | KeyboardEvent, holder: HTMLElement) => {
  if (event instanceof KeyboardEvent && !(event.key === 'F10' && event.shiftKey)) {
    // The menu key itself arrives as a contextmenu event without a position.
    return;
  }
  const box = holder.getBoundingClientRect();
  return event instanceof MouseEvent && (event.clientX || event.clientY)
    ? { x: event.clientX, y: event.clientY }
    : { x: box.left + 12, y: Math.min(box.bottom, innerHeight - 40) };
};

/** A "…" button opens the same menu as a right-click where it stands, for touch and for the keyboard. */
export const openMenuHere = (event: MouseEvent & { currentTarget: HTMLElement }) => {
  const box = event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom + 4 }),
  );
};
