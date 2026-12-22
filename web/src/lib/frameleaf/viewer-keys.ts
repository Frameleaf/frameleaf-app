/**
 * Which keyboard targets keep their own keys in the viewer (MediaViewer.jsx:749-754, 781): a field,
 * a slider or a combobox takes every key, and Space on a button or link presses it rather than
 * playing the slideshow. A video is not one of them: it has no native controls here, so counting it
 * would strand the viewer's keys on every video. It no longer takes focus when it plays (FL-2218):
 * iPadOS keeps the arrow keys of a focused playing video for itself.
 */
export const VIEWER_TYPING_SELECTOR =
  'input, select, textarea, [contenteditable="true"], [contenteditable=""], [role="slider"], [role="combobox"], frameleaf-time-range, media-time-range, media-volume-range';

export const VIEWER_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"], media-play-button, media-mute-button, media-settings-menu-button, media-settings-menu-item, media-playback-rate-menu-item, media-rendition-menu-item, media-fullscreen-button, media-pip-button';

const closest = (target: EventTarget | null, selector: string): boolean =>
  typeof Element !== 'undefined' && target instanceof Element && !!target.closest(selector);

/** A key pressed in a field, a slider or a combobox belongs to it, not to the viewer. */
export const isTypingTarget = (target: EventTarget | null): boolean => closest(target, VIEWER_TYPING_SELECTOR);

/** Space on a focused control presses that control. */
export const isControlTarget = (target: EventTarget | null): boolean =>
  isTypingTarget(target) || closest(target, VIEWER_CONTROL_SELECTOR);

/** Whether a modal dialog is open over the viewer; its keys are its own (MediaViewer.jsx:727-747). */
export const isDialogOpen = (root: ParentNode = document): boolean =>
  !!root.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]');
