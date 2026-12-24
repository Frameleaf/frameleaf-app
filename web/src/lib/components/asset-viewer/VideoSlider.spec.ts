import { fireEvent, render, screen } from '@testing-library/svelte';
import VideoSlider from './VideoSlider.svelte';

describe('VideoSlider', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const props = (overrides = {}) => ({
    value: 30,
    max: 100,
    label: 'Seek',
    valuetext: '0:30',
    step: 5,
    oninput: vi.fn(),
    oncommit: vi.fn(),
    ...overrides,
  });

  it('commits an arrow-key seek after a pause', async () => {
    const p = props();
    render(VideoSlider, p);
    const slider = screen.getByRole('slider');
    await fireEvent.focus(slider);
    await fireEvent.keyDown(slider, { key: 'ArrowRight' });
    vi.advanceTimersByTime(1000);
    expect(p.oncommit).toHaveBeenCalledWith(35);
  });

  it('drops a waiting arrow-key seek when the media under it changes', async () => {
    const p = props({ resetKey: 0 });
    const view = render(VideoSlider, p);
    const slider = screen.getByRole('slider');
    await fireEvent.focus(slider);
    await fireEvent.keyDown(slider, { key: 'ArrowRight' });
    await view.rerender({ ...p, resetKey: 1 });
    vi.advanceTimersByTime(1000);
    await fireEvent.blur(slider);
    expect(p.oncommit).not.toHaveBeenCalled();
  });
});
