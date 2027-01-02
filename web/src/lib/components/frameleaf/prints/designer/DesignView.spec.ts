import { render } from '@testing-library/svelte';
import DesignView from '$lib/components/frameleaf/prints/designer/DesignView.svelte';
import { imageElement, textElement, type DesignSide } from '$lib/frameleaf/prints/design';
import { areaFixture } from '$lib/frameleaf/prints/design-store.fixture';

const side = (extra: Partial<DesignSide> = {}): DesignSide => ({
  areaId: 'front',
  page: 0,
  background: '#ffffff',
  layout: null,
  elements: [],
  ...extra,
});
const area = areaFixture({ widthMm: 100, heightMm: 100, bleedMm: 0 });
const photos = { a: { image: '/a.jpg', width: 400, height: 200 } };

describe('DesignView', () => {
  it('puts the photo where the print has it, turned or not', async () => {
    const element = imageElement('a', [0, 0, 1, 1]);
    const { container, rerender } = render(DesignView, { side: side({ elements: [element] }), area, photos });
    const transform = () => container.querySelector('image')?.getAttribute('transform')?.trim();
    expect(transform()).toBe('translate(-50 0) scale(0.5)');
    await rerender({ side: side({ elements: [{ ...element, turn: 90 }] }), area, photos });
    expect(transform()).toBe('translate(0 -50) scale(0.5) translate(200 0) rotate(90)');
  });

  it('shows an empty space, and words line by line', () => {
    const elements = [imageElement(null, [0, 0, 1, 1]), textElement('One\nTwo', 0.5, 0.5)];
    const { container } = render(DesignView, { side: side({ elements }), area, photos, empty: 'Add a photo' });
    expect(container.querySelector('.pb-design-empty')).toHaveTextContent('Add a photo');
    expect([...container.querySelectorAll('tspan')].map((line) => line.textContent)).toEqual(['One', 'Two']);
  });

  it('prints the days of the right month', () => {
    const calendar = { year: 2027, start: 10, region: 'No holidays', weekStart: 1 as const };
    const { container } = render(DesignView, { side: side({ areaId: 'month', page: 3 }), area, photos, calendar });
    expect(container).toHaveTextContent('February 2028');
    expect(container).toHaveTextContent('29');
  });

  it('colours holidays only in the year they are listed for', () => {
    const calendar = { year: 2027, start: 0, region: 'Canada', weekStart: 1 as const };
    const red = (page: number) => {
      const view = render(DesignView, {
        side: side({ areaId: 'month', page }),
        area,
        photos,
        calendar,
        holidays: { '01-01': 'New Year' },
      });
      const days = [...view.container.querySelectorAll('text[fill="#b3261e"]')].map((day) => day.textContent);
      view.unmount();
      return days;
    };
    expect(red(0)).toContain('1');
    expect(red(12)).not.toContain('1');
    expect(red(12)).toContain('2');
  });

  it('keeps every space between words, as the print does', () => {
    const { container } = render(DesignView, {
      side: side({ elements: [textElement('A  B', 0.5, 0.5)] }),
      area,
      photos,
    });
    expect(container.querySelector('tspan')).toHaveStyle({ 'white-space': 'pre' });
  });
});
