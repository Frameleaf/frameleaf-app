import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import logoDarkUrl from '../../assets/frameleaf/frameleaf-logo-dark.svg?url';
import logoOnLightUrl from '../../assets/frameleaf/frameleaf-logo-on-light.svg?url';
import symbolUrl from '../../assets/frameleaf/frameleaf-symbol.svg?url';
import Logo from './Logo.svelte';

// Vite inlines an asset under its size limit as a data URI, so the brand artwork is compared by the
// URL its own import resolves to rather than by file name.

describe('Frameleaf Logo (FL-135)', () => {
  it("draws the server's own logo in place of the mark, for either variant, under its own name (FL-1886)", async () => {
    const custom = 'data:image/png;base64,iVBORw0KGgo=';
    for (const variant of ['icon', 'inline'] as const) {
      const { container, unmount } = render(Logo, { variant, custom, customName: 'Rivera Photo Co.' });
      const images = [...container.querySelectorAll('img')];
      expect(images.map((img) => img.getAttribute('src'))).toEqual([custom]);
      expect(images[0].getAttribute('alt')).toBe('Rivera Photo Co.');
      unmount();
    }
    // A logo that will not draw gives way to the Frameleaf mark.
    const broken = render(Logo, { variant: 'icon', custom });
    await fireEvent.error(broken.container.querySelector('img')!);
    expect(broken.container.querySelector('img')?.getAttribute('src')).toBe(symbolUrl);
    broken.unmount();
    // An empty logo is no logo: the Frameleaf mark stays.
    const { container } = render(Logo, { variant: 'icon', custom: '' });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(symbolUrl);
  });

  it('renders the compact symbol with an accessible name by default', () => {
    const { container } = render(Logo, { variant: 'icon' });
    const img = container.querySelector('img');
    expect(img?.getAttribute('alt')).toBe('Frameleaf');
    expect(img?.getAttribute('src')).toBe(symbolUrl);
  });

  it('hides the mark from the accessibility tree when decorative', () => {
    const { container } = render(Logo, { variant: 'icon', decorative: true });
    const img = container.querySelector('img');
    expect(img?.getAttribute('alt')).toBe('');
    expect(img?.getAttribute('aria-hidden')).toBe('true');
  });

  it("renders the brand kit's own dark logo for the inline variant in dark theme, with no plate", () => {
    const { container } = render(Logo, { variant: 'inline', theme: 'dark' });
    const images = [...container.querySelectorAll('img')];
    expect(images.map((img) => img.getAttribute('src'))).toEqual([logoDarkUrl]);
    expect(images[0].getAttribute('alt')).toBe('Frameleaf');
    expect(images[0].parentElement).toBe(container);
  });

  it('swaps to the light version (dark-ink "Frame") on a light surface, one image with no plate', () => {
    const { container } = render(Logo, { variant: 'inline', theme: 'light' });
    const images = [...container.querySelectorAll('img')];
    expect(images.map((img) => img.getAttribute('src'))).toEqual([logoOnLightUrl]);
    expect(images[0].getAttribute('alt')).toBe('Frameleaf');
    // The lockup stands by itself: nothing wraps it in a plate.
    expect(images[0].parentElement).toBe(container);
  });
});
