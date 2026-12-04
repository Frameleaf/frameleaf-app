import { render } from '@testing-library/svelte';
import RedactOverlay from '$lib/components/frameleaf/editor/RedactOverlay.svelte';

/** A pointer event at a position inside the layer's own (untransformed) box. */
const pointer = (type: string, offsetX: number, offsetY: number, pointerId = 1) => {
  const event = new MouseEvent(type, { bubbles: true, button: 0 });
  Object.defineProperties(event, {
    offsetX: { value: offsetX },
    offsetY: { value: offsetY },
    pointerId: { value: pointerId },
  });
  return event;
};

describe('RedactOverlay (FL-828)', () => {
  const setup = (props = {}) => {
    const onStroke = vi.fn();
    const view = render(RedactOverlay, {
      redactions: [
        {
          id: 'r',
          style: 'blur',
          strength: 50,
          enabled: true,
          strokes: [{ points: [[0.2, 0.2]], radius: 0.05 }],
        },
      ],
      radius: 0.03,
      width: 400,
      height: 200,
      style: 'width:400px;height:200px',
      onStroke,
      ...props,
    });
    const layer = view.container.querySelector<HTMLDivElement>('.ed-redact')!;
    // jsdom does no layout: give the layer the photo's size
    Object.defineProperties(layer, { offsetWidth: { value: 400 }, offsetHeight: { value: 200 } });
    return { layer, onStroke, view };
  };

  it('turns a drag into one stroke in fractions of the original', () => {
    const { layer, onStroke } = setup();
    layer.dispatchEvent(pointer('pointerdown', 100, 100));
    layer.dispatchEvent(pointer('pointermove', 200, 100));
    layer.dispatchEvent(pointer('pointerup', 200, 100));
    expect(onStroke).toHaveBeenCalledWith({
      points: [
        [0.25, 0.5],
        [0.5, 0.5],
      ],
      radius: 0.03,
    });
  });

  it('draws the painted strokes at their radius of the shorter side', () => {
    const { layer } = setup();
    const path = layer.querySelector('path')!;
    expect(path.getAttribute('stroke-width')).toBe('20');
    expect(path.getAttribute('d')).toBe('M80 40 l0.01 0');
  });

  it('paints nothing while disabled', () => {
    const { layer, onStroke } = setup({ disabled: true });
    layer.dispatchEvent(pointer('pointerdown', 100, 100));
    layer.dispatchEvent(pointer('pointerup', 100, 100));
    expect(onStroke).not.toHaveBeenCalled();
  });

  it('lets only the pointer that started a stroke extend, finish or cancel it', () => {
    const { layer, onStroke } = setup();
    layer.dispatchEvent(pointer('pointerdown', 100, 100, 1));
    // a second finger: ignored
    layer.dispatchEvent(pointer('pointerdown', 300, 100, 2));
    layer.dispatchEvent(pointer('pointermove', 320, 100, 2));
    layer.dispatchEvent(pointer('pointerup', 320, 100, 2));
    layer.dispatchEvent(pointer('pointercancel', 320, 100, 2));
    expect(onStroke).not.toHaveBeenCalled();
    layer.dispatchEvent(pointer('pointermove', 200, 100, 1));
    layer.dispatchEvent(pointer('pointerup', 200, 100, 1));
    expect(onStroke).toHaveBeenCalledOnce();
    expect(onStroke.mock.calls[0][0].points).toEqual([
      [0.25, 0.5],
      [0.5, 0.5],
    ]);
  });
});
