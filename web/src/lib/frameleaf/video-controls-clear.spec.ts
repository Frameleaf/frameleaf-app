import { controlsClearance, trackVideoControlsClear } from './video-controls-clear';

const box = (element: Element, top: number, bottom: number) =>
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top, bottom, height: bottom - top } as DOMRect);

describe('video controls clearance (FL-2243)', () => {
  it('is how far the controls reach up from the bottom of the canvas', () => {
    const canvas = document.createElement('div');
    const controls = document.createElement('div');
    controls.dataset.videoControls = '';
    canvas.append(controls);
    box(canvas, 0, 900);
    box(controls, 772, 860);
    expect(controlsClearance(canvas)).toBe(128);
  });

  it('is nothing for a photo, or for controls not laid out', () => {
    const canvas = document.createElement('div');
    box(canvas, 0, 900);
    expect(controlsClearance(canvas)).toBe(0);
    const controls = document.createElement('div');
    controls.dataset.videoControls = '';
    canvas.append(controls);
    box(controls, 0, 0);
    expect(controlsClearance(canvas)).toBe(0);
  });

  it('reports again when the video viewer, which loads lazily, adds its controls', async () => {
    const canvas = document.createElement('div');
    document.body.append(canvas);
    box(canvas, 0, 900);
    const onChange = vi.fn();
    const stop = trackVideoControlsClear(canvas, onChange);
    expect(onChange).toHaveBeenLastCalledWith(0);

    const controls = document.createElement('div');
    controls.dataset.videoControls = '';
    box(controls, 760, 880);
    canvas.append(controls);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onChange).toHaveBeenLastCalledWith(140);

    stop();
    canvas.remove();
  });
});
