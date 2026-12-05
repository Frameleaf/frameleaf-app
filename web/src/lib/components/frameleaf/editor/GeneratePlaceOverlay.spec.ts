import { fireEvent, render } from '@testing-library/svelte';
import GeneratePlaceOverlay from '$lib/components/frameleaf/editor/GeneratePlaceOverlay.svelte';

/** Where each corner of the photo is drawn: a keystone trapezoid whose sides meet at (200, -200). */
const CORNERS = [
  [120, 0],
  [280, 0],
  [400, 300],
  [0, 300],
];

const pointer = (type: string, clientX: number, clientY: number) => {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  return event;
};

describe('GeneratePlaceOverlay (FL-945)', () => {
  it('moves the box through the perspective, and keeps the last good place on the vanishing line', async () => {
    const view = render(GeneratePlaceOverlay, { place: { x: 0.35, y: 0.35, w: 0.3, h: 0.45 } });
    const corners = view.container.querySelectorAll<HTMLElement>('.gm-corner');
    for (const [index, corner] of corners.entries()) {
      const [left, top] = CORNERS[index];
      corner.getBoundingClientRect = () => ({ left, top }) as DOMRect;
    }
    const box = view.container.querySelector<HTMLElement>('.gm-box')!;
    box.setPointerCapture = () => {};

    await fireEvent(box, pointer('pointerdown', 200, 150));
    await fireEvent(box, pointer('pointermove', 210, 150));
    const moved = box.style.left;
    expect(moved).not.toBe('35%');
    // on the line where the photo's sides meet the pointer has no place on it: nothing changes
    await fireEvent(box, pointer('pointermove', 300, -200));
    expect(box.style.left).toBe(moved);
    expect(box.style.left).not.toContain('NaN');
  });
});
