import { render } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import FrameParallax from '$lib/components/frameleaf/frames/FrameParallax.svelte';

describe('FrameParallax (FL-1029)', () => {
  beforeEach(() => {
    void sdkMock;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stays static with no canvas when disabled', () => {
    const { container } = render(FrameParallax, {
      src: 'blob:photo',
      assetId: 'a1',
      enabled: false,
      reducedMotion: false,
    });
    const wrapper = container.querySelector('.fr-parallax')!;
    expect(wrapper.getAttribute('data-parallax-mode')).toBe('static');
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('img.fr-photo')).not.toHaveClass('fr-ken-burns');
  });

  it('disables all parallax and Ken Burns motion when reducedMotion is true', () => {
    const { container } = render(FrameParallax, {
      src: 'blob:photo',
      assetId: 'a1',
      enabled: true,
      reducedMotion: true,
    });
    const wrapper = container.querySelector('.fr-parallax')!;
    expect(wrapper.getAttribute('data-parallax-mode')).toBe('static');
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('img.fr-photo')).not.toHaveClass('fr-ken-burns');
  });

  it('falls back to Ken Burns pan when enabled and depth map or WebGL2 is unavailable', async () => {
    const { container } = render(FrameParallax, {
      src: 'blob:photo',
      assetId: 'a1',
      enabled: true,
      reducedMotion: false,
    });
    const wrapper = container.querySelector('.fr-parallax')!;
    expect(wrapper.getAttribute('data-parallax-mode')).toBe('ken-burns');
    expect(container.querySelector('img.fr-photo')).toHaveClass('fr-ken-burns');
  });

  it('pauses Ken Burns animation when paused prop is true', () => {
    const { container } = render(FrameParallax, {
      src: 'blob:photo',
      assetId: 'a1',
      enabled: true,
      paused: true,
      reducedMotion: false,
    });
    expect(container.querySelector('img.fr-photo')).toHaveClass('is-paused');
  });

  it('pauses animation when document becomes hidden', async () => {
    const { container } = render(FrameParallax, {
      src: 'blob:photo',
      assetId: 'a1',
      enabled: true,
      paused: false,
      reducedMotion: false,
    });
    const img = container.querySelector('img.fr-photo')!;
    expect(img).not.toHaveClass('is-paused');

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(img).toHaveClass('is-paused');

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(img).not.toHaveClass('is-paused');
  });
});
