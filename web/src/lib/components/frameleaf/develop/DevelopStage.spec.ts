import { fireEvent, render } from '@testing-library/svelte';
import DevelopStage from './DevelopStage.svelte';

describe('DevelopStage', () => {
  it('keeps the quick adjustment on the old picture until the exact preview has loaded', async () => {
    const props = {
      src: 'blob:first',
      placeholder: '/thumb',
      alt: 'photo',
      busy: false,
      quick: null as { gain: number; saturation: number } | null,
      mode: 'develop' as const,
      crop: undefined,
      masks: [],
      tools: { zoom: 'fit', compare: false } as never,
      onCrop: () => {},
      onMask: () => {},
      onHistogram: () => {},
    };
    const { container, rerender } = render(DevelopStage, props);
    const image = container.querySelector('img')!;
    await fireEvent.load(image);
    expect(image.style.filter).toBe('');

    // the slider moved: adjusted at once
    await rerender({ ...props, busy: true, quick: { gain: 2, saturation: 1 } });
    expect(image.style.filter).toMatch(/^url\(.+-quick-2-1"?\)$/);
    expect(container.querySelector('feFuncR')?.getAttribute('slope')).toBe('2');

    // the exact preview arrived but is still decoding: the old picture stays adjusted
    await rerender({ ...props, src: 'blob:second', quick: null });
    expect(image.style.filter).not.toBe('');
    await fireEvent.load(image);
    expect(image.style.filter).toBe('');
    expect(container.querySelector('filter')).toBeNull();
  });
});
