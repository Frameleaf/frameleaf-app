import '@testing-library/jest-dom/vitest';
import { render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import type { PhotoEyes } from '$lib/frameleaf/photography/api';
import PhotographyEyeBoxes from './PhotographyEyeBoxes.svelte';

const eyes: PhotoEyes = {
  faceCount: 3,
  closedCount: 1,
  softCount: 0,
  unscoredCount: 1,
  quality: 0.2,
  faces: [
    { closed: true, soft: false, checked: true, box: { x: 0.5, y: 0.25, width: 0.1, height: 0.125 } },
    { closed: false, soft: false, checked: false, box: { x: 0.7, y: 0.3, width: 0.1, height: 0.1 } },
    // a face from a server without boxes gets none
    { closed: false, soft: true, checked: true },
  ],
};
const children = createRawSnippet(() => ({ render: () => '<img alt="Preview" />' }));

describe('PhotographyEyeBoxes (FL-1637)', () => {
  beforeAll(() => addMessages('dev', en));

  it('draws a box coloured by eye state on each face with a position, only while on', async () => {
    const { container, rerender } = render(PhotographyEyeBoxes, { eyes, on: false, children });
    expect(screen.getByRole('img', { name: 'Preview' })).toBeInTheDocument();
    expect(container.querySelector('.phw-eye-box')).toBeNull();

    await rerender({ eyes, on: true, children });
    const boxes = [...container.querySelectorAll<HTMLElement>('.phw-eye-box')];
    expect(boxes.map((box) => box.dataset.eyes)).toEqual(['closed', 'unchecked']);
    expect(boxes.map((box) => box.textContent)).toEqual(['Closed eyes', 'Not checked yet']);
    expect(boxes[0].style).toMatchObject({ left: '50.00%', top: '25.00%', width: '10.00%', height: '12.50%' });
    // decoration only: the face list says the same in words
    expect(container.querySelector('.phw-eye-boxes')).toHaveAttribute('aria-hidden', 'true');
  });
});
